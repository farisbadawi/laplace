// The wheel's own slow-down curve.
//
// A ball on a given wheel slows down the same way every spin: once it is going at some
// speed, the time left until it comes off the rim is always (nearly) the same. So rather
// than trusting a formula for friction, the app records the curve from the spins it has
// watched and reads the future off it.
//
// Speed is measured by lap time: how long the ball took to come back round to the same
// place. That cancels any distortion from the camera angle, because both sightings are at
// the same spot in the picture. On real footage this times the ball to a few hundredths of
// a second, where a fitted formula was out by half a second.
//
// Everything is anchored on the moment the lap speed crosses a fixed "anchor" speed a
// little above the speed at which the ball leaves the rim. From that moment to the pocket
// the ball ends in, the wheel does roughly the same thing every time, and what it does is
// learned from results: a constant offset, and how long the rotor keeps turning under the
// ball before it is caught.

import { TAU, wrapPi } from './wheel.js';
import { mulberry32 } from './predictor.js';

// speed grid (turns per second): G0 * GR^k
export const G0 = 0.12, GR = 1.03, GN = 125;
export const gSpeed = (k) => G0 * GR ** k;
export const gIndex = (w) => Math.log(w / G0) / Math.log(GR);

const median = (v) => {
  if (!v.length) return NaN;
  const s = [...v].sort((a, b) => a - b), m = s.length >> 1;
  return s.length % 2 ? s[m] : 0.5 * (s[m - 1] + s[m]);
};

// straight line y = a + b x that ignores stray points
function robustLine(pts) {
  let a = 0, b = 0;
  for (let it = 0; it < 4; it++) {
    const n = pts.length;
    let sx = 0, sy = 0, sxx = 0, sxy = 0;
    for (const p of pts) { sx += p.x; sy += p.y; sxx += p.x * p.x; sxy += p.x * p.y; }
    const den = n * sxx - sx * sx;
    if (Math.abs(den) < 1e-12) return null;
    b = (n * sxy - sx * sy) / den; a = (sy - b * sx) / n;
    const res = pts.map((p) => Math.abs(p.y - a - b * p.x));
    const mad = [...res].sort((p, q) => p - q)[n >> 1];
    const keep = pts.filter((_, i) => res[i] < 3 * mad + 1e-3);
    if (keep.length < 5 || keep.length === pts.length) break;
    pts = keep;
  }
  return { a, b };
}

// One more sighting has been added to the spin (arrays t, u): if the ball was seen at this
// same angle one lap ago, that is a lap time. j is a cursor kept by the caller.
export function lapSample(t, u, n, cursor) {
  const target = u[n] - TAU;
  let j = cursor.j;
  while (j + 1 < n && u[j + 1] < target) j++;
  cursor.j = j;
  if (j + 1 >= n || u[j] > target || u[j + 1] < target) return null;
  const dt = t[j + 1] - t[j], du = u[j + 1] - u[j];
  if (dt > 0.25 || du <= 0) return null;
  const T = t[n] - (t[j] + (dt * (target - u[j])) / du);
  return T > 0.15 && T < 8 ? { t: t[n], u: u[n], w: 1 / T } : null;
}

export function lapSamples(t, u) {
  const out = [], cursor = { j: 0 };
  for (let n = 1; n < t.length; n++) {
    const l = lapSample(t, u, n, cursor);
    if (l) out.push(l);
  }
  return out;
}

// When (and at what travelled angle) did this spin's lap speed cross grid speed k?
export function crossing(L, k) {
  const w = gSpeed(k);
  let near = L.filter((l) => Math.abs(l.w / w - 1) < 0.06);
  if (near.length < 8) near = L.filter((l) => Math.abs(l.w / w - 1) < 0.1);
  if (near.length < 6) return null;
  let lo = 0;
  for (const l of near) if (l.w < w) lo++;
  if (lo < 2 || near.length - lo < 2) return null; // really crossed, not just approached
  const ft = robustLine(near.map((l) => ({ x: l.w - w, y: l.t })));
  const fu = robustLine(near.map((l) => ({ x: l.w - w, y: l.u })));
  return ft && fu && ft.b < 0 ? { t: ft.a, u: fu.a } : null;
}

