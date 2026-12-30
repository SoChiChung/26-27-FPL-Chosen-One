// Adapted from 27-progress-lego (Pop Brick Blocks) · MIT License
// Customized for Chosen One TOY Neo-Brutalist theme:
// - Transparent background blending seamlessly into the page's active theme
// - TOY pop-palette bricks (cyan / pink / green / purple + golden-yellow 12th brick)
// - 100% completion number switches to theme accent cyan instead of red

const W = 1040;
const H = 460;
const CX = W / 2;
const CY = 285;

const FONT_MONO = '"SF Mono", "Menlo", "JetBrains Mono", "Consolas", monospace';

const clamp = (x, a = 0, b = 1) => (x < a ? a : x > b ? b : x);
const lerp = (a, b, t) => a + (b - a) * t;
const easeInCubic = x => {
  const u = clamp(x);
  return u * u * u;
};
const easeOutQuart = x => {
  const u = clamp(x);
  return 1 - (1 - u) ** 4;
};

function hash1(n) {
  const x = Math.sin(n * 127.1 + 311.7) * 43758.5453123;
  return x - Math.floor(x);
}

function roundRect(c, x, y, w, h, r) {
  const rr = Math.max(0, Math.min(r, w * 0.5, h * 0.5));
  c.beginPath();
  c.moveTo(x + rr, y);
  c.arcTo(x + w, y, x + w, y + h, rr);
  c.arcTo(x + w, y + h, x, y + h, rr);
  c.arcTo(x, y + h, x, y, rr);
  c.arcTo(x, y, x + w, y, rr);
  c.closePath();
}

const LEGO_COLS = [
  { main: '#00AEEC', hi: '#66D6FF', sh: '#0077A8' }, // TOY Cyan
  { main: '#FF6699', hi: '#FFA3C2', sh: '#C9386B' }, // TOY Pink
  { main: '#22C55E', hi: '#73E89C', sh: '#13853E' }, // TOY Green
  { main: '#9353FF', hi: '#C49EFF', sh: '#6429CC' }, // TOY Purple
];
const LEGO_GOLD = { main: '#FFDF3B', hi: '#FFF4A3', sh: '#C9A30A' }; // TOY Yellow-Gold

function getThemeColors() {
  const cs = getComputedStyle(document.documentElement);
  return {
    ink: cs.getPropertyValue('--ink').trim() || '#18191C',
    surface: cs.getPropertyValue('--surface').trim() || '#FFFFFF',
    doneColor: cs.getPropertyValue('--cyan').trim() || '#00AEEC',
  };
}

