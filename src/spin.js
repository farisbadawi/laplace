// Spin engine: the life of one spin.
//   idle      waiting for a ball to start circling the rim
//   tracking  ball on the rim: measuring, fitting physics, predicting live, locking a call
//   dropped   ball left the rim: watching the rotor for the ball to settle in a pocket
// When the result is known (read automatically or typed in), the spin is scored and the
// wheel profile learns from it.

import { fitBall, fitRotor, ballAt } from './physics.js';
import { predict } from './predictor.js';
import { TAU, wrapPi } from './wheel.js';

const VIS_BINS = 36; // 10-degree slices of the track, for learning where the camera is blind

export const DEFAULT_OPTS = {
  lockMode: 'auto', // 'auto' | 'early' | 'manual'
  lockLead: 3.0, // auto: lock this many seconds before the predicted drop
  lockAfter: 3.0, // early: lock this many seconds after launch
  minTrack: 1.2, // never lock before this much tracking
  samples: 3000,
  fitEvery: 0.15,
  dropDelta: 0.04,
};

export class SpinEngine {
  constructor({ wheel, profile, numDir = 1, opts = {} }) {
    this.wheel = wheel;
    this.profile = profile;
    this.numDir = numDir;
    this.opts = { ...DEFAULT_OPTS, ...opts };
    this.rotorHist = []; // {t, phi} unwrapped
    this.recent = []; // recent ball detections while idle
    this.state = 'idle';
    this.spin = null;
    this.last = null; // last finished spin
    this.seed = 1;
    this.rotorFit = null;
  }

  // What the ball tracker should look for this frame.
  ballHint(t) {
    if (this.state !== 'tracking' || !this.spin) return null;
    const s = this.spin;
    const u = this.predictU(t);
    const dtLast = t - s.t[s.t.length - 1];
    const gate = Math.min(1.2, 0.3 + Math.abs(this.currentW(t)) * dtLast * 0.12 + 0.6 * Math.max(0, dtLast - 0.1));
    return { angle: s.thetaRef + s.dir * u, gate };
  }

  visBin(angle) {
    return Math.floor((((angle % TAU) + TAU) % TAU) / (TAU / VIS_BINS)) % VIS_BINS;
  }

  predictU(t) {
    const s = this.spin;
    if (s.fit && t - s.fit.t0 > 0) return ballAt(s.fit, t).u;
    const n = s.t.length;
    return s.u[n - 1] + s.wEst * (t - s.t[n - 1]);
  }

  currentW(t) {
    const s = this.spin;
    if (!s) return 0;
    if (s.fit) return ballAt(s.fit, t).w;
    return s.wEst;
  }

  // ---- main update ----------------------------------------------------------
  // rotor: {phi, conf} | null; ball: {found, angle, rho} ; pocket: {strength, psi} | null
  update(t, rotor, ball, pocket) {
    const events = [];
    this.addRotor(t, rotor);
    if (this.state === 'idle') this.idleStep(t, ball, events);
    else if (this.state === 'tracking') this.trackStep(t, ball, events);
    else if (this.state === 'dropped') this.droppedStep(t, pocket, events);
    return events;
  }

  addRotor(t, rotor) {
    if (!rotor || rotor.conf < 0.25) return;
    const h = this.rotorHist;
    let phi = rotor.phi;
    if (h.length) phi = h[h.length - 1].phi + wrapPi(phi - h[h.length - 1].phi);
    h.push({ t, phi });
    while (h.length && t - h[0].t > 40) h.shift();
    // refresh the rotor fit a few times a second
    if (!this.rotorFitT || t - this.rotorFitT > 0.1) {
      this.rotorFit = this.fitRotorWindow(t - 3, t, t);
      this.rotorFitT = t;
    }
  }

  fitRotorWindow(ta, tb, tRef) {
    const pts = this.rotorHist.filter((p) => p.t >= ta && p.t <= tb);
    if (pts.length < 6) return null;
    return fitRotor(pts.map((p) => p.t), pts.map((p) => p.phi), tRef);
  }

  rotorSpeed() {
    return this.rotorFit ? this.rotorFit.w : 0;
  }

