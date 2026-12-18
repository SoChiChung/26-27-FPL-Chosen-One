# 前端极简接入 Handoff：v3.0 对手 Top-3 概率预测与赛后命中率复盘

> **目标原则：极简克制**——不重做页面布局，只需把后端已经算好的 `opponentForecasts` 与 `forecastAudit` 数据，以 **2 个轻量模块** 接到现有界面中即可。后端 API、落盘账本和自动迭代校准均已 100% 就绪。

---

## 一、后端已就绪的数据契约（无需改后端）

### 1. 接口来源（二选一，字段完全一致）
- **主仪表盘接口**：`GET /api/dashboard` 中，每个联赛数据包 `data.leagueBundles[leagueId]` 已自带：
  - `bundle.opponentForecasts`：本轮每场比赛中，**每位具名对手的 Top-3 预测概率** + **本场撞车雷达**
  - `bundle.forecastAudit`：历史已结算轮次的 **Top-1 / Top-3 / Top-5 命中率复盘、单名对手成绩单与自动迭代校准参数**
- **独立轻量接口**：`GET /api/opponent-forecasts?league=1&round=2026-16`

### 2. 核心 JSON 结构速览

#### A. 本轮对手 Top-3 预测（`bundle.opponentForecasts[]`）
```json
{
  "fixtureId": 151,
  "matchLabel": "BRE vs NEW",
  "archetype": "B",
  "forecastRadar": {
    "namedOpponentCount": 11,
    "mostTargetedPlayers": [
      {
        "playerId": 453,
        "name": "Barnes",
        "teamAbbr": "NEW",
        "pos": "MID",
        "ownership": 25.2,
        "top3Mentions": 5,
        "top3TargetedBy": ["ALEX(#1 18.4%)", "lowlikkee3(#1 16.2%)"],
        "expectedOppCount": 1.72,
        "collideProbPct": 51.3
      }
    ],
    "zeroTargetSafePicks": [
      { "playerId": 92, "name": "Kelleher", "teamAbbr": "BRE", "pos": "GKP", "ownership": 6.5, "survivalPct": 77.2 }
    ]
  },
  "opponents": [
    {
      "memberId": "...",
      "name": "Pluto",
      "styleTag": "中温实力派",
      "posTag": "偏爱中场 (70%)",
      "sampleWeight": 0.56,
      "top3CoveragePct": 34.2,
      "otherTailPct": 65.8,
      "top3": [
        {
          "rank": 1,
          "playerId": 108,
          "name": "Schade",
          "teamAbbr": "BRE",
          "pos": "MID",
          "ownership": 4.2,
          "probPct": 13.5,
          "top3SharePct": 39.5,
          "reasons": ["契合中温区间", "命中中场癖好(70%)", "铁打主力"]
        }
      ]
    }
  ]
}
```

#### B. 赛后命中率复盘与迭代校准（`bundle.forecastAudit`）
```json
{
  "cumulative": {
    "roundsAudited": 1,
    "evaluated": 70,
    "top1HitRatePct": 12.9,
    "top3HitRatePct": 30.0,
    "expectedTop3CoveragePct": 32.1,
    "calibrationGapPct": -2.1,
    "top5HitRatePct": 38.6,
    "avgNll": 3.81,
    "avgBrier": 0.934,
    "collisionRecallPct": 62.5
  },
  "calibration": {
    "temperature": 0.99,
    "subBoost": 0.55,
    "logOwnGain": 0.14,
    "iterationNotes": ["累计复盘 ..."]
  },
  "rounds": [
    {
      "roundId": "2026-15",
      "mode": "leave_one_out_backtest",
      "audit": {
        "overall": { "...": "..." },
        "byOpponent": [
          {
            "name": "Eva",
            "evaluated": 10,
            "top1Hits": 2,
            "top3Hits": 4,
            "top3HitRatePct": 40.0,
            "posHitRatePct": 70.0,
            "zoneHitRatePct": 60.0,
            "avgBrier": 0.91,
            "iterationAdvice": "风格极其稳定，下轮提高个体温度 τ",
            "matchComparisons": [
              {
                "matchLabel": "BRE vs NEW",
                "predictedTop3": [{ "rank": 1, "name": "...", "probPct": 14.2 }],
                "actualPick": { "name": "...", "pos": "MID", "ownership": 0.5, "collided": false },
                "actualPredRank": 2,
                "hitStatus": "HIT_2",
                "missReason": null
              }
            ]
          }
        ]
      }
    }
  ]
}
```

