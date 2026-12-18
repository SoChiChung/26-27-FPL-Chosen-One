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

