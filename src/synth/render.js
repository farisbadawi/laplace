// Software renderer for the simulated wheel: a real perspective camera, motion blur,
// occlusion by the rim and turret, sensor noise and light flicker. Pure JS (no canvas),
// so the same frames feed the browser demo and the Node test harness.
//
// Speed trick: the camera and the wheel's stator never move, so every pixel's ray is cast
// once. Per frame we only re-colour rotor pixels (texture lookup) and draw the ball.

import { GEOM } from './sim.js';
import { colorOf, TAU } from '../wheel.js';

const FONT = {
  0: ['111', '101', '101', '101', '111'], 1: ['010', '110', '010', '010', '111'],
  2: ['111', '001', '111', '100', '111'], 3: ['111', '001', '111', '001', '111'],
  4: ['101', '101', '111', '001', '001'], 5: ['111', '100', '111', '001', '111'],
  6: ['111', '100', '111', '101', '111'], 7: ['111', '001', '001', '001', '001'],
  8: ['111', '101', '111', '101', '111'], 9: ['111', '101', '111', '001', '111'],
};

const TA = 2048, TR = 120; // rotor texture: angle x radius

export class WheelRenderer {
  // cam: { dist, elev (rad), azim (rad), fovX (rad) }
  constructor({ W = 640, H = 360, cam = {}, order, seed = 3 } = {}) {
    this.W = W; this.H = H;
    this.cam = { dist: 1.5, elev: 0.95, azim: -1.2, fovX: 0.9, ...cam };
    this.order = order;
    this.N = order.length;
    this.noiseSd = 3.2;
    this.exposure = 1 / 90;
    this.buildCamera();
    this.buildRotorTexture();
    this.castRays();
    let s = seed >>> 0;
    this.noise = new Int8Array(W * H * 2 + 7919);
    for (let i = 0; i < this.noise.length; i++) {
      s = (s * 1664525 + 1013904223) >>> 0;
      const u = ((s >>> 8) / 16777216 + ((s * 7) >>> 8) / 16777216 + ((s * 13) >>> 8) / 16777216 - 1.5) * 2;
      this.noise[i] = Math.max(-127, Math.min(127, Math.round(u * this.noiseSd)));
    }
    this.frameNo = 0;
  }

  buildCamera() {
    const { dist, elev, azim, fovX } = this.cam;
    const C = [dist * Math.cos(elev) * Math.cos(azim), dist * Math.cos(elev) * Math.sin(azim), dist * Math.sin(elev)];
    const T = [0, 0, -0.03];
    const f = norm(sub(T, C));
    const r = norm(cross(f, [0, 0, 1]));
    const u = cross(r, f);
    this.C = C; this.f = f; this.r = r; this.u = u;
    this.F = this.W / 2 / Math.tan(fovX / 2);
  }

  // world point -> image pixel
  project(P) {
    const d = sub(P, this.C);
    const z = dot(d, this.f);
    return { x: this.W / 2 + (this.F * dot(d, this.r)) / z, y: this.H / 2 - (this.F * dot(d, this.u)) / z, depth: z };
  }

