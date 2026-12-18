const $ = id => document.getElementById(id);

const state = {
  dashboard: null,
  activeRoundId: null,
  activeLeagueId: null,
  activeSection: 'lineup', // lineup | forecasts | pool | review
  activeViewTab: 'recommended', // recommended | submitted | matrix
  selectedForecastFixtureId: null,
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

function playerAvatarHtml(player, cls = 'avatar') {
  const code = Number(player?.code);
  const initials = String(player?.name || '?').slice(0, 2).toUpperCase();
  if (!code || !Number.isFinite(code)) {
    return `<div class="${cls} avatar-fallback">${escapeHtml(initials)}</div>`;
  }
  const url = `https://resources.premierleague.com/premierleague/photos/players/110x140/p${code}.png`;
  return `<img class="${cls}" src="${url}" alt="${escapeHtml(player.name)}" loading="lazy" onerror="this.outerHTML='<div class=&quot;${cls} avatar-fallback&quot;>${escapeHtml(initials)}</div>'">`;
}

function formatDateShort(ms) {
  if (!ms) return '—';
  const d = new Date(Number(ms));
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mi = String(d.getMinutes()).padStart(2, '0');
  return `${mm}/${dd} ${hh}:${mi}`;
}

/* ==================== THEME ==================== */
function applyTheme(theme) {
  const valid = ['deep-teal', 'cream-yellow', 'burgundy', 'deep-purple'];
  const t = valid.includes(theme) ? theme : 'deep-teal';
  document.documentElement.setAttribute('data-theme', t);
  localStorage.setItem('chosen1_theme', t);
  document.querySelectorAll('[data-theme-pick]').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.themePick === t);
  });
}

