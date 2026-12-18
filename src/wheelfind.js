// Automatic wheel lock: no taps, and it keeps up with a hand-held camera.
//
// 1. FIND   The red number cells of a roulette wheel form a ring. Find red blobs, fit an
//           ellipse through them (RANSAC), and you have a rough wheel.
// 2. LOCK   The pockets are exactly evenly spaced. Adjust the ellipse and the camera
//           perspective until the pocket edges around the ring are perfectly periodic (N per
//           turn) and stop exactly at the ring's edges. This pins the geometry to a pixel.
// 3. READ   Classify each pocket's colour. Green is 0. The red/black order must match a real
//           wheel, which also tells European from American and which way the numbers run.
// 4. TRACK  Every frame, nudge the geometry to keep the pocket comb sharp. If the camera
//           moves, the lock moves with it.

import { fitEllipse, planeMapFrom, alignMap, bilinear } from './geometry.js';
import { TAU, LAYOUTS, colorOf } from './wheel.js';

const TRIG = new Map();
function trig(NA, f) {
  const key = NA * 1000 + f;
  let t = TRIG.get(key);
  if (!t) {
    t = { c: new Float64Array(NA), s: new Float64Array(NA) };
    for (let a = 0; a < NA; a++) {
      const ph = (f * (a + 0.5) * TAU) / NA;
      t.c[a] = Math.cos(ph); t.s[a] = Math.sin(ph);
    }
    TRIG.set(key, t);
  }
  return t;
}
function dft(sig, NA, f) {
  const t = trig(NA, f);
  let re = 0, im = 0;
  for (let a = 0; a < NA; a++) { re += sig[a] * t.c[a]; im -= sig[a] * t.s[a]; }
  return { re, im, p: re * re + im * im };
}

const scratch = { col: new Float32Array(720 * 3), ok: new Uint8Array(720), tmp: [0, 0, 0] };

// Colour-edge strength around the ring of plane radius rho. Returns the visible fraction.
function ringEdges(map, rho, rgba, W, H, NA, edge) {
  const Hm = map.H, t = trig(NA, 1), col = scratch.col, ok = scratch.ok, tmp = scratch.tmp;
  let valid = 0;
  for (let a = 0; a < NA; a++) {
    const x = rho * t.c[a], y = rho * t.s[a];
    const w = Hm[2][0] * x + Hm[2][1] * y + Hm[2][2];
    const px = (Hm[0][0] * x + Hm[0][1] * y + Hm[0][2]) / w, py = (Hm[1][0] * x + Hm[1][1] * y + Hm[1][2]) / w;
    if (bilinear(rgba, W, H, px, py, tmp)) {
      ok[a] = 1; valid++;
      col[3 * a] = tmp[0]; col[3 * a + 1] = tmp[1]; col[3 * a + 2] = tmp[2];
    } else ok[a] = 0;
  }
  for (let a = 0; a < NA; a++) {
    const p = a + 1 === NA ? 0 : a + 1, q = a === 0 ? NA - 1 : a - 1;
    if (!ok[p] || !ok[q]) { edge[a] = 0; continue; }
    const dr = col[3 * p] - col[3 * q], dg = col[3 * p + 1] - col[3 * q + 1], db = col[3 * p + 2] - col[3 * q + 2];
    edge[a] = Math.sqrt(dr * dr + dg * dg + db * db);
  }
  return valid / NA;
}

// How well the map fits the wheel. periodicity: share of the ring's edge energy sitting at
// exactly N cycles per turn. contrast: the comb is strong inside the ring and gone just
// outside it, which pins the ring's size.
export function combEval(map, rgba, W, H, N, NA, inside, outside = []) {
  const sum = new Float64Array(NA), edge = new Float64Array(NA);
  let pin = 0;
  for (const rho of inside) {
    if (ringEdges(map, rho, rgba, W, H, NA, edge) < 0.7) return { J: -1 };
    for (let a = 0; a < NA; a++) sum[a] += edge[a];
    pin += dft(edge, NA, N).p;
  }
  pin /= inside.length;
  let band = 0, dN = null;
  for (let f = N - 10; f <= N + 10; f++) {
    const d = dft(sum, NA, f);
    band += d.p;
    if (f === N) dN = d;
  }
  const periodicity = band > 0 ? dN.p / band : 0;
  let contrast = 0;
  if (outside.length) {
    let pout = 0;
    for (const rho of outside) {
      if (ringEdges(map, rho, rgba, W, H, NA, edge) >= 0.5) pout += dft(edge, NA, N).p;
    }
    pout /= outside.length;
    contrast = (pin - pout) / (pin + pout + 1e-9);
  }
  return { J: periodicity + 0.35 * contrast, periodicity, contrast, phase: Math.atan2(dN.im, dN.re), power: dN.p };
}

