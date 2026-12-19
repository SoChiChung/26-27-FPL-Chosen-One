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
 * v2.0 升级版 5 套并行博弈方案（基于 GW15 真实 Loss 校准 + 二阶反踩踏 + 分池食腐猎手）
 *   - S1 (balanced_v1)     : 分组赛（南极组）默认主推 — 二阶对手画像均衡博弈
 *   - S2 (pool_scavenger)  : 企鹅大乱斗默认主推 — 故意选极低热度静默首发蹲大热门撞车分池（食腐猎手）
 *   - S3 (whoscored_lane)  : WhoScored 近6轮三路镜像与定位球错位专杀
 *   - S4 (blindspot_sniper): 次热门心理盲区狙击（专打 2%–22% 无人敢选的二线高分主力，复刻 GW15 冠军打法）
 *   - S5 (ceiling_supersub): 高上限爆点攻击手 + 1.5x 替补奇兵流（GW15 回测第一名）
 *
 * 注：为保持历史账本向后兼容，旧键名 elevenify_odds / fortress_antichalk 自动映射到新策略元数据或保留别名。
 */
export const STRATEGY_PROFILES = {
  balanced_v1: {
    id: 'balanced_v1',
    code: 'S1',
    name: '二阶画像均衡方案',
    badge: '分组赛主推 · GW16新规',
    description: 'GW16+ 全额吃池 + 10分结界模型：四源 Loss 校准权重 + 同组对手画像预测撞车，避开大热与 0.3% 网红踩踏区，优先高存活吃满全额分池。',
    weights: { fpl: 0.42, elevenify: 0.18, odds: 0.12, whoscored: 0.28 },
    antiCollisionAlpha: 1.25,
    minStartProb: 0.62,
    superSubMultiplier: 1.05,
    modeType: 'balanced',
  },
  pool_scavenger: {
    id: 'pool_scavenger',
    code: 'S2',
    name: '分池食腐猎手',
    badge: '大乱斗主推 · 全额蹲池',
    description: 'GW16 新规版本答案：在多热门对撞的富矿局里故意锁定极低热度 (0.1%–2.5%) 非网红静默铁主力，坐等热门撞车全额白嫖高达 +10 分/人的公共池冲顶 20 分闪卡。',
    weights: { fpl: 0.34, elevenify: 0.24, odds: 0.16, whoscored: 0.26 },
    antiCollisionAlpha: 1.65,
    minStartProb: 0.72,
    superSubMultiplier: 0.95,
    modeType: 'scavenger',
  },
  whoscored_lane: {
    id: 'whoscored_lane',
    code: 'S3',
    name: 'WhoScored 三路专杀',
    badge: '战术错位',
    description: '重仓最新 GW10-GW15 三路攻防镜像错位与定位球空霸特征，叠加 GW16 全额分池收益，挖掘战术盲区爆点。',
    weights: { fpl: 0.25, elevenify: 0.13, odds: 0.10, whoscored: 0.52 },
    antiCollisionAlpha: 1.15,
    minStartProb: 0.60,
    superSubMultiplier: 1.05,
    modeType: 'tactical',
  },
  blindspot_sniper: {
    id: 'blindspot_sniper',
    code: 'S4',
    name: '次热门盲区狙击',
    badge: '心理真空带',
    description: '针对“半数玩家不敢选球星、扎堆 0.2% 冷门”的群体心理，精准狙击 2.5%–20% 持有率的二线高产出核心，稳吃独选池与自身高分。',
    weights: { fpl: 0.44, elevenify: 0.18, odds: 0.12, whoscored: 0.26 },
    antiCollisionAlpha: 1.00,
    minStartProb: 0.65,
    superSubMultiplier: 1.05,
    modeType: 'blindspot',
  },
  ceiling_supersub: {
    id: 'ceiling_supersub',
    code: 'S5',
    name: '高上限爆点与 1.5x 奇兵',
    badge: '高爆发 · 闪卡冲刺',
    description: '强抓近期高状态开火权核心与强队常规进攻替补 (1.5× 倍率)，兼顾 ≥10 分撞选结界回血与 20 分满额闪卡爆发。',
    weights: { fpl: 0.48, elevenify: 0.14, odds: 0.10, whoscored: 0.28 },
    antiCollisionAlpha: 0.90,
    minStartProb: 0.28,
    superSubMultiplier: 1.32,
    modeType: 'ceiling',
  },
};

export const STRATEGY_IDS = Object.keys(STRATEGY_PROFILES);

