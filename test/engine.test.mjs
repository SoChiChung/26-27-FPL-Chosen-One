import test from 'node:test';
import assert from 'node:assert/strict';
import {
  STRATEGY_IDS,
  evaluateRoundAllStrategies,
  forecastOpponentsForFixture,
  simulateWhatIfOnSettledRound,
} from '../src/engine.mjs';
import { auditOpponentForecastOnSettledRound } from '../src/history-store.mjs';
import {
  buildDraftAad,
  decryptPrivateDraft,
  deriveChosen1Keys,
  encryptPrivateDraft,
  encryptTimelockSubmission,
} from '../src/chosen1-client.mjs';

test('Chosen 1 official rule example & 2+2 zero-unique edge case', () => {
  // Rule example: MCI vs ARS, 2 pick Haaland (6 pts), 3 unique pick Cherki (2), Saka (5), Rice (3) -> each unique gets +2 bonus!
  const mockRound = {
    id: '2026-15',
    event: 15,
    snapshot: {
      teams: [
        { id: 15, name: 'Man City', short: 'MCI' },
        { id: 1, name: 'Arsenal', short: 'ARS' },
      ],
      players: [
        { id: 101, name: 'Haaland', team: 15, position: 4 },
        { id: 102, name: 'Cherki', team: 15, position: 3 },
        { id: 103, name: 'Saka', team: 1, position: 3 },
        { id: 104, name: 'Rice', team: 1, position: 3 },
      ],
      fixtures: [{ id: 9001, teams: [15, 1] }],
    },
    results: {
      matches: [
        {
          fixture: 9001,
          scored: true,
          void: false,
          entries: [
            { name: 'opp1', player: 101, choice: { count: 2, points: 24, boosted: false } }, // Haaland 6.0 * 4 = 24
            { name: 'opp2', player: 101, choice: { count: 2, points: 24, boosted: false } },
            { name: 'opp3', player: 102, choice: { count: 1, points: 8, boosted: false } },  // Cherki 2.0
            { name: 'opp4', player: 103, choice: { count: 1, points: 20, boosted: false } }, // Saka 5.0
          ],
          shares: [{ player: 101, points: 24, divisor: 3 }],
        },
      ],
    },
  };

  const fplLive = {
    '104': { stats: { total_points: 10, minutes: 30, starts: 0 } }, // Rice came off bench for 10 pts -> 1.5x = 15.0 pts!
  };

  const outcomes = simulateWhatIfOnSettledRound({
    round: mockRound,
    strategyPicksById: {
      pick_unique_sub_cap: { 9001: 104 }, // Rice (15.0 sub) + 6/3 (2.0 pool) = 17.0
      pick_collide_haaland: { 9001: 101 }, // Collides with opp1 & opp2 -> 0.0
    },
    fplLiveElements: fplLive,
    myAccountName: 'me',
  });

  assert.equal(outcomes.pick_unique_sub_cap.totalPoints, 17.0);
  assert.equal(outcomes.pick_unique_sub_cap.uniqueHits, 1);
  assert.equal(outcomes.pick_collide_haaland.totalPoints, 0.0);
  assert.equal(outcomes.pick_collide_haaland.collisionCount, 1);

  // Edge case: 2+2 all collide (n = 0 unique pickers) -> no division by zero, all get 0
  const allCollideRound = structuredClone(mockRound);
  allCollideRound.results.matches[0].entries = [
    { name: 'opp1', player: 101, choice: { count: 2, points: 24 } },
    { name: 'opp2', player: 101, choice: { count: 2, points: 24 } },
    { name: 'opp3', player: 103, choice: { count: 1, points: 20 } },
  ];
  const zeroUniqueOut = simulateWhatIfOnSettledRound({
    round: allCollideRound,
    strategyPicksById: { collide_with_opp3: { 9001: 103 } },
    fplLiveElements: fplLive,
    myAccountName: 'me',
  });
  assert.equal(zeroUniqueOut.collide_with_opp3.totalPoints, 0.0);
});

