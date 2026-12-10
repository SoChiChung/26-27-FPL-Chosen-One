const state = {
  dashboard: null,
  activeRoundId: null,
  activeViewTab: 'recommended',
  pendingPrefs: false,
  mustHaveIds: [],
  excludeIds: [],

  // Recommended Strategy 5-per-page Carousel
  recPage: 0,
  recHovered: false,
  recTimer: null,

  // Per-Match Expected Score Top 5 Dual-Match Carousel
  top5Page: 0,
  top5FilterFixtureId: '',
  top5Hovered: false,
  top5Timer: null,

  // Candidate Pool Sorting & Pagination
  sortKey: 'ev',
  sortDir: 'desc',
  candidatePage: 1,
  candidatePageSize: 15,

  countdownTimer: null,
};

const $ = id => document.getElementById(id);

function escapeHtml(val) {
  return String(val ?? '').replace(/[&<>"']/g, ch => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[ch]));
}

function showToast(msg, ms = 3200) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => el.classList.remove('show'), ms);
}

function formatDateShort(ts) {
  if (!ts) return '—';
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '—';
  return new Intl.DateTimeFormat('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(d);
}

/* FPL Official Portrait Helper with automatic secondary URL & initials fallback */
function playerAvatarHtml(player, sizeClass = 'avatar-sm') {
  const code = Number(player?.code);
  const initials = escapeHtml((player?.name || '?').slice(0, 2).toUpperCase());
  if (!code || !Number.isFinite(code)) {
    return `<span class="avatar-wrap ${sizeClass}"><span class="avatar-fallback">${initials}</span></span>`;
  }
  const primary = `https://resources.premierleague.com/premierleague25/photos/players/110x140/${code}.png`;
  const fallback = `https://resources.premierleague.com/premierleague/photos/players/110x140/p${code}.png`;
  return `
    <span class="avatar-wrap ${sizeClass}">
      <img
        class="avatar-img"
        src="${primary}"
        data-fallback="${fallback}"
        data-initials="${initials}"
        alt="${escapeHtml(player?.name || '')}"
        loading="lazy"
        decoding="async"
      >
    </span>
  `;
}

// Global portrait fallback handler (primary -> legacy p{code}.png -> initials badge)
document.addEventListener(
  'error',
  e => {
    const img = e.target;
    if (!(img instanceof HTMLImageElement) || !img.classList.contains('avatar-img')) return;
    if (!img.dataset.triedFallback && img.dataset.fallback) {
      img.dataset.triedFallback = '1';
      img.src = img.dataset.fallback;
    } else {
      const wrap = img.parentElement;
      if (wrap) {
        wrap.innerHTML = `<span class="avatar-fallback">${escapeHtml(img.dataset.initials || '?')}</span>`;
      }
    }
  },
  true
);

/* Palette & Font Scale */
const PALETTE_META_COLOR = {
  teal: '#0B3B3C',
  burgundy: '#3D1219',
  butter: '#FDD77A',
  purple: '#1F0E5C',
};

function applyPalette(palette) {
  const valid = PALETTE_META_COLOR[palette] ? palette : 'teal';
  if (valid === 'burgundy') {
    delete document.documentElement.dataset.theme;
  } else {
    document.documentElement.dataset.theme = valid;
  }
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', PALETTE_META_COLOR[valid]);
}

function initAppearance() {
  const savedPalette = localStorage.getItem('c1:palette:v2') || 'teal';
  const savedFont = localStorage.getItem('c1:font') || 'normal';
  const palSel = $('theme-palette');
  if (palSel) {
    palSel.value = PALETTE_META_COLOR[savedPalette] ? savedPalette : 'teal';
    applyPalette(palSel.value);
    palSel.addEventListener('change', e => {
      localStorage.setItem('c1:palette:v2', e.target.value);
      applyPalette(e.target.value);
    });
  }
  $('font-scale').value = savedFont;
  document.documentElement.dataset.font = savedFont;
  $('font-scale').addEventListener('change', e => {
    localStorage.setItem('c1:font', e.target.value);
    document.documentElement.dataset.font = e.target.value;
  });
}

/* Fetch Dashboard */
async function fetchDashboard({ roundId = null, refresh = false } = {}) {
  $('loading-card').classList.remove('hidden');
  const params = new URLSearchParams();
  if (roundId) params.set('round', roundId);
  if (refresh) params.set('refresh', '1');
  try {
    const res = await fetch(`/api/dashboard?${params.toString()}`);
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || `加载失败 (${res.status})`);
    setDashboardData(data);
  } catch (err) {
    $('live-state').textContent = '数据连接异常';
    $('live-detail').textContent = err.message;
    showToast(`加载失败: ${err.message}`, 4500);
  } finally {
    $('loading-card').classList.add('hidden');
  }
}

function setDashboardData(data) {
  state.dashboard = data;
  state.activeRoundId = data.activeRound.id;
  state.mustHaveIds = [...(data.roundConstraints?.mustHaveIds || [])];
  state.excludeIds = [...(data.roundConstraints?.excludeIds || [])];
  state.pendingPrefs = false;
  state.recPage = 0;
  state.top5Page = 0;
  $('pending-hint').classList.add('hidden');
  $('apply-prefs').classList.remove('is-pending');

  $('dashboard').classList.remove('hidden');
  renderHeaderAndSources(data);
  renderGwTabs(data);
  syncDecisionToolbarControls(data);
  renderMainStrategyCard(data);
  renderTop5Section(data);
  populatePoolFilters(data);
  renderCandidateTable();
  renderWhatIfLeaderboard(data);
  renderSidebar(data);
  startDdlCountdown(data.activeRound.deadline, data.activeRound.isDeadlinePassed);
  startRecAutoplay();
  startTop5Autoplay();
}

function renderHeaderAndSources(data) {
  $('account-name').textContent = data.account?.name || 'CHOSEN ONE';
  $('generated-at').textContent = formatDateShort(data.generatedAt);
  const gSize = data.group?.size || data.preferences?.groupSizeK || 8;
  $('group-badge').innerHTML = `<i></i> 官方 ${gSize} 人分组 · What-If 5 方案并行`;

  const s = data.sources || {};
  $('live-state').textContent = `账号已连接 · GW${data.activeRound.event}`;
  $('live-detail').textContent = data.activeRound.isDeadlinePassed
    ? '当前轮次已截止锁定，可复盘 What-If 表现'
    : '截止前可随时调整策略并一键加密同步';

  $('fresh-fpl').textContent = s.fpl?.ok ? `${s.fpl.playerCount} 名球员就绪` : '未就绪';
  const oddsParts = [];
  if (s.oddsElevenify?.hasElevenifyThisGw) oddsParts.push('Elevenify ✓');
  if (s.oddsElevenify?.hasLiveOddsThisGw) oddsParts.push('赔率 ✓');
  $('fresh-odds').textContent = oddsParts.length ? oddsParts.join(' · ') : 'FDR 回退';
  $('fresh-ws').textContent = s.whoscored?.ok
    ? `${s.whoscored.roundWindow} (${s.whoscored.matchedPlayers}人)`
    : '未加载';
}

