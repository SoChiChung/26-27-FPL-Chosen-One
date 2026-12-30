/**
 * 5-Column Large-Font Player Forecast vs Actual Answer Share Card Renderer (HTML5 Canvas)
 * + Zero-dependency Standard UTF-8 Store ZIP Packager
 */

const FONT_STACK = '"Inter", "PingFang SC", "Microsoft YaHei", "Noto Sans SC", system-ui, -apple-system, sans-serif';

function readThemePalette() {
  const cs = getComputedStyle(document.documentElement);
  const g = (name, fb) => (cs.getPropertyValue(name) || '').trim() || fb;
  return {
    bg: g('--bg', '#0B2429'),
    surface: g('--surface', '#113138'),
    surface2: g('--surface-2', '#173E46'),
    ink: g('--ink', '#F5EFE1'),
    muted: g('--muted', '#A5BDC0'),
    accent: g('--accent', '#F47E2B'),
    accentSoft: g('--accent-soft', 'rgba(244, 126, 43, 0.16)'),
    green: g('--green', '#52D694'),
    greenSoft: g('--green-soft', 'rgba(82, 214, 148, 0.16)'),
    red: g('--red', '#FF7B7B'),
    redSoft: 'rgba(255, 123, 123, 0.16)',
    line: g('--line', 'rgba(245, 239, 225, 0.14)'),
    lineStrong: g('--line-strong', 'rgba(245, 239, 225, 0.28)'),
  };
}

function roundRectPath(ctx, x, y, w, h, r) {
  const rr = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.arcTo(x + w, y, x + w, y + h, rr);
  ctx.arcTo(x + w, y + h, x, y + h, rr);
  ctx.arcTo(x, y + h, x, y, rr);
  ctx.arcTo(x, y, x + w, y, rr);
  ctx.closePath();
}

function fillRoundedRect(ctx, x, y, w, h, r, fill, stroke = null, lineWidth = 1.5) {
  roundRectPath(ctx, x, y, w, h, r);
  if (fill) {
    ctx.fillStyle = fill;
    ctx.fill();
  }
  if (stroke) {
    ctx.strokeStyle = stroke;
    ctx.lineWidth = lineWidth;
    ctx.stroke();
  }
}

function fitText(ctx, text, maxWidth) {
  const s = String(text ?? '');
  if (!s || ctx.measureText(s).width <= maxWidth) return s;
  let lo = 0;
  let hi = s.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (ctx.measureText(s.slice(0, mid) + '…').width <= maxWidth) lo = mid;
    else hi = mid - 1;
  }
  return s.slice(0, Math.max(1, lo)) + '…';
}

function drawPill(ctx, text, x, y, { bg, fg, border = null, fontSize = 20, padX = 14, height = 36, alignRight = false }) {
  ctx.font = `800 ${fontSize}px ${FONT_STACK}`;
  const tw = ctx.measureText(text).width;
  const w = Math.ceil(tw + padX * 2);
  const rx = alignRight ? x - w : x;
  fillRoundedRect(ctx, rx, y, w, height, 6, bg, border, 1.5);
  ctx.fillStyle = fg;
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'left';
  ctx.fillText(text, rx + padX, y + height / 2 + 1);
  return { x: rx, w };
}

/**
 * Render a 5-Column Large-Font Poster Canvas for a single opponent's full 10-match predictions + actual answers.
 */
