import { readDataJson, writeDataJson } from './config.mjs';
import { toFloat } from './data-sources.mjs';
import {
  DEFAULT_OPPONENT_CALIBRATION,
  evaluateRoundAllStrategies,
  simulateWhatIfOnSettledRound,
} from './engine.mjs';
import {
  auditOpponentForecastOnSettledRound,
  loadFplLiveElements,
  loadOpponentArchiveSummary,
} from './history-store.mjs';

const BRANCH_TRACKER_PATH = 'data/history/branch-tracker.json';

/**
 * 四大模型实验分支（与 Git 分支/演进里程碑一一对应，支持全量历史回填与未来逐轮定向观察）
 */
export const MODEL_BRANCHES = [
  {
    id: 'v3_2_baseline',
    code: 'B0',
    gitBranch: 'branch/v3.2-baseline',
    name: 'v3.2 旧基线分支',
    summary: '位置高权 1.0 · 无强弱心态 · 无上轮视觉暗调 · 无狡诈变招',
    isLive: false,
    calibration: {
      ...DEFAULT_OPPONENT_CALIBRATION,
      version: '3.2-branch',
      shrinkK: 8.0,
      maxSampleWeight: 0.88,
      temperature: 0.94,
      capWeight: 0.55,
      midOwnSalience: false,
      posExp: 1.0,
      posClipLo: 0.38,
      posClipHi: 2.15,
      coldMidBoost: 0,
      stage1MidShift: 0,
      stage2SwGain: 0,
      haulBonus: 0,
      underdogBonus: 0,
      lastGwGain: 0,
      dnpDamp: 1.0,
      cunningGain: 0,
      logOwnGain: 0.08,
    },
  },
  {
    id: 'v4_1_strong_weak',
    code: 'B1',
    gitBranch: 'branch/v4.1-strong-weak',
    name: 'v4.1 强弱心态+位置降权',
    summary: '双阶强弱心态 + 位置降权 0.50 + 冷门归中场（无上轮视觉、无狡诈变招）',
    isLive: false,
    calibration: {
      ...DEFAULT_OPPONENT_CALIBRATION,
      version: '4.1-branch',
      shrinkK: 11.0,
      maxSampleWeight: 0.78,
      temperature: 0.94,
      capWeight: 0.55,
      midOwnSalience: false,
      posExp: 0.50,
      posClipLo: 0.68,
      posClipHi: 1.42,
      coldMidBoost: 0.14,
      stage1MidShift: 0.12,
      stage2SwGain: 0.09,
      haulBonus: 0.10,
      underdogBonus: 0.14,
      lastGwGain: 0,
      dnpDamp: 1.0,
      cunningGain: 0,
      logOwnGain: 0.06,
    },
  },
  {
    id: 'v4_2a_visual_only',
    code: 'B2',
    gitBranch: 'branch/v4.2a-visual-only',
    name: 'v4.2a 强弱+上轮视觉暗调',
    summary: '强弱心态 + 位置降权 + 上轮高分视觉暗调 & 0分钟降噪（不含狡诈变招）',
    isLive: false,
    calibration: {
      ...DEFAULT_OPPONENT_CALIBRATION,
      version: '4.2a-branch',
      shrinkK: 11.0,
      maxSampleWeight: 0.80,
      temperature: 0.94,
      capWeight: 0.45,
      midOwnSalience: true,
      posExp: 0.50,
      posClipLo: 0.68,
      posClipHi: 1.42,
      coldMidBoost: 0.14,
      stage1MidShift: 0.12,
      stage2SwGain: 0.09,
      haulBonus: 0.10,
      underdogBonus: 0.14,
      lastGwGain: 0.26,
      dnpDamp: 0.44,
      cunningGain: 0,
      logOwnGain: 0.06,
    },
  },
  {
    id: 'v4_2_cunning_visual',
    code: 'B3',
    gitBranch: 'feat/v4.2-cunning-visual',
    name: 'v4.2 狡诈变招+视觉主分支',
    summary: '当前上线：强弱心态 + 位置降权 + 上轮视觉暗调 + 狡诈度与撞痛反跳预判',
    isLive: true,
    calibration: {
      ...DEFAULT_OPPONENT_CALIBRATION,
      version: '4.2-live',
    },
  },
];