function renderGwTabs(data) {
  const wrap = $('gw-tabs');
  wrap.innerHTML = (data.rounds || [])
    .map(r => {
      const active = r.id === data.activeRound.id ? 'active' : '';
      const tag = r.final ? '已结算' : r.isUpcoming ? '待提交' : '进行中';
      return `<button type="button" class="date-tab ${active}" data-round="${escapeHtml(r.id)}">GW${r.event} <small>(${tag})</small></button>`;
    })
    .join('');

  wrap.querySelectorAll('.date-tab').forEach(btn => {
    btn.addEventListener('click', () => {
      const rid = btn.dataset.round;
      if (rid && rid !== state.activeRoundId) {
        state.candidatePage = 1;
        state.top5FilterFixtureId = '';
        fetchDashboard({ roundId: rid });
      }
    });
  });

  $('round-meta').textContent = `GW${data.activeRound.event} · 共 ${data.activeRound.fixtureCount} 场比赛 · 截止 ${formatDateShort(data.activeRound.deadline)}`;
}

function syncDecisionToolbarControls(data) {
  const prefs = data.preferences || {};
  const activeStrat = data.activeStrategy || {};
  $('strategy-mode').value = prefs.selectedMode || 'balanced_v1';
  $('group-size-k').value = prefs.groupSizeK ?? data.group?.size ?? 8;

  const w =
    prefs.selectedMode === 'custom'
      ? prefs.customStrategy?.weights || activeStrat.weights
      : activeStrat.weights || { fpl: 0.35, elevenify: 0.25, odds: 0.15, whoscored: 0.25 };

  const alpha =
    prefs.selectedMode === 'custom'
      ? prefs.customStrategy?.antiCollisionAlpha ?? 1.0
      : activeStrat.antiCollisionAlpha ?? 1.0;

  $('anti-alpha').value = alpha;
  setWeightInputs('fpl', Math.round((w.fpl || 0) * 100));
  setWeightInputs('elevenify', Math.round((w.elevenify || 0) * 100));
  setWeightInputs('odds', Math.round((w.odds || 0) * 100));
  setWeightInputs('whoscored', Math.round((w.whoscored || 0) * 100));

  renderConstraintChips();
}

function setWeightInputs(key, val) {
  $(`w-${key}`).value = val;
  $(`w-${key}-num`).value = val;
  $(`w-${key}-pct`).textContent = `${val}%`;
}

function markPrefsPending(switchToCustom = false) {
  if (switchToCustom && $('strategy-mode').value !== 'custom') {
    $('strategy-mode').value = 'custom';
  }
  state.pendingPrefs = true;
  $('pending-hint').classList.remove('hidden');
  $('apply-prefs').classList.add('is-pending');
}

function getAllRoundCandidatesMap() {
  const map = new Map();
  const strat = state.dashboard?.activeStrategy;
  if (!strat) return map;
  for (const mp of strat.matchPicks || []) {
    const matchLabel = `${mp.homeTeam.abbr} vs ${mp.awayTeam.abbr}`;
    for (const c of mp.allCandidates || mp.topCandidates || []) {
      map.set(c.id, { ...c, fixtureId: mp.fixtureId, matchLabel });
    }
  }
  return map;
}

function renderConstraintChips() {
  const pMap = getAllRoundCandidatesMap();
  $('must-chips').innerHTML = state.mustHaveIds.length
    ? state.mustHaveIds
        .map(id => {
          const p = pMap.get(Number(id));
          const label = p ? `${p.name} (${p.teamAbbr})` : `#${id}`;
          return `<span class="chip">${escapeHtml(label)}<button type="button" data-rm-must="${id}">×</button></span>`;
        })
        .join('')
    : '<small>无</small>';

  $('exclude-chips').innerHTML = state.excludeIds.length
    ? state.excludeIds
        .map(id => {
          const p = pMap.get(Number(id));
          const label = p ? `${p.name} (${p.teamAbbr})` : `#${id}`;
          return `<span class="chip is-exclude">${escapeHtml(label)}<button type="button" data-rm-exc="${id}">×</button></span>`;
        })
        .join('')
    : '<small>无</small>';

  $('must-chips').querySelectorAll('[data-rm-must]').forEach(btn => {
    btn.addEventListener('click', () => {
      const id = Number(btn.dataset.rmMust);
      state.mustHaveIds = state.mustHaveIds.filter(x => x !== id);
      renderConstraintChips();
      markPrefsPending(false);
    });
  });
  $('exclude-chips').querySelectorAll('[data-rm-exc]').forEach(btn => {
    btn.addEventListener('click', () => {
      const id = Number(btn.dataset.rmExc);
      state.excludeIds = state.excludeIds.filter(x => x !== id);
      renderConstraintChips();
      markPrefsPending(false);
    });
  });
}

/* ============================================================
 * 1. Main Recommended Strategy Card (5 Players / Page Carousel)
 * ============================================================ */
function renderMainStrategyCard(data) {
  const strat = data.activeStrategy;
  const subComp = data.submitted?.comparison || {};
  $('active-strat-code').textContent = `${strat.code} · ${strat.id.toUpperCase()}`;
  $('active-gw-label').textContent = `GW${data.activeRound.event}`;
  $('active-strat-title').textContent = `GW${data.activeRound.event} · ${strat.name}`;
  $('active-strat-badge').textContent = strat.badge;
  $('active-strat-desc').textContent = strat.description;
  $('submitted-count-badge').textContent = `${subComp.submittedCount || 0}/${subComp.totalFixtures || 0}`;

  $('kpi-total-ev').textContent = `${strat.summary.totalEv.toFixed(1)} 分`;
  $('kpi-base-xp').textContent = `自身期望合计 ${strat.summary.totalBaseXp.toFixed(1)} 分 · 单场上限 20`;
  $('kpi-survival').textContent = `${strat.summary.avgSurvivalPct.toFixed(1)}%`;
  $('kpi-group-k').textContent = `按 K=${data.preferences.groupSizeK || data.group?.size || 8} 人小组博弈估算`;
  $('kpi-pool-gain').textContent = `+${strat.summary.expectedCollisionGain.toFixed(1)} 分`;

  const banner = $('sync-diff-banner');
  const dot = $('sync-dot');
  const statusText = $('sync-status-text');
  const submitBtn = $('submit-lineup');
  const topQuickBtn = $('quick-sync-top');

  const ddlPassed = data.activeRound.isDeadlinePassed;
  submitBtn.disabled = ddlPassed;
  topQuickBtn.disabled = ddlPassed;

  if (subComp.isSynced) {
    banner.className = 'sync-diff-banner is-synced';
    banner.textContent = `✓ 当前 Chosen 1 账号已提交选人与 [${strat.code}] ${strat.name} 完全一致（${subComp.submittedCount}/${subComp.totalFixtures} 场）。`;
    dot.className = 'confidence-dot is-synced';
    statusText.textContent = `已同步 (${subComp.submittedCount}/${subComp.totalFixtures} 场一致)`;
  } else if (subComp.submittedCount > 0) {
    banner.className = 'sync-diff-banner';
    const diffPreview = (subComp.diffs || [])
      .slice(0, 4)
      .map(d => `${d.matchLabel}: 账号「${d.submittedName}」→ 推荐「${d.recommendedName}」`)
      .join('；');
    banner.textContent = `账号已存 ${subComp.submittedCount} 场，与当前 [${strat.code}] 方案有 ${subComp.diffs.length} 场差异（${diffPreview}${subComp.diffs.length > 4 ? '…' : ''}）。`;
    dot.className = 'confidence-dot';
    statusText.textContent = `待更新同步（${subComp.diffs.length} 场与当前推荐不同）`;
  } else {
    banner.className = 'sync-diff-banner';
    banner.textContent = ddlPassed
      ? `GW${data.activeRound.event} 已过截止时间（账号本轮未提交选人）。`
      : `Chosen 1 账号本轮尚未保存任何选人，确认无误后点击「同步到 Chosen 1 账号」即可加密同步。`;
    dot.className = 'confidence-dot';
    statusText.textContent = ddlPassed ? '本轮已截止' : '尚未提交到 Chosen 1 账号';
  }

  renderRecommendedCarouselPage();
  renderSubmittedView(data);
  renderMatrixView(data);
  switchLineupTab(state.activeViewTab);
}

