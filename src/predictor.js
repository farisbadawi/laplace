// Monte Carlo predictor. Instead of one guess, it plays out thousands of possible futures
// that all agree with what the camera has seen so far, and counts where each one lands.
// The share of futures that land in a pocket is that pocket's probability.

import { toCritical, ballAt, cholesky } from './physics.js';
import { TAU, wrapPi, wrap2Pi } from './wheel.js';

export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function gauss(rng) {
  let u = 0;
  while (u === 0) u = rng();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(TAU * rng());
}

// ctx: { fit (ball fit), rotor (rotor fit), dir (+1/-1 ball direction), thetaRef,
//        priors, wheel, numDir, tNow, samples, seed }
export function predict(ctx) {
  const { fit, rotor, dir, thetaRef, priors, wheel, numDir, tNow } = ctx;
  const M = ctx.samples || 3000;
  const rng = mulberry32(ctx.seed || 12345);
  const N = wheel.N;
  const hist = new Float64Array(N);
  const DZ = 72;
  const dropZone = new Float64Array(DZ);
  const tDrops = [];
  const ghosts = [];
  let over = 0; // futures in which the ball should already have dropped

  // ball parameter block [u0, w0, la, lb] and its covariance
  const C4 = [0, 1, 2, 3].map((i) => [0, 1, 2, 3].map((j) => fit.cov[i][j]));
  const L4 = cholesky(C4);
  const Lr = rotor ? cholesky(rotor.cov) : null;
  const { lwc, fwd, tauF, tilt } = priors;

  for (let s = 0; s < M; s++) {
    // sample ball physics consistent with the measurements
    const z = [gauss(rng), gauss(rng), gauss(rng), gauss(rng)];
    const p = [fit.u0, fit.w0, fit.la, fit.lb];
    for (let i = 0; i < 4; i++) for (let j = 0; j <= i; j++) p[i] += L4[i][j] * z[j];
    const alpha = Math.exp(p[2]), beta = Math.exp(p[3]);
    const f = { t0: fit.t0, u0: p[0], w0: Math.max(0.05, p[1]), alpha, beta };
    const now = ballAt(f, tNow);
    // drop speed for this wheel (plus tilt, if learned). Once offsets have been learned
    // they were computed with this exact drop speed, so its spin-to-spin scatter (and any
    // error in its average) is already inside the offsets' spread: do not count it twice.
    let eps = fwd.n >= 2 ? 0 : gauss(rng) * lwc.sd;
    let wc = Math.exp(lwc.mu + eps);
    // The ball is still up on the rim at the speed it has now. So whatever speed this wheel
    // lets go at, it is lower than that: futures that say otherwise are ruled out by what
    // the camera can see, and are redrawn from the part of the guess that is still possible.
    if (wc > 0.97 * now.w) {
      over++;
      for (let k = 0; k < 6 && wc > 0.97 * now.w; k++) { eps = gauss(rng) * Math.max(lwc.sd, 0.06); wc = Math.exp(lwc.mu + eps); }
      if (wc > 0.97 * now.w) wc = now.w * (0.85 + 0.12 * rng());
      eps = Math.log(wc) - lwc.mu;
    }
    let tD, uD;
    for (let it = 0; it < 3; it++) {
      if (now.w <= wc) { tD = tNow; uD = now.u; break; }
      const cr = toCritical(now.w, alpha, beta, wc);
      tD = tNow + cr.tau; uD = now.u + cr.dist;
      if (!tilt || !tilt.amp) break;
      const thD = thetaRef + dir * uD;
      wc = Math.exp(lwc.mu + eps + tilt.amp * Math.cos(thD - tilt.phase));
    }
    const thetaD = wrap2Pi(thetaRef + dir * uD);
    // rotor angle when the ball reaches it
    // same for the fall time: learned offsets already carry its scatter
    const tf = fwd.n >= 2 ? tauF.mu : Math.max(0.15, tauF.mu + tauF.sd * gauss(rng));
    const tL = tD + tf;
    let phiL;
    if (rotor) {
      const zr = [gauss(rng), gauss(rng), gauss(rng)];
      const q = [rotor.phi, rotor.w, rotor.a];
      for (let i = 0; i < 3; i++) for (let j = 0; j <= i; j++) q[i] += Lr[i][j] * zr[j];
      const x = tL - rotor.tRef;
      phiL = q[0] + q[1] * x + 0.5 * q[2] * x * x;
    } else phiL = 0;
    // where it ends up on the rotor
    const off = fwd.mu + fwd.sd * gauss(rng);
    const psi = thetaD - phiL + dir * off;
    const k = wheel.pocketAtRotorAngle(psi, ctx.numDir);
    hist[k] += 1;
    dropZone[Math.floor((thetaD / TAU) * DZ) % DZ] += 1;
    tDrops.push(tD);
    if (ghosts.length < 14) ghosts.push({ thetaD, tD, tL, phiL, psi, pocket: k });
  }

  for (let i = 0; i < N; i++) hist[i] /= M;
  for (let i = 0; i < DZ; i++) dropZone[i] /= M;
  tDrops.sort((a, b) => a - b);
  let top = 0;
  for (let i = 1; i < N; i++) if (hist[i] > hist[top]) top = i;
  // the called pocket plus two neighbours each side: the "section" we report and score
  const window = wheel.neighbors(top, 2);
  const wP = window.reduce((acc, i) => acc + hist[i], 0);
  // entropy-based sharpness: 0 = uniform, 1 = certain
  let H = 0;
  for (let i = 0; i < N; i++) if (hist[i] > 0) H -= hist[i] * Math.log(hist[i]);
  const sharp = 1 - H / Math.log(N);
  const q = (x) => tDrops[Math.min(tDrops.length - 1, Math.floor(x * tDrops.length))];
  return {
    probs: Array.from(hist),
    top, topP: hist[top],
    window, windowCentre: top, windowP: wP,
    sharp,
    tDrop: { p10: q(0.1), p50: q(0.5), p90: q(0.9) },
    dropZone: Array.from(dropZone),
    ghosts,
    tNow,
    // most futures had the ball down already: this wheel lets go later than assumed, and
    // the drop is now a matter of moments, not a number
    overdue: over / M > 0.5,
  };
}

export { wrapPi };
