import fs from 'node:fs';
import path from 'node:path';
import { getAppConfig, readDataJson, writeDataJson } from './config.mjs';

export const LANES = ['左路', '中路', '右路'];
export const LANE_MIRROR = { 左路: '右路', 中路: '中路', 右路: '左路' };
export const POS_MAP = { 1: 'GKP', 2: 'DEF', 3: 'MID', 4: 'FWD' };

const WS_TO_FPL_ABBR = {
  Arsenal: 'ARS',
  'Aston Villa': 'AVL',
  Bournemouth: 'BOU',
  Brentford: 'BRE',
  Brighton: 'BHA',
  Chelsea: 'CHE',
  Coventry: 'COV',
  'Coventry City': 'COV',
  'Crystal Palace': 'CRY',
  Everton: 'EVE',
  Fulham: 'FUL',
  Hull: 'HUL',
  'Hull City': 'HUL',
  Ipswich: 'IPS',
  'Ipswich Town': 'IPS',
  Leeds: 'LEE',
  'Leeds United': 'LEE',
  Liverpool: 'LIV',
  'Man City': 'MCI',
  'Manchester City': 'MCI',
  'Man Utd': 'MUN',
  'Manchester United': 'MUN',
  Newcastle: 'NEW',
  'Newcastle United': 'NEW',
  'Nottingham Forest': 'NFO',
  "Nott'm Forest": 'NFO',
  Sunderland: 'SUN',
  Tottenham: 'TOT',
  'Tottenham Hotspur': 'TOT',
  Spurs: 'TOT',
  Wolves: 'WOL',
  'Wolverhampton Wanderers': 'WOL',
  'West Ham': 'WHU',
  'West Ham United': 'WHU',
  Southampton: 'SOU',
  Leicester: 'LEI',
  'Leicester City': 'LEI',
  Burnley: 'BUR',
  'Sheffield Utd': 'SHU',
};

export function toFloat(val, fallback = 0) {
  const n = Number(val);
  return Number.isFinite(n) ? n : fallback;
}

export function foldName(text) {
  const s = String(text || '')
    .replace(/ø/g, 'o')
    .replace(/Ø/g, 'O')
    .replace(/ß/g, 'ss')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .replace(/ł/g, 'l')
    .replace(/Ł/g, 'L')
    .replace(/æ/g, 'ae')
    .replace(/Æ/g, 'AE')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '');
  return s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

