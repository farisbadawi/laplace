// A simulated roulette wheel with known answers, used to test the whole pipeline and as a
// demo mode. The physics is deliberately NOT identical to the app's model: the true wheel
// has its own friction, drop speed, tilt, deflector kicks and bounces, and the app has to
// learn them like it would on a real wheel.

import { mulberry32 } from '../predictor.js';
import { TAU, wrapPi } from '../wheel.js';

export const GEOM = {
  rRim: 0.40, // outer edge of the ball track (m)
  rTrackIn: 0.30, // inner edge of the sloped track
  rRotor: 0.30, // rotor outer edge
  rNumIn: 0.255, // number ring inner edge
  rPocketIn: 0.20, // pocket ring inner edge
  rCone: 0.06,
  zRotor: -0.06,
  ballR: 0.0095,
  rimTop: 0.03,
  rTable: 0.47,
};

function gauss(rng) {
  let u = 0;
  while (u === 0) u = rng();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(TAU * rng());
}

export const TRUE_WHEEL = {
  alpha: 0.30, beta: 0.0050, wc: 4.1, tiltAmp: 0.03, tiltPhase: 1.0,
  tauF: 1.1, tauFsd: 0.12, fallSpeedFrac: 0.75, kickSd: 0.25,
  bounceMean: 2.0, bounceSd: 3.5, // pockets, in the ball's direction relative to the rotor
  paramSd: 0.035, wcSd: 0.02,
};

export class WheelSim {
  constructor({ seed = 7, wheelN = 37, truth = TRUE_WHEEL } = {}) {
    this.rng = mulberry32(seed);
    this.N = wheelN;
    this.pw = TAU / wheelN;
    this.truth = truth;
    this.t = 0;
    this.rotor = { phi0: this.rng() * TAU, w: 2.2, a: -0.01, t0: 0 }; // phi(t) = phi0 + w (t-t0) + a/2 (t-t0)^2
    this.restPsi = 0; // ball resting in pocket 0 before the first spin
    this.traj = null;
    this.spinCount = 0;
    this.history = [];
  }

  rotorAngle(t) {
    const r = this.rotor, x = t - r.t0;
    return r.phi0 + r.w * x + 0.5 * r.a * x * x;
  }