const makeMap = (E, o) => {
  const m = planeMapFrom(E, o);
  return m ? alignMap(m) : null;
};

// ---------------------------------------------------------------------------
// 1. FIND: red blobs -> ellipse
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function redBlobs(rgba, W, H) {
  const st = Math.max(1, Math.round(Math.max(W, H) / 320));
  const w = Math.floor(W / st), h = Math.floor(H / st);
  const mask = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = ((y * st) * W + x * st) * 4;
      const r = rgba[i], g = rgba[i + 1], b = rgba[i + 2];
      // roulette red: strong red, little green or blue (wood and gold have much more green than blue)
      if (r > 80 && r - g - Math.abs(g - b) > 45) mask[y * w + x] = 1;
    }
  }
  const blobs = [], stack = [];
  const maxArea = w * h * 0.01;
  for (let i0 = 0; i0 < mask.length; i0++) {
    if (mask[i0] !== 1) continue;
    let n = 0, sx = 0, sy = 0;
    stack.push(i0); mask[i0] = 2;
    while (stack.length) {
      const i = stack.pop(), x = i % w, y = (i - x) / w;
      n++; sx += x; sy += y;
      if (x > 0 && mask[i - 1] === 1) { mask[i - 1] = 2; stack.push(i - 1); }
      if (x < w - 1 && mask[i + 1] === 1) { mask[i + 1] = 2; stack.push(i + 1); }
      if (y > 0 && mask[i - w] === 1) { mask[i - w] = 2; stack.push(i - w); }
      if (y < h - 1 && mask[i + w] === 1) { mask[i + w] = 2; stack.push(i + w); }
    }
    if (n >= 3 && n <= maxArea) blobs.push({ x: (sx / n + 0.5) * st, y: (sy / n + 0.5) * st, n: n * st * st });
  }
  return blobs;
}

function ringFromBlobs(blobs) {
  if (blobs.length < 8) return null;
  const rnd = rng(1234 + blobs.length);
  let best = null;
  const norm = (E, p) => {
    const c = Math.cos(E.rot), s = Math.sin(E.rot), dx = p.x - E.cx, dy = p.y - E.cy;
    const u = (c * dx + s * dy) / E.a, v = (-s * dx + c * dy) / E.b;
    return { r: Math.hypot(u, v), th: Math.atan2(v, u) };
  };
  const score = (E, pool) => {
    const inl = [];
    const bins = new Uint8Array(12);
    for (const p of pool) {
      const q = norm(E, p);
      if (Math.abs(q.r - 1) < 0.08) { inl.push(p); bins[Math.floor(((q.th + Math.PI) / TAU) * 12) % 12] = 1; }
    }
    return { inl, cover: bins.reduce((a, b) => a + b, 0) };
  };
  for (let it = 0; it < 500; it++) {
    const seed = blobs[Math.floor(rnd() * blobs.length)];
    const sz = Math.sqrt(seed.n);
    const pool = blobs.filter((b) => b.n > seed.n / 3.5 && b.n < seed.n * 3.5 && Math.hypot(b.x - seed.x, b.y - seed.y) < 16 * sz + 20);
    if (pool.length < 8) continue;
    const pick = [seed];
    while (pick.length < 5) {
      const c = pool[Math.floor(rnd() * pool.length)];
      if (!pick.includes(c)) pick.push(c);
    }
    const E = fitEllipse(pick);
    if (!E || E.b / E.a < 0.25 || E.a < 3 * sz || E.a > 14 * sz) continue;
    let s = score(E, pool);
    if (s.inl.length < 8 || s.cover < 7) continue;
    const E2 = fitEllipse(s.inl);
    if (E2 && E2.b / E2.a >= 0.25) {
      const s2 = score(E2, pool);
      if (s2.inl.length >= s.inl.length) { s = s2; s.E = E2; }
    }
    const val = s.inl.length + 2 * s.cover;
    if (!best || val > best.val) best = { val, E: s.E || E, n: s.inl.length, cover: s.cover };
    if (best.n >= 16 && best.cover >= 11) break;
  }
  return best;
}

// ---------------------------------------------------------------------------
// 2. LOCK
const P_NAMES = ['cx', 'cy', 'a', 'b', 'rot', 'u', 'v'];
function evalAt(g, rgba, W, H, NA) {
  const map = makeMap(g.E, g.o);
  if (!map) return { J: -1 };
  const r = combEval(map, rgba, W, H, g.N, NA, g.inside, g.outside);
  r.map = map;
  return r;
}