function renderRecommendedCarouselPage() {
  const data = state.dashboard;
  const picks = data?.activeStrategy?.matchPicks || [];
  const pageSize = 5;
  const totalPages = Math.max(1, Math.ceil(picks.length / pageSize));
  state.recPage = ((state.recPage % totalPages) + totalPages) % totalPages;

  const start = state.recPage * pageSize;
  const end = Math.min(picks.length, start + pageSize);
  const slice = picks.slice(start, end);

  $('rec-page-label').textContent = `第 ${state.recPage + 1} / ${totalPages} 页 · 场次 ${start + 1}–${end}（共 ${picks.length} 场）`;
  $('rec-dots').innerHTML = Array.from({ length: totalPages }, (_, idx) =>
    `<button type="button" class="carousel-dot ${idx === state.recPage ? 'active' : ''}" data-rec-dot="${idx}" aria-label="切换到第 ${idx + 1} 页"></button>`
  ).join('');

  $('rec-dots').querySelectorAll('[data-rec-dot]').forEach(btn => {
    btn.addEventListener('click', () => {
      state.recPage = Number(btn.dataset.recDot);
      renderRecommendedCarouselPage();
    });
  });

  $('rec-cards-grid').innerHTML = slice
    .map(mp => {
      const p = mp.pick;
      const subId = data.submitted?.picks?.[mp.fixtureId];
      const isSynced = subId != null && Number(subId) === Number(p.id);
      const chalk = (mp.topChalkPlayers || [])
        .slice(0, 2)
        .map(c => `${c.name} ${c.oppPickProbPct}%`)
        .join(' / ');
      return `
        <div class="rec-player-card" data-fixture-detail="${mp.fixtureId}">
          <div class="rec-card-top">
            <span class="rec-match-title">${escapeHtml(mp.homeTeam.abbr)} vs ${escapeHtml(mp.awayTeam.abbr)}</span>
            <span class="arch-badge arch-${mp.archetype}">${mp.archetype}类</span>
          </div>
          <div class="rec-card-hero">
            ${playerAvatarHtml(p, 'avatar-lg')}
            <div class="rec-card-ident">
              <strong title="${escapeHtml(p.fullName)}">${escapeHtml(p.name)}</strong>
              <div class="rec-card-badges">
                <span class="pos-tag">${escapeHtml(p.teamAbbr)} · ${escapeHtml(p.pos)}</span>
                ${isSynced ? '<span class="synced-tag">已同步</span>' : ''}
                ${p.tacticalTag ? `<span class="ws-tag">${escapeHtml(p.tacticalTag)}</span>` : ''}
              </div>
            </div>
          </div>
          <div class="rec-card-kpis">
            <div class="rec-kpi is-ev">
              <small>综合 EV</small>
              <b>${p.ev.toFixed(2)}</b>
            </div>
            <div class="rec-kpi is-surv">
              <small>独选存活</small>
              <b>${p.survivalPct}%</b>
            </div>
            <div class="rec-kpi">
              <small>自身 E[X]</small>
              <b>${p.expectedOwnPts.toFixed(2)}</b>
            </div>
            <div class="rec-kpi">
              <small>分池红利</small>
              <b>+${p.expectedPoolShare.toFixed(2)}</b>
            </div>
          </div>
          <div class="rec-card-foot" title="避开热门: ${escapeHtml(chalk)} · 备选: ${escapeHtml(mp.backup?.name || '—')}">
            持有 ${p.ownership}% · 避热 ${escapeHtml(chalk || '—')}
          </div>
        </div>
      `;
    })
    .join('');

  $('rec-cards-grid').querySelectorAll('[data-fixture-detail]').forEach(card => {
    card.addEventListener('click', () => openFixtureDetailModal(Number(card.dataset.fixtureDetail)));
  });
}

function updateRecAutoplayBadge() {
  const pill = $('rec-autoplay-pill');
  if (state.recHovered) {
    pill.textContent = '❚❚ 悬停已暂停';
    pill.classList.add('is-paused');
  } else {
    pill.textContent = '● 自动轮播中（悬停暂停）';
    pill.classList.remove('is-paused');
  }
}

function startRecAutoplay() {
  clearInterval(state.recTimer);
  state.recTimer = setInterval(() => {
    if (state.recHovered || state.activeViewTab !== 'recommended' || !state.dashboard) return;
    const picks = state.dashboard.activeStrategy?.matchPicks || [];
    if (picks.length <= 5) return;
    state.recPage++;
    renderRecommendedCarouselPage();
  }, 5500);
}

