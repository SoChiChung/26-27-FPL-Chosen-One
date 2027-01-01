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

    // 1. Print Opponent Forecast Hit-Rate Audit & Iterative Calibration
    const fa = bundle.forecastAudit;
    if (fa?.cumulative) {
      const c = fa.cumulative;
      console.log(
        `  [对手 Top-3 预测复盘] 累计 ${c.roundsAudited} 轮 (${c.evaluated} 条对手选人): Top-1=${c.top1HitRatePct}% | Top-3=${c.top3HitRatePct}% (预测覆盖=${c.expectedTop3CoveragePct}%, 偏差=${c.calibrationGapPct >= 0 ? '+' : ''}${c.calibrationGapPct}%) | Top-5=${c.top5HitRatePct}% | NLL=${c.avgNll} | Brier=${c.avgBrier} | 撞车热点召回=${c.collisionRecallPct}%`
      );
      if (fa.calibration?.iterationNotes?.length) {
        for (const note of fa.calibration.iterationNotes) {
          console.log(`    ↳ 迭代校准: ${note}`);
        }
      }
      const latestAudited = [...(fa.rounds || [])].reverse().find(r => r.audit?.byOpponent?.length);
      if (latestAudited) {
        console.log(`    ↳ ${latestAudited.roundId} 单名对手命中榜 (前 5):`);
        for (const o of latestAudited.audit.byOpponent.slice(0, 5)) {
          console.log(
            `       • ${o.name}: Top-3 命中 ${o.top3Hits}/${o.evaluated} (${o.top3HitRatePct}%) | Top-1=${o.top1Hits} | 位置准=${o.posHitRatePct}% | 区间准=${o.zoneHitRatePct}% | Brier=${o.avgBrier} → ${o.iterationAdvice}`
          );
        }
      }
    }

    // 2. Print Sample GW16 Opponent Top-3 Predictions + Optimal Mathematical Counter-Pick
    console.log(
      `  主推方案: [${bundle.activeStrategy.code}] ${bundle.activeStrategy.name} -> 总 EV = ${bundle.activeStrategy.summary.totalEv} 分 (平均独选率 ${bundle.activeStrategy.summary.avgSurvivalPct}%)`
    );
    for (const mp of bundle.activeStrategy.matchPicks) {
      const p = mp.pick;
      const topHot = (mp.forecastRadar?.mostTargetedPlayers || [])
        .slice(0, 2)
        .map(h => `${h.name}(${h.top3Mentions}人Top3/撞${h.collideProbPct}%)`)
        .join(', ');
      console.log(
        `    ${mp.homeTeam.abbr} vs ${mp.awayTeam.abbr} -> ${p.name} (${p.teamAbbr}/${p.pos}, own=${p.ownership}%, ${p.top3Mentions}人Top3指向, surv=${p.survivalPct}%, E[X]=${p.expectedOwnPts}, p10=${p.haul10Pct}%, +pool=${p.expectedPoolShare}, EV=${p.ev}) | 预测对手扎堆: ${topHot || '分散'}`
      );
    }

    // Print full per-opponent Top-3 preview for first 2 fixtures in 南极组
    if (!lg.isBrawl && bundle.opponentForecasts?.length) {
      console.log(`  [GW${dash.activeRound.event} 对手 Top-3 概率预测样本 · 前 2 场]:`);
      for (const fxF of bundle.opponentForecasts.slice(0, 2)) {
        console.log(`    ▶ ${fxF.matchLabel} (已预测 ${fxF.opponents.length} 位具名对手):`);
        for (const opp of fxF.opponents.slice(0, 6)) {
          const t3 = opp.top3.map(x => `#${x.rank} ${x.name}(${x.pos}/${x.ownership}% ${x.probPct}%)`).join(' | ');
          console.log(`       - ${opp.name} [${opp.styleTag}]: ${t3}  (Top3覆盖 ${opp.top3CoveragePct}%)`);
        }
      }
    }

    if (bundle.whatIf.totalRoundsScored > 0) {
      console.log(`  历史已结算 ${bundle.whatIf.totalRoundsScored} 轮 What-If 榜单:`);
      for (const row of bundle.whatIf.leaderboard) {
        console.log(
          `    - [${row.code}] ${row.name}: 累计 ${row.totalPoints} 分 | 场均后悔 Loss ${row.avgRegretLoss} 分 | 第一 ${row.firstPlaceCount} 次 | 独选率 ${row.uniqueRatePct}%`
        );
      }
    }

    if (bundle.branchTracker?.leaderboard?.length) {
      console.log(`  [4 大模型分支定向观察与历史回填 (${bundle.branchTracker.roundsTracked} 轮严格样本外)]:`);
      for (const br of bundle.branchTracker.leaderboard) {
        const pr = (br.perRound || []).map(x => `GW${x.event}:${x.simPoints ?? '-'}分(#${x.simRank ?? '-'})`).join(', ');
        console.log(
          `    - [${br.code}] ${br.name}${br.isLive ? ' [上线中]' : ''}: NLL=${br.avgNll} | Brier=${br.avgBrier} | Top3=${br.top3HitRatePct}% | 撞召回=${br.collisionRecallPct}% | 主推实战=${br.simPointsTotal}分 (独选${br.uniqueRatePct}%) [${pr}]`
        );
      }
    }
  }
}

main().catch(err => {
  console.error('[sync] 失败:', err);
  process.exit(1);
});