test('GW16+ barrier rule: >=10 split, full-pool capped at 10/player, 20-pt cap & flashCard, negative deduction, zero-unique', () => {
  const makeGw16Round = (entries, extraPlayers = []) => ({
    id: '2026-16',
    event: 16,
    snapshot: {
      teams: [
        { id: 15, name: 'Man City', short: 'MCI' },
        { id: 1, name: 'Arsenal', short: 'ARS' },
      ],
      players: [
        { id: 101, name: 'Haaland', team: 15, position: 4 },
        { id: 102, name: 'Cherki', team: 15, position: 3 },
        { id: 103, name: 'Saka', team: 1, position: 3 },
        { id: 104, name: 'Rice', team: 1, position: 3 },
        ...extraPlayers,
      ],
      fixtures: [{ id: 9101, teams: [15, 1] }],
    },
    results: {
      matches: [
        {
          fixture: 9101,
          scored: true,
          void: false,
          entries,
        },
      ],
    },
  });

  // Case 1 (Official example 1): 3 pick Haaland sub 8 * 1.5 = 12 (q=48 >= 40 barrierBroken!)
  // -> 3 colliders each get 12/3 = 4.0; each unique gets full +10.0 (capped at 10/player), total capped at 20.0 + flashCard!
  const roundBreak = makeGw16Round([
    { name: 'opp1', player: 101, choice: { count: 2, points: 48, boosted: true } }, // Haaland 12.0
    { name: 'opp2', player: 101, choice: { count: 2, points: 48, boosted: true } },
    { name: 'opp3', player: 102, choice: { count: 1, points: 24, boosted: false } }, // Cherki 6.0
  ]);
  const fplLive1 = {
    '103': { stats: { total_points: 11, minutes: 90, starts: 1 } }, // Saka 11 + 10 = 21 -> capped at 20.0 (flashCard!)
    '104': { stats: { total_points: 5, minutes: 90, starts: 1 } },  // Rice 5 + 10 = 15.0
  };
  const out1 = simulateWhatIfOnSettledRound({
    round: roundBreak,
    strategyPicksById: {
      collide_haaland: { 9101: 101 }, // 3rd Haaland picker -> 12/3 = 4.0
      unique_saka_cap: { 9101: 103 }, // 11 + 10 = 21 -> capped 20.0 + flashCard
      unique_rice: { 9101: 104 },     // 5 + 10 = 15.0 (no division by nUnique=2!)
    },
    fplLiveElements: fplLive1,
    myAccountName: 'me',
  });
  assert.equal(out1.collide_haaland.totalPoints, 4.0);
  assert.equal(out1.collide_haaland.matchBreakdowns[0].status, 'barrier_split');
  assert.equal(out1.collide_haaland.matchBreakdowns[0].barrierBroken, true);
  assert.equal(out1.unique_saka_cap.totalPoints, 20.0);
  assert.equal(out1.unique_saka_cap.matchBreakdowns[0].flashCard, true);
  assert.equal(out1.unique_rice.totalPoints, 15.0);
  assert.equal(out1.unique_rice.matchBreakdowns[0].flashCard, false);

  // Case 2 (Official example 2): Haaland gets 9 pts (q=36 < 40) -> colliders get 0.0; each unique gets full +9.0
  const roundBelow = makeGw16Round([
    { name: 'opp1', player: 101, choice: { count: 2, points: 36, boosted: false } }, // Haaland 9.0
    { name: 'opp2', player: 101, choice: { count: 2, points: 36, boosted: false } },
    { name: 'opp3', player: 102, choice: { count: 1, points: 8, boosted: false } },
  ]);
  const out2 = simulateWhatIfOnSettledRound({
    round: roundBelow,
    strategyPicksById: {
      collide_haaland: { 9101: 101 }, // 9 < 10 -> 0.0
      unique_rice: { 9101: 104 },     // 5 + 9 = 14.0
    },
    fplLiveElements: fplLive1,
    myAccountName: 'me',
  });
  assert.equal(out2.collide_haaland.totalPoints, 0.0);
  assert.equal(out2.unique_rice.totalPoints, 14.0);

  // Case 3: Collided player gets -2 pts (q=-8) -> colliders get 0.0; unique loses full -2.0!
  const roundNeg = makeGw16Round([
    { name: 'opp1', player: 101, choice: { count: 2, points: -8, boosted: false } }, // -2.0
    { name: 'opp2', player: 101, choice: { count: 2, points: -8, boosted: false } },
  ]);
  const out3 = simulateWhatIfOnSettledRound({
    round: roundNeg,
    strategyPicksById: {
      collide_neg: { 9101: 101 },
      unique_rice: { 9101: 104 }, // 5 + (-2) = 3.0
    },
    fplLiveElements: fplLive1,
    myAccountName: 'me',
  });
  assert.equal(out3.collide_neg.totalPoints, 0.0);
  assert.equal(out3.unique_rice.totalPoints, 3.0);

  // Case 4: Zero unique pickers -> colliders still split >= 10 pts (12/2 = 6.0)
  const roundZeroUnique = makeGw16Round([
    { name: 'opp1', player: 101, choice: { count: 1, points: 48, boosted: true } }, // Haaland 12.0
  ]);
  const out4 = simulateWhatIfOnSettledRound({
    round: roundZeroUnique,
    strategyPicksById: { collide_two: { 9101: 101 } },
    fplLiveElements: fplLive1,
    myAccountName: 'me',
  });
  assert.equal(out4.collide_two.totalPoints, 6.0);
});