function renderSubmittedView(data) {
  const strat = data.activeStrategy;
  const subRows = data.submitted?.matchPicks || [];
  $('picks-view-submitted').innerHTML = subRows
    .map(row => {
      const sp = row.pickedPlayer;
      const recPick = strat.matchPicks.find(m => Number(m.fixtureId) === Number(row.fixtureId))?.pick;
      const same = sp && recPick && Number(sp.id) === Number(recPick.id);
      return `
        <div class="match-pick-row" data-fixture-detail="${row.fixtureId}">
          <div>
            <b>${escapeHtml(row.homeTeam.abbr)} vs ${escapeHtml(row.awayTeam.abbr)}</b>
            <small class="muted" style="display:block">${formatDateShort(row.kickoff)}</small>
          </div>
          <div class="picked-with-avatar">
            ${sp ? playerAvatarHtml(sp, 'avatar-sm') : ''}
            <div>
              <strong>${sp ? escapeHtml(sp.name) : '（未选择）'}</strong>
              ${sp ? `<span class="pos-tag">${escapeHtml(sp.teamAbbr)} · ${escapeHtml(sp.pos)}</span>` : ''}
              <small class="muted" style="display:block">${same ? '✓ 与当前推荐一致' : recPick ? `推荐：${escapeHtml(recPick.name)} (${recPick.ev.toFixed(2)} EV)` : ''}</small>
            </div>
          </div>
          <div class="stat-col"><small>FPL 持有</small><b>${sp ? `${sp.ownership}%` : '—'}</b></div>
          <div class="stat-col"><small>独选存活</small><b>${sp?.survivalPct != null ? `${sp.survivalPct}%` : '—'}</b></div>
          <div class="stat-col"><small>自身 E[X]</small><b>${sp?.expectedOwnPts != null ? sp.expectedOwnPts.toFixed(2) : '—'}</b></div>
          <div class="stat-col is-ev"><small>综合 EV</small><b>${sp?.ev != null ? sp.ev.toFixed(2) : '—'}</b></div>
          <div style="text-align:right;color:var(--muted)">›</div>
        </div>
      `;
    })
    .join('');

  $('picks-view-submitted').querySelectorAll('[data-fixture-detail]').forEach(row => {
    row.addEventListener('click', () => openFixtureDetailModal(Number(row.dataset.fixtureDetail)));
  });
}

function renderMatrixView(data) {
  const sKeys = ['balanced_v1', 'elevenify_odds', 'whoscored_lane', 'fortress_antichalk', 'ceiling_supersub'].filter(
    k => data.allStrategies?.[k]
  );
  const baseMatches = data.activeStrategy?.matchPicks || [];
  $('picks-view-matrix').innerHTML = `
    <table class="matrix-table">
      <thead>
        <tr>
          <th>场次对阵</th>
          ${sKeys.map(k => `<th>[${escapeHtml(data.allStrategies[k].code)}] ${escapeHtml(data.allStrategies[k].name)}</th>`).join('')}
        </tr>
      </thead>
      <tbody>
        ${baseMatches
          .map(mp => {
            const picks = sKeys.map(k => data.allStrategies[k].matchPicks.find(x => x.fixtureId === mp.fixtureId)?.pick);
            const consensus = new Set(picks.map(p => p?.id)).size <= 2;
            return `
              <tr>
                <td><b>${escapeHtml(mp.homeTeam.abbr)} vs ${escapeHtml(mp.awayTeam.abbr)}</b> <small class="muted">(${mp.archetype})</small></td>
                ${picks
                  .map(
                    p => `<td class="${consensus ? 'is-same' : ''}">
                      <b>${escapeHtml(p?.name || '—')}</b> <small class="muted">${escapeHtml(p?.teamAbbr || '')}/${escapeHtml(p?.pos || '')}</small><br>
                      <small class="muted">EV ${p ? p.ev.toFixed(2) : '—'} · 存 ${p ? p.survivalPct : '—'}%</small>
                    </td>`
                  )
                  .join('')}
              </tr>
            `;
          })
          .join('')}
      </tbody>
    </table>
  `;
}

function switchLineupTab(tab) {
  state.activeViewTab = tab;
  document.querySelectorAll('.lineup-view-tab').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.tab === tab);
  });
  $('picks-view-recommended').classList.toggle('hidden', tab !== 'recommended');
  $('picks-view-submitted').classList.toggle('hidden', tab !== 'submitted');
  $('picks-view-matrix').classList.toggle('hidden', tab !== 'matrix');
}

/* ============================================================
 * 2. Per-Match Expected Score TOP 5 (Dual-Fixture Marquee)
 * ============================================================ */
function renderTop5Section(data) {
  const picks = data.activeStrategy?.matchPicks || [];
  const sel = $('top5-fixture-filter');
  sel.innerHTML = [
    '<option value="">全部场次（双场自动轮播）</option>',
    ...picks.map(
      mp =>
        `<option value="${mp.fixtureId}">${escapeHtml(mp.homeTeam.abbr)} vs ${escapeHtml(mp.awayTeam.abbr)} (${escapeHtml(mp.homeTeam.name)} vs ${escapeHtml(mp.awayTeam.name)})</option>`
    ),
  ].join('');
  sel.value = state.top5FilterFixtureId;
  renderTop5DualSlide();
}

function renderTop5DualSlide() {
  const picks = state.dashboard?.activeStrategy?.matchPicks || [];
  const filtered = state.top5FilterFixtureId
    ? picks.filter(m => String(m.fixtureId) === String(state.top5FilterFixtureId))
    : picks;

  const perSlide = state.top5FilterFixtureId ? 1 : 2;
  const totalSlides = Math.max(1, Math.ceil(filtered.length / perSlide));
  state.top5Page = ((state.top5Page % totalSlides) + totalSlides) % totalSlides;

  const start = state.top5Page * perSlide;
  const slideMatches = filtered.slice(start, start + perSlide);

  $('top5-dots').innerHTML = Array.from({ length: totalSlides }, (_, idx) =>
    `<button type="button" class="carousel-dot ${idx === state.top5Page ? 'active' : ''}" data-top5-dot="${idx}" aria-label="切换到第 ${idx + 1} 组"></button>`
  ).join('');
  $('top5-dots').querySelectorAll('[data-top5-dot]').forEach(btn => {
    btn.addEventListener('click', () => {
      state.top5Page = Number(btn.dataset.top5Dot);
      renderTop5DualSlide();
    });
  });

  const grid = $('top5-dual-grid');
  grid.classList.toggle('is-single', slideMatches.length === 1);

  grid.innerHTML = slideMatches
    .map(mp => {
      const top5 = mp.topExpected5 || (mp.topCandidates || []).slice(0, 5);
      return `
        <section class="top5-match-panel">
          <div class="top5-match-head">
            <div>
              <b>${escapeHtml(mp.homeTeam.abbr)} vs ${escapeHtml(mp.awayTeam.abbr)}</b>
              <small class="muted" style="margin-left:6px">${escapeHtml(mp.homeTeam.name)} vs ${escapeHtml(mp.awayTeam.name)}</small>
            </div>
            <span class="arch-badge arch-${mp.archetype}">${mp.archetype}类 · ${escapeHtml(mp.archetypeLabel.split('（')[0])}</span>
          </div>
          <div class="top5-list">
            ${top5
              .map(
                (p, i) => `
              <div class="top5-row" data-top5-fx="${mp.fixtureId}">
                <span class="top5-rank">#${i + 1}</span>
                ${playerAvatarHtml(p, 'avatar-md')}
                <div class="top5-pinfo">
                  <b>${escapeHtml(p.name)} <span class="pos-tag">${escapeHtml(p.teamAbbr)}·${escapeHtml(p.pos)}</span></b>
                  <small>持有 ${p.ownership}% · FPL ${p.experts90.fpl} / Elv ${p.experts90.elevenify} / WS ${p.experts90.whoscored}${p.tacticalTag ? ` · ${escapeHtml(p.tacticalTag)}` : ''}</small>
                </div>
                <div class="top5-metric is-xp">
                  <small>预期分</small>
                  <b>${p.expectedOwnPts.toFixed(2)}</b>
                </div>
                <div class="top5-metric is-surv">
                  <small>存活率</small>
                  <b>${p.survivalPct}%</b>
                </div>
                <div class="top5-metric">
                  <small>综合 EV</small>
                  <b>${p.ev.toFixed(2)}</b>
                </div>
              </div>
            `
              )
              .join('')}
          </div>
        </section>
      `;
    })
    .join('');

  grid.querySelectorAll('[data-top5-fx]').forEach(row => {
    row.addEventListener('click', () => openFixtureDetailModal(Number(row.dataset.top5Fx)));
  });
}