/**
 * WhoScored 单场三路攻防 + 定位球镜像对位预期分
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
  if (health >= 0.95 && startProb >= 0.72 && form >= 4.2) {
    startProb = Math.max(startProb, 0.92);
  }
  // 近期轮换上位修正：赛季总首发少但近 4 轮 form >= 3.0 说明近期已进入主力轮换
  if (health >= 0.90 && startProb < 0.55 && form >= 3.2) {
    startProb = Math.max(startProb, Math.min(0.75, 0.28 + 0.09 * form));
  }
  if (minutes <= 0 && starts <= 0) {
    startProb = 0.01;
  }
  startProb = clip(startProb, 0.0, 0.98);

  const estStarterMins = Math.min(minutes, starts * 82);
  const benchMins = Math.max(0, minutes - estStarterMins);
  const nonStartGames = Math.max(1, played - starts);
  const estSubApps = Math.min(nonStartGames, benchMins / 20);
  let subProb = clip((estSubApps / nonStartGames) * (1 - startProb), 0.0, 1 - startProb);

  const pos = fplPlayer.pos || 'MID';
  if ((pos === 'MID' || pos === 'FWD') && startProb >= 0.30 && startProb <= 0.85 && (minutes >= 150 || form >= 2.5)) {
    subProb = Math.max(subProb, Math.min(1 - startProb, 0.26));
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

function getOwnershipZone(own) {
  if (own < 1.0) return 'ultraCold';
  if (own < 3.5) return 'low';
  if (own < 15.0) return 'mid';
  return 'chalk';
}

export const DEFAULT_OPPONENT_CALIBRATION = {
  version: '3.1',
  shrinkK: 8.0,
  temperature: 1.0,
  zeroOwnPenalty: 0.62,
  subBoost: 0.55,
  chalkPow: 0.75,
  zoneSmooth: 2.2,
  fdrGain: 0.08,
  logOwnGain: 0.08,
  formGain: 0.08,
  perOpponentTemp: {},
};

const ZONE_ZH = {
  ultraCold: '极寒<1%',
  low: '低温1–3.5%',
  mid: '中温3.5–15%',
  chalk: '大热门≥15%',
};

const POS_ZH = { GKP: '门将', DEF: '后卫', MID: '中场', FWD: '前锋' };

function buildOppPickReasons(c, opp, zPref, pPref, hRank) {
  const reasons = [];
  const z = getOwnershipZone(c.ownership);
  if (z === 'chalk' && c.ownership >= 20) {
    reasons.push(`高热置顶(${c.ownership}%)`);
  } else if (zPref[z] >= 0.32) {
    reasons.push(`契合${ZONE_ZH[z]}偏好(${Math.round(zPref[z] * 100)}%)`);
  }
  if ((pPref[c.pos] || 0) >= 0.36) {
    reasons.push(`命中${POS_ZH[c.pos]}癖好(${Math.round(pPref[c.pos] * 100)}%)`);
  }
  if (hRank && hRank <= 2) {
    reasons.push('显眼冷门踩踏点');
  } else if (c.availability.startProb >= 0.72) {
    reasons.push('铁打主力');
  } else if ((c.pos === 'MID' || c.pos === 'FWD') && c.minutes >= 150 && c.availability.subProb >= 0.2) {
    reasons.push('1.5x 替补奇兵');
  }
  if (c.form >= 4.8 && toFloat(opp.avgForm, 3.6) >= 3.9) {
    reasons.push(`追高热手(Form ${c.form})`);
  }
  return reasons.slice(0, 3);
}

/**
 * v3.0 第一步立足点：按每位对手独立风格预测其单场 Top-3 选人及精确概率分布
 *
 * 输出：
 *   1) opponentForecasts: 每位具名对手的 Top-3 预测（含绝对概率 probPct 与 Top-3 内部相对概率 top3SharePct）、
 *      Top-3 总覆盖率、长尾概率及用于赛后精确计算 Brier/NLL 的紧凑分布摘要；
 *   2) candidates: 严格由上述所有对手预测概率矩阵 P_m(i) 精确推导出的独选存活率 S_i = ∏(1 - P_m(i))、
 *      多人撞车率 P(C_i >= 2)、预期对手数 ΣP_m(i) 与 Top-3 被点名次数 top3Mentions；
 *   3) forecastRadar: 本场对手预测共识雷达（最多对手 Top-3 扎堆撞车点 vs 0 对手点名真空安全区）。
 */
