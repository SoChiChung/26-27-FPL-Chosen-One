import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { ROOT, getAppConfig } from './config.mjs';
import { loadFplData, loadOddsAndElevenify, loadWhoScoredProfile, toFloat } from './data-sources.mjs';
import { getSharedChosen1Client } from './chosen1-client.mjs';
import { STRATEGY_IDS, STRATEGY_PROFILES, evaluateRoundAllStrategies } from './engine.mjs';
import {
  archiveOpponentPicksFromRound,
  loadOpponentArchiveSummary,
  loadPreferences,
  loadWhatIfSummary,
  recordSubmissionAudit,
  savePreferences,
  updateWhatIfLedger,
} from './history-store.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(ROOT, 'public');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store, no-cache, must-revalidate',
  });
  res.end(body);
}

async function readJsonBody(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  return raw ? JSON.parse(raw) : {};
}

function checkSubmitToken(req, bodyToken) {
  const cfg = getAppConfig();
  if (!cfg.webSubmitToken) return null; // No token required when CHOSEN1_WEB_SUBMIT_TOKEN is empty
  const headerToken = String(req.headers['x-submit-token'] || '').trim();
  const candidate = String(bodyToken || headerToken || '').trim();
  if (!candidate) {
    return { status: 401, error: '请输入网页提交口令 (CHOSEN1_WEB_SUBMIT_TOKEN)' };
  }
  const a = Buffer.from(candidate, 'utf8');
  const b = Buffer.from(cfg.webSubmitToken, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return { status: 403, error: '网页提交口令错误' };
  }
  return null;
}

function selectDefaultRound(rounds = [], nowMs = Date.now()) {
  const real = rounds.filter(r => !r.demo).sort((a, b) => Number(a.deadline) - Number(b.deadline));
  if (!real.length) return rounds[0] || null;
  // Prefer earliest upcoming round whose deadline hasn't passed yet!
  const upcoming = real.find(r => Number(r.deadline) > nowMs);
  if (upcoming) return upcoming;
  // Otherwise latest round
  return real[real.length - 1];
}

function compareSubmittedVsRecommended(round, submittedPicks = {}, recommendedPicks = {}) {
  const fixtures = round?.snapshot?.fixtures || [];
  const playersById = new Map((round?.snapshot?.players || []).map(p => [Number(p.id), p]));
  const teamsById = new Map((round?.snapshot?.teams || []).map(t => [Number(t.id), t]));

  let submittedCount = 0;
  let matchedCount = 0;
  const diffs = [];

  for (const fx of fixtures) {
    const subId = submittedPicks?.[fx.id] != null ? Number(submittedPicks[fx.id]) : null;
    const recId = recommendedPicks?.[fx.id] != null ? Number(recommendedPicks[fx.id]) : null;
    if (subId != null) submittedCount++;
    if (subId != null && recId != null && subId === recId) {
      matchedCount++;
    } else if (subId !== recId) {
      const [h, a] = (fx.teams || []).map(tid => teamsById.get(Number(tid))?.short || '?');
      diffs.push({
        fixtureId: fx.id,
        matchLabel: `${h} vs ${a}`,
        submittedId: subId,
        submittedName: subId != null ? playersById.get(subId)?.name || String(subId) : '未选',
        recommendedId: recId,
        recommendedName: recId != null ? playersById.get(recId)?.name || String(recId) : '未选',
      });
    }
  }

  const totalFixtures = fixtures.length;
  const isSynced = totalFixtures > 0 && submittedCount === totalFixtures && diffs.length === 0;

  return {
    totalFixtures,
    submittedCount,
    matchedCount,
    isSynced,
    status: submittedCount === 0 ? 'unsubmitted' : isSynced ? 'synced' : 'mismatch',
    diffs,
  };
}

let dashboardCache = new Map();

