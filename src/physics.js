// Ball physics while it rolls against the rim (Small & Tse 2012 style):
//   d(omega)/dt = -(alpha + beta * omega^2)
// alpha: rolling friction (constant drag), beta: air drag (grows with speed squared).
// The ball leaves the rim once omega falls below a critical speed omega_c, which depends
// on the wheel's shape, so it is roughly the same every spin on the same wheel.
//
// Everything below is closed form, so the Monte Carlo predictor can run thousands of
// futures per update even on a phone.

import { solve } from './geometry.js';

// Angle travelled after tau seconds, starting at speed w0 (rad, rad/s).
export function travel(w0, alpha, beta, tau) {
  if (tau <= 0) return 0;
  const k = Math.sqrt(alpha * beta);
  const q = w0 * Math.sqrt(beta / alpha); // w0 / s
  const tStop = Math.atan(q) / k;
  if (tau > tStop) tau = tStop;
  const kt = k * tau;
  const sh = Math.sin(kt / 2);
  return Math.log1p(-2 * sh * sh + q * Math.sin(kt)) / beta;
}

// Angular speed after tau seconds.
export function speed(w0, alpha, beta, tau) {
  if (tau <= 0) return w0;
  const k = Math.sqrt(alpha * beta);
  const s = Math.sqrt(alpha / beta);
  const q = w0 / s;
  const tStop = Math.atan(q) / k;
  if (tau >= tStop) return 0;
  const t = Math.tan(k * tau);
  return (w0 - s * t) / (1 + q * t);
}

// Time and angle from speed w0 until the speed drops to wc.
export function toCritical(w0, alpha, beta, wc) {
  if (w0 <= wc) return { tau: 0, dist: 0 };
  const k = Math.sqrt(alpha * beta);
  const tau = Math.atan2((w0 - wc) * k, alpha + beta * w0 * wc) / k;
  const x = (beta * (w0 * w0 - wc * wc)) / (alpha + beta * wc * wc);
  const dist = Math.abs(x) < 1e-10 ? (w0 * w0 - wc * wc) / (2 * (alpha + beta * wc * wc)) : Math.log1p(x) / (2 * beta);
  return { tau, dist };
}

// ---------------------------------------------------------------------------
// Generic Levenberg-Marquardt on a residual function, numeric Jacobian.
export function levenbergMarquardt(resFn, p0, { iters = 30, lambda0 = 1e-3, step = 1e-6 } = {}) {
  let p = Float64Array.from(p0);
  let r = resFn(p);
  let cost = sumSq(r);
  let lambda = lambda0;
  const m = p.length;
  let J = null;
  for (let it = 0; it < iters; it++) {
    J = jacobian(resFn, p, r, step);
    const { JTJ, JTr } = normal(J, r, m);
    let improved = false;
    for (let tries = 0; tries < 8; tries++) {
      const A = JTJ.map((row, i) => row.map((v, j) => (i === j ? v * (1 + lambda) + 1e-12 : v)));
      const dp = solve(A, JTr.map((v) => -v));
      if (!dp) { lambda *= 10; continue; }
      const pn = p.map((v, i) => v + dp[i]);
      const rn = resFn(pn);
      const cn = sumSq(rn);
      if (Number.isFinite(cn) && cn < cost) {
        const rel = (cost - cn) / Math.max(cost, 1e-12);
        p = Float64Array.from(pn); r = rn; cost = cn;
        lambda = Math.max(lambda / 3, 1e-9);
        improved = true;
        if (rel < 1e-9) it = iters;
        break;
      }
      lambda *= 10;
    }
    if (!improved) break;
  }
  J = jacobian(resFn, p, r, step);
  const { JTJ } = normal(J, r, m);
  return { p, r, cost, JTJ };
}

function sumSq(r) {
  let s = 0;
  for (let i = 0; i < r.length; i++) s += r[i] * r[i];
  return s;
}

function jacobian(resFn, p, r0, step) {
  const m = p.length;
  const cols = [];
  for (let j = 0; j < m; j++) {
    const h = step * Math.max(1, Math.abs(p[j]));
    const pp = Float64Array.from(p); pp[j] += h;
    const pm = Float64Array.from(p); pm[j] -= h;
    const rp = resFn(pp), rm = resFn(pm);
    const col = new Float64Array(r0.length);
    for (let i = 0; i < r0.length; i++) col[i] = (rp[i] - rm[i]) / (2 * h);
    cols.push(col);
  }
  return cols;
}

