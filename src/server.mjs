import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { IS_SERVERLESS, ROOT, getAppConfig, readDataJson, writeDataJson } from './config.mjs';
import { loadFplData, loadOddsAndElevenify, loadWhoScoredProfile, toFloat } from './data-sources.mjs';
import { getSharedChosen1Client } from './chosen1-client.mjs';
import {
  DEFAULT_OPPONENT_CALIBRATION,
  STRATEGY_IDS,
  STRATEGY_PROFILES,
  evaluateRoundAllStrategies,
  forecastOpponentsForFixture,
} from './engine.mjs';
import {
  archiveOpponentPicksFromRound,
  loadForecastCalibration,
  loadFplLiveElements,
  loadLockedForecastForRound,
  loadOpponentArchiveSummary,
  loadOpponentForecastAuditSummary,
  loadPreferences,
  loadWhatIfSummary,
  normalizeStrategyId,
  recordSubmissionAudit,
  savePreferences,
  updateOpponentForecastLedger,
  updateWhatIfLedger,
} from './history-store.mjs';
import { loadBranchTrackerSummary, updateBranchTrackerForRound } from './branch-tracker.mjs';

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
  if (!cfg.webSubmitToken) return null;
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
  const upcoming = real.find(r => Number(r.deadline) > nowMs);
  if (upcoming) return upcoming;
  return real[real.length - 1];
}

