import crypto from 'node:crypto';
import { timelockEncrypt, defaultChainInfo, roundAt } from 'tlock-js';
import { getAppConfig } from './config.mjs';

const subtle = crypto.webcrypto.subtle;
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const SESSION_NAMESPACE = 'matchday-v1';

function normalizeUsername(raw) {
  return typeof raw === 'string' ? raw.trim().normalize('NFKC').trim() : '';
}

function bytesToHex(uint8) {
  return Buffer.from(uint8).toString('hex');
}

export async function deriveChosen1Keys(username, password) {
  const cleanUser = normalizeUsername(username);
  const lower = cleanUser.replace(/[A-Z]/g, ch => ch.toLowerCase());
  const baseKey = await subtle.importKey('raw', encoder.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await subtle.deriveBits(
    {
      name: 'PBKDF2',
      salt: encoder.encode(`fpl-matchday/v2/${lower}`),
      iterations: 600_000,
      hash: 'SHA-256',
    },
    baseKey,
    512
  );
  const derived = new Uint8Array(bits);
  return {
    username: cleanUser,
    credential: bytesToHex(derived.slice(0, 32)),
    privateKey: Buffer.from(derived.slice(32, 64)).toString('base64'),
  };
}

async function importPrivateAesKey(privateKeyBase64) {
  const raw = Buffer.from(privateKeyBase64, 'base64');
  return subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

export async function encryptPrivateDraft(picks, privateKeyBase64, aadString) {
  const iv = crypto.randomBytes(12);
  const padded = JSON.stringify(picks).padEnd(1024, ' ');
  const key = await importPrivateAesKey(privateKeyBase64);
  const encrypted = await subtle.encrypt(
    {
      name: 'AES-GCM',
      iv,
      additionalData: encoder.encode(aadString),
    },
    key,
    encoder.encode(padded)
  );
  return Buffer.concat([iv, Buffer.from(encrypted)]).toString('base64');
}

export async function decryptPrivateDraft(privateDraftBase64, privateKeyBase64, aadString) {
  const raw = Buffer.from(privateDraftBase64, 'base64');
  const iv = raw.subarray(0, 12);
  const ciphertext = raw.subarray(12);
  const key = await importPrivateAesKey(privateKeyBase64);
  const decrypted = await subtle.decrypt(
    {
      name: 'AES-GCM',
      iv,
      additionalData: encoder.encode(aadString),
    },
    key,
    ciphertext
  );
  return JSON.parse(decoder.decode(decrypted).trim());
}

export async function unwrapDraftKey(wrappedDraftKeyBase64, derivedPrivateKeyBase64, userId) {
  const raw = Buffer.from(wrappedDraftKeyBase64, 'base64');
  const iv = raw.subarray(0, 12);
  const ciphertext = raw.subarray(12);
  const key = await importPrivateAesKey(derivedPrivateKeyBase64);
  const aad = `fpl-matchday/draft-key/v1/${userId}`;
  const decrypted = await subtle.decrypt(
    {
      name: 'AES-GCM',
      iv,
      additionalData: encoder.encode(aad),
    },
    key,
    ciphertext
  );
  return Buffer.from(decrypted).toString('base64');
}

export async function encryptTimelockSubmission(picks, round, userId) {
  const payloadObj = {
    round: round.id,
    user: userId,
    ...(round.leagueId ? { league: round.leagueId } : {}),
    picks,
  };
  const payload = JSON.stringify(payloadObj);
  const releaseRound = Number(round.releaseRound);
  const minRound = roundAt(round.deadline, defaultChainInfo) + 1;
  if (payload.length > 1024 || !Number.isSafeInteger(releaseRound) || releaseRound < minRound) {
    throw new Error(`封存时间锁校验失败 (len=${payload.length}, releaseRound=${releaseRound}, min=${minRound})`);
  }
  const offlineClient = {
    chain: () => ({
      info: async () => defaultChainInfo,
    }),
  };
  return timelockEncrypt(releaseRound, Buffer.from(payload.padEnd(1024, ' '), 'utf8'), offlineClient);
}

export class Chosen1Client {
  constructor({ baseUrl, username, password } = {}) {
    const cfg = getAppConfig();
    this.baseUrl = (baseUrl || cfg.chosen1BaseUrl).replace(/\/$/, '');
    this.username = username ?? cfg.chosen1Username;
    this.password = password ?? cfg.chosen1Password;
    this.token = null;
    this.privateKey = null;
    this.user = null;
    this.timeOffset = 0;
  }

  get isConfigured() {
    return Boolean(this.username && this.password);
  }

  async request(endpoint, method = 'GET', body = undefined, timeoutMs = 15000) {
    const isAuth = endpoint === 'login' || endpoint === 'signup';
    const headers = {};
    if (body !== undefined) {
      headers['Content-Type'] = isAuth ? 'text/plain;charset=UTF-8' : 'application/json';
    }
    if (!isAuth && this.token) {
      headers.Authorization = `Bearer ${this.token}`;
    }

    const res = await fetch(`${this.baseUrl}/api/${endpoint}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });

    const data = await res.json().catch(() => null);
    if (!res.ok) {
      const err = new Error(data?.error || `Chosen 1 API 请求失败 (${res.status} ${endpoint})`);
      err.status = res.status;
      err.credentialContext = data?.credentialContext;
      err.legacy = data?.legacy;
      throw err;
    }
    return data;
  }

  async login() {
    if (!this.isConfigured) {
      throw new Error('未配置 CHOSEN1_USERNAME 或 CHOSEN1_PASSWORD');
    }
    let derived = await deriveChosen1Keys(this.username, this.password);
    const basePayload = {
      username: derived.username,
      credential: derived.credential,
      supportsWrappedKey: true,
      supportsCredentialContext: true,
    };

    let resp;
    try {
      resp = await this.request('login', 'POST', basePayload);
    } catch (err) {
      if (err.status === 412 && typeof err.credentialContext === 'string') {
        derived = await deriveChosen1Keys(err.credentialContext, this.password);
        resp = await this.request('login', 'POST', {
          ...basePayload,
          credential: derived.credential,
          credentialContext: err.credentialContext,
          ...(err.legacy === true ? { legacyPassword: this.password } : {}),
        });
      } else if (err.status === 428) {
        resp = await this.request('login', 'POST', {
          ...basePayload,
          legacyPassword: this.password,
        });
      } else {
        throw err;
      }
    }

    this.token = resp.token;
    this.user = resp.user;
    this.privateKey = resp.wrappedDraftKey
      ? await unwrapDraftKey(resp.wrappedDraftKey, derived.privateKey, resp.user.id)
      : derived.privateKey;
    return resp.user;
  }

  async ensureLoggedIn() {
    if (!this.token || !this.privateKey || !this.user) {
      await this.login();
    }
    return this.user;
  }

  async getRounds() {
    await this.ensureLoggedIn();
    const res = await this.request('rounds', 'GET');
    this.user = res.user || this.user;
    if (typeof res.now === 'number') {
      this.timeOffset = res.now - Date.now();
    }
    return res;
  }

  async getRound(roundId) {
    await this.ensureLoggedIn();
    const round = await this.request(`rounds/${encodeURIComponent(roundId)}`, 'GET');
    let submittedPicks = {};
    let draftKnown = !round.receipt;
    let draftError = null;

    if (round.receipt?.private_draft && this.privateKey && this.user?.id) {
      const aad = `${SESSION_NAMESPACE}:${this.user.id}:${round.id}`;
      try {
        submittedPicks = await decryptPrivateDraft(round.receipt.private_draft, this.privateKey, aad);
        draftKnown = true;
      } catch (err) {
        draftError = `无法解密已保存草稿: ${err.message}`;
      }
    }

    return {
      round,
      submittedPicks,
      draftKnown,
      draftError,
    };
  }

  async getStandings(season = '2026') {
    await this.ensureLoggedIn();
    return this.request(`standings/${encodeURIComponent(season)}`, 'GET');
  }

  /**
   * 加密并同步提交整轮 picks: { [fixtureId]: playerId }
   */
  async submitRoundPicks(roundId, picksMap) {
    await this.ensureLoggedIn();
    const { round } = await this.getRound(roundId);
    if (round.cutoffPassed || Date.now() + this.timeOffset >= Number(round.deadline)) {
      throw new Error(`GW${round.event} 已过截止时间，无法提交`);
    }

    // Validate every pick belongs to the fixture's two teams
    const fixtureById = new Map((round.snapshot?.fixtures || []).map(f => [String(f.id), f]));
    const playerById = new Map((round.snapshot?.players || []).map(p => [Number(p.id), p]));
    const cleanPicks = {};

    for (const [rawFixId, rawPid] of Object.entries(picksMap || {})) {
      if (rawPid == null) continue;
      const fx = fixtureById.get(String(rawFixId));
      if (!fx) throw new Error(`未知的比赛场次 ID: ${rawFixId}`);
      const player = playerById.get(Number(rawPid));
      if (!player) throw new Error(`未知的球员 ID: ${rawPid}`);
      if (!fx.teams.includes(player.team)) {
        throw new Error(`球员 ${player.name} 不属于场次 ${rawFixId} 的交手双方`);
      }
      cleanPicks[fx.id] = player.id;
    }

    const pickCount = (round.snapshot?.fixtures || []).filter(fx => cleanPicks[fx.id] != null).length;
    if (pickCount < 1) {
      throw new Error('至少需要包含 1 项有效球员选择才能提交');
    }

    const aad = `${SESSION_NAMESPACE}:${this.user.id}:${round.id}`;
    const [ciphertext, privateDraft] = await Promise.all([
      encryptTimelockSubmission(cleanPicks, round, this.user.id),
      encryptPrivateDraft(cleanPicks, this.privateKey, aad),
    ]);

    const previousReceipt = round.receipt?.receipt ?? null;
    const endpoint = `rounds/${encodeURIComponent(round.id)}/submission`;
    const putResult = await this.request(
      endpoint,
      'PUT',
      {
        ciphertext,
        privateDraft,
        pickCount,
        previousReceipt,
      },
      12000
    );

    const expectedReceipt = crypto.createHash('sha256').update(ciphertext, 'utf8').digest('hex');
    if (putResult?.receipt && putResult.receipt !== expectedReceipt) {
      throw new Error('服务端返回的回执哈希不一致');
    }

    // Readback verification: fetch round again and decrypt private_draft
    const verify = await this.getRound(round.id);
    for (const [fxId, pid] of Object.entries(cleanPicks)) {
      if (Number(verify.submittedPicks?.[fxId]) !== Number(pid)) {
        throw new Error(`提交后回读校验不一致 (场次 ${fxId})`);
      }
    }

    return {
      ok: true,
      roundId: round.id,
      event: round.event,
      pickCount,
      receipt: putResult?.receipt || expectedReceipt,
      submittedPicks: verify.submittedPicks,
    };
  }
}

// Shared singleton session cache (20 min TTL) to avoid repeating 600k PBKDF2 on every API hit
let sharedClient = null;
let sharedClientAt = 0;

export async function getSharedChosen1Client() {
  const cfg = getAppConfig();
  const now = Date.now();
  if (
    sharedClient &&
    sharedClient.username === cfg.chosen1Username &&
    sharedClient.token &&
    now - sharedClientAt < 20 * 60_000
  ) {
    return sharedClient;
  }
  const client = new Chosen1Client(cfg);
  if (client.isConfigured) {
    await client.login();
    sharedClient = client;
    sharedClientAt = now;
  }
  return client;
}
