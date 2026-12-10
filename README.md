# Chosen One 决策实验室 (`d:\code\chosen one`)

> **待更新需求池**：所有暂缓、后续汇总开发的功能点统一记录在 [docs/BACKLOG.md](docs/BACKLOG.md)（每次迭代更新前先核对）。

针对 [Chosen 1 (FPL Matchday)](https://levine-lai.github.io/fpl-data/fpl-matchday/) 少数派博弈规则构建的多源决策引擎、**5 套方案 2–3 个月持续 What-If 实验平台**与 **Vercel 一键加密同步看板**。

## 1. 数据源与核心博弈架构

* **完全剔除 `Market Value` 身价先验**：球员单场得分预测只由四个纯粹赛场/盘口特征加权合成：
  1. **FPL 统计模型 (`fpl`)**：FPL 官方爬取的近期 `form`、样本收缩场均分 `PPG`、俱乐部每 90 分钟 `xG/xA` 占比、点球/定位球顺位、`Bonus` 与防守贡献率、主客场与强防压制。
  2. **Elevenify 预测模型 (`elevenify`)**：来自 FPL Joe `supplementalProjections` 的全赛季 38 轮球队预期进球与零封概率。
  3. **市场博彩赔率 (`odds`)**：当轮开盘后的主客队期望进球 $\lambda$ 与零封隐含概率（未开盘远期轮次自动平滑回退至 Elevenify）。
  4. **WhoScored 三路攻防镜像 (`whoscored`)**：直接读取 `d:\code\whoscored\analysis\output\2026-2027\gw*\team_profile.json` 的近 6 轮左/中/右三路运动战射门、关键传球镜像错位与定位球专杀特征，并同步持久化到 `data/external/whoscored.json` 供 Vercel 云端零依赖读取。
* **核心估值公式**：
  $$EV_i = (1 - p_i)^{(K-1)\alpha} \cdot \min\Big(20,\; E[X_i] + E[B_{-i}]\Big)$$
  同时显式对 Chosen 1 独有的 **替补登场 $1.5\times$ 计分规则** 建模：$E[X_i] = h_i \cdot (p_{\text{start}} \cdot y_{90} + p_{\text{sub}} \cdot 1.5 \cdot y_{\text{sub}})$。

## 2. 并行 5 套 What-If 实验方案（持续 2–3 个月）

| 代号 | 方案名称 | 权重 (`FPL / Elv / 赔率 / WS`) | 防撞车 $\alpha$ | 核心假设 |
| :---: | :--- | :---: | :---: | :--- |
| **S1** | 均衡基准方案（默认主推） | `35% / 25% / 15% / 25%` | `1.00` | 四源均衡 + 标准中等小组博弈 |
| **S2** | Elevenify 与赔率主导 | `20% / 45% / 25% / 10%` | `1.08` | 重仓宏观零封与预期进球优势 |
| **S3** | WhoScored 三路专杀 | `20% / 15% / 10% / 55%` | `1.00` | 专抓大众视野盲区的三路错位与定位球空霸 |
| **S4** | 高存活食腐稳健流 | `25% / 30% / 20% / 25%` | `1.45` | 极高存活率，专吃焦点战大热撞车后的公共分池 |
| **S5** | 高上限攻击与 1.5x 奇兵 | `45% / 15% / 10% / 30%` | `0.78` | 侧重近期爆点攻击手与强队常规进攻替补 $1.5\times$ 上限 |

每轮截止前运行 `npm run sync` 或打开面板时，系统会自动把 **S1–S5** 的赛前推荐快照锁定到 `data/history/whatif-history.json`；比赛结算后按 Chosen 1 官方四分之一分制（含替补 $1.5\times$、撞车归零平分、20 分封顶）代入真实房间对手回测排名与得分。

## 3. 本地启动与同步

```bash
npm install
npm test          # 运行计分模拟器、0% Market Value 校验与时间锁加密单元测试
npm run sync      # 拉取最新 FPL / Elevenify / WhoScored / Chosen 1 数据并刷新快照
npm start         # 启动本地看板 http://127.0.0.1:4174
```

## 4. Vercel 部署配置

1. 将本目录推送到 GitHub 仓库并在 Vercel 导入（`vercel.json` 已配置静态资源 `public/` 与 Serverless 接口 `/api/*`）。
2. 在 Vercel 项目 **Environment Variables** 中配置：
   * `CHOSEN1_USERNAME`：你的 Chosen 1 登录账号
   * `CHOSEN1_PASSWORD`：你的 Chosen 1 登录密码
   * `CHOSEN1_WEB_SUBMIT_TOKEN`（可选）：网页点击「同步到 Chosen 1 账号」时的确认口令；若留空则点击弹窗确认即可直接提交（方便你的 Agent 自动上去点击确认同步）。
