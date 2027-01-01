import { LANES, LANE_MIRROR, POS_MAP, toFloat } from './data-sources.mjs';

const GOAL_POINTS = { GKP: 6.0, DEF: 6.0, MID: 5.0, FWD: 4.0 };
const CS_POINTS = { GKP: 4.0, DEF: 4.0, MID: 1.0, FWD: 0.0 };
// Pure position priors — strictly NO market_value / price_excess inflation!
const POS_PPG_PRIOR = { GKP: 3.45, DEF: 3.35, MID: 3.55, FWD: 3.65 };
const POS_XG_SHARE_PRIOR = { GKP: 0.0, DEF: 0.04, MID: 0.14, FWD: 0.27 };
const POS_XA_SHARE_PRIOR = { GKP: 0.005, DEF: 0.06, MID: 0.16, FWD: 0.10 };
// Aligned with FPL AI Manager's non_market_shares (strictly 0% Market Value):
// GKP/DEF lean on macro clean-sheet odds; MID/FWD lean on WhoScored 6-GW attack/lane distribution + FPL form/ep_next.
const POS_EXPERT_SHARES = {
  GKP: { fpl: 0.18, elevenify: 0.34, odds: 0.24, whoscored: 0.24 },
  DEF: { fpl: 0.20, elevenify: 0.28, odds: 0.20, whoscored: 0.32 },
  MID: { fpl: 0.34, elevenify: 0.16, odds: 0.12, whoscored: 0.38 },
  FWD: { fpl: 0.38, elevenify: 0.15, odds: 0.11, whoscored: 0.36 },
};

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
    badge: '分组赛主推 · 防撞高xP',
    description: '防撞第一要义 + 融合预计 FPL 分（WhoScored 近6轮分路 × FPL AI Manager）+ 十分率安全垫：坚决避开 3 人以上扎堆火坑，在 0–1 人指向安全区优选高预计分与高十分率主力。',
    weights: { fpl: 0.44, elevenify: 0.16, odds: 0.12, whoscored: 0.28 },
    antiCollisionAlpha: 1.08,
    minStartProb: 0.65,
    superSubMultiplier: 1.05,
    modeType: 'balanced',
  },
  pool_scavenger: {
    id: 'pool_scavenger',
    code: 'S2',
    name: '分池食腐猎手',
    badge: '大乱斗主推 · 踩踏收割',
    description: 'GW16 大乱斗实盘 88.3 分季军方案升级版：专抓多人撞选人数加权富矿局，锁定 0 对手指向的健康高产首发（自动拉黑伤疑与 0% 高 Form 妖人陷阱），兼吃个人无上限分 + 高倍率撞车池。',
    weights: { fpl: 0.40, elevenify: 0.18, odds: 0.14, whoscored: 0.28 },
    antiCollisionAlpha: 1.24,
    minStartProb: 0.72,
    superSubMultiplier: 0.95,
    modeType: 'scavenger',
  },
  whoscored_lane: {
    id: 'whoscored_lane',
    code: 'S3',
    name: 'WhoScored 三路专杀',
    badge: 'GW13-18 战术错位',
    description: '重仓最新 GW13-GW18 三路攻防镜像错位与定位球空霸特征，结合位置加权预计 FPL 分数与十分率模型放大单场战术克制爆点。',
    weights: { fpl: 0.26, elevenify: 0.12, odds: 0.10, whoscored: 0.52 },
    antiCollisionAlpha: 1.10,
    minStartProb: 0.62,
    superSubMultiplier: 1.05,
    modeType: 'tactical',
  },
  blindspot_sniper: {
    id: 'blindspot_sniper',
    code: 'S4',
    name: '次热门盲区狙击',
    badge: '无上限高产核心',
    description: '针对社区向 1%–12% 迁移的最新生态，精准狙击 0–1 人 Top-3 指向的二线高开火权核心，吃满无上限个人高分 + 分池。',
    weights: { fpl: 0.45, elevenify: 0.17, odds: 0.12, whoscored: 0.26 },
    antiCollisionAlpha: 1.00,
    minStartProb: 0.66,
    superSubMultiplier: 1.05,
    modeType: 'blindspot',
  },
  ceiling_supersub: {
    id: 'ceiling_supersub',
    code: 'S5',
    name: '无上限爆点与 1.5x 奇兵',
    badge: '≥15分闪卡冲刺',
    description: '受益于 GW17 取消 20 分上限 + 15 分闪卡门槛：强抓高上限核心与强队常规进攻替补 (1.5×)，兼顾 ≥10 分破结界回血。',
    weights: { fpl: 0.48, elevenify: 0.14, odds: 0.10, whoscored: 0.28 },
    antiCollisionAlpha: 0.88,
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
  const ownShotsLane = ownAttOp.shots_by_lane_pm || {};
  const ownKpLane = ownAttOp.kp_by_lane_pm || {};
  const teamEcosystemMult = clip(Math.pow(ownOpShotsPm / lgShotsPm, 0.30), 0.80, 1.16);

  const laneShotMult = {};
  const laneKpMult = {};
  let teamLaneWeightedSum = 0;
  let teamLaneWeightDenom = 0;
  for (const attLane of LANES) {
    const defLane = LANE_MIRROR[attLane];
    const baseDefS = Math.max(0.6, toFloat(lgShotsLane[defLane], 2.0));
    const baseDefK = Math.max(0.6, toFloat(lgKpLane[defLane], 2.2));
    const baseAttS = Math.max(0.6, toFloat(lgShotsLane[attLane], 2.0));
    const baseAttK = Math.max(0.6, toFloat(lgKpLane[attLane], 2.2));
    const concS = toFloat(oppShotsConcLane[defLane], baseDefS);
    const concK = toFloat(oppKpConcLane[defLane], baseDefK);
    const ownS = toFloat(ownShotsLane[attLane], baseAttS);
    const ownK = toFloat(ownKpLane[attLane], baseAttK);
    // Team 6-GW attack-lane funneling × Opponent 6-GW mirrored defensive-lane leakage
    const ownShotTilt = clip(Math.pow((ownS + 0.8 * baseAttS) / (1.8 * baseAttS), 0.22), 0.88, 1.14);
    const ownKpTilt = clip(Math.pow((ownK + 0.8 * baseAttK) / (1.8 * baseAttK), 0.22), 0.88, 1.14);
    laneShotMult[attLane] = clip(
      Math.pow((concS + 0.5 * baseDefS) / (1.5 * baseDefS), 0.65) * oppGoalLeakMult * ownShotTilt,
      0.64,
      1.55
    );
    laneKpMult[attLane] = clip(
      Math.pow((concK + 0.5 * baseDefK) / (1.5 * baseDefK), 0.65) * oppGoalLeakMult * ownKpTilt,
      0.64,
      1.55
    );
    const laneVol = Math.max(0.2, ownS + ownK);
    teamLaneWeightedSum += laneVol * (0.55 * laneShotMult[attLane] + 0.45 * laneKpMult[attLane]);
    teamLaneWeightDenom += laneVol;
  }
  const teamLaneSynergy = teamLaneWeightDenom > 0 ? clip(teamLaneWeightedSum / teamLaneWeightDenom, 0.78, 1.32) : 1.0;

  const oppSpConc = toFloat(oppDefSp.shots_pm, lgSpShotsPm);
  const spMult = clip(Math.pow((oppSpConc + 1.0) / (lgSpShotsPm + 1.0), 0.65), 0.72, 1.42);

  if (!pWs) {
    const baseDefXp = Math.max(
      1.0,
      2.0 + csPts - gcPen + bonusRate + dcPtsRate + (pos !== 'DEF' ? 0.22 * teamLaneSynergy : 0.08 * teamLaneSynergy)
    );
    return {
      wsXp: clip(0.72 * baseDefXp + 0.28 * fallbackXp * clip(teamLaneSynergy, 0.90, 1.12), 0.8, 12.5),
      matchupRatio: Number(teamLaneSynergy.toFixed(3)),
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
  version: '4.2',
  shrinkK: 10.5,
  maxSampleWeight: 0.80,
  temperature: 0.98,
  zeroOwnPenalty: 0.62,
  subBoost: 0.58,
  chalkPow: 0.75,
  zoneSmooth: 2.2,
  fdrGain: 0.08,
  logOwnGain: 0.06,
  formGain: 0.08,
  capWeight: 0.45,
  midOwnSalience: true,
  // v4.1 位置降权 + 冷门自然归中场机制（N=1081 实证：<1% 极冷选人 61.9% 落在 MID）
  posExp: 0.50,
  posClipLo: 0.68,
  posClipHi: 1.42,
  coldMidBoost: 0.14,
  // v4.1 双阶强弱心态（强队虐菜暴分 vs 弱队低负博冷）
  stage1MidShift: 0.12,
  stage2SwGain: 0.09,
  haulBonus: 0.10,
  underdogBonus: 0.14,
  // v4.2 上轮表现出色暗调视觉概率 + 上轮0分钟冷板凳降噪 + 狡诈玩家变招因子
  lastGwGain: 0.26,
  dnpDamp: 0.44,
  cunningGain: 0.75,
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
  const cSup = toFloat(c.teamSupremacy, 0);
  const swTilt = toFloat(opp.strongWeakTilt, 0);
  if (cSup >= 0.48 && swTilt >= 0.20 && (c.pos === 'MID' || c.pos === 'FWD' || c.ownership >= 5)) {
    reasons.push('强队暴分心态');
  } else if (cSup <= -0.48 && swTilt <= -0.18 && c.ownership < 3.5) {
    reasons.push('弱旅低负博冷');
  }
  if (c.lastGwPts != null && c.lastGwPts >= 6) {
    reasons.push(`上轮${c.lastGwPts}分入视野`);
  }
  if (toFloat(opp.cunningScore, 0) >= 0.56 && c.ownership >= 1.0 && c.ownership <= 12.0) {
    reasons.push('狡诈换档次热区');
  }
  if (z === 'chalk' && c.ownership >= 20) {
    reasons.push(`高热置顶(${c.ownership}%)`);
  } else if (zPref[z] >= 0.32) {
    reasons.push(`契合${ZONE_ZH[z]}偏好(${Math.round(zPref[z] * 100)}%)`);
  }
  if (z === 'ultraCold' && c.pos === 'MID') {
    reasons.push('冷门自然归中场');
  } else if ((pPref[c.pos] || 0) >= 0.42) {
    reasons.push(`偏爱${POS_ZH[c.pos]}(${Math.round(pPref[c.pos] * 100)}%)`);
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

  // Identify "Hipster Magnets" STRICTLY inside ultraCold (<1.0%) — INCLUDING 0.0% high-Form geek traps & last-GW standouts!
  const lastGwGainCal = toFloat(cal.lastGwGain, 0.26);
  const ultraColdActive = [...candidates]
    .filter(c => {
      const playedLast = c.lastGwMins == null ? true : c.lastGwMins > 0 || c.availability.startProb >= 0.60;
      return (
        c.ownership < 1.0 &&
        c.availability.health > 0.4 &&
        playedLast &&
        (c.availability.startProb >= 0.30 || c.minutes >= 220 || c.form >= 3.6)
      );
    })
    .sort((a, b) => {
      const lLiftA = lastGwGainCal > 0 && a.lastGwPts != null ? Math.max(0, a.lastGwPts - 3) * 0.45 : 0;
      const lLiftB = lastGwGainCal > 0 && b.lastGwPts != null ? Math.max(0, b.lastGwPts - 3) * 0.45 : 0;
      return (
        b.ownership * 4.5 +
        b.form * 1.5 +
        b.ppg * 0.9 +
        b.availability.startProb * 1.7 +
        lLiftB -
        (a.ownership * 4.5 + a.form * 1.5 + a.ppg * 0.9 + a.availability.startProb * 1.7 + lLiftA)
      );
    });
  const hipsterMagnetRank = new Map(ultraColdActive.slice(0, 5).map((c, idx) => [c.id, idx + 1]));

  // Calibrated Chosen 1 community prior (updated on GW15+GW16 N=742 empirical picks reflecting migration into 1–15%)
  const COMMUNITY_PRIOR = {
    memberId: null,
    name: '社区平均玩家',
    isVirtual: true,
    styleTag: '社区双峰先验',
    posTag: '均衡',
    zoneShares: { ultraCold: 0.37, low: 0.22, mid: 0.27, chalk: 0.14 },
    posShares: { GKP: 8, DEF: 26, MID: 49, FWD: 17 },
    avgForm: 3.7,
    avgLogOwn: Math.log(2.4),
    stdLogOwn: 1.55,
    sampleWeight: 0.0,
    picksCount: 0,
  };

  // Include ALL named opponents in the active league first (sampled first, then unsampled with prior), then pad virtual slots if K > roster
  const activeOpps = [];
  const inLeagueNamed = (opponentProfiles || [])
    .filter(p => p.isInActiveLeague)
    .sort(
      (a, b) =>
        (a.standingRank ?? 999) - (b.standingRank ?? 999) ||
        Number(Boolean(b.hasSamples)) - Number(Boolean(a.hasSamples)) ||
        (b.picksCount || 0) - (a.picksCount || 0)
    );

  for (const kp of inLeagueNamed.slice(0, targetOpponentCount)) {
    const picksN = kp.hasSamples ? kp.picksCount || 10 : 0;
    const maxSw = toFloat(cal.maxSampleWeight, 0.80);
    const cunning = toFloat(kp.cunningStats?.cunningScore ?? kp.cunningScore, 0.35);
    const cunningGain = toFloat(cal.cunningGain, 0.75);
    let sw = picksN > 0 ? clip(picksN / (picksN + cal.shrinkK), 0.25, maxSw) : 0.0;
    if (cunningGain > 0 && kp.hasSamples) {
      // Cunning/volatile players unlock historical rigidity; steady honest players lock in tighter!
      sw = clip(sw * (1.10 - 0.42 * cunningGain * cunning), 0.20, 0.85);
    }
    activeOpps.push({
      memberId: kp.memberId || null,
      name: kp.name,
      playerCode: kp.playerCode || null,
      standingRank: kp.standingRank || null,
      isVirtual: false,
      hasSamples: Boolean(kp.hasSamples),
      styleTag: kp.styleTag || '待建档',
      posTag: kp.posTag || '均衡',
      strongWeakTag: kp.strongWeakTag || '强弱均衡派',
      strongWeakGroup: kp.strongWeakGroup || 'balanced',
      strongWeakTilt: toFloat(kp.strongWeakStats?.strongWeakTilt ?? kp.strongWeakTilt, 0),
      cunningTag: kp.cunningTag || '常规微调派',
      cunningGroup: kp.cunningGroup || 'adaptive',
      cunningScore: cunning,
      lastCollRate: toFloat(kp.cunningStats?.lastCollRate, 0.30),
      lastMeanOwn: toFloat(kp.cunningStats?.lastMeanOwn, 5.0),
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
      strongWeakTag: '强弱均衡派',
      strongWeakGroup: 'balanced',
      strongWeakTilt: 0,
      cunningTag: '常规微调派',
      cunningGroup: 'adaptive',
      cunningScore: 0.35,
      lastCollRate: 0.30,
      lastMeanOwn: 5.0,
      isVirtual: true,
      hasSamples: false,
    });
  }

  // Match-level Strong-vs-Weak asymmetry (|teamSupremacy| >= 0.48 indicates clear favorite vs underdog)
  const matchSupAbs = candidates.length ? Math.max(...candidates.map(c => Math.abs(toFloat(c.teamSupremacy, 0)))) : 0;
  const isLopsidedMatch = matchSupAbs >= 0.48;
  const lopCentered = clip((matchSupAbs - 0.42) / 0.65, -0.35, 1.0);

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

  const CUNNING_PIVOT_ZONE = { ultraCold: 0.28, low: 0.32, mid: 0.30, chalk: 0.10 };

  for (const opp of activeOpps) {
    const sw = opp.sampleWeight;
    const cunning = toFloat(opp.cunningScore, 0.35);
    const cunningGain = toFloat(cal.cunningGain, 0.75);
    const pivotBlend =
      cunningGain > 0 && opp.hasSamples
        ? cunningGain * clip(0.18 * cunning + (toFloat(opp.lastCollRate, 0) >= 0.45 ? 0.14 : 0), 0, 0.28)
        : 0;
    const priorZ =
      pivotBlend > 0
        ? {
            ultraCold: (1 - pivotBlend) * COMMUNITY_PRIOR.zoneShares.ultraCold + pivotBlend * CUNNING_PIVOT_ZONE.ultraCold,
            low: (1 - pivotBlend) * COMMUNITY_PRIOR.zoneShares.low + pivotBlend * CUNNING_PIVOT_ZONE.low,
            mid: (1 - pivotBlend) * COMMUNITY_PRIOR.zoneShares.mid + pivotBlend * CUNNING_PIVOT_ZONE.mid,
            chalk: (1 - pivotBlend) * COMMUNITY_PRIOR.zoneShares.chalk + pivotBlend * CUNNING_PIVOT_ZONE.chalk,
          }
        : COMMUNITY_PRIOR.zoneShares;

    const zPref = {
      ultraCold: sw * toFloat(opp.zoneShares?.ultraCold, 0.37) + (1 - sw) * priorZ.ultraCold,
      low: sw * toFloat(opp.zoneShares?.low, 0.22) + (1 - sw) * priorZ.low,
      mid: sw * toFloat(opp.zoneShares?.mid, 0.27) + (1 - sw) * priorZ.mid,
      chalk: sw * toFloat(opp.zoneShares?.chalk, 0.14) + (1 - sw) * priorZ.chalk,
    };

    // v4.2 Post-Collision Tactical Counter-Pivot ("狡诈玩家撞痛后反向换策略"):
    if (cunningGain > 0 && opp.hasSamples) {
      if (toFloat(opp.lastCollRate, 0) >= 0.45 && toFloat(opp.lastMeanOwn, 5) >= 11.0) {
        const moved = zPref.chalk * (0.22 * cunningGain);
        zPref.chalk -= moved;
        zPref.low += 0.55 * moved;
        zPref.mid += 0.45 * moved;
      } else if (toFloat(opp.lastCollRate, 0) >= 0.50 && toFloat(opp.lastMeanOwn, 5) <= 4.0) {
        const moved = zPref.ultraCold * (0.18 * cunningGain);
        zPref.ultraCold -= moved;
        zPref.mid += 0.60 * moved;
        zPref.chalk += 0.40 * moved;
      }
    }
    const swTilt = toFloat(opp.strongWeakTilt, 0);
    const stage1MidShift = toFloat(cal.stage1MidShift, 0.12);
    if (stage1MidShift > 0) {
      const macroShift = lopCentered * (0.45 + 0.55 * swTilt) * stage1MidShift;
      zPref.mid = Math.max(0.03, zPref.mid * Math.exp(0.95 * macroShift));
      zPref.chalk = Math.max(0.02, zPref.chalk * Math.exp(0.45 * macroShift));
      zPref.low = Math.max(0.03, zPref.low * Math.exp(-0.30 * macroShift));
      zPref.ultraCold = Math.max(0.03, zPref.ultraCold * Math.exp(-0.55 * macroShift));
      const zSum = zPref.chalk + zPref.mid + zPref.low + zPref.ultraCold;
      for (const zk of ['ultraCold', 'low', 'mid', 'chalk']) zPref[zk] /= zSum;
    }

    const pPref = {
      GKP: sw * (toFloat(opp.posShares?.GKP, 8) / 100) + (1 - sw) * 0.08,
      DEF: sw * (toFloat(opp.posShares?.DEF, 26) / 100) + (1 - sw) * 0.26,
      MID: sw * (toFloat(opp.posShares?.MID, 49) / 100) + (1 - sw) * 0.49,
      FWD: sw * (toFloat(opp.posShares?.FWD, 17) / 100) + (1 - sw) * 0.17,
    };
    const formSlope = clip((toFloat(opp.avgForm, 3.6) - 3.1) * cal.formGain, -0.06, 0.22);
    const targetLogOwn = sw * toFloat(opp.avgLogOwn, Math.log(2.4)) + (1 - sw) * Math.log(2.4);
    const logOwnStd = Math.max(1.0, toFloat(opp.stdLogOwn, 1.55));
    const oppKey = opp.memberId ? `id:${opp.memberId}` : `name:${opp.name}`;
    const baseOppTemp = toFloat(cal.perOpponentTemp?.[oppKey] ?? cal.perOpponentTemp?.[opp.name], cal.temperature);
    const effTemp = clip(
      cunningGain > 0 ? baseOppTemp * (1.08 - 0.16 * cunning) : baseOppTemp,
      0.78,
      1.35
    );

    const posExp = toFloat(cal.posExp, 0.50);
    const posClipLo = toFloat(cal.posClipLo, 0.68);
    const posClipHi = toFloat(cal.posClipHi, 1.42);
    const coldMidBoost = toFloat(cal.coldMidBoost, 0.14);
    const stage2SwGain = toFloat(cal.stage2SwGain, 0.09);
    const haulBonus = toFloat(cal.haulBonus, 0.10);
    const underdogBonus = toFloat(cal.underdogBonus, 0.14);

    // Two-Stage Hierarchical Zone-Normalized Choice Model:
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

      // v4.1 Damped Position Preference + Cold-MID Natural Drift ("选冷门最终都会选中场": N=404 <1% 样本中 MID 占 61.9%)
      const rawPosRatio = pPref[c.pos] / ({ GKP: 0.08, DEF: 0.26, MID: 0.49, FWD: 0.17 }[c.pos] || 0.25);
      const coldDrift =
        coldMidBoost > 0 && zone === 'ultraCold'
          ? c.pos === 'MID'
            ? 1.0 + coldMidBoost
            : c.pos === 'GKP'
              ? 0.72
              : c.pos === 'FWD'
                ? 0.90
                : 1.0
          : 1.0;
      const posMult = coldDrift * clip(Math.pow(rawPosRatio, posExp), posClipLo, posClipHi);

      // Within-zone salience (strictly scoped to its own zone!)
      const chalkSalience =
        zone === 'chalk'
          ? Math.pow(Math.max(15.0, c.ownership) / 15.0, cal.chalkPow ?? 0.75)
          : cal.midOwnSalience && zone === 'mid'
            ? Math.pow(Math.max(3.5, c.ownership) / 6.5, 0.22)
            : 1.0;
      const hRank = zone === 'ultraCold' ? hipsterMagnetRank.get(c.id) : null;
      const hipsterSalience = hRank === 1 ? 1.90 : hRank === 2 ? 1.55 : hRank === 3 ? 1.25 : 0.90;

      // Gentle continuous log-ownership affinity within/across zone
      const lo = Math.log(c.ownership + 0.12);
      const logOwnMult =
        cal.logOwnGain > 0
          ? clip(Math.exp(-cal.logOwnGain * Math.pow((lo - targetLogOwn) / logOwnStd, 2)), 0.60, 1.20)
          : 1.0;

      // v4.1 Stage-2 Strong-vs-Weak Mentality (强队虐菜暴分 vs 弱队低负博冷)
      const cSup = clip(toFloat(c.teamSupremacy, toFloat(c.fdrAdv, 0) * 0.4), -1.6, 1.6);
      let fdrMult = Math.exp(cal.fdrGain * toFloat(c.fdrAdv, 0));
      if (stage2SwGain > 0) {
        let deltaExp = stage2SwGain * swTilt * cSup;
        if (isLopsidedMatch) {
          const isStrongHauler =
            cSup >= 0.48 &&
            (c.pos === 'MID' || c.pos === 'FWD') &&
            (toFloat(c.experts90?.fpl, 3.5) >= 4.2 || c.form >= 3.8);
          const isWeakCold = cSup <= -0.48 && c.ownership < 3.5;
          if (isStrongHauler && swTilt > 0) deltaExp += haulBonus * swTilt;
          if (isWeakCold && swTilt < 0) deltaExp += underdogBonus * (-swTilt);
        }
        fdrMult *= clip(Math.exp(deltaExp), 0.74, 1.38);
      }
      const formMult = clip(1.0 + formSlope * (c.form - 3.0), 0.58, 2.05);
      // GW16 lesson (`Osorio 0% Form 4.2 x3`): geeks actively filter 0.0% players with high Form/PPG, so do NOT discount them!
      const isFormGeekMagnet = c.ownership < 0.2 && (c.form >= 3.5 || c.ppg >= 3.8);
      const zeroOwnPen = c.ownership < 0.05 && !isFormGeekMagnet ? cal.zeroOwnPenalty : 1.0;

      // v4.2 Subtle Last-GW Standout Visual Salience ("上轮表现出色暗暗调高被选概率") + 0-minute bench noise filter
      let lastGwMult = 1.0;
      const dnpDamp = toFloat(cal.dnpDamp, 0.44);
      if (c.lastGwMins != null) {
        if (dnpDamp < 1.0 && c.lastGwMins === 0 && c.ownership < 12.0) {
          lastGwMult *= c.availability.startProb >= 0.75 ? 0.72 : dnpDamp;
        } else if (dnpDamp < 1.0 && c.lastGwMins >= 60 && zone !== 'chalk') {
          lastGwMult *= 1.08;
        }
      }
      if (lastGwGainCal > 0 && c.lastGwPts != null && c.lastGwPts >= 5) {
        const eyeSens = 0.88 + 0.28 * cunning;
        const rawLift = Math.min(1.5, Math.pow(c.lastGwPts - 4.0, 0.75) / 3.8);
        lastGwMult *= 1.0 + lastGwGainCal * eyeSens * rawLift;
      }

      const score = Math.max(
        0.00001,
        playBase * posMult * chalkSalience * hipsterSalience * logOwnMult * fdrMult * formMult * zeroOwnPen * lastGwMult
      );
      byZone[zone].push({ idx, w: Math.pow(score, effTemp) });
    }

    // Capacity-regularized Hierarchical Zone Choice:
    const BASE_ZONE_CAPACITY = { ultraCold: 15.0, low: 5.0, mid: 4.5, chalk: 1.5 };
    const capW = clip(toFloat(cal.capWeight, 0.45), 0.25, 0.75);
    const rawProbs = new Array(candidates.length).fill(0);
    let totalProbMass = 0;
    for (const z of ['ultraCold', 'low', 'mid', 'chalk']) {
      const sumW = byZone[z].reduce((s, r) => s + r.w, 0);
      if (sumW <= 1e-6) continue;
      const effDenom = capW * BASE_ZONE_CAPACITY[z] + (1 - capW) * sumW;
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
      const probByPid = {};
      for (const r of rankedIdx) {
        if (r.p >= 0.0002) {
          probByPid[candidates[r.idx].id] = Number(r.p.toFixed(5));
        }
      }
      opponentForecasts.push({
        memberId: opp.memberId,
        name: opp.name,
        playerCode: opp.playerCode || null,
        standingRank: opp.standingRank || null,
        hasSamples: Boolean(opp.hasSamples),
        picksCount: opp.picksCount,
        styleTag: opp.styleTag,
        posTag: opp.posTag,
        strongWeakTag: opp.strongWeakTag,
        strongWeakGroup: opp.strongWeakGroup,
        strongWeakTilt: opp.strongWeakTilt,
        cunningTag: opp.cunningTag,
        cunningGroup: opp.cunningGroup,
        cunningScore: Number(cunning.toFixed(3)),
        sampleWeight: opp.sampleWeight,
        calibrationTemp: Number(effTemp.toFixed(2)),
        top3,
        top3CoveragePct: Number((top3Mass * 100).toFixed(1)),
        otherTailPct: Number(((1 - top3Mass) * 100).toFixed(1)),
        top10: rankedIdx.slice(0, 12).map(r => ({
          playerId: candidates[r.idx].id,
          prob: Number(r.p.toFixed(5)),
        })),
        probByPid,
        sumProbSq: Number(sumProbSq.toFixed(6)),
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
  prevGwLive = null,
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

    // Signed Home-vs-Away Team Supremacy (blending Bookmaker/Elevenify goal diff + FDR/xG diff) for Strong-vs-Weak Mentality
    const homeXgBase = xgPmByTeam[homeTeam.fplTeamId] ?? leagueAvgXgPm;
    const awayXgBase = xgPmByTeam[awayTeam.fplTeamId] ?? leagueAvgXgPm;
    const empHomeGoalDiff = 0.85 * (homeXgBase - awayXgBase) + 0.22;
    let fixtureHomeGoalDiff = empHomeGoalDiff;
    if (oddsFixture?.odds?.homeGoals != null && oddsFixture?.odds?.awayGoals != null) {
      fixtureHomeGoalDiff = toFloat(oddsFixture.odds.homeGoals) - toFloat(oddsFixture.odds.awayGoals);
    } else if (oddsFixture?.elevenify?.homeGoals != null && oddsFixture?.elevenify?.awayGoals != null) {
      fixtureHomeGoalDiff = toFloat(oddsFixture.elevenify.homeGoals) - toFloat(oddsFixture.elevenify.awayGoals);
    }
    const homeTeamSupremacy = Number(
      (0.65 * fixtureHomeGoalDiff + 0.35 * (0.55 * (fdrPair.awayFdr - fdrPair.homeFdr))).toFixed(3)
    );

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
      const teamSupremacy = isHome ? homeTeamSupremacy : -homeTeamSupremacy;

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
      const statFplXp = clip(formBasePpg * fdrMult, 0.9, 12.5);
      const epNextVal = fplP?.ep_next != null && toFloat(fplP.ep_next, 0) > 0 ? clip(toFloat(fplP.ep_next, 0), 0.5, 13.0) : null;
      const yFpl = epNextVal != null ? clip(0.76 * statFplXp + 0.24 * epNextVal, 0.9, 12.5) : statFplXp;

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
      const prevElStats = prevGwLive?.[String(sp.id)]?.stats || prevGwLive?.[String(fplP?.id)]?.stats || null;
      const lastGwPts = prevElStats?.total_points != null ? toFloat(prevElStats.total_points, 0) : null;
      const lastGwMins = prevElStats?.minutes != null ? toFloat(prevElStats.minutes, 0) : null;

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
        lastGwPts,
        lastGwMins,
        minutes,
        starts: toFloat(fplP?.starts, 0),
        fdr,
        fdrAdv,
        teamSupremacy,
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
    ruleMode: eventGw >= 17 ? 'gw17_weighted_pool' : eventGw === 16 ? 'gw16_full_pool' : 'legacy_split',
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
  if (sum <= 1e-6) return { fpl: 0.44, elevenify: 0.16, odds: 0.12, whoscored: 0.28 };
  return Object.fromEntries(keys.map(k => [k, Number((raw[k] / sum).toFixed(4))]));
}

/**
 * 确定性 3 点右偏得分分布（保留精确期望 mu，反映 FPL 低迷/常态/爆发三档，用于 ≥10 分撞选结界与 ≥15/20 分闪卡积分）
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

/**
 * 平滑右偏 10+ 爆分概率（十分率 p10）与条件 10+ 均分模型：
 * 结合预计 FPL 得分、位置右偏方差（MID/FWD 爆发尾部 > DEF > GKP）、WhoScored 分路错位、点球权与替补 1.5× 放大效应（替补拿 7 分即 10.5 分破结界），
 * 精确刻画 GW17+ 规则下「撞选有效分 ≥10 分平分回血」的缓冲价值（同时严格保持反撞车优先）。
 */
function computeHaul10Stats({ y90, subCameoChosen1, avail, pos, wsMatchupRatio = 1.0, penaltiesOrder = null }) {
  const health = clip(toFloat(avail?.health, 0.8), 0, 1);
  const startP = clip(toFloat(avail?.startProb, 0.5), 0, 1);
  const subP = clip(toFloat(avail?.subProb, 0.1), 0, 1 - startP);
  if (health < 0.08 || startP + subP < 0.08) {
    return { p10: 0, condMean10: 10.5 };
  }
  const posSpec = {
    FWD: { center: 6.35, scale: 1.42, baseLift: 0.18 },
    MID: { center: 6.50, scale: 1.45, baseLift: 0.12 },
    DEF: { center: 7.05, scale: 1.50, baseLift: -0.05 },
    GKP: { center: 7.45, scale: 1.55, baseLift: -0.25 },
  }[pos] || { center: 6.60, scale: 1.45, baseLift: 0.0 };

  const laneLift = clip((toFloat(wsMatchupRatio, 1.0) - 1.0) * 0.55, -0.18, 0.28);
  const penLift = penaltiesOrder === 1 ? 0.18 : 0.0;

  // 1) 首发登场破 10 分概率
  const startLogit = (toFloat(y90, 0) - posSpec.center) / posSpec.scale + posSpec.baseLift + laneLift + penLift;
  const p10IfStart = 1.0 / (1.0 + Math.exp(-startLogit));

  // 2) 替补登场（1.5x 加成：原分 >= 7 即 10.5 分破结界！）破 10 分概率
  const subMean15x = Math.max(0, toFloat(subCameoChosen1, 0));
  const subCenter = pos === 'FWD' || pos === 'MID' ? 5.65 : 6.55;
  const subLogit = (subMean15x - subCenter) / 1.35 + 0.5 * laneLift;
  const p10IfSub = subMean15x >= 1.8 ? 1.0 / (1.0 + Math.exp(-subLogit)) : 0.005;

  const p10 = clip(health * (startP * p10IfStart + subP * p10IfSub), 0.001, 0.62);
  const effMu = health * (startP * toFloat(y90, 0) + subP * subMean15x);
  const condMean10 = clip(11.1 + 0.52 * Math.max(0, effMu - 3.0) + (pos === 'MID' || pos === 'FWD' ? 0.45 : 0), 10.5, 16.5);
  return { p10, condMean10 };
}

function resolvePosAwareWeights(baseW, pos, modeType) {
  const posW = POS_EXPERT_SHARES[pos];
  if (!posW || modeType === 'custom') return baseW;
  // Blend 50% strategy weights + 50% FPL AI Manager position-aware weights (0% market value)
  const blend = modeType === 'tactical' ? 0.30 : 0.50;
  const keys = ['fpl', 'elevenify', 'odds', 'whoscored'];
  const merged = {};
  let sum = 0;
  for (const k of keys) {
    merged[k] = (1 - blend) * (baseW[k] || 0) + blend * (posW[k] || 0);
    sum += merged[k];
  }
  return sum > 1e-6
    ? Object.fromEntries(keys.map(k => [k, merged[k] / sum]))
    : baseW;
}

function runSingleStrategyOnFixtures({ strat, fixturesEvaluated, K, eventGw = 17, mustHaveSet, excludeSet }) {
  const isGw17WeightedRule = Number(eventGw) >= 17;
  const isGw16FullPoolRule = Number(eventGw) === 16;
  const hasBarrierRule = Number(eventGw) >= 16;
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
      const pw = resolvePosAwareWeights(w, c.pos, strat.modeType);
      const y90 =
        pw.fpl * c.experts90.fpl +
        pw.elevenify * c.experts90.elevenify +
        pw.odds * c.experts90.odds +
        pw.whoscored * c.experts90.whoscored;

      const nonApp90 = Math.max(0.2, y90 - 2.0);
      const subCameoRaw = 1.0 + 0.33 * nonApp90;
      const subCameoChosen1 = 1.5 * subCameoRaw * toFloat(strat.superSubMultiplier, 1.0);

      const expectedOwnPts =
        c.availability.health *
        (c.availability.startProb * y90 + c.availability.subProb * subCameoChosen1);

      const playProb = clip(c.availability.health * (c.availability.startProb + c.availability.subProb), 0, 1);
      const quad = buildPlayerScoreQuadrature(expectedOwnPts, playProb);
      const expectedCapped10 = quad.reduce((s, q) => s + q.w * Math.min(10.0, q.x), 0);
      const haul10 = computeHaul10Stats({
        y90,
        subCameoChosen1,
        avail: c.availability,
        pos: c.pos,
        wsMatchupRatio: c.wsMatchupRatio,
        penaltiesOrder: c.penaltiesOrder,
      });

      return {
        ...c,
        y90: Number(y90.toFixed(2)),
        expectedOwnPts: Number(expectedOwnPts.toFixed(2)),
        expectedCapped10,
        haul10Prob: Number(haul10.p10.toFixed(4)),
        haul10Pct: Number((haul10.p10 * 100).toFixed(1)),
        _condMean10: haul10.condMean10,
        _quad: quad,
      };
    });

    const enriched = scored.map(cand => {
      let expectedPoolShare = 0;
      let expectedPoolVar = 0;

      if (isGw17WeightedRule) {
        // GW17+ 官方新规：
        //   1) 独选奖励 = Σ_{c_j >= 2} (c_j * X_j) / n_unique（按撞选人数加权后由本场独选玩家平分！）
        //   2) 精确代数恒等式：E[C_j * I(C_j >= 2)] = E[C_j] - P(C_j = 1) = expectedOppCount - oppExactlyOneProb
        //   3) 令 N_coll 为本场撞选对手总人数，则 n_unique = 1 + M - N_coll，通过 3 点凸函数积分包含负相关凸性增益！
        let muCollOpps = 0;
        let varCollOpps = 0;
        let weightedPtsSum = 0;

        for (const other of scored) {
          if (other.id === cand.id) continue;
          const expOppJ = other.expectedOppCount ?? M * other.oppPickProb;
          const expCollidersJ = Math.max(0, expOppJ - other.oppExactlyOneProb);
          muCollOpps += expCollidersJ;
          weightedPtsSum += expCollidersJ * other.expectedOwnPts;
          if (other.oppCollideProb > 1e-4) {
            const condSize = Math.max(2.0, expCollidersJ / other.oppCollideProb);
            varCollOpps += other.oppCollideProb * (1.0 - other.oppCollideProb) * condSize * condSize;
          }
        }

        const avgPtsPerCollider = muCollOpps > 1e-4 ? weightedPtsSum / muCollOpps : 0;
        const sigmaColl = Math.sqrt(Math.max(0, varCollOpps));
        const nLo = clip(muCollOpps - 1.0 * sigmaColl, 0, Math.max(0, M - 0.25));
        const nMid = clip(muCollOpps, 0, Math.max(0, M - 0.25));
        const nHi = clip(muCollOpps + 1.0 * sigmaColl, 0, Math.max(0, M - 0.25));

        const bLo = (nLo / Math.max(1.0, 1.0 + M - nLo)) * avgPtsPerCollider;
        const bMid = (nMid / Math.max(1.0, 1.0 + M - nMid)) * avgPtsPerCollider;
        const bHi = (nHi / Math.max(1.0, 1.0 + M - nHi)) * avgPtsPerCollider;

        expectedPoolShare = 0.25 * bLo + 0.50 * bMid + 0.25 * bHi;
        expectedPoolVar =
          0.25 * Math.pow(bLo - expectedPoolShare, 2) +
          0.50 * Math.pow(bMid - expectedPoolShare, 2) +
          0.25 * Math.pow(bHi - expectedPoolShare, 2);
      } else if (isGw16FullPoolRule) {
        // GW16 规则：全额吃池，但整场撞选总奖励上限为 10 分
        let rawPool = 0;
        for (const other of scored) {
          if (other.id === cand.id) continue;
          const contrib = other.expectedCapped10;
          rawPool += other.oppCollideProb * contrib;
          expectedPoolVar += other.oppCollideProb * (1.0 - other.oppCollideProb) * contrib * contrib;
        }
        expectedPoolShare = Math.min(10.0, rawPool);
      } else {
        // GW15 及以前旧规则：不乘撞选人数，直接除以独选人数
        let expectedPoolTotal = 0;
        let expectedOtherUniques = 0;
        for (const other of scored) {
          if (other.id === cand.id) continue;
          expectedPoolTotal += other.oppCollideProb * other.expectedOwnPts;
          expectedOtherUniques += other.oppExactlyOneProb;
        }
        expectedPoolShare = expectedPoolTotal / (1.0 + expectedOtherUniques);
      }

      const trueSurvival = cand.heteroSurvivalProb;
      // Apply user/strategy antiCollisionAlpha directly in log-survival space: S_eff = S_true^alpha
      const effectiveSurvival = Math.pow(trueSurvival, toFloat(strat.antiCollisionAlpha, 1.0));

      const effectiveStartProb = cand.availability.health * cand.availability.startProb;
      const activePlayProb = cand.availability.health * (cand.availability.startProb + 0.6 * cand.availability.subProb);
      const isAttackingSuperSub =
        cand.availability.health >= 0.85 &&
        strat.superSubMultiplier >= 1.2 &&
        (cand.pos === 'MID' || cand.pos === 'FWD') &&
        cand.y90 >= 4.4 &&
        activePlayProb >= 0.42;
      const effMinStart =
        strat.modeType === 'ceiling' && (cand.pos === 'GKP' || cand.pos === 'DEF') ? 0.62 : strat.minStartProb;

      let reliabilityMult = 1.0;
      if (cand.availability.health <= 0.05 || (cand.minutes <= 0 && cand.form <= 0)) {
        reliabilityMult = 0.05;
      } else {
        if (cand.availability.health < 0.85) {
          // 伤病/停赛存疑球员（如 25%/50% 黄红标）严禁伪装成健康主力靠高存活率“白嫖分池”
          reliabilityMult *= Math.pow(cand.availability.health, 0.85);
        }
        if (effectiveStartProb < effMinStart && !isAttackingSuperSub) {
          reliabilityMult *= clip(effectiveStartProb / Math.max(0.1, effMinStart), 0.25, 1.0);
        }
      }
      if (!isAttackingSuperSub && toFloat(cand.starts, 0) <= 3 && effectiveStartProb < 0.75) {
        reliabilityMult *= 0.80;
      }

      // Mode-specific game-theoretic tactical shaping (v4.3 严格三层优先级：1.先不要撞车 -> 2.安全池提拔高预计FPL分 -> 3.十分率兜底与决胜):
      let tacticalShapeMult = 1.0;
      const cSup = toFloat(cand.teamSupremacy, 0);
      const isColdDefOrGkp = cand.ownership < 1.2 && (cand.pos === 'DEF' || cand.pos === 'GKP');
      const isColdMidCrowdZone = cand.ownership < 1.0 && cand.pos === 'MID';

      if (strat.modeType !== 'custom') {
        // 第一优先级：防撞第一要义！当且仅当自身真实独选存活率跌破安全线 (<56%) 且 >=3 人 Top-3 扎堆（或多人撞车率 >=24%）时规避火坑，不误伤 >=62% 存活的高分次热！
        if (strat.modeType !== 'ceiling') {
          if ((trueSurvival < 0.56 && cand.top3Mentions >= 3) || cand.oppCollideProb >= 0.24) {
            tacticalShapeMult *= 0.86;
          }
        }
        // 第二优先级：在安全池里筛掉 <2.85 分的纯凑数弱旅工兵，提拔 0–1 人指向且融合预计 FPL 分高的优质球员
        if (cand.expectedOwnPts < 2.85) {
          tacticalShapeMult *= clip(0.66 + 0.118 * cand.expectedOwnPts, 0.74, 0.998);
        } else if (cand.top3Mentions <= 1 && trueSurvival >= 0.62 && cand.expectedOwnPts >= 4.0) {
          tacticalShapeMult *= 1.0 + clip((cand.expectedOwnPts - 3.8) * 0.030, 0, 0.09);
        }
        // 第三优先级：在独选存活安全的候选里，用「十分率 p10」做安全垫与平票决胜（独选冲闪卡、万一 2 人小撞拿一半保底）
        if (cand.top3Mentions <= 1 && trueSurvival >= 0.60) {
          tacticalShapeMult *= 1.0 + 0.06 * cand.haul10Prob;
        }
      }

      if (strat.modeType === 'scavenger') {
        const richPoolThreshold = isGw17WeightedRule ? 2.4 : isGw16FullPoolRule ? 4.5 : 0.85;
        const isRichPool =
          expectedPoolShare >= richPoolThreshold || fx.archetype === 'A' || fx.archetype === 'B' || K >= 14;
        if (isRichPool) {
          const top3Share = cand.top3Mentions / Math.max(1, M);
          if (
            top3Share <= 0.06 &&
            !cand.isHipsterMagnet &&
            trueSurvival >= 0.63 &&
            effectiveStartProb >= 0.68 &&
            cand.expectedOwnPts >= 3.5
          ) {
            tacticalShapeMult *= isColdDefOrGkp ? 1.08 : 1.07;
          } else if (
            top3Share <= 0.06 &&
            !cand.isHipsterMagnet &&
            trueSurvival >= 0.64 &&
            effectiveStartProb >= 0.64 &&
            cand.expectedOwnPts >= 3.1
          ) {
            tacticalShapeMult *= isColdDefOrGkp ? 1.03 : 1.02;
          } else if (top3Share >= 0.22 || cand.isHipsterMagnet || trueSurvival < 0.54) {
            tacticalShapeMult *= 0.85;
          }
          if (isColdMidCrowdZone && cand.expectedOwnPts < 3.6) {
            tacticalShapeMult *= 0.94;
          }
        }
      } else if (strat.modeType === 'balanced') {
        if (
          cand.ownership <= 4.5 &&
          (cand.pos === 'MID' || cand.pos === 'FWD') &&
          cand.form >= 4.0 &&
          cand.top3Mentions >= 2
        ) {
          tacticalShapeMult *= 0.88;
        } else if (
          Math.abs(cSup) >= 0.55 &&
          cand.top3Mentions === 0 &&
          trueSurvival >= 0.70 &&
          effectiveStartProb >= 0.70 &&
          cand.expectedOwnPts >= 3.5
        ) {
          tacticalShapeMult *= 1.05;
        }
      } else if (strat.modeType === 'blindspot') {
        if (cand.ownership >= 2.0 && cand.ownership <= 22.0 && cand.top3Mentions <= 1) {
          tacticalShapeMult *= 1.15;
        } else if (cand.ownership < 0.8 && cand.isHipsterMagnet) {
          tacticalShapeMult *= 0.82;
        } else if (cand.ownership > 30.0) {
          tacticalShapeMult *= 0.78;
        }
      } else if (strat.modeType === 'ceiling') {
        if (cand.y90 >= 5.2) tacticalShapeMult *= 1.08;
      }

      let cappedIfUnique = cand.expectedOwnPts + expectedPoolShare;
      let shapedPayoff = cappedIfUnique;
      let barrierCollideEv = 0;
      let flashCardProb = 0;

      if (hasBarrierRule) {
        const poolSigma = Math.sqrt(Math.max(0, expectedPoolVar));
        const poolGrid = [
          { q: 0.25, p: Math.max(0, expectedPoolShare - 1.05 * poolSigma) },
          { q: 0.50, p: expectedPoolShare },
          { q: 0.25, p: expectedPoolShare + 1.05 * poolSigma },
        ];
        const capVal = isGw17WeightedRule ? Infinity : 20.0;
        const foilThreshold = isGw17WeightedRule ? 15.0 : 20.0;

        let uPay = 0;
        let fProb = 0;
        for (const xNode of cand._quad) {
          for (const pNode of poolGrid) {
            const rawTotal = xNode.x + pNode.p;
            uPay += xNode.w * pNode.q * Math.min(capVal, rawTotal);
            if (rawTotal >= foilThreshold) fProb += xNode.w * pNode.q;
          }
        }
        cappedIfUnique = uPay;
        flashCardProb = trueSurvival * fProb;

        // GW16/GW17+ 撞选结界（有效分 >=10 分平分）：使用平滑十分率 p10 × 条件 10+ 均分 / 期望撞选总人数
        const pCollideSelf = Math.max(0, 1.0 - trueSurvival);
        const exactExpOpp = cand.expectedOppCount ?? M * cand.oppPickProb;
        const condOtherPickers =
          pCollideSelf > 1e-4 ? Math.max(1.0, exactExpOpp / pCollideSelf) : 1.0;
        const expectedTotalColliders = 1.0 + condOtherPickers;
        const condBarrierPayoff = cand.haul10Prob * (cand._condMean10 / expectedTotalColliders);
        barrierCollideEv = pCollideSelf * condBarrierPayoff;

        // GW17+ 规则下：保持反撞车为核心（effectiveSurvival），但在 payoff 内部适度抬高自身预计 FPL 分权重（而非一味拉高分池系数）
        const ownPtsWeight = strat.modeType === 'balanced' ? 1.10 : strat.modeType === 'scavenger' ? 1.06 : 1.0;
        const poolWeight = strat.modeType === 'scavenger' ? (isGw17WeightedRule ? 1.06 : 1.22) : 1.0;
        shapedPayoff = isGw17WeightedRule
          ? ownPtsWeight * cand.expectedOwnPts + poolWeight * expectedPoolShare
          : Math.min(20.0, cappedIfUnique * (poolWeight > 1 ? 1.0 + 0.08 * (expectedPoolShare / 10) : 1.0));
      } else {
        cappedIfUnique = Math.min(20.0, cand.expectedOwnPts + expectedPoolShare);
        const poolWeight = strat.modeType === 'scavenger' ? 1.38 : 1.0;
        shapedPayoff = Math.min(20.0, cand.expectedOwnPts + poolWeight * expectedPoolShare);
      }

      const trueEv = trueSurvival * cappedIfUnique + barrierCollideEv;
      // 在排序打分中：仅对安全区偶发小撞车（2 人平分 X/2）保留完整结界安全垫；低存活 3+ 人扎堆热门折减结界诱惑，死守不撞车！
      const rankingBarrierCushion =
        trueSurvival < 0.56 && cand.top3Mentions >= 3 && strat.modeType !== 'ceiling'
          ? 0.40 * barrierCollideEv
          : barrierCollideEv;
      const rankingScore =
        (effectiveSurvival * shapedPayoff + rankingBarrierCushion) * reliabilityMult * tacticalShapeMult;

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
        reason: buildPickReason(winner, fx, strat, eventGw),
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
    lastGwPts: c.lastGwPts ?? null,
    lastGwMins: c.lastGwMins ?? null,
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
    haul10Pct: c.haul10Pct ?? 0,
    barrierEv: c.barrierEv ?? 0,
    flashCardPct: c.flashCardPct ?? 0,
    ev: c.ev,
  };
}

function buildPickReason(winner, fx, strat, eventGw = 17) {
  const chalkNames = fx.topChalkPlayers
    .slice(0, 2)
    .map(p => `${p.name}(${p.top3Mentions ? `${p.top3Mentions}人Top3/` : ''}撞${p.collideProbPct ?? p.oppPickProbPct}%)`)
    .join('、');
  const tagPart = winner.tacticalTag ? ` · WS「${winner.tacticalTag}」` : '';
  const haul10Part = winner.haul10Pct >= 10 ? ` · 十分率 ${winner.haul10Pct}%` : '';
  const foilThreshold = Number(eventGw) >= 17 ? 15 : 20;
  const flashPart = winner.flashCardPct >= 10 ? ` · 冲${foilThreshold}分闪卡 ${winner.flashCardPct}%` : '';
  const poolLabel = Number(eventGw) >= 17 ? '加权分池' : Number(eventGw) === 16 ? '全额池' : '分池';
  const oppAvoidPart =
    winner.top3Mentions === 0
      ? ' · 0位对手Top3指向(完全错位)'
      : ` · ${winner.top3Mentions}位对手Top3指向(${(winner.top3TargetedBy || []).slice(0, 2).join(',')})`;
  return `预测对手扎堆 ${chalkNames || '分散'}${oppAvoidPart}，独选存活 ${(winner.survivalProb * 100).toFixed(0)}%，预计FPL ${winner.expectedOwnPts.toFixed(1)}${haul10Part} + ${poolLabel} +${winner.expectedPoolShare.toFixed(1)}${flashPart}${tagPart} → EV ${winner.ev.toFixed(2)}（${strat.code}）。`;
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
      const evNum = Number(round.event);
      const useBarrierRule = evNum >= 16;
      const isGw17Plus = evNum >= 17;

      // Exact parity with Chosen 1 official `ho()` scoring engine across all 3 eras:
      //   - evNum <= 15: d = Σ(qPts), bonus = d / nUnique, match cap = 20 (q=80), no barrier
      //   - evNum == 16: d = Σ(qPts), y = min(d, 40) [total match bonus cap 10 pts], bonus = y (full to each unique), match cap = 20 (q=80), >=10 barrier
      //   - evNum >= 17: d = Σ(qPts * cnt) [weighted by collider count!], bonus = d / nUnique, NO match cap!, >=10 barrier, >=15 (q=60) foil!
      let rawPoolQuarterSum = 0;
      const collidedPlayerIds = [];
      for (const [pid, cnt] of counts.entries()) {
        if (cnt >= 2) {
          const sc = resolvePlayerQuarterScore(m.fixture, pid);
          if (sc.qPts !== 0 && nUnique > 0) {
            rawPoolQuarterSum += isGw17Plus ? sc.qPts * cnt : sc.qPts;
          }
          collidedPlayerIds.push(pid);
        }
      }

      let bonusQuarterPerUnique = 0;
      if (nUnique > 0) {
        if (isGw17Plus) {
          bonusQuarterPerUnique = rawPoolQuarterSum / nUnique;
        } else if (useBarrierRule) {
          bonusQuarterPerUnique = Math.min(40, rawPoolQuarterSum);
        } else {
          bonusQuarterPerUnique = rawPoolQuarterSum / nUnique;
        }
      }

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
            const totalQ = sc.qPts + bonusQuarterPerUnique;
            const cappedQ = isGw17Plus ? totalQ : Math.min(80, totalQ);
            pts = cappedQ / 4.0;
            if (re.isMe) {
              myStatus = 'unique';
              myEarnedPts = sc.qPts / 4.0;
              myBonusPts = bonusQuarterPerUnique / 4.0;
              myBoosted = sc.boosted;
              myFlashCard = isGw17Plus ? cappedQ >= 60 : useBarrierRule && cappedQ >= 80;
            }
          } else {
            const barrierBroken = useBarrierRule && sc.qPts >= 40;
            const earnedQ = barrierBroken ? sc.qPts / cnt : 0;
            const cappedQ = isGw17Plus ? earnedQ : Math.min(80, earnedQ);
            pts = cappedQ / 4.0;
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
