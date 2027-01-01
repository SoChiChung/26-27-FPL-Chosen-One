import {
  renderPlayerShareCanvas,
  canvasToPngBlob,
  createZipBlob,
  sanitizeFilename,
  triggerBlobDownload,
} from '/share-card.js';
import { LegoProgressController } from '/lego-loader.js';

const $ = id => document.getElementById(id);
const legoLoader = new LegoProgressController($('lego-loading-canvas'), $('loading-status'));

const state = {
  dashboard: null,
  roundCache: new Map(), // roundId -> dashboard payload for instant round switching
  activeRoundId: null,
  activeLeagueId: null,
  activeSection: 'lineup', // lineup | forecasts | pool | review
  activeViewTab: 'recommended', // recommended | submitted | matrix
  selectedForecastFixtureId: null,
  oppStyleFilter: 'all', // all | cunning | strong_haul | weak_cold | chalk | mid | cold
  toyLayoutGrid: false,
  currentDetailOppName: null,
  shareCurrent: null, // { blob, url, filename, oppName }
  recPage: 0,
  top5Page: 0,
  top5FilterFixture: '',
  candidatePage: 1,
  candidateSort: { key: 'ev', dir: 'desc' },
  mustHaveIds: [],
  excludeIds: [],
  pendingPrefs: false,
  countdownTimer: null,
};

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function showToast(msg, ms = 3200) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(el._t);
  el._t = setTimeout(() => el.classList.remove('show'), ms);
}

function getActiveBundle() {
  const d = state.dashboard;
  if (!d) return null;
  return d.leagueBundles?.[String(state.activeLeagueId)] || d.leagueBundles?.[String(d.activeLeagueId)] || Object.values(d.leagueBundles || {})[0] || null;
}

window.__avatarFallback = function avatarFallback(img) {
  const code = img.dataset.code;
  const isHd = img.dataset.hd === '1';
  const step = Number(img.dataset.step || 0);
  const fallbacks = isHd
    ? [
        `https://resources.premierleague.com/premierleague25/photos/players/110x140/${code}.png`,
        `https://resources.premierleague.com/premierleague/photos/players/250x250/p${code}.png`,
        `https://resources.premierleague.com/premierleague/photos/players/110x140/p${code}.png`,
      ]
    : [
        `https://resources.premierleague.com/premierleague/photos/players/110x140/p${code}.png`,
        `https://resources.premierleague.com/premierleague25/photos/players/250x250/${code}.png`,
        `https://resources.premierleague.com/premierleague/photos/players/250x250/p${code}.png`,
      ];
  if (code && step < fallbacks.length) {
    img.dataset.step = String(step + 1);
    img.src = fallbacks[step];
    return;
  }
  const div = document.createElement('div');
  div.className = `${img.className} avatar-fallback`;
  div.textContent = img.dataset.initials || '?';
  img.replaceWith(div);
};

function playerAvatarHtml(player, cls = 'avatar', { hd = false } = {}) {
  const code = Number(player?.code);
  const initials = String(player?.name || '?').slice(0, 2).toUpperCase();
  if (!code || !Number.isFinite(code)) {
    return `<div class="${cls} avatar-fallback">${escapeHtml(initials)}</div>`;
  }
  const url = hd
    ? `https://resources.premierleague.com/premierleague25/photos/players/250x250/${code}.png`
    : `https://resources.premierleague.com/premierleague25/photos/players/110x140/${code}.png`;
  return `<img class="${cls}" src="${url}" data-code="${code}" data-hd="${hd ? '1' : '0'}" data-step="0" data-initials="${escapeHtml(initials)}" alt="${escapeHtml(player.name)}" loading="lazy" referrerpolicy="no-referrer" onerror="window.__avatarFallback(this)">`;
}

function formatDateShort(ms) {
  if (!ms) return '—';
  const d = new Date(Number(ms));
  if (Number.isNaN(d.getTime())) return '—';
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mi = String(d.getMinutes()).padStart(2, '0');
  return `${mm}/${dd} ${hh}:${mi}`;
}

function formatDateTimeFull(val) {
  if (!val) return '';
  const d = new Date(typeof val === 'number' ? val : String(val));
  if (Number.isNaN(d.getTime())) return '';
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mi = String(d.getMinutes()).padStart(2, '0');
  return `${yyyy}/${mm}/${dd} ${hh}:${mi}`;
}

/* ==================== DATA LOADING ==================== */
async function loadDashboard({ roundId = null, leagueId = null, refresh = false } = {}) {
  const targetKey = roundId || state.activeRoundId;
  if (!refresh && targetKey && state.roundCache.has(targetKey)) {
    const cached = state.roundCache.get(targetKey);
    setDashboardData(cached, leagueId ?? state.activeLeagueId ?? cached.activeLeagueId);
    return;
  }

  const isInitialLoad = !state.dashboard;
  const statusEl = $('loading-status');
  const retryBtn = $('loading-retry');
  if (statusEl) statusEl.classList.remove('is-error');
  if (retryBtn) retryBtn.classList.add('hidden');

  // For initial page load or forced refresh, show Lego progress immediately.
  // For round switching (especially settled post-DDL rounds served from frozen cache),
  // wait 180ms before showing the loader so fast cached switches feel instant!
  let loaderShown = false;
  let loaderDelayTimer = null;
  const showLoader = () => {
    if (loaderShown) return;
    loaderShown = true;
    $('loading-banner').classList.remove('hidden');
    $('app-content').classList.add('hidden');
    legoLoader.start();
  };

  if (isInitialLoad || refresh) {
    showLoader();
  } else {
    loaderDelayTimer = setTimeout(showLoader, 180);
  }

  try {
    const qs = new URLSearchParams();
    if (roundId) qs.set('round', roundId);
    if (leagueId != null) qs.set('league', String(leagueId));
    if (refresh) qs.set('refresh', '1');
    const res = await fetch(`/api/dashboard?${qs.toString()}`);
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    clearTimeout(loaderDelayTimer);
    if (refresh) state.roundCache.clear();
    if (data.activeRound?.id) {
      state.roundCache.set(data.activeRound.id, data);
    }
    if (loaderShown) {
      await legoLoader.finish();
    }
    setDashboardData(data, leagueId ?? data.activeLeagueId);
  } catch (err) {
    clearTimeout(loaderDelayTimer);
    if (!loaderShown) {
      $('loading-banner').classList.remove('hidden');
      $('app-content').classList.add('hidden');
    }
    legoLoader.fail(`加载失败：${err.message}`);
    if (statusEl) statusEl.classList.add('is-error');
    if (retryBtn) retryBtn.classList.remove('hidden');
  }
}

function setDashboardData(data, preferredLeagueId = null) {
  state.dashboard = data;
  state.activeRoundId = data.activeRound?.id || null;
  const targetLid =
    preferredLeagueId != null && data.leagueBundles?.[String(preferredLeagueId)]
      ? Number(preferredLeagueId)
      : Number(data.activeLeagueId || data.joinedLeagues?.[0]?.id || 1);
  state.activeLeagueId = targetLid;

  $('loading-banner').classList.add('hidden');
  $('app-content').classList.remove('hidden');

  renderTopChrome(data);
  renderActiveLeagueAll();
}

function switchLeagueInstant(leagueId) {
  if (!state.dashboard?.leagueBundles?.[String(leagueId)]) return;
  state.activeLeagueId = Number(leagueId);
  state.recPage = 0;
  state.top5Page = 0;
  state.candidatePage = 1;
  state.selectedForecastFixtureId = null;
  renderLeagueSwitcher(state.dashboard);
  renderActiveLeagueAll();
}

function switchSection(sectionId) {
  state.activeSection = sectionId;
  document.querySelectorAll('.swiss-nav-btn').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.section === sectionId);
  });
  ['lineup', 'forecasts', 'pool', 'review'].forEach(id => {
    $(`panel-${id}`).classList.toggle('hidden', id !== sectionId);
  });
}

/* ==================== TOP CHROME ==================== */
function renderTopChrome(data) {
  $('account-meta').textContent = `${data.account?.name || '—'} · GW${data.activeRound?.event || '—'}`;
  startDdlCountdown(data.activeRound?.deadline, data.activeRound?.isDeadlinePassed);
  renderLeagueSwitcher(data);
  renderRoundTabs(data);

  const src = data.sources || {};
  $('data-source-footer').textContent =
    `Market Value = 0% · FPL ${src.fpl?.playerCount || 0}人 · WhoScored ${src.whoscored?.roundWindow || '—'} · GW17+ 人数加权分池 & 无上限引擎`;
}

function renderLeagueSwitcher(data) {
  const leagues = data.joinedLeagues || [];
  $('league-switcher').innerHTML = leagues
    .map(lg => {
      const b = data.leagueBundles?.[String(lg.id)];
      const active = Number(lg.id) === Number(state.activeLeagueId);
      const synced = b?.submitted?.comparison?.isSynced;
      const stCode = b?.activeStrategy?.code || 'S1';
      return `
        <button type="button" class="league-tab ${active ? 'active' : ''}" data-league-id="${lg.id}">
          <span class="league-tab-dot ${synced ? 'is-synced' : ''}"></span>
          <span class="league-tab-name">${lg.isBrawl ? '⚔️' : '🐧'} ${escapeHtml(lg.name)}</span>
          <span class="league-tab-meta">K=${b?.group?.effectiveK || lg.memberCount} · ${escapeHtml(stCode)}</span>
        </button>
      `;
    })
    .join('');

  $('league-switcher').querySelectorAll('[data-league-id]').forEach(btn => {
    btn.addEventListener('click', () => switchLeagueInstant(Number(btn.dataset.leagueId)));
  });
}

function renderRoundTabs(data) {
  const rounds = (data.rounds || []).slice(-6);
  $('round-tabs').innerHTML = rounds
    .map(r => {
      const active = r.id === state.activeRoundId;
      return `<button type="button" class="round-tab ${active ? 'active' : ''}" data-round-id="${escapeHtml(r.id)}">GW${r.event}</button>`;
    })
    .join('');

  $('round-tabs').querySelectorAll('[data-round-id]').forEach(btn => {
    btn.addEventListener('click', () => loadDashboard({ roundId: btn.dataset.roundId, leagueId: state.activeLeagueId }));
  });
}

/* ==================== RENDER ACTIVE LEAGUE ==================== */
function renderActiveLeagueAll() {
  const data = state.dashboard;
  const bundle = getActiveBundle();
  if (!data || !bundle) return;

  state.mustHaveIds = [...(bundle.roundConstraints?.mustHaveIds || [])];
  state.excludeIds = [...(bundle.roundConstraints?.excludeIds || [])];
  state.pendingPrefs = false;
  $('pending-hint').classList.add('hidden');

  const oppCount = bundle.opponentForecasts?.[0]?.opponents?.length || Math.max(0, (bundle.group?.size || 1) - 1);
  $('nav-opp-count').textContent = `${oppCount}人`;

  renderTuningDrawer(bundle);
  renderLineupTab(data, bundle);
  renderForecastsTab(bundle);
  renderPoolTab(data, bundle);
  renderReviewTab(bundle);
}

/* ==================== 01 · LINEUP TAB ==================== */
function renderTuningDrawer(bundle) {
  const activeStrat = bundle.activeStrategy;
  const selectedMode = bundle.league?.selectedMode || bundle.activeStrategyId || 'balanced_v1';
  $('strategy-mode').value = [...$('strategy-mode').options].some(o => o.value === selectedMode)
    ? selectedMode
    : bundle.activeStrategyId;
  $('group-size-k').value = bundle.group?.effectiveK ?? 12;

  const w = selectedMode === 'custom' ? bundle.customStrategy?.weights || activeStrat.weights : activeStrat.weights;
  const alpha =
    selectedMode === 'custom'
      ? bundle.customStrategy?.antiCollisionAlpha ?? 1.25
      : activeStrat.antiCollisionAlpha ?? 1.25;
  $('anti-alpha').value = alpha;

  setWeightInputs('fpl', Math.round((w.fpl || 0) * 100));
  setWeightInputs('whoscored', Math.round((w.whoscored || 0) * 100));
  setWeightInputs('elevenify', Math.round((w.elevenify || 0) * 100));
  setWeightInputs('odds', Math.round((w.odds || 0) * 100));
  renderConstraintChips();
}

function setWeightInputs(key, val) {
  $(`w-${key}`).value = val;
  $(`w-${key}-num`).value = val;
  $(`w-${key}-pct`).textContent = `${val}%`;
}