export function renderPlayerShareCanvas({
  opp,
  prof,
  pMeta,
  leagueName,
  eventGw,
}) {
  const pal = readThemePalette();
  const matches = opp.matches || [];
  const cols = 5;
  const rows = Math.max(1, Math.ceil(matches.length / cols));

  const W = 2560;
  const padX = 52;
  const headerH = 212;
  const footerH = 68;
  const gapX = 24;
  const gapY = 24;
  const cardW = Math.floor((W - padX * 2 - gapX * (cols - 1)) / cols);
  const cardH = 520;
  const H = headerH + rows * cardH + (rows - 1) * gapY + footerH + 36;

  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d');

  // Background
  ctx.fillStyle = pal.bg;
  ctx.fillRect(0, 0, W, H);

  // Subtle top Swiss accent bar
  ctx.fillStyle = pal.accent;
  ctx.fillRect(0, 0, W, 10);

  // Compute player summary stats
  let revealedCnt = 0;
  let anyMatchRevealed = false;
  let top1Hits = 0;
  let top3Hits = 0;
  let avgCov = 0;
  for (const m of matches) {
    avgCov += Number(m.top3CoveragePct || 0);
    if (m.revealed) {
      anyMatchRevealed = true;
      if (m.actualPick) {
        revealedCnt++;
        if (m.actualPick.hitRank === 1) top1Hits++;
        if (m.actualPick.hitRank != null && m.actualPick.hitRank <= 3) top3Hits++;
      }
    }
  }
  avgCov = matches.length ? avgCov / matches.length : 0;

  // ==================== HEADER ====================
  const headY = 44;

  // Player Fixed Code Box (e.g. P01)
  const codeBoxW = 136;
  const codeBoxH = 122;
  fillRoundedRect(ctx, padX, headY, codeBoxW, codeBoxH, 12, pal.accentSoft, pal.accent, 3);
  ctx.fillStyle = pal.accent;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.font = `900 48px ${FONT_STACK}`;
  ctx.fillText(pMeta.code || 'P01', padX + codeBoxW / 2, headY + 46);
  ctx.fillStyle = pal.ink;
  ctx.font = `700 22px ${FONT_STACK}`;
  ctx.fillText(pMeta.rank ? `总榜 #${pMeta.rank}` : '同组对手', padX + codeBoxW / 2, headY + 94);

  // Player Name + Metadata
  const titleX = padX + codeBoxW + 30;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
  ctx.fillStyle = pal.accent;
  ctx.font = `800 22px ${FONT_STACK}`;
  ctx.fillText(`GW${eventGw} · ${leagueName} · 玩家预测 vs 实际答案复盘卡`, titleX, headY + 26);

  ctx.fillStyle = pal.ink;
  ctx.font = `900 54px ${FONT_STACK}`;
  const dispName = fitText(ctx, pMeta.displayName || opp.name, 900);
  ctx.fillText(dispName, titleX, headY + 86);

  // Tags row under name
  let tagCursorX = titleX;
  const tagY = headY + 102;
  const swTag = prof?.strongWeakTag || opp.strongWeakTag || '';
  const styleTag = opp.styleTag || prof?.styleTag || '';
  const swGroup = prof?.strongWeakGroup || opp.strongWeakGroup || 'balanced';
  if (swTag) {
    const res = drawPill(ctx, swTag, tagCursorX, tagY, {
      bg: swGroup === 'strong_haul' ? pal.accentSoft : swGroup === 'weak_cold' ? pal.greenSoft : pal.surface2,
      fg: swGroup === 'strong_haul' ? pal.accent : swGroup === 'weak_cold' ? pal.green : pal.ink,
      border: swGroup === 'strong_haul' ? pal.accent : swGroup === 'weak_cold' ? pal.green : pal.line,
      fontSize: 20,
      padX: 14,
      height: 36,
    });
    tagCursorX += res.w + 12;
  }
  if (styleTag) {
    const res = drawPill(ctx, styleTag, tagCursorX, tagY, {
      bg: pal.surface,
      fg: pal.muted,
      border: pal.line,
      fontSize: 20,
      padX: 14,
      height: 36,
    });
    tagCursorX += res.w + 12;
  }
  if (pMeta.points != null) {
    drawPill(ctx, `总分 ${pMeta.points.toFixed(1)}`, tagCursorX, tagY, {
      bg: pal.surface,
      fg: pal.ink,
      border: pal.line,
      fontSize: 20,
      padX: 14,
      height: 36,
    });
  }

  // Right KPI Summary Box
  const kpiW = 540;
  const kpiH = 122;
  const kpiX = W - padX - kpiW;
  fillRoundedRect(ctx, kpiX, headY, kpiW, kpiH, 12, pal.surface, pal.lineStrong, 2);
  ctx.textAlign = 'right';
  ctx.textBaseline = 'alphabetic';

  if (revealedCnt > 0) {
    const hitPct = Math.round((top3Hits / revealedCnt) * 100);
    ctx.fillStyle = pal.muted;
    ctx.font = `800 20px ${FONT_STACK}`;
    ctx.fillText(`本轮已开牌 ${revealedCnt} 场 · TOP-3 预测命中率`, kpiX + kpiW - 28, headY + 34);

    ctx.fillStyle = top3Hits > 0 ? pal.green : pal.accent;
    ctx.font = `900 46px ${FONT_STACK}`;
    ctx.fillText(`${top3Hits} / ${revealedCnt}  (${hitPct}%)`, kpiX + kpiW - 28, headY + 86);

    ctx.fillStyle = pal.muted;
    ctx.font = `700 20px ${FONT_STACK}`;
    ctx.fillText(`精确命中 #1：${top1Hits} 场  ·  预测均覆盖 ${avgCov.toFixed(1)}%`, kpiX + kpiW - 28, headY + 112);
  } else if (anyMatchRevealed) {
    ctx.fillStyle = pal.muted;
    ctx.font = `800 20px ${FONT_STACK}`;
    ctx.fillText(`本轮已开牌 · 选人核对状态`, kpiX + kpiW - 28, headY + 36);

    ctx.fillStyle = pal.red;
    ctx.font = `900 42px ${FONT_STACK}`;
    ctx.fillText(`本轮未提交`, kpiX + kpiW - 28, headY + 86);

    ctx.fillStyle = pal.muted;
    ctx.font = `700 20px ${FONT_STACK}`;
    ctx.fillText(`该玩家本轮未交卷 · 赛前均覆盖 ${avgCov.toFixed(1)}%`, kpiX + kpiW - 28, headY + 112);
  } else {
    ctx.fillStyle = pal.muted;
    ctx.font = `800 20px ${FONT_STACK}`;
    ctx.fillText(`赛前 TOP-3 概率预测 · 待开牌`, kpiX + kpiW - 28, headY + 36);

    ctx.fillStyle = pal.accent;
    ctx.font = `900 42px ${FONT_STACK}`;
    ctx.fillText(`均覆盖 ${avgCov.toFixed(1)}%`, kpiX + kpiW - 28, headY + 86);

    ctx.fillStyle = pal.muted;
    ctx.font = `700 20px ${FONT_STACK}`;
    ctx.fillText(`共 ${matches.length} 场 · 截止后自动核对真实答案`, kpiX + kpiW - 28, headY + 112);
  }

  // Divider below header
  ctx.strokeStyle = pal.lineStrong;
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(padX, headerH - 18);
  ctx.lineTo(W - padX, headerH - 18);
  ctx.stroke();

  // ==================== 5-COLUMN MATCH CARDS GRID ====================
  const gridTop = headerH + 6;
  matches.forEach((m, idx) => {
    const col = idx % cols;
    const row = Math.floor(idx / cols);
    const cx = padX + col * (cardW + gapX);
    const cy = gridTop + row * (cardH + gapY);

    const act = m.revealed ? m.actualPick : null;
    const matchedTop3 = Boolean(act && act.hitRank != null);
    const cardBorder = act ? (matchedTop3 ? pal.green : pal.lineStrong) : pal.line;

    // Card Container
    fillRoundedRect(ctx, cx, cy, cardW, cardH, 14, pal.surface, cardBorder, matchedTop3 ? 3 : 2);

    // Top Accent Strip on Hit
    if (matchedTop3) {
      fillRoundedRect(ctx, cx, cy, cardW, 7, 4, pal.green);
    }

    const innerPad = 22;
    const innerW = cardW - innerPad * 2;

    // 1) Card Head: Match Title + Status Badge
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = pal.ink;
    ctx.font = `900 30px ${FONT_STACK}`;
    ctx.fillText(m.matchLabel || `场次 ${idx + 1}`, cx + innerPad, cy + 44);

    if (act) {
      drawPill(
        ctx,
        matchedTop3 ? `✓ 命中 #${act.hitRank}` : '✗ 未命中',
        cx + cardW - innerPad,
        cy + 25,
        {
          bg: matchedTop3 ? pal.greenSoft : pal.redSoft,
          fg: matchedTop3 ? pal.green : pal.red,
          border: matchedTop3 ? pal.green : pal.red,
          fontSize: 20,
          padX: 12,
          height: 36,
          alignRight: true,
        }
      );
    } else {
      drawPill(ctx, `覆盖 ${m.top3CoveragePct}%`, cx + cardW - innerPad, cy + 25, {
        bg: pal.surface2,
        fg: pal.muted,
        border: pal.line,
        fontSize: 19,
        padX: 12,
        height: 36,
        alignRight: true,
      });
    }

    // Header separator
    ctx.strokeStyle = pal.line;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(cx + innerPad, cy + 78);
    ctx.lineTo(cx + cardW - innerPad, cy + 78);
    ctx.stroke();

    // 2) Top-1 / Top-2 / Top-3 Prediction Rows (Enlarged Font!)
    const top3 = m.top3 || [];
    const maxP = Math.max(15, ...top3.map(x => Number(x.probPct || 0)));
    const rowStartY = cy + 94;
    const rowH = 84;
    const rowGap = 10;

    for (let ri = 0; ri < 3; ri++) {
      const x = top3[ri];
      const ry = rowStartY + ri * (rowH + rowGap);
      if (!x) continue;

      const isExactHit = Boolean(act && Number(act.playerId) === Number(x.playerId));
      const isAllMiss = Boolean(act && !matchedTop3);

      // Row Background
      fillRoundedRect(
        ctx,
        cx + innerPad,
        ry,
        innerW,
        rowH,
        10,
        isExactHit ? pal.greenSoft : pal.bg,
        isExactHit ? pal.green : pal.line,
        isExactHit ? 2.5 : 1
      );

      // Rank Label (#1 / #2 / #3)
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillStyle = isExactHit ? pal.green : pal.accent;
      ctx.font = `900 24px ${FONT_STACK}`;
      ctx.fillText(`#${x.rank}`, cx + innerPad + 14, ry + 32);

      // Player Name (Large Bold 26px!)
      ctx.fillStyle = isExactHit ? pal.green : pal.ink;
      ctx.font = `800 26px ${FONT_STACK}`;
      const nameMaxW = innerW - 188;
      const fittedName = fitText(ctx, x.name, nameMaxW);
      ctx.fillText(fittedName, cx + innerPad + 58, ry + 31);

      // Position & Ownership (18px)
      ctx.fillStyle = pal.muted;
      ctx.font = `700 18px ${FONT_STACK}`;
      ctx.fillText(`${x.pos} · 持有 ${x.ownership}%`, cx + innerPad + 58, ry + 59);

      // Probability % + Verdict Mark (Right Aligned, 25px Bold!)
      ctx.textAlign = 'right';
      const rightEdge = cx + cardW - innerPad - 14;
      const mark = isExactHit ? ' ✓' : isAllMiss ? ' ✗' : '';
      ctx.fillStyle = isExactHit ? pal.green : isAllMiss ? pal.red : pal.ink;
      ctx.font = `900 25px ${FONT_STACK}`;
      ctx.fillText(`${x.probPct}%${mark}`, rightEdge, ry + 33);

      // Mini Probability Bar
      const barX = cx + innerPad + 220;
      const barW = rightEdge - barX;
      const barY = ry + 56;
      const fillW = Math.max(10, Math.min(barW, (Number(x.probPct || 0) / maxP) * barW));
      fillRoundedRect(ctx, barX, barY, barW, 8, 4, pal.surface2);
      fillRoundedRect(ctx, barX, barY, fillW, 8, 4, isExactHit ? pal.green : pal.accent);
    }

    // 3) Bottom Actual Answer Box (Extra Large, Unmistakable!)
    const ansY = cy + cardH - 134;
    const ansH = 114;
    const ansBg = act ? (matchedTop3 ? pal.greenSoft : pal.surface2) : pal.bg;
    const ansBorder = act ? (matchedTop3 ? pal.green : pal.accent) : pal.line;
    fillRoundedRect(ctx, cx + innerPad, ansY, innerW, ansH, 10, ansBg, ansBorder, act ? 2.5 : 1.5);

    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = act ? (matchedTop3 ? pal.green : pal.accent) : pal.muted;
    ctx.font = `800 18px ${FONT_STACK}`;
    ctx.fillText(
      act ? '实际答案 · ACTUAL PICK' : m.revealed ? '实际答案 · 本场未提交' : '实际答案 · 待开牌',
      cx + innerPad + 16,
      ansY + 26
    );

    if (act) {
      drawPill(
        ctx,
        act.collided ? `实撞 ×${act.colliderCount}人` : '独选存活',
        cx + cardW - innerPad - 14,
        ansY + 10,
        {
          bg: act.collided ? pal.accentSoft : pal.greenSoft,
          fg: act.collided ? pal.accent : pal.green,
          border: act.collided ? pal.accent : pal.green,
          fontSize: 18,
          padX: 11,
          height: 30,
          alignRight: true,
        }
      );

      // Actual Player Name (HUGE 32px Extra-Bold!)
      ctx.textAlign = 'left';
      ctx.fillStyle = matchedTop3 ? pal.green : pal.ink;
      ctx.font = `900 32px ${FONT_STACK}`;
      const ansName = fitText(ctx, act.name, innerW - 32);
      ctx.fillText(ansName, cx + innerPad + 16, ansY + 64);

      // Actual Position & Ownership (20px)
      ctx.fillStyle = pal.muted;
      ctx.font = `700 20px ${FONT_STACK}`;
      ctx.fillText(`${act.pos} · 持有 ${act.ownership}%`, cx + innerPad + 16, ansY + 95);
    } else {
      ctx.textAlign = 'left';
      ctx.fillStyle = pal.muted;
      ctx.font = `700 22px ${FONT_STACK}`;
      ctx.fillText(
        m.revealed ? '该玩家本场未提交阵容（0分）' : '本轮截止后自动填入真实选人',
        cx + innerPad + 16,
        ansY + 68
      );
    }
  });

  // ==================== FOOTER ====================
  const footY = H - footerH / 2;
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'left';
  ctx.fillStyle = pal.muted;
  ctx.font = `800 20px ${FONT_STACK}`;
  ctx.fillText('CHOSEN ONE LAB · SWISS EDITION · 5列高清复盘分享卡', padX, footY);

  ctx.textAlign = 'right';
  ctx.fillText(`GW${eventGw} · ${leagueName} · ${pMeta.code} ${pMeta.displayName || opp.name}`, W - padX, footY);

  return canvas;
}