  buildRotorTexture() {
    const tex = new Uint8ClampedArray(TA * TR * 3);
    const pw = TAU / this.N;
    const G = GEOM;
    for (let ai = 0; ai < TA; ai++) {
      const psi = (ai / TA) * TAU;
      const slot = Math.round(psi / pw) % this.N;
      const local = psi - Math.round(psi / pw) * pw; // -pw/2 .. pw/2 within the pocket
      const lf = local / pw + 0.5; // 0..1 across the pocket
      // real wheels number their pockets clockwise seen from above (decreasing angle here)
      const k = (this.N - slot) % this.N;
      const num = this.order[k];
      const col = colorOf(num);
      const base = col === 'red' ? [175, 22, 28] : col === 'black' ? [22, 22, 26] : [12, 125, 55];
      for (let ri = 0; ri < TR; ri++) {
        const r = ((ri + 0.5) / TR) * G.rRotor;
        let c;
        if (r >= G.rNumIn) {
          // number ring with digits
          c = base;
          if (lf < 0.04 || lf > 0.96) c = [190, 160, 80];
          const rf = (r - G.rNumIn) / (G.rRotor - G.rNumIn); // 0..1 outward
          const s = String(num);
          const gw = s.length * 4 - 1; // glyph columns
          const cx = Math.floor((lf - 0.5) * 16 + gw / 2);
          const cy = Math.floor((0.85 - rf) * 9);
          if (cy >= 0 && cy < 5 && cx >= 0 && cx < gw) {
            const gi = Math.floor(cx / 4), gx = cx % 4;
            if (gx < 3 && FONT[s[gi]] && FONT[s[gi]][cy][gx] === '1') c = [238, 236, 225];
          }
        } else if (r >= G.rPocketIn) {
          c = base.map((v) => v * 0.8);
          if (lf < 0.07 || lf > 0.93) c = [200, 200, 210]; // frets
        } else if (r >= G.rCone) {
          const grain = 0.85 + 0.15 * Math.sin(psi * 23 + r * 90);
          const spoke = Math.abs(Math.sin(psi * 2)) < 0.06 ? 0.55 : 1;
          c = [128 * grain * spoke, 72 * grain * spoke, 36 * grain * spoke];
          if (Math.abs(r - 0.15) < 0.004) c = [200, 165, 80];
        } else c = [205, 165, 70];
        const o = (ai * TR + ri) * 3;
        tex[o] = c[0]; tex[o + 1] = c[1]; tex[o + 2] = c[2];
      }
    }
    this.tex = tex;
  }