function markPrefsPending(toCustom = false) {
  if (toCustom) $('strategy-mode').value = 'custom';
  state.pendingPrefs = true;
  $('pending-hint').classList.remove('hidden');
}

function getAllCandidatesMap() {
  const map = new Map();
  const strat = getActiveBundle()?.activeStrategy;
  for (const mp of strat?.matchPicks || []) {
    const label = `${mp.homeTeam.abbr} vs ${mp.awayTeam.abbr}`;
    for (const c of mp.allCandidates || mp.topCandidates || []) {
      map.set(c.id, { ...c, fixtureId: mp.fixtureId, matchLabel: label });
    }
  }
  return map;
}

function renderConstraintChips() {
  const pMap = getAllCandidatesMap();
  $('must-chips').innerHTML = state.mustHaveIds.length
    ? state.mustHaveIds
        .map(id => {
          const p = pMap.get(Number(id));
          return `<span class="chip">${escapeHtml(p ? `${p.name} (${p.teamAbbr})` : `#${id}`)}<button type="button" data-rm-must="${id}">×</button></span>`;
        })
        .join('')
    : '<small class="muted">无</small>';

  $('exclude-chips').innerHTML = state.excludeIds.length
    ? state.excludeIds
        .map(id => {
          const p = pMap.get(Number(id));
          return `<span class="chip is-exclude">${escapeHtml(p ? `${p.name} (${p.teamAbbr})` : `#${id}`)}<button type="button" data-rm-exc="${id}">×</button></span>`;
        })
        .join('')
    : '<small class="muted">无</small>';

  $('must-chips').querySelectorAll('[data-rm-must]').forEach(btn => {
    btn.addEventListener('click', () => {
      state.mustHaveIds = state.mustHaveIds.filter(x => x !== Number(btn.dataset.rmMust));
      renderConstraintChips();
      markPrefsPending(false);
    });
  });
  $('exclude-chips').querySelectorAll('[data-rm-exc]').forEach(btn => {
    btn.addEventListener('click', () => {
      state.excludeIds = state.excludeIds.filter(x => x !== Number(btn.dataset.rmExc));
      renderConstraintChips();
      markPrefsPending(false);
    });
  });
}

function renderLineupTab(data, bundle) {
  const strat = bundle.activeStrategy;
  const lgName = bundle.group?.name || '当前联赛';
  const subComp = bundle.submitted?.comparison || {};

  $('active-strat-code').textContent = `${lgName} · GW${bundle.activeRound.event} · [${strat.code}]`;
  $('active-strat-title').textContent = `${strat.name}`;
  $('active-strat-desc').textContent = strat.description;
  $('submitted-count-badge').textContent = `${subComp.submittedCount || 0}/${subComp.totalFixtures || 0}`;

  const isUncapped = Number(bundle.activeRound.event) >= 17;
  $('kpi-total-ev').textContent = `${strat.summary.totalEv.toFixed(1)}`;
  $('kpi-base-xp').textContent = `自身期望合计 ${strat.summary.totalBaseXp.toFixed(1)} 分 · ${isUncapped ? 'GW17+ 无单场上限' : '单场封顶 20'}`;
  $('kpi-survival').textContent = `${strat.summary.avgSurvivalPct.toFixed(1)}%`;
  $('kpi-group-k').textContent = `基于 ${lgName} K=${bundle.group?.effectiveK || 12} 人预测矩阵`;
  $('kpi-pool-gain').textContent = `+${strat.summary.expectedCollisionGain.toFixed(1)}`;

  const ddlPassed = bundle.activeRound.isDeadlinePassed;
  $('submit-lineup').disabled = ddlPassed;
  $('quick-sync-top').disabled = ddlPassed;

  const banner = $('sync-diff-banner');
  banner.classList.remove('hidden');
  if (subComp.isSynced) {
    banner.className = 'sync-banner is-synced';
    banner.textContent = `✓ 【${lgName}】线上已提交选人与当前 [${strat.code}] 方案完全一致（${subComp.submittedCount}/${subComp.totalFixtures} 场）。`;
  } else if (subComp.submittedCount > 0) {
    banner.className = 'sync-banner';
    banner.textContent = `【${lgName}】账号已存 ${subComp.submittedCount} 场，与当前推荐有 ${subComp.diffs.length} 场差异；点击右上角可一键同步双联赛。`;
  } else {
    banner.className = 'sync-banner';
    banner.textContent = ddlPassed
      ? `【${lgName}】GW${bundle.activeRound.event} 已过截止时间。`
      : `【${lgName}】本轮尚未提交选人，可先切到「02 · 对手 Top-3 预测」核对每位对手概率，再一键同步双联赛。`;
  }

  renderRecommendedPage(bundle);
  renderSubmittedView(bundle);
  renderMatrixView(bundle);
  switchLineupSubtab(state.activeViewTab);
}

function renderRecommendedPage(bundle) {
  const picks = bundle.activeStrategy?.matchPicks || [];
  const pageSize = 5;
  const totalPages = Math.max(1, Math.ceil(picks.length / pageSize));
  state.recPage = ((state.recPage % totalPages) + totalPages) % totalPages;
  const start = state.recPage * pageSize;
  const slice = picks.slice(start, start + pageSize);

  $('rec-page-label').textContent = `第 ${state.recPage + 1} / ${totalPages} 页`;
  $('rec-dots').innerHTML = Array.from({ length: totalPages }, (_, i) =>
    `<button type="button" class="dot ${i === state.recPage ? 'active' : ''}" data-rec-dot="${i}"></button>`
  ).join('');
  $('rec-dots').querySelectorAll('[data-rec-dot]').forEach(btn => {
    btn.addEventListener('click', () => {
      state.recPage = Number(btn.dataset.recDot);
      renderRecommendedPage(bundle);
    });
  });

  const evNum = Number(bundle.activeRound?.event || 17);
  const poolLabel = evNum >= 17 ? '加权池' : evNum === 16 ? '全额池' : '撞车池';

  $('rec-cards-grid').innerHTML = slice
    .map(mp => {
      const p = mp.pick;
      const top3Badge =
        p.top3Mentions === 0
          ? '<span class="tag-safe">0人Top3</span>'
          : `<span class="tag-warn">${p.top3Mentions}人Top3</span>`;
      return `
        <article class="rec-card" data-open-fx="${mp.fixtureId}">
          <div class="rec-card-top">
            <span>${escapeHtml(mp.homeTeam.abbr)} vs ${escapeHtml(mp.awayTeam.abbr)}</span>
            ${top3Badge}
          </div>
          <div class="rec-card-hero">
            ${playerAvatarHtml(p, 'avatar')}
            <div>
              <div class="rec-name">${escapeHtml(p.name)}</div>
              <div class="rec-sub">${escapeHtml(p.teamAbbr)} · ${escapeHtml(p.pos)} · ${p.ownership}%${p.haul10Pct != null ? ` · 十分率 ${p.haul10Pct}%` : ''}</div>
            </div>
          </div>
          <div class="rec-metrics">
            <div class="rec-metric is-ev"><small>综合 EV</small><b>${p.ev.toFixed(2)}</b></div>
            <div class="rec-metric is-surv"><small>独选存活</small><b>${p.survivalPct}%</b></div>
            <div class="rec-metric"><small>预计 FPL</small><b>${p.expectedOwnPts.toFixed(1)}</b></div>
            <div class="rec-metric"><small>${poolLabel}</small><b>+${p.expectedPoolShare.toFixed(1)}</b></div>
          </div>
          <div class="rec-foot">
            <span>备选：${escapeHtml(mp.backup?.name || '—')}</span>
            <span>详情 →</span>
          </div>
        </article>
      `;
    })
    .join('');

  $('rec-cards-grid').querySelectorAll('[data-open-fx]').forEach(el => {
    el.addEventListener('click', () => openFixtureDetailModal(Number(el.dataset.openFx)));
  });
}

function renderSubmittedView(bundle) {
  const rows = bundle.submitted?.matchPicks || [];
  $('picks-view-submitted').innerHTML = rows
    .map(r => {
      const p = r.pickedPlayer;
      return `
        <div class="submitted-row">
          <b>${escapeHtml(r.homeTeam.abbr)} vs ${escapeHtml(r.awayTeam.abbr)}</b>
          <span>${p ? `<b>${escapeHtml(p.name)}</b> <small class="muted">(${escapeHtml(p.teamAbbr)}/${escapeHtml(p.pos)} · ${p.ownership}%)</small>` : '<span class="muted">未提交</span>'}</span>
        </div>
      `;
    })
    .join('');
}

function renderMatrixView(bundle) {
  const sids = ['balanced_v1', 'pool_scavenger', 'whoscored_lane', 'blindspot_sniper', 'ceiling_supersub'];
  const strats = sids.map(id => bundle.allStrategies?.[id]).filter(Boolean);
  const fixtures = strats[0]?.matchPicks || [];

  const head = strats
    .map(s => `<th>[${escapeHtml(s.code)}] ${escapeHtml(s.name)}<br><small class="muted">${s.summary.totalEv.toFixed(1)} EV</small></th>`)
    .join('');

  const body = fixtures
    .map(
      (fx, idx) => `
      <tr>
        <td><b>${escapeHtml(fx.homeTeam.abbr)} vs ${escapeHtml(fx.awayTeam.abbr)}</b></td>
        ${strats
          .map(s => {
            const p = s.matchPicks[idx]?.pick;
            return `<td><b>${escapeHtml(p?.name || '—')}</b><br><small class="muted">${p ? `${p.ownership}% · EV ${p.ev.toFixed(1)}` : ''}</small></td>`;
          })
          .join('')}
      </tr>
    `
    )
    .join('');

  $('picks-view-matrix').innerHTML = `
    <table class="swiss-table">
      <thead><tr><th>场次</th>${head}</tr></thead>
      <tbody>${body}</tbody>
    </table>
  `;
}

function switchLineupSubtab(tab) {
  state.activeViewTab = tab;
  document.querySelectorAll('.subtab').forEach(b => b.classList.toggle('active', b.dataset.tab === tab));
  $('picks-view-recommended').classList.toggle('hidden', tab !== 'recommended');
  $('picks-view-submitted').classList.toggle('hidden', tab !== 'submitted');
  $('picks-view-matrix').classList.toggle('hidden', tab !== 'matrix');
  $('rec-carousel-controls').classList.toggle('hidden', tab !== 'recommended');
}

/* ==================== 02 · FIXTURE RADAR + PLAYER 10-MATCH ACCORDION ==================== */
function shortDisplayName(name = '') {
  const s = String(name || '');
  return s.includes('@') ? s.split('@')[0] : s;
}

function lookupPlayerNumberMeta(bundle, rawName = '', fallbackIdx = 0) {
  const key = String(rawName || '').toLowerCase();
  const st = (bundle?.standings || []).find(s => String(s.name).toLowerCase() === key);
  const prof = (bundle?.opponents?.profiles || []).find(p => String(p.name).toLowerCase() === key);
  const rank = st?.pos ?? prof?.standingRank ?? null;
  const code =
    st?.playerCode ||
    prof?.playerCode ||
    (rank != null ? `P${String(rank).padStart(2, '0')}` : `P${String(fallbackIdx + 1).padStart(2, '0')}`);
  const points = st?.points ?? prof?.standingPoints ?? null;
  return { code, rank, points, displayName: shortDisplayName(rawName) };
}

function matchesOpponentFilter(opp, prof, filterKey) {
  if (!filterKey || filterKey === 'all') return true;
  if (filterKey === 'cunning') {
    const cg = prof?.cunningGroup || opp?.cunningGroup || 'adaptive';
    return cg === 'cunning';
  }
  if (filterKey === 'strong_haul' || filterKey === 'weak_cold') {
    const swg = prof?.strongWeakGroup || opp?.strongWeakGroup || 'balanced';
    return swg === filterKey;
  }
  const s = String(opp?.styleTag || prof?.styleTag || '');
  if (filterKey === 'chalk') return s.includes('高热');
  if (filterKey === 'mid') return s.includes('中温');
  return !s.includes('高热') && !s.includes('中温');
}

