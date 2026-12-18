// The digital twin: a wireframe wheel that mirrors the real one live. The rotor turns with
// the measured rotor angle, the ball sits where the camera sees it, and every pocket grows
// a brass bar as tall as its probability. Viewed from the same side as the real camera.

import { colorOf, TAU } from '../wheel.js';

const CYAN = [98, 210, 238];
const BRASS = [229, 181, 76];
const Z_ROTOR = -0.12;

const rgba = (c, a) => `rgba(${c[0]},${c[1]},${c[2]},${a})`;

export class TwinView {
  constructor(canvas) {
    this.cv = canvas;
    this.ctx = canvas.getContext('2d');
    this.geo = { k: 0.74, front: Math.PI / 2, numDir: 1, N: 37, order: null };
    this.flip = 1;
    this.batch = null;
    this.resize();
  }

  resize() {
    const r = this.cv.getBoundingClientRect();
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    this.w = Math.max(1, r.width);
    this.h = Math.max(1, r.height);
    this.cv.width = Math.round(this.w * dpr);
    this.cv.height = Math.round(this.h * dpr);
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.setupCamera();
  }

  setGeometry(g) {
    Object.assign(this.geo, g);
    this.setupCamera();
  }

  setupCamera() {
    const el = 0.6, D = 3.6;
    const wide = this.w > 520;
    for (const flip of [1, -1]) {
      const f = this.geo.front;
      const az = Math.atan2(flip * Math.sin(f), Math.cos(f));
      const C = [D * Math.cos(el) * Math.cos(az), D * Math.cos(el) * Math.sin(az), D * Math.sin(el)];
      const T = [0, 0, -0.06];
      const fw = norm(sub(T, C));
      const rt = norm(cross(fw, [0, 0, 1]));
      const up = cross(rt, fw);
      const F = Math.min(((wide ? 0.4 : 0.42) * this.w * D) / 1.16, (0.34 * this.h * D) / 0.95);
      this.cam = { C, fw, rt, up, F, cx: this.w * (wide ? 0.6 : 0.5), cy: this.h * (wide ? 0.6 : 0.5) };
      this.flip = flip;
      const o = this.P(0, 0, 0), a = this.P(0.3, 0, 0), b = this.P(0, 0.3, 0);
      const crs = (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
      if (crs > 0) break; // same handedness as the camera image
    }
    // depth range for fading
    const ds = [0, Math.PI / 2, Math.PI, 1.5 * Math.PI].map((t) => this.P(Math.cos(t) * 1.16, Math.sin(t) * 1.16, 0).d);
    this.dmin = Math.min(...ds); this.dmax = Math.max(...ds);
  }

  // plane (x, y, z) -> screen
  P(x, y, z) {
    const c = this.cam;
    const p = [x - c.C[0], this.flip * y - c.C[1], z - c.C[2]];
    const d = dot(p, c.fw);
    return { x: c.cx + (c.F * dot(p, c.rt)) / d, y: c.cy - (c.F * dot(p, c.up)) / d, d };
  }

  fade(d) {
    const t = (d - this.dmin) / Math.max(1e-6, this.dmax - this.dmin);
    return Math.max(0.28, 1 - 0.72 * Math.min(1, Math.max(0, t)));
  }

  polar(r, a, z) { return this.P(r * Math.cos(a), r * Math.sin(a), z); }

  // Lines are batched by colour, width and (quantised) depth fade, so a frame is a few dozen
  // strokes instead of thousands: this keeps phones smooth.
  batchStart() { this.batch = new Map(); }

  batchSeg(a, b, color, alpha, width) {
    const q = Math.round(alpha * this.fade((a.d + b.d) / 2) * 12) / 12;
    if (q <= 0) return;
    const key = `${color.join(',')}|${q}|${width}`;
    let arr = this.batch.get(key);
    if (!arr) { arr = []; this.batch.set(key, arr); }
    arr.push(a.x, a.y, b.x, b.y);
  }

  batchFlush() {
    const g = this.ctx;
    for (const [key, arr] of this.batch) {
      const [c, q, w] = key.split('|');
      g.strokeStyle = `rgba(${c},${q})`;
      g.lineWidth = +w;
      g.beginPath();
      for (let i = 0; i < arr.length; i += 4) { g.moveTo(arr[i], arr[i + 1]); g.lineTo(arr[i + 2], arr[i + 3]); }
      g.stroke();
    }
    this.batch = null;
  }

  ring(r, z, color, alpha, width = 1, seg = 96) {
    let prev = this.polar(r, 0, z);
    for (let i = 1; i <= seg; i++) {
      const p = this.polar(r, (i / seg) * TAU, z);
      this.seg3(prev, p, color, alpha, width);
      prev = p;
    }
  }

  seg3(a, b, color, alpha, width = 1) {
    if (this.batch) { this.batchSeg(a, b, color, alpha, width); return; }
    const g = this.ctx;
    g.lineWidth = width;
    g.strokeStyle = rgba(color, alpha * this.fade((a.d + b.d) / 2));
    g.beginPath(); g.moveTo(a.x, a.y); g.lineTo(b.x, b.y); g.stroke();
  }

  bowlZ(r) {
    const k = this.geo.k;
    if (r >= 1.0) return 0;
    const r0 = k + 0.03;
    return -0.09 + (0.09 * (r - r0)) / (1 - r0);
  }

  render(s) {
    const g = this.ctx;
    const { k, numDir, N } = this.geo;
    const order = this.geo.order;
    g.clearRect(0, 0, this.w, this.h);
    const pw = TAU / N;
    const phi = s.phi ?? 0;

    // cabinet and bowl wireframe
    this.batchStart();
    this.ring(1.16, 0.06, CYAN, 0.35);
    this.ring(1.16, -0.34, CYAN, 0.18);
    this.ring(1.04, 0.06, CYAN, 0.4);
    for (let i = 0; i < 48; i++) {
      const a = (i / 48) * TAU;
      this.seg3(this.polar(1.16, a, 0.06), this.polar(1.16, a, -0.34), CYAN, 0.12);
    }
    this.ring(1.0, 0, CYAN, 0.55, 1.2);
    for (const r of [0.93, 0.86, k + 0.03]) this.ring(r, this.bowlZ(r), CYAN, 0.22);
    for (let i = 0; i < 36; i++) {
      const a = (i / 36) * TAU;
      this.seg3(this.polar(k + 0.03, a, this.bowlZ(k + 0.03)), this.polar(1.0, a, 0), CYAN, 0.13);
      this.seg3(this.polar(1.0, a, 0), this.polar(1.04, a, 0.06), CYAN, 0.13);
    }
    this.batchFlush();
    // deflector diamonds
    for (let i = 0; i < 8; i++) {
      const a = (i / 8) * TAU + pw / 2;
      const c = this.polar(0.9, a, this.bowlZ(0.9));
      const sz = (this.cam.F * 0.022) / c.d;
      g.fillStyle = rgba([220, 236, 246], 0.8 * this.fade(c.d));
      g.beginPath(); g.moveTo(c.x, c.y - sz); g.lineTo(c.x + sz * 0.7, c.y); g.lineTo(c.x, c.y + sz); g.lineTo(c.x - sz * 0.7, c.y); g.closePath(); g.fill();
    }

    // drop zone on the track
    if (s.dropZone) {
      const dz = s.dropZone, n = dz.length;
      let mx = 0, mi = 0;
      for (let i = 0; i < n; i++) if (dz[i] > mx) { mx = dz[i]; mi = i; }
      if (mx > 0) {
        this.batchStart();
        for (let i = 0; i < n; i++) {
          const v = dz[i] / mx;
          if (v < 0.04) continue;
          const a0 = (i / n) * TAU, a1 = ((i + 1) / n) * TAU;
          this.seg3(this.polar(0.985, a0, 0.003), this.polar(0.985, a1, 0.003), BRASS, 0.15 + 0.75 * v, 3.5);
        }
        this.batchFlush();
        const lp = this.polar(1.1, ((mi + 0.5) / n) * TAU, 0.08);
        g.fillStyle = rgba(BRASS, 0.9);
        g.font = '500 12px Barlow, system-ui, sans-serif';
        g.textAlign = 'center';
        g.fillText('drop zone', lp.x, lp.y);
      }
    }

    // rotor: pockets, sorted far to near
    const items = [];
    for (let i = 0; i < N; i++) {
      const ac = phi + numDir * i * pw;
      items.push({ i, ac, d: this.polar(0.8 * k, ac, Z_ROTOR).d });
    }
    items.sort((a, b) => b.d - a.d);
    const probs = s.probs;
    let pmax = 0;
    if (probs) for (const p of probs) pmax = Math.max(pmax, p);
    for (const it of items) {
      const n = order ? order[it.i] : it.i;
      const col = colorOf(n);
      const base = col === 'red' ? [200, 40, 58] : col === 'black' ? [22, 24, 29] : [31, 157, 91];
      const a0 = it.ac - pw / 2, a1 = it.ac + pw / 2;
      const quad = [this.polar(0.7 * k, a0, Z_ROTOR), this.polar(0.88 * k, a0, Z_ROTOR), this.polar(0.88 * k, a1, Z_ROTOR), this.polar(0.7 * k, a1, Z_ROTOR)];
      const f = this.fade(it.d);
      g.fillStyle = rgba(base, 0.55 + 0.4 * f);
      g.beginPath(); quad.forEach((p, j) => (j ? g.lineTo(p.x, p.y) : g.moveTo(p.x, p.y))); g.closePath(); g.fill();
      g.strokeStyle = rgba([210, 225, 235], 0.25 * f); g.lineWidth = 0.8; g.stroke();
      // number on the number ring, upright
      const np = this.polar(0.95 * k, it.ac, Z_ROTOR);
      const fs = Math.max(7, (this.cam.F * 0.062) / np.d);
      g.font = `600 ${fs.toFixed(1)}px 'Barlow Condensed', Barlow, sans-serif`;
      g.textAlign = 'center'; g.textBaseline = 'middle';
      g.fillStyle = rgba([235, 242, 248], 0.35 + 0.6 * f);
      g.fillText(String(n), np.x, np.y);
    }
    this.batchStart();
    this.ring(k, Z_ROTOR, CYAN, 0.45);
    this.ring(0.7 * k, Z_ROTOR, CYAN, 0.3);
    for (const [r, z] of [[0.55 * k, -0.1], [0.38 * k, -0.07], [0.22 * k, -0.04]]) this.ring(r, z, CYAN, 0.25, 1, 72);
    for (let j = 0; j < 4; j++) {
      const a = phi + (j * TAU) / 4 + pw / 2;
      this.seg3(this.polar(0.22 * k, a, -0.04), this.polar(0.62 * k, a, -0.105), CYAN, 0.4, 1.2);
    }
    this.batchFlush();
    const t0 = this.P(0, 0, -0.04), t1 = this.P(0, 0, 0.17);
    this.seg3(t0, t1, BRASS, 0.75, 2);
    g.fillStyle = rgba(BRASS, 0.85);
    g.beginPath(); g.arc(t1.x, t1.y, 3, 0, TAU); g.fill();

    // probability skyline: each pocket grows a bar as tall as its probability
    if (probs && pmax > 0) {
      const scale = 0.62 / Math.max(pmax, 0.09);
      const bars = items.filter((it) => probs[it.i] > 0.002);
      for (const it of bars) {
        const p = probs[it.i];
        const b = this.polar(0.79 * k, it.ac, Z_ROTOR + 0.005);
        const tp = this.polar(0.79 * k, it.ac, Z_ROTOR + 0.005 + p * scale);
        const isTop = it.i === s.top;
        const w = Math.max(2, (this.cam.F * (isTop ? 0.05 : 0.038)) / b.d);
        const grad = g.createLinearGradient(b.x, b.y, tp.x, tp.y);
        const a = isTop ? 0.95 : 0.25 + 0.55 * (p / pmax);
        grad.addColorStop(0, rgba(BRASS, a * 0.35));
        grad.addColorStop(1, rgba(BRASS, a));
        g.strokeStyle = grad;
        g.lineWidth = w; g.lineCap = 'round';
        if (isTop) { g.shadowColor = rgba(BRASS, 0.9); g.shadowBlur = 10 + 14 * (s.pulse || 0); }
        g.beginPath(); g.moveTo(b.x, b.y); g.lineTo(tp.x, tp.y); g.stroke();
        g.shadowBlur = 0; g.lineCap = 'butt';
      }
    }

    // highlight the called pocket and its neighbours
    const outline = (i, color, alpha, width) => {
      const ac = phi + numDir * i * pw;
      const a0 = ac - pw / 2, a1 = ac + pw / 2;
      const pts = [this.polar(0.7 * k, a0, Z_ROTOR), this.polar(k, a0, Z_ROTOR), this.polar(k, a1, Z_ROTOR), this.polar(0.7 * k, a1, Z_ROTOR)];
      g.strokeStyle = rgba(color, alpha); g.lineWidth = width;
      g.beginPath(); pts.forEach((p, j) => (j ? g.lineTo(p.x, p.y) : g.moveTo(p.x, p.y))); g.closePath(); g.stroke();
    };
    if (s.window) for (const i of s.window) if (i !== s.top) outline(i, BRASS, 0.45, 1.2);
    if (s.top !== null && s.top !== undefined && probs) outline(s.top, BRASS, 1, 2.4);
    if (s.resultIdx !== null && s.resultIdx !== undefined) outline(s.resultIdx, [255, 255, 255], 0.95, 2.4);

    // possible ball paths from the drop zone to the rotor
    if (s.ghosts && s.showGhosts) {
      g.setLineDash([3, 4]);
      this.batchStart();
      for (const gh of s.ghosts.slice(0, 7)) {
        const land = gh.phiL + gh.psi;
        let delta = (((s.dir * (land - gh.thetaD)) % TAU) + TAU) % TAU;
        delta *= s.dir;
        let prev = null;
        for (let j = 0; j <= 24; j++) {
          const u = j / 24;
          const a = gh.thetaD + delta * (1 - (1 - u) * (1 - u));
          const r = 0.985 - (0.985 - 0.79 * k) * Math.pow(u, 1.5);
          const z = r >= k ? this.bowlZ(r) : Z_ROTOR;
          const p = this.polar(r, a, z + 0.01);
          if (prev) this.seg3(prev, p, BRASS, 0.3, 1);
          prev = p;
        }
      }
      this.batchFlush();
      g.setLineDash([]);
    }

    // the ball and its trail
    if (s.trail && s.trail.length > 1) {
      for (let j = 1; j < s.trail.length; j++) {
        const a = this.polar(s.trail[j - 1].r, s.trail[j - 1].a, this.bowlZ(s.trail[j - 1].r) + 0.012);
        const b = this.polar(s.trail[j].r, s.trail[j].a, this.bowlZ(s.trail[j].r) + 0.012);
        this.seg3(a, b, [255, 255, 255], 0.6 * (j / s.trail.length), 2);
      }
    }
    if (s.ball) {
      const r = s.ball.r;
      const z = s.ball.onRotor ? Z_ROTOR + 0.02 : this.bowlZ(r) + 0.015;
      const p = this.polar(r, s.ball.a, z);
      const rad = Math.max(3, (this.cam.F * 0.026) / p.d);
      g.shadowColor = 'rgba(255,255,255,0.9)'; g.shadowBlur = 14;
      g.fillStyle = '#fff';
      g.beginPath(); g.arc(p.x, p.y, rad, 0, TAU); g.fill();
      g.shadowBlur = 0;
    }
  }
}

function sub(a, b) { return [a[0] - b[0], a[1] - b[1], a[2] - b[2]]; }
function dot(a, b) { return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]; }
function cross(a, b) { return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]; }
function norm(a) { const l = Math.hypot(a[0], a[1], a[2]); return [a[0] / l, a[1] / l, a[2] / l]; }