test('GW17+ official scoring demo vector: collider-weighted pool (c_j * X_j / nUnique), NO 20-pt cap, >=10 barrier, >=15 foil', () => {
  // Exact built-in demo vector `_i` from Chosen 1 matchday-W0ZcVghL.js (`2026-17`):
  // 3x Haaland (11 pts), 2x Saka (9 pts), 1x Cherki (1 pt), 1x Nunes (1 pt sub -> 1.5), 1x Rice (14 pts), 1x Gabriel (0 pt), 1x Foden (3 pts)
  // Pool = (3 * 11 + 2 * 9) / 5 uniques = 51 / 5 = +10.2 pts per unique picker!
  const gw17DemoRound = {
    id: '2026-17',
    event: 17,
    snapshot: {
      teams: [
        { id: 1, name: 'Arsenal', short: 'ARS' },
        { id: 2, name: 'Man City', short: 'MCI' },
      ],
      players: [
        { id: 223094, name: 'Haaland', team: 2, position: 4 },
        { id: 223340, name: 'Saka', team: 1, position: 3 },
        { id: 466052, name: 'Cherki', team: 2, position: 3 },
        { id: 465351, name: 'Nunes', team: 2, position: 3 },
        { id: 204480, name: 'Rice', team: 1, position: 3 },
        { id: 226597, name: 'Gabriel', team: 1, position: 2 },
        { id: 209244, name: 'Foden', team: 2, position: 3 },
      ],
      fixtures: [{ id: 1, teams: [1, 2] }],
    },
    results: {
      matches: [
        {
          fixture: 1,
          scored: true,
          void: false,
          entries: [
            { name: 'p1', player: 223094, choice: { count: 3, points: 44, boosted: false } }, // Haaland 11 * 4 = 44
            { name: 'p2', player: 223094, choice: { count: 3, points: 44, boosted: false } },
            { name: 'p3', player: 223094, choice: { count: 3, points: 44, boosted: false } },
            { name: 'p4', player: 223340, choice: { count: 2, points: 36, boosted: false } }, // Saka 9 * 4 = 36
            { name: 'p5', player: 223340, choice: { count: 2, points: 36, boosted: false } },
            { name: 'p6', player: 466052, choice: { count: 1, points: 4, boosted: false } },  // Cherki 1
            { name: 'p7', player: 465351, choice: { count: 1, points: 6, boosted: true } },   // Nunes 1 * 1.5 = 1.5 (q=6)
            { name: 'p8', player: 226597, choice: { count: 1, points: 0, boosted: false } },  // Gabriel 0
            { name: 'p9', player: 209244, choice: { count: 1, points: 12, boosted: false } }, // Foden 3
            { name: 'me', player: 204480, choice: { count: 1, points: 56, boosted: false } }, // Rice 14
          ],
        },
      ],
    },
  };

  const out = simulateWhatIfOnSettledRound({
    round: gw17DemoRound,
    strategyPicksById: {
      pick_rice_uncapped: { 1: 204480 }, // 14 + (3*11 + 2*9)/5 = 14 + 10.2 = 24.2 (NO 20-pt cap, foil >= 15!)
      pick_gabriel_zero: { 1: 226597 },  // Wait: if `me` also picks Gabriel -> 2x Gabriel (0), 4 uniques -> 51/4 = 12.75, Gabriel collider gets 0
    },
    fplLiveElements: {},
    myAccountName: 'me',
  });

  // Rice unique: 9 opponents (3 Haaland + 2 Saka + 4 uniques) + me (Rice unique) => 5 uniques, pool = 51/5 = 10.2, total = 24.2!
  assert.equal(out.pick_rice_uncapped.totalPoints, 24.2);
  assert.equal(out.pick_rice_uncapped.matchBreakdowns[0].poolBonusPts, 10.2);
  assert.equal(out.pick_rice_uncapped.matchBreakdowns[0].flashCard, true);

  // Verify 15-pt foil threshold in GW17 (15.2 >= 15 -> flashCard true, whereas in GW16 threshold was 20)
  const fplLive5 = { '999': { stats: { total_points: 5, minutes: 90, starts: 1 } } }; // 5 + 10.2 = 15.2 >= 15 -> foil!
  const outFoil15 = simulateWhatIfOnSettledRound({
    round: gw17DemoRound,
    strategyPicksById: { pick_five: { 1: 999 } },
    fplLiveElements: fplLive5,
    myAccountName: 'me',
  });
  assert.equal(outFoil15.pick_five.totalPoints, 15.2);
  assert.equal(outFoil15.pick_five.matchBreakdowns[0].flashCard, true);
});