function buildOpponent10MatchMap(bundle) {
  // Pivot (10 fixtures × M opponents) -> Map<oppKeyLower, { meta, matches: [{ fixtureId, matchLabel, top3, top3CoveragePct }] }>
  const byOpp = new Map();
  for (const fx of bundle.opponentForecasts || []) {
    for (const o of fx.opponents || []) {
      const k = String(o.name).toLowerCase();
      let rec = byOpp.get(k);
      if (!rec) {
        rec = {
          memberId: o.memberId,
          name: o.name,
          playerCode: o.playerCode || null,
          standingRank: o.standingRank || null,
          styleTag: o.styleTag,
          posTag: o.posTag,
          strongWeakTag: o.strongWeakTag || null,
          strongWeakGroup: o.strongWeakGroup || null,
          cunningTag: o.cunningTag || null,
          cunningGroup: o.cunningGroup || null,
          sampleWeight: o.sampleWeight,
          matches: [],
        };
        byOpp.set(k, rec);
      }
      rec.matches.push({
        fixtureId: fx.fixtureId,
        matchLabel: fx.matchLabel,
        revealed: Boolean(fx.revealed),
        top3: o.top3 || [],
        top3CoveragePct: o.top3CoveragePct || 0,
        actualPick: o.actualPick || null,
      });
    }
  }
  return byOpp;
}

function buildOpponentPersonaPoster(opp, prof) {
  const cunGroup = prof?.cunningGroup || opp?.cunningGroup || 'adaptive';
  const swGroup = prof?.strongWeakGroup || opp?.strongWeakGroup || 'balanced';
  const styleRaw = String(opp?.styleTag || prof?.styleTag || '社区双峰先验');
  const posTag = prof?.posTag || opp?.posTag || '位置均衡';
  const avgOwn = prof?.avgOwnershipPct != null ? `均持 ${prof.avgOwnershipPct}%` : '样本采集中';
  const collRate = prof?.collisionRatePct != null ? `撞车率 ${prof.collisionRatePct}%` : '';
  const trend = prof?.trendTag || prof?.timingTag || prof?.priceTag || '策略稳定';

  let category = '中温实力';
  let tintClass = 'tint-lavender';
  let bgClass = 'bg-editorial';
  let pillClass = 'pill-purple';
  let slogan = '中温实力，稳健吃分';

  if (cunGroup === 'cunning') {
    category = '狡诈变招';
    tintClass = 'tint-pink';
    bgClass = 'bg-pink-pop';
    pillClass = 'pill-pink';
    slogan = '撞痛就变招，专偷次热盲区';
  } else if (swGroup === 'strong_haul') {
    category = '强队暴分';
    tintClass = 'tint-ice';
    bgClass = 'bg-ice-wave';
    pillClass = 'pill-cyan';
    slogan = '重仓豪门，专吃强队暴分';
  } else if (swGroup === 'weak_cold') {
    category = '弱队博冷';
    tintClass = 'tint-mint';
    bgClass = 'bg-mint-grid';
    pillClass = '';
    slogan = '反买豪门，弱旅低负博冷';
  } else if (styleRaw.includes('高热')) {
    category = '高热追星';
    tintClass = 'tint-butter';
    bgClass = 'bg-stripes';
    pillClass = 'pill-amber';
    slogan = '顶流球星，稳字当头';
  } else if (!styleRaw.includes('中温')) {
    category = '极寒狙击';
    tintClass = 'tint-mint';
    bgClass = 'bg-mint-grid';
    pillClass = '';
    slogan = '人多的地方，我绝不去';
  }

  const pillText = [avgOwn, posTag].filter(Boolean).join(' · ');
  const descParts = [
    styleRaw,
    prof?.strongWeakTag || opp?.strongWeakTag,
    prof?.cunningTag || opp?.cunningTag,
    posTag,
    collRate,
  ].filter(Boolean);
  const styleSummary = [...new Set(descParts)].slice(0, 4).join(' · ');

  return {
    category,
    tintClass,
    bgClass,
    pillClass,
    slogan,
    pillText,
    footText: trend,
    styleSummary,
  };
}

function updateToyCarouselArrows() {
  const track = $('opp-toy-track');
  const prevBtn = $('toy-prev');
  const nextBtn = $('toy-next');
  if (!track || !prevBtn || !nextBtn) return;
  const maxScroll = Math.max(0, track.scrollWidth - track.clientWidth - 2);
  prevBtn.disabled = track.scrollLeft <= 2;
  nextBtn.disabled = track.scrollLeft >= maxScroll;
}