function normal(J, r, m) {
  const JTJ = Array.from({ length: m }, () => new Array(m).fill(0));
  const JTr = new Array(m).fill(0);
  const n = r.length;
  for (let a = 0; a < m; a++) {
    const ca = J[a];
    let s = 0;
    for (let i = 0; i < n; i++) s += ca[i] * r[i];
    JTr[a] = s;
    for (let b = a; b < m; b++) {
      const cb = J[b];
      let t = 0;
      for (let i = 0; i < n; i++) t += ca[i] * cb[i];
      JTJ[a][b] = JTJ[b][a] = t;
    }
  }
  return { JTJ, JTr };
}

export function invert(A) {
  const n = A.length;
  const out = [];
  for (let c = 0; c < n; c++) {
    const e = new Array(n).fill(0); e[c] = 1;
    const x = solve(A, e);
    if (!x) return null;
    out.push(x);
  }
  // out[c] is column c; transpose to rows (A symmetric here, so identical in practice)
  return out[0].map((_, i) => out.map((col) => col[i]));
}

export function cholesky(A) {
  const n = A.length;
  const L = Array.from({ length: n }, () => new Array(n).fill(0));
  for (let i = 0; i < n; i++) {
    for (let j = 0; j <= i; j++) {
      let s = A[i][j];
      for (let k = 0; k < j; k++) s -= L[i][k] * L[j][k];
      if (i === j) {
        if (s <= 0) s = 1e-12;
        L[i][j] = Math.sqrt(s);
      } else L[i][j] = s / L[j][j];
    }
  }
  return L;
}

// ---------------------------------------------------------------------------
// Ball fit. Measurements: times t[i] and unwrapped forward angle u[i] (rad, increasing),
// plus the raw stator angle th[i] (for the camera-distortion harmonics).
// Parameters: [u0, w0, log alpha, log beta, c1, s1, c2, s2]
// The harmonics soak up the small, lap-periodic angle error that a tilted camera adds.
export function fitBall(meas, prior, t0, { maxPoints = 240, init = null, iters = 25 } = {}) {
  if (meas.t.length < 6) return null;
  // even subsample keeps phones fast on long spins
  let { t, u, th } = meas;
  if (t.length > maxPoints) {
    const step = t.length / maxPoints, T = [], U = [], A = [];
    for (let k = 0; k < maxPoints; k++) {
      const i = Math.min(t.length - 1, Math.round(k * step));
      T.push(t[i]); U.push(u[i]); A.push(th[i]);
    }
    T[T.length - 1] = t[t.length - 1]; U[U.length - 1] = u[u.length - 1]; A[A.length - 1] = th[th.length - 1];
    t = T; u = U; th = A;
  }
  const n = t.length;
  // initial guess: previous fit, or a quadratic fit of u(t)
  let p0;
  if (init) p0 = init.slice();
  else {
    const q = quadFit(t, u, t0);
    p0 = [q.a, Math.max(0.5, q.b), prior.la.mu, prior.lb.mu, 0, 0, 0, 0];
  }
  const hp = prior.harm || { mu: [0, 0, 0, 0], sd: 0.03 };
  let sigma = prior.sigma || 0.02;
  const HUB = 2.5;
  const resFn = (p) => {
    const alpha = Math.exp(p[2]), beta = Math.exp(p[3]);
    const r = new Float64Array(n + 6);
    for (let i = 0; i < n; i++) {
      const tau = t[i] - t0;
      const a = th[i];
      const model = p[0] + (tau >= 0 ? travel(p[1], alpha, beta, tau) : p[1] * tau)
        + p[4] * Math.cos(a) + p[5] * Math.sin(a) + p[6] * Math.cos(2 * a) + p[7] * Math.sin(2 * a);
      let e = (u[i] - model) / sigma;
      if (e > HUB) e = Math.sqrt(HUB * (2 * e - HUB));
      else if (e < -HUB) e = -Math.sqrt(HUB * (-2 * e - HUB));
      r[i] = e;
    }
    r[n] = (p[2] - prior.la.mu) / prior.la.sd;
    r[n + 1] = (p[3] - prior.lb.mu) / prior.lb.sd;
    for (let h = 0; h < 4; h++) r[n + 2 + h] = (p[4 + h] - hp.mu[h]) / hp.sd;
    return r;
  };
  let fit = levenbergMarquardt(resFn, p0, { iters });
  // re-estimate measurement noise from the residuals, then refit once
  const res = [];
  for (let i = 0; i < n; i++) res.push(Math.abs(fit.r[i] * sigma));
  res.sort((x, y) => x - y);
  const mad = res[Math.floor(n / 2)] * 1.4826;
  const newSigma = Math.max(0.004, Math.min(0.2, mad));
  if (Math.abs(newSigma - sigma) / sigma > 0.25) {
    sigma = newSigma;
    fit = levenbergMarquardt(resFn, fit.p, { iters: 15 });
  }
  // frames are not independent (lighting, blur, lap-periodic errors), so inflate
  const cov = invert(fit.JTJ);
  if (!cov) return null;
  const infl = 2.5;
  const covI = cov.map((row) => row.map((v) => v * infl));
  const p = fit.p;
  return {
    t0,
    u0: p[0], w0: p[1], alpha: Math.exp(p[2]), beta: Math.exp(p[3]),
    la: p[2], lb: p[3], harm: [p[4], p[5], p[6], p[7]],
    p: Array.from(p), cov: covI, sigma, n,
  };
}