export function forecastOpponentsForFixture(
  candidates,
  opponentProfiles = [],
  targetOpponentCount = 11,
  calibration = null
) {
  const cal = {
    ...DEFAULT_OPPONENT_CALIBRATION,
    ...(calibration || {}),
    perOpponentTemp: {
      ...DEFAULT_OPPONENT_CALIBRATION.perOpponentTemp,
      ...(calibration?.perOpponentTemp || {}),
    },
  };

  // Identify "Hipster Magnets" STRICTLY inside ultraCold (<1.0%) — prevents 1.0–1.5% low-zone players from double-dipping!
  const ultraColdActive = [...candidates]
    .filter(
      c =>
        c.ownership < 1.0 &&
        c.availability.health > 0.4 &&
        (c.availability.startProb >= 0.30 || c.minutes >= 250)
    )
    .sort(
      (a, b) =>
        b.ownership * 5.0 +
        b.form * 1.1 +
        b.ppg * 0.9 +
        b.availability.startProb * 1.8 -
        (a.ownership * 5.0 + a.form * 1.1 + a.ppg * 0.9 + a.availability.startProb * 1.8)
    );
  const hipsterMagnetRank = new Map(ultraColdActive.slice(0, 5).map((c, idx) => [c.id, idx + 1]));

  // Default calibrated Chosen 1 community prior (fitted on GW15 N=362 empirical picks)
  const COMMUNITY_PRIOR = {
    memberId: null,
    name: '社区平均玩家',
    isVirtual: true,
    styleTag: '社区双峰先验',
    posTag: '均衡',
    zoneShares: { ultraCold: 0.44, low: 0.21, mid: 0.21, chalk: 0.14 },
    posShares: { GKP: 8, DEF: 26, MID: 49, FWD: 17 },
    avgForm: 3.6,
    avgLogOwn: Math.log(2.0),
    stdLogOwn: 1.55,
    sampleWeight: 0.0,
    picksCount: 0,
  };

  // Include ALL named opponents in the active league first (sampled first, then unsampled with prior), then pad virtual slots if K > roster
  const activeOpps = [];
  const inLeagueNamed = (opponentProfiles || [])
    .filter(p => p.isInActiveLeague)
    .sort((a, b) => Number(Boolean(b.hasSamples)) - Number(Boolean(a.hasSamples)) || (b.picksCount || 0) - (a.picksCount || 0));

  for (const kp of inLeagueNamed.slice(0, targetOpponentCount)) {
    const picksN = kp.hasSamples ? kp.picksCount || 10 : 0;
    const sw = picksN > 0 ? clip(picksN / (picksN + cal.shrinkK), 0.30, 0.88) : 0.0;
    activeOpps.push({
      memberId: kp.memberId || null,
      name: kp.name,
      isVirtual: false,
      hasSamples: Boolean(kp.hasSamples),
      styleTag: kp.styleTag || '待建档',
      posTag: kp.posTag || '均衡',
      zoneShares: kp.zoneShares || COMMUNITY_PRIOR.zoneShares,
      posShares: kp.posBreakdownPct || COMMUNITY_PRIOR.posShares,
      avgForm: kp.pastScoreStats?.avgForm ?? COMMUNITY_PRIOR.avgForm,
      avgLogOwn: kp.avgLogOwn ?? COMMUNITY_PRIOR.avgLogOwn,
      stdLogOwn: kp.stdLogOwn ?? COMMUNITY_PRIOR.stdLogOwn,
      sampleWeight: Number(sw.toFixed(3)),
      picksCount: picksN,
    });
  }
  while (activeOpps.length < targetOpponentCount) {
    activeOpps.push({
      ...COMMUNITY_PRIOR,
      name: `未知对手#${activeOpps.length + 1}`,
      isVirtual: true,
      hasSamples: false,
    });
  }

  // Count playable candidates per zone in this match to convert zone preference into per-candidate density
  const zoneCounts = { ultraCold: 1, low: 1, mid: 1, chalk: 1 };
  let activeCandidateCount = 0;
  for (const c of candidates) {
    const playable = c.availability.health > 0.2 && (c.availability.startProb >= 0.15 || c.minutes >= 45 || c.ownership >= 0.2);
    if (playable) {
      activeCandidateCount++;
      zoneCounts[getOwnershipZone(c.ownership)]++;
    }
  }

  const oppProbs = [];
  const opponentForecasts = [];
  const top3HitMap = new Map(); // playerId -> [{ name, rank, probPct }]

  for (const opp of activeOpps) {
    const sw = opp.sampleWeight;
    const zPref = {
      ultraCold: sw * toFloat(opp.zoneShares?.ultraCold, 0.44) + (1 - sw) * COMMUNITY_PRIOR.zoneShares.ultraCold,
      low: sw * toFloat(opp.zoneShares?.low, 0.21) + (1 - sw) * COMMUNITY_PRIOR.zoneShares.low,
      mid: sw * toFloat(opp.zoneShares?.mid, 0.21) + (1 - sw) * COMMUNITY_PRIOR.zoneShares.mid,
      chalk: sw * toFloat(opp.zoneShares?.chalk, 0.14) + (1 - sw) * COMMUNITY_PRIOR.zoneShares.chalk,
    };
    const pPref = {
      GKP: sw * (toFloat(opp.posShares?.GKP, 8) / 100) + (1 - sw) * 0.08,
      DEF: sw * (toFloat(opp.posShares?.DEF, 26) / 100) + (1 - sw) * 0.26,
      MID: sw * (toFloat(opp.posShares?.MID, 49) / 100) + (1 - sw) * 0.49,
      FWD: sw * (toFloat(opp.posShares?.FWD, 17) / 100) + (1 - sw) * 0.17,
    };
    const formSlope = clip((toFloat(opp.avgForm, 3.6) - 3.1) * cal.formGain, -0.06, 0.22);
    const targetLogOwn = sw * toFloat(opp.avgLogOwn, Math.log(2.0)) + (1 - sw) * Math.log(2.0);
    const logOwnStd = Math.max(1.0, toFloat(opp.stdLogOwn, 1.55));
    const oppKey = opp.memberId ? `id:${opp.memberId}` : `name:${opp.name}`;
    const effTemp = clip(
      toFloat(cal.perOpponentTemp?.[oppKey] ?? cal.perOpponentTemp?.[opp.name], cal.temperature),
      0.75,
      1.35
    );

    // Two-Stage Hierarchical Zone-Normalized Choice Model:
    //   Stage 1: Opponent chooses ownership zone z with probability proportional to zPref[z] * avail(z)
    //   Stage 2: Within zone z, opponent chooses player i proportional to position/starter/salience/form
    //   => Strictly preserves each opponent's true zone habit without distorting 1–3.5% vs <1% or >15% chalk!
    const byZone = { ultraCold: [], low: [], mid: [], chalk: [] };
    for (let idx = 0; idx < candidates.length; idx++) {
      const c = candidates[idx];
      const zone = getOwnershipZone(c.ownership);
      if (c.availability.health <= 0.03) {
        byZone[zone].push({ idx, w: 0.00001 });
        continue;
      }
      const isActiveSquad = c.minutes >= 45 || c.ownership >= 0.2 || c.form > 0 || c.availability.startProb >= 0.12;
      if (!isActiveSquad) {
        byZone[zone].push({ idx, w: c.availability.health * 0.0015 });
        continue;
      }

      const subWeight = (c.pos === 'MID' || c.pos === 'FWD') && c.minutes >= 150 ? cal.subBoost : 0.25;
      const playBase =
        c.availability.health * (0.05 + 0.84 * c.availability.startProb + subWeight * c.availability.subProb);
      const posMult = clip(pPref[c.pos] / ({ GKP: 0.08, DEF: 0.26, MID: 0.49, FWD: 0.17 }[c.pos] || 0.25), 0.38, 2.15);

      // Within-zone salience (strictly scoped to its own zone!)
      const chalkSalience =
        zone === 'chalk' ? Math.pow(Math.max(15.0, c.ownership) / 15.0, cal.chalkPow ?? 0.75) : 1.0;
      const hRank = zone === 'ultraCold' ? hipsterMagnetRank.get(c.id) : null;
      const hipsterSalience = hRank === 1 ? 1.90 : hRank === 2 ? 1.55 : hRank === 3 ? 1.25 : 0.90;

      // Gentle continuous log-ownership affinity within/across zone
      const lo = Math.log(c.ownership + 0.12);
      const logOwnMult =
        cal.logOwnGain > 0
          ? clip(Math.exp(-cal.logOwnGain * Math.pow((lo - targetLogOwn) / logOwnStd, 2)), 0.60, 1.20)
          : 1.0;

      const fdrMult = Math.exp(cal.fdrGain * toFloat(c.fdrAdv, 0));
      const formMult = clip(1.0 + formSlope * (c.form - 3.0), 0.58, 2.05);
      const zeroOwnPen = c.ownership < 0.05 ? cal.zeroOwnPenalty : 1.0;

      const score = Math.max(
        0.00001,
        playBase * posMult * chalkSalience * hipsterSalience * logOwnMult * fdrMult * formMult * zeroOwnPen
      );
      byZone[zone].push({ idx, w: Math.pow(score, effTemp) });
    }

    // Capacity-regularized Hierarchical Zone Choice:
    //   Normalizes each zone by `0.55 * BASE_ZONE_CAPACITY[z] + 0.45 * sumW` so:
    //   1) A sparse zone (e.g. only 1-2 players in 1–3.5%) never explodes into a fake magnet;
    //   2) High-ownership chalk stars (e.g. 45–77% Haaland/De Cuyper) cleanly dominate per-player crowding;
    //   3) Extreme <1% opponents still concentrate real mass inside <1% active starters!
    const BASE_ZONE_CAPACITY = { ultraCold: 15.0, low: 5.0, mid: 4.5, chalk: 1.5 };
    const rawProbs = new Array(candidates.length).fill(0);
    let totalProbMass = 0;
    for (const z of ['ultraCold', 'low', 'mid', 'chalk']) {
      const sumW = byZone[z].reduce((s, r) => s + r.w, 0);
      if (sumW <= 1e-6) continue;
      const effDenom = 0.55 * BASE_ZONE_CAPACITY[z] + 0.45 * sumW;
      const zScale = Math.max(0.005, zPref[z]) / effDenom;
      for (const r of byZone[z]) {
        const val = zScale * r.w;
        rawProbs[r.idx] = val;
        totalProbMass += val;
      }
    }
    const probs = rawProbs.map(v => (totalProbMass > 0 ? v / totalProbMass : 1 / Math.max(1, candidates.length)));
    oppProbs.push(probs);

    // Extract explicit Top-3 forecast (and compact top-10 + sumProbSq for exact post-round audit)
    const rankedIdx = probs
      .map((p, idx) => ({ idx, p }))
      .sort((a, b) => b.p - a.p);

    const top3Raw = rankedIdx.slice(0, 3);
    const top3Mass = top3Raw.reduce((s, r) => s + r.p, 0) || 1e-6;
    const sumProbSq = probs.reduce((s, p) => s + p * p, 0);

    const top3 = top3Raw.map((r, rankIdx) => {
      const c = candidates[r.idx];
      const probPct = Number((r.p * 100).toFixed(1));
      if (!opp.isVirtual) {
        const arr = top3HitMap.get(c.id) || [];
        arr.push({ name: opp.name, rank: rankIdx + 1, probPct });
        top3HitMap.set(c.id, arr);
      }
      return {
        rank: rankIdx + 1,
        playerId: c.id,
        code: c.code ?? null,
        name: c.name,
        teamAbbr: c.teamAbbr,
        pos: c.pos,
        ownership: c.ownership,
        prob: Number(r.p.toFixed(4)),
        probPct,
        top3SharePct: Number(((r.p / top3Mass) * 100).toFixed(1)),
        reasons: buildOppPickReasons(c, opp, zPref, pPref, hipsterMagnetRank.get(c.id)),
      };
    });

    if (!opp.isVirtual) {
      opponentForecasts.push({
        memberId: opp.memberId,
        name: opp.name,
        hasSamples: Boolean(opp.hasSamples),
        picksCount: opp.picksCount,
        styleTag: opp.styleTag,
        posTag: opp.posTag,
        sampleWeight: opp.sampleWeight,
        calibrationTemp: Number(effTemp.toFixed(2)),
        top3,
        top3CoveragePct: Number((top3Mass * 100).toFixed(1)),
        otherTailPct: Number(((1 - top3Mass) * 100).toFixed(1)),
        top10: rankedIdx.slice(0, 10).map(r => ({
          playerId: candidates[r.idx].id,
          prob: Number(r.p.toFixed(4)),
        })),
        sumProbSq: Number(sumProbSq.toFixed(5)),
        activeCandidateCount: Math.max(10, activeCandidateCount),
      });
    }
  }

  // Stage 2 Bridge: Derive EXACT survival, collision prob, expected collider count, and Top-3 exposure from oppProbs!
  const enrichedCandidates = candidates.map((c, idx) => {
    let pZero = 1.0;
    let sumProb = 0.0;
    const perOpp = [];
    for (let m = 0; m < activeOpps.length; m++) {
      const pm = clip(oppProbs[m][idx], 0, 0.99);
      pZero *= 1.0 - pm;
      sumProb += pm;
      if (!activeOpps[m].isVirtual) {
        perOpp.push({ name: activeOpps[m].name, prob: pm });
      }
    }
    let pOne = 0.0;
    for (let m = 0; m < activeOpps.length; m++) {
      const pm = clip(oppProbs[m][idx], 0, 0.99);
      const prodOthers = pZero / Math.max(1e-6, 1.0 - pm);
      pOne += pm * prodOthers;
    }
    const pCollide = clip(1.0 - pZero - pOne, 0, 1);
    const meanOppProb = activeOpps.length > 0 ? sumProb / activeOpps.length : 0;

    perOpp.sort((a, b) => b.prob - a.prob);
    const likelyOpponents = perOpp
      .filter(x => x.prob >= 0.045)
      .slice(0, 3)
      .map(x => `${x.name}(${Math.round(x.prob * 100)}%)`);

    const top3Targets = (top3HitMap.get(c.id) || []).sort((a, b) => b.probPct - a.probPct);

    return {
      ...c,
      oppPickProb: Number(meanOppProb.toFixed(4)),
      expectedOppCount: Number(sumProb.toFixed(3)),
      heteroSurvivalProb: Number(clip(pZero, 0.001, 0.999).toFixed(4)),
      oppExactlyOneProb: Number(clip(pOne, 0, 1).toFixed(4)),
      oppCollideProb: Number(pCollide.toFixed(4)),
      isHipsterMagnet: hipsterMagnetRank.has(c.id) && hipsterMagnetRank.get(c.id) <= 2,
      top3Mentions: top3Targets.length,
      top3TargetedBy: top3Targets.slice(0, 4).map(t => `${t.name}(#${t.rank} ${t.probPct}%)`),
      likelyOpponents,
    };
  });

  // Match-level Forecast Radar: hotspots targeted by multiple opponents' Top-3 vs untouched safe starters
  const mostTargetedPlayers = [...enrichedCandidates]
    .filter(c => c.top3Mentions > 0 || c.oppCollideProb >= 0.08)
    .sort((a, b) => b.oppCollideProb - a.oppCollideProb || b.top3Mentions - a.top3Mentions)
    .slice(0, 5)
    .map(c => ({
      playerId: c.id,
      code: c.code ?? null,
      name: c.name,
      teamAbbr: c.teamAbbr,
      pos: c.pos,
      ownership: c.ownership,
      top3Mentions: c.top3Mentions,
      top3TargetedBy: c.top3TargetedBy,
      expectedOppCount: c.expectedOppCount,
      collideProbPct: Number((c.oppCollideProb * 100).toFixed(1)),
    }));

  const zeroTargetSafePicks = [...enrichedCandidates]
    .filter(c => c.top3Mentions === 0 && c.availability.health > 0.7 && c.availability.startProb >= 0.65)
    .sort((a, b) => b.heteroSurvivalProb * (b.experts90?.fpl || 3) - a.heteroSurvivalProb * (a.experts90?.fpl || 3))
    .slice(0, 3)
    .map(c => ({
      playerId: c.id,
      code: c.code ?? null,
      name: c.name,
      teamAbbr: c.teamAbbr,
      pos: c.pos,
      ownership: c.ownership,
      survivalPct: Number((c.heteroSurvivalProb * 100).toFixed(1)),
    }));

  return {
    candidates: enrichedCandidates,
    opponentForecasts,
    forecastRadar: {
      namedOpponentCount: opponentForecasts.length,
      totalSimulatedOpponents: activeOpps.length,
      mostTargetedPlayers,
      zeroTargetSafePicks,
    },
  };
}

