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
  // roulette red: strong red, little green or blue (wood and gold have much more green than
  // blue). How strong "strong" is depends on the picture: a wheel filmed off a screen, or in
  // poor light, is washed out, so the bar is set from the reddest things actually in view.
  const red = new Int16Array(w * h), hist = new Uint32Array(256);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = ((y * st) * W + x * st) * 4;
      const r = rgba[i], g = rgba[i + 1], b = rgba[i + 2];
      const v = r > 60 ? Math.max(0, Math.min(255, r - g - Math.abs(g - b))) : 0;
      red[y * w + x] = v; hist[v]++;
    }
  }
  let acc = 0, top = 255;
  const want = Math.max(4, Math.round(w * h * 0.005));
  for (; top > 0; top--) { acc += hist[top]; if (acc >= want) break; }
  const thr = Math.max(18, Math.min(45, 0.45 * top));
  for (let i = 0; i < red.length; i++) if (red[i] > thr) mask[i] = 1;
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
  if (blobs.length < 8) return [];
  const rnd = rng(1234 + blobs.length);
  let best = null;
  const list = [];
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
    const cand = { val, E: s.E || E, n: s.inl.length, cover: s.cover };
    if (!best || val > best.val) best = cand;
    // keep a few different-looking candidates: on a wheel with two rings of red cells
    // (numbers and pockets) the first guess is not always the best place to start
    const same = (p, q) => Math.hypot(p.E.cx - q.E.cx, p.E.cy - q.E.cy) < 0.08 * q.E.a && Math.abs(p.E.a / q.E.a - 1) < 0.08;
    const dup = list.findIndex((q) => same(cand, q));
    if (dup < 0) list.push(cand);
    else if (val > list[dup].val) list[dup] = cand;
  }
  list.sort((p, q) => q.val - p.val);
  return list.slice(0, 5);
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