// One spin's curve: its crossing of every grid speed it passed through.
export function spinCurve(L) {
  const tk = new Array(GN).fill(null), uk = new Array(GN).fill(null);
  if (L.length < 8) return { tk, uk };
  let wLo = Infinity, wHi = 0;
  for (const l of L) { if (l.w < wLo) wLo = l.w; if (l.w > wHi) wHi = l.w; }
  const k0 = Math.max(0, Math.floor(gIndex(wLo))), k1 = Math.min(GN - 1, Math.ceil(gIndex(wHi)));
  for (let k = k0; k <= k1; k++) {
    const c = crossing(L, k);
    if (c) { tk[k] = c.t; uk[k] = c.u; }
  }
  return { tk, uk };
}

// compact form for storage: times relative to tRef, only the range that was crossed
export function packCurve(c, tRef, uRef) {
  let k0 = -1, k1 = -1;
  for (let k = 0; k < GN; k++) if (c.tk[k] !== null) { if (k0 < 0) k0 = k; k1 = k; }
  if (k0 < 0) return null;
  const r3 = (x) => Math.round(x * 1000) / 1000;
  const t = [], u = [];
  for (let k = k0; k <= k1; k++) { t.push(c.tk[k] === null ? null : r3(c.tk[k] - tRef)); u.push(c.uk[k] === null ? null : r3(c.uk[k] - uRef)); }
  return { k0, t, u };
}
function unpack(ck) {
  const tk = new Array(GN).fill(null), uk = new Array(GN).fill(null);
  for (let i = 0; i < ck.t.length; i++) { tk[ck.k0 + i] = ck.t[i]; uk[ck.k0 + i] = ck.u[i]; }
  return { tk, uk };
}

// The wheel's curve: typical time and travel between neighbouring grid speeds.
// dt[k] is the time taken to slow from speed k+1 to speed k; du[k] the angle travelled.
export function wheelCurve(curves) {
  const T = Array.from({ length: GN }, () => []), U = Array.from({ length: GN }, () => []);
  for (const c of curves) {
    let prev = -1;
    for (let k = 0; k < GN; k++) {
      if (c.tk[k] === null) continue;
      if (prev >= 0 && k - prev <= 4) {
        // a gap of a few missing crossings is shared out evenly
        const dt = (c.tk[prev] - c.tk[k]) / (k - prev), du = (c.uk[prev] - c.uk[k]) / (k - prev);
        if (dt > 0 && du > 0) for (let q = prev; q < k; q++) { T[q].push(dt); U[q].push(du); }
      }
      prev = k;
    }
  }
  const dt = new Array(GN).fill(null), du = new Array(GN).fill(null);
  let n = 0;
  for (let k = 0; k < GN; k++) if (T[k].length) { dt[k] = median(T[k]); du[k] = median(U[k]); n = Math.max(n, T[k].length); }
  return { dt, du, n };
}

// time and travel from lap speed w down to grid index kA (null if the curve does not reach)
export function toAnchor(curve, w, kA) {
  const x = gIndex(w);
  if (x < kA) return null;
  const k1 = Math.floor(x);
  let T = 0, U = 0;
  for (let k = kA; k < k1; k++) {
    if (curve.dt[k] === null) return null;
    T += curve.dt[k]; U += curve.du[k];
  }
  const f = x - k1;
  if (f > 1e-6) {
    const d = curve.dt[k1] ?? (k1 > kA ? curve.dt[k1 - 1] : null);
    const e = curve.du[k1] ?? (k1 > kA ? curve.du[k1 - 1] : null);
    if (d === null || d === undefined) return null;
    T += f * d; U += f * e;
  }
  return { T, U };
}

const rotorPhi = (r, x) => r.phi + r.w * x + 0.5 * r.a * x * x;