/**
 * 构建整轮（GW）针对特定联赛（如 南极组 12人 vs 企鹅大乱斗 15+人）的候选评分与 5 套策略推荐
 * 立足点：先逐一预测每位对手的单场 Top-3 选人概率，再以对手预测矩阵 P 为基底求解 GW16+ 数学最优解。
 */
export function evaluateRoundAllStrategies({
  round,
  fplData,
  oddsData,
  wsProfile,
  groupSizeK = 12,
  opponentProfiles = [],
  opponentCalibration = null,
  customStrategy = null,
  constraints = {},
}) {
  const eventGw = Number(round.event);
  const snapshot = round.snapshot || { teams: [], players: [], fixtures: [] };

  const fplPlayers = fplData?.players || [];
  const fplById = new Map(fplPlayers.map(p => [Number(p.id), p]));
  const fplByCode = new Map(fplPlayers.map(p => [Number(p.code), p]));

  const fplTeams = fplData?.teams || [];
  const fplTeamById = new Map(fplTeams.map(t => [Number(t.id), t]));
  const fplTeamByShort = new Map(fplTeams.map(t => [String(t.short_name).toUpperCase(), t]));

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
    const mp = Math.max(1, playedByTeamId[tid] || 14);
    if (totXg > 0) xgPmByTeam[tid] = totXg / mp;
  }
  const xgVals = Object.values(xgPmByTeam);
  const leagueAvgXgPm = xgVals.length ? xgVals.reduce((a, b) => a + b, 0) / xgVals.length : 1.40;

  const gwForecasts = oddsData?.byGw?.[eventGw] || { teams: {}, fixtures: [] };
  const K = Math.max(2, Math.min(40, Math.round(toFloat(groupSizeK, 12))));
  const oppCount = K - 1;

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

    const rawCandidates = [];
    for (const sp of matchPlayers) {
      const isHome = Number(sp.team) === Number(homeSnapId);
      const ownTeam = isHome ? homeTeam : awayTeam;
      const oppTeam = isHome ? awayTeam : homeTeam;
      const fdr = isHome ? fdrPair.homeFdr : fdrPair.awayFdr;
      const oppFdr = isHome ? fdrPair.awayFdr : fdrPair.homeFdr;
      const fdrAdv = oppFdr - fdr;

      const fplP = fplById.get(Number(sp.id)) || fplByCode.get(Number(sp.code)) || null;
      const pos = POS_MAP[sp.position] || fplP?.pos || 'MID';
      const fplTid = ownTeam.fplTeamId;
      const playedMatches = playedByTeamId[fplTid] || 15;

      const avail = estimateAvailability(fplP, playedMatches);
      const minutes = Math.max(0, toFloat(fplP?.minutes));
      const nineties = minutes / 90.0;
      const ownership = toFloat(sp.ownership ?? fplP?.selected_by_percent, 0);
      const formVal = toFloat(fplP?.form, 0);
      const rawPpg = toFloat(fplP?.points_per_game, 0);

      // 1) Pure FPL Statistical Expert (y_fpl) — calibrated bias (+0.25 intercept lift from GW15 -0.511 bias)
      const ppgPrior = POS_PPG_PRIOR[pos] ?? 3.5;
      const sampleW = minutes > 0 ? minutes / (minutes + 240.0) : 0.0;
      const shrunkPpg = sampleW * rawPpg + (1.0 - sampleW) * ppgPrior;

      let formBasePpg = shrunkPpg;
      if (minutes >= 90) {
        if (pos === 'MID' || pos === 'FWD') {
          formBasePpg = 0.64 * clip(formVal, 1.3, 9.8) + 0.36 * shrunkPpg + 0.22;
        } else {
          formBasePpg = 0.26 * clip(formVal, 2.0, 7.2) + 0.74 * shrunkPpg + 0.15;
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

      const teamGwRows = gwForecasts.teams?.[ownTeam.abbr]?.matches || [];
      const sideRow = teamGwRows.find(r => r.opp === oppTeam.abbr) || teamGwRows[0] || null;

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

      const yElevenify = projectFromTeamMacro(elGoals, elCs);
      const yOdds =
        mktOddsGoals != null || mktOddsCs != null
          ? projectFromTeamMacro(mktOddsGoals ?? elGoals, mktOddsCs ?? elCs)
          : yElevenify;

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

      rawCandidates.push({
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
        price: fplP?.price ?? 5.0,
        form: Number(formVal.toFixed(1)),
        ppg: Number(rawPpg.toFixed(2)),
        minutes,
        starts: toFloat(fplP?.starts, 0),
        fdr,
        fdrAdv,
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
      });
    }

    const { candidates, opponentForecasts, forecastRadar } = forecastOpponentsForFixture(
      rawCandidates,
      opponentProfiles,
      oppCount,
      opponentCalibration
    );

    const topProbs = [...candidates].sort((a, b) => b.oppCollideProb - a.oppCollideProb || b.oppPickProb - a.oppPickProb);
    const maxOwnership = Math.max(0, ...candidates.map(c => c.ownership));
    const sumCollideProb = candidates.reduce((s, c) => s + c.oppCollideProb, 0);

    let archetype = 'C';
    let archetypeLabel = '均势分散局（分池薄 · 拼个人分）';
    if (maxOwnership >= 32 || sumCollideProb >= 0.72) {
      archetype = 'A';
      archetypeLabel = '高撞车富矿局（适合蹲分池）';
    } else if (maxOwnership >= 18 || sumCollideProb >= 0.45) {
      archetype = 'B';
      archetypeLabel = '焦点博弈局（次热门盲区）';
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
        top3Mentions: p.top3Mentions,
        top3TargetedBy: p.top3TargetedBy,
        oppPickProbPct: Number((p.oppPickProb * 100).toFixed(1)),
        collideProbPct: Number((p.oppCollideProb * 100).toFixed(0)),
      })),
      opponentForecasts,
      forecastRadar,
      candidates,
    });
  }

  const strategiesToRun = { ...STRATEGY_PROFILES };
  if (customStrategy && customStrategy.weights) {
    strategiesToRun.custom = {
      id: 'custom',
      code: 'CUS',
      name: '自定义比例方案',
      badge: '手动调参',
      description: '按你在决策栏设定的四源权重与防撞车参数实时计算。',
      weights: normalizeWeights(customStrategy.weights),
      antiCollisionAlpha: clip(toFloat(customStrategy.antiCollisionAlpha, 1.12), 0.3, 5.0),
      minStartProb: clip(toFloat(customStrategy.minStartProb, 0.55), 0.0, 0.95),
      superSubMultiplier: clip(toFloat(customStrategy.superSubMultiplier, 1.05), 0.7, 1.6),
      modeType: 'custom',
    };
  }

  const mustHaveSet = new Set((constraints?.mustHaveIds || []).map(Number));
  const excludeSet = new Set((constraints?.excludeIds || []).map(Number));

  const strategyResults = {};
  for (const [stratId, strat] of Object.entries(strategiesToRun)) {
    strategyResults[stratId] = runSingleStrategyOnFixtures({
      strat,
      fixturesEvaluated,
      K,
      eventGw,
      mustHaveSet,
      excludeSet,
    });
  }

  return {
    roundId: round.id,
    leagueId: round.leagueId ?? null,
    event: eventGw,
    ruleMode: eventGw >= 16 ? 'gw16_barrier' : 'legacy_split',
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
  if (sum <= 1e-6) return { fpl: 0.42, elevenify: 0.18, odds: 0.12, whoscored: 0.28 };
  return Object.fromEntries(keys.map(k => [k, Number((raw[k] / sum).toFixed(4))]));
}