function renderForecastsTab(bundle) {
  const list = bundle.opponentForecasts || [];
  const lgName = bundle.group?.name || '当前联赛';
  $('forecast-section-title').textContent = `GW${bundle.activeRound.event} · ${lgName} 对手预测巡礼`;
  $('forecast-league-pill').textContent = `${lgName} · ${list[0]?.opponents?.length || 0} 位对手`;

  if (!list.length) {
    $('forecast-fixture-pills').innerHTML = '';
    $('forecast-radar-banner').innerHTML = '<span class="muted">暂无本轮对手预测数据</span>';
    $('opp-toy-track').innerHTML = '';
    return;
  }

  // ---------- 02A · 10-Fixture Interactive Selector + Match Collision Radar ----------
  if (!list.some(f => Number(f.fixtureId) === Number(state.selectedForecastFixtureId))) {
    state.selectedForecastFixtureId = list[0].fixtureId;
  }

  $('forecast-fixture-pills').innerHTML = list
    .map(f => {
      const isActive = Number(f.fixtureId) === Number(state.selectedForecastFixtureId);
      const top1Hot = f.forecastRadar?.mostTargetedPlayers?.[0];
      const hotText = top1Hot
        ? `${top1Hot.name} · ${top1Hot.top3Mentions}人Top3 (${top1Hot.collideProbPct}%)`
        : '预测分散';
      return `
        <button type="button" class="fixture-pill ${isActive ? 'active' : ''}" data-fx-pill="${f.fixtureId}">
          <div class="fx-pill-top">
            <span>${escapeHtml(f.matchLabel)}</span>
            <small class="muted">${f.archetype || ''}类</small>
          </div>
          <div class="fx-pill-hot">${escapeHtml(hotText)}</div>
        </button>
      `;
    })
    .join('');

  $('forecast-fixture-pills').querySelectorAll('[data-fx-pill]').forEach(btn => {
    btn.addEventListener('click', () => {
      state.selectedForecastFixtureId = Number(btn.dataset.fxPill);
      renderForecastsTab(bundle);
    });
  });

  const fxForecast = list.find(f => Number(f.fixtureId) === Number(state.selectedForecastFixtureId)) || list[0];
  const myPicksByFx = new Map((bundle.activeStrategy?.matchPicks || []).map(m => [Number(m.fixtureId), m.pick]));
  const myPick = myPicksByFx.get(Number(fxForecast.fixtureId)) || null;
  const isRevealed = Boolean(fxForecast.revealed);
  const actCounts = fxForecast.actualCountsByPlayerId || {};

  const hotspots = (fxForecast.forecastRadar?.mostTargetedPlayers || [])
    .slice(0, 4)
    .map(h => {
      const whoBtns = (h.top3TargetedBy || [])
        .map(raw => {
          const [cleanName, rest] = String(raw).split('(#');
          const pMeta = lookupPlayerNumberMeta(bundle, cleanName);
          const chipLabel = `${pMeta.code}·${pMeta.displayName}${rest ? `(#${rest}` : ''}`;
          return `<button type="button" class="who-jump" data-open-opp-detail="${escapeHtml(cleanName)}" title="点击查看 ${escapeHtml(pMeta.code)} ${escapeHtml(cleanName)} 的本轮预测详情">${escapeHtml(chipLabel)}</button>`;
        })
        .join('');
      const realCnt = Number(actCounts[String(h.playerId)] || 0);
      const realCompareBadge = isRevealed
        ? realCnt >= 2
          ? `<span class="mark-ok">✓ 真实撞车 ×${realCnt}</span>`
          : `<span class="mark-miss">✗ 未撞 (实选${realCnt}人)</span>`
        : '';
      return `
        <div class="hotspot-card ${isRevealed && realCnt >= 2 ? 'is-real-hit' : ''}">
          <div class="hotspot-head">
            <div class="hotspot-player-id">
              ${playerAvatarHtml(h, 'avatar avatar-xs')}
              <div><b>${escapeHtml(h.name)}</b> <small class="muted">${escapeHtml(h.pos)}/${h.ownership}%</small></div>
            </div>
            <span class="hotspot-collide">${h.top3Mentions}人Top3 · 撞${h.collideProbPct}%</span>
          </div>
          ${realCompareBadge ? `<div class="hotspot-real-row">${realCompareBadge}</div>` : ''}
          <div class="hotspot-who">${whoBtns || '<span>长尾概率累积</span>'}</div>
        </div>
      `;
    })
    .join('');

  const actualCollStripHtml = isRevealed
    ? `<div class="actual-coll-strip">
        <span class="eyebrow-inline">本场真实撞车对比</span>
        ${
          (fxForecast.actualCollisions || []).length
            ? fxForecast.actualCollisions
                .map(
                  ac =>
                    `<span class="actual-coll-pill">${playerAvatarHtml(ac, 'avatar avatar-xs')}<b>${escapeHtml(ac.name)}</b> <small>${ac.pos}/${ac.ownership}% · 实撞 ×${ac.count}人</small></span>`
                )
                .join('')
            : '<span class="muted" style="font-size:0.78rem">本场无人撞车</span>'
        }
      </div>`
    : '';

  const forecastTimeStr = formatDateTimeFull(fxForecast.forecastAt || state.dashboard?.generatedAt);
  const forecastModeLabel =
    fxForecast.forecastMode === 'live_locked'
      ? '赛前锁定'
      : fxForecast.forecastMode === 'leave_one_out_backtest'
        ? '历史回测'
        : '实时预测';

  $('forecast-radar-banner').innerHTML = `
    <div class="radar-col">
      <div class="radar-head-row">
        <span class="eyebrow" style="margin:0">PREDICTED COLLISION HOTSPOTS · ${escapeHtml(fxForecast.matchLabel)}${isRevealed ? '（DDL 后已自动拉取真实撞车对比）' : '（点击对手标签弹窗看 10 场预测）'}</span>
        ${forecastTimeStr ? `<span class="radar-time-badge">预测时间：${escapeHtml(forecastTimeStr)} · ${forecastModeLabel}</span>` : ''}
      </div>
      <div class="radar-hotspots">${hotspots || '<span class="muted">本场预测分散，无显著撞车热点</span>'}</div>
      ${actualCollStripHtml}
    </div>
    ${
      myPick
        ? `<div class="counter-pick-box">
            <span class="eyebrow" style="margin:0">我方数学反制解 [${escapeHtml(bundle.activeStrategy.code)}]</span>
            <div class="counter-pick-portrait">
              ${playerAvatarHtml(myPick, 'avatar avatar-portrait', { hd: true })}
              <div>
                <div class="counter-pick-name">${escapeHtml(myPick.name)}</div>
                <div class="counter-pick-meta">${escapeHtml(myPick.teamAbbr)} · ${escapeHtml(myPick.pos)} · 持有 ${myPick.ownership}%</div>
              </div>
            </div>
            <div class="counter-pick-stats">
              <div class="counter-pick-stat-row">
                ${myPick.top3Mentions === 0 ? '<span class="tag-safe">✓ 0 位对手 Top-3 指向</span>' : `<span class="tag-warn">⚠ ${myPick.top3Mentions} 位对手 Top-3 指向</span>`}
              </div>
              <div class="counter-pick-stat-row">
                <span class="trait-pill">存活 ${myPick.survivalPct}%</span>
                <span class="trait-pill">${Number(bundle.activeRound?.event || 17) >= 17 ? '加权池' : '撞车池'} +${myPick.expectedPoolShare.toFixed(1)}</span>
                <span class="trait-pill is-strong-haul">EV ${myPick.ev.toFixed(2)}</span>
              </div>
            </div>
          </div>`
        : ''
    }
  `;

  $('forecast-radar-banner').querySelectorAll('[data-open-opp-detail]').forEach(btn => {
    btn.addEventListener('click', () => openOpponentForecastDetailModal(btn.dataset.openOppDetail));
  });

  // ---------- 02B · Bilibili "百万爆款 TOY" Opponent Prediction Cards ----------
  const opp10Map = buildOpponent10MatchMap(bundle);
  const profileByName = new Map((bundle.opponents?.profiles || []).map(p => [String(p.name).toLowerCase(), p]));

  const allOpps = [...opp10Map.values()].sort((a, b) => {
    const ma = lookupPlayerNumberMeta(bundle, a.name, 99);
    const mb = lookupPlayerNumberMeta(bundle, b.name, 99);
    return (ma.rank ?? 999) - (mb.rank ?? 999) || a.name.localeCompare(b.name);
  });
  const filteredOpps = allOpps.filter(o => {
    const prof = profileByName.get(String(o.name).toLowerCase());
    return matchesOpponentFilter(o, prof, state.oppStyleFilter);
  });

  const shell = $('toy-carousel-shell');
  if (shell) shell.classList.toggle('is-grid', state.toyLayoutGrid);
  const toggleBtn = $('toggle-toy-layout');
  if (toggleBtn) toggleBtn.textContent = state.toyLayoutGrid ? '横滑轮播' : '平铺全部';

  $('opp-toy-track').innerHTML = filteredOpps.length
    ? filteredOpps
        .map((opp, idx) => {
          const prof = profileByName.get(String(opp.name).toLowerCase());
          const pMeta = lookupPlayerNumberMeta(bundle, opp.name, idx);
          const poster = buildOpponentPersonaPoster(opp, prof);
          const avgCov =
            opp.matches.reduce((s, m) => s + Number(m.top3CoveragePct || 0), 0) / Math.max(1, opp.matches.length);

          let clashCount = 0;
          let revealedCount = 0;
          let anyMatchRevealed = false;
          let hitTop3Count = 0;
          let hitTop1Count = 0;
          for (const m of opp.matches) {
            const mpPick = myPicksByFx.get(Number(m.fixtureId));
            if (mpPick && m.top3.some(x => Number(x.playerId) === Number(mpPick.id))) clashCount++;
            if (m.revealed) {
              anyMatchRevealed = true;
              if (m.actualPick) {
                revealedCount++;
                if (m.actualPick.hitRank != null) {
                  hitTop3Count++;
                  if (Number(m.actualPick.hitRank) === 1) hitTop1Count++;
                }
              }
            }
          }

          let metricHtml = '';
          let ctaLabel = '查看 10 场预测';
          if (revealedCount > 0) {
            const numCls = hitTop3Count >= 3 ? 'is-hot' : hitTop3Count === 0 ? 'is-zero' : '';
            const top1Sub = hitTop1Count > 0 ? ` · 含Top-1×${hitTop1Count}` : '';
            metricHtml = `
              <span class="toy-metric-num ${numCls}">${hitTop3Count} / ${revealedCount}</span>
              <span class="toy-metric-unit">场 Top-3 命中${top1Sub}</span>
            `;
            ctaLabel = '核对预测 vs 实际';
          } else if (anyMatchRevealed) {
            metricHtml = `
              <span class="toy-metric-num is-zero">0 / 10</span>
              <span class="toy-metric-unit">本轮未提交选人</span>
            `;
            ctaLabel = '查看预测记录';
          } else {
            metricHtml = `
              <span class="toy-metric-num">${avgCov.toFixed(1)}%</span>
              <span class="toy-metric-unit">Top-3 预测覆盖 · ${clashCount === 0 ? '0重叠' : `重叠${clashCount}场`}</span>
            `;
            ctaLabel = '查看 10 场预测';
          }

          return `
            <article class="toy-opp-card" data-toy-opp="${escapeHtml(opp.name)}">
              <div class="win-bar ${poster.tintClass}">
                <span class="win-dots"><i></i><i></i><i></i></span>
                <span class="win-badge">${escapeHtml(poster.category)}</span>
              </div>

              <div class="toy-card-body">
                <!-- Pure-CSS Typographic Persona Poster Placeholder (Zero Avatar Images Needed) -->
                <div class="toy-poster ${poster.bgClass}">
                  <div class="poster-top">
                    <span class="poster-code">${escapeHtml(pMeta.code)}</span>
                    <span class="poster-rank">${pMeta.rank ? `总榜 #${pMeta.rank}` : '新进同组'}</span>
                  </div>
                  <div class="poster-center">
                    <p class="poster-slogan">${escapeHtml(poster.slogan)}</p>
                    <span class="poster-pill ${poster.pillClass}">${escapeHtml(poster.pillText)}</span>
                  </div>
                  <div class="poster-foot">${escapeHtml(poster.footText)}</div>
                </div>

                <div class="toy-meta">
                  <div class="toy-title-row">
                    <h3 class="toy-title" title="${escapeHtml(opp.name)}">${escapeHtml(pMeta.code)} · ${escapeHtml(pMeta.displayName)}</h3>
                    ${pMeta.points != null ? `<span class="toy-pts">${pMeta.points.toFixed(1)}分</span>` : ''}
                  </div>
                  <div class="toy-metric">${metricHtml}</div>
                  <p class="toy-desc" title="${escapeHtml(poster.styleSummary)}">${escapeHtml(poster.styleSummary)}</p>
                </div>

                <button type="button" class="toy-cta-btn" data-open-toy-detail="${escapeHtml(opp.name)}">${ctaLabel}</button>
              </div>
            </article>
          `;
        })
        .join('')
    : '<div class="swiss-box muted">当前筛选流派下无对手</div>';

  $('opp-toy-track').querySelectorAll('[data-open-toy-detail]').forEach(btn => {
    btn.addEventListener('click', () => openOpponentForecastDetailModal(btn.dataset.openToyDetail));
  });

  requestAnimationFrame(updateToyCarouselArrows);
}

function openOpponentForecastDetailModal(oppName) {
  const bundle = getActiveBundle();
  if (!bundle) return;
  const key = String(oppName).toLowerCase();
  const opp = buildOpponent10MatchMap(bundle).get(key);
  if (!opp) {
    showToast('未找到该对手的本轮预测详情');
    return;
  }
  const prof = (bundle.opponents?.profiles || []).find(p => String(p.name).toLowerCase() === key);
  const pMeta = lookupPlayerNumberMeta(bundle, opp.name);
  const poster = buildOpponentPersonaPoster(opp, prof);
  const myPicksByFx = new Map((bundle.activeStrategy?.matchPicks || []).map(m => [Number(m.fixtureId), m.pick]));

  state.currentDetailOppName = opp.name;

  let revealedCount = 0;
  let hitTop3Count = 0;
  let hitTop1Count = 0;
  let clashCount = 0;
  const avgCov =
    opp.matches.reduce((s, m) => s + Number(m.top3CoveragePct || 0), 0) / Math.max(1, opp.matches.length);

  const cellsHtml = opp.matches
    .map(m => {
      const mpPick = myPicksByFx.get(Number(m.fixtureId));
      if (mpPick && m.top3.some(x => Number(x.playerId) === Number(mpPick.id))) clashCount++;
      const maxP = Math.max(15, ...m.top3.map(x => Number(x.probPct || 0)));
      const act = m.revealed ? m.actualPick : null;
      const matchedTop3 = act && act.hitRank != null;
      if (act) {
        revealedCount++;
        if (matchedTop3) {
          hitTop3Count++;
          if (Number(act.hitRank) === 1) hitTop1Count++;
        }
      }

      const rowsHtml = m.top3
        .map(x => {
          const isClash = mpPick && Number(x.playerId) === Number(mpPick.id);
          const isExactHit = act && Number(act.playerId) === Number(x.playerId);
          const isAllMiss = act && !matchedTop3;
          const wPct = Math.min(100, Math.max(8, (Number(x.probPct) / maxP) * 100));
          const checkHtml = isExactHit
            ? '<span class="verdict-ok" title="预测命中！">✓</span>'
            : isAllMiss
              ? '<span class="verdict-no" title="未命中">✗</span>'
              : act
                ? '<span class="verdict-dim">—</span>'
                : '';
          return `
            <div class="t3-row ${isExactHit ? 'is-hit-row' : isAllMiss ? 'is-miss-row' : ''}">
              <span class="t3-rank">#${x.rank}</span>
              <div class="t3-player-cell">
                ${playerAvatarHtml(x, 'avatar avatar-xs')}
                <span class="t3-name ${isClash ? 'is-clash' : ''}" title="${escapeHtml(x.name)} (${x.pos}/${x.ownership}%)">${escapeHtml(x.name)}<small>${escapeHtml(x.pos)}/${x.ownership}%</small></span>
              </div>
              <div class="t3-bar"><div class="t3-bar-fill" style="width:${wPct.toFixed(1)}%"></div></div>
              <span class="t3-pct">${x.probPct}%</span>
              <span class="t3-verdict">${checkHtml}</span>
            </div>
          `;
        })
        .join('');

      const realAnswerHtml =
        act && !matchedTop3
          ? `<div class="real-answer-row">
              <span class="real-answer-label">实际选人</span>
              <div class="real-answer-player">
                ${playerAvatarHtml(act, 'avatar avatar-xs')}
                <b>${escapeHtml(act.name)}</b>
                <small class="muted">${escapeHtml(act.pos)}/${act.ownership}%</small>
              </div>
              ${act.collided ? `<span class="tag-warn">实撞 ×${act.colliderCount}</span>` : '<span class="tag-safe">独选</span>'}
            </div>`
          : act && matchedTop3
            ? `<div class="real-answer-row is-hit">
                <span class="mark-ok">✓ 命中预测 #${act.hitRank}（${escapeHtml(act.name)}）</span>
                <small class="muted">${act.collided ? `实撞 ×${act.colliderCount}人` : '独选'}</small>
              </div>`
            : m.revealed
              ? `<div class="real-answer-row">
                  <span class="real-answer-label">未提交</span>
                  <small class="muted">该对手本场未交卷</small>
                </div>`
              : '';

      return `
        <div class="match-pred-cell ${act ? (matchedTop3 ? 'is-cell-hit' : 'is-cell-miss') : ''}">
          <div class="match-pred-head">
            <span class="match-pred-title">${escapeHtml(m.matchLabel)}</span>
            <span class="match-pred-cov">Top-3 覆盖 ${m.top3CoveragePct}%</span>
          </div>
          <div class="t3-rows">${rowsHtml}</div>
          ${realAnswerHtml}
        </div>
      `;
    })
    .join('');

  const winbar = $('opp-detail-winbar');
  if (winbar) winbar.className = `win-bar ${poster.tintClass}`;
  $('opp-detail-badge').textContent = poster.category;
  $('opp-detail-eyebrow').textContent = `GW${bundle.activeRound.event} · ${bundle.group?.name || ''} · ${pMeta.code}${pMeta.rank ? ` (总榜 #${pMeta.rank})` : ''}`;
  $('opp-detail-title').textContent = `${pMeta.code} · ${pMeta.displayName} — 本轮预测 vs 实际详情`;

  const statBlock =
    revealedCount > 0
      ? `<div class="opp-detail-stat"><b>${hitTop3Count}/${revealedCount}</b><span>场 Top-3 命中${hitTop1Count > 0 ? `（含 Top-1 命中 ${hitTop1Count} 场）` : ''}</span></div>`
      : `<div class="opp-detail-stat"><b>${avgCov.toFixed(1)}%</b><span>赛前 Top-3 平均覆盖 · 与我方重叠 ${clashCount} 场</span></div>`;

  const tags = [
    prof?.styleTag || opp.styleTag,
    prof?.strongWeakTag || opp.strongWeakTag,
    prof?.cunningTag || opp.cunningTag,
    prof?.posTag || opp.posTag,
    prof?.avgOwnershipPct != null ? `均持 ${prof.avgOwnershipPct}%` : null,
  ].filter(Boolean);

  $('opp-detail-body').innerHTML = `
    <div class="opp-detail-summary">
      ${statBlock}
      <div class="opp-detail-tags">
        ${tags.map(t => `<span class="trait-pill">${escapeHtml(t)}</span>`).join('')}
      </div>
    </div>
    ${prof?.tacticalRead ? `<div class="info-panel"><b>应对读牌：</b>${escapeHtml(prof.tacticalRead)}</div>` : ''}
    <div class="ten-match-grid">${cellsHtml}</div>
  `;

  $('opp-forecast-detail-dialog').showModal();
}

async function openPlayerShareModal(oppName) {
  const bundle = getActiveBundle();
  if (!bundle) return;
  const key = String(oppName).toLowerCase();
  const opp = buildOpponent10MatchMap(bundle).get(key);
  if (!opp) {
    showToast('未找到该玩家的本轮预测数据');
    return;
  }
  const prof = (bundle.opponents?.profiles || []).find(p => String(p.name).toLowerCase() === key);
  const pMeta = lookupPlayerNumberMeta(bundle, opp.name);
  const lgName = bundle.group?.name || '联赛';
  const evNum = bundle.activeRound?.event || 17;

  try {
    const canvas = renderPlayerShareCanvas({
      opp,
      prof,
      pMeta,
      leagueName: lgName,
      eventGw: evNum,
    });
    const blob = await canvasToPngBlob(canvas);
    if (state.shareCurrent?.url) URL.revokeObjectURL(state.shareCurrent.url);
    const url = URL.createObjectURL(blob);
    const filename = sanitizeFilename(`GW${evNum}_${lgName}_${pMeta.code}_${pMeta.displayName}.png`);
    state.shareCurrent = { blob, url, filename, oppName: opp.name };

    $('share-card-eyebrow').textContent = `GW${evNum} · ${lgName} · 5列大字号高清分享卡`;
    $('share-card-title').textContent = `${pMeta.code} · ${pMeta.displayName}（预测 vs 实际答案）`;
    $('share-card-preview').src = url;
    $('share-card-dialog').showModal();
  } catch (err) {
    showToast(`生成分享图失败：${err.message}`, 4000);
  }
}

async function packAllPlayerShareCards() {
  const bundle = getActiveBundle();
  if (!bundle) return;
  const opp10Map = buildOpponent10MatchMap(bundle);
  const profileByName = new Map((bundle.opponents?.profiles || []).map(p => [String(p.name).toLowerCase(), p]));
  const allOpps = [...opp10Map.values()].sort((a, b) => {
    const ma = lookupPlayerNumberMeta(bundle, a.name, 99);
    const mb = lookupPlayerNumberMeta(bundle, b.name, 99);
    return (ma.rank ?? 999) - (mb.rank ?? 999) || a.name.localeCompare(b.name);
  });
  const targetOpps = allOpps.filter(o =>
    matchesOpponentFilter(o, profileByName.get(String(o.name).toLowerCase()), state.oppStyleFilter)
  );
  if (!targetOpps.length) {
    showToast('当前列表没有可打包的玩家');
    return;
  }

  const lgName = bundle.group?.name || '联赛';
  const evNum = bundle.activeRound?.event || 17;
  const packBtn = $('pack-all-shares');
  const origText = packBtn ? packBtn.textContent : '';
  if (packBtn) {
    packBtn.disabled = true;
    packBtn.textContent = `打包中 (0/${targetOpps.length})…`;
  }

  try {
    const files = [];
    for (let i = 0; i < targetOpps.length; i++) {
      const opp = targetOpps[i];
      const prof = profileByName.get(String(opp.name).toLowerCase());
      const pMeta = lookupPlayerNumberMeta(bundle, opp.name, i);
      const canvas = renderPlayerShareCanvas({
        opp,
        prof,
        pMeta,
        leagueName: lgName,
        eventGw: evNum,
      });
      const blob = await canvasToPngBlob(canvas);
      const buf = new Uint8Array(await blob.arrayBuffer());
      const fname = sanitizeFilename(`GW${evNum}_${lgName}_${pMeta.code}_${pMeta.displayName}.png`);
      files.push({ name: fname, data: buf });
      if (packBtn) packBtn.textContent = `打包中 (${i + 1}/${targetOpps.length})…`;
    }
    const zipBlob = createZipBlob(files);
    const zipName = sanitizeFilename(`GW${evNum}_${lgName}_玩家预测分享包_${files.length}人.zip`);
    triggerBlobDownload(zipBlob, zipName);
    showToast(`✓ 已打包下载 ${files.length} 位玩家的 5 列高清分享卡（${zipName}）`, 4200);
  } catch (err) {
    showToast(`一键打包失败：${err.message}`, 4000);
  } finally {
    if (packBtn) {
      packBtn.disabled = false;
      packBtn.textContent = origText;
    }
  }
}

function openOpponentProfileModal(oppName) {
  const bundle = getActiveBundle();
  if (!bundle) return;
  const key = String(oppName).toLowerCase();
  const prof = (bundle.opponents?.profiles || []).find(p => String(p.name).toLowerCase() === key);
  const opp10 = buildOpponent10MatchMap(bundle).get(key);

  const pMeta = lookupPlayerNumberMeta(bundle, prof?.name || oppName);
  $('opp-profile-eyebrow').textContent = `${bundle.group?.name || ''} · ${pMeta.code}${pMeta.rank ? ` (总榜 #${pMeta.rank})` : ''} · OPPONENT SCOUTING DOSSIER`;
  $('opp-profile-title').textContent = `${pMeta.code} · ${prof?.name || oppName}${prof?.aliases?.length ? `（曾用名 ${prof.aliases.join(' / ')}）` : ''}`;

  // 1. 5-Column Scouting Profile Analysis (including new Strong-vs-Weak Matchup Mentality!)
  const pos = prof?.posBreakdown || { MID: 49, DEF: 26, FWD: 17, GKP: 8 };
  const zs = prof?.zoneShares || { ultraCold: 0.37, low: 0.22, mid: 0.27, chalk: 0.14 };
  const sws = prof?.strongWeakStats || { asymCount: 0, strongSidePct: 68, weakSidePct: 32, strongHaulCount: 0, weakColdCount: 0 };
  const zPct = {
    cold: Math.round((zs.ultraCold || 0) * 100),
    low: Math.round((zs.low || 0) * 100),
    mid: Math.round((zs.mid || 0) * 100),
    chalk: Math.round((zs.chalk || 0) * 100),
  };

  const scoutingHtml = `
    <div class="scouting-strip" style="padding-bottom:0;border-bottom:0">
      <div class="scout-col">
        <span class="scout-title">强弱心态 · MATCHUP</span>
        <div class="scout-main">${escapeHtml(prof?.strongWeakTag || '强弱均衡派')}</div>
        <div class="seg-bar">
          <div class="seg-1" style="width:${sws.strongSidePct || 68}%" title="选强队 ${sws.strongSidePct || 68}%"></div>
          <div class="seg-2" style="width:${sws.weakSidePct || 32}%" title="选弱旅 ${sws.weakSidePct || 32}%"></div>
        </div>
        <div class="scout-sub">强队 ${sws.strongSidePct ?? 68}% (暴分位 ${sws.strongHaulCount ?? 0}次) · 弱旅 ${sws.weakSidePct ?? 32}% (博冷 ${sws.weakColdCount ?? 0}次)</div>
      </div>

      <div class="scout-col">
        <span class="scout-title">位置偏好(降权0.5) · POS</span>
        <div class="scout-main">${escapeHtml(prof?.posTag || '待采集')}</div>
        <div class="seg-bar">
          <div class="seg-1" style="width:${pos.MID || 0}%" title="MID ${pos.MID || 0}%"></div>
          <div class="seg-2" style="width:${pos.DEF || 0}%" title="DEF ${pos.DEF || 0}%"></div>
          <div class="seg-3" style="width:${pos.FWD || 0}%" title="FWD ${pos.FWD || 0}%"></div>
          <div class="seg-4" style="width:${pos.GKP || 0}%" title="GKP ${pos.GKP || 0}%"></div>
        </div>
        <div class="scout-sub">中 ${pos.MID || 0}% · 卫 ${pos.DEF || 0}% · 锋 ${pos.FWD || 0}% · 门 ${pos.GKP || 0}%（冷门自然归中场）</div>
      </div>

      <div class="scout-col">
        <span class="scout-title">热度与身价 · ZONE &amp; PRICE</span>
        <div class="scout-main">${escapeHtml(prof?.priceTag || '身价均衡')}</div>
        <div class="seg-bar">
          <div class="seg-1" style="width:${zPct.chalk}%" title="≥15% ${zPct.chalk}%"></div>
          <div class="seg-2" style="width:${zPct.mid}%" title="3.5-15% ${zPct.mid}%"></div>
          <div class="seg-3" style="width:${zPct.low}%" title="1-3.5% ${zPct.low}%"></div>
          <div class="seg-4" style="width:${zPct.cold}%" title="<1% ${zPct.cold}%"></div>
        </div>
        <div class="scout-sub">均持 ${prof?.avgOwnershipPct ?? '—'}% · 极冷&lt;1% 占 ${zPct.cold}% · 大热≥15% 占 ${zPct.chalk}%</div>
      </div>

      <div class="scout-col">
        <span class="scout-title">狡诈度与习惯 · CUNNING</span>
        <div class="scout-main">${escapeHtml(prof?.cunningTag || prof?.pastScoreTag || '常规微调派')}</div>
        <div class="scout-sub">
          ${prof?.trendTag ? `<b>${escapeHtml(prof.trendTag)}</b> · ${escapeHtml(prof?.pastScoreTag || '')}<br>` : ''}
          ${escapeHtml(prof?.timingTag || '交卷顺位待采集')}<br>
          ${prof?.dualLeagueTag ? `${escapeHtml(prof.dualLeagueTag)} · ` : ''}撞车率 ${prof?.collisionRatePct ?? 0}%${prof?.barrierHits ? ` · 破结界 ${prof.barrierHits}次` : ''}（样本 ${prof?.picksCount ?? 0} 场）
        </div>
      </div>

      <div class="scout-col is-tactical">
        <span class="scout-title">应对策略 · COUNTER READ</span>
        <div class="scout-main">${escapeHtml(prof?.styleTag || '社区先验')}</div>
        <div class="scout-sub">${escapeHtml(prof?.tacticalRead || '按社区双峰先验设防')}</div>
      </div>
    </div>
  `;

  // 2. Current GW Top-1 Forecast Summary Strip
  const gwPredSummary = opp10?.matches?.length
    ? opp10.matches
        .map(m => {
          const t1 = m.top3[0];
          return t1 ? `<span class="trait-pill"><b>${escapeHtml(m.matchLabel)}</b> → ${escapeHtml(t1.name)} (${t1.probPct}%)</span>` : '';
        })
        .join('')
    : '<span class="muted">暂无本轮预测</span>';

  // 3. Historical Actual Picks Table (with player avatars)
  const recent = prof?.recentPicks || [];
  const histRows = recent.length
    ? recent
        .map(
          pk => `
          <tr>
            <td class="muted">GW${pk.event} · ${escapeHtml(pk.matchLabel)}</td>
            <td>
              <div class="player-cell">
                ${playerAvatarHtml({ code: pk.code, name: pk.playerName }, 'avatar avatar-xs')}
                <div><b>${escapeHtml(pk.playerName)}</b> <small class="muted">${escapeHtml(pk.pos)}</small></div>
              </div>
            </td>
            <td>${pk.ownership}%${pk.price != null ? ` · £${pk.price}m` : ''}</td>
            <td>${pk.form != null ? `Form ${pk.form}` : '—'}</td>
            <td>${pk.collided ? '<span class="tag-warn">撞车</span>' : '<span class="tag-safe">独选</span>'} ${pk.points != null ? `<b>${pk.points}分</b>` : ''}</td>
          </tr>
        `
        )
        .join('')
    : '<tr><td colspan="5" class="muted" style="text-align:center;padding:18px">暂无已结算历史选人样本</td></tr>';

  $('opp-profile-body').innerHTML = `
    <div>
      <p class="eyebrow">01 · FOUR-DIMENSIONAL SCOUTING PROFILE</p>
      ${scoutingHtml}
    </div>
    <div>
      <p class="eyebrow">02 · GW${bundle.activeRound.event} TOP-1 PREDICTED PICKS SNAPSHOT</p>
      <div class="acc-tags" style="margin-top:8px">${gwPredSummary}</div>
    </div>
    <div>
      <p class="eyebrow">03 · HISTORICAL ACTUAL PICKS (${recent.length} 场跨榜去重样本)</p>
      <div class="table-wrap" style="margin-top:8px">
        <table class="swiss-table">
          <thead>
            <tr><th>轮次 · 对阵</th><th>实选球员</th><th>持有率 / 身价</th><th>当轮状态</th><th>结果</th></tr>
          </thead>
          <tbody>${histRows}</tbody>
        </table>
      </div>
    </div>
  `;

  $('opp-profile-dialog').showModal();
}

/* ==================== 03 · POOL & TOP 5 TAB ==================== */
function renderPoolTab(data, bundle) {
  const mps = bundle.activeStrategy?.matchPicks || [];

  // Populate filter selects cleanly preserving current values
  const teamSel = $('filter-team');
  const curTeam = teamSel.value;
  teamSel.innerHTML =
    '<option value="">全部球队</option>' +
    (data.teamsPlaying || []).map(t => `<option value="${escapeHtml(t.abbr)}">${escapeHtml(t.abbr)} · ${escapeHtml(t.name)}</option>`).join('');
  teamSel.value = curTeam;

  const fxSel = $('filter-fixture');
  const curFx = fxSel.value;
  const fxOpts =
    '<option value="">全部场次</option>' +
    mps.map(m => `<option value="${m.fixtureId}">${escapeHtml(m.homeTeam.abbr)} vs ${escapeHtml(m.awayTeam.abbr)}</option>`).join('');
  fxSel.innerHTML = fxOpts;
  fxSel.value = curFx;

  const t5Sel = $('top5-fixture-filter');
  const curT5 = t5Sel.value;
  t5Sel.innerHTML =
    '<option value="">全部场次（双场翻页）</option>' +
    mps.map(m => `<option value="${m.fixtureId}">${escapeHtml(m.homeTeam.abbr)} vs ${escapeHtml(m.awayTeam.abbr)}</option>`).join('');
  t5Sel.value = curT5;

  renderTop5Grid(bundle);
  renderCandidateTable(bundle);
}

function renderTop5Grid(bundle) {
  const all = bundle.activeStrategy?.matchPicks || [];
  const filtered = state.top5FilterFixture
    ? all.filter(m => String(m.fixtureId) === String(state.top5FilterFixture))
    : all;
  const totalPages = Math.max(1, Math.ceil(filtered.length / 2));
  state.top5Page = ((state.top5Page % totalPages) + totalPages) % totalPages;
  const slice = filtered.slice(state.top5Page * 2, state.top5Page * 2 + 2);

  $('top5-dual-grid').innerHTML = slice
    .map(mp => {
      const items = (mp.topExpected5 || [])
        .map(
          (c, i) => `
          <div class="top5-item">
            <div class="top5-left">
              <span class="muted">#${i + 1}</span>
              ${playerAvatarHtml(c, 'avatar avatar-sm')}
              <div><b>${escapeHtml(c.name)}</b> <small class="muted">${escapeHtml(c.teamAbbr)}/${escapeHtml(c.pos)} · ${c.ownership}%</small></div>
            </div>
            <div><b>${c.expectedOwnPts.toFixed(1)}</b> <small class="muted">E[X] · 存${c.survivalPct}%</small></div>
          </div>
        `
        )
        .join('');
      return `
        <article class="top5-card">
          <div class="top5-card-head">
            <span>${escapeHtml(mp.homeTeam.abbr)} vs ${escapeHtml(mp.awayTeam.abbr)}</span>
            <small class="muted">${escapeHtml(mp.archetypeLabel)}</small>
          </div>
          <div class="top5-list">${items}</div>
        </article>
      `;
    })
    .join('');
}

function renderCandidateTable(bundle) {
  const teamF = $('filter-team').value;
  const fxF = $('filter-fixture').value;
  const posF = $('filter-pos').value;
  const nameF = $('filter-name').value.trim().toLowerCase();

  const rows = [];
  for (const mp of bundle.activeStrategy?.matchPicks || []) {
    if (fxF && String(mp.fixtureId) !== String(fxF)) continue;
    const matchLabel = `${mp.homeTeam.abbr} vs ${mp.awayTeam.abbr}`;
    for (const c of mp.allCandidates || []) {
      if (teamF && c.teamAbbr !== teamF) continue;
      if (posF && c.pos !== posF) continue;
      if (nameF && !`${c.name} ${c.fullName} ${c.teamAbbr}`.toLowerCase().includes(nameF)) continue;
      rows.push({ ...c, fixtureId: mp.fixtureId, matchLabel });
    }
  }

  const { key, dir } = state.candidateSort;
  const getVal = c => {
    if (key === 'ownership') return c.ownership;
    if (key === 'survival') return c.survivalPct;
    if (key === 'whoscored') return c.experts90.whoscored;
    if (key === 'elevenify') return c.experts90.elevenify;
    if (key === 'ownPts') return c.expectedOwnPts;
    if (key === 'pool') return c.expectedPoolShare;
    return c.ev;
  };
  rows.sort((a, b) => (dir === 'asc' ? getVal(a) - getVal(b) : getVal(b) - getVal(a)));

  const pageSize = 20;
  const totalPages = Math.max(1, Math.ceil(rows.length / pageSize));
  state.candidatePage = Math.min(Math.max(1, state.candidatePage), totalPages);
  const pageRows = rows.slice((state.candidatePage - 1) * pageSize, state.candidatePage * pageSize);

  $('candidate-rows').innerHTML = pageRows.length
    ? pageRows
        .map(
          c => `
        <tr data-cand-fx="${c.fixtureId}">
          <td>
            <div class="player-cell">
              ${playerAvatarHtml(c, 'avatar avatar-sm')}
              <div>
                <b>${escapeHtml(c.name)}</b> <small class="muted">${escapeHtml(c.teamAbbr)}/${escapeHtml(c.pos)}</small>
                ${c.top3Mentions === 0 ? '<span class="tag-safe" style="margin-left:6px">0人Top3</span>' : `<span class="tag-warn" style="margin-left:6px">${c.top3Mentions}人Top3</span>`}
              </div>
            </div>
          </td>
          <td class="muted">${escapeHtml(c.matchLabel)}</td>
          <td>${c.ownership}%</td>
          <td style="color:var(--green)">${c.survivalPct}%</td>
          <td>${c.experts90.whoscored}</td>
          <td>${c.experts90.elevenify}</td>
          <td>${c.expectedOwnPts.toFixed(1)}</td>
          <td>+${c.expectedPoolShare.toFixed(1)}</td>
          <td><b style="color:var(--accent)">${c.ev.toFixed(2)}</b></td>
        </tr>
      `
        )
        .join('')
    : '<tr><td colspan="9" class="muted" style="text-align:center;padding:28px">无匹配球员</td></tr>';

  $('candidate-rows').querySelectorAll('[data-cand-fx]').forEach(tr => {
    tr.addEventListener('click', () => openFixtureDetailModal(Number(tr.dataset.candFx)));
  });

  $('candidate-page-info').textContent = `共 ${rows.length} 人 · 第 ${state.candidatePage} / ${totalPages} 页`;
  $('cand-prev').disabled = state.candidatePage <= 1;
  $('cand-next').disabled = state.candidatePage >= totalPages;
}

/* ==================== 04 · CLEAN REVIEW & STANDINGS TAB ==================== */
function renderReviewTab(bundle) {
  const wf = bundle.whatIf || {};
  const lgName = bundle.group?.name || '当前联赛';
  $('whatif-rounds-badge').textContent = `${lgName} · 已结算 ${wf.totalRoundsScored || 0} 轮`;

  // Block A: Clean Opponent Top-3 Forecast Hit-Rate Audit (Click row -> open spacious modal!)
  const fa = bundle.forecastAudit;
  const auditBox = $('forecast-audit-panel');
  if (!fa?.cumulative) {
    auditBox.innerHTML = `
      <div class="block-head">
        <div>
          <p class="eyebrow">OPPONENT TOP-3 FORECAST AUDIT</p>
          <h2>对手预测命中率复盘</h2>
        </div>
      </div>
      <p class="muted" style="margin:0">赛前已自动锁定本轮每位对手的 Top-3 概率预测，待本轮结算后自动呈现命中率与自动迭代校准。</p>
    `;
  } else {
    const c = fa.cumulative;
    const cal = fa.calibration || {};
    const gapStr = `${c.calibrationGapPct >= 0 ? '+' : ''}${c.calibrationGapPct}%`;
    const latestAudited = [...(fa.rounds || [])].reverse().find(r => r.audit?.byOpponent?.length);

    const oppRows = (latestAudited?.audit?.byOpponent || [])
      .map((o, idx) => {
        const pMeta = lookupPlayerNumberMeta(bundle, o.name, idx);
        return `
        <tr data-audit-opp-idx="${idx}">
          <td><span class="pcode-chip">${escapeHtml(pMeta.code)}</span><b>${escapeHtml(pMeta.displayName)}</b> <small class="muted" style="margin-left:6px">${escapeHtml(o.styleTag || '')}</small></td>
          <td><b style="color:var(--accent)">${o.top3Hits}/${o.evaluated} (${o.top3HitRatePct}%)</b> <small class="muted">· Top-1 ${o.top1Hits}</small></td>
          <td>位置 ${o.posHitRatePct}% · 区间 ${o.zoneHitRatePct}%</td>
          <td class="muted">NLL ${o.avgNll} · Brier ${o.avgBrier}</td>
          <td style="text-align:right"><button type="button" class="btn btn-ghost btn-sm" data-audit-opp-idx="${idx}">10场明细 →</button></td>
        </tr>
      `;
      })
      .join('');

    auditBox.innerHTML = `
      <div class="block-head">
        <div>
          <p class="eyebrow">OPPONENT TOP-3 FORECAST AUDIT · ${escapeHtml(latestAudited?.roundId || '')}</p>
          <h2>对手 Top-3 预测命中率与模型 Loss 复盘</h2>
        </div>
        <span class="forecast-meta-pill">已复盘 ${c.evaluated} 条选人 · 位置指数=${cal.posExp ?? 0.5} · τ=${cal.temperature ?? 0.94}</span>
      </div>
      <div class="audit-kpi-grid">
        <div class="audit-kpi-cell"><span class="eyebrow">TOP-1 HIT</span><strong>${c.top1HitRatePct}%</strong><small>精确命中第 1 预测</small></div>
        <div class="audit-kpi-cell"><span class="eyebrow">TOP-3 HIT</span><strong style="color:var(--accent)">${c.top3HitRatePct}%</strong><small>预测覆盖 ${c.expectedTop3CoveragePct}%（偏差 ${gapStr}）</small></div>
        <div class="audit-kpi-cell"><span class="eyebrow">HOTSPOT RECALL</span><strong>${c.collisionRecallPct}%</strong><small>Top-5 命中 ${c.top5HitRatePct}%</small></div>
        <div class="audit-kpi-cell"><span class="eyebrow">LOG-LOSS (NLL) / BRIER</span><strong>${c.avgNll}</strong><small>Brier ${c.avgBrier} · 强弱心态+位置降权 v4.1</small></div>
      </div>
      ${
        cal.iterationNotes?.length
          ? `<div class="loss-line"><b>迭代校准：</b>${escapeHtml(cal.iterationNotes[cal.iterationNotes.length - 1])}</div>`
          : ''
      }
      <div class="table-wrap">
        <table class="swiss-table">
          <thead>
            <tr><th>编号 · 对手</th><th>Top-3 命中</th><th>位置 / 热度准度</th><th>Loss (NLL / Brier)</th><th></th></tr>
          </thead>
          <tbody>${oppRows}</tbody>
        </table>
      </div>
    `;

    auditBox.querySelectorAll('[data-audit-opp-idx]').forEach(el => {
      el.addEventListener('click', ev => {
        ev.stopPropagation();
        const o = latestAudited?.audit?.byOpponent?.[Number(el.dataset.auditOppIdx)];
        if (o) openAuditOpponentModal(o, latestAudited.roundId);
      });
    });
  }

  // Block A2: Multi-Model Experiment Branches Directional Observation & Backfill
  const bt = bundle.branchTracker;
  const btBox = $('branch-tracker-panel');
  if (btBox) {
    if (!bt?.leaderboard?.length || !bt.roundsTracked) {
      btBox.innerHTML = `
        <div class="block-head">
          <div>
            <p class="eyebrow">MODEL BRANCH DIRECTIONAL OBSERVATION</p>
            <h2>模型实验分支定向观察与回填</h2>
          </div>
        </div>
        <p class="muted" style="margin:0">待历史回填完成后自动呈现 4 大模型分支的样本外 Loss 与实战得分对比。</p>
      `;
    } else {
      const btRows = bt.leaderboard
        .map(br => {
          const isBestNll = br.id === bt.bestByNllId;
          const isBestPts = br.id === bt.bestByPointsId;
          const perRoundStr = (br.perRound || [])
            .map(pr => `GW${pr.event}: ${pr.simPoints != null ? `${pr.simPoints.toFixed(1)}分(#${pr.simRank})` : '待结'}`)
            .join(' · ');
          return `
            <tr>
              <td>
                <span class="pcode-chip">${escapeHtml(br.code)}</span>
                <b>${escapeHtml(br.name)}</b>
                ${br.isLive ? '<span class="tag-safe" style="margin-left:6px">上线中</span>' : ''}
                ${isBestNll ? '<span class="tag-warn" style="margin-left:4px">Loss最优</span>' : ''}
                ${isBestPts ? '<span class="tag-safe" style="margin-left:4px">实战最高</span>' : ''}
                <div class="muted" style="font-size:0.74rem;margin-top:3px">${escapeHtml(br.gitBranch)} · ${escapeHtml(br.summary)}</div>
              </td>
              <td><b>${br.avgNll ?? '—'}</b><br><small class="muted">Brier ${br.avgBrier ?? '—'}</small></td>
              <td><b>${br.top3HitRatePct ?? '—'}%</b><br><small class="muted">Top-5 ${br.top5HitRatePct ?? '—'}% · 撞召回 ${br.collisionRecallPct ?? '—'}%</small></td>
              <td><b style="color:var(--accent)">${br.simPointsTotal != null ? `${br.simPointsTotal.toFixed(1)} 分` : '—'}</b><br><small class="muted">${br.uniqueRatePct != null ? `独选 ${br.uniqueRatePct}% · 均排 #${br.avgRank}` : ''}</small></td>
              <td class="muted" style="font-size:0.78rem">${escapeHtml(perRoundStr || '—')}</td>
            </tr>
          `;
        })
        .join('');
      btBox.innerHTML = `
        <div class="block-head">
          <div>
            <p class="eyebrow">MODEL BRANCH DIRECTIONAL OBSERVATION · ${bt.roundsTracked} ROUNDS BACKFILLED</p>
            <h2>4 大模型分支定向观察与历史回填对比</h2>
          </div>
          <span class="forecast-meta-pill">严格样本外 (GW16+) · 逐轮自动追踪</span>
        </div>
        <div class="table-wrap">
          <table class="swiss-table">
            <thead>
              <tr>
                <th>实验分支 · Git Branch</th>
                <th>预测 Loss (NLL)</th>
                <th>Top-3 / 撞车召回</th>
                <th>主推实战回填分</th>
                <th>逐轮实战走势</th>
              </tr>
            </thead>
            <tbody>${btRows}</tbody>
          </table>
        </div>
      `;
    }
  }

  // Block B Left: What-If 5-Strategy Table
  const lossBanner = $('expert-loss-banner');
  const loss = wf.latestExpertLoss;
  if (loss?.metrics) {
    const m = loss.metrics;
    lossBanner.classList.remove('hidden');
    lossBanner.innerHTML = `GW${loss.event} 首发预测 MAE：<b>FPL ${m.fpl?.mae}</b> · <b>WhoScored ${m.whoscored?.mae}</b> · Elevenify ${m.elevenify?.mae} · 赔率 ${m.odds?.mae} · <b>融合 ${m.ensemble?.mae}</b>`;
  } else {
    lossBanner.classList.add('hidden');
  }

  $('whatif-leaderboard-rows').innerHTML = (wf.leaderboard || [])
    .map((r, idx) => {
      const currEv = bundle.allStrategies?.[r.id]?.summary?.totalEv;
      const isCur = bundle.activeStrategyId === r.id;
      return `
        <tr>
          <td><b>#${idx + 1}</b></td>
          <td><b>[${escapeHtml(r.code)}] ${escapeHtml(r.name)}</b></td>
          <td><b style="color:var(--accent)">${r.totalPoints.toFixed(1)}</b></td>
          <td class="muted">-${(r.avgRegretLoss ?? 0).toFixed(1)}</td>
          <td>${r.uniqueRatePct}%</td>
          <td>${currEv != null ? currEv.toFixed(1) : '—'}</td>
          <td style="text-align:right">
            ${
              isCur
                ? '<span class="tag-safe">启用中</span>'
                : `<button type="button" class="btn btn-ghost btn-sm" data-use-strat="${escapeHtml(r.id)}">切换</button>`
            }
          </td>
        </tr>
      `;
    })
    .join('');

  $('whatif-leaderboard-rows').querySelectorAll('[data-use-strat]').forEach(btn => {
    btn.addEventListener('click', () => {
      $('strategy-mode').value = btn.dataset.useStrat;
      saveUserPreferences();
    });
  });

  // Block B Right: Standings
  $('standings-title').textContent = `${lgName} 实盘总榜`;
  const stRows = bundle.standings || [];
  $('standings-list').innerHTML = stRows.length
    ? stRows
        .map(
          s => `
          <div class="standing-row ${s.isSelf ? 'is-me' : ''}">
            <span><span class="pcode-chip">${escapeHtml(s.playerCode || `P${String(s.pos).padStart(2, '0')}`)}</span>#${s.pos} &nbsp; ${escapeHtml(shortDisplayName(s.name))}${s.isSelf ? ' (我)' : ''}</span>
            <b>${s.points.toFixed(1)} 分</b>
          </div>
        `
        )
        .join('')
    : '<span class="muted">暂无实盘榜单数据</span>';
}

/* ==================== MODALS ==================== */
function openAuditOpponentModal(opp, roundId) {
  $('audit-opp-eyebrow').textContent = `${roundId} · OPPONENT HIT-RATE AUDIT`;
  $('audit-opp-title').textContent = `${opp.name}（Top-3 命中 ${opp.top3Hits}/${opp.evaluated} · ${opp.top3HitRatePct}%）`;

  const rowsHtml = (opp.matchComparisons || [])
    .map(mc => {
      const predStr = (mc.predictedTop3 || []).map(x => `#${x.rank} ${x.name}(${x.probPct}%)`).join(' · ');
      const isHit = mc.hitStatus === 'HIT_1' || mc.hitStatus === 'HIT_2' || mc.hitStatus === 'HIT_3';
      const cls = isHit ? 'is-hit' : mc.hitStatus === 'HIT_5' ? 'is-top5' : 'is-miss';
      const lbl =
        mc.hitStatus === 'HIT_1'
          ? '命中 #1'
          : mc.hitStatus === 'HIT_2'
            ? '命中 #2'
            : mc.hitStatus === 'HIT_3'
              ? '命中 #3'
              : mc.hitStatus === 'HIT_5'
                ? `前5 (#${mc.actualPredRank})`
                : '未命中';
      return `
        <div class="audit-modal-row">
          <b>${escapeHtml(mc.matchLabel)}</b>
          <div class="muted">${escapeHtml(predStr)}</div>
          <div>实选：<b>${escapeHtml(mc.actualPick?.name || '—')}</b> <small class="muted">(${mc.actualPick?.ownership}%)</small></div>
          <span class="hit-pill ${cls}">${lbl}</span>
        </div>
      `;
    })
    .join('');

  $('audit-opp-body').innerHTML = `
    <div class="info-panel">
      <b>风格画像：</b>${escapeHtml(opp.styleTag || '—')} · 位置准度 <b>${opp.posHitRatePct}%</b> · 热度区间准度 <b>${opp.zoneHitRatePct}%</b> · Brier <b>${opp.avgBrier}</b><br>
      <b>迭代建议：</b>${escapeHtml(opp.iterationAdvice)}
    </div>
    <div>${rowsHtml}</div>
  `;
  $('audit-opp-dialog').showModal();
}

function openFixtureDetailModal(fixtureId) {
  const bundle = getActiveBundle();
  const mp = (bundle?.activeStrategy?.matchPicks || []).find(m => Number(m.fixtureId) === Number(fixtureId));
  if (!mp) return;

  const p = mp.pick;
  $('detail-eyebrow').textContent = `${bundle.group?.name || ''} · ${mp.homeTeam.abbr} VS ${mp.awayTeam.abbr}`;
  $('detail-title').textContent = `推荐：${p.name}（${p.teamAbbr}/${p.pos} · EV ${p.ev.toFixed(2)}）`;

  const top8Html = (mp.topCandidates || [])
    .map(
      (c, i) => `
      <tr>
        <td><b>#${i + 1} ${escapeHtml(c.name)}</b> <small class="muted">${c.teamAbbr}/${c.pos}</small></td>
        <td>${c.ownership}%</td>
        <td style="color:var(--green)">${c.survivalPct}%</td>
        <td>${c.top3Mentions === 0 ? '<span class="tag-safe">0人Top3</span>' : `<span class="tag-warn">${c.top3Mentions}人Top3</span>`}</td>
        <td><b style="color:var(--accent)">${c.ev.toFixed(2)}</b></td>
        <td style="text-align:right"><button type="button" class="btn btn-outline btn-sm" data-lock-pid="${c.id}">锁定必选</button></td>
      </tr>
    `
    )
    .join('');

  $('detail-body').innerHTML = `
    <div class="info-panel"><b>反制决策逻辑：</b>${escapeHtml(mp.reason)}</div>
    <div class="table-wrap">
      <table class="swiss-table">
        <thead><tr><th>本场 Top 8 候选</th><th>持有</th><th>独选存活</th><th>对手 Top-3 指向</th><th>EV</th><th></th></tr></thead>
        <tbody>${top8Html}</tbody>
      </table>
    </div>
    <div style="display:flex;justify-content:flex-end">
      <button type="button" class="btn btn-ghost" id="jump-to-opp-forecast">在「02 · 对手预测」查看本场全部对手概率 →</button>
    </div>
  `;

  $('detail-body').querySelectorAll('[data-lock-pid]').forEach(btn => {
    btn.addEventListener('click', () => {
      const pid = Number(btn.dataset.lockPid);
      const sameFxIds = new Set((mp.allCandidates || mp.topCandidates || []).map(x => x.id));
      state.mustHaveIds = state.mustHaveIds.filter(id => !sameFxIds.has(id));
      state.mustHaveIds.push(pid);
      $('detail-dialog').close();
      renderConstraintChips();
      saveUserPreferences();
    });
  });

  $('jump-to-opp-forecast').addEventListener('click', () => {
    $('detail-dialog').close();
    state.selectedForecastFixtureId = mp.fixtureId;
    renderForecastsTab(bundle);
    switchSection('forecasts');
  });

  $('detail-dialog').showModal();
}

/* ==================== PREFERENCES & DUAL-LEAGUE SUBMIT ==================== */
async function saveUserPreferences() {
  const mode = $('strategy-mode').value;
  const groupSizeK = Number($('group-size-k').value) || 12;
  const antiCollisionAlpha = Number($('anti-alpha').value) || 1.25;
  const weights = {
    fpl: Number($('w-fpl-num').value) || 0,
    whoscored: Number($('w-whoscored-num').value) || 0,
    elevenify: Number($('w-elevenify-num').value) || 0,
    odds: Number($('w-odds-num').value) || 0,
  };

  $('apply-prefs').disabled = true;
  try {
    const res = await fetch('/api/preferences', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        roundId: state.activeRoundId,
        leagueId: state.activeLeagueId,
        selectedMode: mode,
        groupSizeK,
        customStrategy: { weights, antiCollisionAlpha },
        constraints: { mustHaveIds: state.mustHaveIds, excludeIds: state.excludeIds },
      }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || '保存失败');
    state.roundCache.clear();
    if (data.activeRound?.id) state.roundCache.set(data.activeRound.id, data);
    setDashboardData(data, state.activeLeagueId);
    showToast(`【${getActiveBundle()?.group?.name || '当前联赛'}】方案已重算`);
  } catch (err) {
    showToast(`重算失败：${err.message}`, 4000);
  } finally {
    $('apply-prefs').disabled = false;
  }
}