/* ==================== DATA LOADING ==================== */
async function loadDashboard({ roundId = null, leagueId = null, refresh = false } = {}) {
  $('loading-banner').classList.remove('hidden');
  $('app-content').classList.add('hidden');
  try {
    const qs = new URLSearchParams();
    if (roundId) qs.set('round', roundId);
    if (leagueId != null) qs.set('league', String(leagueId));
    if (refresh) qs.set('refresh', '1');
    const res = await fetch(`/api/dashboard?${qs.toString()}`);
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    setDashboardData(data, leagueId ?? data.activeLeagueId);
  } catch (err) {
    $('loading-banner').textContent = `加载失败：${err.message}`;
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
    `Market Value = 0% · FPL ${src.fpl?.playerCount || 0}人 · WhoScored ${src.whoscored?.roundWindow || '—'} · GW16+ 全额吃池与结界引擎`;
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

  $('kpi-total-ev').textContent = `${strat.summary.totalEv.toFixed(1)}`;
  $('kpi-base-xp').textContent = `自身期望合计 ${strat.summary.totalBaseXp.toFixed(1)} 分 · 单场封顶 20`;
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
              <div class="rec-sub">${escapeHtml(p.teamAbbr)} · ${escapeHtml(p.pos)} · ${p.ownership}%</div>
            </div>
          </div>
          <div class="rec-metrics">
            <div class="rec-metric is-ev"><small>综合 EV</small><b>${p.ev.toFixed(2)}</b></div>
            <div class="rec-metric is-surv"><small>独选存活</small><b>${p.survivalPct}%</b></div>
            <div class="rec-metric"><small>自身 E[X]</small><b>${p.expectedOwnPts.toFixed(1)}</b></div>
            <div class="rec-metric"><small>全额池</small><b>+${p.expectedPoolShare.toFixed(1)}</b></div>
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

/* ==================== 02 · OPPONENT TOP-3 FORECASTS TAB (STAR VIEW!) ==================== */
function renderForecastsTab(bundle) {
  const list = bundle.opponentForecasts || [];
  const lgName = bundle.group?.name || '当前联赛';
  $('forecast-section-title').textContent = `GW${bundle.activeRound.event} · ${lgName} 逐对手选人概率预测`;
  $('forecast-league-pill').textContent = `${lgName} · ${list[0]?.opponents?.length || 0} 位具名对手`;

  if (!list.length) {
    $('forecast-fixture-pills').innerHTML = '';
    $('forecast-radar-banner').innerHTML = '<span class="muted">暂无本轮对手预测数据</span>';
    $('opp-forecast-cards').innerHTML = '';
    return;
  }

  if (!list.some(f => Number(f.fixtureId) === Number(state.selectedForecastFixtureId))) {
    state.selectedForecastFixtureId = list[0].fixtureId;
  }

  $('forecast-fixture-pills').innerHTML = list
    .map(
      f =>
        `<button type="button" class="fixture-pill ${Number(f.fixtureId) === Number(state.selectedForecastFixtureId) ? 'active' : ''}" data-fx-pill="${f.fixtureId}">${escapeHtml(f.matchLabel)}</button>`
    )
    .join('');

  $('forecast-fixture-pills').querySelectorAll('[data-fx-pill]').forEach(btn => {
    btn.addEventListener('click', () => {
      state.selectedForecastFixtureId = Number(btn.dataset.fxPill);
      renderForecastsTab(bundle);
    });
  });

  const fxForecast = list.find(f => Number(f.fixtureId) === Number(state.selectedForecastFixtureId)) || list[0];
  const mp = (bundle.activeStrategy?.matchPicks || []).find(m => Number(m.fixtureId) === Number(fxForecast.fixtureId));
  const myPick = mp?.pick || null;

  const hotspots = (fxForecast.forecastRadar?.mostTargetedPlayers || [])
    .slice(0, 3)
    .map(
      h =>
        `<div class="hotspot-item"><b>${escapeHtml(h.name)}</b> <span class="muted">${h.pos}/${h.ownership}%</span> · ${h.top3Mentions}人Top3 · 撞率 <b>${h.collideProbPct}%</b></div>`
    )
    .join('');

  $('forecast-radar-banner').innerHTML = `
    <div class="radar-col">
      <span class="eyebrow">PREDICTED COLLISION HOTSPOTS · ${escapeHtml(fxForecast.matchLabel)}</span>
      <div class="radar-hotspots">${hotspots || '<span class="muted">本场预测分散</span>'}</div>
    </div>
    ${
      myPick
        ? `<div class="counter-pick-box">
            <span class="eyebrow">OUR MATHEMATICAL BEST RESPONSE [${escapeHtml(bundle.activeStrategy.code)}]</span>
            <strong>${escapeHtml(myPick.name)} (${escapeHtml(myPick.teamAbbr)}/${escapeHtml(myPick.pos)})</strong>
            <small>${myPick.top3Mentions === 0 ? '✓ 0 位对手 Top-3 指向' : `⚠ ${myPick.top3Mentions} 位对手 Top-3 指向`} · 独选存活 ${myPick.survivalPct}% · 全额池 +${myPick.expectedPoolShare.toFixed(1)} · EV ${myPick.ev.toFixed(2)}</small>
          </div>`
        : ''
    }
  `;

  // Map extra profile traits (price / timing / dual-league) onto each opponent card cleanly
  const profileByName = new Map((bundle.opponents?.profiles || []).map(p => [String(p.name).toLowerCase(), p]));

  $('opp-forecast-cards').innerHTML = (fxForecast.opponents || [])
    .map(opp => {
      const prof = profileByName.get(String(opp.name).toLowerCase());
      const maxProb = Math.max(15, ...(opp.top3 || []).map(x => Number(x.probPct || 0)));
      const rowsHtml = (opp.top3 || [])
        .map(x => {
          const isClash = myPick && Number(x.playerId) === Number(myPick.id);
          const barW = Math.min(100, Math.max(8, (Number(x.probPct) / maxProb) * 100));
          return `
            <div class="prob-row">
              <div class="prob-row-head">
                <div>
                  <span class="prob-rank">#${x.rank}</span>
                  <span class="prob-player ${isClash ? 'is-clash' : ''}">${escapeHtml(x.name)}</span>
                  <span class="prob-meta">${escapeHtml(x.pos)} · ${x.ownership}%</span>
                </div>
                <span class="prob-pct">${x.probPct}%</span>
              </div>
              <div class="prob-bar-track"><div class="prob-bar-fill" style="width:${barW.toFixed(1)}%"></div></div>
            </div>
          `;
        })
        .join('');

      const footLeft = prof
        ? `${prof.posTag || '均衡'} · ${prof.priceTag || '—'}`
        : `样本权重 ${Math.round((opp.sampleWeight || 0) * 100)}%`;
      const footRight = prof?.timingTag && !prof.timingTag.includes('暂无') ? prof.timingTag : `长尾 ${opp.otherTailPct}%`;

      return `
        <article class="opp-card">
          <div class="opp-card-head">
            <div>
              <div class="opp-card-name">${escapeHtml(opp.name)}</div>
              <div class="opp-card-style">${escapeHtml(opp.styleTag || '社区先验')}</div>
            </div>
            <span class="opp-cov">Top-3 覆盖 ${opp.top3CoveragePct}%</span>
          </div>
          <div class="prob-rows">${rowsHtml}</div>
          <div class="opp-card-foot">
            <span>${escapeHtml(footLeft)}</span>
            <span>${escapeHtml(footRight)}</span>
          </div>
        </article>
      `;
    })
    .join('');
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
      .map(
        (o, idx) => `
        <tr data-audit-opp-idx="${idx}">
          <td><b>${escapeHtml(o.name)}</b> <small class="muted" style="margin-left:6px">${escapeHtml(o.styleTag || '')}</small></td>
          <td><b style="color:var(--accent)">${o.top3Hits}/${o.evaluated} (${o.top3HitRatePct}%)</b> <small class="muted">· Top-1 ${o.top1Hits}</small></td>
          <td>位置 ${o.posHitRatePct}% · 区间 ${o.zoneHitRatePct}%</td>
          <td class="muted">${o.avgBrier}</td>
          <td style="text-align:right"><button type="button" class="btn btn-ghost btn-sm" data-audit-opp-idx="${idx}">10场明细 →</button></td>
        </tr>
      `
      )
      .join('');

    auditBox.innerHTML = `
      <div class="block-head">
        <div>
          <p class="eyebrow">OPPONENT TOP-3 FORECAST AUDIT · ${escapeHtml(latestAudited?.roundId || '')}</p>
          <h2>对手 Top-3 预测命中率复盘</h2>
        </div>
        <span class="forecast-meta-pill">已复盘 ${c.evaluated} 条选人 · τ=${cal.temperature ?? 1}</span>
      </div>
      <div class="audit-kpi-grid">
        <div class="audit-kpi-cell"><span class="eyebrow">TOP-1 HIT</span><strong>${c.top1HitRatePct}%</strong><small>精确命中第 1 预测</small></div>
        <div class="audit-kpi-cell"><span class="eyebrow">TOP-3 HIT</span><strong style="color:var(--accent)">${c.top3HitRatePct}%</strong><small>预测覆盖 ${c.expectedTop3CoveragePct}%（偏差 ${gapStr}）</small></div>
        <div class="audit-kpi-cell"><span class="eyebrow">HOTSPOT RECALL</span><strong>${c.collisionRecallPct}%</strong><small>Top-5 命中 ${c.top5HitRatePct}%</small></div>
        <div class="audit-kpi-cell"><span class="eyebrow">BRIER / NLL</span><strong>${c.avgBrier}</strong><small>NLL ${c.avgNll} · 替补权重 ${cal.subBoost ?? 0.55}</small></div>
      </div>
      ${
        cal.iterationNotes?.length
          ? `<div class="loss-line"><b>迭代校准：</b>${escapeHtml(cal.iterationNotes[cal.iterationNotes.length - 1])}</div>`
          : ''
      }
      <div class="table-wrap">
        <table class="swiss-table">
          <thead>
            <tr><th>对手</th><th>Top-3 命中</th><th>位置 / 热度准度</th><th>Brier</th><th></th></tr>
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
            <span>#${s.pos} &nbsp; ${escapeHtml(s.name)}</span>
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
    if (payload.dashboard) setDashboardData(payload.dashboard, state.activeLeagueId);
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
  const tick = () => {
    const diff = Number(deadlineMs) - Date.now();
    if (isPassed || diff <= 0) {
      $('ddl-timer').textContent = '已截止';
      return;
    }
    const hrs = Math.floor(diff / 3_600_000);
    const mins = Math.floor((diff % 3_600_000) / 60_000);
    const secs = Math.floor((diff % 60_000) / 1000);
    $('ddl-timer').textContent = `${String(hrs).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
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
  document.querySelectorAll('[data-theme-pick]').forEach(btn => {
    btn.addEventListener('click', () => applyTheme(btn.dataset.themePick));
  });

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
  $('quick-sync-top').addEventListener('click', openSubmitDialog);
  $('submit-lineup').addEventListener('click', openSubmitDialog);
  $('confirm-submit-lineup').addEventListener('click', executeSubmitToChosen1);
  $('cancel-submit').addEventListener('click', () => $('submit-confirm-dialog').close());
  $('close-submit').addEventListener('click', () => $('submit-confirm-dialog').close());
  $('close-detail').addEventListener('click', () => $('detail-dialog').close());
  $('close-audit-opp').addEventListener('click', () => $('audit-opp-dialog').close());
}

applyTheme(localStorage.getItem('chosen1_theme') || 'deep-teal');
bindEvents();
loadDashboard();