async function fetchJsonWithRetry(url, { timeoutMs = 20000, retries = 2, headers = {} } = {}) {
  let lastErr = null;
  for (let i = 0; i <= retries; i++) {
    if (i > 0) await new Promise(r => setTimeout(r, 1500 * i));
    try {
      const res = await fetch(url, {
        headers: {
          'User-Agent': 'Chosen-One-Lab/1.0',
          Accept: 'application/json',
          ...headers,
        },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } catch (err) {
      lastErr = err;
    }
  }
  throw new Error(`Fetch failed (${url}): ${lastErr?.message || lastErr}`);
}

/**
 * 1. FPL 官方数据（爬取 bootstrap-static + fixtures，保留核心统计，不取 market_value 作为得分先验）
 */
export async function loadFplData({ refresh = false } = {}) {
  const relPath = 'data/external/fpl-bootstrap.json';
  const cached = readDataJson(relPath, null);
  const ageMs = cached?.retrievedAt ? Date.now() - Date.parse(cached.retrievedAt) : Infinity;

  if (!refresh && cached?.players && ageMs < 45 * 60_000) {
    return { ...cached, fromCache: true };
  }

  try {
    const [bootstrap, fixtures] = await Promise.all([
      fetchJsonWithRetry('https://fantasy.premierleague.com/api/bootstrap-static/'),
      fetchJsonWithRetry('https://fantasy.premierleague.com/api/fixtures/'),
    ]);

    const teams = (bootstrap.teams || []).map(t => ({
      id: t.id,
      code: t.code,
      name: t.name,
      short_name: t.short_name,
      strength_attack_home: t.strength_attack_home,
      strength_attack_away: t.strength_attack_away,
      strength_defence_home: t.strength_defence_home,
      strength_defence_away: t.strength_defence_away,
    }));

    const teamShortById = Object.fromEntries(teams.map(t => [t.id, t.short_name]));
    const attVals = teams.map(
      t => toFloat(t.strength_attack_home, 1150) + toFloat(t.strength_attack_away, 1150)
    );
    const meanAtt = attVals.length ? attVals.reduce((a, b) => a + b, 0) / attVals.length / 2 : 1150;
    const teamMetaById = Object.fromEntries(teams.map(t => [t.id, t]));

    const players = (bootstrap.elements || []).map(p => {
      const tObj = teamMetaById[p.team] || {};
      return {
        id: p.id,
        code: p.code,
        web_name: p.web_name,
        first_name: p.first_name,
        second_name: p.second_name,
        team_id: p.team,
        team: teamShortById[p.team] || '?',
        element_type: p.element_type,
        pos: POS_MAP[p.element_type] || 'MID',
        team_att_h: Number((toFloat(tObj.strength_attack_home, meanAtt) / Math.max(1, meanAtt)).toFixed(4)),
        team_att_a: Number((toFloat(tObj.strength_attack_away, meanAtt) / Math.max(1, meanAtt)).toFixed(4)),
        price: Number((toFloat(p.now_cost, 50) / 10).toFixed(1)),
        selected_by_percent: toFloat(p.selected_by_percent, 0),
        ep_next: p.ep_next != null ? toFloat(p.ep_next, 0) : null,
        form: toFloat(p.form, 0),
        points_per_game: toFloat(p.points_per_game, 0),
        total_points: toFloat(p.total_points, 0),
        minutes: toFloat(p.minutes, 0),
        starts: p.starts ?? null,
        expected_goals: p.expected_goals != null ? toFloat(p.expected_goals) : null,
        expected_assists: p.expected_assists != null ? toFloat(p.expected_assists) : null,
        expected_goal_involvements: p.expected_goal_involvements != null ? toFloat(p.expected_goal_involvements) : null,
        clean_sheets: toFloat(p.clean_sheets, 0),
        bonus: toFloat(p.bonus, 0),
        defensive_contribution: p.defensive_contribution != null ? toFloat(p.defensive_contribution) : null,
        penalties_order: p.penalties_order ?? null,
        corners_order: p.corners_and_indirect_freekicks_order ?? null,
        freekicks_order: p.direct_freekicks_order ?? null,
        status: p.status || 'a',
        chance_of_playing_next_round: p.chance_of_playing_next_round ?? null,
        news: p.news || '',
        transfers_in_event: toFloat(p.transfers_in_event, 0),
        transfers_out_event: toFloat(p.transfers_out_event, 0),
      };
    });

    const events = (bootstrap.events || []).map(e => ({
      id: e.id,
      name: e.name,
      deadline_time: e.deadline_time,
      finished: Boolean(e.finished),
      is_current: Boolean(e.is_current),
      is_next: Boolean(e.is_next),
    }));

    const compactFixtures = (fixtures || []).map(f => ({
      id: f.id,
      code: f.code,
      event: f.event,
      kickoff_time: f.kickoff_time,
      team_h: f.team_h,
      team_a: f.team_a,
      team_h_difficulty: f.team_h_difficulty,
      team_a_difficulty: f.team_a_difficulty,
      started: Boolean(f.started),
      finished: Boolean(f.finished),
      team_h_score: f.team_h_score,
      team_a_score: f.team_a_score,
    }));

    const payload = {
      source: 'fpl_official',
      retrievedAt: new Date().toISOString(),
      teams,
      events,
      players,
      fixtures: compactFixtures,
    };
    writeDataJson(relPath, payload);
    return { ...payload, fromCache: false };
  } catch (err) {
    if (cached?.players) {
      return { ...cached, fromCache: true, staleWarning: `FPL API 拉取失败，使用本地快照: ${err.message}` };
    }
    throw err;
  }
}

/**
 * 2. FPL Joe 市场赔率 + Elevenify 预测数据（与 FPL AI Manager 同源）
 */
export async function loadOddsAndElevenify({ refresh = false } = {}) {
  const cfg = getAppConfig();
  const relPath = 'data/external/fpljoe.json';
  const cached = readDataJson(relPath, null);
  const ageMs = cached?.retrievedAt ? Date.now() - Date.parse(cached.retrievedAt) : Infinity;

  if (!refresh && cached?.byGw && ageMs < 60 * 60_000) {
    return { ...cached, fromCache: true };
  }

  try {
    const season = cfg.fplSeason || '2026-27';
    const url = `https://www.fpljoe.com/api/odds/projections?competition=premier-league&season=${encodeURIComponent(season)}&scope=${encodeURIComponent(`season:${season}`)}`;
    const raw = await fetchJsonWithRetry(url);
    const normalized = normalizeFplJoeRaw(raw);
    writeDataJson(relPath, normalized);
    return { ...normalized, fromCache: false };
  } catch (err) {
    // Fallback 1: our own snapshot
    if (cached?.byGw) {
      return { ...cached, fromCache: true, staleWarning: `FPL Joe/Elevenify 实时拉取失败，使用缓存: ${err.message}` };
    }
    // Fallback 2: read FPL AI Manager's local external/fpljoe/*.json if present
    const fallbackFromManager = loadFromFplAiManagerDir(cfg.fplAiManagerDir);
    if (fallbackFromManager) {
      writeDataJson(relPath, fallbackFromManager);
      return { ...fallbackFromManager, fromCache: true, staleWarning: '已从本地 FPL AI Manager 同步 Elevenify / 赔率快照' };
    }
    return {
      source: 'fpljoe_unavailable',
      retrievedAt: null,
      byGw: {},
      staleWarning: `Elevenify/赔率暂不可用: ${err.message}`,
    };
  }
}

function normalizeFplJoeRaw(raw) {
  const byGw = {};
  const supp = raw?.supplementalProjections || {};
  const elevenifyByAbbr = {};
  for (const t of supp.teams || []) {
    if (t?.abbreviation) elevenifyByAbbr[t.abbreviation.toUpperCase()] = t;
  }

  const marketByFixtureId = {};
  const marketPeriods = [];
  for (const [pKey, periodObj] of Object.entries(raw?.projectionsByPeriod || {})) {
    if (/^\d+$/.test(String(pKey))) marketPeriods.push(Number(pKey));
    for (const f of periodObj?.fixtures || []) {
      if (f?.fixtureId != null) marketByFixtureId[f.fixtureId] = f;
    }
  }

  let skeleton = supp.fixtures || raw?.fixtures || [];
  if (!skeleton.length) {
    skeleton = Object.values(marketByFixtureId);
  }

  // Build per-GW per-team projection rows (separating odds_market vs elevenify explicitly!)
  for (const sf of skeleton) {
    const gw = Number(sf.periodNumber ?? sf.gw);
    if (!Number.isFinite(gw) || gw < 1 || gw > 38) continue;
    const mf = marketByFixtureId[sf.fixtureId] || {};
    const hAbbr = String(sf.homeTeamCode || '').toUpperCase();
    const aAbbr = String(sf.awayTeamCode || '').toUpperCase();
    const elH = elevenifyByAbbr[hAbbr] || {};
    const elA = elevenifyByAbbr[aAbbr] || {};
    const idx = gw - 1;

    byGw[gw] ??= { teams: {}, fixtures: [] };
    const hOddsGoals = mf.lambdaHome != null ? toFloat(mf.lambdaHome) : null;
    const aOddsGoals = mf.lambdaAway != null ? toFloat(mf.lambdaAway) : null;
    const hOddsCs = mf.pHomeCs != null ? normalizeProb(mf.pHomeCs) : null;
    const aOddsCs = mf.pAwayCs != null ? normalizeProb(mf.pAwayCs) : null;

    const hElGoals = elH.goals?.[idx] != null ? toFloat(elH.goals[idx]) : null;
    const aElGoals = elA.goals?.[idx] != null ? toFloat(elA.goals[idx]) : null;
    const hElCs = elH.cleanSheets?.[idx] != null ? normalizeProb(elH.cleanSheets[idx]) : null;
    const aElCs = elA.cleanSheets?.[idx] != null ? normalizeProb(elA.cleanSheets[idx]) : null;

    byGw[gw].fixtures.push({
      home: hAbbr,
      away: aAbbr,
      kickoff: sf.kickoffTsUtc || null,
      odds: {
        homeGoals: hOddsGoals,
        awayGoals: aOddsGoals,
        homeCs: hOddsCs,
        awayCs: aOddsCs,
      },
      elevenify: {
        homeGoals: hElGoals,
        awayGoals: aElGoals,
        homeCs: hElCs,
        awayCs: aElCs,
      },
      difficulty: {
        home: sf.homeFixtureDifficulty ?? null,
        away: sf.awayFixtureDifficulty ?? null,
        homeRating: sf.homeFixtureDifficultySortRating ?? null,
        awayRating: sf.awayFixtureDifficultySortRating ?? null,
      },
    });

    if (hAbbr) {
      appendTeamGwForecast(byGw[gw].teams, hAbbr, {
        opp: aAbbr,
        venue: 'H',
        oddsGoals: hOddsGoals,
        oddsCs: hOddsCs,
        elevenifyGoals: hElGoals,
        elevenifyCs: hElCs,
      });
    }
    if (aAbbr) {
      appendTeamGwForecast(byGw[gw].teams, aAbbr, {
        opp: hAbbr,
        venue: 'A',
        oddsGoals: aOddsGoals,
        oddsCs: aOddsCs,
        elevenifyGoals: aElGoals,
        elevenifyCs: aElCs,
      });
    }
  }

  // Also backfill any teams in elevenifyByAbbr even if fixture skeleton missed a period
  for (const [abbr, t] of Object.entries(elevenifyByAbbr)) {
    for (let gw = 1; gw <= 38; gw++) {
      const idx = gw - 1;
      const eg = t.goals?.[idx] != null ? toFloat(t.goals[idx]) : null;
      const ecs = t.cleanSheets?.[idx] != null ? normalizeProb(t.cleanSheets[idx]) : null;
      if (eg == null && ecs == null) continue;
      byGw[gw] ??= { teams: {}, fixtures: [] };
      if (!byGw[gw].teams[abbr]) {
        byGw[gw].teams[abbr] = {
          matches: [{ opp: '', venue: '?', oddsGoals: null, oddsCs: null, elevenifyGoals: eg, elevenifyCs: ecs }],
        };
      }
    }
  }

  return {
    source: 'fpljoe',
    season: raw?.season || '2026-27',
    retrievedAt: new Date().toISOString(),
    sourceUpdatedAt: raw?.latestSnapshotTs || null,
    oddsMarketPeriods: marketPeriods.sort((a, b) => a - b),
    elevenifyPeriods: (supp.periods || []).map(Number).sort((a, b) => a - b),
    byGw,
  };
}

function normalizeProb(v) {
  const n = toFloat(v, 0);
  return n > 1.0 ? Number((n / 100).toFixed(4)) : Number(n.toFixed(4));
}

function appendTeamGwForecast(teamsMap, abbr, row) {
  teamsMap[abbr] ??= { matches: [] };
  teamsMap[abbr].matches.push(row);
}

function loadFromFplAiManagerDir(managerDir) {
  if (!managerDir || !fs.existsSync(managerDir)) return null;
  try {
    const fplJoeDir = path.join(managerDir, 'data', 'external', 'fpljoe');
    const goalsPath = path.join(fplJoeDir, 'projected_goals.json');
    const csPath = path.join(fplJoeDir, 'clean_sheets.json');
    if (!fs.existsSync(goalsPath) || !fs.existsSync(csPath)) return null;
    const goalsDoc = JSON.parse(fs.readFileSync(goalsPath, 'utf8'));
    const csDoc = JSON.parse(fs.readFileSync(csPath, 'utf8'));
    const teamIdToAbbr = {
      1: 'ARS', 2: 'AVL', 3: 'BOU', 4: 'BRE', 5: 'BHA',
      6: 'CHE', 7: 'COV', 8: 'CRY', 9: 'EVE', 10: 'FUL',
      11: 'HUL', 12: 'IPS', 13: 'LEE', 14: 'LIV', 15: 'MCI',
      16: 'MUN', 17: 'NEW', 18: 'NFO', 19: 'TOT', 20: 'SUN',
    };
    const byGw = {};
    const csByKey = new Map();
    for (const r of csDoc.fixtures || []) {
      csByKey.set(`${r.gameweek}:${r.fpl_home_team_id}:${r.fpl_away_team_id}`, r);
    }
    for (const r of goalsDoc.fixtures || []) {
      const gw = Number(r.gameweek);
      const hAbbr = teamIdToAbbr[r.fpl_home_team_id];
      const aAbbr = teamIdToAbbr[r.fpl_away_team_id];
      if (!gw || !hAbbr || !aAbbr) continue;
      const csRow = csByKey.get(`${r.gameweek}:${r.fpl_home_team_id}:${r.fpl_away_team_id}`) || {};
      byGw[gw] ??= { teams: {}, fixtures: [] };
      const hOddsG = r.home_projected_goals != null ? toFloat(r.home_projected_goals) : null;
      const aOddsG = r.away_projected_goals != null ? toFloat(r.away_projected_goals) : null;
      const hElG = r.home_projected_goals_elevenify != null ? toFloat(r.home_projected_goals_elevenify) : null;
      const aElG = r.away_projected_goals_elevenify != null ? toFloat(r.away_projected_goals_elevenify) : null;
      const hOddsCs = csRow.home_clean_sheet_probability != null ? normalizeProb(csRow.home_clean_sheet_probability) : null;
      const aOddsCs = csRow.away_clean_sheet_probability != null ? normalizeProb(csRow.away_clean_sheet_probability) : null;
      const hElCs = csRow.home_clean_sheet_elevenify != null ? normalizeProb(csRow.home_clean_sheet_elevenify) : null;
      const aElCs = csRow.away_clean_sheet_elevenify != null ? normalizeProb(csRow.away_clean_sheet_elevenify) : null;
      byGw[gw].fixtures.push({
        home: hAbbr,
        away: aAbbr,
        kickoff: r.kickoff_time || null,
        odds: { homeGoals: hOddsG, awayGoals: aOddsG, homeCs: hOddsCs, awayCs: aOddsCs },
        elevenify: { homeGoals: hElG, awayGoals: aElG, homeCs: hElCs, awayCs: aElCs },
      });
      appendTeamGwForecast(byGw[gw].teams, hAbbr, {
        opp: aAbbr, venue: 'H', oddsGoals: hOddsG, oddsCs: hOddsCs, elevenifyGoals: hElG, elevenifyCs: hElCs,
      });
      appendTeamGwForecast(byGw[gw].teams, aAbbr, {
        opp: hAbbr, venue: 'A', oddsGoals: aOddsG, oddsCs: aOddsCs, elevenifyGoals: aElG, elevenifyCs: aElCs,
      });
    }
    const meta = goalsDoc.metadata || {};
    return {
      source: 'fpljoe_local_manager',
      season: meta.season || '2026-27',
      retrievedAt: meta.retrieved_at || new Date().toISOString(),
      sourceUpdatedAt: meta.source_updated_at || null,
      oddsMarketPeriods: meta.data_sources?.odds_market || [],
      elevenifyPeriods: meta.data_sources?.elevenify || [],
      byGw,
    };
  } catch {
    return null;
  }
}

/**
 * 3. WhoScored 近 6 轮输出 JSON 桥接层（直接读取 d:\code\whoscored\analysis\output\2026-2027\gw*\team_profile.json）
 */
export function loadWhoScoredProfile(fplPlayers = []) {
  const cfg = getAppConfig();
  const relPath = 'data/external/whoscored.json';

  // Locally, always probe d:\code\whoscored\analysis\output\2026-2027\gw*\team_profile.json for newer output!
  const latestLocalFile = findLatestWhoScoredTeamProfile(cfg.whoscoredOutputDir);
  const existingSnapshot = readDataJson(relPath, null);

  if (latestLocalFile && fplPlayers.length > 0) {
    try {
      const rawTp = JSON.parse(fs.readFileSync(latestLocalFile, 'utf8'));
      const rawGenAt = rawTp?.meta?.generated_at || null;
      const rawWin = rawTp?.meta?.round_window || null;
      if (
        !existingSnapshot ||
        existingSnapshot.metadata?.round_window !== rawWin ||
        existingSnapshot.metadata?.source_generated_at !== rawGenAt ||
        !existingSnapshot.players ||
        Object.keys(existingSnapshot.players).length === 0
      ) {
        const normalized = normalizeWhoScoredTeamProfile(rawTp, fplPlayers, latestLocalFile);
        writeDataJson(relPath, normalized);
        return normalized;
      }
      return existingSnapshot;
    } catch {
      // fall through to snapshot
    }
  }

  if (existingSnapshot?.teams) return existingSnapshot;

  // Fallback to FPL AI Manager's lane_profile.json if available locally
  if (cfg.fplAiManagerDir) {
    const managerWsPath = path.join(cfg.fplAiManagerDir, 'data', 'external', 'whoscored', 'lane_profile.json');
    if (fs.existsSync(managerWsPath)) {
      try {
        const doc = JSON.parse(fs.readFileSync(managerWsPath, 'utf8'));
        writeDataJson(relPath, doc);
        return doc;
      } catch {
        // ignore
      }
    }
  }
  return null;
}

function findLatestWhoScoredTeamProfile(wsOutputDir) {
  if (!wsOutputDir || !fs.existsSync(wsOutputDir)) return null;
  try {
    const entries = fs.readdirSync(wsOutputDir, { withFileTypes: true });
    const candidates = [];
    for (const ent of entries) {
      if (!ent.isDirectory() || !ent.name.toLowerCase().startsWith('gw')) continue;
      const fp = path.join(wsOutputDir, ent.name, 'team_profile.json');
      if (!fs.existsSync(fp)) continue;
      try {
        const doc = JSON.parse(fs.readFileSync(fp, 'utf8'));
        const endRound = Number(doc?.meta?.end_round || 0);
        candidates.push({ fp, endRound, dirName: ent.name });
      } catch {
        // skip invalid
      }
    }
    if (!candidates.length) return null;
    candidates.sort((a, b) => (a.endRound - b.endRound) || a.dirName.localeCompare(b.dirName));
    return candidates[candidates.length - 1].fp;
  } catch {
    return null;
  }
}

export function matchFplElement(abbr, wsName, elementsByAbbr) {
  const cands = elementsByAbbr[abbr] || [];
  const target = foldName(wsName);
  if (!target) return null;
  const tTokens = target.split(' ').filter(Boolean);
  let best = null;
  let bestRank = -1;

  for (const el of cands) {
    const fir = foldName(el.first_name || '');
    const sec = foldName(el.second_name || '');
    const full = `${fir} ${sec}`.trim();
    const web = foldName(el.web_name || '');
    let score = 0;

    if (target === full || target === web) {
      score = 100;
    } else if (web && (target.endsWith(' ' + web) || target.startsWith(web + ' '))) {
      score = 93;
    } else if (full && (target.includes(full) || full.includes(target))) {
      score = 89;
    } else if (sec && target === sec) {
      score = 86;
    } else if (tTokens.length && (tTokens[tTokens.length - 1] === web || sec.split(' ').includes(tTokens[tTokens.length - 1]))) {
      score = 76 + (fir && fir.split(' ').includes(tTokens[0]) ? 10 : 0);
    } else if (full && tTokens.every(tok => full.split(' ').includes(tok) || web.split(' ').includes(tok))) {
      score = 82;
    } else if (tTokens.some(tok => tok.length >= 4 && (web.split(' ').includes(tok) || full.split(' ').includes(tok)))) {
      const overlap = tTokens.filter(tok => full.split(' ').includes(tok) || web.split(' ').includes(tok)).length;
      score = 52 + 15 * overlap;
    }

    const rank = score * 100000 + Math.round(toFloat(el.minutes));
    if (score >= 65 && rank > bestRank) {
      bestRank = rank;
      best = el;
    }
  }
  return best;
}

function deriveTacticalTag(pos, opShots, opKp, spShots, spKp) {
  const sTot = Math.round(toFloat(opShots?.total));
  const kTot = Math.round(toFloat(opKp?.total));
  const sLane = opShots?.by_lane || {};
  const kLane = opKp?.by_lane || {};
  const leftAct = Math.round(toFloat(sLane['左路'])) + Math.round(toFloat(kLane['左路']));
  const midAct = Math.round(toFloat(sLane['中路'])) + Math.round(toFloat(kLane['中路']));
  const rightAct = Math.round(toFloat(sLane['右路'])) + Math.round(toFloat(kLane['右路']));

  if (pos === 'GKP' || pos === 'DEF') {
    if (spShots >= 4) return `定位球空霸(${spShots}射)`;
    if (rightAct >= 7) return `右路带刀(${rightAct}攻)`;
    if (leftAct >= 7) return `左路带刀(${leftAct}攻)`;
    if (sTot + kTot + spKp >= 8) return `进攻翼卫(${sTot + kTot}攻)`;
    return null;
  }
  if (kTot + spKp >= 13) return `创造力核心(${kTot + spKp}传)`;
  if (Math.round(toFloat(sLane['中路'])) >= 10) return `中路终结核(${Math.round(toFloat(sLane['中路']))}中射)`;
  if (rightAct >= 9 && rightAct >= midAct) return `右路走廊核(${rightAct}攻)`;
  if (leftAct >= 9 && leftAct >= midAct) return `左路走廊核(${leftAct}攻)`;
  if (spKp >= 5) return `定位球主罚(${spKp}传)`;
  if (sTot + kTot >= 12) return `高频开火(${sTot + kTot}攻)`;
  return null;
}

function normalizeWhoScoredTeamProfile(tp, fplPlayers, sourcePath = '') {
  const elementsByAbbr = {};
  for (const el of fplPlayers) {
    if (el.team) {
      (elementsByAbbr[el.team] ??= []).push(el);
    }
  }

  const meta = tp.meta || {};
  const league = tp.league || {};
  const ptmPlay = league.per_team_match_by_play_type || {};
  const opLg = ptmPlay.open_play || {};

  let totOpShots = 0;
  let totOpSot = 0;
  let totOpGoals = 0;
  let totSpShots = 0;
  let totSpGoals = 0;

  for (const t of Object.values(tp.teams || {})) {
    totOpShots += toFloat(t?.attack?.open_play?.shots?.total);
    totOpSot += toFloat(t?.attack?.open_play?.on_target?.total);
    totOpGoals += toFloat(t?.attack?.open_play?.goals?.total);
    totSpShots += toFloat(t?.attack?.set_piece?.shots?.total);
    totSpGoals += toFloat(t?.attack?.set_piece?.goals?.total);
  }
  const teamMatchesTotal = Math.max(1, toFloat(league.team_matches, 120));

  const leagueBaseline = {
    open_play: {
      shots_by_lane: Object.fromEntries(LANES.map(l => [l, Number(toFloat(opLg?.shots?.[l], 3.0).toFixed(4))])),
      kp_by_lane: Object.fromEntries(LANES.map(l => [l, Number(toFloat(opLg?.key_passes?.[l], 2.5).toFixed(4))])),
      shots_pm: Number((totOpShots / teamMatchesTotal).toFixed(4)),
      sot_pm: Number((totOpSot / teamMatchesTotal).toFixed(4)),
      goals_pm: Number((totOpGoals / teamMatchesTotal).toFixed(4)),
      sot_rate: Number((totOpSot / Math.max(1, totOpShots)).toFixed(4)),
      goal_per_shot: Number((totOpGoals / Math.max(1, totOpShots)).toFixed(4)),
    },
    set_piece: {
      shots_pm: Number((totSpShots / teamMatchesTotal).toFixed(4)),
      goals_pm: Number((totSpGoals / teamMatchesTotal).toFixed(4)),
      goal_per_shot: Number((totSpGoals / Math.max(1, totSpShots)).toFixed(4)),
    },
  };

  const teamsOut = {};
  const playersOut = {};
  let matchedCount = 0;
  const unmatchedNames = [];

  function extractSide(sideBlock) {
    const op = sideBlock?.open_play || {};
    const sp = sideBlock?.set_piece || {};
    return {
      open_play: {
        shots_pm: Number(toFloat(op?.shots?.per_match).toFixed(3)),
        kp_pm: Number(toFloat(op?.key_passes?.per_match).toFixed(3)),
        sot_pm: Number(toFloat(op?.on_target?.per_match).toFixed(3)),
        goals_pm: Number(toFloat(op?.goals?.per_match).toFixed(3)),
        shots_by_lane_pm: Object.fromEntries(
          LANES.map(l => [l, Number(toFloat(op?.by_lane?.[l]?.shots_per_match).toFixed(3))])
        ),
        kp_by_lane_pm: Object.fromEntries(
          LANES.map(l => [l, Number(toFloat(op?.by_lane?.[l]?.key_passes_per_match).toFixed(3))])
        ),
      },
      set_piece: {
        shots_pm: Number(toFloat(sp?.shots?.per_match).toFixed(3)),
        kp_pm: Number(toFloat(sp?.key_passes?.per_match).toFixed(3)),
        sot_pm: Number(toFloat(sp?.on_target?.per_match).toFixed(3)),
        goals_pm: Number(toFloat(sp?.goals?.per_match).toFixed(3)),
      },
    };
  }

  for (const [wsTeam, tblock] of Object.entries(tp.teams || {}).sort(([a], [b]) => a.localeCompare(b))) {
    const abbr = WS_TO_FPL_ABBR[wsTeam];
    if (!abbr) continue;
    const wMatches = Math.max(1, Math.round(toFloat(tblock.window_matches, 6)));

    teamsOut[abbr] = {
      ws_name: wsTeam,
      team_zh: tblock.team_zh || wsTeam,
      window_matches: wMatches,
      attack: extractSide(tblock.attack),
      defense: extractSide(tblock.defense),
    };

    const pOp = tblock?.players?.open_play || {};
    const pSp = tblock?.players?.set_piece || {};
    const opShotsMap = Object.fromEntries((pOp.shots_by_player || []).filter(r => r?.name).map(r => [r.name, r]));
    const opKpMap = Object.fromEntries((pOp.key_passes_by_player || []).filter(r => r?.name).map(r => [r.name, r]));
    const spShotsMap = Object.fromEntries((pSp.shots_by_player || []).filter(r => r?.name).map(r => [r.name, r]));
    const spKpMap = Object.fromEntries((pSp.key_passes_by_player || []).filter(r => r?.name).map(r => [r.name, r]));

    const allNames = [...new Set([
      ...Object.keys(opShotsMap),
      ...Object.keys(opKpMap),
      ...Object.keys(spShotsMap),
      ...Object.keys(spKpMap),
    ])].sort();

    for (const wsName of allNames) {
      const el = matchFplElement(abbr, wsName, elementsByAbbr);
      if (!el) {
        unmatchedNames.push(`${abbr}:${wsName}`);
        continue;
      }
      matchedCount++;
      const pid = Number(el.id);
      const pos = el.pos || POS_MAP[el.element_type] || 'MID';
      const osRow = opShotsMap[wsName] || { total: 0, by_lane: {}, goals: 0, on_target: 0 };
      const okRow = opKpMap[wsName] || { total: 0, by_lane: {} };
      const ssRow = spShotsMap[wsName] || { total: 0, goals: 0, on_target: 0 };
      const skRow = spKpMap[wsName] || { total: 0 };

      const laneTotals = Object.fromEntries(
        LANES.map(l => [l, Math.round(toFloat(osRow?.by_lane?.[l])) + Math.round(toFloat(okRow?.by_lane?.[l]))])
      );
      let primaryLane = '中路';
      let bestLaneVal = -1;
      for (const l of LANES) {
        const tieBias = l === '中路' ? 0.5 : 0;
        if (laneTotals[l] + tieBias > bestLaneVal) {
          bestLaneVal = laneTotals[l] + tieBias;
          primaryLane = l;
        }
      }
      const totalLaneActions = LANES.reduce((s, l) => s + laneTotals[l], 0);
      if (totalLaneActions === 0) primaryLane = '中路';

      const tag = deriveTacticalTag(
        pos,
        osRow,
        okRow,
        Math.round(toFloat(ssRow.total)),
        Math.round(toFloat(skRow.total))
      );

      playersOut[String(pid)] = {
        id: pid,
        name: el.web_name,
        ws_name: wsName,
        team: abbr,
        pos,
        window_matches: wMatches,
        primary_lane: primaryLane,
        tactical_tag: tag,
        open_play: {
          shots: Math.round(toFloat(osRow.total)),
          goals: Math.round(toFloat(osRow.goals)),
          on_target: Math.round(toFloat(osRow.on_target)),
          shots_by_lane: Object.fromEntries(LANES.map(l => [l, Math.round(toFloat(osRow?.by_lane?.[l]))])),
          kp: Math.round(toFloat(okRow.total)),
          kp_by_lane: Object.fromEntries(LANES.map(l => [l, Math.round(toFloat(okRow?.by_lane?.[l]))])),
        },
        set_piece: {
          shots: Math.round(toFloat(ssRow.total)),
          goals: Math.round(toFloat(ssRow.goals)),
          on_target: Math.round(toFloat(ssRow.on_target)),
          kp: Math.round(toFloat(skRow.total)),
        },
      };
    }
  }

  return {
    source: 'whoscored_lane_profile',
    metadata: {
      season: meta.season || '2026/2027',
      round_window: meta.round_window || '',
      rounds: meta.rounds || [],
      end_round: meta.end_round || null,
      window_size: meta.window_size || 6,
      next_rounds: meta.next_rounds || [],
      source_generated_at: meta.generated_at || null,
      source_file: sourcePath ? path.basename(path.dirname(sourcePath)) : null,
      synced_at: new Date().toISOString(),
      matched_players: matchedCount,
      unmatched_count: unmatchedNames.length,
    },
    league_baseline: leagueBaseline,
    teams: teamsOut,
    players: playersOut,
  };
}