  idleStep(t, ball, events) {
    if (ball && ball.found) this.recent.push({ t, a: ball.angle, rho: ball.rho });
    while (this.recent.length && t - this.recent[0].t > 0.6) this.recent.shift();
    const r = this.recent;
    if (r.length < 6) return;
    // unwrap consecutive detections and check for steady circular motion
    const un = [r[0].a];
    for (let i = 1; i < r.length; i++) un.push(un[i - 1] + wrapPi(r[i].a - r[i - 1].a));
    const lf = linfit(r.map((x) => x.t), un);
    const w = lf.b;
    if (Math.abs(w) < 0.25 * TAU || Math.abs(w) > 6 * TAU || lf.rms > 0.12) return;
    // every step must go the same way
    let mono = 0;
    for (let i = 1; i < un.length; i++) if (Math.sign(un[i] - un[i - 1]) === Math.sign(w)) mono++;
    if (mono < un.length - 2) return;
    this.startSpin(r, un, w, events);
  }

  startSpin(r, un, w, events) {
    const dir = Math.sign(w);
    const thetaRef = un[0];
    const s = {
      tStart: r[0].t, dir, thetaRef,
      t: [], u: [], th: [], rho: [],
      wEst: Math.abs(w), fit: null, pred: null, lastFitT: -1,
      locked: null, timeline: [], snapshots: [], lowRho: 0, rhoRim: null,
      visPass: new Float32Array(VIS_BINS), visHit: new Float32Array(VIS_BINS), lostVis: 0,
      rimRho: new Float32Array(VIS_BINS), rimCnt: new Float32Array(VIS_BINS),
      priors: this.profile.priors(), seed: this.seed++,
    };
    for (let i = 0; i < r.length; i++) {
      s.t.push(r[i].t); s.u.push(dir * (un[i] - thetaRef)); s.th.push(r[i].a); s.rho.push(r[i].rho);
    }
    this.spin = s;
    this.state = 'tracking';
    this.recent = [];
    events.push({ type: 'spin-start', t: s.tStart, dir });
  }

  trackStep(t, ball, events) {
    const s = this.spin;
    const lastT = s.t[s.t.length - 1];
    const dtF = s.lastFrameT ? Math.min(0.2, t - s.lastFrameT) : 0;
    s.lastFrameT = t;
    // where should the ball be, and can the camera normally see that part of the track?
    const hint = this.ballHint(t);
    const vb = this.visBin(hint.angle);
    s.visPass[vb] += 1;
    let seen = false;
    if (ball && ball.found) {
      const err = wrapPi(ball.angle - hint.angle);
      if (Math.abs(err) < hint.gate) {
        seen = true;
        s.visHit[vb] += 1;
        const uPred = this.predictU(t);
        const uNew = uPred + s.dir * err;
        // speed estimate from recent points before the physics fit is ready
        const n = s.t.length;
        if (n > 0) {
          const k = Math.max(0, n - 8);
          const dt = t - s.t[k];
          if (dt > 0.05) s.wEst = 0.5 * s.wEst + 0.5 * ((uNew - s.u[k]) / dt);
        }
        s.t.push(t); s.u.push(uNew); s.th.push(ball.angle); s.rho.push(ball.rho);
        // Rim radius, learned per slice of the track: from a low camera the rim covers part
        // of the ball on the near side, so the ball looks further in there than elsewhere.
        const rb = this.visBin(ball.angle);
        const base = s.rimCnt[rb] >= 3 ? s.rimRho[rb] : null;
        if (base !== null && ball.rho < base - this.opts.dropDelta) s.lowRho++;
        else {
          s.lowRho = 0;
          const n = Math.min(s.rimCnt[rb], 15);
          s.rimRho[rb] = (s.rimRho[rb] * n + ball.rho) / (n + 1);
          s.rimCnt[rb]++;
        }
      }
    }
    const tracked = t - s.tStart;
    // Ball left the rim? Missing frames only count where the camera can normally see the
    // track: a low camera loses the ball behind the near rim every lap, which is not a drop.
    const visible = s.visPass[vb] < 4 || s.visHit[vb] / s.visPass[vb] > 0.3;
    if (seen) s.lostVis = 0;
    else if (visible) s.lostVis += dtF;
    const w = Math.max(0.3, this.currentW(t));
    const lostFor = t - s.t[s.t.length - 1];
    const firstLap = tracked < (1.2 * TAU) / Math.max(1, s.wEst);
    const lost = firstLap ? lostFor > Math.max(0.6, (0.55 * TAU) / w) : (s.lostVis > 0.35 || lostFor > (1.05 * TAU) / w);
    if (s.lowRho >= 3 || lost) {
      if (tracked < 1.0 || s.t.length < 15) {
        // false start (a hand, a flicker): forget it
        this.spin = null;
        this.state = 'idle';
        events.push({ type: 'spin-abort' });
        return;
      }
      // drop time: when it was last seen on the rim. Detection needs the ball to be clearly
      // inside the rim, so walk back to where it first started to slide inward.
      let k = s.t.length - 1;
      if (s.lowRho >= 3) {
        k = s.t.length - s.lowRho - 1;
        while (k > 10 && s.rho[k] < s.rimRho[this.visBin(s.th[k])] - 0.012) k--;
      }
      // strip low-rho points from the rim data
      if (s.lowRho >= 3) {
        s.t.length = s.u.length = s.th.length = s.rho.length = k + 1;
      }
      s.tDrop = s.t[k];
      s.dropBy = s.lowRho >= 3 ? 'radius' : 'lost';
      this.refit(s.tDrop);
      if (!s.locked) this.lock(s.tDrop, true, events);
      this.state = 'dropped';
      s.tDropped = t;
      s.pocketCand = null;
      events.push({ type: 'drop', t: s.tDrop });
      return;
    }
    // refresh physics + prediction
    if (t - s.lastFitT >= this.opts.fitEvery && s.t.length >= 10 && tracked > 0.5) {
      this.refit(t);
      s.lastFitT = t;
      if (s.fit && this.rotorFit) {
        s.pred = predict({
          fit: s.fit, rotor: this.rotorFit, dir: s.dir, thetaRef: s.thetaRef,
          priors: s.priors, wheel: this.wheel, numDir: this.numDir,
          tNow: t, samples: this.opts.samples, seed: s.seed,
        });
        s.timeline.push({ t: t - s.tStart, topP: s.pred.topP, windowP: s.pred.windowP, sharp: s.pred.sharp, top: s.pred.top, tToDrop: s.pred.tDrop.p50 - t });
        s.snapshots.push({ t: t - s.tStart, probs: s.pred.probs });
        events.push({ type: 'prediction', pred: s.pred });
        // lock rules
        if (!s.locked && tracked >= this.opts.minTrack) {
          const m = this.opts.lockMode;
          if (m === 'auto' && s.pred.tDrop.p50 - t <= this.opts.lockLead) this.lock(t, false, events);
          if (m === 'early' && tracked >= this.opts.lockAfter) this.lock(t, false, events);
        }
      }
    }
  }