#### C. 候选球员新增字段（`mp.pick` 与 `mp.allCandidates[]`）
- `top3Mentions`：`number`（有多少位具名对手的 Top-3 预测包含此球员）
- `top3TargetedBy`：`string[]`（例如 `["Pluto(#1 14.2%)", "ALEX(#2 11.5%)"]`）
- `expectedOppCount`：`number`（所有对手选此人的精确概率和 $\sum P_m(i)$）

---

## 二、极简前端只需改 2 处（预计 <120 行代码）

### 改动 1：单场详情弹窗（`openFixtureDetailModal`）增加「本场对手 Top-3 预测」折叠/表格块
- **位置**：`public/app.js` 的 `openFixtureDetailModal(fixtureId)` 内（点击任意推荐球员卡片打开的弹窗）。
- **极简展示**：
  1. 顶部一行 **撞车雷达条**：渲染 `forecastRadar.mostTargetedPlayers.slice(0, 3)`（例：`预计扎堆：Barnes (5人Top3 · 撞51%)`）和 `pick.top3Mentions === 0 ? '✓ 0 位对手 Top-3 指向我方选人' : '⚠ 有对手 Top-3 重叠'`。
  2. 一张极简 4 列表格（来自 `mp.opponentForecasts`）：
     | 对手 | 风格 | Top-3 预测（绝对概率%） | Top-3 覆盖 |
     | :--- | :--- | :--- | :---: |
     | `Pluto` | 中温实力派 | `#1 xxx (14%)` · `#2 yyy (11%)` · `#3 zzz (9%)` | `34%` |
  3. 不需要做复杂图表，直接纯文字 pill 即可。

### 改动 2：What-If 回测区下方（或侧栏对手画像顶部）增加「对手预测命中率复盘」摘要条 + 展开对比
- **位置**：`public/index.html` 的 `#whatif-round-details` 下方，新增 `<div id="forecast-audit-panel"></div>`。
- **极简展示**：
  1. **顶部 4 个 KPI 胶囊**（来自 `bundle.forecastAudit.cumulative`）：
     - `Top-1 命中率`（`top1HitRatePct%`）
     - `Top-3 命中率`（`top3HitRatePct%`，括号注明 `预测概率 expectedTop3CoveragePct%`）
     - `撞车热点召回`（`collisionRecallPct%`）
     - `Brier / NLL`（`${avgBrier} / ${avgNll}`）
  2. **自动迭代说明行**：直接展示 `calibration.iterationNotes` 文本。
  3. **单名对手复盘表**（取最近一轮已结算 `audit.byOpponent`）：
     - 列：`对手` | `Top-3 命中` | `位置准 / 区间准` | `下轮迭代建议`
     - 点击某位对手行，用原生 `<details><summary>` 展开 10 场逐场对照（`预测 Top-3` vs `实际选人` + 绿标 `HIT_1/2/3` 或灰标 `MISS + missReason`）。

---

## 三、开发约束提醒
- 复用现有 CSS 变量（`--bg`, `--surface`, `--text`, `--accent`, `--border`），确保深青/酒红/奶油黄等主题切换自动适配，不写死颜色。
- 无历史复盘数据（`!forecastAudit?.cumulative`）时显示一句占位提示即可，避免空报错。
- 若需顺手在候选池表格增加微提示：只需在 `top3Mentions === 0` 时加个极小绿点或在 `top3Mentions >= 2` 时标 `⚠ ${top3Mentions}人Top3`，无需新增列。