// Coordinate descent on the seven geometry numbers (centre, axes, tilt, perspective).
function refine(g, rgba, W, H, { rounds = 2, scale = 1, NA = 360 } = {}) {
  let cur = evalAt(g, rgba, W, H, NA);
  if (cur.J < 0) return null;
  const steps = { cx: 2 * scale, cy: 2 * scale, a: g.E.a * 0.012 * scale, b: g.E.b * 0.012 * scale, rot: 0.014 * scale, u: 0.014 * scale, v: 0.014 * scale, size: 0.012 * scale };
  const get = (k) => (k === 'u' || k === 'v' ? g.o[k] : g.E[k]);
  const set = (k, val) => { if (k === 'u' || k === 'v') g.o[k] = val; else g.E[k] = val; };
  const tryMove = (apply, undo) => {
    apply();
    const r = evalAt(g, rgba, W, H, NA);
    if (r.J > cur.J) { cur = r; return true; }
    undo();
    return false;
  };
  for (let round = 0; round < rounds; round++) {
    for (const k of P_NAMES) {
      if (k === 'rot' && (g.E.a - g.E.b) / g.E.a < 0.03) continue; // a circle has no orientation
      const v0 = get(k), st = steps[k];
      if (!tryMove(() => set(k, v0 + st), () => set(k, v0))) tryMove(() => set(k, v0 - st), () => set(k, v0));
    }
    // both axes together (overall size)
    const a0 = g.E.a, b0 = g.E.b, f = steps.size;
    if (!tryMove(() => { g.E.a = a0 * (1 + f); g.E.b = b0 * (1 + f); }, () => { g.E.a = a0; g.E.b = b0; })) {
      tryMove(() => { g.E.a = a0 * (1 - f); g.E.b = b0 * (1 - f); }, () => { g.E.a = a0; g.E.b = b0; });
    }
    for (const k in steps) steps[k] *= 0.5;
  }
  Object.assign(g, { J: cur.J, periodicity: cur.periodicity, contrast: cur.contrast, phase: cur.phase, map: cur.map });
  return g;
}

function lockFromEllipse(E0, rgba, W, H) {
  // perspective search at N = 37, then check 38
  const inside0 = [0.94, 0.97, 1, 1.03, 1.06];
  const flat = E0.b / E0.a;
  const vMax = flat > 0.93 ? 0.1 : 0.35;
  let best = null;
  for (const N of [37, 38]) {
    let bN = null;
    for (let u = -0.1; u <= 0.1001; u += 0.05) {
      for (let v = -vMax; v <= vMax + 1e-6; v += 0.05) {
        const map = makeMap(E0, { u, v });
        if (!map) continue;
        const r = combEval(map, rgba, W, H, N, 360, inside0);
        if (!bN || r.periodicity > bN.periodicity) bN = { ...r, u, v, N };
      }
    }
    if (bN && (!best || bN.periodicity > best.periodicity * 1.08)) best = bN;
  }
  if (!best || best.periodicity < 0.12) return null;
  let g = { E: { ...E0 }, o: { u: best.u, v: best.v }, N: best.N, inside: inside0, outside: [] };
  if (!refine(g, rgba, W, H, { rounds: 3, scale: 1.5 })) return null;
  if (g.periodicity < 0.2) return null;

  // where does the pocket comb live, radially?
  const edge = new Float64Array(360), prof = [];
  let peak = 0;
  for (let rho = 0.5; rho <= 1.5001; rho += 0.025) {
    const ok = ringEdges(g.map, rho, rgba, W, H, 360, edge) >= 0.7;
    const p = ok ? dft(edge, 360, g.N).p : 0;
    prof.push({ rho, p });
    if (p > peak) peak = p;
  }
  const strong = prof.filter((q) => q.p > 0.12 * peak);
  // keep the stretch around the ring we fitted (rho ~ 1), allowing one weak gap (a metal band)
  let lo = 1, hi = 1;
  for (let changed = true; changed;) {
    changed = false;
    for (const q of strong) {
      if (q.rho < lo && lo - q.rho <= 0.08) { lo = q.rho; changed = true; }
      if (q.rho > hi && q.rho - hi <= 0.08) { hi = q.rho; changed = true; }
    }
  }
  hi += 0.0125; lo -= 0.0125;
  if (hi - lo < 0.06) return null;

  // renormalise: the ring's outer edge becomes radius 1
  const pts = [];
  for (let i = 0; i < 48; i++) pts.push(g.map.toImage(hi * Math.cos((i / 48) * TAU), hi * Math.sin((i / 48) * TAU)));
  const E = fitEllipse(pts);
  if (!E) return null;
  const c0 = g.map.toImage(0, 0);
  const cs = Math.cos(E.rot), sn = Math.sin(E.rot);
  const o = { u: (cs * (c0.x - E.cx) + sn * (c0.y - E.cy)) / E.a, v: (-sn * (c0.x - E.cx) + cs * (c0.y - E.cy)) / E.b };
  const rin = lo / hi;
  const span = 1 - rin;
  g = {
    E, o, N: g.N, rin,
    inside: [rin + span * 0.2, rin + span * 0.5, rin + span * 0.8],
    outside: [1.07, Math.max(0.2, rin - 0.08)],
  };
  if (!refine(g, rgba, W, H, { rounds: 3, scale: 1 })) return null;
  return g;
}