function updateTop5AutoplayBadge() {
  const pill = $('top5-autoplay-pill');
  if (state.top5FilterFixtureId) {
    pill.textContent = '已锁定单场筛选';
    pill.classList.add('is-paused');
  } else if (state.top5Hovered) {
    pill.textContent = '❚❚ 悬停已暂停';
    pill.classList.add('is-paused');
  } else {
    pill.textContent = '● 自动轮播中（悬停暂停）';
    pill.classList.remove('is-paused');
  }
}

function startTop5Autoplay() {
  clearInterval(state.top5Timer);
  state.top5Timer = setInterval(() => {
    if (state.top5Hovered || state.top5FilterFixtureId || !state.dashboard) return;
    const picks = state.dashboard.activeStrategy?.matchPicks || [];
    if (picks.length <= 2) return;
    state.top5Page++;
    renderTop5DualSlide();
  }, 6000);
}

/* ============================================================
 * 3. Candidate Pool (Team Filter + Clickable Column Sorting + Portraits)
 * ============================================================ */
function populatePoolFilters(data) {
  // Team filter
  const teamSel = $('filter-team');
  const prevTeam = teamSel.value;
  teamSel.innerHTML = [
    '<option value="">全部球队</option>',
    ...(data.teamsPlaying || []).map(
      t => `<option value="${escapeHtml(t.abbr)}">${escapeHtml(t.abbr)} · ${escapeHtml(t.name)}</option>`
    ),
  ].join('');
  if ([...teamSel.options].some(o => o.value === prevTeam)) teamSel.value = prevTeam;

  // Fixture filter
  const fxSel = $('filter-fixture');
  const prevFx = fxSel.value;
  fxSel.innerHTML = [
    '<option value="">全部场次</option>',
    ...(data.activeStrategy?.matchPicks || []).map(
      mp => `<option value="${mp.fixtureId}">${escapeHtml(mp.homeTeam.abbr)} vs ${escapeHtml(mp.awayTeam.abbr)}</option>`
    ),
  ].join('');
  if ([...fxSel.options].some(o => o.value === prevFx)) fxSel.value = prevFx;
}

function getCandidateSortValue(c, key) {
  switch (key) {
    case 'ownership': return c.ownership;
    case 'survival': return c.survivalPct;
    case 'whoscored': return c.experts90.whoscored;
    case 'elevenify': return c.experts90.elevenify;
    case 'fpl': return c.experts90.fpl;
    case 'odds': return c.experts90.odds;
    case 'ownPts': return c.expectedOwnPts;
    case 'pool': return c.expectedPoolShare;
    case 'ev':
    default: return c.ev;
  }
}

function updateSortHeaderIndicators() {
  document.querySelectorAll('.pool-table th.sortable').forEach(th => {
    const key = th.dataset.sort;
    const ind = th.querySelector('.sort-ind');
    if (key === state.sortKey) {
      th.classList.add('is-active-sort');
      if (ind) ind.textContent = state.sortDir === 'desc' ? '▼' : '▲';
    } else {
      th.classList.remove('is-active-sort');
      if (ind) ind.textContent = '⇅';
    }
  });
}

function renderCandidateTable() {
  const strat = state.dashboard?.activeStrategy;
  if (!strat) return;
  const teamFilter = $('filter-team').value;
  const fxFilter = $('filter-fixture').value;
  const posFilter = $('filter-pos').value;
  const nameFilter = $('filter-name').value.trim().toLowerCase();

  let rows = [];
  for (const mp of strat.matchPicks || []) {
    if (fxFilter && String(mp.fixtureId) !== String(fxFilter)) continue;
    const matchLabel = `${mp.homeTeam.abbr} vs ${mp.awayTeam.abbr}`;
    for (const c of mp.allCandidates || mp.topCandidates || []) {
      if (teamFilter && c.teamAbbr !== teamFilter) continue;
      if (posFilter && c.pos !== posFilter) continue;
      if (nameFilter && !`${c.name} ${c.fullName} ${c.teamAbbr}`.toLowerCase().includes(nameFilter)) continue;
      rows.push({ ...c, fixtureId: mp.fixtureId, matchLabel, isPicked: mp.pick?.id === c.id });
    }
  }

  const mult = state.sortDir === 'asc' ? 1 : -1;
  rows.sort((a, b) => {
    const diff = getCandidateSortValue(a, state.sortKey) - getCandidateSortValue(b, state.sortKey);
    if (Math.abs(diff) > 1e-6) return diff * mult;
    return b.ev - a.ev;
  });

  updateSortHeaderIndicators();

  const totalPages = Math.max(1, Math.ceil(rows.length / state.candidatePageSize));
  state.candidatePage = Math.min(state.candidatePage, totalPages);
  const start = (state.candidatePage - 1) * state.candidatePageSize;
  const slice = rows.slice(start, start + state.candidatePageSize);

  $('candidate-rows').innerHTML = slice.length
    ? slice
        .map(
          c => `
        <tr data-cand-fx="${c.fixtureId}" style="cursor:pointer">
          <td>
            <div class="pool-player-cell">
              ${playerAvatarHtml(c, 'avatar-sm')}
              <div>
                <b>${escapeHtml(c.name)}</b>
                <span class="pos-tag">${escapeHtml(c.teamAbbr)}·${escapeHtml(c.pos)}</span>
                ${c.isPicked ? '<span class="synced-tag">本轮推荐</span>' : ''}
                ${c.tacticalTag ? `<span class="ws-tag">${escapeHtml(c.tacticalTag)}</span>` : ''}
              </div>
            </div>
          </td>
          <td>${escapeHtml(c.matchLabel)}</td>
          <td>${c.ownership}%</td>
          <td style="color:var(--green);font-weight:700">${c.survivalPct}%</td>
          <td>${c.experts90.whoscored}</td>
          <td>${c.experts90.elevenify}</td>
          <td>${c.expectedOwnPts.toFixed(2)}</td>
          <td>+${c.expectedPoolShare.toFixed(2)}</td>
          <td><b style="color:var(--accent)">${c.ev.toFixed(2)}</b></td>
        </tr>
      `
        )
        .join('')
    : '<tr><td colspan="9" class="muted" style="text-align:center;padding:24px">当前筛选条件下无匹配球员</td></tr>';

  $('candidate-rows').querySelectorAll('[data-cand-fx]').forEach(tr => {
    tr.addEventListener('click', () => openFixtureDetailModal(Number(tr.dataset.candFx)));
  });

  $('candidate-page-info').textContent = `共 ${rows.length} 名候选球员 · 第 ${state.candidatePage} / ${totalPages} 页`;
  $('cand-prev').disabled = state.candidatePage <= 1;
  $('cand-next').disabled = state.candidatePage >= totalPages;
}

