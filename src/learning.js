// What the app knows about this particular wheel. With no practice spins it falls back to
// physics-based guesses for the wheel size. Every finished spin teaches it more:
//   - drop speed (how slow the ball gets before it falls off the rim)
//   - how fast this wheel slows the ball (friction and air drag)
//   - forward offset: how far past the drop point, on the rotor, the ball usually ends up
//   - tilt: whether the ball tends to fall at one side of the wheel

import { learnCurveModel } from './curve.js';
import { wrapPi } from './wheel.js';
import { toCritical } from './physics.js';

// Cold-start guesses. These are educated estimates, not measurements: with no practice
// the app is honest that its confidence is low, and it learns from the first spin on.
export const PRESETS = {
  // Measured on real casino wheels (a Cammegh wheel over 18 spins, and an automated wheel):
  // the ball leaves the rim at about 0.43 rev/s and slows almost purely by air drag.
  casino: { label: 'Casino wheel (about 80 cm)', lwc: Math.log(2.75), la: Math.log(0.015), lb: Math.log(0.009), tauF: 1.0, fwd: 0 },
  // Smaller wheels: scaled guesses, not measurements. They are replaced by what is learned.
  tabletop: { label: 'Tabletop wheel (about 45 cm)', lwc: Math.log(3.7), la: Math.log(0.05), lb: Math.log(0.012), tauF: 0.8, fwd: 0 },
  toy: { label: 'Toy wheel (about 30 cm)', lwc: Math.log(4.6), la: Math.log(0.1), lb: Math.log(0.016), tauF: 0.6, fwd: 0 },
};

const KEY = 'laplace.profile.v1';

// Unknown mean, unknown spin-to-spin spread. Returns the predictive mean and spread for
// the next spin. sd0: how unsure the cold guess is; spread0: expected spin-to-spin spread.
// Drop spins that sit far from the rest (a mistimed drop, a mistyped result): one bad spin
// must not drag what was learned from the good ones.
function trim(values) {
  if (values.length < 5) return values;
  const s = [...values].sort((a, b) => a - b);
  const med = s[s.length >> 1];
  const dev = s.map((v) => Math.abs(v - med)).sort((a, b) => a - b);
  const mad = dev[dev.length >> 1] * 1.4826 + 1e-3;
  const kept = values.filter((v) => Math.abs(v - med) < 3.5 * mad);
  return kept.length >= 3 ? kept : values;
}

export function learnGaussian(values, mu0, sd0, spread0, nu0 = 2) {
  values = trim(values);
  const n = values.length;
  if (n === 0) return { mu: mu0, sd: Math.hypot(sd0, spread0), sdMean: sd0, n };
  const mean = values.reduce((s, v) => s + v, 0) / n;
  const ss = values.reduce((s, v) => s + (v - mean) ** 2, 0);
  const spread2 = (nu0 * spread0 * spread0 + ss) / (nu0 + n);
  const prec = 1 / (sd0 * sd0) + n / spread2;
  const mu = (mu0 / (sd0 * sd0) + (n * mean) / spread2) / prec;
  return { mu, sd: Math.sqrt(spread2 + 1 / prec), sdMean: Math.sqrt(1 / prec), n };
}

// Same, for angles that wrap around the wheel.
export function learnCircular(values, mu0, sd0, spread0) {
  if (!values.length) return { mu: wrapPi(mu0), sd: Math.hypot(sd0, spread0), n: 0 };
  let s = 0, c = 0;
  for (const v of values) { s += Math.sin(v); c += Math.cos(v); }
  const centre = Math.atan2(s, c);
  const un = values.map((v) => centre + wrapPi(v - centre));
  const m0 = centre + wrapPi(mu0 - centre);
  const g = learnGaussian(un, m0, sd0, spread0);
  return { mu: wrapPi(g.mu), sd: g.sd, n: g.n };
}

export class WheelProfile {
  // key: separate memories for the real wheel and the simulator
  constructor(storage = typeof localStorage !== 'undefined' ? localStorage : null, key = KEY) {
    this.storage = storage;
    this.key = key;
    this.preset = 'casino';
    this.spins = [];
    this.load();
  }

  load() {
    if (!this.storage) return;
    try {
      const raw = this.storage.getItem(this.key);
      if (!raw) return;
      const d = JSON.parse(raw);
      this.preset = d.preset || 'casino';
      this.spins = d.spins || [];
    } catch { /* ignore corrupt storage */ }
  }

  save() {
    if (!this.storage) return;
    try { this.storage.setItem(this.key, JSON.stringify({ preset: this.preset, spins: this.spins })); } catch { /* full */ }
  }

  reset() { this.spins = []; this.save(); }

  setPreset(p) { if (PRESETS[p]) { this.preset = p; this.save(); } }

  addSpin(rec) { this.spins.push(rec); this.save(); }