function drawLegoBar(c, p, dtDone, theme) {
  const bw = 820;
  const bh = 124;
  const hop = dtDone > 0 ? -16 * Math.sin(Math.min(1, dtDone / 0.28) * Math.PI) * Math.exp(-dtDone * 5) : 0;

  c.save();
  c.translate(CX, CY + hop);

  // Neo-Brutalist hard shadow baseplate
  roundRect(c, -bw / 2 + 10, -bh / 2 + 10, bw, bh, 12);
  c.fillStyle = '#18191C';
  c.fill();

  roundRect(c, -bw / 2, -bh / 2, bw, bh, 12);
  c.fillStyle = theme.surface;
  c.fill();
  c.strokeStyle = '#18191C';
  c.lineWidth = 5;
  c.stroke();

  const N = 12;
  const pad = 16;
  const gap = 6;
  const cellW = (bw - pad * 2 - gap * (N - 1)) / N;
  const cellH = bh - pad * 2;
  const xStart = -bw / 2 + pad;

  // Baseplate sockets
  for (let i = 0; i < N; i++) {
    const sx = xStart + i * (cellW + gap);
    roundRect(c, sx + 4, -cellH / 2 + 13, cellW - 8, cellH - 20, 5);
    c.fillStyle = 'rgba(24, 25, 28, 0.06)';
    c.fill();
    c.beginPath();
    c.arc(sx + cellW / 2, 4, 8, 0, Math.PI * 2);
    c.fillStyle = 'rgba(24, 25, 28, 0.08)';
    c.fill();
  }

  // 12 falling 2.5D Lego bricks
  for (let i = 0; i < N; i++) {
    const startP = i / N;
    const u = clamp((p - startP) * (N * 1.15), 0, 1);
    if (u <= 0.001) continue;

    const col = i === N - 1 ? LEGO_GOLD : LEGO_COLS[i % LEGO_COLS.length];
    const dropU = easeInCubic(Math.min(1, u / 0.62));
    const landU = clamp((u - 0.62) / 0.38, 0, 1);
    const dy = (1 - dropU) * -145;
    const squash = landU > 0 ? Math.sin(landU * Math.PI) * 0.16 * (1 - landU * 0.5) : 0;
    const bx = xStart + i * (cellW + gap) + cellW / 2;

    // Comic dust puffs on landing
    if (landU > 0.02 && landU < 0.72) {
      const pu = landU / 0.72;
      c.save();
      c.fillStyle = `rgba(255, 255, 255, ${(1 - pu) * 0.88})`;
      c.strokeStyle = `rgba(24, 25, 28, ${(1 - pu) * 0.68})`;
      c.lineWidth = 2;
      for (const side of [-1, 1]) {
        c.beginPath();
        c.arc(bx + side * (14 + pu * 22), cellH / 2 - 4 - pu * 7, (1 - pu) * 8 + 2, 0, Math.PI * 2);
        c.fill();
        c.stroke();
      }
      c.restore();
    }

    c.save();
    c.translate(bx, cellH / 2 + dy);
    c.scale(1 + squash, 1 - squash);
    c.translate(-cellW / 2, -cellH);

    // 2.5D Brick body
    roundRect(c, 0, 9, cellW, cellH - 9, 6);
    const bg = c.createLinearGradient(0, 9, cellW, cellH);
    bg.addColorStop(0, col.hi);
    bg.addColorStop(0.26, col.main);
    bg.addColorStop(0.84, col.main);
    bg.addColorStop(1, col.sh);
    c.fillStyle = bg;
    c.fill();

    // Glossy specular highlight strip
    c.fillStyle = 'rgba(255,255,255,0.42)';
    roundRect(c, 5, 14, 6.5, cellH - 26, 3);
    c.fill();

    // Bottom edge shadow
    c.fillStyle = col.sh;
    c.fillRect(3, cellH - 11, cellW - 6, 8);

    roundRect(c, 0, 9, cellW, cellH - 9, 6);
    c.strokeStyle = '#18191C';
    c.lineWidth = 3.2;
    c.stroke();

    // Top 2 Lego studs
    for (const sx of [cellW * 0.28, cellW * 0.72]) {
      roundRect(c, sx - 9, 0, 18, 11.5, 3);
      c.fillStyle = col.main;
      c.fill();
      c.fillStyle = col.hi;
      c.fillRect(sx - 7, 2, 14, 3);
      roundRect(c, sx - 9, 0, 18, 11.5, 3);
      c.strokeStyle = '#18191C';
      c.lineWidth = 2.8;
      c.stroke();
    }
    c.restore();
  }

  // 100% 8-bit confetti star burst
  if (dtDone > 0 && dtDone < 0.55) {
    const bu = dtDone / 0.55;
    for (let i = 0; i < 18; i++) {
      const ang = -Math.PI + (i / 17) * Math.PI;
      const dist = lerp(20, 145, easeOutQuart(bu)) * (0.7 + hash1(i * 5) * 0.5);
      const px = Math.cos(ang) * dist * 2.1;
      const py = -bh / 2 + Math.sin(ang) * dist;
      const sz = (1 - bu) * 13 + 4;
      c.save();
      c.translate(px, py);
      c.rotate(bu * 4.5 * (i % 2 ? 1 : -1));
      c.fillStyle = (i % 5 === 0 ? LEGO_GOLD : LEGO_COLS[i % 4]).main;
      c.strokeStyle = '#18191C';
      c.lineWidth = 2.2;
      c.fillRect(-sz / 2, -sz / 2, sz, sz);
      c.strokeRect(-sz / 2, -sz / 2, sz, sz);
      c.restore();
    }
  }

  // Percentage readout above falling bricks (switches to theme cyan at 100% instead of red!)
  const pctStr = `${Math.round(p * 100)}%`;
  c.font = `900 66px ${FONT_MONO}`;
  c.textAlign = 'center';
  c.textBaseline = 'middle';
  c.fillStyle = '#18191C';
  c.fillText(pctStr, 4, -158);
  c.fillStyle = dtDone > 0 ? theme.doneColor : '#FFFFFF';
  c.strokeStyle = '#18191C';
  c.lineWidth = 8;
  c.strokeText(pctStr, 0, -162);
  c.fillText(pctStr, 0, -162);

  c.restore();
}

