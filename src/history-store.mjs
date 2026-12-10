import { readDataJson, writeDataJson } from './config.mjs';
import { STRATEGY_IDS, STRATEGY_PROFILES, simulateWhatIfOnSettledRound } from './engine.mjs';
import { POS_MAP, toFloat } from './data-sources.mjs';

const PREFS_PATH = 'data/history/preferences.json';
const WHATIF_PATH = 'data/history/whatif-history.json';
const OPPONENTS_PATH = 'data/opponents/pick-archive.json';

export const DEFAULT_PREFERENCES = {
  selectedMode: 'balanced_v1',
  groupSizeK: 8,
  customStrategy: {
    weights: { fpl: 0.35, elevenify: 0.25, odds: 0.15, whoscored: 0.25 },
    antiCollisionAlpha: 3.0,
    minStartProb: 0.60,
    superSubMultiplier: 1.0,
  },
  constraintsByRound: {},
};

export function loadPreferences() {
  const saved = readDataJson(PREFS_PATH, null);
  if (!saved || typeof saved !== 'object') return structuredClone(DEFAULT_PREFERENCES);
  return {
    ...structuredClone(DEFAULT_PREFERENCES),
    ...saved,
    customStrategy: {
      ...structuredClone(DEFAULT_PREFERENCES.customStrategy),
      ...(saved.customStrategy || {}),
      weights: {
        ...DEFAULT_PREFERENCES.customStrategy.weights,
        ...(saved.customStrategy?.weights || {}),
      },
    },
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
      headers: { 'User-Agent': 'Chosen-One-Lab/1.0', Accept: 'application/json' },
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
 * 记录或结算 5 套策略的 What-If 历史账本（支持长达 2–3 个月持续回测对比）
 */
export async function updateWhatIfLedger({
  round,
  evaluation,
  myAccountName = '',
  isDeadlinePassed = false,
}) {
  if (!round?.id || round.demo) return loadWhatIfSummary();

  const doc = readDataJson(WHATIF_PATH, { rounds: {}, submissions: [] }) || {
    rounds: {},
    submissions: [],
  };
  doc.rounds ??= {};
  doc.submissions ??= [];

  const rKey = String(round.id);
  const existing = doc.rounds[rKey] || null;

  // Before deadline: lock/refresh the 5 strategies' picks snapshot as 'live_locked'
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
      roundId: round.id,
      event: round.event,
      deadline: round.deadline,
      mode: 'live_locked',
      lockedAt: new Date().toISOString(),
      groupSizeK: evaluation.groupSizeK,
      strategies: strategySnapshots,
      settled: existing?.settled || false,
      outcomes: existing?.outcomes || null,
    };
    writeDataJson(WHATIF_PATH, doc);
  } else if (round.results?.matches?.length) {
    // After deadline / settled: ensure we have picks (prefer pre-deadline locked picks; if none, generate retrospective_backtest)
    let entry = existing;
    if (!entry?.strategies && evaluation?.strategies) {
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
        roundId: round.id,
        event: round.event,
        deadline: round.deadline,
        mode: 'retrospective_backtest',
        lockedAt: new Date().toISOString(),
        groupSizeK: evaluation.groupSizeK,
        strategies: strategySnapshots,
        settled: false,
        outcomes: null,
      };
    }

    if (entry?.strategies) {
      const anyScored = round.results.matches.some(m => m.scored && !m.void);
      if (anyScored && (!entry.settled || !round.final || !entry.outcomes)) {
        const fplLive = await loadFplLiveElements(round.event);
        const picksById = Object.fromEntries(
          Object.entries(entry.strategies).map(([sid, sObj]) => [sid, sObj.picks])
        );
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
        writeDataJson(WHATIF_PATH, doc);
      }
    }
  }

  return buildWhatIfSummary(doc);
}

export function recordSubmissionAudit({ roundId, event, strategyId, pickCount, receipt }) {
  const doc = readDataJson(WHATIF_PATH, { rounds: {}, submissions: [] }) || {
    rounds: {},
    submissions: [],
  };
  doc.submissions ??= [];
  doc.submissions.unshift({
    at: new Date().toISOString(),
    roundId,
    event,
    strategyId,
    pickCount,
    receipt,
  });
  doc.submissions = doc.submissions.slice(0, 50);
  writeDataJson(WHATIF_PATH, doc);
}

export function loadWhatIfSummary() {
  const doc = readDataJson(WHATIF_PATH, { rounds: {}, submissions: [] }) || {
    rounds: {},
    submissions: [],
  };
  return buildWhatIfSummary(doc);
}