function isBrawlLeague(leagueMeta) {
  const nm = String(leagueMeta?.name || '');
  return nm.includes('乱斗') || leagueMeta?.capacity == null || Number(leagueMeta?.id) === 4;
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
const FROZEN_SNAPSHOT_VERSION = 'v4.2-toy-2';

function frozenSnapshotRelPath(roundId) {
  const safe = String(roundId || '').replace(/[^a-zA-Z0-9._-]+/g, '_');
  return path.join('data', 'cache', `dashboard-${safe}.json`);
}

function loadFrozenRoundSnapshot(roundId) {
  if (!roundId) return null;
  const snap = readDataJson(frozenSnapshotRelPath(roundId), null);
  if (!snap || snap.snapshotVersion !== FROZEN_SNAPSHOT_VERSION || !snap.data?.leagueBundles) {
    return null;
  }
  return snap.data;
}

function saveFrozenRoundSnapshot(roundId, data) {
  if (!roundId || !data?.activeRound?.isDeadlinePassed || !data?.activeRound?.final) return;
  try {
    writeDataJson(frozenSnapshotRelPath(roundId), {
      snapshotVersion: FROZEN_SNAPSHOT_VERSION,
      savedAt: new Date().toISOString(),
      roundId,
      data,
    });
  } catch {
    // non-fatal cache write error
  }
}

export async function buildDashboardPayload({
  requestedRoundId = null,
  requestedLeagueId = null,
  forceRefresh = false,
} = {}) {
  const cfg = getAppConfig();
  const prefs = loadPreferences();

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

  const allLeagues = (roundsResp.leagues || []).map(l => ({
    id: Number(l.id),
    name: l.name,
    capacity: l.capacity,
    joined: Boolean(l.joined),
    isBrawl: isBrawlLeague(l),
  }));
  let joinedLeagues = allLeagues.filter(l => l.joined);
  if (!joinedLeagues.length) {
    const fallbackLid = Number(roundsResp.leagueId || 1);
    joinedLeagues = [{ id: fallbackLid, name: '默认分组', capacity: 12, joined: true, isBrawl: false }];
  }
  // Sort joined leagues: Group league first (e.g. 南极组), Brawl league second (e.g. 企鹅大乱斗)
  joinedLeagues.sort((a, b) => Number(a.isBrawl) - Number(b.isBrawl) || a.id - b.id);

  const activeLeagueMeta =
    (requestedLeagueId != null && joinedLeagues.find(l => l.id === Number(requestedLeagueId))) ||
    joinedLeagues[0];

  const targetRoundMeta =
    (requestedRoundId && realRounds.find(r => r.id === requestedRoundId)) ||
    selectDefaultRound(realRounds, nowServerMs);

  if (!targetRoundMeta) {
    throw new Error('Chosen 1 暂无可用赛程轮次');
  }

  const seasonPrefix = String(targetRoundMeta.id).split('-')[0] || '2026';

  // Backfill settled rounds across ALL readable leagues (1, 2, 3, 4) so opponent profiles, What-If ledgers & Forecast Hit-Rate Audits stay 100% complete!
  const allLeagueIdsForArchive = allLeagues.length ? allLeagues.map(l => l.id) : joinedLeagues.map(l => l.id);
  const fetchedPastRounds = [];
  for (const rMeta of realRounds) {
    if (rMeta.deadline > nowServerMs) continue;
    for (const lid of allLeagueIdsForArchive) {
      const existingWf = loadWhatIfSummary(lid);
      const existingFa = loadOpponentForecastAuditSummary(lid);
      const alreadyWf = (existingWf.rounds || []).some(
        x => x.roundId === rMeta.id && x.outcomes && x.engineVersion === '2.0'
      );
      const alreadyFa = (existingFa.rounds || []).some(
        x => x.roundId === rMeta.id && x.audit?.overall?.evaluated > 0
      );
      if (alreadyWf && alreadyFa && !forceRefresh) continue;
      try {
        const pastDetail = await client.getRound(rMeta.id, lid);
        if (pastDetail.round?.results?.matches?.length) {
          archiveOpponentPicksFromRound(pastDetail.round, fplData.players || [], [], lid);
          const jl = joinedLeagues.find(x => x.id === lid);
          if (jl) {
            fetchedPastRounds.push({ round: pastDetail.round, league: jl });
          }
        }
      } catch {
        // ignore unreadable non-joined league rounds
      }
    }
  }

  for (const { round: pastRound, league: jl } of fetchedPastRounds) {
    const lid = jl.id;
    const myName = client.user?.name || cfg.chosen1Username;
    const oppSummaryBlank = loadOpponentArchiveSummary(fplData.players || [], []);
    const kPast = Math.max(8, pastRound.results.totals?.length || (jl.isBrawl ? 16 : 12));
    const pastPrevLive = pastRound.event > 1 ? await loadFplLiveElements(pastRound.event - 1) : null;
    const pastEval = evaluateRoundAllStrategies({
      round: pastRound,
      fplData,
      oddsData,
      wsProfile,
      prevGwLive: pastPrevLive,
      groupSizeK: kPast,
      opponentProfiles: oppSummaryBlank.profiles,
    });
    await updateWhatIfLedger({
      round: pastRound,
      leagueId: lid,
      leagueName: jl.name,
      evaluation: pastEval,
      myAccountName: myName,
      isDeadlinePassed: true,
      forceReevaluate: Boolean(forceRefresh),
    });

    // Strictly leak-free Leave-One-Fixture-Out opponent Top-3 forecast backtest for historical settled rounds!
    // (If a round already has a `live_locked` pre-deadline forecast snapshot, updateOpponentForecastLedger preserves & audits it directly.)
    const pastMembers = (pastRound.results.totals || []).map(t => ({
      id: t.memberId || null,
      name: t.name,
      isSelf: Boolean(t.isSelf) || (myName && String(t.name).toLowerCase() === String(myName).toLowerCase()),
    }));
    const pastOppCount = Math.max(1, pastMembers.filter(m => !m.isSelf).length);
    const looForecastFixtures = pastEval.fixtures.map(fx => {
      const looSummary = loadOpponentArchiveSummary(fplData.players || [], pastMembers, {
        excludeEvent: pastRound.event,
        excludeFixtureId: fx.fixtureId,
      });
      const { opponentForecasts, forecastRadar } = forecastOpponentsForFixture(
        fx.candidates,
        looSummary.profiles,
        pastOppCount,
        DEFAULT_OPPONENT_CALIBRATION
      );
      return {
        fixtureId: fx.fixtureId,
        matchLabel: `${fx.homeTeam.abbr} vs ${fx.awayTeam.abbr}`,
        forecastRadar,
        opponents: opponentForecasts,
      };
    });

    updateOpponentForecastLedger({
      round: pastRound,
      leagueId: lid,
      leagueName: jl.name,
      customForecastFixtures: looForecastFixtures,
      fplPlayers: fplData.players || [],
      myAccountName: myName,
      isDeadlinePassed: true,
      modeOverride: 'leave_one_out_backtest',
      forceReevaluate: Boolean(forceRefresh),
    });

    if (!IS_SERVERLESS) {
      await updateBranchTrackerForRound({
        round: pastRound,
        leagueId: lid,
        leagueName: jl.name,
        isBrawl: jl.isBrawl,
        fplData,
        oddsData,
        wsProfile,
        myAccountName: myName,
        isDeadlinePassed: true,
        forceReevaluate: Boolean(forceRefresh),
      });
    }
  }

  // Load latest iteratively-calibrated opponent forecast parameters + previous GW FPL live standout stats!
  const activeForecastCalibration = loadForecastCalibration();
  const targetPrevGwLive = targetRoundMeta.event > 1 ? await loadFplLiveElements(targetRoundMeta.event - 1) : null;

  // Evaluate EVERY joined league in parallel for targetRoundMeta (`南极组` + `企鹅大乱斗`)!
  const leagueBundles = {};
  await Promise.all(
    joinedLeagues.map(async lg => {
      const [stResp, roundDetail] = await Promise.all([
        client.getStandings(seasonPrefix, lg.id).catch(() => null),
        client.getRound(targetRoundMeta.id, lg.id),
      ]);

      const selfSet = new Set((stResp?.standings || []).filter(r => r.isSelf).map(r => r.name));
      const groupMembers = (stResp?.members || []).map(m => ({
        id: m.id,
        name: m.name,
        isSelf: selfSet.has(m.name) || m.name === client.user?.name || m.id === client.user?.id,
      }));
      const standings = (stResp?.standings || []).map((row, idx) => ({
        pos: idx + 1,
        playerCode: `P${String(idx + 1).padStart(2, '0')}`,
        name: row.name,
        isSelf: Boolean(row.isSelf),
        played: row.played,
        points: Number((Number(row.points || 0) / 4).toFixed(1)),
      }));
      const standingsByName = new Map(standings.map(s => [String(s.name).toLowerCase(), s]));
      let nextSeat = standings.length + 1;
      for (const gm of groupMembers) {
        const lk = String(gm.name || '').toLowerCase();
        if (lk && !standingsByName.has(lk)) {
          standingsByName.set(lk, {
            pos: nextSeat,
            playerCode: `P${String(nextSeat).padStart(2, '0')}`,
            name: gm.name,
            isSelf: gm.isSelf,
            played: 0,
            points: 0,
          });
          nextSeat++;
        }
      }

      const { round, submittedPicks, draftKnown, draftError } = roundDetail;
      const isDeadlinePassed = Boolean(round.cutoffPassed || nowServerMs >= Number(round.deadline));

      if (round.results?.matches?.length) {
        archiveOpponentPicksFromRound(round, fplData.players || [], groupMembers, lg.id);
      }

      const opponentSummary = loadOpponentArchiveSummary(fplData.players || [], groupMembers, { standingsByName });

      // Determine effective group size K for this league
      const savedLeagueK = prefs.groupSizeKByLeague?.[String(lg.id)];
      const liveMemberCount = groupMembers.length || (lg.isBrawl ? 18 : 12);
      const effectiveK = savedLeagueK || liveMemberCount;

      const constraintKey = `${lg.id}:${round.id}`;
      const roundConstraints =
        prefs.constraintsByRound?.[constraintKey] ||
        prefs.constraintsByRound?.[round.id] || {
          mustHaveIds: [],
          excludeIds: [],
        };

      const leagueCustom = prefs.customStrategyByLeague?.[String(lg.id)] || prefs.customStrategy;

      const evaluation = evaluateRoundAllStrategies({
        round: { ...round, leagueId: lg.id },
        fplData,
        oddsData,
        wsProfile,
        prevGwLive: targetPrevGwLive,
        groupSizeK: effectiveK,
        opponentProfiles: opponentSummary.profiles,
        opponentCalibration: activeForecastCalibration,
        customStrategy: leagueCustom,
        constraints: roundConstraints,
      });

      const whatIfSummary = await updateWhatIfLedger({
        round: { ...round, leagueId: lg.id },
        leagueId: lg.id,
        leagueName: lg.name,
        evaluation,
        myAccountName: client.user?.name || cfg.chosen1Username,
        isDeadlinePassed,
      });

      const forecastAuditSummary = updateOpponentForecastLedger({
        round: { ...round, leagueId: lg.id },
        leagueId: lg.id,
        leagueName: lg.name,
        evaluation,
        fplPlayers: fplData.players || [],
        myAccountName: client.user?.name || cfg.chosen1Username,
        isDeadlinePassed,
      });

      const branchTrackerSummary = IS_SERVERLESS
        ? loadBranchTrackerSummary(lg.id)
        : await updateBranchTrackerForRound({
            round: { ...round, leagueId: lg.id },
            leagueId: lg.id,
            leagueName: lg.name,
            isBrawl: lg.isBrawl,
            fplData,
            oddsData,
            wsProfile,
            myAccountName: client.user?.name || cfg.chosen1Username,
            isDeadlinePassed,
            forceReevaluate: false,
          });

      const defaultStratForLeague = lg.isBrawl ? 'pool_scavenger' : 'balanced_v1';
      const rawSelectedMode =
        prefs.selectedModeByLeague?.[String(lg.id)] ||
        (lg.isBrawl ? 'pool_scavenger' : prefs.selectedMode) ||
        defaultStratForLeague;

      let activeStrategyId = normalizeStrategyId(rawSelectedMode, defaultStratForLeague);
      if (activeStrategyId === 'auto') {
        activeStrategyId = whatIfSummary.recommendedAutoStrategy || defaultStratForLeague;
      }
      if (!evaluation.strategies[activeStrategyId]) {
        activeStrategyId = defaultStratForLeague;
      }
      const activeStrategy = evaluation.strategies[activeStrategyId];

      const syncComparison = compareSubmittedVsRecommended(
        round,
        submittedPicks,
        activeStrategy?.picks || {}
      );

      const candidateById = new Map();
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

      // Build opponentForecasts for UI: if DDL passed & Chosen 1 revealed real picks (`round.results.matches`),
      // attach actual picks + actual collisions directly alongside our locked pre-deadline predictions!
      const lockedSnap = isDeadlinePassed ? loadLockedForecastForRound(round.id, lg.id) : null;
      const lockedFxById = new Map((lockedSnap?.fixtures || []).map(f => [Number(f.fixtureId), f]));
      const resultsByFx = new Map((round.results?.matches || []).map(m => [Number(m.fixture), m]));
      const snapPlayerById = new Map((round.snapshot?.players || []).map(p => [Number(p.id), p]));
      const fplById = new Map((fplData.players || []).map(p => [Number(p.id), p]));
      const totalMemberIdByName = new Map(
        (round.results?.totals || [])
          .filter(t => t.name && t.memberId)
          .map(t => [String(t.name).trim().toLowerCase(), String(t.memberId)])
      );
      const myAcctLower = String(client.user?.name || cfg.chosen1Username || '').trim().toLowerCase();

      const enrichedOpponentForecasts = evaluation.fixtures.map(fx => {
        const lockedFx = lockedFxById.get(Number(fx.fixtureId));
        const baseOpps = (lockedFx?.opponents?.length ? lockedFx.opponents : fx.opponentForecasts) || [];
        const baseRadar = lockedFx?.forecastRadar || fx.forecastRadar || null;

        // Ensure every player in top3 & radar has FPL `code` for avatars
        const patchCode = obj => ({
          ...obj,
          code: obj.code ?? snapPlayerById.get(Number(obj.playerId))?.code ?? fplById.get(Number(obj.playerId))?.code ?? null,
        });
        const radarWithCodes = baseRadar
          ? {
              ...baseRadar,
              mostTargetedPlayers: (baseRadar.mostTargetedPlayers || []).map(patchCode),
              zeroTargetSafePicks: (baseRadar.zeroTargetSafePicks || []).map(patchCode),
            }
          : null;

        const mRes = resultsByFx.get(Number(fx.fixtureId));
        const hasRevealed = Boolean(mRes && !mRes.void && (mRes.entries || []).some(e => e.player != null));

        const counts = new Map();
        const actualEntryByMemberId = new Map();
        const actualEntryByName = new Map();
        if (hasRevealed) {
          for (const ent of mRes.entries || []) {
            if (ent.player != null) {
              const pid = Number(ent.player);
              counts.set(pid, (counts.get(pid) || 0) + 1);
              if (ent.name && String(ent.name).trim().toLowerCase() !== myAcctLower) {
                const nmLow = String(ent.name).trim().toLowerCase();
                actualEntryByName.set(nmLow, pid);
                const mid = totalMemberIdByName.get(nmLow);
                if (mid) actualEntryByMemberId.set(mid, pid);
              }
            }
          }
        }

        const actualCollisions = hasRevealed
          ? [...counts.entries()]
              .filter(([, cnt]) => cnt >= 2)
              .sort((a, b) => b[1] - a[1])
              .map(([pid, cnt]) => {
                const sp = snapPlayerById.get(pid);
                const fp = fplById.get(pid);
                return {
                  playerId: pid,
                  code: sp?.code ?? fp?.code ?? null,
                  name: sp?.name || fp?.web_name || String(pid),
                  pos: ['?', 'GKP', 'DEF', 'MID', 'FWD'][sp?.position] || fp?.pos || 'MID',
                  ownership: Number(toFloat(sp?.ownership ?? fp?.selected_by_percent, 0).toFixed(1)),
                  count: cnt,
                };
              })
          : [];

        const actualCountsByPlayerId = hasRevealed ? Object.fromEntries(counts.entries()) : null;

        const opponents = baseOpps.map(o => {
          const top3 = (o.top3 || []).map(patchCode);
          let actualPick = null;
          if (hasRevealed) {
            const actPid =
              (o.memberId && actualEntryByMemberId.get(String(o.memberId))) ??
              actualEntryByName.get(String(o.name).trim().toLowerCase()) ??
              null;
            if (actPid != null) {
              const sp = snapPlayerById.get(actPid);
              const fp = fplById.get(actPid);
              const hitIdx = top3.findIndex(x => Number(x.playerId) === actPid);
              actualPick = {
                playerId: actPid,
                code: sp?.code ?? fp?.code ?? null,
                name: sp?.name || fp?.web_name || String(actPid),
                pos: ['?', 'GKP', 'DEF', 'MID', 'FWD'][sp?.position] || fp?.pos || 'MID',
                ownership: Number(toFloat(sp?.ownership ?? fp?.selected_by_percent, 0).toFixed(1)),
                collided: (counts.get(actPid) || 0) >= 2,
                colliderCount: counts.get(actPid) || 1,
                hitRank: hitIdx >= 0 ? hitIdx + 1 : null,
              };
            }
          }
          return { ...o, top3, actualPick };
        });

        return {
          fixtureId: fx.fixtureId,
          matchLabel: `${fx.homeTeam.abbr} vs ${fx.awayTeam.abbr}`,
          archetype: fx.archetype,
          revealed: hasRevealed,
          forecastMode: lockedSnap?.mode || 'live_forecast',
          forecastAt: lockedSnap?.lockedAt || new Date().toISOString(),
          forecastRadar: radarWithCodes,
          actualCollisions,
          actualCountsByPlayerId,
          opponents,
        };
      });

      leagueBundles[String(lg.id)] = {
        league: {
          ...lg,
          memberCount: liveMemberCount,
          effectiveK,
          selectedMode: rawSelectedMode,
        },
        group: {
          leagueId: lg.id,
          name: lg.name,
          isBrawl: lg.isBrawl,
          size: liveMemberCount,
          effectiveK,
          members: groupMembers,
        },
        activeRound: {
          id: round.id,
          leagueId: lg.id,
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
        roundConstraints,
        customStrategy: leagueCustom,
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
        opponentForecasts: enrichedOpponentForecasts,
        forecastAudit: forecastAuditSummary,
        branchTracker: branchTrackerSummary || loadBranchTrackerSummary(lg.id),
        standings,
        _teamsPlayingMap: evaluation.fixtures,
      };
    })
  );

  const primaryBundle = leagueBundles[String(activeLeagueMeta.id)] || Object.values(leagueBundles)[0];
  const teamsPlayingMap = new Map();
  for (const fx of primaryBundle._teamsPlayingMap || []) {
    teamsPlayingMap.set(fx.homeTeam.abbr, fx.homeTeam.name);
    teamsPlayingMap.set(fx.awayTeam.abbr, fx.awayTeam.name);
  }
  for (const b of Object.values(leagueBundles)) delete b._teamsPlayingMap;

  const teamsPlaying = [...teamsPlayingMap.entries()]
    .map(([abbr, name]) => ({ abbr, name }))
    .sort((a, b) => a.abbr.localeCompare(b.abbr));

  return {
    generatedAt: new Date().toISOString(),
    requiresSubmitToken: Boolean(cfg.webSubmitToken),
    account: {
      id: client.user?.id,
      name: client.user?.name || cfg.chosen1Username,
      admin: Boolean(client.user?.admin),
    },
    joinedLeagues: joinedLeagues.map(lg => {
      const b = leagueBundles[String(lg.id)];
      return {
        ...lg,
        memberCount: b?.group?.size || 12,
        effectiveK: b?.group?.effectiveK || 12,
        activeStrategyCode: b?.activeStrategy?.code || 'S1',
        activeStrategyName: b?.activeStrategy?.name || '',
        totalEv: b?.activeStrategy?.summary?.totalEv || 0,
        isSynced: Boolean(b?.submitted?.comparison?.isSynced),
        submittedCount: b?.submitted?.comparison?.submittedCount || 0,
        totalFixtures: b?.submitted?.comparison?.totalFixtures || 10,
      };
    }),
    activeLeagueId: activeLeagueMeta.id,
    leagueBundles,

    // Top-level active league fields (full backward compatibility + instant initial render)
    group: primaryBundle.group,
    teamsPlaying,
    rounds: realRounds.map(r => ({
      id: r.id,
      event: r.event,
      deadline: r.deadline,
      final: Boolean(r.final),
      isUpcoming: Number(r.deadline) > nowServerMs,
    })),
    activeRound: primaryBundle.activeRound,
    preferences: prefs,
    roundConstraints: primaryBundle.roundConstraints,
    activeStrategyId: primaryBundle.activeStrategyId,
    activeStrategy: primaryBundle.activeStrategy,
    allStrategies: primaryBundle.allStrategies,
    submitted: primaryBundle.submitted,
    whatIf: primaryBundle.whatIf,
    opponents: primaryBundle.opponents,
    standings: primaryBundle.standings,
    sources: {
      fpl: {
        ok: Boolean(fplData?.players?.length),
        retrievedAt: fplData?.retrievedAt || null,
        playerCount: fplData?.players?.length || 0,
        warning: fplData?.staleWarning || null,
      },
      oddsElevenify: {
        ok: Boolean(oddsData?.byGw?.[primaryBundle.activeRound.event]),
        retrievedAt: oddsData?.retrievedAt || null,
        hasLiveOddsThisGw: (oddsData?.oddsMarketPeriods || []).includes(Number(primaryBundle.activeRound.event)),
        hasElevenifyThisGw: (oddsData?.elevenifyPeriods || []).includes(Number(primaryBundle.activeRound.event)),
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
      const leagueId = url.searchParams.get('league') || null;
      const forceRefresh = url.searchParams.get('refresh') === '1';
      const cacheKey = roundId || '__default__';
      const hit = dashboardCache.get(cacheKey);
      const hitTtl = hit?.data?.activeRound?.isDeadlinePassed
        ? hit.data.activeRound.final
          ? 24 * 60 * 60_000
          : 5 * 60_000
        : 45_000;
      if (!forceRefresh && hit && Date.now() - hit.at < hitTtl) {
        const respData = leagueId ? { ...hit.data, activeLeagueId: Number(leagueId) } : hit.data;
        return sendJson(res, 200, respData);
      }

      // Fast-path: for already settled & final post-DDL rounds, serve directly from frozen disk snapshot
      if (!forceRefresh && roundId) {
        const frozen = loadFrozenRoundSnapshot(roundId);
        if (frozen) {
          dashboardCache.set(cacheKey, { at: Date.now(), data: frozen });
          const respData = leagueId ? { ...frozen, activeLeagueId: Number(leagueId) } : frozen;
          return sendJson(res, 200, respData);
        }
      }

      const data = await buildDashboardPayload({
        requestedRoundId: roundId,
        requestedLeagueId: leagueId,
        forceRefresh,
      });
      const resolvedKey = data.activeRound?.id || cacheKey;
      dashboardCache.set(cacheKey, { at: Date.now(), data });
      if (resolvedKey !== cacheKey) {
        dashboardCache.set(resolvedKey, { at: Date.now(), data });
      }
      if (data.activeRound?.isDeadlinePassed && data.activeRound?.final) {
        saveFrozenRoundSnapshot(data.activeRound.id, data);
      }
      return sendJson(res, 200, data);
    }

    if (url.pathname === '/api/opponent-forecasts' && req.method === 'GET') {
      const roundId = url.searchParams.get('round') || null;
      const leagueId = url.searchParams.get('league') || null;
      const data = await buildDashboardPayload({
        requestedRoundId: roundId,
        requestedLeagueId: leagueId,
        forceRefresh: false,
      });
      const bundle = data.leagueBundles?.[String(leagueId || data.activeLeagueId)] || data.leagueBundles?.[String(data.activeLeagueId)];
      return sendJson(res, 200, {
        roundId: data.activeRound?.id,
        event: data.activeRound?.event,
        league: bundle?.league || null,
        opponentForecasts: bundle?.opponentForecasts || [],
        forecastAudit: bundle?.forecastAudit || null,
      });
    }

    if (url.pathname === '/api/preferences' && req.method === 'POST') {
      const input = await readJsonBody(req);
      const current = loadPreferences();
      const validModes = ['auto', ...STRATEGY_IDS, 'custom'];
      const modeNorm = input.selectedMode ? normalizeStrategyId(input.selectedMode) : null;
      if (modeNorm && !validModes.includes(modeNorm)) {
        return sendJson(res, 400, { error: `未知的策略模式: ${input.selectedMode}` });
      }

      const lidKey = input.leagueId != null ? String(input.leagueId) : null;
      const next = { ...current };

      if (modeNorm) {
        if (lidKey) {
          next.selectedModeByLeague = { ...(current.selectedModeByLeague || {}), [lidKey]: modeNorm };
        } else {
          next.selectedMode = modeNorm;
        }
      }
      if (input.groupSizeK != null) {
        const kVal = Math.max(2, Math.min(40, Math.round(toFloat(input.groupSizeK, 12))));
        if (lidKey) {
          next.groupSizeKByLeague = { ...(current.groupSizeKByLeague || {}), [lidKey]: kVal };
        } else {
          next.groupSizeK = kVal;
        }
      }
      if (input.customStrategy && typeof input.customStrategy === 'object') {
        const prevCustom =
          (lidKey && current.customStrategyByLeague?.[lidKey]) || current.customStrategy;
        const mergedCustom = {
          ...prevCustom,
          ...input.customStrategy,
          weights: {
            ...prevCustom.weights,
            ...(input.customStrategy.weights || {}),
          },
        };
        if (lidKey) {
          next.customStrategyByLeague = {
            ...(current.customStrategyByLeague || {}),
            [lidKey]: mergedCustom,
          };
        } else {
          next.customStrategy = mergedCustom;
        }
      }
      if (input.roundId && input.constraints && typeof input.constraints === 'object') {
        const cKey = lidKey ? `${lidKey}:${input.roundId}` : input.roundId;
        next.constraintsByRound = {
          ...(current.constraintsByRound || {}),
          [cKey]: {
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
        requestedLeagueId: input.leagueId || null,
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

      // Support both multi-league targets array (`targets: [{ leagueId, leagueName, strategyId, picks }]`) and single submission!
      let targets = [];
      if (Array.isArray(input.targets) && input.targets.length > 0) {
        targets = input.targets.map(t => ({
          leagueId: t.leagueId != null ? Number(t.leagueId) : null,
          leagueName: t.leagueName || `联赛 ${t.leagueId}`,
          strategyId: t.strategyId || 'manual',
          picks: t.picks,
        }));
      } else {
        let picksToSubmit = input.picks;
        let strategyId = input.strategyId || 'manual';
        const lid = input.leagueId != null ? Number(input.leagueId) : null;
        if (!picksToSubmit || typeof picksToSubmit !== 'object' || !Object.keys(picksToSubmit).length) {
          const dash = await buildDashboardPayload({
            requestedRoundId: roundId,
            requestedLeagueId: lid,
            forceRefresh: true,
          });
          const bundle = (lid && dash.leagueBundles?.[String(lid)]) || dash;
          const chosenStrat =
            (input.strategyId && bundle.allStrategies[input.strategyId]) || bundle.activeStrategy;
          picksToSubmit = chosenStrat?.picks;
          strategyId = chosenStrat?.id || bundle.activeStrategyId;
        }
        targets = [
          {
            leagueId: lid,
            leagueName: input.leagueName || '当前联赛',
            strategyId,
            picks: picksToSubmit,
          },
        ];
      }

      const client = await getSharedChosen1Client();
      const submitResults = await client.submitMultiLeaguePicks(roundId, targets);
      for (const sr of submitResults) {
        recordSubmissionAudit({
          roundId: sr.roundId,
          leagueId: sr.leagueId,
          leagueName: sr.leagueName,
          event: sr.event,
          strategyId: sr.strategyId,
          pickCount: sr.pickCount,
          receipt: sr.receipt,
        });
      }

      dashboardCache.clear();
      const updatedDashboard = await buildDashboardPayload({
        requestedRoundId: roundId,
        requestedLeagueId: input.activeLeagueId ?? targets[0]?.leagueId ?? null,
        forceRefresh: false,
      });

      const summaryParts = submitResults.map(
        sr => `${sr.leagueName}(${sr.pickCount}场)`
      );
      return sendJson(res, 200, {
        ok: true,
        message: `已一口气加密并同步提交 GW${submitResults[0]?.event}：${summaryParts.join(' + ')}，回读校验全部通过！`,
        submissions: submitResults,
        dashboard: updatedDashboard,
      });
    }

    if (url.pathname === '/api/strategy-profiles' && req.method === 'GET') {
      return sendJson(res, 200, { profiles: STRATEGY_PROFILES });
    }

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

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  const cfg = getAppConfig();
  const host = process.env.BIND_HOST || '127.0.0.1';
  const server = http.createServer(handleRequest);
  server.listen(cfg.port, host, () => {
    console.log(`Chosen One Strategy Lab v2.0 running at http://${host}:${cfg.port}`);
  });
}