// ---------------------------------------------------------------------------
// 3. READ: pocket colours -> zero, wheel type, direction
function readPockets(g, rgba, W, H) {
  const N = g.N, pw = TAU / N;
  const theta0 = -g.phase / N; // a pocket boundary
  // which radii carry colour? (on many wheels only the number ring is coloured)
  const tmp = [0, 0, 0];
  const sampleSlot = (k, rho) => {
    let r = 0, gg = 0, b = 0, n = 0;
    for (const f of [-0.25, -0.12, 0, 0.12, 0.25]) {
      const th = theta0 + (k + 0.5 + f) * pw;
      const p = g.map.toImage(rho * Math.cos(th), rho * Math.sin(th));
      if (bilinear(rgba, W, H, p.x, p.y, tmp)) { r += tmp[0]; gg += tmp[1]; b += tmp[2]; n++; }
    }
    return n ? [r / n, gg / n, b / n] : null;
  };
  const redness = (c) => c[0] - c[1] - Math.abs(c[1] - c[2]);
  let bestRho = [], bestVar = 0;
  const cand = [];
  for (let rho = g.rin + 0.03; rho <= 0.975; rho += 0.03) {
    const vals = [];
    for (let k = 0; k < N; k++) { const c = sampleSlot(k, rho); if (c) vals.push(redness(c)); }
    if (vals.length < N * 0.8) continue;
    const m = vals.reduce((a, b) => a + b, 0) / vals.length;
    const v = vals.reduce((a, b) => a + (b - m) ** 2, 0) / vals.length;
    cand.push({ rho, v });
    if (v > bestVar) bestVar = v;
  }
  bestRho = cand.filter((c) => c.v > 0.5 * bestVar).map((c) => c.rho);
  if (!bestRho.length) return null;
  const slots = [];
  for (let k = 0; k < N; k++) {
    let r = 0, gg = 0, b = 0, n = 0;
    for (const rho of bestRho) { const c = sampleSlot(k, rho); if (c) { r += c[0]; gg += c[1]; b += c[2]; n++; } }
    if (!n) return null;
    const c = [r / n, gg / n, b / n];
    slots.push({ red: redness(c), green: c[1] - Math.max(c[0], c[2]), c });
  }
  const byGreen = slots.map((s, k) => ({ k, g: s.green })).sort((a, b) => b.g - a.g);
  const reds = slots.map((s) => s.red).sort((a, b) => a - b);
  const lowMed = reds[Math.floor(N * 0.2)], highMed = reds[Math.floor(N * 0.8)];
  if (highMed - lowMed < 25) return null; // no red/black contrast: not a wheel (or too blurred)
  const thr = (lowMed + highMed) / 2;
  if (byGreen[0].g < 8 || byGreen[0].g < byGreen[3].g + 6) return null; // no green pocket visible
  const isRed = slots.map((s) => s.red > thr);
  const tryLayout = (type, z, d) => {
    const order = LAYOUTS[type].order;
    if (order.length !== N) return -1;
    let ok = 0, tot = 0;
    for (let i = 0; i < N; i++) {
      const col = colorOf(order[i]);
      if (col === 'green') continue;
      const k = (((z + d * i) % N) + N) % N;
      tot++;
      if ((col === 'red') === isRed[k]) ok++;
    }
    return ok / tot;
  };
  const type = N === 38 ? 'american' : 'european';
  let best = null;
  const zeros = N === 38 ? [byGreen[0].k, byGreen[1].k] : [byGreen[0].k];
  for (const z of zeros) {
    for (const d of [1, -1]) {
      const agree = tryLayout(type, z, d);
      // American colours are mirror-symmetric, so prefer the standard clockwise numbering on ties
      if (!best || agree > best.agree + (d === -1 ? 0.02 : 0)) best = { z, d, agree };
    }
  }
  if (!best || best.agree < 0.8) return null;
  return { type, numDir: best.d, zeroAngle: theta0 + (best.z + 0.5) * pw, agree: best.agree, colourRadii: bestRho };
}