// Learn the model from finished spins. Each record carries: ck (packed curve, times
// relative to its drop), dir, thetaRef0 (stator angle where u = uRef), rotor fit about the
// drop, psiRes (rotor angle of the result pocket), aDrop/uDrop bookkeeping.
export function learnCurveModel(spins, N) {
  const recs = spins.filter((s) => s.ck && s.ck.t && s.ck.t.length >= 3);
  if (!recs.length) return null;
  const curves = recs.map((r) => unpack(r.ck));
  const curve = wheelCurve(curves);
  // the slowest speed most spins were still seen at, and an anchor a little above it
  const lows = curves.map((c) => c.tk.findIndex((v) => v !== null));
  const sorted = [...lows].sort((a, b) => a - b);
  const kLow = sorted[Math.min(sorted.length - 1, Math.floor(0.75 * sorted.length))];
  let kA = kLow + 3;
  while (kA < GN - 2 && curve.dt[kA] === null) kA++;
  let kTop = kA;
  while (kTop + 1 < GN && curve.dt[kTop] !== null) kTop++;
  // anchor to the moment the ball was seen to leave the rim (times are relative to that)
  const tA = curves.map((c) => c.tk[kA]);
  const a2d = median(tA.filter((v) => v !== null).map((v) => -v));
  const model = { curve, kA, kTop, wA: gSpeed(kA), a2d: Number.isFinite(a2d) ? a2d : 2, nCurve: recs.length, n: 0, c: 0, sd: Infinity, D: 0, N };

  // landing: result pocket relative to what was under the ball at the anchor
  const pw = TAU / N;
  const land = [];
  recs.forEach((r, i) => {
    if (tA[i] === null || !r.rotor || !Number.isFinite(r.psiRes)) return;
    land.push({ r, tA: tA[i], thA: r.thetaRef + r.dir * curves[i].uk[kA], Om: Math.abs(r.rotor.w) });
  });
  model.n = land.length;
  // How long the rotor keeps turning under the ball after the anchor: until the ball is
  // caught by the pockets. Starting guess: the time to the drop plus most of a second of
  // falling. With a few spins at different rotor speeds it can be measured: it is the value
  // that makes the landing offsets agree. The guess keeps it sane while there is little data.
  const D0 = model.a2d + 0.8;
  model.D = D0;
  if (!land.length) return model;
  const yAt = (l, D) => l.r.dir * wrapPi(l.r.psiRes - l.thA + rotorPhi(l.r.rotor, l.tA + D));
  const conc = (D) => {
    let C = 0, S = 0;
    for (const l of land) { const y = yAt(l, D); C += Math.cos(y); S += Math.sin(y); }
    return { R: Math.hypot(C, S) / land.length, mu: Math.atan2(S, C) };
  };
  let best = { D: D0, ...conc(D0) };
  if (land.length >= 3) {
    const scan = [];
    let Rmax = 0;
    for (let D = Math.max(0.2, D0 - 1.5); D <= D0 + 1.5001; D += 0.04) { const c = conc(D); scan.push({ D, ...c }); if (c.R > Rmax) Rmax = c.R; }
    // how sharply the data speak (von Mises concentration), discounted for small samples
    const n = land.length;
    const kappa = Math.min(30, (Rmax * (2 - Rmax * Rmax)) / Math.max(1e-3, 1 - Rmax * Rmax)) * ((n - 2) / n);
    let bestScore = -Infinity;
    for (const c of scan) {
      const score = kappa * n * c.R - ((c.D - D0) ** 2) / (2 * 0.6 * 0.6);
      if (score > bestScore) { bestScore = score; best = c; }
    }
  }
  model.D = best.D;
  // drop one or two wild results (a ball that hit a deflector and flew) before the mean
  let ys = land.map((l) => yAt(l, best.D));
  let mu = best.mu;
  if (ys.length >= 6) {
    const dev = ys.map((y) => Math.abs(wrapPi(y - mu)));
    const cut = 2.5 * 1.4826 * median(dev) + 1.5 * pw;
    const keep = ys.filter((_, i) => dev[i] <= cut);
    if (keep.length >= 0.7 * ys.length) {
      let C = 0, S = 0;
      for (const y of keep) { C += Math.cos(y); S += Math.sin(y); }
      mu = Math.atan2(S, C);
    }
  }
  let ss = 0;
  for (const y of ys) ss += wrapPi(y - mu) ** 2;
  const n = ys.length;
  const sdHat = Math.sqrt(ss / n) / pw; // pockets
  model.c = mu;
  // honest spread: what was seen, widened for how few spins it rests on
  model.sd = Math.sqrt(sdHat * sdHat * (1 + 1 / n) + 36 / (n * n));
  model.sdSeen = sdHat;
  model.ys = ys.map((y) => wrapPi(y - mu) / pw);
  return model;
}