function openSubmitDialog() {
  const data = state.dashboard;
  const bundle = getActiveBundle();
  if (!data || !bundle || bundle.activeRound.isDeadlinePassed) return;

  const leagues = data.joinedLeagues || [];
  const colsHtml = leagues
    .map(lg => {
      const b = data.leagueBundles?.[String(lg.id)];
      if (!b) return '';
      const st = b.activeStrategy;
      const rows = (st.matchPicks || [])
        .map(mp => `<div><b>${escapeHtml(mp.homeTeam.abbr)}v${escapeHtml(mp.awayTeam.abbr)}</b> → <span style="color:var(--accent);font-weight:700">${escapeHtml(mp.pick.name)}</span> <small class="muted">(${mp.pick.ownership}% · EV ${mp.pick.ev.toFixed(1)})</small></div>`)
        .join('');
      return `
        <div class="dual-sync-col">
          <div class="dual-sync-head">
            <label><input type="checkbox" class="sync-league-check" value="${lg.id}" checked><span>${lg.isBrawl ? '⚔️' : '🐧'} ${escapeHtml(lg.name)}</span></label>
            <small class="muted">[${escapeHtml(st.code)}] ${st.summary.totalEv.toFixed(1)} EV</small>
          </div>
          <div class="dual-sync-list">${rows}</div>
        </div>
      `;
    })
    .join('');

  $('submit-confirm-title').textContent = `确认同步 GW${bundle.activeRound.event} 双联赛方案`;
  $('submit-confirm-summary').innerHTML = `<div class="dual-sync-grid">${colsHtml}</div>`;
  $('submit-token-wrap').classList.toggle('hidden', !data.requiresSubmitToken);
  $('submit-error').textContent = '';
  $('submit-confirm-dialog').showModal();
}