function buildWhatIfSummary(doc) {
  const roundsList = Object.values(doc.rounds || {}).sort((a, b) => Number(a.event) - Number(b.event));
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
      firstPlaceCount: 0,
      uniqueHits: 0,
      collisions: 0,
      uniqueRatePct: 0,
      roundPoints: [],
    };
  }

  for (const r of roundsList) {
    if (!r.outcomes) continue;
    for (const sid of STRATEGY_IDS) {
      const out = r.outcomes[sid];
      if (!out) continue;
      const row = agg[sid];
      row.roundsEvaluated++;
      if (r.mode === 'live_locked') row.liveLockedRounds++;
      row.totalPoints = Number((row.totalPoints + out.totalPoints).toFixed(1));
      if (out.simulatedRank === 1) row.firstPlaceCount++;
      row.uniqueHits += out.uniqueHits || 0;
      row.collisions += out.collisionCount || 0;
      row.roundPoints.push({
        roundId: r.roundId,
        event: r.event,
        mode: r.mode,
        settled: r.settled,
        points: out.totalPoints,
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
      uniqueRatePct:
        r.uniqueHits + r.collisions > 0 ? Number(((r.uniqueHits / denom) * 100).toFixed(1)) : 0,
    };
  });

  leaderboard.sort((a, b) => b.totalPoints - a.totalPoints || b.firstPlaceCount - a.firstPlaceCount);

  // Auto strategy recommendation: if >= 2 rounds evaluated, pick leader; otherwise default to S1 balanced_v1
  const totalSettledRounds = leaderboard[0]?.roundsEvaluated || 0;
  const recommendedAutoStrategy =
    totalSettledRounds >= 2 ? leaderboard[0].id : 'balanced_v1';

  return {
    totalRoundsTracked: roundsList.length,
    totalRoundsScored: roundsList.filter(r => Boolean(r.outcomes)).length,
    recommendedAutoStrategy,
    leaderboard,
    rounds: roundsList,
    recentSubmissions: (doc.submissions || []).slice(0, 10),
  };
}

/**
 * 归档每轮公开的对手 Pick 历史（含位置、身价、过往得分与提交时间字段，用于对手画像分析）
 */
export function archiveOpponentPicksFromRound(round, fplPlayers = [], groupMembers = []) {
  if (!round?.id || round.demo || !round.results?.matches?.length) {
    return loadOpponentArchiveSummary(fplPlayers, groupMembers);
  }
  const archive = readDataJson(OPPONENTS_PATH, { roundsArchived: {}, players: {} }) || {
    roundsArchived: {},
    players: {},
  };
  archive.roundsArchived ??= {};
  archive.players ??= {};

  const fplById = new Map((fplPlayers || []).map(p => [Number(p.id), p]));

  if (archive.roundsArchived[round.id]?.final && round.final) {
    return summarizeOpponentArchive(archive, fplPlayers, groupMembers);
  }

  for (const pObj of Object.values(archive.players)) {
    pObj.picks = (pObj.picks || []).filter(pk => pk.roundId !== round.id);
  }

  const snapPlayerById = new Map((round.snapshot?.players || []).map(p => [Number(p.id), p]));
  const snapTeamById = new Map((round.snapshot?.teams || []).map(t => [Number(t.id), t]));
  const snapFixById = new Map((round.snapshot?.fixtures || []).map(f => [Number(f.id), f]));
  const deadlineMs = Number(round.deadline || 0);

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
      const submittedAt = ent.submittedAt ?? ent.submitted_at ?? ent.updatedAt ?? null;
      const subMs = submittedAt != null ? (typeof submittedAt === 'number' ? submittedAt : Date.parse(submittedAt)) : NaN;
      const hoursBeforeDeadline =
        Number.isFinite(subMs) && deadlineMs > 0 ? Number(((deadlineMs - subMs) / 3_600_000).toFixed(1)) : null;

      const pEntry = (archive.players[ent.name] ??= { name: ent.name, picks: [] });
      pEntry.picks.push({
        roundId: round.id,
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
        submittedAt: Number.isFinite(subMs) ? new Date(subMs).toISOString() : null,
        hoursBeforeDeadline,
        collided: (counts.get(Number(ent.player)) || 0) >= 2,
        points: ent.points != null ? Number((Number(ent.points) / 4).toFixed(1)) : null,
      });
    }
  }

  archive.roundsArchived[round.id] = {
    event: round.event,
    final: Boolean(round.final),
    updatedAt: new Date().toISOString(),
  };
  writeDataJson(OPPONENTS_PATH, archive);
  return summarizeOpponentArchive(archive, fplPlayers, groupMembers);
}