test('Opponent Top-3 probabilistic forecast drives exact survival math and post-round hit-rate audit', () => {
  const candidates = [
    { id: 1, name: 'StarMid', teamAbbr: 'ARS', pos: 'MID', ownership: 35.0, form: 6.5, ppg: 6.0, minutes: 1200, fdrAdv: 1, availability: { health: 1, startProb: 0.95, subProb: 0.03 }, experts90: { fpl: 6.2 } },
    { id: 2, name: 'MidTwo', teamAbbr: 'ARS', pos: 'MID', ownership: 12.0, form: 5.0, ppg: 4.8, minutes: 1100, fdrAdv: 1, availability: { health: 1, startProb: 0.90, subProb: 0.05 }, experts90: { fpl: 5.0 } },
    { id: 3, name: 'ColdDef', teamAbbr: 'EVE', pos: 'DEF', ownership: 0.4, form: 4.2, ppg: 3.8, minutes: 1080, fdrAdv: -1, availability: { health: 1, startProb: 0.92, subProb: 0.02 }, experts90: { fpl: 3.9 } },
    { id: 4, name: 'SafeGk', teamAbbr: 'ARS', pos: 'GKP', ownership: 5.5, form: 4.0, ppg: 4.2, minutes: 1350, fdrAdv: 1, availability: { health: 1, startProb: 0.98, subProb: 0.0 }, experts90: { fpl: 4.6 } },
    { id: 5, name: 'ColdMid', teamAbbr: 'EVE', pos: 'MID', ownership: 0.3, form: 3.0, ppg: 3.0, minutes: 950, fdrAdv: -1, availability: { health: 1, startProb: 0.85, subProb: 0.08 }, experts90: { fpl: 3.1 } },
  ];

  const opponentProfiles = [
    {
      memberId: 'u_chalk',
      name: 'ChalkLover',
      isInActiveLeague: true,
      hasSamples: true,
      picksCount: 20,
      styleTag: '高热追星派',
      posTag: '重度中场控',
      zoneShares: { ultraCold: 0.05, low: 0.05, mid: 0.20, chalk: 0.70 },
      posBreakdownPct: { GKP: 0, DEF: 5, MID: 85, FWD: 10 },
      pastScoreStats: { avgForm: 5.2 },
      avgLogOwn: Math.log(25),
      stdLogOwn: 1.0,
    },
    {
      memberId: 'u_cold',
      name: 'ColdHunter',
      isInActiveLeague: true,
      hasSamples: true,
      picksCount: 20,
      styleTag: '极寒滑底派',
      posTag: '偏爱后卫',
      zoneShares: { ultraCold: 0.85, low: 0.10, mid: 0.05, chalk: 0.0 },
      posBreakdownPct: { GKP: 0, DEF: 70, MID: 25, FWD: 5 },
      pastScoreStats: { avgForm: 2.8 },
      avgLogOwn: Math.log(0.5),
      stdLogOwn: 0.9,
    },
  ];

  const res = forecastOpponentsForFixture(candidates, opponentProfiles, 2);
  assert.equal(res.opponentForecasts.length, 2);

  const chalkF = res.opponentForecasts.find(o => o.name === 'ChalkLover');
  const coldF = res.opponentForecasts.find(o => o.name === 'ColdHunter');
  assert.equal(chalkF.top3.length, 3);
  assert.equal(chalkF.top3[0].playerId, 1); // Chalk MID lover predicts StarMid #1
  assert.equal(coldF.top3[0].playerId, 3);  // Cold DEF hunter predicts ColdDef #1
  // Top-3 internal shares sum to ~100%
  const shareSum = chalkF.top3.reduce((s, x) => s + x.top3SharePct, 0);
  assert.ok(Math.abs(shareSum - 100) <= 0.3);

  // Verify exact survival probability S_i = Π(1 - P_m(i)) for StarMid
  const pStarChalk = chalkF.top10.find(x => x.playerId === 1).prob;
  const pStarCold = coldF.top10.find(x => x.playerId === 1).prob;
  const starCand = res.candidates.find(c => c.id === 1);
  assert.ok(Math.abs(starCand.heteroSurvivalProb - (1 - pStarChalk) * (1 - pStarCold)) < 0.002);

  // Post-round hit-rate audit: ChalkLover actually picked #1 StarMid (HIT_1), ColdHunter picked #2 ColdMid (HIT_2/3)
  const mockSettled = {
    id: '2026-16',
    event: 16,
    final: true,
    snapshot: {
      teams: [{ id: 1, short: 'ARS' }, { id: 9, short: 'EVE' }],
      players: candidates.map(c => ({ id: c.id, name: c.name, position: c.pos === 'GKP' ? 1 : c.pos === 'DEF' ? 2 : 3, ownership: c.ownership })),
      fixtures: [{ id: 501, teams: [1, 9] }],
    },
    results: {
      totals: [
        { memberId: 'u_chalk', name: 'ChalkLover' },
        { memberId: 'u_cold', name: 'ColdHunter' },
      ],
      matches: [
        {
          fixture: 501,
          scored: true,
          void: false,
          entries: [
            { name: 'ChalkLover', player: 1 },
            { name: 'ColdHunter', player: coldF.top3[1].playerId },
          ],
        },
      ],
    },
  };

  const audit = auditOpponentForecastOnSettledRound({
    round: mockSettled,
    forecastFixtures: [{ fixtureId: 501, matchLabel: 'ARS vs EVE', forecastRadar: res.forecastRadar, opponents: res.opponentForecasts }],
    fplPlayers: candidates.map(c => ({ id: c.id, web_name: c.name, pos: c.pos, starts: 12 })),
    myAccountName: 'me',
  });

  assert.equal(audit.overall.evaluated, 2);
  assert.equal(audit.overall.top1Hits, 1);
  assert.equal(audit.overall.top3Hits, 2);
  assert.equal(audit.overall.top3HitRatePct, 100.0);
});