// Full detection on one frame. hint: optional rough ellipse (from taps) to skip the blob search.
export function findWheel(rgba, W, H, hint = null) {
  let E0 = hint;
  if (!E0) {
    const ring = ringFromBlobs(redBlobs(rgba, W, H));
    if (!ring) return null;
    E0 = ring.E;
  }
  const g = lockFromEllipse(E0, rgba, W, H);
  if (!g) return null;
  const id = readPockets(g, rgba, W, H);
  if (!id) return null;
  return { ...g, ...id };
}

// 4. TRACK: follow the wheel from the previous frame's geometry.
export function trackWheel(prev, rgba, W, H) {
  const g = { ...prev, E: { ...prev.E }, o: { ...prev.o } };
  // smooth hand motion: start where the wheel was heading
  if (prev.vel) { g.E.cx += prev.vel.x; g.E.cy += prev.vel.y; }
  let r = evalAt(g, rgba, W, H, 360);
  if (r.J < 0.75 * (prev.Jref || prev.J)) {
    // a jolt: look around for the comb before fine-tuning
    let best = { J: r.J, dx: 0, dy: 0 };
    const c = { x: prev.E.cx, y: prev.E.cy };
    for (let dx = -8; dx <= 8; dx += 4) {
      for (let dy = -8; dy <= 8; dy += 4) {
        g.E.cx = c.x + dx; g.E.cy = c.y + dy;
        const q = evalAt(g, rgba, W, H, 360);
        if (q.J > best.J) best = { J: q.J, dx, dy };
      }
    }
    g.E.cx = c.x + best.dx; g.E.cy = c.y + best.dy;
    r = { J: best.J };
  }
  if (!refine(g, rgba, W, H, { rounds: 2, scale: r.J > 0.9 * (prev.Jref || prev.J) ? 0.5 : 1 })) return null;
  // The wheel's position follows the hand freely, but its shape and the camera perspective
  // change slowly. Smoothing those stops frame-to-frame jitter, which matters most out at
  // the ball track where small errors in the pocket-ring fit are magnified.
  const K = 0.25;
  const size = Math.sqrt(g.E.a * g.E.b), size0 = Math.sqrt(prev.E.a * prev.E.b);
  const ratio = prev.E.b / prev.E.a + K * (g.E.b / g.E.a - prev.E.b / prev.E.a);
  const sm = size0 + 0.5 * (size - size0);
  g.E.a = sm / Math.sqrt(ratio); g.E.b = sm * Math.sqrt(ratio);
  g.E.rot = prev.E.rot + K * (g.E.rot - prev.E.rot);
  g.o.u = prev.o.u + K * (g.o.u - prev.o.u);
  g.o.v = prev.o.v + K * (g.o.v - prev.o.v);
  const fin = evalAt(g, rgba, W, H, 360);
  if (fin.J < 0) return null;
  Object.assign(g, { J: fin.J, periodicity: fin.periodicity, contrast: fin.contrast, phase: fin.phase, map: fin.map });
  const vx = g.E.cx - prev.E.cx, vy = g.E.cy - prev.E.cy;
  g.vel = { x: 0.5 * vx, y: 0.5 * vy };
  return g;
}

// Keeps the lock alive across frames; re-finds the wheel if it is lost.
export class WheelLock {
  constructor() {
    this.G = null; this.gen = 0; this.lost = 0; this.cooldown = 0; this.hint = null; this.searches = 0;
  }

  reset() { this.G = null; this.lost = 0; this.cooldown = 0; }

  // rough ellipse from taps, used once
  seed(E) { this.hint = E; this.G = null; this.cooldown = 0; }

  update(rgba, W, H) {
    if (this.G) {
      const g = trackWheel(this.G, rgba, W, H);
      if (g && g.J > Math.max(0.2, 0.45 * this.G.Jref)) {
        g.Jref = 0.97 * this.G.Jref + 0.03 * g.J;
        g.gen = this.gen;
        this.G = g; this.lost = 0;
        return g;
      }
      this.lost++;
      if (this.lost < 10) return null; // brief blur or occlusion: hold and retry
      this.G = null;
    }
    if (this.cooldown-- > 0) return null;
    this.searches++;
    const g = findWheel(rgba, W, H, this.hint);
    this.hint = null;
    if (!g) { this.cooldown = 3; return null; }
    g.Jref = g.J; g.gen = ++this.gen;
    this.G = g; this.lost = 0; this.searches = 0;
    return g;
  }
}
