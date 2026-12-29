import { readDataJson, writeDataJson } from './config.mjs';
import {
  DEFAULT_OPPONENT_CALIBRATION,
  STRATEGY_IDS,
  STRATEGY_PROFILES,
  computeExpertPredictionLoss,
  simulateWhatIfOnSettledRound,
} from './engine.mjs';
import { POS_MAP, toFloat } from './data-sources.mjs';

const PREFS_PATH = 'data/history/preferences.json';
const WHATIF_PATH = 'data/history/whatif-history.json';
const OPPONENTS_PATH = 'data/opponents/pick-archive.json';
const FORECASTS_PATH = 'data/opponents/forecast-history.json';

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
    const shouldRebuildStrategies =
      !entry?.strategies || (entry.mode !== 'live_locked' && (entry.engineVersion !== '2.0' || forceReevaluate));
    if (shouldRebuildStrategies && evaluation?.strategies) {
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
        mode: 'retrospective_backtest',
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
      if (anyScored && (!entry.settled || !round.final || !entry.outcomes || shouldRebuildStrategies || forceReevaluate)) {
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

      const teamShort = snapTeamById.get(Number(sp.team))?.short || null;
      bucket.picks.push({
        archiveKey,
        roundId: round.id,
        leagueId: effLeagueId,
        event: round.event,
        fixtureId: m.fixture,
        matchLabel,
        teamAbbr: teamShort,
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

export function loadOpponentArchiveSummary(fplPlayers = [], activeLeagueMembers = [], opts = {}) {
  const archive = readDataJson(OPPONENTS_PATH, { roundsArchived: {}, playersByMemberKey: {} }) || {
    roundsArchived: {},
    playersByMemberKey: {},
  };
  return summarizeOpponentArchive(archive, fplPlayers, activeLeagueMembers, opts);
}

function buildHistoricalSupremacyMap(fplPlayers = []) {
  const fplBoot = readDataJson('data/external/fpl-bootstrap.json', null);
  const oddsDoc = readDataJson('data/external/fpljoe.json', null);
  const teams = fplBoot?.teams || [];
  const fixtures = fplBoot?.fixtures || [];
  const players = fplPlayers.length ? fplPlayers : fplBoot?.players || [];
  const teamById = new Map(teams.map(t => [Number(t.id), t]));

  const teamXg = {};
  const teamPlayed = {};
  for (const fx of fixtures) {
    if (fx.started) {
      teamPlayed[fx.team_h] = (teamPlayed[fx.team_h] || 0) + 1;
      teamPlayed[fx.team_a] = (teamPlayed[fx.team_a] || 0) + 1;
    }
  }
  for (const p of players) {
    const tid = Number(p.team_id ?? p.team);
    if (tid) teamXg[tid] = (teamXg[tid] || 0) + Math.max(0, toFloat(p.expected_goals));
  }
  const xgPm = {};
  for (const t of teams) {
    xgPm[t.id] = (teamXg[t.id] || 18) / Math.max(1, teamPlayed[t.id] || 15);
  }

  const supMap = new Map();
  for (const fx of fixtures) {
    const ev = Number(fx.event);
    const hT = teamById.get(Number(fx.team_h));
    const aT = teamById.get(Number(fx.team_a));
    if (!hT || !aT) continue;
    const fdrDiff = toFloat(fx.team_a_difficulty, 3) - toFloat(fx.team_h_difficulty, 3);
    const empGoalDiff = 0.85 * ((xgPm[hT.id] || 1.35) - (xgPm[aT.id] || 1.35)) + 0.22;
    const gwOdds = oddsDoc?.byGw?.[ev]?.fixtures || [];
    const oFx = gwOdds.find(r => r.home === hT.short_name && r.away === aT.short_name);
    let goalDiff = empGoalDiff;
    if (oFx?.odds?.homeGoals != null && oFx?.odds?.awayGoals != null) {
      goalDiff = toFloat(oFx.odds.homeGoals) - toFloat(oFx.odds.awayGoals);
    } else if (oFx?.elevenify?.homeGoals != null && oFx?.elevenify?.awayGoals != null) {
      goalDiff = toFloat(oFx.elevenify.homeGoals) - toFloat(oFx.elevenify.awayGoals);
    }
    const hSup = 0.65 * goalDiff + 0.35 * (0.55 * fdrDiff);
    supMap.set(`${ev}:${hT.short_name}`, hSup);
    supMap.set(`${ev}:${aT.short_name}`, -hSup);
  }
  return { supMap, teamById };
}

function summarizeOpponentArchive(archive, fplPlayers = [], activeLeagueMembers = [], opts = {}) {
  const excludeEvent = opts?.excludeEvent != null ? Number(opts.excludeEvent) : null;
  const excludeFixtureId = opts?.excludeFixtureId != null ? Number(opts.excludeFixtureId) : null;
  const maxEventExclusive = opts?.maxEventExclusive != null ? Number(opts.maxEventExclusive) : null;
  const standingsByName = opts?.standingsByName || null;
  const fplById = new Map((fplPlayers || []).map(p => [Number(p.id), p]));
  const { supMap, teamById } = buildHistoricalSupremacyMap(fplPlayers);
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
    // Optionally exclude a specific (event, fixtureId) or full event for leak-free backtesting!
    const uniqueDecisionMap = new Map();
    for (const pk of rawPicks) {
      if (maxEventExclusive != null && Number(pk.event) >= maxEventExclusive) continue;
      if (excludeEvent != null && Number(pk.event) === excludeEvent) {
        if (excludeFixtureId == null || Number(pk.fixtureId) === excludeFixtureId) continue;
      }
      const dKey = `${pk.roundId}:${pk.fixtureId}:${pk.playerId}`;
      if (!uniqueDecisionMap.has(dKey)) uniqueDecisionMap.set(dKey, pk);
    }
    const picks = [...uniqueDecisionMap.values()];

    if (!picks.length) {
      const stInfoEmpty = standingsByName?.get(String(currentName).toLowerCase()) || null;
      profiles.push({
        memberId: pObj.memberId || null,
        name: currentName,
        standingRank: stInfoEmpty?.pos || null,
        standingPoints: stInfoEmpty?.points ?? null,
        playerCode: stInfoEmpty?.playerCode || null,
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
        strongWeakStats: { asymCount: 0, strongSidePct: 68, weakSidePct: 32, strongHaulCount: 0, weakColdCount: 0, strongWeakTilt: 0 },
        strongWeakGroup: 'balanced',
        strongWeakTag: '强弱均衡派（先验猜测）',
        cunningStats: { cunningScore: 0.35, zoneDriftL1: 0.22, dualDiffRate: 0.35, lastCollRate: 0.30, lastMeanOwn: 5.0 },
        cunningGroup: 'adaptive',
        cunningTag: '常规微调派（待观察）',
        timingTag: '待采集提交顺位',
        dualLeagueTag: null,
        tacticalRead: '按社区双峰先验（37% 极冷 + 14% 追热 + 强弱均衡猜测）设防',
      });
      continue;
    }

    // Recency-decayed weighting (0.74^Δgw): captures latest GW16/GW17 tactical pivots while retaining historical base!
    const maxEv = Math.max(...picks.map(x => Number(x.event) || 15));
    let wSum = 0;
    let wOwnSum = 0;
    let wLogOwnSum = 0;
    const zWeighted = { ultraCold: 0, low: 0, mid: 0, chalk: 0 };
    const posWeighted = { GKP: 0, DEF: 0, MID: 0, FWD: 0 };
    let asymCount = 0;
    let asymW = 0;
    let strongW = 0;
    let strongHaulCount = 0;
    let weakColdCount = 0;

    for (const x of picks) {
      const evNum = Number(x.event) || maxEv;
      const evDiff = Math.max(0, maxEv - evNum);
      const rw = Math.pow(0.74, evDiff);
      const own = toFloat(x.ownership, 0);
      wSum += rw;
      wOwnSum += rw * own;
      wLogOwnSum += rw * Math.log(own + 0.12);
      if (own < 1.0) zWeighted.ultraCold += rw;
      else if (own < 3.5) zWeighted.low += rw;
      else if (own < 15.0) zWeighted.mid += rw;
      else zWeighted.chalk += rw;
      if (posWeighted[x.pos] != null) posWeighted[x.pos] += rw;

      const fplP = fplById.get(Number(x.playerId));
      const tAbbr = x.teamAbbr || teamById.get(Number(fplP?.team_id ?? fplP?.team))?.short_name || null;
      const sup = tAbbr ? supMap.get(`${evNum}:${tAbbr}`) ?? 0 : 0;
      if (Math.abs(sup) >= 0.48) {
        asymCount++;
        asymW += rw;
        if (sup >= 0.48) {
          strongW += rw;
          if (x.pos === 'MID' || x.pos === 'FWD' || own >= 3.5) strongHaulCount++;
        } else if (own < 3.5) {
          weakColdCount++;
        }
      }
    }

    const effWSum = Math.max(1e-6, wSum);
    const avgOwn = wOwnSum / effWSum;
    const avgLogOwn = wLogOwnSum / effWSum;
    let wLogVarSum = 0;
    for (const x of picks) {
      const rw = Math.pow(0.74, Math.max(0, maxEv - (Number(x.event) || maxEv)));
      const diff = Math.log(toFloat(x.ownership, 0) + 0.12) - avgLogOwn;
      wLogVarSum += rw * diff * diff;
    }
    const stdLogOwn = Math.sqrt(wLogVarSum / effWSum);

    const collideCount = rawPicks.filter(x => x.collided).length;
    const barrierHits = rawPicks.filter(x => x.barrierBroken).length;
    const roundsSet = new Set(rawPicks.map(x => x.roundId));

    const zoneShares = {
      ultraCold: Number((zWeighted.ultraCold / effWSum).toFixed(3)),
      low: Number((zWeighted.low / effWSum).toFixed(3)),
      mid: Number((zWeighted.mid / effWSum).toFixed(3)),
      chalk: Number((zWeighted.chalk / effWSum).toFixed(3)),
    };

    // Recent trend evolution (latest GW vs prior GWs)
    const latestGwPicks = picks.filter(x => Number(x.event) === maxEv);
    const olderGwPicks = picks.filter(x => Number(x.event) < maxEv);
    let trendTag = null;
    if (latestGwPicks.length >= 5 && olderGwPicks.length >= 5) {
      const latestMean = latestGwPicks.reduce((s, x) => s + toFloat(x.ownership), 0) / latestGwPicks.length;
      const olderMean = olderGwPicks.reduce((s, x) => s + toFloat(x.ownership), 0) / olderGwPicks.length;
      const delta = latestMean - olderMean;
      if (delta >= 3.0) trendTag = `↑ GW${maxEv}升温 (均${latestMean.toFixed(1)}%)`;
      else if (delta <= -3.0) trendTag = `↓ GW${maxEv}转冷 (均${latestMean.toFixed(1)}%)`;
      else trendTag = `→ 热度稳定 (GW${maxEv}均${latestMean.toFixed(1)}%)`;
    }

    // 1) 位置偏好（近轮加权）
    const posBreakdown = Object.fromEntries(
      Object.entries(posWeighted).map(([k, v]) => [k, Math.round((v / effWSum) * 100)])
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

    // 4) 双榜习惯（分组赛 vs 企鹅大乱斗是否换阵）与 4.2) 狡诈变招度（跨轮漂移 + 双榜伪装 + 撞车痛感反跳）
    const filteredRawPicks = rawPicks.filter(pk => {
      if (maxEventExclusive != null && Number(pk.event) >= maxEventExclusive) return false;
      if (excludeEvent != null && Number(pk.event) === excludeEvent) {
        if (excludeFixtureId == null || Number(pk.fixtureId) === excludeFixtureId) return false;
      }
      return true;
    });
    const filteredRoundsSet = new Set(filteredRawPicks.map(x => x.roundId));

    let dualLeagueTag = null;
    let dualDiffRate = 0.35;
    for (const rid of [...filteredRoundsSet].sort()) {
      const gPicks = filteredRawPicks.filter(x => x.roundId === rid && [1, 2, 3].includes(Number(x.leagueId)));
      const bPicks = filteredRawPicks.filter(x => x.roundId === rid && Number(x.leagueId) === 4);
      if (gPicks.length >= 5 && bPicks.length >= 5) {
        const bMap = new Map(bPicks.map(x => [x.fixtureId, x.playerId]));
        const same = gPicks.filter(x => bMap.get(x.fixtureId) === x.playerId).length;
        const pct = Math.round((same / gPicks.length) * 100);
        dualDiffRate = Number((1 - same / gPicks.length).toFixed(3));
        dualLeagueTag =
          pct >= 80 ? `双榜同阵 (${same}/${gPicks.length})` : pct <= 25 ? `双榜独立换阵 (${same}/${gPicks.length})` : `双榜半调 (${same}/${gPicks.length})`;
      }
    }

    const evList = [...new Set(picks.map(x => Number(x.event) || 15))].sort((a, b) => a - b);
    let zoneDriftL1 = 0.22;
    if (evList.length >= 2) {
      const rZones = evList.map(ev => {
        const sub = picks.filter(x => Number(x.event) === ev);
        const zc = { ultraCold: 0, low: 0, mid: 0, chalk: 0 };
        sub.forEach(x => zc[getZoneTag(x.ownership)]++);
        const nSub = Math.max(1, sub.length);
        return Object.fromEntries(Object.entries(zc).map(([zk, zv]) => [zk, zv / nSub]));
      });
      let dSum = 0;
      for (let i = 1; i < rZones.length; i++) {
        dSum +=
          0.5 *
          ['ultraCold', 'low', 'mid', 'chalk'].reduce((s, zk) => s + Math.abs(rZones[i][zk] - rZones[i - 1][zk]), 0);
      }
      zoneDriftL1 = Number((dSum / (rZones.length - 1)).toFixed(3));
    }

    const latestRawEv = filteredRawPicks.filter(x => Number(x.event) === maxEv);
    const lastCollRate = latestRawEv.length
      ? Number((latestRawEv.filter(x => x.collided).length / latestRawEv.length).toFixed(3))
      : 0.30;
    const lastMeanOwn = latestGwPicks.length
      ? Number((latestGwPicks.reduce((s, x) => s + toFloat(x.ownership), 0) / latestGwPicks.length).toFixed(1))
      : Number(avgOwn.toFixed(1));

    const cunningScore = Number(
      clipNum(
        0.45 * clipNum(zoneDriftL1 / 0.42, 0, 1) +
          0.25 * dualDiffRate +
          0.30 * clipNum((lastCollRate - 0.25) / 0.45, 0, 1),
        0.05,
        0.98
      ).toFixed(3)
    );
    let cunningGroup = 'adaptive';
    let cunningTag = '常规微调派';
    if (cunningScore >= 0.56 || zoneDriftL1 >= 0.34 || (dualDiffRate >= 0.80 && lastCollRate >= 0.48)) {
      cunningGroup = 'cunning';
      cunningTag =
        lastCollRate >= 0.50
          ? `狡诈变招（上轮撞${Math.round(lastCollRate * 100)}%防反跳）`
          : `狡诈变招（漂移${Math.round(zoneDriftL1 * 100)}%${dualDiffRate >= 0.7 ? '·双榜伪装' : ''}）`;
    } else if (cunningScore <= 0.32) {
      cunningGroup = 'steady';
      cunningTag = '耿直定式派（跨轮稳定）';
    }

    // 4.5) 强弱心态画像（强队虐菜暴分 vs 弱旅低负博冷；小样本结合热度/Form 贝叶斯猜测）
    const empStrongRate = asymW > 0 ? strongW / asymW : 0.68;
    const psychGuessRate = clipNum(
      0.68 + 0.18 * (zoneShares.chalk + 0.35 * zoneShares.mid - 0.50 * zoneShares.ultraCold) + 0.03 * ((avgForm ?? 3.6) - 3.6),
      0.44,
      0.88
    );
    const asymTrust = asymW / (asymW + 5.0);
    const blendedStrongRate = asymTrust * empStrongRate + (1 - asymTrust) * psychGuessRate;
    const strongWeakTilt = Number(clipNum((blendedStrongRate - 0.68) / 0.18, -1.0, 1.0).toFixed(3));
    const strongSidePct = Math.round((asymCount >= 3 ? empStrongRate : blendedStrongRate) * 100);
    const weakSidePct = 100 - strongSidePct;

    let strongWeakGroup = 'balanced';
    let strongWeakTag = `强弱均衡派（强队 ${strongSidePct}%）`;
    if (strongWeakTilt >= 0.25 || (asymCount >= 4 && strongSidePct >= 75)) {
      strongWeakGroup = 'strong_haul';
      strongWeakTag = `强队暴分派（强弱局 ${strongSidePct}% 押强队）`;
    } else if (strongWeakTilt <= -0.22 || (asymCount >= 4 && weakSidePct >= 44)) {
      strongWeakGroup = 'weak_cold';
      strongWeakTag = `弱队博冷派（强弱局 ${weakSidePct}% 搏弱旅）`;
    }

    // 5) 综合风格标签与一句博弈应对猜测
    let styleTag = '中温实力派';
    let tacticalRead =
      strongWeakGroup === 'strong_haul'
        ? '强弱分明局惯押强队攻击手冲暴分，可反向选弱旅抗压门卫或强队 0 指向后卫吃池'
        : strongWeakGroup === 'weak_cold'
          ? '强弱悬殊局爱逆向搏弱旅低持冷门，同场切忌抢弱队显眼冷门中场'
          : '常选 2%–12% 二线主力，同场需错开同队头号热手中场';
    if (avgOwn >= 11.0 || zoneShares.chalk >= 0.30) {
      styleTag = '高热追星派（造分池主力）';
      tacticalRead = `敢点 >15% 大热${posZh[topPos]}冲暴分（强弱局 ${strongSidePct}% 选强队），焦点战蹲他撞车后的加权分池`;
    } else if (zoneShares.ultraCold >= 0.55 || avgOwn <= 1.8) {
      styleTag = '极寒滑底派（<1% 踩踏源）';
      tacticalRead = `习惯滑到底部挑 <1% 冷门（强弱局 ${weakSidePct}% 搏弱旅），切忌跟他撞 <1% 热门冷门中场`;
    } else if (zoneShares.chalk >= 0.10 && zoneShares.ultraCold >= 0.40) {
      styleTag = '两极分化博弈派';
      tacticalRead = '强弱局偷顶流暴分、均势局埋 <1% 冷门中场，2%–10% 后防主力是其盲区';
    }

    const stInfo = standingsByName?.get(String(currentName).toLowerCase()) || null;

    profiles.push({
      memberId: pObj.memberId || null,
      name: currentName,
      standingRank: stInfo?.pos || null,
      standingPoints: stInfo?.points ?? null,
      playerCode: stInfo?.playerCode || null,
      aliases,
      isInActiveLeague,
      isInMyGroup: isInActiveLeague,
      hasSamples: true,
      roundsCount: roundsSet.size,
      picksCount: picks.length,
      avgOwnershipPct: Number(avgOwn.toFixed(1)),
      avgLogOwn: Number(avgLogOwn.toFixed(3)),
      stdLogOwn: Number(stdLogOwn.toFixed(3)),
      chalkRatePct: Math.round(zoneShares.chalk * 100),
      ultraColdRatePct: Math.round(zoneShares.ultraCold * 100),
      collisionRatePct: Number(((collideCount / Math.max(1, rawPicks.length)) * 100).toFixed(0)),
      barrierHits,
      trendTag,
      styleTag,
      zoneShares,
      posBreakdown,
      posBreakdownPct: posBreakdown,
      posTag,
      priceStats: { avgPrice, highPricePct, lowPricePct },
      priceTag,
      pastScoreStats: { avgForm, avgPastPts },
      pastScoreTag,
      strongWeakStats: {
        asymCount,
        strongSidePct,
        weakSidePct,
        strongHaulCount,
        weakColdCount,
        strongWeakTilt,
      },
      strongWeakGroup,
      strongWeakTag,
      cunningStats: {
        cunningScore,
        zoneDriftL1,
        dualDiffRate,
        lastCollRate,
        lastMeanOwn,
      },
      cunningGroup,
      cunningTag,
      timingTag,
      dualLeagueTag,
      tacticalRead,
      recentPicks: [...picks]
        .sort((a, b) => Number(b.event) - Number(a.event) || Number(a.fixtureId) - Number(b.fixtureId))
        .slice(0, 20)
        .map(pk => ({
          roundId: pk.roundId,
          event: pk.event,
          fixtureId: pk.fixtureId,
          matchLabel: pk.matchLabel,
          playerId: pk.playerId,
          code: fplById.get(Number(pk.playerId))?.code ?? null,
          playerName: pk.playerName,
          pos: pk.pos,
          ownership: Number(toFloat(pk.ownership, 0).toFixed(1)),
          price: pk.price,
          form: pk.form,
          collided: Boolean(pk.collided),
          points: pk.points,
        })),
    });
  }

  profiles.sort(
    (a, b) =>
      Number(b.isInActiveLeague) - Number(a.isInActiveLeague) ||
      (a.standingRank ?? 999) - (b.standingRank ?? 999) ||
      Number(b.hasSamples) - Number(a.hasSamples) ||
      b.picksCount - a.picksCount ||
      a.name.localeCompare(b.name)
  );

  const inLeagueCount = profiles.filter(p => p.isInActiveLeague).length;
  return {
    status: 'active_v3',
    groupSize: inLeagueCount > 0 ? inLeagueCount + 1 : null,
    statusNote: `已启用 v3.0 对手 Top-3 概率预测驱动引擎（本榜 ${inLeagueCount} 位对手独立预测已实时接入数学求解）`,
    archivedRoundsCount: Object.keys(archive.roundsArchived || {}).length,
    profiles,
  };
}

function getZoneTag(own) {
  const v = toFloat(own, 0);
  if (v < 1.0) return 'ultraCold';
  if (v < 3.5) return 'low';
  if (v < 15.0) return 'mid';
  return 'chalk';
}

function clipNum(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

export function loadForecastCalibration() {
  const doc = readDataJson(FORECASTS_PATH, null);
  if (!doc?.calibration) {
    return { ...DEFAULT_OPPONENT_CALIBRATION, auditedSamples: 0, iterationNotes: [] };
  }
  // Always keep v4.1 structural priors (shrinkK, posExp, coldMidBoost, strong-weak gains) from DEFAULT_OPPONENT_CALIBRATION
  return {
    ...DEFAULT_OPPONENT_CALIBRATION,
    temperature: doc.calibration.temperature ?? DEFAULT_OPPONENT_CALIBRATION.temperature,
    subBoost: doc.calibration.subBoost ?? DEFAULT_OPPONENT_CALIBRATION.subBoost,
    logOwnGain: doc.calibration.logOwnGain ?? DEFAULT_OPPONENT_CALIBRATION.logOwnGain,
    auditedSamples: doc.calibration.auditedSamples ?? 0,
    updatedAt: doc.calibration.updatedAt ?? null,
    iterationNotes: doc.calibration.iterationNotes || [],
    perOpponentTemp: {
      ...DEFAULT_OPPONENT_CALIBRATION.perOpponentTemp,
      ...(doc.calibration.perOpponentTemp || {}),
    },
  };
}

/**
 * 赛后复盘核对器：将锁定的「每位对手单场 Top-3 概率预测」与「实际对手选人」逐一比对
 * 输出：整体 Top-1 / Top-3 / Top-5 命中率、预测覆盖率校准偏差、Brier / NLL、撞车热点召回率、单名对手成绩单与未命中归因
 */
export function auditOpponentForecastOnSettledRound({
  round,
  forecastFixtures = [],
  fplPlayers = [],
  myAccountName = '',
}) {
  const results = round?.results;
  if (!results?.matches?.length || !forecastFixtures.length) return null;

  const snapTeamById = new Map((round.snapshot?.teams || []).map(t => [Number(t.id), t]));
  const snapPlayerById = new Map((round.snapshot?.players || []).map(p => [Number(p.id), p]));
  const snapFixById = new Map((round.snapshot?.fixtures || []).map(f => [Number(f.id), f]));
  const fplById = new Map((fplPlayers || []).map(p => [Number(p.id), p]));
  const fxForecastById = new Map(forecastFixtures.map(f => [Number(f.fixtureId), f]));

  // Map current/previous names & memberId from totals
  const memberIdByName = new Map();
  for (const t of results.totals || []) {
    if (t.name && t.memberId) memberIdByName.set(String(t.name).toLowerCase(), String(t.memberId));
  }

  let evaluated = 0;
  let top1Hits = 0;
  let top3Hits = 0;
  let top5Hits = 0;
  let posHits = 0;
  let zoneHits = 0;
  let sumTop3Cov = 0;
  let sumNll = 0;
  let sumBrier = 0;
  let actualCollisionsCount = 0;
  let predictedHotspotHits = 0;
  let totalPredictedHotspots = 0;

  const oppMap = new Map();
  const byFixture = [];

  for (const m of results.matches) {
    if (m.void) continue;
    // Allow immediate post-DDL audit as soon as opponent picks are revealed (even before matches finish/score!)
    const hasRevealedEntries = (m.entries || []).some(e => e.player != null);
    if (!hasRevealedEntries) continue;
    const fxF = fxForecastById.get(Number(m.fixture));
    if (!fxF) continue;

    const fxSnap = snapFixById.get(Number(m.fixture));
    const [hT, aT] = (fxSnap?.teams || []).map(tid => snapTeamById.get(Number(tid)) || { short: '?' });
    const matchLabel = fxF.matchLabel || `${hT.short || '?'} vs ${aT.short || '?'}`;

    const counts = new Map();
    for (const ent of m.entries || []) {
      if (ent.player != null) counts.set(Number(ent.player), (counts.get(Number(ent.player)) || 0) + 1);
    }

    const actualCollisionIds = [...counts.entries()].filter(([, cnt]) => cnt >= 2).map(([pid]) => pid);
    const predHotspotIds = new Set(
      (fxF.forecastRadar?.mostTargetedPlayers || []).slice(0, 3).map(x => Number(x.playerId))
    );
    const hotspotHitInMatch = actualCollisionIds.filter(pid => predHotspotIds.has(pid)).length;
    actualCollisionsCount += actualCollisionIds.length;
    predictedHotspotHits += hotspotHitInMatch;
    totalPredictedHotspots += predHotspotIds.size;

    // Index opponent forecasts by memberId and lowercase name
    const predByMemberId = new Map();
    const predByName = new Map();
    for (const ofItem of fxF.opponents || []) {
      if (ofItem.memberId) predByMemberId.set(String(ofItem.memberId), ofItem);
      if (ofItem.name) predByName.set(String(ofItem.name).toLowerCase(), ofItem);
    }

    let matchEval = 0;
    let matchTop3Hits = 0;

    for (const ent of m.entries || []) {
      if (!ent.name || ent.player == null) continue;
      if (myAccountName && String(ent.name).toLowerCase() === String(myAccountName).toLowerCase()) continue;

      const mId = memberIdByName.get(String(ent.name).toLowerCase()) || null;
      const pred =
        (mId && predByMemberId.get(mId)) || predByName.get(String(ent.name).toLowerCase()) || null;
      if (!pred) continue;

      const actualPid = Number(ent.player);
      const sp = snapPlayerById.get(actualPid);
      const fp = fplById.get(actualPid);
      const actualPos = POS_MAP[sp?.position] || fp?.pos || 'MID';
      const actualOwn = toFloat(sp?.ownership ?? fp?.selected_by_percent, 0);
      const actualZone = getZoneTag(actualOwn);
      const actualCollided = (counts.get(actualPid) || 0) >= 2;
      const actualStarts = toFloat(fp?.starts, 10);

      const top10 = pred.top10 || pred.top3 || [];
      const rankIdx = top10.findIndex(x => Number(x.playerId) === actualPid);
      const actualPredRank = rankIdx >= 0 ? rankIdx + 1 : null;

      let pActual;
      if (pred.probByPid && pred.probByPid[actualPid] != null) {
        pActual = Math.max(1e-5, toFloat(pred.probByPid[actualPid], 0.001));
      } else if (rankIdx >= 0) {
        pActual = Math.max(1e-5, toFloat(top10[rankIdx].prob, 0.01));
      } else {
        const top10Mass = top10.reduce((s, x) => s + toFloat(x.prob, 0), 0);
        const remCount = Math.max(5, toFloat(pred.activeCandidateCount, 30) - top10.length);
        pActual = Math.max(0.0005, (1.0 - Math.min(0.98, top10Mass)) / remCount);
      }

      const nll = -Math.log(Math.max(1e-5, pActual));
      const brier = Math.max(0, toFloat(pred.sumProbSq, 0.06) - 2 * pActual + 1);
      const top3Cov = toFloat(pred.top3CoveragePct, 30) / 100;

      const top3PosSet = new Set((pred.top3 || []).map(x => x.pos));
      const top3ZoneSet = new Set((pred.top3 || []).map(x => getZoneTag(x.ownership)));
      const isPosHit = top3PosSet.has(actualPos);
      const isZoneHit = top3ZoneSet.has(actualZone);

      let hitStatus = 'MISS';
      if (actualPredRank === 1) {
        hitStatus = 'HIT_1';
        top1Hits++;
        top3Hits++;
        top5Hits++;
        matchTop3Hits++;
      } else if (actualPredRank === 2) {
        hitStatus = 'HIT_2';
        top3Hits++;
        top5Hits++;
        matchTop3Hits++;
      } else if (actualPredRank === 3) {
        hitStatus = 'HIT_3';
        top3Hits++;
        top5Hits++;
        matchTop3Hits++;
      } else if (actualPredRank != null && actualPredRank <= 5) {
        hitStatus = 'HIT_5';
        top5Hits++;
      }

      // Attribute why a MISS happened so iterative calibration knows what to adjust
      let missCode = null;
      let missReason = null;
      if (hitStatus === 'MISS' || hitStatus === 'HIT_5') {
        const predMainZone = getZoneTag(pred.top3?.[0]?.ownership);
        const predMainPos = pred.top3?.[0]?.pos || 'MID';
        if (actualStarts <= 5 && actualOwn < 2.0) {
          missCode = 'sub_surprise';
          missReason = `低首发/1.5x替补奇兵(${actualStarts}次首发)`;
        } else if (!isZoneHit && actualOwn >= 15 && predMainZone === 'ultraCold') {
          missCode = 'chalk_surprise';
          missReason = `极寒派突然偷大热(${actualOwn}%)`;
        } else if (!isZoneHit && actualOwn < 1.0 && (predMainZone === 'chalk' || predMainZone === 'mid')) {
          missCode = 'cold_surprise';
          missReason = `偏热派突然买极冷(${actualOwn}%)`;
        } else if (!isPosHit) {
          missCode = 'pos_miss';
          missReason = `位置偏差(预${predMainPos}→实${actualPos})`;
        } else if (!isZoneHit) {
          missCode = 'zone_miss';
          missReason = `热度区间偏差(实${actualOwn}%)`;
        } else {
          missCode = 'same_bucket_other';
          missReason = `同区间内选了其他人(${actualPos}/${actualOwn}%)`;
        }
      }

      evaluated++;
      matchEval++;
      if (isPosHit) posHits++;
      if (isZoneHit) zoneHits++;
      sumTop3Cov += top3Cov;
      sumNll += nll;
      sumBrier += brier;

      const oppKey = pred.memberId ? `id:${pred.memberId}` : `name:${pred.name}`;
      const oRow =
        oppMap.get(oppKey) ||
        {
          oppKey,
          memberId: pred.memberId || mId || null,
          name: pred.name || ent.name,
          styleTag: pred.styleTag || '',
          evaluated: 0,
          top1Hits: 0,
          top3Hits: 0,
          top5Hits: 0,
          posHits: 0,
          zoneHits: 0,
          sumTop3Cov: 0,
          sumNll: 0,
          sumBrier: 0,
          missBreakdown: {
            pos_miss: 0,
            zone_miss: 0,
            sub_surprise: 0,
            chalk_surprise: 0,
            cold_surprise: 0,
            same_bucket_other: 0,
          },
          matchComparisons: [],
        };

      oRow.evaluated++;
      if (actualPredRank === 1) oRow.top1Hits++;
      if (actualPredRank != null && actualPredRank <= 3) oRow.top3Hits++;
      if (actualPredRank != null && actualPredRank <= 5) oRow.top5Hits++;
      if (isPosHit) oRow.posHits++;
      if (isZoneHit) oRow.zoneHits++;
      oRow.sumTop3Cov += top3Cov;
      oRow.sumNll += nll;
      oRow.sumBrier += brier;
      if (missCode && oRow.missBreakdown[missCode] != null) oRow.missBreakdown[missCode]++;

      oRow.matchComparisons.push({
        fixtureId: m.fixture,
        matchLabel,
        predictedTop3: (pred.top3 || []).map(x => ({
          rank: x.rank,
          playerId: x.playerId,
          name: x.name,
          pos: x.pos,
          ownership: x.ownership,
          probPct: x.probPct,
        })),
        actualPick: {
          playerId: actualPid,
          code: sp?.code ?? fp?.code ?? null,
          name: sp?.name || fp?.web_name || String(actualPid),
          pos: actualPos,
          ownership: Number(actualOwn.toFixed(1)),
          collided: actualCollided,
        },
        actualPredRank,
        actualPredProbPct: Number((pActual * 100).toFixed(1)),
        hitStatus,
        missReason,
      });
      oppMap.set(oppKey, oRow);
    }

    byFixture.push({
      fixtureId: m.fixture,
      matchLabel,
      evaluatedInMatch: matchEval,
      top3HitsInMatch: matchTop3Hits,
      top3HitRatePct: matchEval ? Number(((matchTop3Hits / matchEval) * 100).toFixed(1)) : 0,
      predictedHotspots: (fxF.forecastRadar?.mostTargetedPlayers || []).slice(0, 3).map(x => ({
        playerId: x.playerId,
        name: x.name,
        top3Mentions: x.top3Mentions,
        collideProbPct: x.collideProbPct,
      })),
      actualCollisions: actualCollisionIds.map(pid => ({
        playerId: pid,
        name: snapPlayerById.get(pid)?.name || String(pid),
        count: counts.get(pid),
      })),
      hotspotHitCount: hotspotHitInMatch,
    });
  }

  const byOpponent = [...oppMap.values()]
    .map(o => {
      const n = Math.max(1, o.evaluated);
      const t3Rate = (o.top3Hits / n) * 100;
      const expCov = (o.sumTop3Cov / n) * 100;
      const gap = t3Rate - expCov;
      const mb = o.missBreakdown;
      let advice = '概率校准良好，保持当前风格权重';
      if (mb.sub_surprise >= 2) {
        advice = '高频偷低首发 1.5x 替补奇兵，下轮适当提升替补权重并微降温度';
      } else if (mb.chalk_surprise >= 2) {
        advice = '冷门标签下存在反手偷大热倾向，下轮放宽大热尾部先验';
      } else if (mb.cold_surprise >= 2) {
        advice = '偏热标签下会突然买 <1% 极冷，下轮放宽极寒区先验';
      } else if (mb.pos_miss >= 3) {
        advice = '位置切换频繁，下轮降低单一位置锁定惩罚、提高平滑度';
      } else if (gap <= -12) {
        advice = 'Top-3 预测偏激进（实际命中低于预期概率），下轮降低个体温度 τ 使分布更稳健';
      } else if (gap >= 12) {
        advice = '风格极其稳定（实际命中高于预期概率），下轮提高个体温度 τ 增强精准锁定';
      }

      return {
        oppKey: o.oppKey,
        memberId: o.memberId,
        name: o.name,
        styleTag: o.styleTag,
        evaluated: o.evaluated,
        top1Hits: o.top1Hits,
        top3Hits: o.top3Hits,
        top5Hits: o.top5Hits,
        top1HitRatePct: Number(((o.top1Hits / n) * 100).toFixed(1)),
        top3HitRatePct: Number(t3Rate.toFixed(1)),
        top5HitRatePct: Number(((o.top5Hits / n) * 100).toFixed(1)),
        expectedTop3CoveragePct: Number(expCov.toFixed(1)),
        calibrationGapPct: Number(gap.toFixed(1)),
        posHitRatePct: Number(((o.posHits / n) * 100).toFixed(1)),
        zoneHitRatePct: Number(((o.zoneHits / n) * 100).toFixed(1)),
        avgNll: Number((o.sumNll / n).toFixed(3)),
        avgBrier: Number((o.sumBrier / n).toFixed(3)),
        missBreakdown: mb,
        iterationAdvice: advice,
        matchComparisons: o.matchComparisons,
      };
    })
    .sort((a, b) => b.top3HitRatePct - a.top3HitRatePct || a.avgBrier - b.avgBrier);

  const nTot = Math.max(1, evaluated);
  const top3HitRatePct = Number(((top3Hits / nTot) * 100).toFixed(1));
  const expectedTop3CoveragePct = Number(((sumTop3Cov / nTot) * 100).toFixed(1));

  return {
    auditedAt: new Date().toISOString(),
    final: Boolean(round.final),
    overall: {
      evaluated,
      top1Hits,
      top1HitRatePct: Number(((top1Hits / nTot) * 100).toFixed(1)),
      top3Hits,
      top3HitRatePct,
      expectedTop3CoveragePct,
      calibrationGapPct: Number((top3HitRatePct - expectedTop3CoveragePct).toFixed(1)),
      top5Hits,
      top5HitRatePct: Number(((top5Hits / nTot) * 100).toFixed(1)),
      posHitRatePct: Number(((posHits / nTot) * 100).toFixed(1)),
      zoneHitRatePct: Number(((zoneHits / nTot) * 100).toFixed(1)),
      avgNll: Number((sumNll / nTot).toFixed(3)),
      avgBrier: Number((sumBrier / nTot).toFixed(3)),
      actualCollisionsCount,
      predictedHotspotHits,
      collisionRecallPct: actualCollisionsCount
        ? Number(((predictedHotspotHits / actualCollisionsCount) * 100).toFixed(1))
        : 0,
      collisionPrecisionPct: totalPredictedHotspots
        ? Number(((predictedHotspotHits / totalPredictedHotspots) * 100).toFixed(1))
        : 0,
    },
    byOpponent,
    byFixture,
  };
}

/**
 * 迭代校准器：根据历史已复盘的预测命中率与校准偏差，自动计算下一轮温和、有界的贝叶斯迭代参数
 */
function recomputeForecastCalibration(doc) {
  const auditedEntries = Object.values(doc.rounds || []).filter(r => r.audit?.overall?.evaluated > 0);
  if (!auditedEntries.length) {
    return { ...DEFAULT_OPPONENT_CALIBRATION, auditedSamples: 0, iterationNotes: ['暂无已复盘轮次，使用 GW15 校准默认先验'] };
  }

  let totN = 0;
  let totTop3Hits = 0;
  let totExpCov = 0;
  let totSubSurprise = 0;
  let totZoneMiss = 0;
  const oppAgg = new Map();

  for (const r of auditedEntries) {
    const ov = r.audit.overall;
    totN += ov.evaluated;
    totTop3Hits += ov.top3Hits;
    totExpCov += (ov.expectedTop3CoveragePct / 100) * ov.evaluated;
    for (const o of r.audit.byOpponent || []) {
      totSubSurprise += o.missBreakdown?.sub_surprise || 0;
      totZoneMiss += (o.missBreakdown?.zone_miss || 0) + (o.missBreakdown?.chalk_surprise || 0) + (o.missBreakdown?.cold_surprise || 0);
      const rec = oppAgg.get(o.oppKey) || { n: 0, hits3: 0, expCovSum: 0, name: o.name };
      rec.n += o.evaluated;
      rec.hits3 += o.top3Hits;
      rec.expCovSum += (o.expectedTop3CoveragePct / 100) * o.evaluated;
      oppAgg.set(o.oppKey, rec);
    }
  }

  const actualTop3Rate = totTop3Hits / Math.max(1, totN);
  const expTop3Rate = totExpCov / Math.max(1, totN);
  const gap = actualTop3Rate - expTop3Rate; // positive = underconfident; negative = overconfident

  // Gentle damped temperature adjustment (bounded [0.85, 1.20])
  const sampleTrust = clipNum(totN / (totN + 60), 0.25, 0.85);
  const globalTemp = Number(clipNum(1.0 + sampleTrust * gap * 0.85, 0.85, 1.20).toFixed(3));

  const subSurpriseRate = totSubSurprise / Math.max(1, totN);
  const subBoost = Number(
    clipNum(DEFAULT_OPPONENT_CALIBRATION.subBoost + (subSurpriseRate - 0.10) * 0.6, 0.40, 0.80).toFixed(3)
  );
  const zoneMissRate = totZoneMiss / Math.max(1, totN);
  const logOwnGain = Number(
    clipNum(DEFAULT_OPPONENT_CALIBRATION.logOwnGain - (zoneMissRate - 0.25) * 0.25, 0.05, 0.24).toFixed(3)
  );

  const perOpponentTemp = {};
  for (const [oppKey, rec] of oppAgg.entries()) {
    if (rec.n < 8) continue;
    const oGap = rec.hits3 / rec.n - rec.expCovSum / rec.n;
    const oTrust = clipNum(rec.n / (rec.n + 20), 0.25, 0.70);
    const tVal = Number(clipNum(globalTemp + oTrust * oGap * 0.75, 0.82, 1.22).toFixed(2));
    if (Math.abs(tVal - globalTemp) >= 0.03) {
      perOpponentTemp[oppKey] = tVal;
    }
  }

  const notes = [
    `累计复盘 ${totN} 条对手单场选人：实际 Top-3 命中率 ${(actualTop3Rate * 100).toFixed(1)}% vs 预测概率 ${(expTop3Rate * 100).toFixed(1)}%（偏差 ${gap >= 0 ? '+' : ''}${(gap * 100).toFixed(1)}%）`,
    `自动迭代全局温度 τ=${globalTemp}、1.5x 替补权重=${subBoost}、连续持有率贴合=${logOwnGain}（个性化微调 ${Object.keys(perOpponentTemp).length} 位对手）`,
  ];

  return {
    ...DEFAULT_OPPONENT_CALIBRATION,
    temperature: globalTemp,
    subBoost,
    logOwnGain,
    perOpponentTemp,
    auditedSamples: totN,
    updatedAt: new Date().toISOString(),
    iterationNotes: notes,
  };
}

/**
 * 锁定赛前对手 Top-3 预测快照 + 赛后自动核对命中率并更新迭代校准参数
 */
export function updateOpponentForecastLedger({
  round,
  leagueId = 1,
  leagueName = '',
  evaluation = null,
  customForecastFixtures = null,
  fplPlayers = [],
  myAccountName = '',
  isDeadlinePassed = false,
  modeOverride = null,
  forceReevaluate = false,
}) {
  const doc = readDataJson(FORECASTS_PATH, { rounds: {}, calibration: null }) || {
    rounds: {},
    calibration: null,
  };
  doc.rounds ??= {};

  const effLeagueId = Number(leagueId || round?.leagueId || 1);
  const rKey = `${round.id}:L${effLeagueId}`;
  const existing = doc.rounds[rKey] || null;

  const compactFixtures =
    customForecastFixtures ||
    (evaluation?.fixtures || []).map(fx => ({
      fixtureId: fx.fixtureId,
      matchLabel: `${fx.homeTeam.abbr} vs ${fx.awayTeam.abbr}`,
      forecastRadar: fx.forecastRadar || null,
      opponents: (fx.opponentForecasts || []).map(o => ({
        memberId: o.memberId,
        name: o.name,
        playerCode: o.playerCode || null,
        standingRank: o.standingRank || null,
        styleTag: o.styleTag,
        posTag: o.posTag,
        strongWeakTag: o.strongWeakTag || null,
        strongWeakGroup: o.strongWeakGroup || null,
        cunningTag: o.cunningTag || null,
        cunningGroup: o.cunningGroup || null,
        cunningScore: o.cunningScore ?? null,
        sampleWeight: o.sampleWeight,
        calibrationTemp: o.calibrationTemp,
        top3: o.top3,
        top3CoveragePct: o.top3CoveragePct,
        otherTailPct: o.otherTailPct,
        top10: o.top10,
        probByPid: o.probByPid || null,
        sumProbSq: o.sumProbSq,
        activeCandidateCount: o.activeCandidateCount,
      })),
    }));

  if (!isDeadlinePassed && compactFixtures.length > 0) {
    // Before deadline: lock live pre-deadline opponent Top-3 forecast snapshot!
    doc.rounds[rKey] = {
      key: rKey,
      roundId: round.id,
      leagueId: effLeagueId,
      leagueName,
      event: round.event,
      deadline: round.deadline,
      mode: modeOverride || 'live_locked',
      engineVersion: '3.0',
      lockedAt: new Date().toISOString(),
      calibrationUsed: loadForecastCalibration(),
      fixtures: compactFixtures,
      audit: existing?.audit || null,
    };
    writeDataJson(FORECASTS_PATH, doc);
  } else if (round.results?.matches?.length) {
    let entry = existing;
    const needsSnapshot = !entry?.fixtures?.length || (forceReevaluate && entry.mode !== 'live_locked');
    if (needsSnapshot && compactFixtures.length > 0) {
      entry = {
        key: rKey,
        roundId: round.id,
        leagueId: effLeagueId,
        leagueName,
        event: round.event,
        deadline: round.deadline,
        mode: modeOverride || (existing?.mode === 'live_locked' ? 'live_locked' : 'leave_one_out_backtest'),
        engineVersion: '3.0',
        lockedAt: existing?.lockedAt || new Date().toISOString(),
        calibrationUsed: existing?.calibrationUsed || DEFAULT_OPPONENT_CALIBRATION,
        fixtures: compactFixtures,
        audit: null,
      };
    }

    if (entry?.fixtures?.length) {
      const anyRevealed = round.results.matches.some(
        m => !m.void && (m.entries || []).some(e => e.player != null)
      );
      if (anyRevealed && (!entry.audit || !entry.audit.final || forceReevaluate)) {
        entry.audit = auditOpponentForecastOnSettledRound({
          round,
          forecastFixtures: entry.fixtures,
          fplPlayers,
          myAccountName,
        });
        doc.rounds[rKey] = entry;
        doc.calibration = recomputeForecastCalibration(doc);
        writeDataJson(FORECASTS_PATH, doc);
      }
    }
  }

  return buildOpponentForecastAuditSummary(doc, effLeagueId);
}

export function loadOpponentForecastAuditSummary(leagueId = null) {
  const doc = readDataJson(FORECASTS_PATH, { rounds: {}, calibration: null }) || {
    rounds: {},
    calibration: null,
  };
  return buildOpponentForecastAuditSummary(doc, leagueId);
}

export function loadLockedForecastForRound(roundId, leagueId = 1) {
  const doc = readDataJson(FORECASTS_PATH, { rounds: {}, calibration: null }) || { rounds: {} };
  return doc.rounds?.[`${roundId}:L${Number(leagueId)}`] || null;
}

function buildOpponentForecastAuditSummary(doc, leagueId = null) {
  const allRounds = Object.values(doc.rounds || {})
    .filter(r => leagueId == null || Number(r.leagueId) === Number(leagueId))
    .sort((a, b) => Number(a.event) - Number(b.event));

  const audited = allRounds.filter(r => r.audit?.overall?.evaluated > 0);
  let totEval = 0;
  let totTop1 = 0;
  let totTop3 = 0;
  let totTop5 = 0;
  let totExpCov = 0;
  let totNll = 0;
  let totBrier = 0;
  let totActColl = 0;
  let totHotHit = 0;

  for (const r of audited) {
    const ov = r.audit.overall;
    totEval += ov.evaluated;
    totTop1 += ov.top1Hits;
    totTop3 += ov.top3Hits;
    totTop5 += ov.top5Hits;
    totExpCov += (ov.expectedTop3CoveragePct / 100) * ov.evaluated;
    totNll += ov.avgNll * ov.evaluated;
    totBrier += ov.avgBrier * ov.evaluated;
    totActColl += ov.actualCollisionsCount || 0;
    totHotHit += ov.predictedHotspotHits || 0;
  }

  const n = Math.max(1, totEval);
  const cumulative = totEval
    ? {
        roundsAudited: audited.length,
        evaluated: totEval,
        top1HitRatePct: Number(((totTop1 / n) * 100).toFixed(1)),
        top3HitRatePct: Number(((totTop3 / n) * 100).toFixed(1)),
        expectedTop3CoveragePct: Number(((totExpCov / n) * 100).toFixed(1)),
        calibrationGapPct: Number((((totTop3 - totExpCov) / n) * 100).toFixed(1)),
        top5HitRatePct: Number(((totTop5 / n) * 100).toFixed(1)),
        avgNll: Number((totNll / n).toFixed(3)),
        avgBrier: Number((totBrier / n).toFixed(3)),
        collisionRecallPct: totActColl ? Number(((totHotHit / totActColl) * 100).toFixed(1)) : 0,
      }
    : null;

  return {
    leagueId: leagueId != null ? Number(leagueId) : null,
    calibration: doc.calibration || { ...DEFAULT_OPPONENT_CALIBRATION, auditedSamples: 0, iterationNotes: [] },
    cumulative,
    rounds: allRounds.map(r => ({
      key: r.key,
      roundId: r.roundId,
      leagueId: r.leagueId,
      leagueName: r.leagueName,
      event: r.event,
      mode: r.mode,
      lockedAt: r.lockedAt,
      audit: r.audit || null,
    })),
  };
}