test('Market value (price) has 0% effect on expected 90-min scores across all 5 strategies', () => {
  const baseRound = {
    id: '2026-15',
    event: 15,
    deadline: Date.now() + 86400_000,
    snapshot: {
      teams: [
        { id: 1, name: 'Arsenal', short: 'ARS' },
        { id: 9, name: 'Everton', short: 'EVE' },
      ],
      players: [
        { id: 1, code: 11, name: 'StarA', team: 1, position: 3, ownership: 45.0 },
        { id: 2, code: 22, name: 'DiffB', team: 1, position: 3, ownership: 3.5 },
      ],
      fixtures: [{ id: 501, kickoff: Date.now() + 90000_000, teams: [1, 9] }],
    },
  };

  const makeFpl = priceB => ({
    teams: [
      { id: 1, short_name: 'ARS', strength_attack_home: 1300, strength_attack_away: 1280 },
      { id: 9, short_name: 'EVE', strength_attack_home: 1050, strength_attack_away: 1020 },
    ],
    fixtures: [{ id: 501, event: 15, team_h: 1, team_a: 9, team_h_difficulty: 2, team_a_difficulty: 4 }],
    players: [
      { id: 1, code: 11, web_name: 'StarA', team_id: 1, team: 'ARS', pos: 'MID', price: 13.0, form: 6.5, points_per_game: 6.2, minutes: 1080, starts: 12, expected_goals: 6.0, expected_assists: 4.0, status: 'a' },
      { id: 2, code: 22, web_name: 'DiffB', team_id: 1, team: 'ARS', pos: 'MID', price: priceB, form: 5.5, points_per_game: 5.1, minutes: 990, starts: 11, expected_goals: 4.2, expected_assists: 3.5, status: 'a' },
    ],
  });

  const evalCheap = evaluateRoundAllStrategies({
    round: baseRound,
    fplData: makeFpl(4.5),
    oddsData: { byGw: {} },
    wsProfile: null,
    groupSizeK: 10,
  });
  const evalExpensive = evaluateRoundAllStrategies({
    round: baseRound,
    fplData: makeFpl(14.5),
    oddsData: { byGw: {} },
    wsProfile: null,
    groupSizeK: 10,
  });

  assert.equal(STRATEGY_IDS.length, 5);
  const cCheap = evalCheap.fixtures[0].candidates.find(c => c.id === 2);
  const cExp = evalExpensive.fixtures[0].candidates.find(c => c.id === 2);
  assert.deepEqual(cCheap.experts90, cExp.experts90);
  // High-ownership StarA (45%) must have lower survival than low-ownership DiffB (3.5%)
  assert.ok(evalCheap.strategies.balanced_v1.matchPicks[0].pick.id === 2);
});

test('AES-GCM privateDraft and tlock-js timelock encryption roundtrip', async () => {
  const keys = await deriveChosen1Keys('TestUser@Example.com', 'secret-pass-123');
  assert.equal(keys.credential.length, 64);

  const picks = { '141': 328, '142': 17 };
  const aadGroup = buildDraftAad('u_123', { id: '2026-16', leagueId: 1 });
  const aadBrawl = buildDraftAad('u_123', { id: '2026-16', leagueId: 4 });
  assert.equal(aadGroup, 'matchday-v1:u_123:2026-16:1');
  assert.equal(aadBrawl, 'matchday-v1:u_123:2026-16:4');

  const draft = await encryptPrivateDraft(picks, keys.privateKey, aadGroup);
  const opened = await decryptPrivateDraft(draft, keys.privateKey, aadGroup);
  assert.deepEqual(opened, picks);

  const futureDeadline = Date.now() + 3600_000;
  const ct = await encryptTimelockSubmission(
    picks,
    { id: '2026-16', leagueId: 4, deadline: futureDeadline, releaseRound: 999_999_999 },
    'u_123'
  );
  assert.ok(ct.includes('BEGIN AGE ENCRYPTED FILE'));
});