  refit(t) {
    const s = this.spin;
    // use rim data only (all of it: the physics holds for the whole roll)
    const meas = { t: s.t, u: s.u, th: s.th };
    const pr = s.priors;
    const fit = fitBall(
      meas,
      { la: pr.la, lb: pr.lb, harm: this.harm ? { mu: this.harm, sd: 0.03 } : null, sigma: s.fit ? s.fit.sigma : 0.02 },
      s.t[0],
      { init: s.fit ? s.fit.p : null, iters: s.fit ? 10 : 25 },
    );
    if (fit && Number.isFinite(fit.w0) && fit.w0 > 0) s.fit = fit;
  }

  lockNow(t) {
    if (this.state === 'tracking' && this.spin && this.spin.pred && !this.spin.locked) {
      const ev = [];
      this.lock(t, false, ev);
      return ev;
    }
    return [];
  }

  lock(t, late, events) {
    const s = this.spin;
    if (!s.pred) return;
    const p = s.pred;
    s.locked = {
      t, late,
      topIdx: p.top,
      top: String(this.wheel.numberAt(p.top)),
      topP: p.topP,
      windowIdx: p.window,
      window: p.window.map((i) => String(this.wheel.numberAt(i))),
      windowP: p.windowP,
      probs: p.probs,
      tDropPred: p.tDrop.p50,
      sinceLaunch: t - s.tStart,
    };
    events.push({ type: 'lock', locked: s.locked });
  }