export async function buildDashboardPayload({ requestedRoundId = null, forceRefresh = false } = {}) {
  const cfg = getAppConfig();
  const prefs = loadPreferences();

  // 1. Load FPL + Elevenify/Odds + WhoScored in parallel with Chosen 1 rounds
  const [fplData, oddsData, client] = await Promise.all([
    loadFplData({ refresh: forceRefresh }),
    loadOddsAndElevenify({ refresh: forceRefresh }),
    getSharedChosen1Client(),
  ]);

  const wsProfile = loadWhoScoredProfile(fplData.players || []);

  if (!client.isConfigured) {
    throw new Error('请在 .env 或 Vercel 环境变量中配置 CHOSEN1_USERNAME 与 CHOSEN1_PASSWORD');
  }

  const roundsResp = await client.getRounds();
  const realRounds = (roundsResp.rounds || [])
    .filter(r => !r.demo)
    .sort((a, b) => Number(a.deadline) - Number(b.deadline));
  const nowServerMs = Date.now() + (client.timeOffset || 0);

  const targetRoundMeta =
    (requestedRoundId && realRounds.find(r => r.id === requestedRoundId)) ||
    selectDefaultRound(realRounds, nowServerMs);

  if (!targetRoundMeta) {
    throw new Error('Chosen 1 暂无可用赛程轮次');
  }

  // Also ensure finalized rounds (like GW14) have been archived & backtested at least once
  const existingWhatIf = loadWhatIfSummary();
  const settledRoundIdsInLedger = new Set(
    (existingWhatIf.rounds || []).filter(r => r.outcomes).map(r => r.roundId)
  );
  for (const rMeta of realRounds) {
    if (rMeta.id !== targetRoundMeta.id && rMeta.deadline <= nowServerMs && !settledRoundIdsInLedger.has(rMeta.id)) {
      try {
        const pastDetail = await client.getRound(rMeta.id);
        if (pastDetail.round?.results?.matches?.length) {
          archiveOpponentPicksFromRound(pastDetail.round, fplData.players || []);
          const pastEval = evaluateRoundAllStrategies({
            round: pastDetail.round,
            fplData,
            oddsData,
            wsProfile,
            groupSizeK: prefs.groupSizeK,
          });
          await updateWhatIfLedger({
            round: pastDetail.round,
            evaluation: pastEval,
            myAccountName: client.user?.name || cfg.chosen1Username,
            isDeadlinePassed: true,
          });
        }
      } catch {
        // non-blocking backfill
      }
    }
  }

  // Fetch standings & real group members first so K and opponent profiling know exact group membership!
  let standings = [];
  let groupMembers = [];
  const seasonPrefix = String(targetRoundMeta.id).split('-')[0] || '2026';
  try {
    const stResp = await client.getStandings(seasonPrefix);
    const selfSet = new Set((stResp?.standings || []).filter(r => r.isSelf).map(r => r.name));
    groupMembers = (stResp?.members || []).map(m => ({
      id: m.id,
      name: m.name,
      isSelf: selfSet.has(m.name) || m.name === client.user?.name,
    }));
    standings = (stResp?.standings || []).map((row, idx) => ({
      pos: idx + 1,
      name: row.name,
      isSelf: Boolean(row.isSelf),
      played: row.played,
      points: Number((Number(row.points || 0) / 4).toFixed(1)),
    }));
  } catch {
    // ignore standings error
  }

  const effectiveGroupSizeK = prefs.groupSizeK || groupMembers.length || 8;

  // Fetch active round detail + user's decrypted private_draft
  const { round, submittedPicks, draftKnown, draftError } = await client.getRound(targetRoundMeta.id);
  const isDeadlinePassed = Boolean(round.cutoffPassed || nowServerMs >= Number(round.deadline));

  if (round.results?.matches?.length) {
    archiveOpponentPicksFromRound(round, fplData.players || [], groupMembers);
  }

  const roundConstraints = prefs.constraintsByRound?.[round.id] || {
    mustHaveIds: [],
    excludeIds: [],
  };

  const evaluation = evaluateRoundAllStrategies({
    round,
    fplData,
    oddsData,
    wsProfile,
    groupSizeK: effectiveGroupSizeK,
    customStrategy: prefs.customStrategy,
    constraints: roundConstraints,
  });

  const whatIfSummary = await updateWhatIfLedger({
    round,
    evaluation,
    myAccountName: client.user?.name || cfg.chosen1Username,
    isDeadlinePassed,
  });

  // Resolve active strategy
  let activeStrategyId = prefs.selectedMode;
  if (activeStrategyId === 'auto') {
    activeStrategyId = whatIfSummary.recommendedAutoStrategy || 'balanced_v1';
  }
  if (!evaluation.strategies[activeStrategyId]) {
    activeStrategyId = 'balanced_v1';
  }
  const activeStrategy = evaluation.strategies[activeStrategyId];

  const syncComparison = compareSubmittedVsRecommended(
    round,
    submittedPicks,
    activeStrategy?.picks || {}
  );

  // Build submitted picks display array & team list for Team filter
  const candidateById = new Map();
  const teamsPlayingMap = new Map();
  for (const fx of evaluation.fixtures) {
    teamsPlayingMap.set(fx.homeTeam.abbr, fx.homeTeam.name);
    teamsPlayingMap.set(fx.awayTeam.abbr, fx.awayTeam.name);
  }
  for (const mp of activeStrategy.matchPicks) {
    for (const tc of mp.allCandidates || mp.topCandidates || []) {
      candidateById.set(tc.id, tc);
    }
  }
  for (const fx of evaluation.fixtures) {
    for (const c of fx.candidates) {
      if (!candidateById.has(c.id)) {
        candidateById.set(c.id, {
          id: c.id,
          code: c.code,
          name: c.name,
          fullName: c.fullName,
          teamAbbr: c.teamAbbr,
          teamName: c.teamName,
          pos: c.pos,
          ownership: c.ownership,
          form: c.form,
          ppg: c.ppg,
          tacticalTag: c.tacticalTag,
          oppPickProbPct: Number((c.oppPickProb * 100).toFixed(1)),
          experts90: c.experts90,
        });
      }
    }
  }

  const teamsPlaying = [...teamsPlayingMap.entries()]
    .map(([abbr, name]) => ({ abbr, name }))
    .sort((a, b) => a.abbr.localeCompare(b.abbr));

  const submittedMatchPicks = evaluation.fixtures.map(fx => {
    const subPid = submittedPicks?.[fx.fixtureId] != null ? Number(submittedPicks[fx.fixtureId]) : null;
    const subPlayer = subPid != null ? candidateById.get(subPid) || null : null;
    return {
      fixtureId: fx.fixtureId,
      kickoff: fx.kickoff,
      homeTeam: fx.homeTeam,
      awayTeam: fx.awayTeam,
      pickedPlayer: subPlayer,
    };
  });

  const opponentSummary = loadOpponentArchiveSummary(fplData.players || [], groupMembers);

  return {
    generatedAt: new Date().toISOString(),
    requiresSubmitToken: Boolean(cfg.webSubmitToken),
    account: {
      id: client.user?.id,
      name: client.user?.name || cfg.chosen1Username,
      admin: Boolean(client.user?.admin),
    },
    group: {
      leagueId: round.leagueId || null,
      size: groupMembers.length || effectiveGroupSizeK,
      members: groupMembers,
    },
    teamsPlaying,
    rounds: realRounds.map(r => ({
      id: r.id,
      event: r.event,
      deadline: r.deadline,
      final: Boolean(r.final),
      isUpcoming: Number(r.deadline) > nowServerMs,
    })),
    activeRound: {
      id: round.id,
      event: round.event,
      deadline: round.deadline,
      releaseRound: round.releaseRound,
      isDeadlinePassed,
      final: Boolean(round.final),
      fixtureCount: evaluation.fixtures.length,
      draftKnown,
      draftError,
      receipt: round.receipt?.receipt || null,
      resultsAvailable: Boolean(round.results?.matches?.length),
    },
    preferences: prefs,
    roundConstraints,
    activeStrategyId,
    activeStrategy,
    allStrategies: Object.fromEntries(
      Object.entries(evaluation.strategies).map(([sid, sObj]) => [
        sid,
        {
          id: sObj.id,
          code: sObj.code,
          name: sObj.name,
          badge: sObj.badge,
          description: sObj.description,
          weights: sObj.weights,
          antiCollisionAlpha: sObj.antiCollisionAlpha,
          summary: sObj.summary,
          picks: sObj.picks,
          matchPicks: sObj.matchPicks.map(m => ({
            fixtureId: m.fixtureId,
            homeTeam: m.homeTeam,
            awayTeam: m.awayTeam,
            archetype: m.archetype,
            pick: m.pick,
          })),
        },
      ])
    ),
    submitted: {
      picks: submittedPicks,
      matchPicks: submittedMatchPicks,
      comparison: syncComparison,
    },
    whatIf: whatIfSummary,
    opponents: opponentSummary,
    standings,
    sources: {
      fpl: {
        ok: Boolean(fplData?.players?.length),
        retrievedAt: fplData?.retrievedAt || null,
        playerCount: fplData?.players?.length || 0,
        warning: fplData?.staleWarning || null,
      },
      oddsElevenify: {
        ok: Boolean(oddsData?.byGw?.[round.event]),
        retrievedAt: oddsData?.retrievedAt || null,
        hasLiveOddsThisGw: (oddsData?.oddsMarketPeriods || []).includes(Number(round.event)),
        hasElevenifyThisGw: (oddsData?.elevenifyPeriods || []).includes(Number(round.event)),
        warning: oddsData?.staleWarning || null,
      },
      whoscored: {
        ok: Boolean(wsProfile?.teams),
        roundWindow: wsProfile?.metadata?.round_window || null,
        matchedPlayers: wsProfile?.metadata?.matched_players || 0,
        generatedAt: wsProfile?.metadata?.source_generated_at || null,
      },
    },
  };
}

