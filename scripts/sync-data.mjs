import { buildDashboardPayload } from '../src/server.mjs';

async function main() {
  console.log('[sync] 正在拉取 FPL 官方数据、Elevenify/赔率、WhoScored 三路画像与 Chosen 1 最新赛程...');
  const dash = await buildDashboardPayload({ forceRefresh: true });
  console.log(
    `[sync] 完成！当前目标轮次: GW${dash.activeRound.event} (${dash.activeRound.id}) · 场次: ${dash.activeRound.fixtureCount}`
  );
  console.log(
    `[sync] 数据源状态: FPL=${dash.sources.fpl.playerCount}人 | Elevenify=${dash.sources.oddsElevenify.hasElevenifyThisGw} | 赔率=${dash.sources.oddsElevenify.hasLiveOddsThisGw} | WhoScored=${dash.sources.whoscored.roundWindow}(${dash.sources.whoscored.matchedPlayers}人)`
  );
  console.log('[sync] 本轮 5 套策略预期 EV 概览:');
  for (const s of Object.values(dash.allStrategies)) {
    console.log(
      `  - [${s.code}] ${s.name}: 预期总 EV = ${s.summary.totalEv} 分 (基础 xP=${s.summary.totalBaseXp}, 分池红利=+${s.summary.expectedCollisionGain}, 平均独选存活率=${s.summary.avgSurvivalPct}%)`
    );
  }
  if (dash.whatIf.totalRoundsScored > 0) {
    console.log(`[sync] 历史已回测 ${dash.whatIf.totalRoundsScored} 轮 What-If 积分榜:`);
    for (const row of dash.whatIf.leaderboard) {
      console.log(
        `  - [${row.code}] ${row.name}: 累计 ${row.totalPoints} 分 | 场均 ${row.avgPoints} 分 | 小组第一 ${row.firstPlaceCount} 次 | 独选命中率 ${row.uniqueRatePct}%`
      );
    }
  }
}

main().catch(err => {
  console.error('[sync] 失败:', err);
  process.exit(1);
});