function lockFromEllipse(E0, rgba, W, H, forceN = 0) {
  // perspective search at N = 37, then check 38
  const inside0 = [0.94, 0.97, 1, 1.03, 1.06];
  const flat = E0.b / E0.a;
  const vMax = flat > 0.93 ? 0.1 : 0.35;
  let best = null;
  for (const N of forceN ? [forceN] : [37, 38]) {
    let bN = null;
    for (let u = -0.1; u <= 0.1001; u += 0.05) {
      for (let v = -vMax; v <= vMax + 1e-6; v += 0.05) {
        const map = makeMap(E0, { u, v });
        if (!map) continue;
        const r = combEval(map, rgba, W, H, N, 360, inside0);
        if (!bN || r.periodicity > bN.periodicity) bN = { ...r, u, v, N };
      }
    }
    // a single-zero wheel is far more common: 38 has to be clearly the better fit
    if (bN && (!best || bN.periodicity > best.periodicity * 1.3)) best = bN;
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
// 3. READ: match the whole colour code
// The order of red, black and green round a roulette wheel is fixed and known. Rather than
// classifying pockets one at a time, slide the entire known sequence round the measured
// ring and take the best match. Every pocket votes at once, so numerals, blur and glare
// cannot shift the answer. The match gives the wheel type, which way the numbers run and
// the exact angle of pocket 0.
const NA_C = 720;
const COS_C = new Float64Array(NA_C), SIN_C = new Float64Array(NA_C);
for (let a = 0; a < NA_C; a++) { COS_C[a] = Math.cos(((a + 0.5) / NA_C) * TAU); SIN_C[a] = Math.sin(((a + 0.5) / NA_C) * TAU); }

// colour round the ring: red-ness and green-ness at NA_C angles, averaged over a few radii
export function ringColour(map, radii, rgba, W, H) {
  const red = new Float64Array(NA_C), green = new Float64Array(NA_C), ok = new Uint8Array(NA_C);
  const Hm = map.H, tmp = [0, 0, 0];
  for (let a = 0; a < NA_C; a++) {
    let r = 0, g = 0, b = 0, n = 0;
    for (const rho of radii) {
      const x = rho * COS_C[a], y = rho * SIN_C[a];
      const w = Hm[2][0] * x + Hm[2][1] * y + Hm[2][2];
      if (bilinear(rgba, W, H, (Hm[0][0] * x + Hm[0][1] * y + Hm[0][2]) / w, (Hm[1][0] * x + Hm[1][1] * y + Hm[1][2]) / w, tmp)) { r += tmp[0]; g += tmp[1]; b += tmp[2]; n++; }
    }
    if (!n) continue;
    r /= n; g /= n; b /= n;
    ok[a] = 1;
    red[a] = r - g - Math.abs(g - b);
    green[a] = g - Math.max(r, b);
  }
  return { red, green, ok };
}

const TEMPLATES = new Map();
function template(type, dir) {
  const key = type + dir;
  let t = TEMPLATES.get(key);
  if (t) return t;
  const order = LAYOUTS[type].order, N = order.length, pw = TAU / N;
  const red = new Float64Array(NA_C), green = new Float64Array(NA_C);
  for (let a = 0; a < NA_C; a++) {
    const th = ((a + 0.5) / NA_C) * TAU;
    const i = (((Math.round((dir * th) / pw)) % N) + N) % N;
    const c = colorOf(order[i]);
    red[a] = c === 'red' ? 1 : c === 'black' ? -1 : -0.4;
    green[a] = c === 'green' ? 1 : 0;
  }
  t = { red: unit(red, null), green: unit(green, null) };
  TEMPLATES.set(key, t);
  return t;
}
function unit(x, ok) {
  let s = 0, n = 0;
  for (let i = 0; i < x.length; i++) if (!ok || ok[i]) { s += x[i]; n++; }
  const m = n ? s / n : 0;
  let v = 0;
  for (let i = 0; i < x.length; i++) if (!ok || ok[i]) v += (x[i] - m) ** 2;
  const sd = Math.sqrt(v / Math.max(1, n)) || 1;
  const out = new Float64Array(x.length);
  for (let i = 0; i < x.length; i++) out[i] = !ok || ok[i] ? (x[i] - m) / sd : 0;
  return out;
}

// Best alignment of the known colour code with the measured ring. centre/half (radians):
// search only near an expected angle; omit for a search all the way round.
export function matchPattern(col, type, dir, centre = null, half = 0) {
  const T = template(type, dir);
  const mr = unit(col.red, col.ok), mg = unit(col.green, col.ok);
  let nv = 0;
  for (let a = 0; a < NA_C; a++) nv += col.ok[a];
  if (nv < NA_C * 0.6) return { score: -1, phi: 0, cr: 0, cg: 0 };
  let s0 = 0, s1 = NA_C - 1;
  if (centre !== null) {
    const c = Math.round((centre / TAU) * NA_C), h = Math.ceil((half / TAU) * NA_C);
    s0 = c - h; s1 = c + h;
  }
  let best = -Infinity, bs = 0, bcr = 0, bcg = 0;
  const vals = new Map();
  for (let s = s0; s <= s1; s++) {
    let cr = 0, cg = 0;
    const sh = ((s % NA_C) + NA_C) % NA_C;
    for (let a = 0; a < NA_C; a++) {
      let j = a - sh;
      if (j < 0) j += NA_C;
      cr += mr[a] * T.red[j]; cg += mg[a] * T.green[j];
    }
    cr /= nv; cg /= nv;
    const v = 0.6 * cr + 0.4 * cg;
    vals.set(s, v);
    if (v > best) { best = v; bs = s; bcr = cr; bcg = cg; }
  }
  const lo = vals.get(bs - 1), hi = vals.get(bs + 1);
  let sub = 0;
  if (lo !== undefined && hi !== undefined) {
    const den = lo - 2 * best + hi;
    if (den < 0) sub = Math.max(-0.5, Math.min(0.5, (0.5 * (lo - hi)) / den));
  }
  // the template's pocket 0 is centred at angle 0; shifting it by s puts pocket 0 at angle s
  return { score: best, phi: ((bs + sub) / NA_C) * TAU, cr: bcr, cg: bcg };
}

// Pocket 0 is the green one. Red and black alternate all the way round, so a match that
// has slipped by two pockets (or four) still fits the red/black order almost as well: only
// the green pocket says which reading is the true one. Given a match (phi = angle of pocket
// 0), look at how green each pocket nearby actually is; if a neighbour within four pockets
// is plainly the green one and "pocket 0" is not, return how many pockets to shift by.
export function greenShift(col, type, dir, phi) {
  const N = LAYOUTS[type].order.length, pw = TAU / N, n = col.green.length;
  const zeros = type === 'american' ? [0, N / 2] : [0];
  const g = new Float64Array(N);
  const half = Math.max(1, Math.round((0.32 * pw / TAU) * n));
  for (let i = 0; i < N; i++) {
    const c = Math.round(((phi + dir * i * pw) / TAU) * n);
    let sum = 0, cnt = 0;
    for (let d = -half; d <= half; d++) { const a = (((c + d) % n) + n) % n; if (col.ok[a]) { sum += col.green[a]; cnt++; } }
    g[i] = cnt ? sum / cnt : NaN;
  }
  const vals = Array.from(g).filter((v) => !Number.isNaN(v)).sort((x, y) => x - y);
  if (vals.length < N * 0.7) return 0;
  const med = vals[vals.length >> 1];
  const mad = vals.map((v) => Math.abs(v - med)).sort((x, y) => x - y)[vals.length >> 1] + 1;
  const at = (k) => { let sum = 0; for (const z of zeros) { const v = g[(((z + k) % N) + N) % N]; if (Number.isNaN(v)) return NaN; sum += v; } return sum / zeros.length; };
  let bestK = 0, best = -Infinity;
  for (let k = -4; k <= 4; k++) { const v = at(k); if (!Number.isNaN(v) && v > best) { best = v; bestK = k; } }
  const here = at(0);
  if (bestK === 0 || Number.isNaN(here)) return 0;
  // the neighbour must stand right out from the ring, and clearly beat the current "zero"
  if (best - med < 6 * 1.4826 * mad + 8) return 0;
  if (best - here < 0.5 * (best - med)) return 0;
  return bestK;
}

// which radii carry the colour code? (on many wheels only the number ring is coloured)
function colourRadii(g, rgba, W, H) {
  const tmp = [0, 0, 0], cand = [];
  let top = 0;
  for (let rho = Math.max(0.45, g.rin - 0.25); rho <= 0.975; rho += 0.035) {
    let s = 0, s2 = 0, n = 0;
    for (let a = 0; a < NA_C; a += 4) {
      const p = g.map.toImage(rho * COS_C[a], rho * SIN_C[a]);
      if (!bilinear(rgba, W, H, p.x, p.y, tmp)) continue;
      const v = tmp[0] - tmp[1] - Math.abs(tmp[1] - tmp[2]);
      s += v; s2 += v * v; n++;
    }
    if (n < 120) continue;
    const sd = Math.sqrt(Math.max(0, s2 / n - (s / n) ** 2));
    cand.push({ rho, sd });
    if (sd > top) top = sd;
  }
  return { radii: cand.filter((c) => c.sd > 0.6 * top).map((c) => c.rho), strength: top };
}

// Where is pocket 0 and which way do the numbers run, for a wheel of the given type?
// (The type itself is NOT decided here: red and black alternate on both kinds of wheel, so
// the colour order fits either nearly as well. The pocket count decides it, see findWheel.)
function identify(g, rgba, W, H, type) {
  const cr = colourRadii(g, rgba, W, H);
  if (!cr.radii.length || cr.strength < 14) return null; // no red/black contrast: not a wheel, or too washed out
  const col = ringColour(g.map, cr.radii, rgba, W, H);
  let best = null;
  for (const dir of [1, -1]) {
    const m = matchPattern(col, type, dir);
    // real wheels are numbered clockwise; an American wheel's colours also read the same
    // both ways, so the clockwise reading wins ties
    const v = m.score + (dir === 1 ? 0.02 : 0);
    if (!best || v > best.v) best = { ...m, v, type, dir };
  }
  const gs = greenShift(col, type, best.dir, best.phi);
  if (gs) best.phi += best.dir * gs * (TAU / LAYOUTS[type].order.length);
  findDiag.id = { score: +best.score.toFixed(2), cr: +best.cr.toFixed(2), cg: +best.cg.toFixed(2), type: best.type, dir: best.dir, strength: +cr.strength.toFixed(0), per: g.periodicity && +g.periodicity.toFixed(2), N: g.N };
  // The green zero must show, unless the red/black order alone matches so well that there
  // is no doubt (on some wheels the green pocket is dark, or the ball is sitting on it).
  if (best.score < 0.42 || (best.cg < 0.2 && best.cr < 0.78)) return null;
  return { type: best.type, N: LAYOUTS[best.type].order.length, numDir: best.dir, zeroAngle: best.phi, agree: best.score, colourRadii: cr.radii };
}

// The rotor's real edges, measured directly.
// Evenly spaced pocket edges pin down the ANGLES of a lock (the fan of lines through the
// centre) but say little about its CIRCLES: a lock can have every pocket line right and
// still draw the rotor's edge too big and sagging to one side. So the edge is measured:
// in each direction round the wheel, walk outwards along that direction and find where the
// rotor's red/black code stops (and inwards, where it starts). Those points are on the true
// outer and inner edges of the coloured part of the rotor. An ellipse through the outer
// points becomes radius 1, whichever ring the lock first settled on.
const NSEC = 24;
function codeEdges(g, zero, rgba, W, H) {
  const T = template(g.type, g.numDir).red;
  const R0 = 0.35, R1 = 1.9, STEP = 0.02, nR = Math.round((R1 - R0) / STEP) + 1;
  const halfW = Math.round(NA_C / 24); // each direction looks at a 30-degree slice
  const shift = Math.round((zero / TAU) * NA_C);
  const P = Array.from({ length: NSEC }, () => new Float64Array(nR));
  for (let ir = 0; ir < nR; ir++) {
    const col = ringColour(g.map, [R0 + ir * STEP], rgba, W, H);
    for (let k = 0; k < NSEC; k++) {
      const c = Math.round(((k + 0.5) / NSEC) * NA_C);
      let n = 0, sm = 0, st = 0;
      for (let d = -halfW; d <= halfW; d++) {
        const a = (((c + d) % NA_C) + NA_C) % NA_C;
        if (!col.ok[a]) continue;
        n++; sm += col.red[a]; st += T[(((a - shift) % NA_C) + NA_C) % NA_C];
      }
      if (n < 1.4 * halfW) { P[k][ir] = NaN; continue; }
      sm /= n; st /= n;
      let cv = 0;
      for (let d = -halfW; d <= halfW; d++) {
        const a = (((c + d) % NA_C) + NA_C) % NA_C;
        if (col.ok[a]) cv += (col.red[a] - sm) * (T[(((a - shift) % NA_C) + NA_C) % NA_C] - st);
      }
      P[k][ir] = cv / n;
    }
  }
  const outer = [], inner = [], ratio = [];
  for (let k = 0; k < NSEC; k++) {
    const p = P[k], vals = Array.from(p).filter((v) => v > 0).sort((x, y) => x - y);
    if (vals.length < 5) continue;
    const plateau = vals[Math.floor(vals.length * 0.8)];
    if (plateau < 10) continue; // nothing coded in this direction (hidden, or off the picture)
    // the end of the strongly coded part: a fainter outer band (numerals over the colour,
    // or a reflection in a chrome ring) must not decide the edge in some directions only
    const th = 0.7 * plateau;
    let hi = -1, lo = -1;
    for (let i = nR - 1; i >= 1; i--) if (p[i] >= th && p[i - 1] >= th) { hi = i; break; }
    for (let i = 0; i + 1 < nR; i++) if (p[i] >= th && p[i + 1] >= th) { lo = i; break; }
    if (hi < 0 || lo < 0 || hi - lo < 3 || hi + 1 >= nR || Number.isNaN(p[hi + 1])) continue;
    const rOut = R0 + STEP * (hi + (p[hi] - th) / Math.max(1e-6, p[hi] - Math.max(0, p[hi + 1])));
    const rIn = lo > 0 && !Number.isNaN(p[lo - 1]) ? R0 + STEP * (lo - (p[lo] - th) / Math.max(1e-6, p[lo] - Math.max(0, p[lo - 1]))) : R0 + STEP * lo;
    const ang = ((k + 0.5) / NSEC) * TAU;
    outer.push(g.map.toImage(rOut * Math.cos(ang), rOut * Math.sin(ang)));
    inner.push(g.map.toImage(rIn * Math.cos(ang), rIn * Math.sin(ang)));
    ratio.push(rIn / rOut);
  }
  return { outer, inner, ratio };
}

// ellipse through edge points, ignoring the few that are off (a hand, a glare patch)
function edgeEllipse(pts) {
  if (pts.length < 12) return null;
  const n0 = pts.length;
  let E = fitEllipse(pts);
  if (!E) return null;
  const res = (E0, p) => {
    const c = Math.cos(E0.rot), sn = Math.sin(E0.rot), dx = p.x - E0.cx, dy = p.y - E0.cy;
    return Math.hypot((c * dx + sn * dy) / E0.a, (-sn * dx + c * dy) / E0.b) - 1;
  };
  for (let it = 0; it < 2; it++) {
    const keep = pts.filter((q) => Math.abs(res(E, q)) < (it ? 0.05 : 0.09));
    if (keep.length < 12) return null;
    const E2 = fitEllipse(keep);
    if (!E2) return null;
    E = E2; pts = keep;
  }
  let ss = 0;
  for (const q of pts) ss += res(E, q) ** 2;
  return Math.sqrt(ss / pts.length) < 0.025 && E.b / E.a > 0.2 && pts.length >= 0.6 * n0 ? { E, n: pts.length } : null;
}

function pinScale(g, rgba, W, H, findZero = false) {
  let zero = g.zeroAngle;
  if (findZero) {
    // the rotor has turned since the lock was made: find where pocket 0 is now
    const m0 = matchPattern(ringColour(g.map, g.colourRadii, rgba, W, H), g.type, g.numDir);
    if (m0.score < 0.4) return g;
    zero = m0.phi;
  }
  const ed = codeEdges(g, zero, rgba, W, H);
  const fit = edgeEllipse(ed.outer);
  if (findDiag.trace) findDiag.trace.push(`edges: ${ed.outer.length} directions measured, outer ellipse ${fit ? `a=${fit.E.a.toFixed(0)} b=${fit.E.b.toFixed(0)} c=(${fit.E.cx.toFixed(0)},${fit.E.cy.toFixed(0)}) from ${fit.n}` : 'not fitted'}`);
  if (!fit) return g;
  const E = fit.E;
  const c0 = g.map.toImage(0, 0), cs = Math.cos(E.rot), sn = Math.sin(E.rot);
  const o = { u: (cs * (c0.x - E.cx) + sn * (c0.y - E.cy)) / E.a, v: (-sn * (c0.x - E.cx) + cs * (c0.y - E.cy)) / E.b };
  if (Math.hypot(o.u, o.v) > 0.6) return g;
  const rr = ed.ratio.slice().sort((x, y) => x - y);
  const rin = Math.max(0.3, Math.min(0.92, rr[rr.length >> 1])), span = 1 - rin;
  const radii = [0.15, 0.3, 0.45, 0.6, 0.75, 0.88].map((f) => rin + span * f);
  const out = { ...g, E, o, rin, inside: [rin + span * 0.2, rin + span * 0.5, rin + span * 0.8], outside: [1.07, Math.max(0.2, rin - 0.08)], codeRadii: radii, edgeN: fit.n };
  const r = evalAt(out, rgba, W, H, 360);
  if (r.J < 0) return g;
  return Object.assign(out, { J: r.J, periodicity: r.periodicity, contrast: r.contrast, phase: r.phase, map: r.map });
}

export const findDiag = { stage: '' };

export function findWheel(rgba, W, H, hint = null) {
  let starts = [];
  findDiag.stage = 'blobs';
  if (hint) starts = [hint];
  else {
    const blobs = redBlobs(rgba, W, H);
    findDiag.blobs = blobs.length;
    const rings = ringFromBlobs(blobs);
    if (!rings.length) return null;
    starts = rings.map((r) => r.E);
    // the same centre one ring further in or out, in case the guess sat on the wrong ring
    for (const f of [0.82, 1.22]) starts.push({ ...rings[0].E, a: rings[0].E.a * f, b: rings[0].E.b * f });
  }
  // Lock from each start, once as a 37-pocket wheel and once as a 38-pocket wheel, and
  // score each: how evenly the pocket edges repeat at that count (the strong evidence for
  // the count) plus how well that wheel's known colour order then lines up all the way round.
  const cands = [];
  for (const E0 of starts) {
    let top = 0;
    for (const N of [37, 38]) {
      findDiag.stage = 'lock';
      const g = lockFromEllipse(E0, rgba, W, H, N);
      if (!g) { if (findDiag.trace) findDiag.trace.push(`start a=${E0.a.toFixed(0)} c=(${E0.cx.toFixed(0)},${E0.cy.toFixed(0)}) N=${N}: no lock`); continue; }
      findDiag.stage = 'read';
      const id = identify(g, rgba, W, H, N === 37 ? 'european' : 'american');
      if (!id) { if (findDiag.trace) findDiag.trace.push(`start a=${E0.a.toFixed(0)} c=(${E0.cx.toFixed(0)},${E0.cy.toFixed(0)}) N=${N} -> a=${g.E.a.toFixed(0)} b=${g.E.b.toFixed(0)} c=(${g.E.cx.toFixed(0)},${g.E.cy.toFixed(0)}) rin=${g.rin.toFixed(2)} per=${g.periodicity.toFixed(2)}: unread ${JSON.stringify(findDiag.id)}`); continue; }
      // a single-zero wheel is far more common, so it gets the benefit of a small doubt
      const v = g.periodicity + 0.5 * id.agree + (N === 37 ? 0.05 : 0);
      if (findDiag.trace) findDiag.trace.push(`start a=${E0.a.toFixed(0)} c=(${E0.cx.toFixed(0)},${E0.cy.toFixed(0)}) N=${N} -> a=${g.E.a.toFixed(0)} b=${g.E.b.toFixed(0)} c=(${g.E.cx.toFixed(0)},${g.E.cy.toFixed(0)}) per=${g.periodicity.toFixed(2)} agree=${id.agree.toFixed(2)} v=${v.toFixed(2)}`);
      cands.push({ g: { ...g, ...id }, v, area: g.E.a * g.E.b });
      if (v > top) top = v;
    }
    if (top > 1.35) break; // unmistakable: no need to try the other starts
  }
  if (!cands.length) return null;
  cands.sort((p, q) => q.v - p.v);
  let best = cands[0];
  // a separate, clearly bigger wheel that reads nearly as well is the real one: a small
  // wheel graphic on a screen, or a second wheel further away, should not win
  for (const c of cands) {
    const apart = Math.hypot(c.g.E.cx - best.g.E.cx, c.g.E.cy - best.g.E.cy) > 0.8 * Math.max(c.g.E.a, best.g.E.a);
    if (apart && c.area > 2 * best.area && c.v > 0.85 * best.v) best = c;
  }
  // a half-right lock is worse than none: it would misnumber every pocket
  if (best.g.agree < 0.45 || best.g.periodicity < 0.3) return null;
  // and a second zero needs strong evidence: 38 evenly spaced pockets, unmistakably
  if (best.g.N === 38 && best.g.periodicity < 0.7) return null;
  // twice: the second pass measures along the corrected circles
  let g = pinScale(best.g, rgba, W, H);
  if (g !== best.g) { const g2 = pinScale(g, rgba, W, H); if (g2 !== g && g2.J > 0.8 * g.J) g = g2; }
  const again = identify(g, rgba, W, H, best.g.type); // same reading, in the pinned geometry
  if (!again || again.agree < 0.45) return null;
  if (g.codeRadii) again.colourRadii = g.codeRadii;
  return { ...g, ...again };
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
// A lock part-way between two locks of the same wheel: blend where each puts the ring's
// outer edge and its centre in the picture, then rebuild.
function blendLock(g, f, k, rgba, W, H) {
  const pts = [];
  for (let i = 0; i < 48; i++) {
    const c = Math.cos((i / 48) * TAU), s = Math.sin((i / 48) * TAU);
    const p = g.map.toImage(c, s), q = f.map.toImage(c, s);
    pts.push({ x: p.x + k * (q.x - p.x), y: p.y + k * (q.y - p.y) });
  }
  const E = fitEllipse(pts);
  if (!E) return g;
  const c0 = g.map.toImage(0, 0), c1 = f.map.toImage(0, 0);
  const cx = c0.x + k * (c1.x - c0.x), cy = c0.y + k * (c1.y - c0.y);
  const cs = Math.cos(E.rot), sn = Math.sin(E.rot);
  const o = { u: (cs * (cx - E.cx) + sn * (cy - E.cy)) / E.a, v: (-sn * (cx - E.cx) + cs * (cy - E.cy)) / E.b };
  const rin = g.rin + k * (f.rin - g.rin), span = 1 - rin;
  const out = { ...g, E, o, rin, inside: [rin + span * 0.2, rin + span * 0.5, rin + span * 0.8], outside: [1.07, Math.max(0.2, rin - 0.08)], colourRadii: f.colourRadii };
  const r = evalAt(out, rgba, W, H, 360);
  if (!(r.J > 0.8 * g.J)) return g;
  return Object.assign(out, { J: r.J, periodicity: r.periodicity, contrast: r.contrast, phase: r.phase, map: r.map });
}

// A coarse grey picture of everything outside the rotor: the bowl, the table, the room.
// If it has not changed, the camera has not moved.
const SW = 48, SH = 27;
export const sceneDiag = { corr: 0, ad: 0 };
function sceneSignature(rgba, W, H, E) {
  const sig = new Float32Array(SW * SH), mask = new Uint8Array(SW * SH);
  const cs = Math.cos(E.rot), sn = Math.sin(E.rot);
  for (let j = 0; j < SH; j++) {
    for (let i = 0; i < SW; i++) {
      const x = ((i + 0.5) / SW) * W, y = ((j + 0.5) / SH) * H;
      let v = 0, n = 0;
      for (let dy = -2; dy <= 2; dy += 2) for (let dx = -2; dx <= 2; dx += 2) {
        const xi = Math.min(W - 1, Math.max(0, Math.round(x + dx))), yi = Math.min(H - 1, Math.max(0, Math.round(y + dy)));
        const k = (yi * W + xi) * 4;
        v += rgba[k] + 2 * rgba[k + 1] + rgba[k + 2]; n += 4;
      }
      sig[j * SW + i] = v / n;
      const u = (cs * (x - E.cx) + sn * (y - E.cy)) / (1.12 * E.a), w = (-sn * (x - E.cx) + cs * (y - E.cy)) / (1.12 * E.b);
      mask[j * SW + i] = u * u + w * w > 1 ? 1 : 0;
    }
  }
  return { sig, mask };
}
// Same camera position? Compare cell by cell, after allowing for an overall change in
// brightness. Most cells must be unchanged, and in particular most of the cells that sit on
// an edge (those change first if the camera shifts). Something new in part of the picture
// (a hand, an object put down) does not count as the camera moving.
function sceneSame(a, b) {
  const n = a.sig.length, d = [];
  for (let i = 0; i < n; i++) if (a.mask[i]) d.push(b.sig[i] - a.sig[i]);
  if (d.length < 80) return false;
  const off = d.slice().sort((p, q) => p - q)[d.length >> 1];
  let ok = 0, tot = 0, eOk = 0, eTot = 0;
  const edges = [];
  for (let i = 0; i < n; i++) {
    if (!a.mask[i]) continue;
    const x = i % SW, y = (i / SW) | 0;
    const e = Math.abs(a.sig[y * SW + Math.min(SW - 1, x + 1)] - a.sig[y * SW + Math.max(0, x - 1)]) + Math.abs(a.sig[Math.min(SH - 1, y + 1) * SW + x] - a.sig[Math.max(0, y - 1) * SW + x]);
    edges.push({ i, e });
  }
  const cut = edges.map((q) => q.e).sort((p, q) => p - q)[Math.floor(edges.length * 0.7)];
  for (const { i, e } of edges) {
    const good = Math.abs(b.sig[i] - a.sig[i] - off) < 9 + 0.2 * e;
    tot++; if (good) ok++;
    if (e >= cut && e > 12) { eTot++; if (good) eOk++; }
  }
  sceneDiag.corr = ok / tot; sceneDiag.ad = eTot ? eOk / eTot : 1;
  return ok / tot > 0.7 && (eTot < 20 || eOk / eTot > 0.75);
}

export class WheelLock {
  constructor() {
    this.G = null; this.gen = 0; this.lost = 0; this.cooldown = 0; this.hint = null; this.searches = 0; this.sinceFresh = 0;
    this.good = null; this.goodSig = null; this.sinceGood = 0; this.typeDoubt = 0; this.sincePin = 0; this.unread = 0;
  }

  reset() { this.G = null; this.lost = 0; this.cooldown = 0; this.good = null; this.goodSig = null; }

  // rough ellipse from taps, used once
  seed(E) { this.hint = E; this.G = null; this.cooldown = 0; }

  // The picture the lock lives in has been cropped or zoomed: an old point (x, y) is now at
  // ((x - x0) * k, (y - y0) * k). Carry the lock across so nothing has to be found again.
  remap(x0, y0, k) {
    for (const g of [this.G, this.good]) {
      if (!g) continue;
      g.E = { ...g.E, cx: (g.E.cx - x0) * k, cy: (g.E.cy - y0) * k, a: g.E.a * k, b: g.E.b * k };
      if (g.vel) g.vel = { x: g.vel.x * k, y: g.vel.y * k };
      const map = makeMap(g.E, g.o);
      if (map) g.map = map;
    }
    this.goodSig = null; this.sinceGood = 8; // the steady-scene picture has to be taken again
  }

  // busy: a spin is being followed, so skip the occasional heavy re-check (it costs frames)
  // codeConf: how well the rotor's colour code could be read through this lock on the last
  // frame (0..1). That is the real test of a lock: evenly spaced edges can be found in the
  // wrong place, the wheel's own colour order cannot.
  update(rgba, W, H, busy = false, codeConf = 1) {
    if (this.G) {
      this.unread = codeConf < 0.25 ? this.unread + 1 : 0;
      // The code has been unreadable for a while. Either the rotor is spinning too fast to
      // see (nothing to do but hold), or the lock has slipped off the wheel (the camera
      // moved). A fresh look from scratch settles it: if it can read the wheel, take it.
      if (this.unread >= 20 && this.unread % 20 === 0) {
        const f = findWheel(rgba, W, H);
        if (f) {
          f.Jref = f.J; f.gen = ++this.gen; // a new lock: everything measured against the old one starts again
          this.G = f; this.lost = 0; this.unread = 0; this.sinceFresh = 0; this.sincePin = 0;
          this.good = { ...f }; this.goodSig = sceneSignature(rgba, W, H, f.E); this.sinceGood = 0;
          return f;
        }
      }
      let g = trackWheel(this.G, rgba, W, H);
      // healthy: the pocket edges are still clearly there, or (small or soft pictures, where
      // edges are faint) the wheel's colour code is being read through this lock just fine
      const healthy = g && (g.J > Math.max(0.2, 0.45 * this.G.Jref) || (codeConf >= 0.5 && g.J > 0.12));
      const strong = g && g.J > 0.7 * this.G.Jref && codeConf >= 0.4;
      // The pockets cannot be made out (rotor spinning fast enough to blur, or something in
      // the way) but nothing else in the picture has moved: the wheel is where it was.
      // Hold the last good geometry instead of losing the wheel.
      if (codeConf < 0.25 && this.good && this.goodSig) {
        const now = sceneSignature(rgba, W, H, this.good.E);
        now.mask = this.goodSig.mask;
        if (sceneSame(this.goodSig, now)) {
          const h = { ...this.good, held: true, vel: null, gen: this.gen, Jref: this.G.Jref };
          this.G = h; this.lost = 0;
          return h;
        }
      }
      if (healthy) {
        g.held = false;
        // Following the wheel frame to frame can creep over time. A detection from scratch
        // has no memory, so it cannot creep: once a second, detect afresh and snap to it
        // (as long as it is clearly the same wheel at the same size).
        // Cheap and often: keep the size pinned to the rotor's edge (a couple of ms).
        if (++this.sincePin >= 15) {
          this.sincePin = 0;
          const pnd = pinScale(g, rgba, W, H, true);
          if (pnd !== g) {
            const size = Math.sqrt((pnd.E.a * pnd.E.b) / (g.E.a * g.E.b));
            if (size > 0.85 && size < 1.18) g = blendLock(g, { ...pnd, colourRadii: pnd.codeRadii || g.colourRadii }, 0.35, rgba, W, H);
          }
        }
        // Rarely: a full detection from scratch, as a check on everything else.
        if (++this.sinceFresh >= 150 && !busy) {
          this.sinceFresh = 0;
          // start from the current ellipse (cheap): the perspective is searched again from
          // nothing and the size is pinned to the coloured ring's edge, which is what creeps
          const f = findWheel(rgba, W, H, { ...g.E });
          // Two fresh looks in a row that read a different kind of wheel, and read it better:
          // the lock was wrong about the wheel. Start again from the fresh one.
          if (f && f.type !== g.type) {
            if (++this.typeDoubt >= 2) { this.typeDoubt = 0; this.G = null; this.good = null; this.goodSig = null; this.hint = { ...f.E }; return null; }
          } else this.typeDoubt = 0;
          if (f && f.type === g.type) {
            const size = Math.sqrt((f.E.a * f.E.b) / (g.E.a * g.E.b));
            const far = Math.hypot(f.E.cx - g.E.cx, f.E.cy - g.E.cy) / g.E.a;
            // same wheel, same size: lean towards the fresh look rather than jumping to it,
            // so the geometry cannot creep but also never jolts the ball's measured radius
            if (size > 0.93 && size < 1.07 && far < 0.2 && f.J > 0.85 * g.J) g = blendLock(g, f, 0.3, rgba, W, H);
            else if (f.J > 1.15 * g.J) g = { ...f, vel: null }; // the fresh look is plainly better: trust it
          }
        }
        // the reference only follows the lock while the wheel can actually be read through it
        g.Jref = codeConf >= 0.4 ? 0.97 * this.G.Jref + 0.03 * g.J : this.G.Jref;
        g.gen = this.gen;
        this.G = g; this.lost = 0;
        if (healthy && codeConf >= 0.5 && ++this.sinceGood >= 10) {
          this.sinceGood = 0;
          this.good = { ...g };
          this.goodSig = sceneSignature(rgba, W, H, g.E);
        }
        return g;
      }
      this.lost++;
      if (this.lost < 10) return null; // brief blur or occlusion: hold and retry
      this.G = null;
    }
    // Lost it (a hand in the way, a fast rotor), but the picture is back to what it was when
    // the wheel was last seen clearly: it is still there. Pick the old geometry up again.
    if (this.good && this.goodSig && this.unread > 0) {
      const now = sceneSignature(rgba, W, H, this.good.E);
      now.mask = this.goodSig.mask;
      if (sceneSame(this.goodSig, now)) {
        const h = { ...this.good, held: true, vel: null, gen: this.gen, Jref: this.good.Jref || this.good.J };
        this.G = h; this.lost = 0;
        return h;
      }
    }
    if (this.cooldown-- > 0) return null;
    this.searches++;
    const g = findWheel(rgba, W, H, this.hint);
    this.hint = null;
    if (!g) { this.cooldown = 3; return null; }
    g.Jref = g.J; g.gen = ++this.gen;
    this.G = g; this.lost = 0; this.searches = 0;
    this.good = { ...g }; this.goodSig = sceneSignature(rgba, W, H, g.E); this.sinceGood = 0;
    return g;
  }
}