  droppedStep(t, pocket, events) {
    const s = this.spin;
    if (s.result !== undefined) return;
    if (t - s.tDropped < 0.4 || !pocket) return;
    if (t - s.tDropped > 12) {
      if (!s.askedForResult) { s.askedForResult = true; events.push({ type: 'need-result' }); }
      return;
    }
    // The ball has settled when one pocket wins almost every vote over the last 1.2 s.
    // A bouncing ball visits neighbours, so a strict share avoids reading the wrong one.
    const votes = s.pocketVotes || (s.pocketVotes = []);
    if (pocket.strength > 6) votes.push({ t, k: this.wheel.pocketAtRotorAngle(pocket.psi, this.numDir) });
    while (votes.length && t - votes[0].t > 1.2) votes.shift();
    if (votes.length >= 26) {
      const cnt = new Map();
      for (const v of votes) cnt.set(v.k, (cnt.get(v.k) || 0) + 1);
      let bestK = -1, bestN = 0;
      for (const [k, n] of cnt) if (n > bestN) { bestN = n; bestK = k; }
      if (bestN / votes.length >= 0.85) this.setResult(this.wheel.numberAt(bestK), t, events, 'auto');
    }
  }

  // Result typed in by hand (or read automatically).
  setResult(number, t, events = [], source = 'manual') {
    const s = this.spin || this.last;
    if (!s) return events;
    const idx = this.wheel.index(number);
    if (idx < 0) return events;
    const fresh = s.result === undefined;
    s.result = String(number);
    s.resultIdx = idx;
    s.resultSource = source;
    if (fresh) this.finalize(s);
    else if (s.record) {
      // correcting an earlier result: replace the learned record
      this.profile.spins = this.profile.spins.filter((r) => r !== s.record);
      this.finalize(s);
    }
    events.push({ type: 'result', spin: s, number: s.result, source });
    if (this.spin === s) {
      this.last = s;
      this.spin = null;
      this.state = 'idle';
      this.recent = [];
    }
    return events;
  }

  finalize(s) {
    const rec = { at: Date.now(), dir: s.dir, result: s.result };
    const fit = s.fit;
    if (fit && s.tDrop) {
      const st = ballAt(fit, s.tDrop);
      if (st.w > 0.3) rec.lwc = Math.log(st.w);
      rec.la = fit.la; rec.lb = fit.lb;
      // camera distortion is the same every spin until the camera moves: carry it forward
      this.harm = this.harm ? this.harm.map((v, i) => 0.5 * v + 0.5 * fit.harm[i]) : fit.harm.slice();
      rec.thetaD = ((s.thetaRef + s.dir * st.u) % TAU + TAU) % TAU;
      // store the raw physics so the offset can be recomputed as the model improves
      const rf = this.fitRotorWindow(s.tDrop - 2.5, s.tDrop + 3, s.tDrop) || this.rotorFit;
      rec.ball = { t0: fit.t0, u0: fit.u0, w0: fit.w0, alpha: fit.alpha, beta: fit.beta };
      rec.thetaRef = s.thetaRef;
      rec.tDrop = s.tDrop;
      if (rf) rec.rotor = { tRef: rf.tRef, phi: rf.phi, w: rf.w, a: rf.a };
      rec.psiRes = this.wheel.rotorAngleOfPocket(s.resultIdx, this.numDir);
      if (s.dropBy === 'lost') rec.lwc = undefined; // drop time too uncertain to learn speed from
    }
    if (s.locked) {
      rec.locked = {
        top: s.locked.top, topP: s.locked.topP, window: s.locked.window,
        windowP: s.locked.windowP, pTrue: s.locked.probs[s.resultIdx],
        lead: s.tDrop ? s.tDrop - s.locked.t : null, late: s.locked.late,
        sinceLaunch: s.locked.sinceLaunch,
        dist: this.wheel.pocketDistance(s.locked.topIdx, s.resultIdx),
      };
    }
    // probability given to the true pocket over time
    rec.trueCurve = s.snapshots.map((sn) => ({ t: sn.t, p: sn.probs[s.resultIdx] }));
    s.record = rec;
    this.profile.addSpin(rec);
  }

  cancel() {
    this.spin = null;
    this.state = 'idle';
    this.recent = [];
  }
}

function linfit(x, y) {
  const n = x.length;
  const mx = x.reduce((a, b) => a + b, 0) / n, my = y.reduce((a, b) => a + b, 0) / n;
  let sxx = 0, sxy = 0;
  for (let i = 0; i < n; i++) { sxx += (x[i] - mx) ** 2; sxy += (x[i] - mx) * (y[i] - my); }
  const b = sxx ? sxy / sxx : 0, a = my - b * mx;
  let ss = 0;
  for (let i = 0; i < n; i++) ss += (y[i] - a - b * x[i]) ** 2;
  return { a, b, rms: Math.sqrt(ss / n) };
}

function median(arr) {
  const s = [...arr].sort((a, b) => a - b);
  return s[s.length >> 1];
}