export function canvasToPngBlob(canvas) {
  return new Promise((resolve, reject) => {
    canvas.toBlob(blob => {
      if (blob) resolve(blob);
      else reject(new Error('PNG 导出失败'));
    }, 'image/png');
  });
}

export function sanitizeFilename(name) {
  return String(name || 'player')
    .replace(/[\\/:*?"<>|]+/g, '_')
    .replace(/\s+/g, '_')
    .slice(0, 60);
}

export function triggerBlobDownload(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

/* ==================== ZERO-DEPENDENCY UTF-8 STORE ZIP BUILDER ==================== */
const CRC32_TABLE = (() => {
  const tbl = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    tbl[i] = c >>> 0;
  }
  return tbl;
})();

function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    c = CRC32_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * Package an array of `{ name: string, data: Uint8Array }` into a standard UTF-8 ZIP Blob.
 * Uses Store (method 0) since PNGs are already compressed -> instant packaging, 100% Windows/macOS compatible.
 */
export function createZipBlob(files) {
  const enc = new TextEncoder();
  const now = new Date();
  const dosTime =
    ((now.getHours() & 0x1f) << 11) |
    ((now.getMinutes() & 0x3f) << 5) |
    ((now.getSeconds() >> 1) & 0x1f);
  const dosDate =
    (((Math.max(1980, now.getFullYear()) - 1980) & 0x7f) << 9) |
    (((now.getMonth() + 1) & 0x0f) << 5) |
    (now.getDate() & 0x1f);

  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const f of files) {
    const nameBytes = enc.encode(f.name);
    const dataBytes = f.data instanceof Uint8Array ? f.data : new Uint8Array(f.data);
    const crc = crc32(dataBytes);
    const size = dataBytes.length;

    // Local File Header (30 bytes + name)
    const lh = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(lh.buffer);
    lv.setUint32(0, 0x04034b50, true); // signature
    lv.setUint16(4, 20, true);         // version needed 2.0
    lv.setUint16(6, 0x0800, true);     // UTF-8 filename flag
    lv.setUint16(8, 0, true);          // method 0 (Store)
    lv.setUint16(10, dosTime, true);
    lv.setUint16(12, dosDate, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, size, true);
    lv.setUint32(22, size, true);
    lv.setUint16(26, nameBytes.length, true);
    lv.setUint16(28, 0, true);
    lh.set(nameBytes, 30);

    localParts.push(lh, dataBytes);

    // Central Directory Header (46 bytes + name)
    const ch = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(ch.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);     // UTF-8 flag
    cv.setUint16(10, 0, true);
    cv.setUint16(12, dosTime, true);
    cv.setUint16(14, dosDate, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, size, true);
    cv.setUint32(24, size, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint16(30, 0, true);
    cv.setUint16(32, 0, true);
    cv.setUint16(34, 0, true);
    cv.setUint16(36, 0, true);
    cv.setUint32(38, 0, true);
    cv.setUint32(42, offset, true);
    ch.set(nameBytes, 46);

    centralParts.push(ch);
    offset += lh.length + dataBytes.length;
  }

  const centralSize = centralParts.reduce((s, p) => s + p.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(4, 0, true);
  ev.setUint16(6, 0, true);
  ev.setUint16(8, files.length, true);
  ev.setUint16(10, files.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);
  ev.setUint16(20, 0, true);

  return new Blob([...localParts, ...centralParts, eocd], { type: 'application/zip' });
}