async function executeSubmitToChosen1() {
  const data = state.dashboard;
  const bundle = getActiveBundle();
  if (!data || !bundle) return;

  const checkedIds = [...document.querySelectorAll('.sync-league-check:checked')].map(el => Number(el.value));
  if (!checkedIds.length) {
    $('submit-error').textContent = '请至少勾选一个联赛';
    return;
  }

  const targets = checkedIds
    .map(lid => {
      const b = data.leagueBundles?.[String(lid)];
      return b ? { leagueId: lid, leagueName: b.group?.name || `联赛 ${lid}`, strategyId: b.activeStrategy.id, picks: b.activeStrategy.picks } : null;
    })
    .filter(Boolean);

  const btn = $('confirm-submit-lineup');
  btn.disabled = true;
  const orig = btn.textContent;
  btn.textContent = `正在加密同步 ${targets.length} 个联赛…`;
  $('submit-error').textContent = '';

  try {
    const res = await fetch('/api/submit', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        roundId: bundle.activeRound.id,
        activeLeagueId: state.activeLeagueId,
        targets,
        submitToken: $('submit-token').value.trim(),
      }),
    });
    const payload = await res.json();
    if (!res.ok) throw new Error(payload.error || `提交失败 (${res.status})`);
    $('submit-confirm-dialog').close();
    if (payload.dashboard) {
      state.roundCache.clear();
      if (payload.dashboard.activeRound?.id) state.roundCache.set(payload.dashboard.activeRound.id, payload.dashboard);
      setDashboardData(payload.dashboard, state.activeLeagueId);
    }
    showToast(payload.message || '双联赛方案已成功同步！', 4500);
  } catch (err) {
    $('submit-error').textContent = err.message;
  } finally {
    btn.disabled = false;
    btn.textContent = orig;
  }
}

