import { buildDashboardPayload } from '../src/server.mjs';

async function main() {
  console.log('[sync] 正在拉取 FPL 官方数据、Elevenify/赔率、WhoScored 最新窗口与 Chosen 1 双联赛赛程...');
  const dash = await buildDashboardPayload({ forceRefresh: true });
  console.log(
    `[sync] 完成！当前目标轮次: GW${dash.activeRound.event} (${dash.activeRound.id}) · 场次: ${dash.activeRound.fixtureCount}`
  );
  console.log(
    `[sync] 数据源状态: FPL=${dash.sources.fpl.playerCount}人 | Elevenify=${dash.sources.oddsElevenify.hasElevenifyThisGw} | 赔率=${dash.sources.oddsElevenify.hasLiveOddsThisGw} | WhoScored=${dash.sources.whoscored.roundWindow}(${dash.sources.whoscored.matchedPlayers}人)`
  );

  for (const lg of dash.joinedLeagues || []) {
    const bundle = dash.leagueBundles?.[String(lg.id)];
    if (!bundle) continue;
    console.log(`\n==================== 联赛 [${lg.name}] (K=${bundle.group.effectiveK}) ====================`);
    console.log(`  主推方案: [${bundle.activeStrategy.code}] ${bundle.activeStrategy.name} -> 总 EV = ${bundle.activeStrategy.summary.totalEv} 分 (平均独选率 ${bundle.activeStrategy.summary.avgSurvivalPct}%)`);
    for (const mp of bundle.activeStrategy.matchPicks) {
      const p = mp.pick;
      console.log(`    ${mp.homeTeam.abbr} vs ${mp.awayTeam.abbr} -> ${p.name} (${p.teamAbbr}/${p.pos}, own=${p.ownership}%, surv=${p.survivalPct}%, E[X]=${p.expectedOwnPts}, +pool=${p.expectedPoolShare}, EV=${p.ev})`);
    }
    if (bundle.whatIf.totalRoundsScored > 0) {
      console.log(`  历史已结算 ${bundle.whatIf.totalRoundsScored} 轮 What-If 榜单:`);
      for (const row of bundle.whatIf.leaderboard) {
        console.log(`    - [${row.code}] ${row.name}: 累计 ${row.totalPoints} 分 | 场均后悔 Loss ${row.avgRegretLoss} 分 | 第一 ${row.firstPlaceCount} 次 | 独选率 ${row.uniqueRatePct}%`);
      }
    }
  }
}

main().catch(err => {
  console.error('[sync] 失败:', err);
  process.exit(1);
});
