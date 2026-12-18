// Spin engine: the life of one spin.
//   idle      waiting for a ball to start circling the rim
//   tracking  ball on the rim: measuring, fitting physics, predicting live, locking a call
//   dropped   ball left the rim: watching the rotor for the ball to settle in a pocket
// When the result is known (read automatically or typed in), the spin is scored and the
// wheel profile learns from it.

import { fitBall, fitRotor, ballAt } from './physics.js';
import { fitCircle } from './geometry.js';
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
  dropDelta: 0.07, // ball this far (fraction of the rim radius) inside the rim, for several frames = it has left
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
    this.track = null; // rim circle {x, y, r} in rotor radii, learned from the ball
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

  // The ball rolls on a circle (the rim) whose centre is not quite the rotor's centre in the
  // picture, because the rim sits higher. That circle is learned from the ball itself.
  // Until it is known, angles are taken about the rotor centre.
  toTrack(ball) {
    if (!ball) return ball;
    const c = this.track;
    const one = (b) => {
      if (!c) return { ...b, px: b.x, py: b.y };
      const dx = b.x - c.x, dy = b.y - c.y;
      let a = Math.atan2(dy, dx);
      if (a < 0) a += TAU;
      return { ...b, px: b.x, py: b.y, angle: a, rho: Math.hypot(dx, dy) / c.r };
    };
    const out = ball.found ? one(ball) : { ...ball };
    out.cands = (ball.cands || (ball.found ? [ball] : [])).map(one);
    return out;
  }

  // Fit the rim circle to this spin's ball positions, then re-express the spin in it.
  refitTrack() {
    const s = this.spin;
    const n = s.px.length;
    if (n < 30) return;
    const seen = new Uint8Array(12);
    for (let i = 0; i < n; i++) seen[Math.floor((((s.th[i] % TAU) + TAU) % TAU) / (TAU / 12)) % 12] = 1;
    // need most of a lap (from a low camera the near rim hides part of every lap)
    if (seen.reduce((a, b) => a + b, 0) < 7) return;
    const pts = [];
    for (let i = 0; i < n; i++) pts.push({ x: s.px[i], y: s.py[i] });
    const c = fitCircle(pts);
    // the rim looks more off-centre the lower the camera is, but never wildly so
    if (!c || c.r < 1.02 || c.r > 2.2 || Math.hypot(c.x, c.y) > 0.6) return;
    let ss = 0;
    for (const p of pts) ss += (Math.hypot(p.x - c.x, p.y - c.y) - c.r) ** 2;
    if (Math.sqrt(ss / n) > 0.03 * c.r) return;
    const prev = this.track;
    this.track = prev ? { x: 0.5 * (prev.x + c.x), y: 0.5 * (prev.y + c.y), r: 0.5 * (prev.r + c.r) } : c;
    // recompute angles and laps about the new centre, keeping each step's lap count
    const k = this.track;
    const th = new Array(n), rho = new Array(n), u = new Array(n);
    for (let i = 0; i < n; i++) {
      const dx = s.px[i] - k.x, dy = s.py[i] - k.y;
      th[i] = Math.atan2(dy, dx);
      if (th[i] < 0) th[i] += TAU;
      rho[i] = Math.hypot(dx, dy) / k.r;
    }
    u[0] = 0;
    for (let i = 1; i < n; i++) {
      const dOld = s.u[i] - s.u[i - 1];
      u[i] = u[i - 1] + dOld + wrapPi(s.dir * (th[i] - th[i - 1]) - dOld);
    }
    s.th = th; s.rho = rho; s.u = u; s.thetaRef = th[0];
    s.rimRho.fill(0); s.rimCnt.fill(0);
    for (let i = 0; i < n; i++) {
      const rb = this.visBin(th[i]), m = Math.min(s.rimCnt[rb], 15);
      s.rimRho[rb] = (s.rimRho[rb] * m + rho[i]) / (m + 1);
      s.rimCnt[rb]++;
    }
    s.fit = null; // refit physics from scratch on the corrected angles
    s.trackFitT = s.t[n - 1];
  }

  visBin(angle) {
    return Math.floor((((angle % TAU) + TAU) % TAU) / (TAU / VIS_BINS)) % VIS_BINS;
  }

  // Is the physics fit believable right now? With little or jittery data it can run away
  // (for example deciding the ball has stopped). The speed measured directly from the last
  // few sightings is the sanity check.
  fitOk(t) {
    const s = this.spin;
    if (!s || !s.fit || t - s.fit.t0 <= 0) return false;
    const w = ballAt(s.fit, t).w;
    return w > 0.6 * s.wEst && w < 1.6 * s.wEst;
  }

  predictU(t) {
    const s = this.spin;
    if (this.fitOk(t)) return ballAt(s.fit, t).u;
    const n = s.t.length;
    return s.u[n - 1] + s.wEst * (t - s.t[n - 1]);
  }

  currentW(t) {
    const s = this.spin;
    if (!s) return 0;
    return this.fitOk(t) ? ballAt(s.fit, t).w : s.wEst;
  }

  // ---- main update ----------------------------------------------------------
  // rotor: {phi, conf} | null; ball: {found, angle, rho} ; pocket: {strength, psi} | null
  update(t, rotor, ball, pocket) {
    const events = [];
    this.addRotor(t, rotor);
    ball = this.toTrack(ball);
    this.recent.push({ t, c: ball && ball.cands ? ball.cands : [] });
    while (this.recent.length && t - this.recent[0].t > 0.7) this.recent.shift();
    if (this.state === 'idle') this.idleStep(t, ball, events);
    else if (this.state === 'tracking') this.trackStep(t, ball, events);
    else if (this.state === 'dropped') this.droppedStep(t, pocket, events, ball);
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

  // Each frame offers several bright candidates (the ball, plus the odd reflection). The
  // ball is the one that moves steadily round the wheel: take two sightings a moment apart,
  // assume a speed, and count how many recent frames agree with it.
  findMovingTrack(t, cands, minShare = 0.55) {
    const R = this.recent;
    if (R.length < 8 || !cands.length) return null;
    let best = null;
    for (const cn of cands) {
      for (let i = 0; i < R.length - 1; i++) {
        const dt = t - R[i].t;
        if (dt < 0.1 || dt > 0.3) continue;
        for (const co of R[i].c) {
          if (Math.abs(cn.rho - co.rho) > 0.1 * cn.rho) continue;
          const w = wrapPi(cn.angle - co.angle) / dt;
          // anything from a slow final lap (0.08 rev/s) to a hard launch (6 rev/s)
          if (Math.abs(w) < 0.08 * TAU || Math.abs(w) > 6 * TAU) continue;
          const pts = [];
          for (const fr of R) {
            const age = t - fr.t;
            const pa = cn.angle - w * age;
            let pick = null, pe = 0.09 + 0.04 * Math.abs(w) * age;
            for (const c of fr.c) {
              const e = Math.abs(wrapPi(c.angle - pa));
              if (e < pe && Math.abs(c.rho - cn.rho) < 0.1 * cn.rho) { pe = e; pick = c; }
            }
            if (pick) pts.push({ t: fr.t, a: pick.angle, rho: pick.rho, px: pick.px, py: pick.py });
          }
          // enough agreeing frames, and bunched up: six of them inside a third of a second.
          // (Scattered reflections can line up by chance; a real ball is seen frame after frame.)
          if (pts.length < Math.max(6, minShare * R.length)) continue;
          if (t - pts[pts.length - 6].t > 0.34) continue;
          if (!best || pts.length > best.pts.length) best = { pts, w, head: cn };
        }
      }
    }
    if (!best) return null;
    const r = best.pts;
    if (Math.abs(best.w) * (r[r.length - 1].t - r[0].t) < 0.2) return null; // must actually travel
    return best;
  }

  // Rebuild the current spin's ball data from a freshly found track.
  restartFrom(mt) {
    const s = this.spin, r = mt.pts;
    const un = [r[0].a];
    for (let i = 1; i < r.length; i++) un.push(un[i - 1] + wrapPi(r[i].a - r[i - 1].a));
    s.thetaRef = un[0];
    s.t = r.map((p) => p.t); s.u = un.map((a) => s.dir * (a - un[0]));
    s.th = r.map((p) => p.a); s.rho = r.map((p) => p.rho);
    s.px = r.map((p) => p.px); s.py = r.map((p) => p.py);
    s.wEst = Math.abs(mt.w); s.fit = null; s.pred = s.locked ? s.pred : null;
    s.lowRho = 0; s.lostVis = 0; s.pending = null; s.trackFitT = -1;
    s.rimRho.fill(0); s.rimCnt.fill(0);
    for (let i = 0; i < r.length; i++) {
      const rb = this.visBin(s.th[i]), m = Math.min(s.rimCnt[rb], 15);
      s.rimRho[rb] = (s.rimRho[rb] * m + s.rho[i]) / (m + 1);
      s.rimCnt[rb]++;
    }
  }

  idleStep(t, ball, events) {
    const best = this.findMovingTrack(t, ball && ball.cands ? ball.cands : []);
    if (!best) return;
    const r = best.pts;
    const un = [r[0].a];
    for (let i = 1; i < r.length; i++) un.push(un[i - 1] + wrapPi(r[i].a - r[i - 1].a));
    this.startSpin(r, un, best.w, events);
  }

  startSpin(r, un, w, events) {
    const dir = Math.sign(w);
    const thetaRef = un[0];
    const s = {
      tStart: r[0].t, dir, thetaRef,
      t: [], u: [], th: [], rho: [], px: [], py: [], trackFitT: -1,
      wEst: Math.abs(w), fit: null, pred: null, lastFitT: -1,
      locked: null, timeline: [], snapshots: [], lowRho: 0, rhoRim: null,
      visPass: new Float32Array(VIS_BINS), visHit: new Float32Array(VIS_BINS), lostVis: 0, totalSeen: r.length,
      rimRho: new Float32Array(VIS_BINS), rimCnt: new Float32Array(VIS_BINS),
      priors: this.profile.priors(), seed: this.seed++,
    };
    for (let i = 0; i < r.length; i++) {
      s.t.push(r[i].t); s.u.push(dir * (un[i] - thetaRef)); s.th.push(r[i].a); s.rho.push(r[i].rho);
      s.px.push(r[i].px); s.py.push(r[i].py);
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
    let err = ball && ball.found ? wrapPi(ball.angle - hint.angle) : null;
    // The prediction can drift while the ball is out of sight (a blind stretch of rim, a
    // jolt). If something is plainly rolling round the wheel our way, that is the ball:
    // pick it up again wherever it is.
    if ((err === null || Math.abs(err) >= hint.gate) && t - lastT > 0.25) {
      const mt = this.findMovingTrack(t, ball && ball.cands ? ball.cands : [], 0);
      // the ball cannot change direction or suddenly go much faster or slower
      const ratio = mt ? Math.abs(mt.w) / Math.max(0.2, s.wEst) : 0;
      if (mt && Math.sign(mt.w) === s.dir && ratio > 0.5 && ratio < 2) {
        if (s.t.length < 45) {
          // little history, and it did not predict where the ball is: start over from the
          // fresh sightings instead of patching them onto data we no longer trust
          this.restartFrom(mt);
          return;
        }
        ball = mt.head;
        err = wrapPi(ball.angle - hint.angle);
        s.wEst = Math.abs(mt.w);
        s.fit = null;
        hint.gate = Math.PI; // accept it: nearest lap to the prediction
      }
    }
    if (ball && ball.found && err !== null) {
      if (Math.abs(err) < hint.gate) {
        seen = true;
        s.visHit[vb] += 1;
        const uPred = this.predictU(t);
        const uNew = uPred + s.dir * err;
        // Speed from recent sightings. Median of several slopes, so a stray reflection
        // accepted as the ball cannot drag the estimate.
        const n = s.t.length;
        if (n >= 6) {
          const sl = [];
          for (let i = Math.max(0, n - 12); i + 3 < n; i++) {
            const dt = s.t[i + 3] - s.t[i];
            if (dt > 0.03) sl.push((s.u[i + 3] - s.u[i]) / dt);
          }
          if (t - s.t[n - 3] > 0.03) sl.push((uNew - s.u[n - 3]) / (t - s.t[n - 3]));
          if (sl.length >= 3) {
            sl.sort((a, b) => a - b);
            s.wEst = 0.5 * s.wEst + 0.5 * Math.max(0.2, sl[sl.length >> 1]);
          }
        }
        s.t.push(t); s.u.push(uNew); s.th.push(ball.angle); s.rho.push(ball.rho);
        s.px.push(ball.px); s.py.push(ball.py);
        s.totalSeen++;
        // Rim radius, learned per slice of the track: from a low camera the rim covers part
        // of the ball on the near side, so the ball looks further in there than elsewhere.
        const rb = this.visBin(ball.angle);
        const nn0 = s.t.length;
        let low = false;
        if (s.rimCnt[rb] >= 3) {
          // this slice of the rim has been seen before: has the ball come inside it?
          low = ball.rho < s.rimRho[rb] * (1 - this.opts.dropDelta);
        } else if (nn0 >= 10) {
          // First lap: no rim radius known here yet. The radius swings naturally round a lap
          // (the rim looks off-centre from the rotor), by at most about 0.2 rotor radii. A
          // drop is an inward slide bigger than that swing could give over the angle covered.
          const j = nn0 - 9;
          const dec = s.rho[j] - ball.rho, dth = Math.abs(uNew - s.u[j]);
          if (dec > 0.4 * Math.sin(Math.min(Math.PI / 2, dth / 2)) + 0.06 * s.rho[j]) { low = true; s.lowRho = Math.max(s.lowRho, 3); }
        }
        if (low) s.lowRho++;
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
    // "visible" means proven: the ball has been seen in this slice on earlier passes.
    // Slices not yet proven either way do not count against it.
    const visible = s.visPass[vb] >= 4 && s.visHit[vb] / s.visPass[vb] > 0.3;
    if (seen) s.lostVis = 0;
    else if (visible) s.lostVis += dtF;
    const w = Math.max(0.3, this.currentW(t));
    const lostFor = t - s.t[s.t.length - 1];
    const firstLap = tracked < (1.2 * TAU) / Math.max(1, s.wEst);
    // a "ball" that has stopped advancing is a reflection we latched onto, not the ball
    let stalled = false;
    const nn = s.t.length;
    if (nn > 12 && s.t[nn - 1] - s.t[nn - 12] > 0.3) stalled = s.u[nn - 1] - s.u[nn - 12] < 0.04;
    // give up after half a lap unseen (first lap) but never wait longer than 1.5 s
    const lost = stalled || (firstLap ? lostFor > Math.min(1.5, Math.max(0.6, (0.55 * TAU) / w)) : (s.lostVis > 0.35 || lostFor > Math.min(2.5, (1.05 * TAU) / w)));
    if ((s.lowRho >= 4 || lost) && !s.pending) {
      if (tracked < 0.5 || s.totalSeen < 10) {
        // false start (a hand, a flicker): forget it. A ball that was really followed and
        // then drops quickly still gets its result read, with or without a call.
        this.spin = null;
        this.state = 'idle';
        events.push({ type: 'spin-abort' });
        return;
      }
      // It looks like the ball has left the rim. Detection needs the ball to be clearly
      // inside the rim, so walk back to where it first started to slide inward.
      let k = s.t.length - 1;
      const byRadius = s.lowRho >= 4;
      if (byRadius) {
        k = Math.max(10, s.t.length - s.lowRho - 1);
        const known = (i) => s.rimCnt[this.visBin(s.th[i])] >= 3;
        // back to where it was still at the rim radius, or (first lap) to where the slide began
        for (let steps = 0; k > 10 && steps < 20; steps++) {
          if (known(k) ? s.rho[k] < s.rimRho[this.visBin(s.th[k])] * 0.975 : s.rho[k - 1] > s.rho[k] + 0.004) k--;
          else break;
        }
      }
      s.pending = { t, k, byRadius, rimAgain: 0 };
    }
    if (s.pending) {
      // Confirm before committing: a real drop never comes back. If the ball shows up on the
      // rim again where physics expects it, this was a glitch (shake, glare) and we carry on.
      const pd = s.pending;
      if (seen) {
        const base = s.rimRho[this.visBin(ball.angle)];
        if (s.rimCnt[this.visBin(ball.angle)] >= 3 && ball.rho > base * 0.97) pd.rimAgain++;
      }
      if (pd.rimAgain >= 3) {
        s.pending = null; s.lowRho = 0; s.lostVis = 0;
      } else if (t - pd.t > 0.6) {
        const k = Math.min(pd.k, s.t.length - 1);
        s.t.length = s.u.length = s.th.length = s.rho.length = s.px.length = s.py.length = k + 1;
        s.tDrop = s.t[k];
        s.dropBy = pd.byRadius ? 'radius' : 'lost';
        s.pending = null;
        s.fit = null;
        this.refit(s.tDrop);
        if (!s.locked) this.lock(s.tDrop, true, events);
        this.state = 'dropped';
        s.tDropped = t;
        events.push({ type: 'drop', t: s.tDrop });
        return;
      }
      return; // hold the physics still while a drop is being confirmed
    }
    if (s.lowRho === 0 && t - s.trackFitT > 0.8 && s.t.length >= 30) { s.trackFitT = t; this.refitTrack(); }
    // refresh physics + prediction
    if (t - s.lastFitT >= this.opts.fitEvery && s.t.length >= 10 && tracked > 0.5) {
      this.refit(t);
      s.lastFitT = t;
      if (s.fit && this.rotorFit && this.fitOk(t)) {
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

  droppedStep(t, pocket, events, ball) {
    const s = this.spin;
    if (s.result !== undefined) return;
    // Safety net: if the ball is plainly still circling the rim, the drop was a false alarm
    // (a blind stretch, a jolt). Go back to tracking instead of reading a result that is
    // not there yet.
    if (t - s.tDropped < 6) {
      const mt = this.findMovingTrack(t, ball && ball.cands ? ball.cands : [], 0.5);
      const ratio = mt ? Math.abs(mt.w) / Math.max(0.2, s.wEst) : 0;
      if (mt && Math.sign(mt.w) === s.dir && ratio > 0.4 && ratio < 1.6 && mt.head.rho > 0.9 * median(s.rho.slice(-40))) {
        this.state = 'tracking';
        s.tDrop = undefined; s.pocketVotes = null; s.askedForResult = false;
        if (s.locked && s.locked.late) s.locked = null;
        this.restartFrom(mt);
        events.push({ type: 'resume' });
        return;
      }
    }
    if (t - s.tDropped < 0.4 || !pocket) return;
    if (t - s.tDropped > 12) {
      if (!s.askedForResult) { s.askedForResult = true; events.push({ type: 'need-result' }); }
      return;
    }
    // The ball has settled when one pocket wins almost every vote over the last 1.2 s.
    // A bouncing ball visits neighbours, so a strict share avoids reading the wrong one.
    const votes = s.pocketVotes || (s.pocketVotes = []);
    // from a flat, low view pockets are partly hidden: only take a very clear sighting
    if (pocket.strength > (this.flatView ? 8 : 4.5)) votes.push({ t, k: this.wheel.pocketAtRotorAngle(pocket.psi, this.numDir) });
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
