import test from 'node:test';
import assert from 'node:assert/strict';
import {
  STRATEGY_IDS,
  evaluateRoundAllStrategies,
  simulateWhatIfOnSettledRound,
} from '../src/engine.mjs';
import {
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
  const aad = 'matchday-v1:u_123:2026-15';
  const draft = await encryptPrivateDraft(picks, keys.privateKey, aad);
  const opened = await decryptPrivateDraft(draft, keys.privateKey, aad);
  assert.deepEqual(opened, picks);

  const futureDeadline = Date.now() + 3600_000;
  const ct = await encryptTimelockSubmission(
    picks,
    { id: '2026-15', deadline: futureDeadline, releaseRound: 999_999_999 },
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