/**
 * 确定性 3 点右偏得分分布（保留精确期望 mu，反映 FPL 低迷/常态/爆发三档，用于 GW16+ 10 分结界与 20 分上限凹函数截断）
 */
function buildPlayerScoreQuadrature(mu, playProb = 0.8) {
  const mean = toFloat(mu, 0);
  const xLo = playProb < 0.35 ? 0.0 : Math.max(-0.5, 0.35 * mean);
  const xMid = 0.90 * mean;
  const xHi = (mean - 0.35 * xLo - 0.45 * xMid) / 0.20;
  return [
    { w: 0.35, x: xLo },
    { w: 0.45, x: xMid },
    { w: 0.20, x: xHi },
  ];
}

function runSingleStrategyOnFixtures({ strat, fixturesEvaluated, K, eventGw = 16, mustHaveSet, excludeSet }) {
  const isGw16BarrierRule = Number(eventGw) >= 16;
  const M = Math.max(1, Number(K || 12) - 1);
  const w = normalizeWeights(strat.weights);
  const picks = {};
  const matchPicks = [];
  let totalEv = 0;
  let totalBaseXp = 0;
  let totalPoolBonus = 0;
  let avgSurvival = 0;

  for (const fx of fixturesEvaluated) {
    const scored = fx.candidates.map(c => {
      const y90 =
        w.fpl * c.experts90.fpl +
        w.elevenify * c.experts90.elevenify +
        w.odds * c.experts90.odds +
        w.whoscored * c.experts90.whoscored;

      const nonApp90 = Math.max(0.2, y90 - 2.0);
      const subCameoRaw = 1.0 + 0.33 * nonApp90;
      const subCameoChosen1 = 1.5 * subCameoRaw * toFloat(strat.superSubMultiplier, 1.0);

      const expectedOwnPts =
        c.availability.health *
        (c.availability.startProb * y90 + c.availability.subProb * subCameoChosen1);

      const playProb = clip(c.availability.health * (c.availability.startProb + c.availability.subProb), 0, 1);
      const quad = buildPlayerScoreQuadrature(expectedOwnPts, playProb);
      // GW16+: 每名撞选球员对每位独选玩家的贡献上限为 10 分，负分照扣
      const expectedCapped10 = quad.reduce((s, q) => s + q.w * Math.min(10.0, q.x), 0);

      return {
        ...c,
        y90: Number(y90.toFixed(2)),
        expectedOwnPts: Number(expectedOwnPts.toFixed(2)),
        expectedCapped10,
        _quad: quad,
      };
    });

    const enriched = scored.map(cand => {
      let expectedPoolTotal = 0;
      let expectedPoolVar = 0;
      let expectedOtherUniques = 0;

      for (const other of scored) {
        if (other.id === cand.id) continue;
        if (isGw16BarrierRule) {
          // GW16+ 新规：每位独选玩家全额获得每名撞选球员的完整得分（单人最多贡献 10 分，负分照扣），不再除以独选人数！
          const contrib = other.expectedCapped10;
          expectedPoolTotal += other.oppCollideProb * contrib;
          expectedPoolVar += other.oppCollideProb * (1.0 - other.oppCollideProb) * contrib * contrib;
        } else {
          expectedPoolTotal += other.oppCollideProb * other.expectedOwnPts;
        }
        expectedOtherUniques += other.oppExactlyOneProb;
      }

      const expectedPoolShare = isGw16BarrierRule
        ? expectedPoolTotal
        : expectedPoolTotal / (1.0 + expectedOtherUniques);

      const trueSurvival = cand.heteroSurvivalProb;
      // Apply user/strategy antiCollisionAlpha directly in log-survival space: S_eff = S_true^alpha
      const effectiveSurvival = Math.pow(trueSurvival, toFloat(strat.antiCollisionAlpha, 1.0));

      const activePlayProb = cand.availability.startProb + 0.6 * cand.availability.subProb;
      let reliabilityMult = 1.0;
      if (cand.availability.health <= 0.05 || (cand.minutes <= 0 && cand.form <= 0)) {
        reliabilityMult = 0.05;
      } else if (
        cand.availability.startProb < strat.minStartProb &&
        !(strat.superSubMultiplier >= 1.2 && activePlayProb >= 0.40)
      ) {
        reliabilityMult = clip(cand.availability.startProb / Math.max(0.1, strat.minStartProb), 0.25, 1.0);
      }

      // Mode-specific game-theoretic tactical shaping (directly coupled to Opponent Top-3 Forecasts):
      let tacticalShapeMult = 1.0;
      if (strat.modeType === 'scavenger') {
        // 分池食腐猎手：当本场由对手预测矩阵推导出高撞车池 (expectedPoolShare >= 4.5 或 A/B 类局 或 大乱斗 K>=14) 时，
        // 优先锁定 0 名对手 Top-3 指向、低持有且非网红踩踏点的静默铁主力，坐等对手预测撞车点互撞，全额白嫖撞车池！
        const richPoolThreshold = isGw16BarrierRule ? 4.5 : 0.85;
        const isRichPool =
          expectedPoolShare >= richPoolThreshold || fx.archetype === 'A' || fx.archetype === 'B' || K >= 14;
        if (isRichPool) {
          if (cand.top3Mentions === 0 && cand.ownership <= 2.5 && !cand.isHipsterMagnet && cand.availability.startProb >= 0.65) {
            tacticalShapeMult *= 1.35;
          } else if (cand.top3Mentions === 0 && cand.ownership <= 4.0 && !cand.isHipsterMagnet && cand.availability.startProb >= 0.70) {
            tacticalShapeMult *= 1.15;
          } else if (cand.top3Mentions >= 2 || cand.isHipsterMagnet) {
            tacticalShapeMult *= 0.72;
          } else if (cand.ownership >= 8.0) {
            tacticalShapeMult *= 0.46;
          } else if (cand.ownership > 4.0) {
            tacticalShapeMult *= 0.72;
          }
        }
      } else if (strat.modeType === 'blindspot') {
        // 次热门心理盲区狙击：奖励 2.0% - 20.0% 持有率区间且避开对手 Top-3 扎堆的高产主力
        if (cand.ownership >= 2.0 && cand.ownership <= 20.0 && cand.top3Mentions <= 1) {
          tacticalShapeMult *= 1.18;
        } else if (cand.top3Mentions >= 3 || (cand.ownership < 0.8 && cand.isHipsterMagnet)) {
          tacticalShapeMult *= 0.82;
        } else if (cand.ownership > 30.0) {
          tacticalShapeMult *= 0.78;
        }
      }

      let cappedIfUnique = Math.min(20.0, cand.expectedOwnPts + expectedPoolShare);
      let shapedPayoff = cappedIfUnique;
      let barrierCollideEv = 0;
      let flashCardProb = 0;

      if (isGw16BarrierRule) {
        // 3×3 凹函数截断积分：精确评估 min(20, X_i + FullPool) 与 20 分闪卡概率
        const poolSigma = Math.sqrt(Math.max(0, expectedPoolVar));
        const poolGrid = [
          { q: 0.25, p: Math.max(0, expectedPoolShare - 1.1 * poolSigma) },
          { q: 0.50, p: expectedPoolShare },
          { q: 0.25, p: expectedPoolShare + 1.1 * poolSigma },
        ];
        let uPay = 0;
        let fProb = 0;
        for (const xNode of cand._quad) {
          for (const pNode of poolGrid) {
            const rawTotal = xNode.x + pNode.p;
            uPay += xNode.w * pNode.q * Math.min(20.0, rawTotal);
            if (rawTotal >= 20.0) fProb += xNode.w * pNode.q;
          }
        }
        cappedIfUnique = uPay;
        flashCardProb = trueSurvival * fProb;

        // GW16+ 撞选分结界（>=10 分平分）：直接由对手预测矩阵的精确期望人数 ΣP_m(i) 算条件撞选人数 c_i >= 2
        const pCollideSelf = Math.max(0, 1.0 - trueSurvival);
        const exactExpOpp = cand.expectedOppCount ?? M * cand.oppPickProb;
        const condOtherPickers =
          pCollideSelf > 1e-4 ? Math.max(1.0, exactExpOpp / pCollideSelf) : 1.0;
        const expectedTotalColliders = 1.0 + condOtherPickers;
        const condBarrierPayoff = cand._quad.reduce(
          (s, q) => s + q.w * (q.x >= 10.0 ? q.x / expectedTotalColliders : 0),
          0
        );
        barrierCollideEv = pCollideSelf * condBarrierPayoff;

        const poolBoost = strat.modeType === 'scavenger' ? 1.15 : 1.0;
        shapedPayoff = Math.min(20.0, cappedIfUnique * (poolBoost > 1 ? 1.0 + 0.08 * (expectedPoolShare / 10) : 1.0));
      } else {
        const poolWeight = strat.modeType === 'scavenger' ? 1.38 : 1.0;
        shapedPayoff = Math.min(20.0, cand.expectedOwnPts + poolWeight * expectedPoolShare);
      }

      const trueEv = trueSurvival * cappedIfUnique + barrierCollideEv;
      const rankingScore =
        (effectiveSurvival * shapedPayoff + barrierCollideEv) * reliabilityMult * tacticalShapeMult;

      return {
        ...cand,
        survivalProb: Number(trueSurvival.toFixed(4)),
        expectedPoolShare: Number(expectedPoolShare.toFixed(2)),
        cappedIfUnique: Number(cappedIfUnique.toFixed(2)),
        barrierEv: Number(barrierCollideEv.toFixed(2)),
        flashCardPct: Number((flashCardProb * 100).toFixed(1)),
        ev: Number(trueEv.toFixed(2)),
        rankingScore: Number(rankingScore.toFixed(4)),
      };
    });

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
        forecastRadar: fx.forecastRadar,
        opponentForecasts: fx.opponentForecasts,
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
    price: c.price,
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
    expectedOppCount: c.expectedOppCount ?? 0,
    collideProbPct: Number(((c.oppCollideProb || 0) * 100).toFixed(0)),
    isHipsterMagnet: Boolean(c.isHipsterMagnet),
    top3Mentions: c.top3Mentions ?? 0,
    top3TargetedBy: c.top3TargetedBy || [],
    likelyOpponents: c.likelyOpponents || [],
    survivalPct: Number((c.survivalProb * 100).toFixed(1)),
    expectedPoolShare: c.expectedPoolShare,
    barrierEv: c.barrierEv ?? 0,
    flashCardPct: c.flashCardPct ?? 0,
    ev: c.ev,
  };
}