// Live call from the curve. Every lap time measured so far in this spin says when the ball
// will reach the anchor speed and where it will be then; the estimates are pooled.
// s: the spin (L lap samples, thetaRef, dir, seed); rotor: fit {tRef, phi, w, a}.
export function predictFromCurve(model, s, rotor, wheel, numDir, tNow) {
  const L = s.L;
  if (!model || !rotor || L.length < 6) return null;
  const N = wheel.N, pw = TAU / N;
  let tA, uA, sigT, own = false;
  const mine = crossing(L, model.kA);
  if (mine) { tA = mine.t; uA = mine.u; sigT = 0.05; own = true; }
  else {
    const et = [], eu = [];
    for (let i = Math.max(0, L.length - 90); i < L.length; i++) {
      const r = toAnchor(model.curve, L[i].w, model.kA);
      if (r) { et.push(L[i].t + r.T); eu.push(L[i].u + r.U); }
    }
    if (et.length < 6) return null;
    tA = median(et); uA = median(eu);
    const mad = median(et.map((v) => Math.abs(v - tA)));
    const left = Math.max(0, tA - tNow);
    // measured on real footage: about 1.2% of the time still to run, plus a floor
    sigT = Math.hypot(0.04, 0.012 * left * Math.sqrt(1 + 1 / model.nCurve), (1.4826 * mad) / Math.sqrt(Math.max(1, et.length / 8)));
  }
  const tL = tA + model.D;
  const x = tL - rotor.tRef;
  const phiL = rotorPhi(rotor, x);
  const thA = s.thetaRef + s.dir * uA;
  const psi = thA - phiL + s.dir * model.c;
  // spread, in pockets: what the curve cannot pin down yet, plus what the wheel does itself
  const rel = model.wA + Math.abs(rotor.w) / TAU; // turns per second, ball against rotor
  const sigPre = rel * sigT * N + (own ? 0.3 : 0.6);
  const sigLand = Number.isFinite(model.sd) ? model.sd : N; // nothing learned yet: flat
  const sig = Math.hypot(sigPre, sigLand);
  const probs = new Array(N);
  let tot = 0;
  for (let i = 0; i < N; i++) {
    const d = wrapPi(wheel.rotorAngleOfPocket(i, numDir) - psi) / pw;
    let p = 0;
    for (let w = -1; w <= 1; w++) p += Math.exp(-0.5 * ((d + w * N) / sig) ** 2);
    probs[i] = p; tot += p;
  }
  let top = 0, H = 0;
  for (let i = 0; i < N; i++) { probs[i] /= tot; if (probs[i] > probs[top]) top = i; if (probs[i] > 0) H -= probs[i] * Math.log(probs[i]); }
  const window = wheel.neighbors(top, 2);
  const tD = tA + model.a2d;
  const thD = thA + s.dir * model.wA * 0.95 * model.a2d * TAU;
  const DZ = 72, dropZone = new Array(DZ).fill(0);
  const sigTh = Math.max(0.12, sigT * model.wA * TAU + 0.1);
  let dzTot = 0;
  for (let i = 0; i < DZ; i++) { const d = wrapPi(((i + 0.5) / DZ) * TAU - thD); dropZone[i] = Math.exp(-0.5 * (d / sigTh) ** 2); dzTot += dropZone[i]; }
  for (let i = 0; i < DZ; i++) dropZone[i] /= dzTot;
  // a few sample futures for the picture
  const rng = mulberry32(s.seed || 7), ghosts = [];
  const g = () => { let u = 0; while (u === 0) u = rng(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(TAU * rng()); };
  for (let i = 0; i < 14; i++) {
    const e = g() * sigT, off = g() * Math.min(sig, N / 4) * pw;
    const ps = psi + off;
    ghosts.push({ thetaD: ((thD + s.dir * e * model.wA * TAU) % TAU + TAU) % TAU, tD: tD + e, tL: tL + e, phiL, psi: ps, pocket: wheel.pocketAtRotorAngle(ps, numDir) });
  }
  return {
    probs, top, topP: probs[top], window, windowCentre: top, windowP: window.reduce((a, i) => a + probs[i], 0),
    sharp: 1 - H / Math.log(N),
    tDrop: { p10: tD - 1.28 * sigT - 0.2, p50: tD, p90: tD + 1.28 * sigT + 0.2 },
    dropZone, ghosts, tNow,
    curve: true, sigPre, sigLand, tAnchor: tA, uAnchor: uA, own, rotSpan: rotor.span, rotSigma: rotor.sigma,
  };
}