function quadFit(t, u, t0) {
  // u = a + b tau + c tau^2
  const A = [[0, 0, 0], [0, 0, 0], [0, 0, 0]], B = [0, 0, 0];
  for (let i = 0; i < t.length; i++) {
    const x = t[i] - t0, row = [1, x, x * x];
    for (let a = 0; a < 3; a++) {
      B[a] += row[a] * u[i];
      for (let b = 0; b < 3; b++) A[a][b] += row[a] * row[b];
    }
  }
  for (let a = 0; a < 3; a++) A[a][a] += 1e-9;
  const s = solve(A, B) || [u[0], 1, 0];
  return { a: s[0], b: s[1], c: s[2] };
}

// Ball state at time t from a fit (position along the forward direction, speed).
export function ballAt(fit, t) {
  const tau = t - fit.t0;
  return {
    u: fit.u0 + travel(fit.w0, fit.alpha, fit.beta, tau),
    w: speed(fit.w0, fit.alpha, fit.beta, tau),
  };
}

// ---------------------------------------------------------------------------
// Rotor fit: phi(t) = p0 + w (t - tr) + 0.5 a (t - tr)^2 over a recent window.
export function fitRotor(ts, phis, tRef, { accSd = 0.05, sigma = 0.01 } = {}) {
  const n = ts.length;
  if (n < 4) return null;
  const A = [[0, 0, 0], [0, 0, 0], [0, 0, 0]], B = [0, 0, 0];
  const w = 1 / (sigma * sigma);
  for (let i = 0; i < n; i++) {
    const x = ts[i] - tRef, row = [1, x, 0.5 * x * x];
    for (let a = 0; a < 3; a++) {
      B[a] += w * row[a] * phis[i];
      for (let b = 0; b < 3; b++) A[a][b] += w * row[a] * row[b];
    }
  }
  A[2][2] += 1 / (accSd * accSd);
  const s = solve(A, B);
  if (!s) return null;
  // residual-based noise, then covariance
  let ss = 0;
  for (let i = 0; i < n; i++) {
    const x = ts[i] - tRef;
    const e = phis[i] - (s[0] + s[1] * x + 0.5 * s[2] * x * x);
    ss += e * e;
  }
  const sig = Math.max(0.003, Math.sqrt(ss / Math.max(1, n - 3)));
  const scale = (sig * sig) / (sigma * sigma);
  const cov = invert(A).map((row) => row.map((v) => v * scale * 2));
  return { tRef, phi: s[0], w: s[1], a: s[2], cov, sigma: sig };
}

export function rotorAt(fr, t) {
  const x = t - fr.tRef;
  return fr.phi + fr.w * x + 0.5 * fr.a * x * x;
}