  // Start a spin at time t. The dealer flicks the rotor and launches the ball.
  launch(t, opts = {}) {
    const rng = this.rng, T = this.truth;
    const dir = opts.dir ?? (this.spinCount % 2 === 0 ? 1 : -1);
    this.spinCount++;
    // re-flick the rotor (opposite to the ball)
    const phiNow = this.rotorAngle(t);
    const wr = -dir * TAU * (0.3 + 0.2 * rng());
    this.rotor = { phi0: phiNow, w: wr, a: -Math.sign(wr) * 0.012, t0: t };
    const ln = (sd) => Math.exp(sd * gauss(rng));
    const alpha = T.alpha * ln(T.paramSd), beta = T.beta * ln(T.paramSd);
    const wcBase = T.wc * ln(T.wcSd);
    const w0 = TAU * (opts.revPerSec ?? (1.8 + 0.8 * rng()));
    const th0 = rng() * TAU;
    const dt = 1 / 960;
    const pts = []; // {t, r, th, z, phase}
    let th = th0, w = w0, tt = t;
    const rBall = GEOM.rRim - GEOM.ballR;
    // rim phase
    let guard = 0;
    while (guard++ < 960 * 60) {
      const wcHere = wcBase * Math.exp(T.tiltAmp * Math.cos(th - T.tiltPhase));
      if (w <= wcHere) break;
      pts.push({ t: tt, r: rBall, th, phase: 'rim' });
      w -= (alpha + beta * w * w) * dt;
      th += dir * w * dt;
      tt += dt;
    }
    const tDrop = tt, thetaD = th, wDrop = w;
    // fall: spiral down the track, maybe hit a deflector
    const tauF = Math.max(0.5, T.tauF + T.tauFsd * gauss(rng));
    const kick = T.kickSd * gauss(rng);
    // The ball keeps its speed as it leaves the rim, then slows as it spirals down. Its
    // angular speed is continuous at the drop (no jump): it ends the fall at q times the
    // drop speed, so the average is fallSpeedFrac.
    const q = 2 * T.fallSpeedFrac - 1;
    const travelAt = (f) => dir * (wDrop * tauF * (f - 0.5 * (1 - q) * f * f) + kick * f * f);
    const fallTravel = travelAt(1);
    const nF = Math.ceil(tauF / dt);
    const rLand = (GEOM.rPocketIn + GEOM.rNumIn) / 2;
    for (let i = 1; i <= nF; i++) {
      const f = i / nF;
      const e = f * f * (3 - 2 * f);
      pts.push({ t: tDrop + f * tauF, r: rBall + (rLand - rBall) * e, th: thetaD + travelAt(f), phase: 'fall' });
    }
    const tLand = tDrop + tauF;
    const thLand = thetaD + fallTravel;
    // bounce on the rotor, in rotor frame
    const psiLand = thLand - this.rotorAngle(tLand);
    const bounce = dir * this.pw * (T.bounceMean + T.bounceSd * gauss(rng));
    const kFinal = Math.round((psiLand + bounce) / this.pw);
    const psiFinal = kFinal * this.pw;
    const settle = 1.6;
    const nB = Math.ceil(settle / dt);
    for (let i = 1; i <= nB; i++) {
      const f = i / nB;
      const e = 1 - Math.exp(-4 * f);
      const psi = psiLand + (psiFinal - psiLand) * (e / (1 - Math.exp(-4)));
      const tb = tLand + f * settle;
      const hop = Math.abs(Math.sin(f * 9)) * (1 - f) * 0.012;
      pts.push({ t: tb, r: rLand + hop, psi, phase: 'bounce' });
    }
    const pocket = (((-kFinal) % this.N) + this.N) % this.N; // numbering runs clockwise
    this.traj = { pts, tLaunch: t, tDrop, tLand, tSettle: tLand + settle, dir, pocket, psiFinal, thetaD, wDrop, alpha, beta, w0, th0, dt };
    this.history.push(this.traj);
    return this.traj;
  }

  // Ball state at time t: {r, th (stator angle), onRotor, visible}
  ball(t) {
    const tr = this.traj;
    if (!tr || t < tr.tLaunch) {
      // resting in a pocket from before
      const psi = tr ? tr.psiFinal : this.restPsi;
      return { r: (GEOM.rPocketIn + GEOM.rNumIn) / 2, th: this.rotorAngle(t) + psi, z: GEOM.zRotor, phase: 'rest' };
    }
    if (t >= tr.tSettle) {
      return { r: (GEOM.rPocketIn + GEOM.rNumIn) / 2, th: this.rotorAngle(t) + tr.psiFinal, z: GEOM.zRotor, phase: 'rest' };
    }
    const i = Math.min(tr.pts.length - 1, Math.max(0, Math.floor((t - tr.tLaunch) / tr.dt)));
    // points are not perfectly uniform across phases: search nearby
    let k = Math.min(i, tr.pts.length - 1);
    while (k > 0 && tr.pts[k].t > t) k--;
    while (k < tr.pts.length - 1 && tr.pts[k + 1].t <= t) k++;
    const p = tr.pts[k];
    const th = p.psi !== undefined ? this.rotorAngle(t) + p.psi : p.th;
    return { r: p.r, th, z: surfaceZ(p.r), phase: p.phase };
  }
}

// Height of the surface the ball sits on at radius r
export function surfaceZ(r) {
  if (r >= GEOM.rTrackIn) return 0.5 * r - 0.2; // the sloped track
  return GEOM.zRotor;
}

export { wrapPi };