  // The wheel's learned slow-down curve and landing habit (see curve.js); null until a
  // spin has been watched to the end.
  curveModel(N) {
    const last = this.spins[this.spins.length - 1];
    const key = `${this.spins.length}:${N}:${last ? last.at : 0}:${last ? last.result : ''}`;
    if (this._cmKey !== key) { this._cmKey = key; this._cm = learnCurveModel(this.spins, N); }
    return this._cm;
  }

  // Priors the predictor and the fitter use for the next spin.
  priors() {
    const P = PRESETS[this.preset];
    const drops = this.spins.filter((s) => Number.isFinite(s.lwc));
    const fits = this.spins.filter((s) => Number.isFinite(s.la) && Number.isFinite(s.lb));
    const lwc = learnGaussian(drops.map((s) => s.lwc), P.lwc, 0.35, 0.04);
    const la = learnGaussian(fits.map((s) => s.la), P.la, 1.0, 0.12);
    const lb = learnGaussian(fits.map((s) => s.lb), P.lb, 1.5, 0.2);
    const tilt = this.tilt(drops);
    const tauF = { mu: P.tauF, sd: 0.15 };
    // Forward offset, recomputed for every past spin from its stored physics, using the
    // same drop speed the predictor will use. This keeps learning and predicting
    // consistent, and stops drop-detection jitter from leaking into what is learned.
    const fwdVals = this.spins.map((s) => forwardOffset(s, lwc.mu, tilt, tauF.mu)).filter(Number.isFinite);
    const fwd = learnCircular(fwdVals, P.fwd, 2.5, 0.6);
    return {
      preset: this.preset,
      lwc, la, lb, fwd,
      tauF,
      tilt,
      nSpins: this.spins.length,
      warm: this.spins.length > 0,
    };
  }

  // tilt: drop speed varying with where on the wheel the ball is
  tilt(drops) {
    let tilt = { amp: 0, phase: 0 };
    if (drops.length >= 6) {
      const A = [[0, 0, 0], [0, 0, 0], [0, 0, 0]], B = [0, 0, 0];
      for (const s of drops) {
        const row = [1, Math.cos(s.thetaD), Math.sin(s.thetaD)];
        for (let i = 0; i < 3; i++) {
          B[i] += row[i] * s.lwc;
          for (let j = 0; j < 3; j++) A[i][j] += row[i] * row[j];
        }
      }
      A[1][1] += 2; A[2][2] += 2; // shrink toward no tilt
      const x = solve3(A, B);
      if (x) tilt = { amp: Math.hypot(x[1], x[2]), phase: Math.atan2(x[2], x[1]), c0: x[0] };
    }
    return tilt;
  }

  stats() {
    // only calls made before the ball dropped count
    const scored = this.spins.filter((s) => s.result !== undefined && s.result !== null && s.locked && !s.locked.late);
    const exact = scored.filter((s) => s.locked.top === s.result).length;
    const near = scored.filter((s) => s.locked.window && s.locked.window.includes(s.result)).length;
    const pTrue = scored.map((s) => s.locked.pTrue).filter(Number.isFinite);
    return {
      spins: this.spins.length,
      scored: scored.length,
      exact, near,
      avgPTrue: pTrue.length ? pTrue.reduce((a, b) => a + b, 0) / pTrue.length : null,
    };
  }
}

// Where on the rotor the ball ended up, relative to where the physics says it would leave the
// rim, measured in the ball's direction of travel (radians).
export function forwardOffset(rec, lwcMu, tilt, tauF) {
  const b = rec.ball, r = rec.rotor;
  if (!b || !r || !Number.isFinite(rec.psiRes)) return NaN;
  let wc = Math.exp(lwcMu), uD = 0, tD = b.t0;
  for (let it = 0; it < 3; it++) {
    if (b.w0 <= wc) { uD = b.u0; tD = b.t0; break; }
    const cr = toCritical(b.w0, b.alpha, b.beta, wc);
    uD = b.u0 + cr.dist; tD = b.t0 + cr.tau;
    if (!tilt || !tilt.amp) break;
    wc = Math.exp(lwcMu + tilt.amp * Math.cos(rec.thetaRef + rec.dir * uD - tilt.phase));
  }
  const thetaD = rec.thetaRef + rec.dir * uD;
  const x = tD + tauF - r.tRef;
  const phiL = r.phi + r.w * x + 0.5 * r.a * x * x;
  return rec.dir * wrapPi(rec.psiRes - thetaD + phiL);
}

function solve3(A, b) {
  const M = A.map((r, i) => [...r, b[i]]);
  for (let c = 0; c < 3; c++) {
    let p = c;
    for (let r = c + 1; r < 3; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
    if (Math.abs(M[p][c]) < 1e-12) return null;
    [M[c], M[p]] = [M[p], M[c]];
    for (let r = 0; r < 3; r++) {
      if (r === c) continue;
      const f = M[r][c] / M[c][c];
      for (let k = c; k < 4; k++) M[r][k] -= f * M[c][k];
    }
  }
  return M.map((r, i) => r[3] / r[i]);
}