export async function handleRequest(req, res) {
  const url = new URL(req.url, 'http://localhost');
  try {
    if (url.pathname === '/api/dashboard' && req.method === 'GET') {
      const roundId = url.searchParams.get('round') || null;
      const forceRefresh = url.searchParams.get('refresh') === '1';
      const cacheKey = roundId || '__default__';
      const hit = dashboardCache.get(cacheKey);
      if (!forceRefresh && hit && Date.now() - hit.at < 45_000) {
        return sendJson(res, 200, hit.data);
      }
      const data = await buildDashboardPayload({ requestedRoundId: roundId, forceRefresh });
      dashboardCache.set(cacheKey, { at: Date.now(), data });
      return sendJson(res, 200, data);
    }

    if (url.pathname === '/api/preferences' && req.method === 'POST') {
      const input = await readJsonBody(req);
      const current = loadPreferences();
      const validModes = ['auto', ...STRATEGY_IDS, 'custom'];
      if (input.selectedMode && !validModes.includes(input.selectedMode)) {
        return sendJson(res, 400, { error: `未知的策略模式: ${input.selectedMode}` });
      }

      const next = { ...current };
      if (input.selectedMode) next.selectedMode = input.selectedMode;
      if (input.groupSizeK != null) {
        next.groupSizeK = Math.max(2, Math.min(30, Math.round(toFloat(input.groupSizeK, 8))));
      }
      if (input.customStrategy && typeof input.customStrategy === 'object') {
        next.customStrategy = {
          ...current.customStrategy,
          ...input.customStrategy,
          weights: {
            ...current.customStrategy.weights,
            ...(input.customStrategy.weights || {}),
          },
        };
      }
      if (input.roundId && input.constraints && typeof input.constraints === 'object') {
        next.constraintsByRound = {
          ...(current.constraintsByRound || {}),
          [input.roundId]: {
            mustHaveIds: Array.isArray(input.constraints.mustHaveIds)
              ? input.constraints.mustHaveIds.map(Number).filter(Number.isFinite)
              : [],
            excludeIds: Array.isArray(input.constraints.excludeIds)
              ? input.constraints.excludeIds.map(Number).filter(Number.isFinite)
              : [],
          },
        };
      }

      savePreferences(next);
      dashboardCache.clear();
      const data = await buildDashboardPayload({
        requestedRoundId: input.roundId || null,
        forceRefresh: false,
      });
      return sendJson(res, 200, data);
    }

    if (url.pathname === '/api/submit' && req.method === 'POST') {
      const input = await readJsonBody(req);
      const authErr = checkSubmitToken(req, input.submitToken);
      if (authErr) return sendJson(res, authErr.status, { error: authErr.error });

      const roundId = String(input.roundId || '').trim();
      if (!roundId) return sendJson(res, 400, { error: '缺少 roundId' });

      let picksToSubmit = input.picks;
      let strategyId = input.strategyId || 'manual';

      // If caller didn't pass explicit picks map, compute current active strategy picks for roundId
      if (!picksToSubmit || typeof picksToSubmit !== 'object' || !Object.keys(picksToSubmit).length) {
        const dash = await buildDashboardPayload({ requestedRoundId: roundId, forceRefresh: true });
        const chosenStrat =
          (input.strategyId && dash.allStrategies[input.strategyId]) || dash.activeStrategy;
        picksToSubmit = chosenStrat?.picks;
        strategyId = chosenStrat?.id || dash.activeStrategyId;
      }

      const client = await getSharedChosen1Client();
      const submitRes = await client.submitRoundPicks(roundId, picksToSubmit);
      recordSubmissionAudit({
        roundId: submitRes.roundId,
        event: submitRes.event,
        strategyId,
        pickCount: submitRes.pickCount,
        receipt: submitRes.receipt,
      });

      dashboardCache.clear();
      const updatedDashboard = await buildDashboardPayload({
        requestedRoundId: roundId,
        forceRefresh: false,
      });

      return sendJson(res, 200, {
        ok: true,
        message: `已使用 drand 时间锁加密并同步提交 GW${submitRes.event}（共 ${submitRes.pickCount} 场，回读校验通过）`,
        submission: submitRes,
        dashboard: updatedDashboard,
      });
    }

    if (url.pathname === '/api/strategy-profiles' && req.method === 'GET') {
      return sendJson(res, 200, { profiles: STRATEGY_PROFILES });
    }

    // Static assets serving (for local `npm start`; on Vercel `public/` is served at CDN edge)
    const relUrl = decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname);
    const resolved = path.resolve(PUBLIC_DIR, `.${relUrl}`);
    if (!resolved.startsWith(PUBLIC_DIR)) {
      return sendJson(res, 404, { error: 'Not found' });
    }
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
      return sendJson(res, 404, { error: 'Not found' });
    }
    const ext = path.extname(resolved).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=300',
    });
    res.end(fs.readFileSync(resolved));
  } catch (err) {
    console.error('[Chosen-One-Lab Error]', err);
    sendJson(res, 500, { error: err?.message || 'Internal Server Error' });
  }
}

// Start local HTTP server only when executed directly (`node src/server.mjs`)
const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  const cfg = getAppConfig();
  const host = process.env.BIND_HOST || '127.0.0.1';
  const server = http.createServer(handleRequest);
  server.listen(cfg.port, host, () => {
    console.log(`Chosen One Strategy Lab running at http://${host}:${cfg.port}`);
  });
}