function buildPickReason(winner, fx, strat) {
  const chalkNames = fx.topChalkPlayers
    .slice(0, 2)
    .map(p => `${p.name}(${p.top3Mentions ? `${p.top3Mentions}人Top3/` : ''}撞${p.collideProbPct ?? p.oppPickProbPct}%)`)
    .join('、');
  const tagPart = winner.tacticalTag ? ` · WS「${winner.tacticalTag}」` : '';
  const flashPart = winner.flashCardPct >= 10 ? ` · 冲20分闪卡 ${winner.flashCardPct}%` : '';
  const oppAvoidPart =
    winner.top3Mentions === 0
      ? ' · 0位对手Top3指向(完全错位)'
      : ` · ${winner.top3Mentions}位对手Top3指向(${(winner.top3TargetedBy || []).slice(0, 2).join(',')})`;
  return `预测对手扎堆 ${chalkNames || '分散'}${oppAvoidPart}，独选存活 ${(winner.survivalProb * 100).toFixed(0)}%，自身 ${winner.expectedOwnPts.toFixed(1)} + 全额池 +${winner.expectedPoolShare.toFixed(1)}${flashPart}${tagPart} → EV ${winner.ev.toFixed(2)}（${strat.code}）。`;
}

/**
 * 计算已结算轮次上四个专家模型的真实首发预测误差 Loss (MAE / RMSE / Bias)
 */
