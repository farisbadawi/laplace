// The twin: a model of the wheel that mirrors the real one live, drawn like a diagram
// printed on the felt. Solid pocket colours, ivory lines and numerals. The rotor turns with
// the measured rotor angle, the ball sits where the camera sees it, and every pocket carries
// a bar as tall as its chance of winning. Viewed from the same side as the real camera.

import { colorOf, TAU } from '../wheel.js';

const IVORY = [243, 238, 221], BRASS = [210, 169, 78];
const RED = '#B8232B', BLACK = '#101010', ZERO = '#23975A', FELT_DEEP = '#082319', FELT_LIFT = '#11402F';
const Z_ROTOR = -0.06;
const rgba = (c, a) => `rgba(${c[0]},${c[1]},${c[2]},${a})`;

export class TwinView {
  constructor(canvas) {
    this.cv = canvas;
    this.ctx = canvas.getContext('2d');
    this.geo = { k: 0.7, front: Math.PI / 2, numDir: 1, N: 37, order: null };
    this.flip = 1;
    this.resize();
  }

  resize() {
    const r = this.cv.getBoundingClientRect();
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    this.w = Math.max(1, r.width); this.h = Math.max(1, r.height);
    this.cv.width = Math.round(this.w * dpr); this.cv.height = Math.round(this.h * dpr);
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.setupCamera();
  }

  setGeometry(g) {
    const ch = Object.keys(g).some((k) => (typeof g[k] === 'number' ? Math.abs(g[k] - this.geo[k]) > 1e-3 : g[k] !== this.geo[k]));
    if (!ch) return;
    Object.assign(this.geo, g);
    this.setupCamera();
  }

  setupCamera() {
    // a low, wide view fills the panel and leaves room for the bars to stand up
    const el = 0.74, D = 4.2;
    for (const flip of [1, -1]) {
      const f = this.geo.front;
      const az = Math.atan2(flip * Math.sin(f), Math.cos(f));
      const C = [D * Math.cos(el) * Math.cos(az), D * Math.cos(el) * Math.sin(az), D * Math.sin(el)];
      const fw = norm(sub([0, 0, 0.05], C));
      const rt = norm(cross(fw, [0, 0, 1]));
      const up = cross(rt, fw);
      // fit the bowl's ellipse plus the tallest bar into the panel
      const F = Math.min((0.48 * this.w * D) / 1.12, (0.86 * this.h * D) / (2 * 1.12 * Math.sin(el) + 0.4 * Math.cos(el)));
      this.cam = { C, fw, rt, up, F, D, cx: this.w * 0.5, cy: this.h * 0.53 };
      this.flip = flip;
      const o = this.P(0, 0, 0), a = this.P(0.3, 0, 0), b = this.P(0, 0.3, 0);
      if ((a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x) > 0) break; // same handedness as the camera picture
    }
  }

  P(x, y, z) {
    const c = this.cam;
    const p = [x - c.C[0], this.flip * y - c.C[1], z - c.C[2]];
    const d = dot(p, c.fw);
    return { x: c.cx + (c.F * dot(p, c.rt)) / d, y: c.cy - (c.F * dot(p, c.up)) / d, d };
  }

  polar(r, a, z) { return this.P(r * Math.cos(a), r * Math.sin(a), z); }

  circle(r, z, seg = 90) {
    const g = this.ctx;
    g.beginPath();
    for (let i = 0; i <= seg; i++) {
      const p = this.polar(r, (i / seg) * TAU, z);
      if (i) g.lineTo(p.x, p.y); else g.moveTo(p.x, p.y);
    }
    g.closePath();
  }

  cell(r0, r1, a0, a1, z) {
    const g = this.ctx, n = 3;
    g.beginPath();
    for (let i = 0; i <= n; i++) { const p = this.polar(r1, a0 + ((a1 - a0) * i) / n, z); if (i) g.lineTo(p.x, p.y); else g.moveTo(p.x, p.y); }
    for (let i = n; i >= 0; i--) { const p = this.polar(r0, a0 + ((a1 - a0) * i) / n, z); g.lineTo(p.x, p.y); }
    g.closePath();
  }