/**
 * 对单个已结算/已开牌轮次，在严格无泄漏（仅用 < event 历史选人）前提下回填 4 大模型分支的：
 *   1) 对手预测精度（Exact NLL Loss / Brier Loss / Top-3 / Top-5 / 撞车热点召回）
 *   2) 下游反制选人真实实战得分（南极组按 [S1] 主推、大乱斗按 [S2] 主推的实际模拟得分与排名）
 */
export async function updateBranchTrackerForRound({
  round,
  leagueId,
  leagueName,
  isBrawl = false,
  fplData,
  oddsData,
  wsProfile,
  myAccountName = '',
  isDeadlinePassed = false,
  forceReevaluate = false,
}) {
  if (!round?.id || round.demo) return loadBranchTrackerSummary(leagueId);
  const effLid = Number(leagueId || round.leagueId || 1);
  const rKey = `${round.id}:L${effLid}`;
  const doc = readDataJson(BRANCH_TRACKER_PATH, { rounds: {}, updatedAt: null }) || { rounds: {}, updatedAt: null };
  doc.rounds ??= {};

  const existing = doc.rounds[rKey] || null;
  const primaryStratId = isBrawl ? 'pool_scavenger' : 'balanced_v1';
  const prevGwLive = round.event > 1 ? await loadFplLiveElements(round.event - 1) : null;

  // Before deadline: lock all 4 branches' live pre-deadline picks for future directional observation!
  if (!isDeadlinePassed) {
    const oppSummary = loadOpponentArchiveSummary(fplData?.players || [], []);
    const kEff = Math.max(8, oppSummary.groupSize || (isBrawl ? 19 : 12));
    const branchLocks = {};
    for (const br of MODEL_BRANCHES) {
      const evObj = evaluateRoundAllStrategies({
        round: { ...round, leagueId: effLid },
        fplData,
        oddsData,
        wsProfile,
        prevGwLive,
        groupSizeK: kEff,
        opponentProfiles: oppSummary.profiles,
        opponentCalibration: br.calibration,
      });
      const sMain = evObj.strategies[primaryStratId];
      branchLocks[br.id] = {
        primaryStratId,
        picks: sMain?.picks || {},
        expectedEv: sMain?.summary?.totalEv ?? null,
        avgSurvivalPct: sMain?.summary?.avgSurvivalPct ?? null,
      };
    }
    doc.rounds[rKey] = {
      key: rKey,
      roundId: round.id,
      leagueId: effLid,
      leagueName,
      isBrawl: Boolean(isBrawl),
      event: round.event,
      mode: 'live_locked',
      lockedAt: new Date().toISOString(),
      settled: false,
      branches: branchLocks,
      metrics: existing?.metrics || null,
    };
    doc.updatedAt = new Date().toISOString();
    writeDataJson(BRANCH_TRACKER_PATH, doc);
    return loadBranchTrackerSummary(effLid);
  }

  // After deadline & results revealed/settled: evaluate ALL 4 branches strictly out-of-sample (training < event)!
  if (!round.results?.matches?.length) return loadBranchTrackerSummary(effLid);
  const anyRevealed = round.results.matches.some(m => !m.void && (m.entries || []).some(e => e.player != null));
  if (!anyRevealed) return loadBranchTrackerSummary(effLid);

  const alreadySettled = existing?.settled && existing?.roundFinal && !forceReevaluate;
  if (alreadySettled) return loadBranchTrackerSummary(effLid);

  const totals = round.results.totals || [];
  const members = totals.map(t => ({
    id: t.memberId || null,
    name: t.name,
    isSelf: Boolean(t.isSelf) || (myAccountName && String(t.name).toLowerCase() === String(myAccountName).toLowerCase()),
  }));
  const kPast = Math.max(8, members.length || (isBrawl ? 18 : 12));

  // Leak-free opponent archive strictly BEFORE this round (excludeEvent >= round.event)!
  // Note: loadOpponentArchiveSummary excludes exact `excludeEvent`; for GW16/GW17 backfill we filter archive picks with event < round.event.
  const rawArchive = readDataJson('data/opponents/pick-archive.json', { roundsArchived: {}, playersByMemberKey: {} });
  const priorOnlyArchive = {
    roundsArchived: rawArchive.roundsArchived || {},
    playersByMemberKey: Object.fromEntries(
      Object.entries(rawArchive.playersByMemberKey || {}).map(([k, pObj]) => [
        k,
        {
          ...pObj,
          picks: (pObj.picks || []).filter(pk => Number(pk.event) < Number(round.event)),
          submissions: (pObj.submissions || []).filter(sb => Number(sb.event) < Number(round.event)),
        },
      ])
    ),
  };

  // Write temporary in-memory summary by calling loadOpponentArchiveSummary with custom archive?
  // Simpler: pass pre-filtered archive via helper exported or filter via excludeEvent if only 1 future round — even cleaner:
  // use loadOpponentArchiveSummary with `maxEventExclusive: round.event`!
  const priorOppSummary = loadOpponentArchiveSummary(fplData?.players || [], members, {
    maxEventExclusive: Number(round.event),
  });

  const anyScored = round.results.matches.some(m => m.scored && !m.void);
  const fplLiveThisGw = anyScored ? await loadFplLiveElements(round.event) : null;

  const branchMetrics = {};
  const branchLocks = existing?.branches || {};

  for (const br of MODEL_BRANCHES) {
    const evObj = evaluateRoundAllStrategies({
      round: { ...round, leagueId: effLid },
      fplData,
      oddsData,
      wsProfile,
      prevGwLive,
      groupSizeK: kPast,
      opponentProfiles: priorOppSummary.profiles,
      opponentCalibration: br.calibration,
    });

    const forecastFixtures = evObj.fixtures.map(fx => ({
      fixtureId: fx.fixtureId,
      matchLabel: `${fx.homeTeam.abbr} vs ${fx.awayTeam.abbr}`,
      forecastRadar: fx.forecastRadar,
      opponents: fx.opponentForecasts,
    }));

    const audit = auditOpponentForecastOnSettledRound({
      round,
      forecastFixtures,
      fplPlayers: fplData?.players || [],
      myAccountName,
    });

    // Real downstream Chosen 1 points if we used this branch's primary strategy ([S1] for Group, [S2] for Brawl)
    const picksToScore =
      existing?.mode === 'live_locked' && existing?.branches?.[br.id]?.picks
        ? existing.branches[br.id].picks
        : evObj.strategies[primaryStratId]?.picks || {};

    let simOut = null;
    if (anyScored && fplLiveThisGw && Object.keys(picksToScore).length > 0) {
      const simMap = simulateWhatIfOnSettledRound({
        round,
        strategyPicksById: { [br.id]: picksToScore },
        fplLiveElements: fplLiveThisGw,
        myAccountName,
      });
      simOut = simMap[br.id] || null;
    }

    branchLocks[br.id] = {
      primaryStratId,
      picks: picksToScore,
      expectedEv: evObj.strategies[primaryStratId]?.summary?.totalEv ?? null,
    };

    branchMetrics[br.id] = {
      evaluated: audit?.overall?.evaluated ?? 0,
      avgNll: audit?.overall?.avgNll ?? null,
      avgBrier: audit?.overall?.avgBrier ?? null,
      top1HitRatePct: audit?.overall?.top1HitRatePct ?? 0,
      top3HitRatePct: audit?.overall?.top3HitRatePct ?? 0,
      top5HitRatePct: audit?.overall?.top5HitRatePct ?? 0,
      collisionRecallPct: audit?.overall?.collisionRecallPct ?? 0,
      actualCollisionsCount: audit?.overall?.actualCollisionsCount ?? 0,
      predictedHotspotHits: audit?.overall?.predictedHotspotHits ?? 0,
      primaryStratId,
      simPoints: simOut ? simOut.totalPoints : null,
      simRank: simOut ? simOut.simulatedRank : null,
      roomSize: simOut ? simOut.roomSize : null,
      uniqueHits: simOut ? simOut.uniqueHits : null,
      regretVsTop: simOut ? simOut.regretVsTopOpponent : null,
    };
  }

  doc.rounds[rKey] = {
    key: rKey,
    roundId: round.id,
    leagueId: effLid,
    leagueName,
    isBrawl: Boolean(isBrawl),
    event: round.event,
    mode: existing?.mode === 'live_locked' ? 'live_locked' : 'out_of_sample_backfill',
    lockedAt: existing?.lockedAt || new Date().toISOString(),
    settled: Boolean(anyScored),
    roundFinal: Boolean(round.final),
    branches: branchLocks,
    metrics: branchMetrics,
  };
  doc.updatedAt = new Date().toISOString();
  writeDataJson(BRANCH_TRACKER_PATH, doc);
  return loadBranchTrackerSummary(effLid);
}