export function computeExpertPredictionLoss(evaluation, fplLiveElements = {}) {
  const errs = { fpl: [], elevenify: [], odds: [], whoscored: [], ensemble: [] };
  for (const fx of evaluation?.fixtures || []) {
    for (const c of fx.candidates || []) {
      const live = fplLiveElements[String(c.id)] || fplLiveElements[Number(c.id)];
      const mins = toFloat(live?.stats?.minutes, 0);
      if (mins < 60) continue;
      const actual = toFloat(live?.stats?.total_points, 0);
      for (const k of ['fpl', 'elevenify', 'odds', 'whoscored']) {
        errs[k].push(toFloat(c.experts90?.[k], 0) - actual);
      }
      const ens =
        0.42 * toFloat(c.experts90?.fpl) +
        0.18 * toFloat(c.experts90?.elevenify) +
        0.12 * toFloat(c.experts90?.odds) +
        0.28 * toFloat(c.experts90?.whoscored);
      errs.ensemble.push(ens - actual);
    }
  }
  const sampleCount = errs.fpl.length;
  if (!sampleCount) return null;

  const metrics = {};
  for (const [k, list] of Object.entries(errs)) {
    const mae = list.reduce((s, e) => s + Math.abs(e), 0) / list.length;
    const rmse = Math.sqrt(list.reduce((s, e) => s + e * e, 0) / list.length);
    const bias = list.reduce((s, e) => s + e, 0) / list.length;
    metrics[k] = {
      mae: Number(mae.toFixed(3)),
      rmse: Number(rmse.toFixed(3)),
      bias: Number(bias.toFixed(3)),
    };
  }
  return { sampleCount, metrics };
}