  render(s) {
    const g = this.ctx;
    const { k, numDir, N } = this.geo;
    const order = this.geo.order;
    g.clearRect(0, 0, this.w, this.h);
    const pw = TAU / N;
    const phi = s.phi ?? 0;
    const live = s.live !== false;

    // bowl and ball track
    this.circle(1.12, 0); g.fillStyle = FELT_DEEP; g.fill();
    g.strokeStyle = rgba(IVORY, 0.85); g.lineWidth = 1.5; g.stroke();
    this.circle(1.0, 0); g.strokeStyle = rgba(IVORY, 0.3); g.lineWidth = 1; g.stroke();
    this.circle(k + 0.03, Z_ROTOR * 0.5); g.fillStyle = '#061c14'; g.fill();

    // where the ball is expected to leave the rim
    if (s.dropZone) {
      const dz = s.dropZone, n = dz.length;
      let mx = 0, mi = 0;
      for (let i = 0; i < n; i++) if (dz[i] > mx) { mx = dz[i]; mi = i; }
      if (mx > 0) {
        g.lineCap = 'butt';
        for (let i = 0; i < n; i++) {
          const v = dz[i] / mx;
          if (v < 0.06) continue;
          const p = this.polar(1.0, (i / n) * TAU, 0), q = this.polar(1.0, ((i + 1) / n) * TAU, 0);
          g.strokeStyle = rgba(BRASS, 0.2 + 0.8 * v); g.lineWidth = 4;
          g.beginPath(); g.moveTo(p.x, p.y); g.lineTo(q.x, q.y); g.stroke();
        }
        const lp = this.polar(1.21, ((mi + 0.5) / n) * TAU, 0);
        g.fillStyle = rgba(BRASS, 1); g.font = '500 12.5px Barlow, system-ui, sans-serif'; g.textAlign = 'center'; g.textBaseline = 'middle';
        g.fillText('drop zone', Math.max(34, Math.min(this.w - 34, lp.x)), Math.max(10, Math.min(this.h - 9, lp.y)));
      }
    }

    // rotor: pocket ring inside, number ring outside, far side first
    const items = [];
    for (let i = 0; i < N; i++) {
      const ac = phi + numDir * i * pw;
      items.push({ i, ac, d: this.polar(0.85 * k, ac, Z_ROTOR).d });
    }
    items.sort((a, b) => b.d - a.d);
    this.circle(k, Z_ROTOR); g.fillStyle = '#0b0b0b'; g.fill();
    const fontPx = Math.max(8, (this.cam.F * k * 0.2 * 0.8) / this.cam.D); // as tall as the number ring allows
    for (const it of items) {
      const n = order ? order[it.i] : it.i;
      const col = colorOf(n);
      const a0 = it.ac - pw / 2, a1 = it.ac + pw / 2;
      this.cell(0.8 * k, k, a0, a1, Z_ROTOR);
      g.fillStyle = col === 'red' ? RED : col === 'black' ? BLACK : ZERO;
      g.globalAlpha = live ? 1 : 0.55;
      g.fill();
      g.globalAlpha = 1;
      g.strokeStyle = rgba(IVORY, 0.55); g.lineWidth = 0.8; g.stroke();
      // pocket
      this.cell(0.62 * k, 0.8 * k, a0, a1, Z_ROTOR);
      g.fillStyle = '#1b1b1b'; g.fill();
      g.strokeStyle = rgba(IVORY, 0.22); g.stroke();
      // numeral sized to its own cell (cells on the far side are narrower)
      const e0 = this.polar(0.9 * k, a0, Z_ROTOR), e1 = this.polar(0.9 * k, a1, Z_ROTOR);
      const cellW = Math.hypot(e1.x - e0.x, e1.y - e0.y);
      const fpx = Math.min(fontPx, cellW * (String(n).length > 1 ? 0.92 : 1.2));
      if (fpx >= 6.5) {
        const np = this.polar(0.9 * k, it.ac, Z_ROTOR);
        g.font = `400 ${fpx.toFixed(1)}px 'Instrument Serif', Georgia, serif`;
        g.textAlign = 'center'; g.textBaseline = 'middle';
        g.fillStyle = rgba(IVORY, live ? 0.98 : 0.6);
        g.fillText(String(n), np.x, np.y + fpx * 0.06);
      }
    }
    this.circle(0.62 * k, Z_ROTOR); g.fillStyle = FELT_LIFT; g.fill();
    g.strokeStyle = rgba(IVORY, 0.5); g.lineWidth = 1; g.stroke();
    for (let j = 0; j < 4; j++) {
      const a = phi + (j * TAU) / 4;
      const p = this.polar(0.12 * k, a, Z_ROTOR), q = this.polar(0.6 * k, a, Z_ROTOR);
      g.strokeStyle = rgba(IVORY, 0.35); g.beginPath(); g.moveTo(p.x, p.y); g.lineTo(q.x, q.y); g.stroke();
    }
    const hub = this.P(0, 0, Z_ROTOR);
    g.fillStyle = rgba(IVORY, 0.9); g.beginPath(); g.arc(hub.x, hub.y, 4, 0, TAU); g.fill();

    // possible ball paths from the rim to the rotor
    if (s.ghosts && s.showGhosts) {
      g.setLineDash([2, 4]); g.strokeStyle = rgba(IVORY, 0.4); g.lineWidth = 1;
      for (const gh of s.ghosts.slice(0, 6)) {
        const land = gh.phiL + gh.psi;
        let delta = (((s.dir * (land - gh.thetaD)) % TAU) + TAU) % TAU;
        delta *= s.dir;
        g.beginPath();
        for (let j = 0; j <= 20; j++) {
          const u = j / 20;
          const p = this.polar(1 - (1 - 0.72 * k) * Math.pow(u, 1.5), gh.thetaD + delta * (1 - (1 - u) * (1 - u)), Z_ROTOR * u);
          if (j) g.lineTo(p.x, p.y); else g.moveTo(p.x, p.y);
        }
        g.stroke();
      }
      g.setLineDash([]);
    }

    // chance of each pocket: a bar standing on the rim of its number cell
    const probs = s.probs;
    if (probs) {
      let pmax = 0;
      for (const p of probs) pmax = Math.max(pmax, p);
      const scale = 0.4 / Math.max(pmax, 0.09);
      g.lineCap = 'butt';
      for (const it of items) {
        const p = probs[it.i];
        if (p < 0.004) continue;
        const b = this.polar(k, it.ac, Z_ROTOR), tp = this.polar(k, it.ac, Z_ROTOR + p * scale);
        const top = it.i === s.top;
        g.strokeStyle = top ? rgba(BRASS, 1) : rgba(IVORY, 0.25 + 0.6 * (p / pmax));
        g.lineWidth = Math.max(2, (this.cam.F * 0.055 * k) / b.d) * (top ? 1.25 : 1);
        g.beginPath(); g.moveTo(b.x, b.y); g.lineTo(tp.x, tp.y); g.stroke();
      }
    }

    // the called pocket and its section
    const frame = (i, color, width) => {
      const ac = phi + numDir * i * pw;
      this.cell(0.62 * k, k, ac - pw / 2, ac + pw / 2, Z_ROTOR);
      g.strokeStyle = color; g.lineWidth = width; g.stroke();
    };
    if (probs && s.window) for (const i of s.window) if (i !== s.top) frame(i, rgba(BRASS, 0.55), 1.2);
    if (probs && s.top !== null && s.top !== undefined) frame(s.top, rgba(BRASS, 1), 2.6);
    if (s.resultIdx !== null && s.resultIdx !== undefined) frame(s.resultIdx, '#ffffff', 2.6);

    // the ball and its trail
    if (s.trail && s.trail.length > 1) {
      g.lineCap = 'round';
      for (let j = 1; j < s.trail.length; j++) {
        const a = this.polar(s.trail[j - 1].r, s.trail[j - 1].a, 0.01), b = this.polar(s.trail[j].r, s.trail[j].a, 0.01);
        g.strokeStyle = rgba(IVORY, (0.55 * j) / s.trail.length); g.lineWidth = 2.5;
        g.beginPath(); g.moveTo(a.x, a.y); g.lineTo(b.x, b.y); g.stroke();
      }
      g.lineCap = 'butt';
    }
    if (s.ball) {
      const p = this.polar(s.ball.r, s.ball.a, s.ball.onRotor ? Z_ROTOR + 0.02 : 0.02);
      const rad = Math.max(3.5, (this.cam.F * 0.034) / p.d);
      g.fillStyle = '#FBF8EE'; g.strokeStyle = 'rgba(0,0,0,0.55)'; g.lineWidth = 1.2;
      g.beginPath(); g.arc(p.x, p.y, rad, 0, TAU); g.fill(); g.stroke();
    }
  }
}

function sub(a, b) { return [a[0] - b[0], a[1] - b[1], a[2] - b[2]]; }
function dot(a, b) { return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]; }
function cross(a, b) { return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]; }
function norm(a) { const l = Math.hypot(a[0], a[1], a[2]); return [a[0] / l, a[1] / l, a[2] / l]; }