export function loadOpponentArchiveSummary(fplPlayers = [], groupMembers = []) {
  const archive = readDataJson(OPPONENTS_PATH, { roundsArchived: {}, players: {} }) || {
    roundsArchived: {},
    players: {},
  };
  return summarizeOpponentArchive(archive, fplPlayers, groupMembers);
}

function summarizeOpponentArchive(archive, fplPlayers = [], groupMembers = []) {
  const fplById = new Map((fplPlayers || []).map(p => [Number(p.id), p]));
  const groupMemberNames = new Set((groupMembers || []).map(m => String(m.name)));
  const selfMember = (groupMembers || []).find(m => m.isSelf);
  const selfName = selfMember?.name || null;

  const allNames = new Set([
    ...Object.keys(archive.players || {}),
    ...[...groupMemberNames].filter(n => n !== selfName),
  ]);

  const profiles = [];
  for (const name of allNames) {
    if (selfName && name === selfName) continue;
    const pObj = archive.players?.[name] || { name, picks: [] };
    const picks = pObj.picks || [];
    const isInMyGroup = groupMemberNames.has(name);

    if (!picks.length) {
      profiles.push({
        name,
        isInMyGroup,
        hasSamples: false,
        roundsCount: 0,
        picksCount: 0,
        avgOwnershipPct: null,
        chalkRatePct: null,
        collisionRatePct: null,
        styleTag: '新同组对手 · 待 GW15 结算入库',
        posBreakdown: null,
        posTag: '待采集',
        priceStats: null,
        priceTag: '待采集',
        pastScoreStats: null,
        pastScoreTag: '待采集',
        timingTag: '站内未公开提交时间（时间锁保护）',
      });
      continue;
    }

    const avgOwn = picks.reduce((s, x) => s + toFloat(x.ownership), 0) / picks.length;
    const chalkCount = picks.filter(x => toFloat(x.ownership) >= 20).length;
    const lowOwnCount = picks.filter(x => toFloat(x.ownership) < 5).length;
    const collideCount = picks.filter(x => x.collided).length;
    const roundsSet = new Set(picks.map(x => x.roundId));

    // 1) 位置偏好分析
    const posCounts = { GKP: 0, DEF: 0, MID: 0, FWD: 0 };
    for (const pk of picks) {
      if (posCounts[pk.pos] != null) posCounts[pk.pos]++;
    }
    const posBreakdown = Object.fromEntries(
      Object.entries(posCounts).map(([k, v]) => [k, Math.round((v / picks.length) * 100)])
    );
    const [topPos, topPosPct] = Object.entries(posBreakdown).sort((a, b) => b[1] - a[1])[0];
    const posZh = { GKP: '门将', DEF: '后卫', MID: '中场', FWD: '前锋' };
    let posTag = `均衡位置（主 ${posZh[topPos]} ${topPosPct}%）`;
    if (topPosPct >= 80) posTag = `极端${posZh[topPos]}流 (${topPosPct}%)`;
    else if (topPosPct >= 50) posTag = `偏爱${posZh[topPos]} (${topPosPct}%)`;

    // 2) 价格偏好分析（使用当轮快照 price，若旧样本缺失则回退至 fplById）
    const prices = [];
    const forms = [];
    const totalPtsList = [];
    const leadHours = [];

    for (const pk of picks) {
      const fplP = fplById.get(Number(pk.playerId));
      const priceVal = pk.price != null ? toFloat(pk.price) : fplP?.price != null ? toFloat(fplP.price) : null;
      const formVal = pk.form != null ? toFloat(pk.form) : fplP?.form != null ? toFloat(fplP.form) : null;
      const totVal =
        pk.totalPoints != null ? toFloat(pk.totalPoints) : fplP?.total_points != null ? toFloat(fplP.total_points) : null;
      if (priceVal != null && priceVal > 0) prices.push(priceVal);
      if (formVal != null) forms.push(formVal);
      if (totVal != null) totalPtsList.push(totVal);
      if (pk.hoursBeforeDeadline != null && Number.isFinite(Number(pk.hoursBeforeDeadline))) {
        leadHours.push(Number(pk.hoursBeforeDeadline));
      }
    }

    const avgPrice = prices.length ? Number((prices.reduce((a, b) => a + b, 0) / prices.length).toFixed(1)) : null;
    const highPricePct = prices.length ? Math.round((prices.filter(x => x >= 7.5).length / prices.length) * 100) : 0;
    const lowPricePct = prices.length ? Math.round((prices.filter(x => x <= 5.5).length / prices.length) * 100) : 0;
    let priceTag = '身价均衡';
    if (avgPrice != null) {
      if (avgPrice >= 7.2 || highPricePct >= 45) priceTag = `偏爱高价核心 · 均 £${avgPrice}m`;
      else if (avgPrice <= 5.5 || lowPricePct >= 60) priceTag = `偏爱低价冷门 · 均 £${avgPrice}m`;
      else priceTag = `中价位为主 · 均 £${avgPrice}m`;
    }

    // 3) 过往得分倾向分析（追高 vs 抄底）
    const avgForm = forms.length ? Number((forms.reduce((a, b) => a + b, 0) / forms.length).toFixed(1)) : null;
    const avgPastPts = totalPtsList.length
      ? Number((totalPtsList.reduce((a, b) => a + b, 0) / totalPtsList.length).toFixed(1))
      : null;
    const highFormPct = forms.length ? Math.round((forms.filter(x => x >= 4.5).length / forms.length) * 100) : 0;
    const lowFormPct = forms.length ? Math.round((forms.filter(x => x <= 2.2).length / forms.length) * 100) : 0;
    let pastScoreTag = '过往得分均衡';
    if (avgForm != null) {
      if (avgForm >= 4.3 || highFormPct >= 45) {
        pastScoreTag = `追高状态型（均 Form ${avgForm} / 均总分 ${avgPastPts ?? '—'}）`;
      } else if (avgForm <= 2.5 || lowFormPct >= 50) {
        pastScoreTag = `抄底低分型（均 Form ${avgForm} / 均总分 ${avgPastPts ?? '—'}）`;
      } else {
        pastScoreTag = `中性得分型（均 Form ${avgForm} / 均总分 ${avgPastPts ?? '—'}）`;
      }
    }

    // 4) 提交时间习惯（早交型 vs 晚交型）
    let timingTag = '站内未公开提交时间（时间锁保护）';
    if (leadHours.length > 0) {
      const avgLead = Number((leadHours.reduce((a, b) => a + b, 0) / leadHours.length).toFixed(1));
      if (avgLead >= 24) timingTag = `早提交型（平均提前 ${avgLead}h）`;
      else if (avgLead <= 6) timingTag = `压哨晚交型（平均提前 ${avgLead}h）`;
      else timingTag = `常规提交（平均提前 ${avgLead}h）`;
    }

    let styleTag = '均衡博弈型';
    if (avgOwn >= 22 || chalkCount / picks.length >= 0.45) {
      styleTag = '热门追随型（易撞车）';
    } else if (avgOwn <= 8.5 || lowOwnCount / picks.length >= 0.55) {
      styleTag = '冷门奇兵型（高独选）';
    }

    profiles.push({
      name,
      isInMyGroup,
      hasSamples: true,
      roundsCount: roundsSet.size,
      picksCount: picks.length,
      avgOwnershipPct: Number(avgOwn.toFixed(1)),
      chalkRatePct: Number(((chalkCount / picks.length) * 100).toFixed(0)),
      collisionRatePct: Number(((collideCount / picks.length) * 100).toFixed(0)),
      styleTag,
      posBreakdown,
      posTag,
      priceStats: { avgPrice, highPricePct, lowPricePct },
      priceTag,
      pastScoreStats: { avgForm, avgPastPts, highFormPct, lowFormPct },
      pastScoreTag,
      timingTag,
    });
  }

  // Sort: my group members first (with samples before without), then historical external players
  profiles.sort(
    (a, b) =>
      Number(b.isInMyGroup) - Number(a.isInMyGroup) ||
      Number(b.hasSamples) - Number(a.hasSamples) ||
      b.picksCount - a.picksCount ||
      a.name.localeCompare(b.name)
  );

  return {
    status: groupMemberNames.size > 0 ? 'group_active' : 'collecting_only',
    groupSize: groupMemberNames.size || null,
    statusNote:
      groupMemberNames.size > 0
        ? `当前分组已同步（共 ${groupMemberNames.size} 人组，含 7 位同组对手）；已接入位置、身价、追高/抄底分析`
        : '被动采集中（已接入位置、身价、追高/抄底分析）',
    archivedRoundsCount: Object.keys(archive.roundsArchived || {}).length,
    profiles,
  };
}