function startDdlCountdown(deadlineMs, isPassed) {
  clearInterval(state.countdownTimer);
  $('ddl-date').textContent = formatDateShort(deadlineMs);
  let autoRefreshedAfterDdl = false;
  const tick = () => {
    const diff = Number(deadlineMs) - Date.now();
    if (isPassed || diff <= 0) {
      $('ddl-timer').textContent = '已截止';
      if (!isPassed && !autoRefreshedAfterDdl && diff <= -5000) {
        autoRefreshedAfterDdl = true;
        showToast('本轮 DDL 已到，正在自动拉取对手真实选人与撞车结果…', 4000);
        loadDashboard({ roundId: state.activeRoundId, leagueId: state.activeLeagueId, refresh: true });
      }
      return;
    }
    const days = Math.floor(diff / 86_400_000);
    const hrs = Math.floor((diff % 86_400_000) / 3_600_000);
    const mins = Math.floor((diff % 3_600_000) / 60_000);
    const secs = Math.floor((diff % 60_000) / 1000);
    const hh = String(hrs).padStart(2, '0');
    const mm = String(mins).padStart(2, '0');
    const ss = String(secs).padStart(2, '0');
    $('ddl-timer').textContent = days > 0 ? `${days}天 ${hh}时 ${mm}分 ${ss}秒` : `${hh}时 ${mm}分 ${ss}秒`;
  };
  tick();
  state.countdownTimer = setInterval(tick, 1000);
}

