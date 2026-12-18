import { readDataJson, writeDataJson } from './config.mjs';
import {
  STRATEGY_IDS,
  STRATEGY_PROFILES,
  computeExpertPredictionLoss,
  simulateWhatIfOnSettledRound,
} from './engine.mjs';
import { POS_MAP, toFloat } from './data-sources.mjs';

const PREFS_PATH = 'data/history/preferences.json';
const WHATIF_PATH = 'data/history/whatif-history.json';
const OPPONENTS_PATH = 'data/opponents/pick-archive.json';

// Legacy strategy ID migration map (so old preferences/history seamlessly map to v2.0 5-strategy IDs)
const LEGACY_STRAT_MAP = {
  elevenify_odds: 'pool_scavenger',
  fortress_antichalk: 'blindspot_sniper',
};

export function normalizeStrategyId(sid, fallback = 'balanced_v1') {
  if (!sid) return fallback;
  if (sid === 'auto' || sid === 'custom' || STRATEGY_PROFILES[sid]) return sid;
  if (LEGACY_STRAT_MAP[sid]) return LEGACY_STRAT_MAP[sid];
  return fallback;
}

export const DEFAULT_PREFERENCES = {
  selectedMode: 'balanced_v1',
  selectedModeByLeague: {
    '1': 'balanced_v1',    // 分组赛（南极组）默认主推：S1 二阶画像均衡方案
    '4': 'pool_scavenger', // 企鹅大乱斗默认主推：S2 分池食腐猎手
  },
  groupSizeK: 12,
  groupSizeKByLeague: {},
  customStrategy: {
    weights: { fpl: 0.42, elevenify: 0.18, odds: 0.12, whoscored: 0.28 },
    antiCollisionAlpha: 1.12,
    minStartProb: 0.60,
    superSubMultiplier: 1.05,
  },
  customStrategyByLeague: {},
  constraintsByRound: {},
};

export function loadPreferences() {
  const saved = readDataJson(PREFS_PATH, null);
  if (!saved || typeof saved !== 'object') return structuredClone(DEFAULT_PREFERENCES);
  const modeByLeague = {
    ...DEFAULT_PREFERENCES.selectedModeByLeague,
    ...(saved.selectedModeByLeague || {}),
  };
  for (const [k, v] of Object.entries(modeByLeague)) {
    modeByLeague[k] = normalizeStrategyId(v, k === '4' ? 'pool_scavenger' : 'balanced_v1');
  }
  return {
    ...structuredClone(DEFAULT_PREFERENCES),
    ...saved,
    selectedMode: normalizeStrategyId(saved.selectedMode, 'balanced_v1'),
    selectedModeByLeague: modeByLeague,
    groupSizeKByLeague: saved.groupSizeKByLeague || {},
    customStrategy: {
      ...structuredClone(DEFAULT_PREFERENCES.customStrategy),
      ...(saved.customStrategy || {}),
      weights: {
        ...DEFAULT_PREFERENCES.customStrategy.weights,
        ...(saved.customStrategy?.weights || {}),
      },
    },
    customStrategyByLeague: saved.customStrategyByLeague || {},
    constraintsByRound: saved.constraintsByRound || {},
  };
}

export function savePreferences(nextPrefs) {
  const merged = {
    ...loadPreferences(),
    ...nextPrefs,
    updatedAt: new Date().toISOString(),
  };
  writeDataJson(PREFS_PATH, merged);
  return merged;
}