/**
 * 精确 Chosen 1 官方计分回测模拟器（四分之一分制 + 替补 1.5x + 20 分上限）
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

  const observedQuarterPts = new Map();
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

  function resolvePlayerQuarterScore(fixtureId, playerId) {
    const obs = observedQuarterPts.get(`${fixtureId}:${playerId}`);
    if (obs) return obs;

    const liveEl = fplLiveElements[String(playerId)] || fplLiveElements[Number(playerId)];
    if (!liveEl) return { qPts: 0, boosted: false, basePts: 0 };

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

    const totalStarts = toFloat(liveEl.stats?.starts, mins >= 60 ? 1 : 0);
    const isSub = mins > 0 && totalStarts === 0;
    const qPts = isSub ? Math.round(basePts * 6) : Math.round(basePts * 4);
    return { qPts, boosted: isSub, basePts };
  }

  // Extract our actual submitted score in this round if we participated
  const myActualTotalRow = (results.totals || []).find(
    t => t.isSelf || (myAccountName && String(t.name).toLowerCase() === String(myAccountName).toLowerCase())
  );
  const myActualPts = myActualTotalRow ? Number((Number(myActualTotalRow.points) / 4).toFixed(1)) : null;

  const outcomes = {};
  for (const [stratId, picksMap] of Object.entries(strategyPicksById)) {
    let totalRealPts = 0;
    let uniqueHits = 0;
    let collisionCount = 0;
    const matchBreakdowns = [];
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

      const counts = new Map();
      for (const re of roomEntries) {
        if (re.player != null) {
          counts.set(re.player, (counts.get(re.player) || 0) + 1);
        }
      }

      const uniquePickers = roomEntries.filter(re => re.player != null && counts.get(re.player) === 1);
      const nUnique = uniquePickers.length;
      const useBarrierRule = Number(round.event) >= 16;

      let poolQuarterSum = 0;
      const collidedPlayerIds = [];
      for (const [pid, cnt] of counts.entries()) {
        if (cnt >= 2) {
          const sc = resolvePlayerQuarterScore(m.fixture, pid);
          // GW16+ 新规：每名撞选球员全额计入独选分池，单人最多贡献 10 分 (q=40)，负分照扣！
          poolQuarterSum += useBarrierRule ? Math.min(40, sc.qPts) : sc.qPts;
          collidedPlayerIds.push(pid);
        }
      }

      // GW16+ 不再除以独选人数 nUnique；GW15 及以前按 nUnique 平分
      const bonusQuarterPerUnique = useBarrierRule
        ? poolQuarterSum
        : nUnique > 0
          ? poolQuarterSum / nUnique
          : 0;

      let myMatchPts = 0;
      let myEarnedPts = 0;
      let myBonusPts = 0;
      let myBoosted = false;
      let myBarrierBroken = false;
      let myFlashCard = false;
      let myStatus = 'no_pick';

      for (const re of roomEntries) {
        let pts = 0;
        if (re.player != null) {
          const cnt = counts.get(re.player);
          const sc = resolvePlayerQuarterScore(m.fixture, re.player);
          if (cnt === 1) {
            const rawQ = Math.min(80, sc.qPts + bonusQuarterPerUnique);
            pts = rawQ / 4.0;
            if (re.isMe) {
              myStatus = 'unique';
              myEarnedPts = sc.qPts / 4.0;
              myBonusPts = bonusQuarterPerUnique / 4.0;
              myBoosted = sc.boosted;
              myFlashCard = useBarrierRule && rawQ >= 80;
            }
          } else {
            // GW16+ 撞选分结界：含替补倍率达到 10 分 (q>=40) 时破结界，撞选者平分该得分；否则各得 0 分
            const barrierBroken = useBarrierRule && sc.qPts >= 40;
            pts = barrierBroken ? sc.qPts / cnt / 4.0 : 0;
            if (re.isMe) {
              myStatus = barrierBroken ? 'barrier_split' : 'collision';
              myEarnedPts = pts;
              myBoosted = sc.boosted;
              myBarrierBroken = barrierBroken;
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
      if (myStatus === 'collision' || myStatus === 'barrier_split') collisionCount++;
      totalRealPts += myMatchPts;

      matchBreakdowns.push({
        fixtureId: m.fixture,
        matchLabel: label,
        myPlayerId: myPickId,
        myPlayerName: snapPlayerById.get(Number(myPickId))?.name || '—',
        status: myStatus,
        boosted: myBoosted,
        barrierBroken: myBarrierBroken,
        flashCard: myFlashCard,
        earnedPts: Number(myEarnedPts.toFixed(2)),
        poolBonusPts: Number(myBonusPts.toFixed(2)),
        points: Number(myMatchPts.toFixed(2)),
        collidedNames: collidedPlayerIds.map(pid => snapPlayerById.get(Number(pid))?.name || String(pid)),
      });
    }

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
      leagueId: round.leagueId ?? null,
      event: round.event,
      totalPoints: Number(totalRealPts.toFixed(1)),
      myActualPoints: myActualPts,
      regretVsTopOpponent: Number((Math.max(0, topOpponentPts - totalRealPts)).toFixed(1)),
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