function bindConstraintSearch(inputId, resultsId, onPick) {
  const inp = $(inputId);
  const box = $(resultsId);
  inp.addEventListener('input', () => {
    const q = inp.value.trim().toLowerCase();
    if (!q) { box.classList.add('hidden'); return; }
    const hits = [...getAllCandidatesMap().values()]
      .filter(c => `${c.name} ${c.fullName} ${c.teamAbbr}`.toLowerCase().includes(q))
      .slice(0, 8);
    if (!hits.length) { box.classList.add('hidden'); return; }
    box.innerHTML = hits
      .map(c => `<button type="button" data-pid="${c.id}"><span><b>${escapeHtml(c.name)}</b> (${c.teamAbbr}/${c.pos})</span><small class="muted">EV ${c.ev.toFixed(1)}</small></button>`)
      .join('');
    box.classList.remove('hidden');
    box.querySelectorAll('[data-pid]').forEach(btn => {
      btn.addEventListener('click', () => {
        onPick(Number(btn.dataset.pid));
        inp.value = '';
        box.classList.add('hidden');
      });
    });
  });
}

/* ==================== INIT ==================== */
function bindEvents() {
  document.querySelectorAll('.swiss-nav-btn').forEach(btn => {
    btn.addEventListener('click', () => switchSection(btn.dataset.section));
  });

  document.querySelectorAll('.subtab').forEach(btn => {
    btn.addEventListener('click', () => switchLineupSubtab(btn.dataset.tab));
  });

  $('toggle-tuning-drawer').addEventListener('click', () => {
    $('tuning-drawer').classList.toggle('hidden');
  });

  $('rec-prev').addEventListener('click', () => { state.recPage--; renderRecommendedPage(getActiveBundle()); });
  $('rec-next').addEventListener('click', () => { state.recPage++; renderRecommendedPage(getActiveBundle()); });

  $('top5-prev').addEventListener('click', () => { state.top5Page--; renderTop5Grid(getActiveBundle()); });
  $('top5-next').addEventListener('click', () => { state.top5Page++; renderTop5Grid(getActiveBundle()); });
  $('top5-fixture-filter').addEventListener('change', e => {
    state.top5FilterFixture = e.target.value;
    state.top5Page = 0;
    renderTop5Grid(getActiveBundle());
  });

  ['filter-team', 'filter-fixture', 'filter-pos', 'filter-name'].forEach(id => {
    $(id).addEventListener(id === 'filter-name' ? 'input' : 'change', () => {
      state.candidatePage = 1;
      renderCandidateTable(getActiveBundle());
    });
  });

  document.querySelectorAll('.swiss-table th.sortable').forEach(th => {
    th.addEventListener('click', () => {
      const k = th.dataset.sort;
      state.candidateSort =
        state.candidateSort.key === k
          ? { key: k, dir: state.candidateSort.dir === 'desc' ? 'asc' : 'desc' }
          : { key: k, dir: 'desc' };
      document.querySelectorAll('.swiss-table th.sortable').forEach(el => {
        el.classList.toggle('is-active-sort', el.dataset.sort === state.candidateSort.key);
        const ind = el.querySelector('.sort-ind');
        if (ind) ind.textContent = el.dataset.sort === state.candidateSort.key ? (state.candidateSort.dir === 'desc' ? '▼' : '▲') : '';
      });
      renderCandidateTable(getActiveBundle());
    });
  });

  $('cand-prev').addEventListener('click', () => { state.candidatePage--; renderCandidateTable(getActiveBundle()); });
  $('cand-next').addEventListener('click', () => { state.candidatePage++; renderCandidateTable(getActiveBundle()); });

  for (const k of ['fpl', 'whoscored', 'elevenify', 'odds']) {
    $(`w-${k}`).addEventListener('input', e => { setWeightInputs(k, e.target.value); markPrefsPending(true); });
    $(`w-${k}-num`).addEventListener('input', e => { setWeightInputs(k, e.target.value); markPrefsPending(true); });
  }
  $('strategy-mode').addEventListener('change', () => markPrefsPending(false));
  $('group-size-k').addEventListener('input', () => markPrefsPending(false));
  $('anti-alpha').addEventListener('input', () => markPrefsPending(true));
  $('apply-prefs').addEventListener('click', saveUserPreferences);

  bindConstraintSearch('must-search', 'must-results', pid => {
    if (!state.mustHaveIds.includes(pid)) state.mustHaveIds.push(pid);
    renderConstraintChips();
    markPrefsPending(false);
  });
  bindConstraintSearch('exclude-search', 'exclude-results', pid => {
    if (!state.excludeIds.includes(pid)) state.excludeIds.push(pid);
    renderConstraintChips();
    markPrefsPending(false);
  });

  $('refresh-data').addEventListener('click', () => loadDashboard({ roundId: state.activeRoundId, leagueId: state.activeLeagueId, refresh: true }));
  $('loading-retry')?.addEventListener('click', () => loadDashboard({ roundId: state.activeRoundId, leagueId: state.activeLeagueId, refresh: true }));
  $('quick-sync-top').addEventListener('click', openSubmitDialog);
  $('submit-lineup').addEventListener('click', openSubmitDialog);
  $('confirm-submit-lineup').addEventListener('click', executeSubmitToChosen1);
  $('cancel-submit').addEventListener('click', () => $('submit-confirm-dialog').close());
  $('close-submit').addEventListener('click', () => $('submit-confirm-dialog').close());
  $('close-detail').addEventListener('click', () => $('detail-dialog').close());
  $('close-audit-opp').addEventListener('click', () => $('audit-opp-dialog').close());
  $('close-opp-profile').addEventListener('click', () => $('opp-profile-dialog').close());
  $('close-share-card').addEventListener('click', () => $('share-card-dialog').close());
  $('close-opp-detail').addEventListener('click', () => $('opp-forecast-detail-dialog').close());

  $('opp-detail-open-profile').addEventListener('click', () => {
    if (!state.currentDetailOppName) return;
    $('opp-forecast-detail-dialog').close();
    openOpponentProfileModal(state.currentDetailOppName);
  });
  $('opp-detail-open-share').addEventListener('click', () => {
    if (!state.currentDetailOppName) return;
    $('opp-forecast-detail-dialog').close();
    openPlayerShareModal(state.currentDetailOppName);
  });

  $('toggle-toy-layout').addEventListener('click', () => {
    state.toyLayoutGrid = !state.toyLayoutGrid;
    renderForecastsTab(getActiveBundle());
  });

  const toyTrack = $('opp-toy-track');
  if (toyTrack) {
    toyTrack.addEventListener('scroll', updateToyCarouselArrows, { passive: true });
  }
  $('toy-prev').addEventListener('click', () => {
    const track = $('opp-toy-track');
    if (!track) return;
    const card = track.querySelector('.toy-opp-card');
    const step = (card ? card.offsetWidth : 360) + 22;
    track.scrollBy({ left: -step, behavior: 'smooth' });
  });
  $('toy-next').addEventListener('click', () => {
    const track = $('opp-toy-track');
    if (!track) return;
    const card = track.querySelector('.toy-opp-card');
    const step = (card ? card.offsetWidth : 360) + 22;
    track.scrollBy({ left: step, behavior: 'smooth' });
  });

  $('pack-all-shares').addEventListener('click', packAllPlayerShareCards);
  $('share-pack-all-from-modal').addEventListener('click', packAllPlayerShareCards);
  $('share-download-png').addEventListener('click', () => {
    if (!state.shareCurrent?.blob) return;
    triggerBlobDownload(state.shareCurrent.blob, state.shareCurrent.filename);
    showToast(`已下载 ${state.shareCurrent.filename}`);
  });
  $('share-copy-img').addEventListener('click', async () => {
    if (!state.shareCurrent?.blob) return;
    try {
      if (navigator.clipboard && window.ClipboardItem) {
        await navigator.clipboard.write([new window.ClipboardItem({ 'image/png': state.shareCurrent.blob })]);
        showToast('✓ 已复制高清分享图到剪贴板，可直接粘贴发送！');
      } else {
        throw new Error('当前浏览器不支持直接复制图片，请点击下载 PNG');
      }
    } catch (err) {
      showToast(err.message || '复制失败，请直接点击下载高清 PNG', 3500);
    }
  });

  $('opp-style-filters').querySelectorAll('[data-style-filter]').forEach(btn => {
    btn.addEventListener('click', () => {
      state.oppStyleFilter = btn.dataset.styleFilter;
      $('opp-style-filters').querySelectorAll('[data-style-filter]').forEach(b => b.classList.toggle('active', b === btn));
      renderForecastsTab(getActiveBundle());
    });
  });
}

// Always default to the new TOY theme unless the user explicitly picked one of the current valid themes
document.documentElement.setAttribute('data-theme', 'cream-yellow');
bindEvents();
loadDashboard();
