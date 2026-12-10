import { LANES, LANE_MIRROR, POS_MAP, toFloat } from './data-sources.mjs';

const GOAL_POINTS = { GKP: 6.0, DEF: 6.0, MID: 5.0, FWD: 4.0 };
const CS_POINTS = { GKP: 4.0, DEF: 4.0, MID: 1.0, FWD: 0.0 };
// Pure position priors — strictly NO market_value / price_excess inflation!
const POS_PPG_PRIOR = { GKP: 3.45, DEF: 3.35, MID: 3.55, FWD: 3.65 };
const POS_XG_SHARE_PRIOR = { GKP: 0.0, DEF: 0.04, MID: 0.14, FWD: 0.27 };
const POS_XA_SHARE_PRIOR = { GKP: 0.005, DEF: 0.06, MID: 0.16, FWD: 0.10 };

function clip(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

/**
 * 5 套并行 What-If 测试方案（均已剔除 market_value 得分先验）
 */
export const STRATEGY_PROFILES = {
  balanced_v1: {
    id: 'balanced_v1',
    code: 'S1',
    name: '均衡基准方案',
    badge: '默认主推 · 高防撞',
    description: 'FPL 统计 + Elevenify + 赔率 + WhoScored 均衡融合，首波采用高防撞车系数 (α=3.0) 优先保证独选存活。',
    weights: { fpl: 0.35, elevenify: 0.25, odds: 0.15, whoscored: 0.25 },
    antiCollisionAlpha: 3.0,
    minStartProb: 0.62,
    superSubMultiplier: 1.0,
  },
  elevenify_odds: {
    id: 'elevenify_odds',
    code: 'S2',
    name: 'Elevenify 与赔率主导',
    badge: '宏观盘口',
    description: '重仓 Elevenify 预期进球/零封与市场博彩盘口，搭配强防撞车 (α=2.6) 抓强队冷门后防与稳健中场。',
    weights: { fpl: 0.20, elevenify: 0.45, odds: 0.25, whoscored: 0.10 },
    antiCollisionAlpha: 2.6,
    minStartProb: 0.72,
    superSubMultiplier: 0.95,
  },
  whoscored_lane: {
    id: 'whoscored_lane',
    code: 'S3',
    name: 'WhoScored 三路专杀',
    badge: '战术错位',
    description: '以近 6 轮左/中/右三路攻防镜像错位和定位球威胁为核心，搭配高防撞车 (α=2.8) 挖掘冷门战术奇兵。',
    weights: { fpl: 0.20, elevenify: 0.15, odds: 0.10, whoscored: 0.55 },
    antiCollisionAlpha: 2.8,
    minStartProb: 0.62,
    superSubMultiplier: 1.05,
  },
  fortress_antichalk: {
    id: 'fortress_antichalk',
    code: 'S4',
    name: '极限食腐防撞流',
    badge: '极限防撞 α=4.5',
    description: '极限防撞车惩罚系数 (α=4.5)，严选极低热度铁打首发，专吃焦点战热门球星撞车后的公共分池。',
    weights: { fpl: 0.25, elevenify: 0.30, odds: 0.20, whoscored: 0.25 },
    antiCollisionAlpha: 4.5,
    minStartProb: 0.75,
    superSubMultiplier: 0.9,
  },
  ceiling_supersub: {
    id: 'ceiling_supersub',
    code: 'S5',
    name: '高上限攻击与 1.5x 奇兵',
    badge: '搏高上限',
    description: '侧重近期爆点状态与 WhoScored 开火权，中高防撞车 (α=1.8) 并给予强队常规进攻替补 1.5x 博弈加成。',
    weights: { fpl: 0.45, elevenify: 0.15, odds: 0.10, whoscored: 0.30 },
    antiCollisionAlpha: 1.8,
    minStartProb: 0.28,
    superSubMultiplier: 1.32,
  },
};

export const STRATEGY_IDS = Object.keys(STRATEGY_PROFILES);

/**
 * WhoScored 单场三路攻防 + 定位球镜像对位预期分（移植自 FPL AI Manager ensemble.whoscored_match_xp）
 */
export function computeWhoScoredMatchXp({
  pid,
  pos,
  abbr,
  oppAbbr,
  isHome,
  fdr,
  penaltiesOrder,
  bonusRate,
  dcPtsRate,
  clubAttPower,
  fallbackXp,
  wsProfile,
}) {
  if (!wsProfile?.teams || !abbr || !oppAbbr) {
    return { wsXp: fallbackXp, matchupRatio: 1.0, hasPlayerWs: false };
  }
  const ownTeam = wsProfile.teams[abbr];
  const oppTeam = wsProfile.teams[oppAbbr];
  if (!ownTeam || !oppTeam) {
    return { wsXp: fallbackXp, matchupRatio: 1.0, hasPlayerWs: false };
  }

  const lg = wsProfile.league_baseline || {};
  const lgOp = lg.open_play || {};
  const lgSp = lg.set_piece || {};
  const lgShotsLane = lgOp.shots_by_lane || { 左路: 1.6, 中路: 6.6, 右路: 1.7 };
  const lgKpLane = lgOp.kp_by_lane || { 左路: 2.5, 中路: 2.0, 右路: 2.9 };
  const lgSotRate = Math.max(0.20, toFloat(lgOp.sot_rate, 0.34));
  const lgOpGoalRate = clip(toFloat(lgOp.goal_per_shot, 0.108), 0.08, 0.14);
  const lgSpShotsPm = Math.max(1.5, toFloat(lgSp.shots_pm, 3.5));
  const lgSpGoalRate = clip(toFloat(lgSp.goal_per_shot, 0.092), 0.06, 0.13);

  const venueAtt = isHome ? 1.06 : 0.94;
  const venueDef = isHome ? 0.92 : 1.08;

  const oppAttOp = oppTeam.attack?.open_play || {};
  const oppAttSp = oppTeam.attack?.set_piece || {};
  const ownDefOp = ownTeam.defense?.open_play || {};
  const ownDefSp = ownTeam.defense?.set_piece || {};

  const lgSotPm = Math.max(2.0, toFloat(lgOp.sot_pm, 3.6));
  const lgShotsPm = Math.max(6.0, toFloat(lgOp.shots_pm, 10.2));
  const lgGoalsPm = Math.max(0.8, toFloat(lgOp.goals_pm, 1.1) + toFloat(lgSp.goals_pm, 0.32));

  const oppThreat =
    0.50 * (toFloat(oppAttOp.sot_pm, lgSotPm) / lgSotPm) +
    0.35 * (toFloat(oppAttOp.shots_pm, lgShotsPm) / lgShotsPm) +
    0.15 * (toFloat(oppAttSp.shots_pm, lgSpShotsPm) / lgSpShotsPm);

  const ownGoalsConcPm = toFloat(ownDefOp.goals_pm, 0.9) + toFloat(ownDefSp.goals_pm, 0.3);
  const ownSotConcPm = toFloat(ownDefOp.sot_pm, lgSotPm);
  const ownVuln =
    0.55 * ((ownGoalsConcPm + 0.4 * lgGoalsPm) / (1.4 * lgGoalsPm)) +
    0.45 * ((ownSotConcPm + 0.4 * lgSotPm) / (1.4 * lgSotPm));

  const lamConceded = clip(lgGoalsPm * oppThreat * ownVuln * venueDef, 0.38, 2.95);
  const pCsWs = clip(Math.exp(-lamConceded), 0.05, 0.62);

  const csPts = pCsWs * (CS_POINTS[pos] ?? 0);
  const gcPen = pos === 'GKP' || pos === 'DEF' ? 0.45 * Math.max(0, lamConceded - 0.85) : 0;
  const expSotFaced = clip(lgSotPm * oppThreat * ownVuln * venueDef, 1.5, 7.5);
  const savePts = pos === 'GKP' ? Math.min(1.45, 0.24 * expSotFaced) : 0;

  if (pos === 'GKP') {
    const gkXp = Math.max(1.0, 2.0 + csPts - gcPen + savePts + bonusRate);
    const ratio = Number((1.0 / clip(oppThreat * ownVuln, 0.65, 1.45)).toFixed(3));
    return { wsXp: clip(gkXp, 0.8, 12.5), matchupRatio: ratio, hasPlayerWs: true };
  }

  const pWs = wsProfile.players?.[String(pid)];
  const oppDefOp = oppTeam.defense?.open_play || {};
  const oppDefSp = oppTeam.defense?.set_piece || {};
  const oppShotsConcLane = oppDefOp.shots_by_lane_pm || {};
  const oppKpConcLane = oppDefOp.kp_by_lane_pm || {};

  const lgOpGoalsPm = Math.max(0.75, toFloat(lgOp.goals_pm, 1.08));
  const oppOpGoalsConc = toFloat(oppDefOp.goals_pm, lgOpGoalsPm);
  const oppGoalLeakMult = clip(
    Math.pow((oppOpGoalsConc + 0.6 * lgOpGoalsPm) / (1.6 * lgOpGoalsPm), 0.45),
    0.74,
    1.28
  );

  const ownAttOp = ownTeam.attack?.open_play || {};
  const ownOpShotsPm = toFloat(ownAttOp.shots_pm, lgShotsPm);
  const teamEcosystemMult = clip(Math.pow(ownOpShotsPm / lgShotsPm, 0.30), 0.80, 1.16);

  const laneShotMult = {};
  const laneKpMult = {};
  for (const attLane of LANES) {
    const defLane = LANE_MIRROR[attLane];
    const baseS = Math.max(0.6, toFloat(lgShotsLane[defLane], 2.0));
    const baseK = Math.max(0.6, toFloat(lgKpLane[defLane], 2.2));
    const concS = toFloat(oppShotsConcLane[defLane], baseS);
    const concK = toFloat(oppKpConcLane[defLane], baseK);
    laneShotMult[attLane] = clip(
      Math.pow((concS + 0.5 * baseS) / (1.5 * baseS), 0.65) * oppGoalLeakMult,
      0.64,
      1.50
    );
    laneKpMult[attLane] = clip(
      Math.pow((concK + 0.5 * baseK) / (1.5 * baseK), 0.65) * oppGoalLeakMult,
      0.64,
      1.50
    );
  }

  const oppSpConc = toFloat(oppDefSp.shots_pm, lgSpShotsPm);
  const spMult = clip(Math.pow((oppSpConc + 1.0) / (lgSpShotsPm + 1.0), 0.65), 0.72, 1.42);

  if (!pWs) {
    const baseDefXp = Math.max(
      1.0,
      2.0 + csPts - gcPen + bonusRate + dcPtsRate + (pos !== 'DEF' ? 0.20 : 0.08)
    );
    return {
      wsXp: clip(0.75 * baseDefXp + 0.25 * fallbackXp, 0.8, 12.5),
      matchupRatio: 1.0,
      hasPlayerWs: false,
    };
  }

  const wMatches = Math.max(1.0, toFloat(pWs.window_matches, 6.0));
  const op = pWs.open_play || {};
  const sp = pWs.set_piece || {};

  const totOpShots = toFloat(op.shots);
  const totOpSot = toFloat(op.on_target);
  const shrunkSotRate = (totOpSot + 3.0 * lgSotRate) / (totOpShots + 3.0);
  const qSot = clip(shrunkSotRate / lgSotRate, 0.78, 1.28);

  const opShotsByLane = op.shots_by_lane || {};
  const opKpByLane = op.kp_by_lane || {};

  const rawShotsPm = totOpShots / wMatches;
  const rawKpPm = toFloat(op.kp) / wMatches;
  const matchedShotsPm = LANES.reduce(
    (acc, l) => acc + (toFloat(opShotsByLane[l]) / wMatches) * laneShotMult[l],
    0
  );
  const matchedKpPm = LANES.reduce(
    (acc, l) => acc + (toFloat(opKpByLane[l]) / wMatches) * laneKpMult[l],
    0
  );

  const spShotsPm = toFloat(sp.shots) / wMatches;
  const spKpPm = toFloat(sp.kp) / wMatches;

  let squeeze = teamEcosystemMult;
  if ((pos === 'MID' || pos === 'FWD') && (fdr >= 4.0 || oppOpGoalsConc <= 0.70) && clubAttPower < 1.05) {
    squeeze *= fdr >= 4.5 ? 0.64 : 0.74;
  }

  const expOpGoals = matchedShotsPm * qSot * lgOpGoalRate * venueAtt * squeeze;
  const expSpGoals = spShotsPm * spMult * lgSpGoalRate + (penaltiesOrder === 1 ? 0.11 : 0.0);
  const expAssists = matchedKpPm * 0.115 * venueAtt * squeeze + spKpPm * spMult * 0.095;

  const attPts = (expOpGoals + expSpGoals) * (GOAL_POINTS[pos] ?? 5.0) + expAssists * 3.0;
  const wsXp = clip(Math.max(0.9, 2.0 + attPts + csPts - gcPen + bonusRate + dcPtsRate), 0.8, 12.5);

  const denom = rawShotsPm + rawKpPm + spShotsPm + spKpPm;
  const numer = matchedShotsPm + matchedKpPm + (spShotsPm + spKpPm) * spMult;
  const matchupRatio = denom > 0.15 ? Number((numer / denom).toFixed(3)) : 1.0;

  return { wsXp, matchupRatio, hasPlayerWs: true };
}

/**
 * 估算球员健康度、首发概率与替补登场概率（支持 Chosen 1 替补 1.5x 规则评估）
 */
function estimateAvailability(fplPlayer, teamPlayedMatches) {
  if (!fplPlayer) {
    return { health: 0.7, startProb: 0.25, subProb: 0.25, status: 'a', news: '' };
  }
  const status = String(fplPlayer.status || 'a').toLowerCase();
  const chance = fplPlayer.chance_of_playing_next_round;

  let health = 1.0;
  if (status === 'u' || status === 'n') {
    health = 0.0;
  } else if (status === 'i' || status === 's') {
    health = chance != null && toFloat(chance) > 0 ? clip(toFloat(chance) / 100, 0, 1) : 0.0;
  } else if (chance != null) {
    health = clip(toFloat(chance) / 100, 0, 1);
  } else if (status === 'd') {
    health = 0.65;
  }

  const played = Math.max(1, teamPlayedMatches);
  const starts = toFloat(fplPlayer.starts, 0);
  const minutes = toFloat(fplPlayer.minutes, 0);
  const form = toFloat(fplPlayer.form, 0);

  let startProb = (starts + 0.35) / (played + 1.0);
  // 近期全勤主力修正（避免赛季初伤缺1-2轮永久压低首发率）
  if (health >= 0.95 && startProb >= 0.72 && form >= 4.2) {
    startProb = Math.max(startProb, 0.92);
  }
  if (minutes <= 0 && starts <= 0) {
    startProb = 0.01;
  }
  startProb = clip(startProb, 0.0, 0.98);

  // 估算替补登场概率：从非首发场次中的剩余分钟数推算替补活跃度
  const estStarterMins = Math.min(minutes, starts * 82);
  const benchMins = Math.max(0, minutes - estStarterMins);
  const nonStartGames = Math.max(1, played - starts);
  const estSubApps = Math.min(nonStartGames, benchMins / 20);
  let subProb = clip((estSubApps / nonStartGames) * (1 - startProb), 0.0, 1 - startProb);

  // 若主力小概率轮换，攻击手通常仍有一定替补登场机会
  const pos = fplPlayer.pos || 'MID';
  if ((pos === 'MID' || pos === 'FWD') && startProb >= 0.35 && startProb <= 0.85 && minutes >= 180) {
    subProb = Math.max(subProb, Math.min(1 - startProb, 0.24));
  }
  if (minutes <= 0) subProb = 0.02;

  return {
    health: Number(health.toFixed(3)),
    startProb: Number(startProb.toFixed(3)),
    subProb: Number(subProb.toFixed(3)),
    status,
    news: fplPlayer.news || '',
  };
}

/**
 * 构建整轮（GW）所有场次候选球员特征、对手选中率 p_i、独选存活率 S_i 与 5 套策略推荐
 */
export function evaluateRoundAllStrategies({
  round,
  fplData,
  oddsData,
  wsProfile,
  groupSizeK = 8,
  customStrategy = null,
  constraints = {},
}) {
  const eventGw = Number(round.event);
  const snapshot = round.snapshot || { teams: [], players: [], fixtures: [] };

  // Build lookup indices from FPL official dataset
  const fplPlayers = fplData?.players || [];
  const fplById = new Map(fplPlayers.map(p => [Number(p.id), p]));
  const fplByCode = new Map(fplPlayers.map(p => [Number(p.code), p]));

  const fplTeams = fplData?.teams || [];
  const fplTeamById = new Map(fplTeams.map(t => [Number(t.id), t]));
  const fplTeamByShort = new Map(fplTeams.map(t => [String(t.short_name).toUpperCase(), t]));

  // Map Chosen 1 snapshot team ID -> FPL team abbr & metadata
  const snapTeamById = new Map();
  for (const st of snapshot.teams || []) {
    const abbr = String(st.short || '').toUpperCase();
    const fplT = fplTeamById.get(Number(st.id)) || fplTeamByShort.get(abbr) || null;
    snapTeamById.set(Number(st.id), {
      ...st,
      abbr: abbr || fplT?.short_name || '?',
      fplTeamId: fplT?.id ?? Number(st.id),
    });
  }

  // Count completed matches per FPL team before eventGw
  const playedByTeamId = {};
  const officialFdrByPair = new Map();
  for (const fx of fplData?.fixtures || []) {
    const ev = Number(fx.event);
    if (ev > 0 && ev < eventGw && fx.started) {
      playedByTeamId[fx.team_h] = (playedByTeamId[fx.team_h] || 0) + 1;
      playedByTeamId[fx.team_a] = (playedByTeamId[fx.team_a] || 0) + 1;
    }
    if (ev === eventGw) {
      officialFdrByPair.set(`${fx.team_h}:${fx.team_a}`, {
        homeFdr: toFloat(fx.team_h_difficulty, 3.0),
        awayFdr: toFloat(fx.team_a_difficulty, 3.0),
      });
    }
  }

  // Club xG/xA totals for per-90 attacking share (strictly data-driven, no price prior!)
  const teamXgSum = {};
  const teamXaSum = {};
  for (const p of fplPlayers) {
    const tid = p.team_id;
    if (!tid) continue;
    teamXgSum[tid] = (teamXgSum[tid] || 0) + Math.max(0, toFloat(p.expected_goals));
    const xa =
      p.expected_assists != null
        ? Math.max(0, toFloat(p.expected_assists))
        : Math.max(0, toFloat(p.expected_goal_involvements) - Math.max(0, toFloat(p.expected_goals)));
    teamXaSum[tid] = (teamXaSum[tid] || 0) + xa;
  }

  const xgPmByTeam = {};
  for (const [tidStr, totXg] of Object.entries(teamXgSum)) {
    const tid = Number(tidStr);
    const mp = Math.max(1, playedByTeamId[tid] || 12);
    if (totXg > 0) xgPmByTeam[tid] = totXg / mp;
  }
  const xgVals = Object.values(xgPmByTeam);
  const leagueAvgXgPm = xgVals.length ? xgVals.reduce((a, b) => a + b, 0) / xgVals.length : 1.40;

  const gwForecasts = oddsData?.byGw?.[eventGw] || { teams: {}, fixtures: [] };

  // Pre-build base candidate list per fixture in Chosen 1 round
  const fixturesEvaluated = [];
  for (const fx of snapshot.fixtures || []) {
    const [homeSnapId, awaySnapId] = fx.teams || [];
    const homeTeam = snapTeamById.get(Number(homeSnapId)) || { id: homeSnapId, name: 'Home', short: 'HOM', abbr: 'HOM' };
    const awayTeam = snapTeamById.get(Number(awaySnapId)) || { id: awaySnapId, name: 'Away', short: 'AWY', abbr: 'AWY' };

    const fdrPair = officialFdrByPair.get(`${homeTeam.fplTeamId}:${awayTeam.fplTeamId}`) || {
      homeFdr: 3.0,
      awayFdr: 3.0,
    };

    const oddsFixture = (gwForecasts.fixtures || []).find(
      r => r.home === homeTeam.abbr && r.away === awayTeam.abbr
    ) || null;

    const matchPlayers = (snapshot.players || []).filter(
      sp => Number(sp.team) === Number(homeSnapId) || Number(sp.team) === Number(awaySnapId)
    );

    // Sort by Chosen 1 UI default order (descending ownership) to detect UI top-3 chalk bias
    const sortedByOwnership = [...matchPlayers].sort(
      (a, b) => toFloat(b.ownership) - toFloat(a.ownership) || a.id - b.id
    );
    const uiRankByTeam = new Map();
    const teamRankCounters = {};
    for (const sp of sortedByOwnership) {
      const tKey = Number(sp.team);
      teamRankCounters[tKey] = (teamRankCounters[tKey] || 0) + 1;
      uiRankByTeam.set(sp.id, teamRankCounters[tKey]);
    }

    const candidates = [];
    for (const sp of matchPlayers) {
      const isHome = Number(sp.team) === Number(homeSnapId);
      const ownTeam = isHome ? homeTeam : awayTeam;
      const oppTeam = isHome ? awayTeam : homeTeam;
      const fdr = isHome ? fdrPair.homeFdr : fdrPair.awayFdr;

      const fplP = fplById.get(Number(sp.id)) || fplByCode.get(Number(sp.code)) || null;
      const pos = POS_MAP[sp.position] || fplP?.pos || 'MID';
      const fplTid = ownTeam.fplTeamId;
      const playedMatches = playedByTeamId[fplTid] || 13;

      const avail = estimateAvailability(fplP, playedMatches);
      const minutes = Math.max(0, toFloat(fplP?.minutes));
      const nineties = minutes / 90.0;
      const ownership = toFloat(sp.ownership ?? fplP?.selected_by_percent, 0);
      const formVal = toFloat(fplP?.form, 0);
      const rawPpg = toFloat(fplP?.points_per_game, 0);

      // 1) Pure FPL Statistical Expert (y_fpl) — NO price_excess / NO market_value!
      const ppgPrior = POS_PPG_PRIOR[pos] ?? 3.5;
      const sampleW = minutes > 0 ? minutes / (minutes + 240.0) : 0.0;
      const shrunkPpg = sampleW * rawPpg + (1.0 - sampleW) * ppgPrior;

      let formBasePpg = shrunkPpg;
      if (minutes >= 90) {
        if (pos === 'MID' || pos === 'FWD') {
          formBasePpg = 0.62 * clip(formVal, 1.2, 9.8) + 0.38 * shrunkPpg;
        } else {
          formBasePpg = 0.25 * clip(formVal, 2.0, 7.2) + 0.75 * shrunkPpg;
        }
      }

      const clubXgPm = xgPmByTeam[fplTid] ?? leagueAvgXgPm;
      let xgShare = POS_XG_SHARE_PRIOR[pos] ?? 0.10;
      if (fplP?.expected_goals != null && (teamXgSum[fplTid] || 0) > 0 && nineties >= 0.8) {
        const xgPer90 = Math.max(0, toFloat(fplP.expected_goals)) / nineties;
        const rawShare = Math.min(0.52, xgPer90 / Math.max(1.10, clubXgPm));
        const w = minutes / (minutes + 240.0);
        xgShare = w * rawShare + (1 - w) * xgShare;
      }
      if (fplP?.penalties_order === 1) xgShare = Math.min(0.56, xgShare + 0.045);

      let xaShare = POS_XA_SHARE_PRIOR[pos] ?? 0.08;
      const xaRaw =
        fplP?.expected_assists != null
          ? toFloat(fplP.expected_assists)
          : fplP?.expected_goal_involvements != null
            ? Math.max(0, toFloat(fplP.expected_goal_involvements) - Math.max(0, toFloat(fplP.expected_goals)))
            : null;
      if (xaRaw != null && (teamXaSum[fplTid] || 0) > 0 && nineties >= 0.8) {
        const xaPer90 = Math.max(0, xaRaw) / nineties;
        const rawXaShare = Math.min(0.40, xaPer90 / Math.max(1.05, clubXgPm));
        const w = minutes / (minutes + 240.0);
        xaShare = w * rawXaShare + (1 - w) * xaShare;
      }
      if (fplP?.corners_order === 1 || fplP?.freekicks_order === 1) {
        xaShare = Math.min(0.44, xaShare + 0.025);
      }

      const effApps = Math.max(3.0, nineties);
      const bonusRate = clip(toFloat(fplP?.bonus) / effApps, 0, 1.25);
      let dcPtsRate = 0;
      if (fplP?.defensive_contribution != null && pos !== 'GKP' && nineties >= 1.0) {
        const dcPer90 = toFloat(fplP.defensive_contribution) / nineties;
        const threshold = pos === 'DEF' ? 10.0 : 12.0;
        if (dcPer90 >= threshold * 0.65) {
          dcPtsRate = clip(Math.pow(dcPer90 / threshold, 1.5) * 0.9, 0, 1.3);
        }
      }

      const venueBoost = isHome ? 1.07 : 0.93;
      const teamAttStrength = isHome
        ? toFloat(fplP?.team_att_h, 1.0)
        : toFloat(fplP?.team_att_a, 1.0);
      const empAttRatio = xgPmByTeam[fplTid] ? clubXgPm / Math.max(0.8, leagueAvgXgPm) : 1.0;
      const clubAttPower = 0.55 * teamAttStrength + 0.45 * empAttRatio;

      const fdrSlope = pos === 'GKP' || pos === 'DEF' || clubAttPower < 1.0 ? 0.15 : 0.09;
      let fdrMult = clip((1.0 + fdrSlope * (3.0 - fdr)) * venueBoost, 0.56, 1.35);
      if ((pos === 'MID' || pos === 'FWD') && fdr >= 4.0 && clubAttPower < 1.05) {
        fdrMult *= 0.80;
      }
      const yFpl = clip(formBasePpg * fdrMult, 0.9, 12.5);

      // Helper to project 90-min FPL points from team projected goals (lam) & CS prob (pCs)
      const projectFromTeamMacro = (lamInput, pCsInput) => {
        const fdrAttFactor = Math.max(0.52, 1.0 + 0.18 * (3.0 - fdr));
        const lam =
          lamInput != null
            ? Math.max(0.30, toFloat(lamInput))
            : Math.max(0.40, 1.40 * Math.pow(clubAttPower, 1.22) * fdrAttFactor * venueBoost);
        const pCs =
          pCsInput != null
            ? clip(toFloat(pCsInput), 0.03, 0.68)
            : clip((0.28 + 0.085 * (3.0 - fdr)) * venueBoost, 0.06, 0.55);

        let underdogSqueeze = 1.0;
        if ((pos === 'MID' || pos === 'FWD') && fdr >= 4.0 && clubAttPower < 1.05) {
          underdogSqueeze = fdr >= 4.5 ? 0.62 : 0.72;
        }
        const lamOpp = clip(-Math.log(Math.max(0.04, pCs)), 0.4, 3.2);
        const attPts =
          lam * underdogSqueeze * (xgShare * (GOAL_POINTS[pos] ?? 5.0) + xaShare * 3.0 * 0.90);
        const csPts = pCs * (CS_POINTS[pos] ?? 0.0);
        const gcPen = pos === 'GKP' || pos === 'DEF' ? 0.45 * Math.max(0, lamOpp - 0.85) : 0;
        const savePts = pos === 'GKP' ? Math.min(1.3, 0.28 * lamOpp + 0.35) : 0;
        return clip(2.0 + attPts + csPts - gcPen + savePts + bonusRate + dcPtsRate, 0.8, 12.5);
      };

      // Lookup Elevenify & Odds Market values for this specific fixture/side
      const teamGwRows = gwForecasts.teams?.[ownTeam.abbr]?.matches || [];
      const sideRow =
        teamGwRows.find(r => r.opp === oppTeam.abbr) ||
        teamGwRows[0] ||
        null;

      const elGoals = isHome
        ? oddsFixture?.elevenify?.homeGoals ?? sideRow?.elevenifyGoals ?? null
        : oddsFixture?.elevenify?.awayGoals ?? sideRow?.elevenifyGoals ?? null;
      const elCs = isHome
        ? oddsFixture?.elevenify?.homeCs ?? sideRow?.elevenifyCs ?? null
        : oddsFixture?.elevenify?.awayCs ?? sideRow?.elevenifyCs ?? null;

      const mktOddsGoals = isHome
        ? oddsFixture?.odds?.homeGoals ?? sideRow?.oddsGoals ?? null
        : oddsFixture?.odds?.awayGoals ?? sideRow?.oddsGoals ?? null;
      const mktOddsCs = isHome
        ? oddsFixture?.odds?.homeCs ?? sideRow?.oddsCs ?? null
        : oddsFixture?.odds?.awayCs ?? sideRow?.oddsCs ?? null;

      // 2) Elevenify Expert (y_elevenify)
      const yElevenify = projectFromTeamMacro(elGoals, elCs);

      // 3) Market Odds Expert (y_odds, smoothly falls back to Elevenify if bookmaker line not open yet)
      const yOdds =
        mktOddsGoals != null || mktOddsCs != null
          ? projectFromTeamMacro(mktOddsGoals ?? elGoals, mktOddsCs ?? elCs)
          : yElevenify;

      // 4) WhoScored 3-Lane & Set-Piece Expert (y_whoscored)
      const wsRes = computeWhoScoredMatchXp({
        pid: fplP?.id ?? sp.id,
        pos,
        abbr: ownTeam.abbr,
        oppAbbr: oppTeam.abbr,
        isHome,
        fdr,
        penaltiesOrder: fplP?.penalties_order,
        bonusRate,
        dcPtsRate,
        clubAttPower,
        fallbackXp: 0.5 * yElevenify + 0.5 * yOdds,
        wsProfile,
      });
      const yWhoscored = wsRes.wsXp;
      const wsPlayerMeta = wsProfile?.players?.[String(fplP?.id ?? sp.id)] || null;

      // Crowd Attractiveness score A_i -> Opponent Pick Probability p_i
      const uiTeamRank = uiRankByTeam.get(sp.id) || 15;
      const posPopularityBias =
        pos === 'FWD' ? 1.28 : pos === 'MID' ? 1.16 : pos === 'DEF' ? 0.72 : 0.62;
      const uiTopBoost = uiTeamRank === 1 ? 1.55 : uiTeamRank === 2 ? 1.25 : uiTeamRank === 3 ? 1.08 : 1.0;
      const playFactorForCrowd = avail.health * (avail.startProb + 0.45 * avail.subProb);
      const rawAttractiveness =
        playFactorForCrowd <= 0.05
          ? 0.0001
          : playFactorForCrowd *
            Math.pow(ownership + 0.25, 1.28) *
            (1.0 + 0.11 * Math.max(0, formVal)) *
            posPopularityBias *
            uiTopBoost;

      candidates.push({
        id: Number(sp.id),
        code: Number(sp.code),
        name: sp.name,
        fullName: sp.fullName || `${fplP?.first_name || ''} ${fplP?.second_name || ''}`.trim() || sp.name,
        teamSnapId: Number(sp.team),
        teamAbbr: ownTeam.abbr,
        teamName: ownTeam.name,
        oppAbbr: oppTeam.abbr,
        oppName: oppTeam.name,
        isHome,
        pos,
        ownership: Number(ownership.toFixed(1)),
        form: Number(formVal.toFixed(1)),
        ppg: Number(rawPpg.toFixed(2)),
        minutes,
        starts: toFloat(fplP?.starts, 0),
        fdr,
        penaltiesOrder: fplP?.penalties_order ?? null,
        tacticalTag: wsPlayerMeta?.tactical_tag || null,
        primaryLane: wsPlayerMeta?.primary_lane || null,
        wsMatchupRatio: wsRes.matchupRatio,
        availability: avail,
        experts90: {
          fpl: Number(yFpl.toFixed(2)),
          elevenify: Number(yElevenify.toFixed(2)),
          odds: Number(yOdds.toFixed(2)),
          whoscored: Number(yWhoscored.toFixed(2)),
        },
        macroContext: {
          elevenifyGoals: elGoals != null ? Number(elGoals.toFixed(2)) : null,
          elevenifyCs: elCs != null ? Number((elCs * 100).toFixed(1)) : null,
          oddsGoals: mktOddsGoals != null ? Number(mktOddsGoals.toFixed(2)) : null,
          oddsCs: mktOddsCs != null ? Number((mktOddsCs * 100).toFixed(1)) : null,
        },
        _rawAttractiveness: rawAttractiveness,
      });
    }

    // Normalize opponent pick probabilities p_i across the fixture
    const sumAttr = candidates.reduce((s, c) => s + c._rawAttractiveness, 0) || 1.0;
    for (const c of candidates) {
      c.oppPickProb = Number((c._rawAttractiveness / sumAttr).toFixed(4));
      delete c._rawAttractiveness;
    }

    // Classify match archetype (Type A: Superstar chalk match, Type B: Big clash, Type C: Balanced/Open)
    const topProbs = [...candidates].sort((a, b) => b.oppPickProb - a.oppPickProb);
    const maxP = topProbs[0]?.oppPickProb || 0;
    const top2Sum = (topProbs[0]?.oppPickProb || 0) + (topProbs[1]?.oppPickProb || 0);
    let archetype = 'C';
    let archetypeLabel = '均势分散局';
    if (maxP >= 0.24 || top2Sum >= 0.42) {
      archetype = 'A';
      archetypeLabel = '大热扎堆局（高分池红利）';
    } else if (top2Sum >= 0.29) {
      archetype = 'B';
      archetypeLabel = '焦点分化局（中分池红利）';
    }

    fixturesEvaluated.push({
      fixtureId: fx.id,
      kickoff: fx.kickoff,
      homeTeam: { id: homeTeam.id, name: homeTeam.name, short: homeTeam.short, abbr: homeTeam.abbr },
      awayTeam: { id: awayTeam.id, name: awayTeam.name, short: awayTeam.short, abbr: awayTeam.abbr },
      archetype,
      archetypeLabel,
      topChalkPlayers: topProbs.slice(0, 3).map(p => ({
        id: p.id,
        name: p.name,
        teamAbbr: p.teamAbbr,
        ownership: p.ownership,
        oppPickProbPct: Number((p.oppPickProb * 100).toFixed(1)),
      })),
      candidates,
    });
  }

  // Evaluate every strategy profile (+ optional custom strategy) across all fixtures
  const strategiesToRun = { ...STRATEGY_PROFILES };
  if (customStrategy && customStrategy.weights) {
    strategiesToRun.custom = {
      id: 'custom',
      code: 'CUS',
      name: '自定义比例方案',
      badge: '手动调参',
      description: '按你在决策栏设定的四源权重与防撞车参数实时计算。',
      weights: normalizeWeights(customStrategy.weights),
      antiCollisionAlpha: clip(toFloat(customStrategy.antiCollisionAlpha, 3.0), 0.3, 5.0),
      minStartProb: clip(toFloat(customStrategy.minStartProb, 0.55), 0.0, 0.95),
      superSubMultiplier: clip(toFloat(customStrategy.superSubMultiplier, 1.0), 0.7, 1.6),
    };
  }

  const K = Math.max(2, Math.min(30, Math.round(toFloat(groupSizeK, 8))));
  const mustHaveSet = new Set((constraints?.mustHaveIds || []).map(Number));
  const excludeSet = new Set((constraints?.excludeIds || []).map(Number));

  const strategyResults = {};
  for (const [stratId, strat] of Object.entries(strategiesToRun)) {
    strategyResults[stratId] = runSingleStrategyOnFixtures({
      strat,
      fixturesEvaluated,
      K,
      mustHaveSet,
      excludeSet,
    });
  }

  return {
    roundId: round.id,
    event: eventGw,
    deadline: round.deadline,
    groupSizeK: K,
    fixtures: fixturesEvaluated,
    strategies: strategyResults,
  };
}

function normalizeWeights(w) {
  const keys = ['fpl', 'elevenify', 'odds', 'whoscored'];
  const raw = Object.fromEntries(keys.map(k => [k, Math.max(0, toFloat(w?.[k], 0))]));
  const sum = keys.reduce((s, k) => s + raw[k], 0);
  if (sum <= 1e-6) return { fpl: 0.35, elevenify: 0.25, odds: 0.15, whoscored: 0.25 };
  return Object.fromEntries(keys.map(k => [k, Number((raw[k] / sum).toFixed(4))]));
}

function runSingleStrategyOnFixtures({ strat, fixturesEvaluated, K, mustHaveSet, excludeSet }) {
  const w = normalizeWeights(strat.weights);
  const picks = {};
  const matchPicks = [];
  let totalEv = 0;
  let totalBaseXp = 0;
  let totalPoolBonus = 0;
  let avgSurvival = 0;

  for (const fx of fixturesEvaluated) {
    // Step 1: compute expected Chosen 1 individual points E[X_i] for every candidate under this strategy's weights
    const scored = fx.candidates.map(c => {
      const y90 =
        w.fpl * c.experts90.fpl +
        w.elevenify * c.experts90.elevenify +
        w.odds * c.experts90.odds +
        w.whoscored * c.experts90.whoscored;

      // Sub cameo expected points: 1 appearance pt + ~33% of attacking/bonus output above 2.0, boosted 1.5x by Chosen 1 rule!
      const nonApp90 = Math.max(0.2, y90 - 2.0);
      const subCameoRaw = 1.0 + 0.33 * nonApp90;
      const subCameoChosen1 = 1.5 * subCameoRaw * toFloat(strat.superSubMultiplier, 1.0);

      const expectedOwnPts =
        c.availability.health *
        (c.availability.startProb * y90 + c.availability.subProb * subCameoChosen1);

      return {
        ...c,
        y90: Number(y90.toFixed(2)),
        expectedOwnPts: Number(expectedOwnPts.toFixed(2)),
      };
    });

    // Step 2: compute analytical collision pool expectation for each candidate i
    const oppCount = K - 1;
    const enriched = scored.map(cand => {
      let expectedPoolTotal = 0;
      let expectedOtherUniques = 0;

      for (const other of scored) {
        if (other.id === cand.id) continue;
        const pj = other.oppPickProb;
        if (pj <= 1e-6) continue;
        const pZero = Math.pow(1 - pj, oppCount);
        const pOne = oppCount * pj * Math.pow(1 - pj, Math.max(0, oppCount - 1));
        const pCollide = Math.max(0, 1 - pZero - pOne);
        expectedPoolTotal += pCollide * other.expectedOwnPts;
        expectedOtherUniques += pOne;
      }

      const expectedPoolShare = expectedPoolTotal / (1.0 + expectedOtherUniques);
      const trueSurvival = Math.pow(1 - cand.oppPickProb, oppCount);
      const effectiveSurvival = Math.pow(
        1 - cand.oppPickProb,
        oppCount * toFloat(strat.antiCollisionAlpha, 1.0)
      );

      // Guardrail: penalize players below strategy's minStartProb unless they have high subProb & superSubMultiplier > 1.15
      const activePlayProb = cand.availability.startProb + 0.6 * cand.availability.subProb;
      let reliabilityMult = 1.0;
      if (cand.availability.health <= 0.05 || cand.minutes <= 0) {
        reliabilityMult = 0.05;
      } else if (
        cand.availability.startProb < strat.minStartProb &&
        !(strat.superSubMultiplier >= 1.2 && activePlayProb >= 0.42)
      ) {
        reliabilityMult = clip(cand.availability.startProb / Math.max(0.1, strat.minStartProb), 0.25, 1.0);
      }

      const cappedIfUnique = Math.min(20.0, cand.expectedOwnPts + expectedPoolShare);
      const trueEv = trueSurvival * cappedIfUnique;
      const rankingScore = effectiveSurvival * cappedIfUnique * reliabilityMult;

      return {
        ...cand,
        survivalProb: Number(trueSurvival.toFixed(4)),
        expectedPoolShare: Number(expectedPoolShare.toFixed(2)),
        cappedIfUnique: Number(cappedIfUnique.toFixed(2)),
        ev: Number(trueEv.toFixed(2)),
        rankingScore: Number(rankingScore.toFixed(4)),
      };
    });

    // Apply user manual constraints (exclude / mustHave)
    const eligible = enriched.filter(c => !excludeSet.has(c.id));
    const pool = eligible.length ? eligible : enriched;
    const forced = pool.find(c => mustHaveSet.has(c.id));

    const sorted = [...pool].sort((a, b) => b.rankingScore - a.rankingScore || b.ev - a.ev);
    const winner = forced || sorted[0];
    const backup = sorted.find(c => c.id !== winner?.id) || null;
    const topExpected5 = [...enriched]
      .sort((a, b) => b.expectedOwnPts - a.expectedOwnPts || b.ev - a.ev)
      .slice(0, 5)
      .map(summarizeCandidate);
    const activeCandidates = sorted
      .filter(c => c.minutes > 0 || c.ownership >= 0.5 || c.availability.startProb >= 0.1 || c.id === winner?.id)
      .slice(0, 30)
      .map(summarizeCandidate);

    if (winner) {
      picks[fx.fixtureId] = winner.id;
      totalEv += winner.ev;
      totalBaseXp += winner.expectedOwnPts;
      totalPoolBonus += winner.survivalProb * winner.expectedPoolShare;
      avgSurvival += winner.survivalProb;

      matchPicks.push({
        fixtureId: fx.fixtureId,
        kickoff: fx.kickoff,
        homeTeam: fx.homeTeam,
        awayTeam: fx.awayTeam,
        archetype: fx.archetype,
        archetypeLabel: fx.archetypeLabel,
        topChalkPlayers: fx.topChalkPlayers,
        pick: summarizeCandidate(winner),
        backup: backup ? summarizeCandidate(backup) : null,
        topCandidates: sorted.slice(0, 8).map(summarizeCandidate),
        topExpected5,
        allCandidates: activeCandidates,
        reason: buildPickReason(winner, fx, strat),
      });
    }
  }

  const count = Math.max(1, matchPicks.length);
  return {
    id: strat.id,
    code: strat.code,
    name: strat.name,
    badge: strat.badge,
    description: strat.description,
    weights: w,
    antiCollisionAlpha: strat.antiCollisionAlpha,
    picks,
    summary: {
      fixtureCount: matchPicks.length,
      totalEv: Number(totalEv.toFixed(2)),
      totalBaseXp: Number(totalBaseXp.toFixed(2)),
      expectedCollisionGain: Number(totalPoolBonus.toFixed(2)),
      avgSurvivalPct: Number(((avgSurvival / count) * 100).toFixed(1)),
    },
    matchPicks,
  };
}

function summarizeCandidate(c) {
  return {
    id: c.id,
    code: c.code,
    name: c.name,
    fullName: c.fullName,
    teamAbbr: c.teamAbbr,
    teamName: c.teamName,
    oppAbbr: c.oppAbbr,
    isHome: c.isHome,
    pos: c.pos,
    ownership: c.ownership,
    form: c.form,
    ppg: c.ppg,
    minutes: c.minutes,
    fdr: c.fdr,
    tacticalTag: c.tacticalTag,
    primaryLane: c.primaryLane,
    wsMatchupRatio: c.wsMatchupRatio,
    startProbPct: Math.round(c.availability.startProb * 100),
    subProbPct: Math.round(c.availability.subProb * 100),
    healthPct: Math.round(c.availability.health * 100),
    news: c.availability.news,
    experts90: c.experts90,
    macroContext: c.macroContext,
    y90: c.y90,
    expectedOwnPts: c.expectedOwnPts,
    oppPickProbPct: Number((c.oppPickProb * 100).toFixed(1)),
    survivalPct: Number((c.survivalProb * 100).toFixed(1)),
    expectedPoolShare: c.expectedPoolShare,
    ev: c.ev,
  };
}

function buildPickReason(winner, fx, strat) {
  const chalkNames = fx.topChalkPlayers
    .slice(0, 2)
    .map(p => `${p.name}(${p.oppPickProbPct}%)`)
    .join('、');
  const tagPart = winner.tacticalTag ? ` · WhoScored 标签「${winner.tacticalTag}」` : '';
  const lanePart =
    winner.wsMatchupRatio && Math.abs(winner.wsMatchupRatio - 1) >= 0.06
      ? `（对位系数 ${winner.wsMatchupRatio}x）`
      : '';
  return `${fx.archetypeLabel}：避开热门 ${chalkNames || '焦点球星'}，独选存活率 ${(winner.survivalProb * 100).toFixed(0)}%，自身期望 ${winner.expectedOwnPts.toFixed(1)} 分 + 预计分池红利 +${winner.expectedPoolShare.toFixed(1)} 分${tagPart}${lanePart} → 综合 EV ${winner.ev.toFixed(2)}（${strat.code}）。`;
}

/**
 * 精确 Chosen 1 官方计分回测模拟器（100% 对齐 chosen1_bundle.js 四分之一分制 + 替补 1.5x + 20 分上限）
 *
 * 输入：
 *   - round: Chosen 1 已结算或进行中的 round（含 snapshot & results）
 *   - strategyPicksByCode: { [stratId]: { [fixtureId]: playerId } }
 *   - fplLiveByElement: 来自 FPL /api/event/<gw>/live/ 的球员单场实际得分与替补状态字典
 *   - myAccountName: 当前登录用户名（从对手列表中剔除自己，模拟“假如我本轮用策略 S 参赛”的真实得分与小组名次）
 */
export function simulateWhatIfOnSettledRound({
  round,
  strategyPicksById,
  fplLiveElements = {},
  myAccountName = '',
}) {
  const results = round?.results;
  if (!results?.matches?.length) return null;

  const snapTeamById = new Map((round.snapshot?.teams || []).map(t => [Number(t.id), t]));
  const snapPlayerById = new Map((round.snapshot?.players || []).map(p => [Number(p.id), p]));
  const snapFixtureById = new Map((round.snapshot?.fixtures || []).map(f => [Number(f.id), f]));

  // Extract observed player quarter-points directly from Chosen 1 results first (ground truth!)
  // Chosen 1 stores points in quarter-points (realPts * 4)
  const observedQuarterPts = new Map(); // `${fixtureId}:${playerId}` -> { qPts, boosted, basePts }
  for (const m of results.matches) {
    for (const ent of m.entries || []) {
      if (ent.player != null && ent.choice?.points != null) {
        observedQuarterPts.set(`${m.fixture}:${ent.player}`, {
          qPts: Number(ent.choice.points),
          boosted: Boolean(ent.choice.boosted),
          basePts: ent.choice.base != null ? Number(ent.choice.base) : Number(ent.choice.points) / 4,
        });
      }
    }
    for (const sh of m.shares || []) {
      if (sh.player != null && sh.points != null && !observedQuarterPts.has(`${m.fixture}:${sh.player}`)) {
        observedQuarterPts.set(`${m.fixture}:${sh.player}`, {
          qPts: Number(sh.points),
          boosted: Boolean(sh.boosted),
          basePts: sh.base != null ? Number(sh.base) : Number(sh.points) / 4,
        });
      }
    }
  }

  // Fallback resolver using FPL /api/event/<gw>/live/ for players nobody in the room picked!
  function resolvePlayerQuarterScore(fixtureId, playerId) {
    const obs = observedQuarterPts.get(`${fixtureId}:${playerId}`);
    if (obs) return obs;

    const liveEl = fplLiveElements[String(playerId)] || fplLiveElements[Number(playerId)];
    if (!liveEl) return { qPts: 0, boosted: false, basePts: 0 };

    // FPL live explain is grouped by FPL fixture id; match either by fixture id or single-match fallback
    const explainList = liveEl.explain || [];
    let matchExplain = explainList.find(e => Number(e.fixture) === Number(fixtureId));
    if (!matchExplain && explainList.length === 1) {
      matchExplain = explainList[0];
    }

    let basePts = 0;
    let mins = 0;
    if (matchExplain?.stats) {
      for (const st of matchExplain.stats) {
        basePts += toFloat(st.points, 0);
        if (st.identifier === 'minutes') mins = toFloat(st.value, 0);
      }
    } else {
      basePts = toFloat(liveEl.stats?.total_points, 0);
      mins = toFloat(liveEl.stats?.minutes, 0);
    }

    // Determine if substitute appearance: played > 0 mins AND starts == 0 in live stats
    const totalStarts = toFloat(liveEl.stats?.starts, mins >= 60 ? 1 : 0);
    const isSub = mins > 0 && totalStarts === 0;
    const qPts = isSub ? Math.round(basePts * 6) : Math.round(basePts * 4); // 1.5x * 4 = 6!
    return { qPts, boosted: isSub, basePts };
  }

  const outcomes = {};
  for (const [stratId, picksMap] of Object.entries(strategyPicksById)) {
    let totalRealPts = 0;
    let uniqueHits = 0;
    let collisionCount = 0;
    const matchBreakdowns = [];

    // Also compute each opponent's re-simulated total IF our account was in this room with stratId!
    const opponentTotals = new Map();

    for (const m of results.matches) {
      const fx = snapFixtureById.get(Number(m.fixture));
      const [hT, aT] = (fx?.teams || []).map(tid => snapTeamById.get(Number(tid)) || { short: '?' });
      const label = `${hT.short || hT.name} vs ${aT.short || aT.name}`;

      const oppEntries = (m.entries || []).filter(
        e => !myAccountName || String(e.name).toLowerCase() !== String(myAccountName).toLowerCase()
      );
      for (const oe of oppEntries) {
        if (!opponentTotals.has(oe.name)) opponentTotals.set(oe.name, 0);
      }

      if (m.void || !m.scored) {
        matchBreakdowns.push({
          fixtureId: m.fixture,
          matchLabel: label,
          void: Boolean(m.void),
          scored: Boolean(m.scored),
          myPlayerId: picksMap?.[m.fixture] ?? null,
          myPlayerName: snapPlayerById.get(Number(picksMap?.[m.fixture]))?.name || '—',
          status: m.void ? 'void' : 'pending',
          points: 0,
        });
        continue;
      }

      const myPickId = picksMap?.[m.fixture] != null ? Number(picksMap[m.fixture]) : null;
      const roomEntries = [
        ...oppEntries.map(e => ({ name: e.name, isMe: false, player: e.player != null ? Number(e.player) : null })),
        { name: '__WHAT_IF_ME__', isMe: true, player: myPickId },
      ];

      // Count picks per player
      const counts = new Map();
      for (const re of roomEntries) {
        if (re.player != null) {
          counts.set(re.player, (counts.get(re.player) || 0) + 1);
        }
      }

      // Unique pickers count n & collision pool sum (in quarter-points)
      const uniquePickers = roomEntries.filter(re => re.player != null && counts.get(re.player) === 1);
      const nUnique = uniquePickers.length;

      let poolQuarterSum = 0;
      const collidedPlayerIds = [];
      for (const [pid, cnt] of counts.entries()) {
        if (cnt >= 2) {
          const sc = resolvePlayerQuarterScore(m.fixture, pid);
          poolQuarterSum += sc.qPts;
          collidedPlayerIds.push(pid);
        }
      }

      const bonusQuarterPerUnique = nUnique > 0 ? poolQuarterSum / nUnique : 0;

      // Score everyone in the simulated room
      let myMatchPts = 0;
      let myEarnedPts = 0;
      let myBonusPts = 0;
      let myBoosted = false;
      let myStatus = 'no_pick';

      for (const re of roomEntries) {
        let pts = 0;
        if (re.player != null) {
          const cnt = counts.get(re.player);
          const sc = resolvePlayerQuarterScore(m.fixture, re.player);
          if (cnt === 1) {
            const rawQ = Math.min(80, sc.qPts + bonusQuarterPerUnique); // 80 quarter-pts = 20.0 cap!
            pts = rawQ / 4.0;
            if (re.isMe) {
              myStatus = 'unique';
              myEarnedPts = sc.qPts / 4.0;
              myBonusPts = bonusQuarterPerUnique / 4.0;
              myBoosted = sc.boosted;
            }
          } else {
            pts = 0;
            if (re.isMe) {
              myStatus = 'collision';
              myBoosted = sc.boosted;
            }
          }
        }
        if (re.isMe) {
          myMatchPts = pts;
        } else {
          opponentTotals.set(re.name, (opponentTotals.get(re.name) || 0) + pts);
        }
      }

      if (myStatus === 'unique') uniqueHits++;
      if (myStatus === 'collision') collisionCount++;
      totalRealPts += myMatchPts;

      matchBreakdowns.push({
        fixtureId: m.fixture,
        matchLabel: label,
        myPlayerId: myPickId,
        myPlayerName: snapPlayerById.get(Number(myPickId))?.name || '—',
        status: myStatus,
        boosted: myBoosted,
        earnedPts: Number(myEarnedPts.toFixed(2)),
        poolBonusPts: Number(myBonusPts.toFixed(2)),
        points: Number(myMatchPts.toFixed(2)),
        collidedNames: collidedPlayerIds.map(pid => snapPlayerById.get(Number(pid))?.name || String(pid)),
      });
    }

    // Compute simulated group rank (1 = group 1st!)
    const leaderboard = [
      { name: '我 (What-If)', isMe: true, points: Number(totalRealPts.toFixed(1)) },
      ...[...opponentTotals.entries()].map(([name, pts]) => ({
        name,
        isMe: false,
        points: Number(pts.toFixed(1)),
      })),
    ].sort((a, b) => b.points - a.points);

    const myRank = leaderboard.findIndex(r => r.isMe) + 1;
    const topOpponentPts = leaderboard.find(r => !r.isMe)?.points ?? 0;

    outcomes[stratId] = {
      roundId: round.id,
      event: round.event,
      totalPoints: Number(totalRealPts.toFixed(1)),
      simulatedRank: myRank,
      roomSize: leaderboard.length,
      gapVsTopOpponent: Number((totalRealPts - topOpponentPts).toFixed(1)),
      uniqueHits,
      collisionCount,
      matchBreakdowns,
    };
  }

  return outcomes;
}