/* ============================================================
 * 4. What-If 5-Strategy Leaderboard
 * ============================================================ */
function renderWhatIfLeaderboard(data) {
  const wf = data.whatIf || {};
  $('whatif-rounds-badge').textContent = `已锁定 ${wf.totalRoundsTracked || 0} 轮 · 已结算 ${wf.totalRoundsScored || 0} 轮`;

  const rows = wf.leaderboard || [];
  $('whatif-leaderboard-rows').innerHTML = rows
    .map((r, idx) => {
      const currEv = data.allStrategies?.[r.id]?.summary?.totalEv;
      const isCurrent = data.activeStrategyId === r.id;
      return `
        <tr>
          <td><b>#${idx + 1}</b></td>
          <td>
            <b>[${escapeHtml(r.code)}] ${escapeHtml(r.name)}</b>
            <small class="muted" style="display:block">${escapeHtml(r.badge)}</small>
          </td>
          <td>${r.roundsEvaluated} 轮</td>
          <td><b style="color:var(--accent);font-size:1rem">${r.totalPoints.toFixed(1)}</b></td>
          <td>${r.avgPoints.toFixed(1)}</td>
          <td><b>${r.firstPlaceCount}</b> 次</td>
          <td>${r.uniqueRatePct}% <small class="muted">(${r.uniqueHits}独/${r.collisions}撞)</small></td>
          <td>${currEv != null ? `${currEv.toFixed(1)} EV` : '—'}</td>
          <td>
            ${
              isCurrent
                ? '<span class="formation-pill">当前启用</span>'
                : `<button type="button" class="button button-subtle" style="padding:5px 10px;font-size:0.78rem" data-use-strat="${escapeHtml(r.id)}">设为当前</button>`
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

  const scoredRounds = (wf.rounds || []).filter(r => r.outcomes);
  if (!scoredRounds.length) {
    $('whatif-round-details').innerHTML = '<small class="muted">待新分组首轮结算后，此处将自动展开 S1–S5 逐场得分复盘。</small>';
    return;
  }

  $('whatif-round-details').innerHTML = scoredRounds
    .map(r => {
      const modeTag = r.mode === 'live_locked' ? '赛前锁定快照' : '历史真实房间回测';
      const cards = Object.entries(r.outcomes || {})
        .sort(([, a], [, b]) => b.totalPoints - a.totalPoints)
        .map(([sid, out]) => {
          const meta = data.allStrategies?.[sid] || { code: sid, name: sid };
          const topHits = (out.matchBreakdowns || [])
            .filter(m => m.points > 0)
            .sort((a, b) => b.points - a.points)
            .slice(0, 3)
            .map(m => `${m.myPlayerName}(${m.points.toFixed(1)})`)
            .join('、');
          return `
            <div class="whatif-mini-card">
              <div style="display:flex;justify-content:space-between">
                <b>[${escapeHtml(meta.code)}] ${escapeHtml(meta.name)}</b>
                <b style="color:var(--accent)">${out.totalPoints.toFixed(1)} 分</b>
              </div>
              <div class="muted" style="margin-top:3px">
                模拟排名：<b>第 ${out.simulatedRank} / ${out.roomSize} 名</b> · 独选 ${out.uniqueHits} / 撞车 ${out.collisionCount}
              </div>
              <div class="muted" style="margin-top:4px">高分代表：${escapeHtml(topHits || '无')}</div>
            </div>
          `;
        })
        .join('');
      return `
        <details class="whatif-gw-detail">
          <summary>GW${r.event} (${escapeHtml(modeTag)}) — 5 套方案真实房间回测明细</summary>
          <div class="whatif-gw-grid">${cards}</div>
        </details>
      `;
    })
    .join('');
}

/* ============================================================
 * 5. Sidebar: Enhanced Opponent Profiling + Group Standings
 * ============================================================ */
function renderSidebar(data) {
  const opp = data.opponents || {};
  $('opponent-status-note').textContent = `${opp.statusNote || ''}（已归档 ${opp.archivedRoundsCount || 0} 轮历史样本）`;
  const profiles = opp.profiles || [];

  $('opponent-profiles-list').innerHTML = profiles.length
    ? profiles
        .map(p => {
          const groupTag = p.isInMyGroup
            ? '<span class="opp-pill is-accent">同组对手</span>'
            : '<span class="opp-pill">跨组/历史样本</span>';
          if (!p.hasSamples) {
            return `
              <div class="opp-card ${p.isInMyGroup ? 'is-groupmate' : ''}">
                <div class="opp-head">
                  <b>${escapeHtml(p.name)}</b>
                  ${groupTag}
                </div>
                <div class="opp-meta-lines">
                  <span>状态：<b>${escapeHtml(p.styleTag)}</b></span>
                  <span>提交时间：${escapeHtml(p.timingTag)}</span>
                </div>
              </div>
            `;
          }
          const posDist = p.posBreakdown
            ? `GK ${p.posBreakdown.GKP}% · DEF ${p.posBreakdown.DEF}% · MID ${p.posBreakdown.MID}% · FWD ${p.posBreakdown.FWD}%`
            : '—';
          return `
            <div class="opp-card ${p.isInMyGroup ? 'is-groupmate' : ''}">
              <div class="opp-head">
                <b>${escapeHtml(p.name)}</b>
                ${groupTag}
              </div>
              <div class="opp-tags">
                <span class="opp-pill">${escapeHtml(p.styleTag)}</span>
                <span class="opp-pill">均持有 ${p.avgOwnershipPct}%</span>
                <span class="opp-pill">撞车率 ${p.collisionRatePct}%</span>
              </div>
              <div class="opp-meta-lines">
                <span>位置偏好：<b>${escapeHtml(p.posTag)}</b>（${posDist}）</span>
                <span>价格偏好：<b>${escapeHtml(p.priceTag)}</b></span>
                <span>历史得分倾向：<b>${escapeHtml(p.pastScoreTag)}</b></span>
                <span>提交时间：${escapeHtml(p.timingTag)}</span>
              </div>
            </div>
          `;
        })
        .join('')
    : '<small class="muted">暂无对手样本</small>';

  const st = data.standings || [];
  $('standings-list').innerHTML = st.length
    ? st
        .map(
          r => `
        <div class="league-row ${r.isSelf ? 'is-self' : ''}">
          <span><b>#${r.pos}</b> ${escapeHtml(r.name)}${r.isSelf ? ' (我)' : ''} <small class="muted">(${r.played}GW)</small></span>
          <b style="color:var(--accent)">${r.points.toFixed(1)}</b>
        </div>
      `
        )
        .join('')
    : '<small class="muted">暂无总榜数据</small>';
}

/* ============================================================
 * 6. Fixture Detail Modal, Preferences, & Timelock Sync Submit
 * ============================================================ */
function openFixtureDetailModal(fixtureId) {
  const strat = state.dashboard?.activeStrategy;
  const mp = strat?.matchPicks?.find(m => Number(m.fixtureId) === Number(fixtureId));
  if (!mp) return;

  const p = mp.pick;
  $('detail-eyebrow').textContent = `${mp.homeTeam.name} vs ${mp.awayTeam.name} · ${mp.archetypeLabel}`;
  $('detail-title').textContent = `推荐选人：${p.name} (${p.teamAbbr} / ${p.pos}) · 综合 EV ${p.ev.toFixed(2)}`;

  const macro = p.macroContext || {};
  const candidatesHtml = (mp.topCandidates || [])
    .map(
      (c, i) => `
      <tr>
        <td>
          <div class="pool-player-cell">
            ${playerAvatarHtml(c, 'avatar-sm')}
            <div>
              <b>#${i + 1} ${escapeHtml(c.name)}</b> <small class="muted">(${c.teamAbbr}/${c.pos})</small>
              ${c.tacticalTag ? `<span class="ws-tag">${escapeHtml(c.tacticalTag)}</span>` : ''}
            </div>
          </div>
        </td>
        <td>${c.ownership}%</td>
        <td style="color:var(--green)">${c.survivalPct}%</td>
        <td>${c.experts90.fpl} / ${c.experts90.elevenify} / ${c.experts90.odds} / ${c.experts90.whoscored}</td>
        <td><b style="color:var(--accent)">${c.ev.toFixed(2)}</b></td>
        <td>
          <button type="button" class="button button-outline" style="padding:4px 9px;font-size:0.75rem" data-lock-player="${c.id}">锁定必选</button>
        </td>
      </tr>
    `
    )
    .join('');

  $('detail-body').innerHTML = `
    <div class="reason-box"><b>决策逻辑：</b>${escapeHtml(mp.reason)}</div>
    <div class="reason-box">
      <b>四专家 90 分钟基准预测拆解（Market Value = 0%）：</b><br>
      • FPL 统计模型：<b>${p.experts90.fpl}</b> 分（近期状态 ${p.form} · 场均 ${p.ppg} · 预计首发 ${p.startProbPct}% / 替补 ${p.subProbPct}%）<br>
      • Elevenify 预测：<b>${p.experts90.elevenify}</b> 分（本队预期进球 ${macro.elevenifyGoals ?? '—'} · 零封率 ${macro.elevenifyCs != null ? macro.elevenifyCs + '%' : '—'}）<br>
      • 市场博彩盘口：<b>${p.experts90.odds}</b> 分（盘口进球 ${macro.oddsGoals ?? '同 Elv'} · 盘口零封 ${macro.oddsCs != null ? macro.oddsCs + '%' : '同 Elv'}）<br>
      • WhoScored 三路镜像：<b>${p.experts90.whoscored}</b> 分（主攻路：${escapeHtml(p.primaryLane || '均衡')} · 对位修正系数 ${p.wsMatchupRatio}x）
    </div>
    <div class="table-wrap">
      <table>
        <thead>
          <tr><th>本场 Top 8 候选</th><th>持有率</th><th>独选存活</th><th>FPL/Elv/赔/WS</th><th>EV</th><th>操作</th></tr>
        </thead>
        <tbody>${candidatesHtml}</tbody>
      </table>
    </div>
  `;

  $('detail-body').querySelectorAll('[data-lock-player]').forEach(btn => {
    btn.addEventListener('click', () => {
      const pid = Number(btn.dataset.lockPlayer);
      if (!state.mustHaveIds.includes(pid)) {
        const sameFxIds = new Set((mp.allCandidates || mp.topCandidates || []).map(x => x.id));
        state.mustHaveIds = state.mustHaveIds.filter(id => !sameFxIds.has(id));
        state.mustHaveIds.push(pid);
      }
      $('detail-dialog').close();
      renderConstraintChips();
      saveUserPreferences();
    });
  });

  $('detail-dialog').showModal();
}

async function saveUserPreferences() {
  const mode = $('strategy-mode').value;
  const groupSizeK = Number($('group-size-k').value) || 8;
  const antiCollisionAlpha = Number($('anti-alpha').value) || 1.0;
  const weights = {
    fpl: Number($('w-fpl-num').value) || 0,
    elevenify: Number($('w-elevenify-num').value) || 0,
    odds: Number($('w-odds-num').value) || 0,
    whoscored: Number($('w-whoscored-num').value) || 0,
  };

  $('apply-prefs').disabled = true;
  try {
    const res = await fetch('/api/preferences', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        roundId: state.activeRoundId,
        selectedMode: mode,
        groupSizeK,
        customStrategy: { weights, antiCollisionAlpha },
        constraints: {
          mustHaveIds: state.mustHaveIds,
          excludeIds: state.excludeIds,
        },
      }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || '保存失败');
    setDashboardData(data);
    showToast('策略参数已应用并完成重算');
  } catch (err) {
    showToast(`重算失败: ${err.message}`, 4000);
  } finally {
    $('apply-prefs').disabled = false;
  }
}

function openSubmitDialog() {
  const data = state.dashboard;
  if (!data || data.activeRound.isDeadlinePassed) return;
  const strat = data.activeStrategy;
  const listHtml = (strat.matchPicks || [])
    .map(
      mp =>
        `<div>• <b>${escapeHtml(mp.homeTeam.abbr)} vs ${escapeHtml(mp.awayTeam.abbr)}</b> → <b style="color:var(--accent)">${escapeHtml(mp.pick.name)}</b> <small class="muted">(${escapeHtml(mp.pick.teamAbbr)}/${escapeHtml(mp.pick.pos)} · EV ${mp.pick.ev.toFixed(2)})</small></div>`
    )
    .join('');

  $('submit-confirm-title').textContent = `确认同步 GW${data.activeRound.event} 到 Chosen 1`;
  $('submit-confirm-summary').innerHTML = `
    <div style="margin-bottom:6px">即将把 <b>[${escapeHtml(strat.code)}] ${escapeHtml(strat.name)}</b> 的 <b>${strat.matchPicks.length} 场</b>选人，经 <b>drand 时间锁加密</b>后写入账号 <b>${escapeHtml(data.account?.name || '')}</b>：</div>
    ${listHtml}
  `;

  $('submit-token-wrap').classList.toggle('hidden', !data.requiresSubmitToken);
  $('submit-error').textContent = '';
  $('submit-confirm-dialog').showModal();
}

async function executeSubmitToChosen1() {
  const data = state.dashboard;
  if (!data) return;
  const btn = $('confirm-submit-lineup');
  btn.disabled = true;
  const origText = btn.textContent;
  btn.textContent = '正在执行时间锁加密并提交…';
  $('submit-error').textContent = '';

  try {
    const res = await fetch('/api/submit', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        roundId: data.activeRound.id,
        strategyId: data.activeStrategy.id,
        picks: data.activeStrategy.picks,
        submitToken: $('submit-token').value.trim(),
      }),
    });
    const payload = await res.json();
    if (!res.ok) throw new Error(payload.error || `提交失败 (${res.status})`);
    $('submit-confirm-dialog').close();
    if (payload.dashboard) {
      setDashboardData(payload.dashboard);
    }
    showToast(payload.message || '已成功同步到 Chosen 1 账号！', 4500);
  } catch (err) {
    $('submit-error').textContent = err.message;
  } finally {
    btn.disabled = false;
    btn.textContent = origText;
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
    const candidates = [...getAllRoundCandidatesMap().values()]
      .filter(c => `${c.name} ${c.fullName} ${c.teamAbbr}`.toLowerCase().includes(q))
      .slice(0, 10);
    if (!candidates.length) { box.classList.add('hidden'); return; }
    box.innerHTML = candidates
      .map(
        c => `<button type="button" data-pid="${c.id}">
          <span><b>${escapeHtml(c.name)}</b> (${escapeHtml(c.teamAbbr)}/${escapeHtml(c.pos)})</span>
          <small>EV ${c.ev.toFixed(2)} · ${escapeHtml(c.matchLabel)}</small>
        </button>`
      )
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
  document.addEventListener('click', e => {
    if (!inp.contains(e.target) && !box.contains(e.target)) box.classList.add('hidden');
  });
}

function bindEvents() {
  $('refresh-btn').addEventListener('click', () => {
    showToast('正在刷新 FPL、Elevenify、WhoScored 与 Chosen 1 实时数据…');
    fetchDashboard({ roundId: state.activeRoundId, refresh: true });
  });

  document.querySelectorAll('.lineup-view-tab').forEach(btn => {
    btn.addEventListener('click', () => switchLineupTab(btn.dataset.tab));
  });

  // Recommended 5-per-page carousel arrows & hover pause
  $('rec-prev').addEventListener('click', () => { state.recPage--; renderRecommendedCarouselPage(); });
  $('rec-next').addEventListener('click', () => { state.recPage++; renderRecommendedCarouselPage(); });
  const recShell = $('picks-view-recommended');
  recShell.addEventListener('mouseenter', () => { state.recHovered = true; updateRecAutoplayBadge(); });
  recShell.addEventListener('mouseleave', () => { state.recHovered = false; updateRecAutoplayBadge(); });

  // Top 5 dual-fixture marquee controls, fixture filter & hover pause
  $('top5-prev').addEventListener('click', () => { state.top5Page--; renderTop5DualSlide(); });
  $('top5-next').addEventListener('click', () => { state.top5Page++; renderTop5DualSlide(); });
  $('top5-fixture-filter').addEventListener('change', e => {
    state.top5FilterFixtureId = e.target.value;
    state.top5Page = 0;
    updateTop5AutoplayBadge();
    renderTop5DualSlide();
  });
  const top5Shell = $('top5-carousel-shell');
  top5Shell.addEventListener('mouseenter', () => { state.top5Hovered = true; updateTop5AutoplayBadge(); });
  top5Shell.addEventListener('mouseleave', () => { state.top5Hovered = false; updateTop5AutoplayBadge(); });

  // Candidate pool filters & clickable column header sorting
  for (const fid of ['filter-team', 'filter-fixture', 'filter-pos']) {
    $(fid).addEventListener('change', () => { state.candidatePage = 1; renderCandidateTable(); });
  }
  $('filter-name').addEventListener('input', () => { state.candidatePage = 1; renderCandidateTable(); });

  document.querySelectorAll('.pool-table th.sortable').forEach(th => {
    th.addEventListener('click', () => {
      const key = th.dataset.sort;
      if (state.sortKey === key) {
        state.sortDir = state.sortDir === 'desc' ? 'asc' : 'desc';
      } else {
        state.sortKey = key;
        state.sortDir = 'desc';
      }
      state.candidatePage = 1;
      renderCandidateTable();
    });
  });

  $('cand-prev').addEventListener('click', () => {
    if (state.candidatePage > 1) { state.candidatePage--; renderCandidateTable(); }
  });
  $('cand-next').addEventListener('click', () => { state.candidatePage++; renderCandidateTable(); });

  // Decision controls
  $('strategy-mode').addEventListener('change', () => markPrefsPending(false));
  $('group-size-k').addEventListener('input', () => markPrefsPending(false));
  $('anti-alpha').addEventListener('input', () => markPrefsPending(true));
  for (const key of ['fpl', 'elevenify', 'odds', 'whoscored']) {
    $(`w-${key}`).addEventListener('input', e => { setWeightInputs(key, Number(e.target.value)); markPrefsPending(true); });
    $(`w-${key}-num`).addEventListener('input', e => { setWeightInputs(key, Math.max(0, Math.min(100, Number(e.target.value) || 0))); markPrefsPending(true); });
  }
  $('apply-prefs').addEventListener('click', saveUserPreferences);

  bindConstraintSearch('must-search', 'must-results', pid => {
    if (!state.mustHaveIds.includes(pid)) {
      state.mustHaveIds.push(pid);
      state.excludeIds = state.excludeIds.filter(x => x !== pid);
      renderConstraintChips();
      markPrefsPending(false);
    }
  });
  bindConstraintSearch('exclude-search', 'exclude-results', pid => {
    if (!state.excludeIds.includes(pid)) {
      state.excludeIds.push(pid);
      state.mustHaveIds = state.mustHaveIds.filter(x => x !== pid);
      renderConstraintChips();
      markPrefsPending(false);
    }
  });

  $('close-detail').addEventListener('click', () => $('detail-dialog').close());
  $('submit-lineup').addEventListener('click', openSubmitDialog);
  $('quick-sync-top').addEventListener('click', openSubmitDialog);
  $('cancel-submit-top').addEventListener('click', () => $('submit-confirm-dialog').close());
  $('cancel-submit-bottom').addEventListener('click', () => $('submit-confirm-dialog').close());
  $('confirm-submit-lineup').addEventListener('click', executeSubmitToChosen1);
}

initAppearance();
bindEvents();
fetchDashboard();