export async function loadFplLiveElements(eventGw, { refresh = false } = {}) {
  const relPath = `data/external/fpl-live-gw${eventGw}.json`;
  const cached = readDataJson(relPath, null);
  const ageMs = cached?.retrievedAt ? Date.now() - Date.parse(cached.retrievedAt) : Infinity;
  if (!refresh && cached?.elements && ageMs < 30 * 60_000) {
    return cached.elements;
  }
  try {
    const res = await fetch(`https://fantasy.premierleague.com/api/event/${eventGw}/live/`, {
      headers: { 'User-Agent': 'Chosen-One-Lab/2.0', Accept: 'application/json' },
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const raw = await res.json();
    const elementsMap = {};
    for (const el of raw?.elements || []) {
      elementsMap[String(el.id)] = {
        stats: el.stats || {},
        explain: el.explain || [],
      };
    }
    writeDataJson(relPath, {
      event: eventGw,
      retrievedAt: new Date().toISOString(),
      elements: elementsMap,
    });
    return elementsMap;
  } catch {
    return cached?.elements || {};
  }
}

/**
 * 记录或结算 5 套策略在各联赛的 What-If 历史账本 + 四源预测误差 Loss
 */
export async function updateWhatIfLedger({
  round,
  leagueId = null,
  leagueName = '',
  evaluation,
  myAccountName = '',
  isDeadlinePassed = false,
  forceReevaluate = false,
}) {
  const effLeagueId = leagueId ?? round?.leagueId ?? 1;
  if (!round?.id || round.demo) return loadWhatIfSummary(effLeagueId);

  const doc = readDataJson(WHATIF_PATH, { rounds: {}, submissions: [], lossByEvent: {} }) || {
    rounds: {},
    submissions: [],
    lossByEvent: {},
  };
  doc.rounds ??= {};
  doc.submissions ??= [];
  doc.lossByEvent ??= {};

  const rKey = `${round.id}:L${effLeagueId}`;
  const existing = doc.rounds[rKey] || null;

  if (!isDeadlinePassed && evaluation?.strategies) {
    const strategySnapshots = {};
    for (const stratId of STRATEGY_IDS) {
      const s = evaluation.strategies[stratId];
      if (!s) continue;
      strategySnapshots[stratId] = {
        picks: s.picks,
        expectedEv: s.summary.totalEv,
        expectedBaseXp: s.summary.totalBaseXp,
        avgSurvivalPct: s.summary.avgSurvivalPct,
      };
    }
    doc.rounds[rKey] = {
      key: rKey,
      roundId: round.id,
      leagueId: effLeagueId,
      leagueName,
      event: round.event,
      deadline: round.deadline,
      mode: 'live_locked',
      engineVersion: '2.0',
      lockedAt: new Date().toISOString(),
      groupSizeK: evaluation.groupSizeK,
      strategies: strategySnapshots,
      settled: existing?.settled || false,
      outcomes: existing?.outcomes || null,
    };
    writeDataJson(WHATIF_PATH, doc);
  } else if (round.results?.matches?.length) {
    let entry = existing;
    const needsV2Upgrade = !entry?.strategies || entry.engineVersion !== '2.0' || forceReevaluate;
    if (needsV2Upgrade && evaluation?.strategies) {
      const strategySnapshots = {};
      for (const stratId of STRATEGY_IDS) {
        const s = evaluation.strategies[stratId];
        if (!s) continue;
        strategySnapshots[stratId] = {
          picks: s.picks,
          expectedEv: s.summary.totalEv,
          expectedBaseXp: s.summary.totalBaseXp,
          avgSurvivalPct: s.summary.avgSurvivalPct,
        };
      }
      entry = {
        key: rKey,
        roundId: round.id,
        leagueId: effLeagueId,
        leagueName,
        event: round.event,
        deadline: round.deadline,
        mode: existing?.mode === 'live_locked' ? 'live_locked' : 'retrospective_backtest',
        engineVersion: '2.0',
        lockedAt: existing?.lockedAt || new Date().toISOString(),
        groupSizeK: evaluation.groupSizeK,
        strategies: strategySnapshots,
        settled: false,
        outcomes: null,
      };
    }

    if (entry?.strategies) {
      const anyScored = round.results.matches.some(m => m.scored && !m.void);
      if (anyScored && (!entry.settled || !round.final || !entry.outcomes || needsV2Upgrade)) {
        const fplLive = await loadFplLiveElements(round.event);
        const picksById = {};
        for (const sid of STRATEGY_IDS) {
          const sObj = entry.strategies[sid];
          if (sObj?.picks) picksById[sid] = sObj.picks;
        }
        const outcomes = simulateWhatIfOnSettledRound({
          round,
          strategyPicksById: picksById,
          fplLiveElements: fplLive,
          myAccountName,
        });
        entry.outcomes = outcomes;
        entry.settled = Boolean(round.final);
        entry.settledAt = new Date().toISOString();
        doc.rounds[rKey] = entry;

        if (evaluation?.fixtures) {
          const lossReport = computeExpertPredictionLoss(evaluation, fplLive);
          if (lossReport) {
            doc.lossByEvent[String(round.event)] = {
              event: round.event,
              roundId: round.id,
              updatedAt: new Date().toISOString(),
              ...lossReport,
            };
          }
        }
        writeDataJson(WHATIF_PATH, doc);
      }
    }
  }

  return buildWhatIfSummary(doc, effLeagueId);
}

export function recordSubmissionAudit({ roundId, leagueId, leagueName, event, strategyId, pickCount, receipt }) {
  const doc = readDataJson(WHATIF_PATH, { rounds: {}, submissions: [], lossByEvent: {} }) || {
    rounds: {},
    submissions: [],
    lossByEvent: {},
  };
  doc.submissions ??= [];
  doc.submissions.unshift({
    at: new Date().toISOString(),
    roundId,
    leagueId: leagueId ?? null,
    leagueName: leagueName || null,
    event,
    strategyId,
    pickCount,
    receipt,
  });
  doc.submissions = doc.submissions.slice(0, 60);
  writeDataJson(WHATIF_PATH, doc);
}

export function loadWhatIfSummary(leagueId = null) {
  const doc = readDataJson(WHATIF_PATH, { rounds: {}, submissions: [], lossByEvent: {} }) || {
    rounds: {},
    submissions: [],
    lossByEvent: {},
  };
  return buildWhatIfSummary(doc, leagueId);
}

function buildWhatIfSummary(doc, leagueId = null) {
  const allRounds = Object.values(doc.rounds || {});
  const roundsList = allRounds
    .filter(r => {
      if (leagueId == null) return true;
      if (r.leagueId != null) return Number(r.leagueId) === Number(leagueId);
      // Legacy GW14 entry (no leagueId): include only in primary group league (league 1)
      return Number(leagueId) === 1;
    })
    .sort((a, b) => Number(a.event) - Number(b.event));

  const agg = {};
  for (const sid of STRATEGY_IDS) {
    const meta = STRATEGY_PROFILES[sid];
    agg[sid] = {
      id: sid,
      code: meta.code,
      name: meta.name,
      badge: meta.badge,
      roundsEvaluated: 0,
      liveLockedRounds: 0,
      totalPoints: 0,
      avgPoints: 0,
      totalRegretLoss: 0,
      avgRegretLoss: 0,
      firstPlaceCount: 0,
      uniqueHits: 0,
      collisions: 0,
      uniqueRatePct: 0,
      roundPoints: [],
    };
  }

  const REVERSE_LEGACY_KEY = {
    pool_scavenger: 'elevenify_odds',
    blindspot_sniper: 'fortress_antichalk',
  };

  for (const r of roundsList) {
    if (!r.outcomes) continue;
    for (const sid of STRATEGY_IDS) {
      const out = r.outcomes[sid] || (REVERSE_LEGACY_KEY[sid] ? r.outcomes[REVERSE_LEGACY_KEY[sid]] : null);
      if (!out) continue;
      const row = agg[sid];
      row.roundsEvaluated++;
      if (r.mode === 'live_locked') row.liveLockedRounds++;
      row.totalPoints = Number((row.totalPoints + out.totalPoints).toFixed(1));
      const regret = out.regretVsTopOpponent != null ? out.regretVsTopOpponent : Math.max(0, -(out.gapVsTopOpponent || 0));
      row.totalRegretLoss = Number((row.totalRegretLoss + regret).toFixed(1));
      if (out.simulatedRank === 1) row.firstPlaceCount++;
      row.uniqueHits += out.uniqueHits || 0;
      row.collisions += out.collisionCount || 0;
      row.roundPoints.push({
        roundId: r.roundId,
        leagueId: r.leagueId ?? 1,
        leagueName: r.leagueName || '',
        event: r.event,
        mode: r.mode,
        settled: r.settled,
        points: out.totalPoints,
        myActualPoints: out.myActualPoints ?? null,
        rank: out.simulatedRank,
        roomSize: out.roomSize,
        gapVsTop: out.gapVsTopOpponent,
      });
    }
  }

  const leaderboard = Object.values(agg).map(r => {
    const denom = Math.max(1, r.uniqueHits + r.collisions);
    return {
      ...r,
      avgPoints: r.roundsEvaluated > 0 ? Number((r.totalPoints / r.roundsEvaluated).toFixed(1)) : 0,
      avgRegretLoss: r.roundsEvaluated > 0 ? Number((r.totalRegretLoss / r.roundsEvaluated).toFixed(1)) : 0,
      uniqueRatePct:
        r.uniqueHits + r.collisions > 0 ? Number(((r.uniqueHits / denom) * 100).toFixed(1)) : 0,
    };
  });

  leaderboard.sort((a, b) => b.totalPoints - a.totalPoints || b.firstPlaceCount - a.firstPlaceCount);

  const defaultForLeague = Number(leagueId) === 4 ? 'pool_scavenger' : 'balanced_v1';
  const totalSettledRounds = leaderboard[0]?.roundsEvaluated || 0;
  const recommendedAutoStrategy = totalSettledRounds >= 2 ? leaderboard[0].id : defaultForLeague;

  // Aggregate 4-expert score prediction Loss across settled events
  const lossEvents = Object.values(doc.lossByEvent || {}).sort((a, b) => Number(a.event) - Number(b.event));
  const latestLoss = lossEvents.length ? lossEvents[lossEvents.length - 1] : null;

  return {
    leagueId,
    totalRoundsTracked: roundsList.length,
    totalRoundsScored: roundsList.filter(r => Boolean(r.outcomes)).length,
    recommendedAutoStrategy,
    leaderboard,
    rounds: roundsList,
    expertLossHistory: lossEvents,
    latestExpertLoss: latestLoss,
    recentSubmissions: (doc.submissions || []).slice(0, 12),
  };
}

/**
 * 归档多联赛公开的对手 Pick 历史（按 memberId 追踪改名账号 + 记录 submissionRank 早/晚提交顺位）
 */
export function archiveOpponentPicksFromRound(round, fplPlayers = [], activeLeagueMembers = [], leagueIdOverride = null) {
  if (!round?.id || round.demo || !round.results?.matches?.length) {
    return loadOpponentArchiveSummary(fplPlayers, activeLeagueMembers);
  }
  const effLeagueId = leagueIdOverride ?? round.leagueId ?? 1;
  const archiveKey = `${round.id}:L${effLeagueId}`;

  const archive = readDataJson(OPPONENTS_PATH, { roundsArchived: {}, playersByMemberKey: {}, players: {} }) || {
    roundsArchived: {},
    playersByMemberKey: {},
    players: {},
  };
  archive.roundsArchived ??= {};
  archive.playersByMemberKey ??= {};

  // One-time migration of legacy name-keyed `archive.players` (GW14) into `playersByMemberKey`
  if (archive.players && Object.keys(archive.players).length > 0) {
    for (const [legacyName, pObj] of Object.entries(archive.players)) {
      const mKey = `name:${legacyName}`;
      if (!archive.playersByMemberKey[mKey]) {
        archive.playersByMemberKey[mKey] = {
          memberId: null,
          name: legacyName,
          aliases: [],
          submissions: [],
          picks: (pObj.picks || []).map(pk => ({ ...pk, leagueId: pk.leagueId ?? 0 })),
        };
      }
    }
    delete archive.players;
  }

  if (archive.roundsArchived[archiveKey]?.final && round.final) {
    return summarizeOpponentArchive(archive, fplPlayers, activeLeagueMembers);
  }

  const fplById = new Map((fplPlayers || []).map(p => [Number(p.id), p]));
  const snapPlayerById = new Map((round.snapshot?.players || []).map(p => [Number(p.id), p]));
  const snapTeamById = new Map((round.snapshot?.teams || []).map(t => [Number(t.id), t]));
  const snapFixById = new Map((round.snapshot?.fixtures || []).map(f => [Number(f.id), f]));

  // Map slot / name -> { memberId, name, submissionRank, totalParticipants, totalPts } from results.totals
  const totals = round.results.totals || [];
  const totalParticipants = totals.length;
  const metaByName = new Map();
  for (const t of totals) {
    metaByName.set(t.name, {
      memberId: t.memberId || null,
      name: t.name,
      submissionRank: typeof t.submissionRank === 'number' ? t.submissionRank : null,
      totalParticipants,
      roundPoints: t.points != null ? Number((Number(t.points) / 4).toFixed(1)) : null,
    });
  }

  // Merge any legacy `name:<name>` bucket into `id:<memberId>` once memberId is observed!
  for (const info of metaByName.values()) {
    if (!info.memberId) continue;
    const idKey = `id:${info.memberId}`;
    const legacyKey = `name:${info.name}`;
    if (archive.playersByMemberKey[legacyKey]) {
      const oldBucket = archive.playersByMemberKey[legacyKey];
      const target = (archive.playersByMemberKey[idKey] ??= {
        memberId: info.memberId,
        name: info.name,
        aliases: [],
        submissions: [],
        picks: [],
      });
      target.picks.push(...(oldBucket.picks || []));
      delete archive.playersByMemberKey[legacyKey];
    }
  }

  // Remove old entries for this specific archiveKey before re-inserting
  for (const pObj of Object.values(archive.playersByMemberKey)) {
    pObj.picks = (pObj.picks || []).filter(pk => pk.archiveKey !== archiveKey);
    pObj.submissions = (pObj.submissions || []).filter(sb => sb.archiveKey !== archiveKey);
  }

  for (const info of metaByName.values()) {
    const mKey = info.memberId ? `id:${info.memberId}` : `name:${info.name}`;
    const bucket = (archive.playersByMemberKey[mKey] ??= {
      memberId: info.memberId,
      name: info.name,
      aliases: [],
      submissions: [],
      picks: [],
    });
    if (bucket.name !== info.name) {
      if (bucket.name && !bucket.aliases.includes(bucket.name)) bucket.aliases.push(bucket.name);
      bucket.name = info.name;
    }
    if (info.submissionRank != null && totalParticipants > 1) {
      bucket.submissions.push({
        archiveKey,
        roundId: round.id,
        event: round.event,
        leagueId: effLeagueId,
        submissionRank: info.submissionRank,
        totalParticipants,
        percentile: Number((info.submissionRank / (totalParticipants - 1)).toFixed(3)),
        roundPoints: info.roundPoints,
      });
    }
  }

  for (const m of round.results.matches) {
    if (m.void) continue;
    const fx = snapFixById.get(Number(m.fixture));
    const [hT, aT] = (fx?.teams || []).map(tid => snapTeamById.get(Number(tid)) || { short: '?' });
    const matchLabel = `${hT.short || '?'} vs ${aT.short || '?'}`;

    const counts = new Map();
    for (const ent of m.entries || []) {
      if (ent.player != null) {
        counts.set(Number(ent.player), (counts.get(Number(ent.player)) || 0) + 1);
      }
    }

    for (const ent of m.entries || []) {
      if (!ent.name || ent.player == null) continue;
      const sp = snapPlayerById.get(Number(ent.player));
      if (!sp) continue;
      const fplP = fplById.get(Number(sp.id)) || null;
      const tMeta = metaByName.get(ent.name);
      const mKey = tMeta?.memberId ? `id:${tMeta.memberId}` : `name:${ent.name}`;
      const bucket = (archive.playersByMemberKey[mKey] ??= {
        memberId: tMeta?.memberId || null,
        name: ent.name,
        aliases: [],
        submissions: [],
        picks: [],
      });

      bucket.picks.push({
        archiveKey,
        roundId: round.id,
        leagueId: effLeagueId,
        event: round.event,
        fixtureId: m.fixture,
        matchLabel,
        playerId: sp.id,
        playerName: sp.name,
        pos: POS_MAP[sp.position] || 'MID',
        ownership: toFloat(sp.ownership, 0),
        price: fplP?.price != null ? toFloat(fplP.price) : null,
        form: fplP?.form != null ? toFloat(fplP.form) : null,
        ppg: fplP?.points_per_game != null ? toFloat(fplP.points_per_game) : null,
        totalPoints: fplP?.total_points != null ? toFloat(fplP.total_points) : null,
        collided: (counts.get(Number(ent.player)) || 0) >= 2,
        barrierBroken: Boolean(ent.choice?.barrierBroken),
        points: ent.points != null ? Number((Number(ent.points) / 4).toFixed(1)) : null,
      });
    }
  }

  archive.roundsArchived[archiveKey] = {
    roundId: round.id,
    leagueId: effLeagueId,
    event: round.event,
    final: Boolean(round.final),
    updatedAt: new Date().toISOString(),
  };
  writeDataJson(OPPONENTS_PATH, archive);
  return summarizeOpponentArchive(archive, fplPlayers, activeLeagueMembers);
}

export function loadOpponentArchiveSummary(fplPlayers = [], activeLeagueMembers = []) {
  const archive = readDataJson(OPPONENTS_PATH, { roundsArchived: {}, playersByMemberKey: {} }) || {
    roundsArchived: {},
    playersByMemberKey: {},
  };
  return summarizeOpponentArchive(archive, fplPlayers, activeLeagueMembers);
}

function summarizeOpponentArchive(archive, fplPlayers = [], activeLeagueMembers = []) {
  const fplById = new Map((fplPlayers || []).map(p => [Number(p.id), p]));
  const buckets = archive.playersByMemberKey || {};

  // Sync latest names from activeLeagueMembers by memberId (e.g. dadaxiao321 -> Pluto!)
  const memberById = new Map();
  const memberByName = new Map();
  let selfMemberId = null;
  let selfName = null;

  for (const m of activeLeagueMembers || []) {
    if (m.id) memberById.set(String(m.id), m);
    if (m.name) memberByName.set(String(m.name), m);
    if (m.isSelf) {
      selfMemberId = m.id ? String(m.id) : null;
      selfName = m.name ? String(m.name) : null;
    }
  }

  const seenKeys = new Set();
  const entriesToProcess = [];

  for (const [mKey, pObj] of Object.entries(buckets)) {
    seenKeys.add(mKey);
    const matchedMember =
      (pObj.memberId && memberById.get(String(pObj.memberId))) ||
      memberByName.get(String(pObj.name)) ||
      null;
    entriesToProcess.push({
      mKey,
      pObj,
      currentName: matchedMember?.name || pObj.name,
      isInActiveLeague: Boolean(matchedMember),
      isSelf:
        (selfMemberId && pObj.memberId === selfMemberId) ||
        (selfName && (pObj.name === selfName || matchedMember?.name === selfName)),
    });
  }

  for (const m of activeLeagueMembers || []) {
    const idKey = m.id ? `id:${m.id}` : null;
    const nameKey = `name:${m.name}`;
    if ((idKey && seenKeys.has(idKey)) || seenKeys.has(nameKey)) continue;
    // Also check if any processed entry already matched this member
    if (entriesToProcess.some(e => e.currentName === m.name)) continue;
    entriesToProcess.push({
      mKey: idKey || nameKey,
      pObj: { memberId: m.id || null, name: m.name, aliases: [], submissions: [], picks: [] },
      currentName: m.name,
      isInActiveLeague: true,
      isSelf: Boolean(m.isSelf),
    });
  }

  const profiles = [];
  for (const item of entriesToProcess) {
    if (item.isSelf) continue;
    const { pObj, currentName, isInActiveLeague } = item;
    const rawPicks = pObj.picks || [];
    const aliases = [...new Set([...(pObj.aliases || []), pObj.name].filter(a => a && a !== currentName))];

    // Deduplicate identical (roundId, fixtureId, playerId) across Group + Brawl when computing preference ratios
    const uniqueDecisionMap = new Map();
    for (const pk of rawPicks) {
      const dKey = `${pk.roundId}:${pk.fixtureId}:${pk.playerId}`;
      if (!uniqueDecisionMap.has(dKey)) uniqueDecisionMap.set(dKey, pk);
    }
    const picks = [...uniqueDecisionMap.values()];

    if (!picks.length) {
      profiles.push({
        memberId: pObj.memberId || null,
        name: currentName,
        aliases,
        isInActiveLeague,
        isInMyGroup: isInActiveLeague,
        hasSamples: false,
        roundsCount: 0,
        picksCount: 0,
        avgOwnershipPct: null,
        chalkRatePct: null,
        collisionRatePct: null,
        styleTag: '新进同组 · 待首轮结算建档',
        posBreakdown: null,
        posBreakdownPct: null,
        zoneShares: null,
        posTag: '待采集',
        priceStats: null,
        priceTag: '待采集',
        pastScoreStats: null,
        pastScoreTag: '待采集',
        timingTag: '待采集提交顺位',
        dualLeagueTag: null,
        tacticalRead: '按社区双峰先验（44% 极冷 + 14% 追热）设防',
      });
      continue;
    }

    const avgOwn = picks.reduce((s, x) => s + toFloat(x.ownership), 0) / picks.length;
    const chalkCount = picks.filter(x => toFloat(x.ownership) >= 15).length;
    const ultraColdCount = picks.filter(x => toFloat(x.ownership) < 1.0).length;
    const lowCount = picks.filter(x => toFloat(x.ownership) >= 1.0 && toFloat(x.ownership) < 3.5).length;
    const midCount = picks.filter(x => toFloat(x.ownership) >= 3.5 && toFloat(x.ownership) < 15).length;
    const collideCount = rawPicks.filter(x => x.collided).length;
    const roundsSet = new Set(rawPicks.map(x => x.roundId));

    const zoneShares = {
      ultraCold: Number((ultraColdCount / picks.length).toFixed(3)),
      low: Number((lowCount / picks.length).toFixed(3)),
      mid: Number((midCount / picks.length).toFixed(3)),
      chalk: Number((chalkCount / picks.length).toFixed(3)),
    };

    // 1) 位置偏好
    const posCounts = { GKP: 0, DEF: 0, MID: 0, FWD: 0 };
    for (const pk of picks) {
      if (posCounts[pk.pos] != null) posCounts[pk.pos]++;
    }
    const posBreakdown = Object.fromEntries(
      Object.entries(posCounts).map(([k, v]) => [k, Math.round((v / picks.length) * 100)])
    );
    const [topPos, topPosPct] = Object.entries(posBreakdown).sort((a, b) => b[1] - a[1])[0];
    const posZh = { GKP: '门将', DEF: '后卫', MID: '中场', FWD: '前锋' };
    let posTag = `均衡（主${posZh[topPos]} ${topPosPct}%）`;
    if (topPosPct >= 75) posTag = `重度${posZh[topPos]}控 (${topPosPct}%)`;
    else if (topPosPct >= 55) posTag = `偏爱${posZh[topPos]} (${topPosPct}%)`;

    // 2) 价格与过往得分倾向
    const prices = [];
    const forms = [];
    const totalPtsList = [];
    for (const pk of picks) {
      const fplP = fplById.get(Number(pk.playerId));
      const priceVal = pk.price != null ? toFloat(pk.price) : fplP?.price != null ? toFloat(fplP.price) : null;
      const formVal = pk.form != null ? toFloat(pk.form) : fplP?.form != null ? toFloat(fplP.form) : null;
      const totVal =
        pk.totalPoints != null ? toFloat(pk.totalPoints) : fplP?.total_points != null ? toFloat(fplP.total_points) : null;
      if (priceVal != null && priceVal > 0) prices.push(priceVal);
      if (formVal != null) forms.push(formVal);
      if (totVal != null) totalPtsList.push(totVal);
    }

    const avgPrice = prices.length ? Number((prices.reduce((a, b) => a + b, 0) / prices.length).toFixed(1)) : null;
    const highPricePct = prices.length ? Math.round((prices.filter(x => x >= 7.0).length / prices.length) * 100) : 0;
    const lowPricePct = prices.length ? Math.round((prices.filter(x => x <= 5.5).length / prices.length) * 100) : 0;
    let priceTag = '身价均衡';
    if (avgPrice != null) {
      if (avgPrice >= 6.5 || highPricePct >= 35) priceTag = `中高价核心 · 均 £${avgPrice}m`;
      else if (avgPrice <= 5.4 || lowPricePct >= 65) priceTag = `底价淘宝型 · 均 £${avgPrice}m`;
      else priceTag = `中价实用型 · 均 £${avgPrice}m`;
    }

    const avgForm = forms.length ? Number((forms.reduce((a, b) => a + b, 0) / forms.length).toFixed(1)) : null;
    const avgPastPts = totalPtsList.length
      ? Number((totalPtsList.reduce((a, b) => a + b, 0) / totalPtsList.length).toFixed(1))
      : null;
    let pastScoreTag = '历史得分中性';
    if (avgForm != null) {
      if (avgForm >= 4.3) pastScoreTag = `追高热手型（均 Form ${avgForm}）`;
      else if (avgForm <= 2.8) pastScoreTag = `抄底冷板凳型（均 Form ${avgForm}）`;
      else pastScoreTag = `稳态均衡型（均 Form ${avgForm}）`;
    }

    // 3) 提交顺位（早交型 vs 晚交型，来自 Chosen 1 最新开放的 submissionRank！）
    const subs = pObj.submissions || [];
    let timingTag = '暂无顺位样本';
    let avgSubPct = null;
    if (subs.length > 0) {
      avgSubPct = subs.reduce((s, x) => s + toFloat(x.percentile, 0.5), 0) / subs.length;
      const latestSub = subs[subs.length - 1];
      const rankDesc = `第 ${latestSub.submissionRank + 1}/${latestSub.totalParticipants} 个交`;
      if (avgSubPct <= 0.32) timingTag = `早鸟提交型（${rankDesc}）`;
      else if (avgSubPct >= 0.68) timingTag = `压哨晚交型（${rankDesc}）`;
      else timingTag = `中段常规交卷（${rankDesc}）`;
    }

    // 4) 双榜习惯（分组赛 vs 企鹅大乱斗是否换阵）
    let dualLeagueTag = null;
    for (const rid of roundsSet) {
      const gPicks = rawPicks.filter(x => x.roundId === rid && [1, 2, 3].includes(Number(x.leagueId)));
      const bPicks = rawPicks.filter(x => x.roundId === rid && Number(x.leagueId) === 4);
      if (gPicks.length >= 5 && bPicks.length >= 5) {
        const bMap = new Map(bPicks.map(x => [x.fixtureId, x.playerId]));
        const same = gPicks.filter(x => bMap.get(x.fixtureId) === x.playerId).length;
        const pct = Math.round((same / gPicks.length) * 100);
        dualLeagueTag =
          pct >= 80 ? `双榜同阵 (${same}/${gPicks.length})` : pct <= 25 ? `双榜独立换阵 (${same}/${gPicks.length})` : `双榜半调 (${same}/${gPicks.length})`;
      }
    }

    // 5) 综合风格标签与一句博弈应对猜测
    let styleTag = '中温实力派';
    let tacticalRead = '常选 2%–12% 二线主力，同场需错开同队头号热手中场';
    if (avgOwn >= 11.0 || zoneShares.chalk >= 0.30) {
      styleTag = '高热追星派（造分池主力）';
      tacticalRead = `敢点 >15% 大热${posZh[topPos]}且追高 Form，焦点战可蹲他与别人撞车后的分池`;
    } else if (zoneShares.ultraCold >= 0.55 || avgOwn <= 1.8) {
      styleTag = '极寒滑底派（<1% 踩踏源）';
      tacticalRead = `习惯滑到底部挑 <1% 冷门${posZh[topPos]}，切忌跟他抢显眼的 0.2% 网红冷门`;
    } else if (zoneShares.chalk >= 0.10 && zoneShares.ultraCold >= 0.40) {
      styleTag = '两极分化博弈派';
      tacticalRead = '一手偷顶流超巨、一手埋 <1% 奇兵，2%–10% 次热门是他的盲区';
    }

    profiles.push({
      memberId: pObj.memberId || null,
      name: currentName,
      aliases,
      isInActiveLeague,
      isInMyGroup: isInActiveLeague,
      hasSamples: true,
      roundsCount: roundsSet.size,
      picksCount: picks.length,
      avgOwnershipPct: Number(avgOwn.toFixed(1)),
      chalkRatePct: Math.round(zoneShares.chalk * 100),
      ultraColdRatePct: Math.round(zoneShares.ultraCold * 100),
      collisionRatePct: Number(((collideCount / Math.max(1, rawPicks.length)) * 100).toFixed(0)),
      styleTag,
      zoneShares,
      posBreakdown,
      posBreakdownPct: posBreakdown,
      posTag,
      priceStats: { avgPrice, highPricePct, lowPricePct },
      priceTag,
      pastScoreStats: { avgForm, avgPastPts },
      pastScoreTag,
      timingTag,
      dualLeagueTag,
      tacticalRead,
    });
  }

  profiles.sort(
    (a, b) =>
      Number(b.isInActiveLeague) - Number(a.isInActiveLeague) ||
      Number(b.hasSamples) - Number(a.hasSamples) ||
      b.picksCount - a.picksCount ||
      a.name.localeCompare(b.name)
  );

  const inLeagueCount = profiles.filter(p => p.isInActiveLeague).length;
  return {
    status: 'active_v2',
    groupSize: inLeagueCount > 0 ? inLeagueCount + 1 : null,
    statusNote: `已启用贝叶斯对手画像预测（本榜 ${inLeagueCount} 位对手画像已实时接入撞车率与分池模拟）`,
    archivedRoundsCount: Object.keys(archive.roundsArchived || {}).length,
    profiles,
  };
}