test('HTTP server serves frontend HTML with sync button and /api/strategy-profiles', async () => {
  const http = await import('node:http');
  const { handleRequest } = await import('../src/server.mjs');
  const srv = http.createServer(handleRequest);
  await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
  try {
    const { port } = srv.address();
    const htmlRes = await fetch(`http://127.0.0.1:${port}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.ok(html.includes('id="submit-lineup"'));
    assert.ok(html.includes('id="confirm-submit-lineup"'));

    const profRes = await fetch(`http://127.0.0.1:${port}/api/strategy-profiles`);
    assert.equal(profRes.status, 200);
    const profJson = await profRes.json();
    assert.equal(Object.keys(profJson.profiles).length, 5);
  } finally {
    await new Promise(resolve => srv.close(resolve));
  }
});

test('v4.1 Strong-vs-Weak mentality, damped position weight & cold-MID drift shape opponent forecasts', () => {
  const mkCand = (id, name, teamAbbr, pos, ownership, teamSupremacy, fplXp = 4.5, form = 4.0) => ({
    id,
    code: id,
    name,
    teamAbbr,
    pos,
    ownership,
    form,
    ppg: form,
    minutes: 900,
    fdrAdv: teamSupremacy > 0 ? 2 : -2,
    teamSupremacy,
    availability: { health: 1.0, startProb: 0.90, subProb: 0.05 },
    experts90: { fpl: fplXp, elevenify: fplXp, odds: fplXp, whoscored: fplXp },
  });

  const cands = [
    mkCand(1, 'FavHauler', 'MCI', 'FWD', 22.0, 1.15, 6.2, 5.8),
    mkCand(2, 'FavMid', 'MCI', 'MID', 7.5, 1.15, 5.1, 4.8),
    mkCand(3, 'DogColdMid', 'HUL', 'MID', 0.4, -1.15, 3.3, 3.2),
    mkCand(4, 'DogColdDef', 'HUL', 'DEF', 0.4, -1.15, 3.3, 3.2),
  ];

  const opps = [
    {
      memberId: 'm1',
      name: 'StrongHaulPlayer',
      playerCode: 'P01',
      standingRank: 1,
      isInActiveLeague: true,
      hasSamples: true,
      picksCount: 20,
      styleTag: '中温实力派',
      strongWeakTag: '强队暴分派',
      strongWeakGroup: 'strong_haul',
      strongWeakStats: { strongWeakTilt: 0.85 },
      zoneShares: { ultraCold: 0.25, low: 0.20, mid: 0.35, chalk: 0.20 },
      posBreakdownPct: { GKP: 0, DEF: 10, MID: 60, FWD: 30 },
    },
    {
      memberId: 'm2',
      name: 'WeakColdPlayer',
      playerCode: 'P02',
      standingRank: 2,
      isInActiveLeague: true,
      hasSamples: true,
      picksCount: 20,
      styleTag: '极寒滑底派',
      strongWeakTag: '弱队博冷派',
      strongWeakGroup: 'weak_cold',
      strongWeakStats: { strongWeakTilt: -0.85 },
      zoneShares: { ultraCold: 0.55, low: 0.25, mid: 0.15, chalk: 0.05 },
      posBreakdownPct: { GKP: 5, DEF: 45, MID: 45, FWD: 5 },
    },
  ];

  const res = forecastOpponentsForFixture(cands, opps, 2);
  const f1 = res.opponentForecasts.find(o => o.name === 'StrongHaulPlayer');
  const f2 = res.opponentForecasts.find(o => o.name === 'WeakColdPlayer');

  assert.equal(f1.playerCode, 'P01');
  assert.equal(f2.playerCode, 'P02');
  // StrongHaulPlayer assigns much higher probability to FavHauler + FavMid than WeakColdPlayer
  const p1Strong = (f1.probByPid[1] || 0) + (f1.probByPid[2] || 0);
  const p2Strong = (f2.probByPid[1] || 0) + (f2.probByPid[2] || 0);
  assert.ok(p1Strong > p2Strong + 0.15, `expected strong-haul player (${p1Strong}) > weak-cold player (${p2Strong})`);

  // Cold-MID natural drift: with equal 45% DEF / 45% MID history on WeakColdPlayer, <1% MID still edges <1% DEF
  assert.ok((f2.probByPid[3] || 0) > (f2.probByPid[4] || 0));
});

test('v4.2 subtle last-GW standout visual nudge, 0-min DNP filter & cunning post-collision pivot work as expected', () => {
  const mk = (id, name, own, lastGwPts, lastGwMins) => ({
    id,
    code: id,
    name,
    teamAbbr: 'TOT',
    pos: 'MID',
    ownership: own,
    form: 3.5,
    ppg: 3.5,
    lastGwPts,
    lastGwMins,
    minutes: 800,
    fdrAdv: 0.5,
    teamSupremacy: 0.3,
    availability: { health: 1.0, startProb: 0.72, subProb: 0.10 },
    experts90: { fpl: 4.0, elevenify: 4.0, odds: 4.0, whoscored: 4.0 },
  });

  // Twin 2.0% midfielders: one scored 11 pts last GW (90 mins), one scored 2 pts (90 mins), plus one 0-min DNP last GW
  const cands = [
    mk(11, 'LastGwHauler', 2.0, 11, 90),
    mk(12, 'LastGwQuiet', 2.0, 2, 90),
    mk(13, 'LastGwBenched', 2.0, 0, 0),
    mk(14, 'ChalkStar', 25.0, 3, 90),
  ];

  const opps = [
    {
      memberId: 'c1',
      name: 'CunningBurnedChalk',
      isInActiveLeague: true,
      hasSamples: true,
      picksCount: 20,
      cunningGroup: 'cunning',
      cunningStats: { cunningScore: 0.82, lastCollRate: 0.60, lastMeanOwn: 18.0 },
      zoneShares: { ultraCold: 0.05, low: 0.15, mid: 0.25, chalk: 0.55 },
      posBreakdownPct: { GKP: 0, DEF: 20, MID: 60, FWD: 20 },
    },
    {
      memberId: 's1',
      name: 'SteadyHonestChalk',
      isInActiveLeague: true,
      hasSamples: true,
      picksCount: 20,
      cunningGroup: 'steady',
      cunningStats: { cunningScore: 0.15, lastCollRate: 0.20, lastMeanOwn: 18.0 },
      zoneShares: { ultraCold: 0.05, low: 0.15, mid: 0.25, chalk: 0.55 },
      posBreakdownPct: { GKP: 0, DEF: 20, MID: 60, FWD: 20 },
    },
  ];

  const res = forecastOpponentsForFixture(cands, opps, 2);
  const fCun = res.opponentForecasts.find(o => o.name === 'CunningBurnedChalk');
  const fStd = res.opponentForecasts.find(o => o.name === 'SteadyHonestChalk');

  // 1) Last-GW 11-pt standout subtly edges twin 2-pt starter, and 90-min starter beats 0-min last-GW benched player
  assert.ok(fCun.probByPid[11] > fCun.probByPid[12], 'last-GW 11pt standout gets visual salience lift');
  assert.ok(fCun.probByPid[12] > fCun.probByPid[13], 'last-GW 90m player beats last-GW 0m DNP player');

  // 2) Cunning player who collided 60% on chalk last GW pivots MORE probability away from ChalkStar into low-zone than steady chalk player
  assert.ok(fCun.probByPid[14] < fStd.probByPid[14], 'cunning burned chalk player dodges chalk star');
});

test('v4.3 anti-collision-first priority + WhoScored lane/FPL AI Manager xP + smooth p10 haul rate', () => {
  const bgSnap = Array.from({ length: 12 }, (_, i) => ({
    id: 200 + i,
    code: 200 + i,
    name: `SquadPlayer${i}`,
    team: (i % 2) + 1,
    position: (i % 3) + 2,
    ownership: 6 + i * 1.5,
  }));
  const bgFpl = bgSnap.map(s => ({
    id: s.id,
    code: s.code,
    web_name: s.name,
    team_id: s.team,
    team: s.team === 1 ? 'ARS' : 'IPS',
    element_type: s.position,
    pos: ['?', 'GKP', 'DEF', 'MID', 'FWD'][s.position],
    price: 5.5,
    selected_by_percent: s.ownership,
    ep_next: 3.5,
    form: 3.5,
    points_per_game: 3.5,
    minutes: 1200,
    starts: 14,
    status: 'a',
  }));
  const round = {
    id: '2026-19',
    event: 19,
    deadline: Date.now() + 86400_000,
    snapshot: {
      teams: [
        { id: 1, name: 'Arsenal', short: 'ARS' },
        { id: 2, name: 'Ipswich', short: 'IPS' },
      ],
      fixtures: [{ id: 1901, kickoff: '2027-01-02T15:00:00Z', teams: [1, 2] }],
      players: [
        { id: 101, code: 101, name: 'ChalkPileupStar', team: 1, position: 3, ownership: 38.0 },
        { id: 102, code: 102, name: 'SafeLaneSniper', team: 1, position: 3, ownership: 3.2 },
        { id: 103, code: 103, name: 'ColdTwoPtFiller', team: 2, position: 2, ownership: 0.2 },
        ...bgSnap,
      ],
    },
  };
  const fplData = {
    teams: [
      { id: 1, short_name: 'ARS', strength_attack_home: 1320, strength_attack_away: 1280 },
      { id: 2, short_name: 'IPS', strength_attack_home: 1010, strength_attack_away: 990 },
    ],
    fixtures: [{ id: 1901, event: 19, team_h: 1, team_a: 2, team_h_difficulty: 2, team_a_difficulty: 5, started: false }],
    players: [
      {
        id: 101, code: 101, web_name: 'ChalkPileupStar', team_id: 1, team: 'ARS', element_type: 3, pos: 'MID',
        team_att_h: 1.18, team_att_a: 1.12, price: 10.5, selected_by_percent: 38.0, ep_next: 6.8,
        form: 6.2, points_per_game: 5.9, minutes: 1500, starts: 17, expected_goals: 7.5, expected_assists: 5.5,
        penalties_order: 1, status: 'a',
      },
      {
        id: 102, code: 102, web_name: 'SafeLaneSniper', team_id: 1, team: 'ARS', element_type: 3, pos: 'MID',
        team_att_h: 1.18, team_att_a: 1.12, price: 6.5, selected_by_percent: 3.2, ep_next: 5.4,
        form: 4.9, points_per_game: 4.7, minutes: 1350, starts: 15, expected_goals: 4.8, expected_assists: 4.1,
        penalties_order: null, status: 'a',
      },
      {
        id: 103, code: 103, web_name: 'ColdTwoPtFiller', team_id: 2, team: 'IPS', element_type: 2, pos: 'DEF',
        team_att_h: 0.86, team_att_a: 0.82, price: 4.0, selected_by_percent: 0.2, ep_next: 1.8,
        form: 1.8, points_per_game: 1.9, minutes: 1400, starts: 16, expected_goals: 0.2, expected_assists: 0.3,
        penalties_order: null, status: 'a',
      },
      ...bgFpl,
    ],
  };
  const wsProfile = {
    league_baseline: {
      open_play: { shots_by_lane: { 左路: 2.0, 中路: 5.0, 右路: 2.0 }, kp_by_lane: { 左路: 2.2, 中路: 2.0, 右路: 2.2 }, shots_pm: 9.0, sot_pm: 3.3, goals_pm: 1.1, sot_rate: 0.35, goal_per_shot: 0.11 },
      set_piece: { shots_pm: 3.2, goals_pm: 0.3, goal_per_shot: 0.09 },
    },
    teams: {
      ARS: {
        attack: { open_play: { shots_pm: 12.5, sot_pm: 4.8, goals_pm: 1.8, shots_by_lane_pm: { 左路: 2.5, 中路: 5.0, 右路: 5.0 }, kp_by_lane_pm: { 左路: 2.0, 中路: 2.5, 右路: 4.8 } }, set_piece: { shots_pm: 4.2, goals_pm: 0.5 } },
        defense: { open_play: { shots_pm: 6.5, sot_pm: 2.1, goals_pm: 0.6, shots_by_lane_pm: { 左路: 1.5, 中路: 3.5, 右路: 1.5 }, kp_by_lane_pm: { 左路: 1.4, 中路: 1.5, 右路: 1.4 } }, set_piece: { shots_pm: 2.2, goals_pm: 0.15 } },
      },
      IPS: {
        attack: { open_play: { shots_pm: 6.8, sot_pm: 2.2, goals_pm: 0.7, shots_by_lane_pm: { 左路: 2.0, 中路: 3.0, 右路: 1.8 }, kp_by_lane_pm: { 左路: 1.5, 中路: 1.4, 右路: 1.5 } }, set_piece: { shots_pm: 2.4, goals_pm: 0.2 } },
        defense: { open_play: { shots_pm: 13.8, sot_pm: 5.2, goals_pm: 1.9, shots_by_lane_pm: { 左路: 4.9, 中路: 5.4, 右路: 3.5 }, kp_by_lane_pm: { 左路: 4.6, 中路: 2.8, 右路: 2.4 } }, set_piece: { shots_pm: 4.4, goals_pm: 0.5 } },
      },
    },
    players: {
      '101': { window_matches: 6, primary_lane: '中路', open_play: { shots: 18, on_target: 8, shots_by_lane: { 左路: 2, 中路: 12, 右路: 4 }, kp: 12, kp_by_lane: { 左路: 2, 中路: 6, 右路: 4 } }, set_piece: { shots: 3, kp: 4 } },
      '102': { window_matches: 6, primary_lane: '右路', tactical_tag: '右路走廊核(22攻)', open_play: { shots: 13, on_target: 6, shots_by_lane: { 左路: 1, 中路: 2, 右路: 10 }, kp: 12, kp_by_lane: { 左路: 0, 中路: 2, 右路: 10 } }, set_piece: { shots: 1, kp: 2 } },
    },
  };
  // 5 chalk-loving opponents pile onto ChalkPileupStar (#101)
  const chalkOpps = Array.from({ length: 5 }, (_, i) => ({
    memberId: `ck${i}`,
    name: `ChalkFan${i}`,
    isInActiveLeague: true,
    hasSamples: true,
    picksCount: 20,
    zoneShares: { ultraCold: 0.05, low: 0.05, mid: 0.15, chalk: 0.75 },
    posBreakdownPct: { GKP: 0, DEF: 10, MID: 75, FWD: 15 },
  }));

  const evRes = evaluateRoundAllStrategies({
    round,
    fplData,
    oddsData: { byGw: {} },
    wsProfile,
    groupSizeK: 6,
    opponentProfiles: chalkOpps,
  });

  const s1Match = evRes.strategies.balanced_v1.matchPicks[0];
  const byId = Object.fromEntries(s1Match.allCandidates.map(c => [c.id, c]));
  // Smooth p10 haul rate monotonically reflects attacking xP + lane exploit (>20% vs <5% for 2-pt defender)
  assert.ok(byId[101].haul10Pct > byId[102].haul10Pct && byId[102].haul10Pct > 15, 'SafeLaneSniper has strong p10 haul rate');
  assert.ok(byId[103].haul10Pct < 6, 'ColdTwoPtFiller has very low p10 haul rate');
  // Anti-collision first + high safe xP: SafeLaneSniper (#102) beats BOTH 5-person chalk pileup (#101) AND 2-pt cold filler (#103)!
  assert.equal(s1Match.pick.id, 102);
});