  castRays() {
    const { W, H } = this;
    const G = GEOM;
    this.kind = new Uint8Array(W * H); // 0 static, 1 rotor
    this.stat = new Uint8ClampedArray(W * H * 3);
    this.rr = new Float32Array(W * H); // rotor radius
    this.th = new Float32Array(W * H); // stator angle
    this.depth = new Float32Array(W * H);
    this.shade = new Float32Array(W * H);
    const C = this.C;
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const dx = (x + 0.5 - W / 2), dy = -(y + 0.5 - H / 2);
        const d = norm(add(add(scale(this.f, this.F), scale(this.r, dx)), scale(this.u, dy)));
        let best = Infinity, hit = null;
        // table / rim plane z = rimTop, r >= rRim
        if (d[2] < 0) {
          const t = (G.rimTop - C[2]) / d[2];
          const P = add(C, scale(d, t));
          const r = Math.hypot(P[0], P[1]);
          if (r >= G.rRim && t < best) { best = t; hit = { type: r < G.rTable ? 'rim' : 'table', P, r }; }
        }
        // back wall: cylinder r = rRim, 0 <= z <= rimTop (seen from inside)
        {
          const a = d[0] * d[0] + d[1] * d[1];
          const b = 2 * (C[0] * d[0] + C[1] * d[1]);
          const c = C[0] * C[0] + C[1] * C[1] - G.rRim * G.rRim;
          const disc = b * b - 4 * a * c;
          if (disc > 0) {
            const t2 = (-b + Math.sqrt(disc)) / (2 * a);
            const P = add(C, scale(d, t2));
            if (P[2] >= 0 && P[2] <= G.rimTop && t2 < best && t2 > 0) { best = t2; hit = { type: 'wall', P, r: G.rRim }; }
          }
        }
        // sloped track: z = 0.5 r - 0.2, r in [rTrackIn, rRim]
        {
          const k = 0.5, z0 = -0.2;
          const A = d[2] * d[2] / (k * k) - (d[0] * d[0] + d[1] * d[1]);
          const B = 2 * ((C[2] - z0) * d[2] / (k * k) - (C[0] * d[0] + C[1] * d[1]));
          const Cc = (C[2] - z0) ** 2 / (k * k) - (C[0] * C[0] + C[1] * C[1]);
          const disc = B * B - 4 * A * Cc;
          if (disc >= 0 && Math.abs(A) > 1e-12) {
            const s = Math.sqrt(disc);
            for (const t of [(-B - s) / (2 * A), (-B + s) / (2 * A)].sort((p, q) => p - q)) {
              if (t <= 0 || t >= best) continue;
              const P = add(C, scale(d, t));
              const r = Math.hypot(P[0], P[1]);
              if (r >= G.rTrackIn && r <= G.rRim && Math.abs(P[2] - (k * r + z0)) < 1e-4) { best = t; hit = { type: 'track', P, r }; break; }
            }
          }
        }
        // turret: cylinder r = 0.035 from rotor up to 0.07
        {
          const R = 0.035;
          const a = d[0] * d[0] + d[1] * d[1];
          const b = 2 * (C[0] * d[0] + C[1] * d[1]);
          const c = C[0] * C[0] + C[1] * C[1] - R * R;
          const disc = b * b - 4 * a * c;
          if (disc > 0) {
            const t1 = (-b - Math.sqrt(disc)) / (2 * a);
            const P = add(C, scale(d, t1));
            if (t1 > 0 && t1 < best && P[2] >= G.zRotor && P[2] <= 0.07) {
              best = t1; hit = { type: 'turret', P, r: R, nx: P[0] / R, ny: P[1] / R };
            }
          }
          if (d[2] < 0) {
            const t = (0.07 - C[2]) / d[2];
            const P = add(C, scale(d, t));
            if (Math.hypot(P[0], P[1]) <= R && t < best) { best = t; hit = { type: 'turretTop', P, r: 0 }; }
          }
        }
        // rotor plane
        if (d[2] < 0) {
          const t = (G.zRotor - C[2]) / d[2];
          const P = add(C, scale(d, t));
          const r = Math.hypot(P[0], P[1]);
          if (r < G.rRotor && t < best) { best = t; hit = { type: 'rotor', P, r }; }
        }
        const i = y * W + x;
        this.depth[i] = best;
        let col = [30, 30, 30];
        if (hit) {
          const th = Math.atan2(hit.P[1], hit.P[0]);
          this.th[i] = th < 0 ? th + TAU : th;
          this.rr[i] = hit.r;
          const light = 0.85 + 0.15 * Math.cos(th - 2.2);
          if (hit.type === 'rotor') { this.kind[i] = 1; this.shade[i] = light; continue; }
          if (hit.type === 'table') col = [18, 70, 48];
          else if (hit.type === 'rim') col = [88, 46, 24].map((v) => v * (0.9 + 0.2 * Math.sin(th * 40)));
          else if (hit.type === 'wall') col = [60, 30, 16];
          else if (hit.type === 'turret') col = [215, 175, 75].map((v) => v * (0.55 + 0.45 * Math.max(0, hit.nx * 0.6 - hit.ny * 0.5 + 0.4)));
          else if (hit.type === 'turretTop') col = [235, 200, 110];
          else if (hit.type === 'track') {
            const r = hit.r;
            col = r > 0.355 ? [168, 118, 70] : [140, 92, 50];
            // 8 deflector diamonds
            const dd = ((th / TAU) * 8) % 1;
            if (r > 0.322 && r < 0.343 && Math.abs(dd - 0.5) < 0.012 + 0.03 * (1 - Math.abs(r - 0.3325) / 0.0105)) col = [215, 215, 222];
          }
          col = col.map((v) => v * light);
        }
        this.stat.set(col.map((v) => Math.max(0, Math.min(255, v))), i * 3);
      }
    }
  }

  // Render the scene at time t. rotorAngle(t): stator angle of pocket 0. ball: {r, th, z} or null.
  render(t, rotorAngle, ballFn, out = null) {
    const { W, H } = this;
    const n = W * H;
    const img = out || new Uint8ClampedArray(n * 4);
    const ex = this.exposure;
    const phis = [rotorAngle(t - ex / 2), rotorAngle(t), rotorAngle(t + ex / 2)];
    const flick = 1 + 0.012 * Math.sin(t * TAU * 2.7);
    const nOff = (this.frameNo++ * 7919) % (n + 7);
    const G = GEOM;
    for (let i = 0; i < n; i++) {
      let r, g, b;
      if (this.kind[i] === 1) {
        const ri = Math.min(TR - 1, Math.floor((this.rr[i] / G.rRotor) * TR));
        r = 0; g = 0; b = 0;
        for (let s = 0; s < 3; s++) {
          let psi = this.th[i] - phis[s];
          psi = psi - TAU * Math.floor(psi / TAU);
          const ai = Math.floor((psi / TAU) * TA) % TA;
          const o = (ai * TR + ri) * 3;
          r += this.tex[o]; g += this.tex[o + 1]; b += this.tex[o + 2];
        }
        const sh = this.shade[i] / 3;
        r *= sh; g *= sh; b *= sh;
      } else {
        r = this.stat[3 * i]; g = this.stat[3 * i + 1]; b = this.stat[3 * i + 2];
      }
      const nz = this.noise[nOff + i];
      img[4 * i] = r * flick + nz;
      img[4 * i + 1] = g * flick + this.noise[nOff + i + 1];
      img[4 * i + 2] = b * flick + nz;
      img[4 * i + 3] = 255;
    }
    // ball with motion blur
    if (ballFn) this.drawBall(img, t, ballFn, flick);
    return img;
  }

  drawBall(img, t, ballFn, flick) {
    const K = 7, ex = this.exposure, W = this.W, H = this.H;
    const acc = new Map();
    for (let s = 0; s < K; s++) {
      const ts = t - ex / 2 + (ex * (s + 0.5)) / K;
      const b = ballFn(ts);
      if (!b) continue;
      const P = [b.r * Math.cos(b.th), b.r * Math.sin(b.th), b.z + GEOM.ballR];
      const p = this.project(P);
      const rad = (this.F * GEOM.ballR) / p.depth;
      const x0 = Math.floor(p.x - rad - 1), x1 = Math.ceil(p.x + rad + 1);
      const y0 = Math.floor(p.y - rad - 1), y1 = Math.ceil(p.y + rad + 1);
      for (let y = Math.max(0, y0); y <= Math.min(H - 1, y1); y++) {
        for (let x = Math.max(0, x0); x <= Math.min(W - 1, x1); x++) {
          const i = y * W + x;
          if (this.depth[i] < p.depth - GEOM.ballR * 1.5) continue; // hidden behind rim or turret
          const dd = Math.hypot(x + 0.5 - p.x, y + 0.5 - p.y);
          const cov = Math.max(0, Math.min(1, rad + 0.5 - dd));
          if (cov <= 0) continue;
          const lit = 0.8 + 0.2 * ((p.y - (y + 0.5)) / rad);
          const e = acc.get(i) || { a: 0, l: 0 };
          e.a += cov / K; e.l += (cov / K) * lit;
          acc.set(i, e);
        }
      }
    }
    for (const [i, e] of acc) {
      const a = Math.min(1, e.a);
      const l = (e.a > 0 ? e.l / e.a : 1) * 245 * flick;
      img[4 * i] = img[4 * i] * (1 - a) + l * a;
      img[4 * i + 1] = img[4 * i + 1] * (1 - a) + l * a;
      img[4 * i + 2] = img[4 * i + 2] * (1 - a) + (l - 6) * a;
    }
  }
}

function sub(a, b) { return [a[0] - b[0], a[1] - b[1], a[2] - b[2]]; }
function add(a, b) { return [a[0] + b[0], a[1] + b[1], a[2] + b[2]]; }
function scale(a, s) { return [a[0] * s, a[1] * s, a[2] * s]; }
function dot(a, b) { return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]; }
function cross(a, b) { return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]; }
function norm(a) { const l = Math.hypot(a[0], a[1], a[2]); return [a[0] / l, a[1] / l, a[2] / l]; }