export function loadBranchTrackerSummary(leagueId = null) {
  const doc = readDataJson(BRANCH_TRACKER_PATH, { rounds: {}, updatedAt: null }) || { rounds: {}, updatedAt: null };
  const allRounds = Object.values(doc.rounds || {})
    .filter(r => leagueId == null || Number(r.leagueId) === Number(leagueId))
    .sort((a, b) => Number(a.event) - Number(b.event));

  // Only aggregate GW16+ for out-of-sample fairness (GW15 had no prior round)
  const auditedRounds = allRounds.filter(r => r.metrics && Number(r.event) >= 16);

  const leaderboard = MODEL_BRANCHES.map(br => {
    let totEval = 0;
    let sumNll = 0;
    let sumBrier = 0;
    let sumTop1 = 0;
    let sumTop3 = 0;
    let sumTop5 = 0;
    let totColl = 0;
    let hitColl = 0;
    let simPointsTotal = 0;
    let simRounds = 0;
    let uniqueTotal = 0;
    let rankSum = 0;
    const perRound = [];

    for (const r of auditedRounds) {
      const m = r.metrics?.[br.id];
      if (!m) continue;
      const n = toFloat(m.evaluated, 0);
      if (n > 0) {
        totEval += n;
        sumNll += toFloat(m.avgNll) * n;
        sumBrier += toFloat(m.avgBrier) * n;
        sumTop1 += (toFloat(m.top1HitRatePct) / 100) * n;
        sumTop3 += (toFloat(m.top3HitRatePct) / 100) * n;
        sumTop5 += (toFloat(m.top5HitRatePct) / 100) * n;
        totColl += toFloat(m.actualCollisionsCount, 0);
        hitColl += toFloat(m.predictedHotspotHits, 0);
      }
      if (m.simPoints != null) {
        simPointsTotal += toFloat(m.simPoints, 0);
        simRounds++;
        uniqueTotal += toFloat(m.uniqueHits, 0);
        rankSum += toFloat(m.simRank, 0);
      }
      perRound.push({
        roundId: r.roundId,
        event: r.event,
        mode: r.mode,
        avgNll: m.avgNll,
        top3HitRatePct: m.top3HitRatePct,
        simPoints: m.simPoints,
        simRank: m.simRank,
        roomSize: m.roomSize,
        uniqueHits: m.uniqueHits,
      });
    }

    const effN = Math.max(1, totEval);
    return {
      id: br.id,
      code: br.code,
      gitBranch: br.gitBranch,
      name: br.name,
      summary: br.summary,
      isLive: br.isLive,
      evaluated: totEval,
      avgNll: totEval ? Number((sumNll / effN).toFixed(4)) : null,
      avgBrier: totEval ? Number((sumBrier / effN).toFixed(4)) : null,
      top1HitRatePct: totEval ? Number(((sumTop1 / effN) * 100).toFixed(1)) : null,
      top3HitRatePct: totEval ? Number(((sumTop3 / effN) * 100).toFixed(1)) : null,
      top5HitRatePct: totEval ? Number(((sumTop5 / effN) * 100).toFixed(1)) : null,
      collisionRecallPct: totColl ? Number(((hitColl / totColl) * 100).toFixed(1)) : null,
      simRounds,
      simPointsTotal: simRounds ? Number(simPointsTotal.toFixed(1)) : null,
      avgRank: simRounds ? Number((rankSum / simRounds).toFixed(1)) : null,
      uniqueRatePct: simRounds ? Number(((uniqueTotal / (simRounds * 10)) * 100).toFixed(1)) : null,
      perRound,
    };
  });

  // Identify best by NLL Loss and best by actual Chosen 1 simulated points
  const byNll = [...leaderboard].filter(x => x.avgNll != null).sort((a, b) => a.avgNll - b.avgNll);
  const byPts = [...leaderboard].filter(x => x.simPointsTotal != null).sort((a, b) => b.simPointsTotal - a.simPointsTotal);

  return {
    leagueId: leagueId != null ? Number(leagueId) : null,
    updatedAt: doc.updatedAt,
    roundsTracked: auditedRounds.length,
    bestByNllId: byNll[0]?.id || null,
    bestByPointsId: byPts[0]?.id || null,
    leaderboard,
  };
}