const STAGES = [
  { at: 0.0, text: '正在连接 FPL 与 Chosen 1 账号…' },
  { at: 0.25, text: '正在同步 WhoScored、Elevenify 与市场赔率…' },
  { at: 0.55, text: '正在构建同组对手画像与 Top-3 概率预测矩阵…' },
  { at: 0.80, text: '正在求解 GW17+ 人数加权分池最优反制解…' },
];

export class LegoProgressController {
  constructor(canvasEl, statusEl) {
    this.canvas = canvasEl;
    this.statusEl = statusEl;
    this.ctx = canvasEl ? canvasEl.getContext('2d') : null;
    this.rafId = null;
    this.progress = 0;
    this.target = 0;
    this.doneAt = null;
    this.running = false;
    this.startTs = 0;
    this.finishResolve = null;

    if (this.canvas) {
      this.canvas.width = W;
      this.canvas.height = H;
    }
  }

  start() {
    this.stop();
    this.progress = 0.03;
    this.target = 0.9;
    this.doneAt = null;
    this.running = true;
    this.startTs = performance.now();
    this._updateStageText(this.progress);
    this._tick();
  }

  finish() {
    if (!this.running) return Promise.resolve();
    this.target = 1.0;
    return new Promise(resolve => {
      this.finishResolve = resolve;
    });
  }

  fail(message) {
    this.stop();
    if (this.statusEl) {
      this.statusEl.textContent = message;
    }
  }

  stop() {
    this.running = false;
    if (this.rafId) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    this.finishResolve = null;
  }

  _updateStageText(p) {
    if (!this.statusEl) return;
    if (p >= 0.999) {
      this.statusEl.textContent = '✓ 双联赛预测矩阵加载完成！';
      return;
    }
    let msg = STAGES[0].text;
    for (const s of STAGES) {
      if (p >= s.at) msg = s.text;
    }
    this.statusEl.textContent = msg;
  }

  _tick = () => {
    if (!this.running) return;
    const now = performance.now();
    const elapsed = (now - this.startTs) / 1000;

    if (this.target < 1.0) {
      // Smooth asymptotic approach to 90% while waiting for backend response
      const desired = Math.min(0.91, 1 - Math.exp(-elapsed * 0.72));
      this.progress = Math.max(this.progress, desired);
    } else {
      // Fast snap to 100% once response arrives
      this.progress = Math.min(1.0, this.progress + 0.065);
      if (this.progress >= 1.0 && this.doneAt === null) {
        this.doneAt = now;
      }
    }

    const dtDone = this.doneAt !== null ? (now - this.doneAt) / 1000 : 0;
    this._updateStageText(this.progress);

    if (this.ctx) {
      this.ctx.clearRect(0, 0, W, H);
      drawLegoBar(this.ctx, this.progress, dtDone, getThemeColors());
    }

    if (this.doneAt !== null && dtDone >= 0.46) {
      const cb = this.finishResolve;
      this.stop();
      if (cb) cb();
      return;
    }

    this.rafId = requestAnimationFrame(this._tick);
  };
}
