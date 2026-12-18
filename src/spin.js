// Spin engine: the life of one spin.
//   idle      waiting for a ball to start circling
//   tracking  ball circling: measuring, fitting physics, predicting live, locking a call.
//             The ball may be out of sight for part of each lap (off the edge of the
//             picture, behind the rim, lost in glare). The spin carries on through that.
//   dropped   ball has left the rim: watching the rotor for the ball to settle in a pocket
// The result is read from the camera or typed in; either way the spin is scored and the
// wheel profile learns from it. The engine never waits forever: every state has a way out.

import { fitBall, fitRotor, ballAt, toCritical } from './physics.js';
import { fitCircle } from './geometry.js';
import { predict } from './predictor.js';
import { BallTracker, launchLike } from './balltrack.js';
import { lapSample, spinCurve, packCurve, predictFromCurve } from './curve.js';
import { TAU, wrapPi } from './wheel.js';

const VIS_BINS = 36; // 10-degree slices of the rim, for learning where the camera is blind

export const DEFAULT_OPTS = {
  lockMode: 'late', // 'late' | 'early' | 'manual'. A live call is shown from the first second either way.
  lockAfter: 3.0, // early: lock this many seconds after the ball is first followed
  lockLead: 3.0, // late: lock this many seconds before the predicted drop
  minTrack: 1.0, // never lock on less than this much tracking
  samples: 3000,
  fitEvery: 0.15,
  dropDelta: 0.07, // ball this far (fraction of the rim radius) inside the rim = it has left
};

export class SpinEngine {
  constructor({ wheel, profile, numDir = 1, opts = {} }) {
    this.wheel = wheel;
    this.profile = profile;
    this.numDir = numDir;
    this.opts = { ...DEFAULT_OPTS, ...opts };
    this.rotorHist = []; // {t, phi} unwrapped
    this.rotorFit = null;
    this.bt = new BallTracker();
    this.state = 'idle';
    this.spin = null;
    this.last = null; // last finished spin
    this.seed = 1;
    this.track = null; // rim circle {x, y, r} in rotor radii, learned from the ball
    this.frameTest = null; // (x, y) -> is this stator point inside the picture?
  }

  // ---- geometry helpers --------------------------------------------------------
  // The ball rolls on a circle (the rim) whose centre is not the rotor's centre in the
  // picture, because the rim sits higher and the camera looks from the side. That circle
  // is learned from the ball itself; until then angles are taken about the rotor centre.
  polar(x, y) {
    const c = this.track;
    const dx = c ? x - c.x : x, dy = c ? y - c.y : y;
    let a = Math.atan2(dy, dx);
    if (a < 0) a += TAU;
    return { a, rho: Math.hypot(dx, dy) / (c ? c.r : 1) };
  }

  // stator point where the ball should be at time t (for drawing and for visibility)
  ballPoint(t) {
    const s = this.spin;
    if (!s) return null;
    const a = s.thetaRef + s.dir * this.predictU(t);
    const c = this.track;
    const r = c ? c.r : s.rhoTyp || 1.4;
    return { x: (c ? c.x : 0) + r * Math.cos(a), y: (c ? c.y : 0) + r * Math.sin(a), angle: a };
  }

  // kept for the analyzer and overlays
  ballHint(t) {
    if (this.state !== 'tracking' || !this.spin) return null;
    const p = this.ballPoint(t);
    return { angle: Math.atan2(p.y, p.x), gate: 0.5, x: p.x, y: p.y, seen: t - this.spin.lastSeenT < 0.12 };
  }

  visBin(angle) {
    return Math.floor((((angle % TAU) + TAU) % TAU) / (TAU / VIS_BINS)) % VIS_BINS;
  }

  // Is the physics fit believable right now? With little or jittery data it can run away.
  // The speed measured directly from the last few sightings is the sanity check.
  fitOk(t) {
    const s = this.spin;
    if (!s || !s.fit || t - s.fit.t0 <= 0) return false;
    if (s.fit.fallback) return true;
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

  // should the caller look for the ball in the pockets this frame?
  wantsPocket(t) {
    if (this.state === 'dropped') return true;
    // after a spin: keep looking at the pockets for a while. The ball can roll on the rotor
    // for several seconds before it settles, and may settle after the app stopped waiting.
    if (this.state === 'idle' && this.last && this.last.tDropped && t - this.last.tDropped < 30) return true;
    return this.state === 'tracking' && !!this.spin && t - this.spin.lastSeenT > 0.35 && t - this.spin.tStart > 1.0;
  }

  // ---- main update ---------------------------------------------------------------
  // rotor: {phi, conf} | null; ball: {cands: [{x, y, strength}]}; pocket: {strength, psi} | null
  update(t, rotor, ball, pocket) {
    const events = [];
    this.addRotor(t, rotor);
    const cands = ball && ball.cands ? ball.cands : [];
    const bt = this.bt.update(t, cands, this.rotorFit ? this.rotorFit.w : 0);
    if (this.state === 'idle') {
      if (bt && launchLike(bt, t)) this.startSpin(bt, events);
      else if (pocket && this.last) this.lateRead(t, pocket, events);
    }
    else if (this.state === 'tracking') this.trackStep(t, bt, pocket, events);
    else if (this.state === 'dropped') this.droppedStep(t, bt, pocket, events);
    return events;
  }

  addRotor(t, rotor) {
    if (!rotor || rotor.conf < 0.25) return;
    const h = this.rotorHist;
    let phi = rotor.phi;
    if (h.length) phi = h[h.length - 1].phi + wrapPi(phi - h[h.length - 1].phi);
    h.push({ t, phi });
    while (h.length && t - h[0].t > 40) h.shift();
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

  rotorSpeed() { return this.rotorFit ? this.rotorFit.w : 0; }

  // has the rotor gone unread for a while?
  rotorStale(t) {
    const h = this.rotorHist;
    return !h.length || t - h[h.length - 1].t > 1.0;
  }

  // Rotor fit for looking many seconds ahead: the longest recent stretch over which the
  // rotor has turned smoothly. The dealer often flicks the rotor just before the ball, so
  // the stretch never reaches back before this spin, and is cut short if it does not fit.
  rotorLong(s, t) {
    const short = this.fitRotorWindow(Math.max(s.tStart, t - 3), t, t) || this.rotorFit;
    if (!short) return this.rotorFit;
    short.span = 3;
    for (const span of [14, 8, 5]) {
      const ta = Math.max(s.tStart + 0.6, t - span);
      if (t - ta < 3.5) continue;
      const f = this.fitRotorWindow(ta, t, t);
      if (f && f.sigma <= 1.5 * short.sigma + 0.004) { f.span = t - ta; return f; }
    }
    return short;
  }

  // ---- starting and extending a spin -----------------------------------------------
  startSpin(bt, events) {
    const dir = Math.sign(bt.w) || 1;
    const s = {
      tStart: bt.pts[0].t, dir, thetaRef: 0, trackId: bt.id,
      t: [], u: [], th: [], rho: [], px: [], py: [], trackFitT: -1,
      wEst: Math.abs(bt.w), fit: null, pred: null, lastFitT: -1, lastSeenT: bt.t,
      locked: null, timeline: [], snapshots: [], lowRho: 0, pending: null,
      // where on the rim the camera cannot see the ball: carried over from earlier spins at
      // half weight, so a new spin starts out knowing the blind stretches but still adapts
      visPass: this.vis ? this.vis.pass.map((v) => 0.5 * v) : new Float32Array(VIS_BINS),
      visHit: this.vis ? this.vis.hit.map((v) => 0.5 * v) : new Float32Array(VIS_BINS), unseenAngle: 0, unseenTime: 0,
      rimRho: new Float32Array(VIS_BINS), rimCnt: new Float32Array(VIS_BINS),
      priors: this.profile.priors(), seed: this.seed++, votes: [],
      L: [], lapCur: { j: 0 }, // lap times, for the curve-based call
      model: this.profile.curveModel ? this.profile.curveModel(this.wheel.N) : null,
    };
    this.spin = s;
    this.state = 'tracking';
    const pts = coherentTail(bt);
    s.tStart = pts[0].t;
    for (const p of pts) this.append(s, p, false);
    events.push({ type: 'spin-start', t: s.tStart, dir });
  }

  // add one sighting. gap = true when it comes after a stretch out of sight: then the lap
  // count comes from the prediction (nearest lap), not from the previous sighting.
  // wAfter: the ball's speed as measured after the gap, when known. Early in a spin the
  // physics fit is not there yet; then the turn made across the gap is best judged from the
  // speed on both sides of it (their mean), not from the speed before it alone.
  append(s, p, gap, wAfter = 0) {
    const n = s.t.length;
    if (n && p.t <= s.t[n - 1]) return false;
    const { a, rho } = this.polar(p.x, p.y);
    let u;
    if (!n) { s.thetaRef = a; u = 0; }
    else if (gap) {
      const uP = wAfter > 0 && !this.fitOk(p.t) ? s.u[n - 1] + 0.5 * (s.wEst + wAfter) * (p.t - s.t[n - 1]) : this.predictU(p.t);
      u = uP + s.dir * wrapPi(a - (s.thetaRef + s.dir * uP));
      if (u < s.u[n - 1]) u = s.u[n - 1] + Math.abs(wrapPi(a - s.th[n - 1])); // never backwards
    } else u = s.u[n - 1] + s.dir * wrapPi(a - s.th[n - 1]);
    s.t.push(p.t); s.u.push(u); s.th.push(a); s.rho.push(rho); s.px.push(p.x); s.py.push(p.y);
    s.lastSeenT = p.t;
    const lap = lapSample(s.t, s.u, s.t.length - 1, s.lapCur);
    if (lap) s.L.push(lap);
    return true;
  }

  // Speed from recent sightings: median of several slopes, so one bad point cannot drag it.
  updateSpeed(s) {
    const n = s.t.length;
    if (n < 5) return;
    const sl = [];
    for (let i = Math.max(0, n - 14); i + 3 < n; i++) {
      const dt = s.t[i + 3] - s.t[i];
      if (dt > 0.03 && dt < 0.4) sl.push((s.u[i + 3] - s.u[i]) / dt);
    }
    if (sl.length >= 2) {
      sl.sort((a, b) => a - b);
      s.wEst = 0.5 * s.wEst + 0.5 * Math.max(0.2, sl[sl.length >> 1]);
    }
    s.rhoTyp = median(s.rho.slice(-30)) * (this.track ? this.track.r : 1);
  }

  // Fit the rim circle to this spin's ball positions, then re-express the spin in it.
  refitTrack() {
    const s = this.spin, n = s.px.length;
    if (n < 25) return;
    const seen = new Uint8Array(12);
    for (let i = 0; i < n; i++) seen[Math.floor(((Math.atan2(s.py[i], s.px[i]) + TAU) % TAU) / (TAU / 12)) % 12] = 1;
    if (seen.reduce((a, b) => a + b, 0) < 5) return; // need a decent arc (part may be off the picture)
    const pts = [];
    for (let i = 0; i < n; i++) pts.push({ x: s.px[i], y: s.py[i] });
    const c = fitCircle(pts);
    // the rim looks more off-centre the lower the camera is, but never wildly so
    if (!c || c.r < 1.02 || c.r > 2.4 || Math.hypot(c.x, c.y) > 0.7) return;
    let ss = 0;
    for (const p of pts) ss += (Math.hypot(p.x - c.x, p.y - c.y) - c.r) ** 2;
    if (Math.sqrt(ss / n) > 0.035 * c.r) return;
    const prev = this.track;
    this.track = prev ? { x: 0.5 * (prev.x + c.x), y: 0.5 * (prev.y + c.y), r: 0.5 * (prev.r + c.r) } : c;
    // recompute angles and laps about the new centre, keeping each step's lap count
    const th = new Array(n), rho = new Array(n), u = new Array(n);
    for (let i = 0; i < n; i++) { const q = this.polar(s.px[i], s.py[i]); th[i] = q.a; rho[i] = q.rho; }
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
    this.relap(s);
  }

  // lap times again from scratch (after the angles were re-expressed, or the track cut)
  relap(s) {
    s.L = []; s.lapCur = { j: 0 };
    for (let i = 1; i < s.t.length; i++) {
      const lap = lapSample(s.t, s.u, i, s.lapCur);
      if (lap) s.L.push(lap);
    }
  }

  // ---- tracking ------------------------------------------------------------------
  trackStep(t, bt, pocket, events) {
    const s = this.spin;
    const dtF = s.lastFrameT ? Math.min(0.2, t - s.lastFrameT) : 0;
    s.lastFrameT = t;
    const tracked = t - s.tStart;
    const wNow = Math.max(0.3, this.currentW(t));

    // is the ball in sight this frame?
    let seen = false;
    if (bt && bt.fresh) {
      const n0 = s.t.length;
      if (bt.id === s.trackId) {
        for (const p of bt.pts) this.append(s, p, false);
        seen = s.t.length > n0;
      } else {
        // a ball-like track after a stretch out of sight: the same ball if its speed fits
        const ratio = Math.abs(bt.w) / wNow;
        const fits = Math.sign(bt.w) === s.dir && ratio > 0.35 && ratio < 2.5;
        // Until a spin is confirmed, what is being followed may not be the ball at all (a
        // hand reaching in). A track that plainly is a ball on the rim, and is not simply
        // the same thing picked up again, takes over at once: the real ball never waits.
        if (!s.confirmed && launchLike(bt, t) && !(fits && ratio > 0.5 && ratio < 2)) {
          events.push({ type: 'spin-abort' });
          this.spin = null; this.state = 'idle';
          this.startSpin(bt, events);
          return;
        }
        if (fits) {
          let first = true;
          for (const p of coherentTail(bt)) { if (this.append(s, p, first, first ? Math.abs(bt.w) : 0)) first = false; }
          if (s.t.length > n0) { s.trackId = bt.id; seen = true; }
        }
      }
      if (seen) {
        this.updateSpeed(s);
        // has the ball come inside the rim?
        const k = s.t.length - 1, rb = this.visBin(s.th[k]), rho = s.rho[k];
        let low = false;
        if (s.rimCnt[rb] >= 3) low = rho < s.rimRho[rb] * (1 - this.opts.dropDelta);
        else if (this.track && s.t.length > 12) low = rho < 1 - 1.5 * this.opts.dropDelta;
        if (low) { s.lowRho++; s.lowDeep = (s.lowRho === 1 ? false : s.lowDeep) || rho < (s.rimCnt[rb] >= 3 ? s.rimRho[rb] : 1) * (1 - 1.6 * this.opts.dropDelta); }
        else {
          s.lowRho = 0;
          const m = Math.min(s.rimCnt[rb], 15);
          s.rimRho[rb] = (s.rimRho[rb] * m + rho) / (m + 1);
          s.rimCnt[rb]++;
        }
      }
    }

    // Where should the ball be, and should the camera be able to see it there? Not if that
    // spot is off the edge of the picture, or if earlier laps showed it is hidden there.
    const bp = this.ballPoint(t);
    const vb = this.visBin(bp.angle);
    const inFrame = this.frameTest ? this.frameTest(bp.x, bp.y) : true;
    if (inFrame) { s.visPass[vb]++; if (seen) s.visHit[vb]++; }
    const hidden = !inFrame || (s.visPass[vb] >= 6 && s.visHit[vb] / s.visPass[vb] < 0.25);
    s.coasting = !seen;
    if (seen) { s.unseenAngle = 0; s.unseenTime = 0; }
    else if (!hidden) { s.unseenAngle += wNow * dtF; s.unseenTime += dtF; }
    const lostFor = t - s.lastSeenT;
    const lap = TAU / wNow;
    // gone: it should have crossed a good stretch of visible rim by now and has not shown
    // up, or it has been unseen for well over a lap
    const lost = (s.unseenAngle > (tracked < lap ? 2.6 : 1.75) && s.unseenTime > 0.45) || lostFor > Math.min(3.5, 1.4 * lap + 0.5);

    // A real spin is a ball that has gone round the rim: more than a lap, for more than a
    // moment. Until then this could be a hand, a reflection, or the dealer picking the ball
    // up, so nothing is locked, scored or learned from it.
    if (!s.confirmed && s.t.length > 12 && tracked >= 1.5 && s.u[s.u.length - 1] - s.u[0] >= 1.25 * TAU) {
      s.confirmed = true;
      events.push({ type: 'spin-confirmed' });
    }

    // Solid: it has held the rim for a third of a lap. Not yet proof of a spin (nothing is
    // locked or scored on it), but enough to start showing a live call.
    if (!s.solid && s.t.length >= 10 && tracked >= 0.4 && s.u[s.u.length - 1] - s.u[0] >= 0.33 * TAU) s.solid = true;

    // Caught only the end of a spin (under a lap seen)? Still a ball on the rim if it moved
    // steadily for a while: its landing is read, but it is never scored as a call.
    const plausible = s.confirmed || (s.t.length >= 12 && tracked >= 0.6 && s.u[s.u.length - 1] - s.u[0] >= 0.22 * TAU);

    // the ball may have landed while out of sight: is something sitting in a pocket?
    if (plausible && pocket && !seen && this.pocketVote(s, t, pocket)) {
      // without a proper spin in between, the last spin's pocket again is the old ball
      // (while still tracking, with no inward spiral seen, that holds for any spin)
      const stale = this.last && this.last.result !== undefined && this.last.resultIdx === s.voteK && t - (this.last.tResult || 0) < 45;
      if (!stale) {
        this.commitDrop(s, s.lastSeenT, 'landed', t, events);
        this.setResult(this.wheel.numberAt(s.voteK), t, events, 'auto');
        return;
      }
      s.votes = [];
    }

    // Safety net: whatever the predicted drop time said, the first sign of the ball coming
    // off the rim locks the call there and then, so it is always made before the ball lands.
    if (s.confirmed && s.lowRho >= 2 && !s.locked && s.pred && this.opts.lockMode !== 'manual') this.lock(t, false, events);

    // Before a spin is confirmed the blind stretches of this lap are not known yet, and the
    // rim's radius has not been mapped: only a ball that stays away ends it.
    // A real drop is a ball spiralling inwards: several sightings inside the rim, getting
    // deeper. A shallow, steady shortfall is the picture shifting, not the ball leaving.
    let inward = (s.lowRho >= 4 && s.lowDeep) || s.lowRho >= 8;
    let away = lost;
    // If this wheel's curve says the drop is still seconds off, do not believe an early one
    // without overwhelming evidence.
    const farOff = s.pred && s.pred.curve && s.pred.tDrop.p50 - t > 2.5;
    if (farOff) { inward = s.lowRho >= 12; away = lostFor > Math.min(3.5, 1.4 * lap + 0.5); }
    // A handful of sightings and then nothing: not worth waiting a whole lap for. If it was
    // the ball after all, it is picked up again the moment it shows.
    // (Anything doing a full turn a second with a steady radius is a ball: that one is
    // given the usual lap to show itself again.)
    const fizzled = !plausible && lostFor > 1.0 && s.wEst < TAU;
    const gone = s.confirmed ? (inward || away) : ((plausible && inward) || fizzled || lostFor > Math.min(3.5, Math.max(1.5, 1.4 * lap + 0.5)));
    if (gone && !s.pending) {
      if (!plausible) {
        // false start (a hand, a flicker): forget it
        this.spin = null; this.state = 'idle';
        events.push({ type: 'spin-abort' });
        return;
      }
      let k = s.t.length - 1;
      const byRadius = inward;
      this.vis = { pass: s.visPass, hit: s.visHit };
      if (byRadius) {
        // walk back to where it was still at the rim radius
        k = Math.max(10, s.t.length - s.lowRho - 1);
        for (let steps = 0; k > 10 && steps < 20; steps++) {
          const rb = this.visBin(s.th[k]);
          const base = s.rimCnt[rb] >= 3 ? s.rimRho[rb] : 1;
          if (s.rho[k] < base * 0.975) k--; else break;
        }
      }
      s.pending = { t, k, byRadius, tSeen: s.lastSeenT };
    }
    if (s.pending) {
      // Confirm before committing: a real drop never comes back. If the ball shows up on
      // the rim again, this was a glitch and we carry on.
      const pd = s.pending;
      if (seen && s.lowRho === 0 && s.lastSeenT > pd.tSeen) { s.pending = null; s.unseenAngle = 0; s.unseenTime = 0; }
      else if (t - pd.t > 0.6) {
        const k = Math.min(pd.k, s.t.length - 1);
        if (pd.byRadius) { s.t.length = s.u.length = s.th.length = s.rho.length = s.px.length = s.py.length = k + 1; this.relap(s); }
        this.commitDrop(s, s.t[Math.min(k, s.t.length - 1)], pd.byRadius ? 'radius' : 'lost', t, events);
        return;
      }
    }

    if (seen && !s.pending && t - s.trackFitT > 0.8 && s.t.length >= 25) { s.trackFitT = t; this.refitTrack(); }
    // physics and the live call
    if (!s.pending && t - s.lastFitT >= this.opts.fitEvery && s.t.length >= 8 && tracked > 0.4) {
      s.lastFitT = t;
      this.refit();
      // no call without the rotor: if its numbers cannot be read right now (spinning too
      // fast for the camera, or hidden), there is nothing to aim at
      if (s.fit && this.rotorFit && !this.rotorStale(t)) {
        // First choice: read the future off this wheel's own slow-down curve, learned from
        // earlier spins. It needs the rotor a long way ahead, so fit it over a long stretch.
        let cp = null;
        if (s.model) {
          cp = predictFromCurve(s.model, s, this.rotorLong(s, t), this.wheel, this.numDir, t);
        }
        // Otherwise (first spin on a wheel, or a faster launch than any seen): the physics fit.
        s.pred = cp || predict({
          fit: s.fit, rotor: this.rotorFit, dir: s.dir, thetaRef: s.thetaRef,
          priors: s.priors, wheel: this.wheel, numDir: this.numDir,
          tNow: t, samples: this.opts.samples, seed: s.seed,
        });
        s.timeline.push({ t: t - s.tStart, topP: s.pred.topP, windowP: s.pred.windowP, sharp: s.pred.sharp, top: s.pred.top, tToDrop: s.pred.tDrop.p50 - t });
        s.snapshots.push({ t: t - s.tStart, probs: s.pred.probs });
        events.push({ type: 'prediction', pred: s.pred });
        // the drop-time estimate has to have settled before it is allowed to trigger a lock
        s.dropHist = s.dropHist || [];
        s.dropHist.push(s.pred.tDrop.p50);
        if (s.dropHist.length > 5) s.dropHist.shift();
        const settled = (cp || !s.fit.fallback) && s.dropHist.length >= 5 && Math.max(...s.dropHist) - Math.min(...s.dropHist) < 1.0;
        if (!s.locked && s.confirmed && tracked >= this.opts.minTrack) {
          const m = this.opts.lockMode, toDrop = s.pred.tDrop.p50 - t;
          // early: a few seconds after the launch, or sooner if the drop is nearly here
          if (m === 'early' && (tracked >= this.opts.lockAfter || (settled && toDrop <= 1.2))) this.lock(t, false, events);
          // late: a few seconds before the predicted drop, when the call starts to mean something
          if (m === 'late' && ((settled && toDrop <= this.opts.lockLead) || tracked > 25)) this.lock(t, false, events);
          // out of time: an unsettled call is still better than a late one
          if (!s.locked && m !== 'manual' && toDrop <= 0.8 && tracked >= 2.5) this.lock(t, false, events);
          // With a learned curve the call stops improving well before the drop: once what
          // is still uncertain about the timing is small next to what the wheel itself
          // scatters, waiting gains nothing, so call it.
          if (!s.locked && m === 'late' && cp && settled && tracked >= 2.5 && cp.sigPre <= 0.5 * cp.sigLand) this.lock(t, false, events);
        }
      }
    }
  }

  // Physics fit of the ball's slowdown. If the proper fit fails or runs away (too little or
  // too jittery data), fall back to the plain facts: where the ball is, how fast it is
  // going, and the usual slowdown for this wheel. There is always something to predict from.
  refit() {
    const s = this.spin;
    const pr = s.priors;
    const proper = s.fit && !s.fit.fallback ? s.fit : null;
    const fit = fitBall(
      { t: s.t, u: s.u, th: s.th },
      { la: pr.la, lb: pr.lb, harm: this.harm ? { mu: this.harm, sd: 0.03 } : null, sigma: proper ? proper.sigma : 0.02 },
      s.t[0],
      { init: proper ? proper.p : null, iters: proper ? 10 : 25 },
    );
    const n = s.t.length, tl = s.t[n - 1];
    let ok = false;
    if (fit && Number.isFinite(fit.w0) && fit.w0 > 0) {
      const w = ballAt(fit, tl).w;
      ok = w > 0.6 * s.wEst && w < 1.6 * s.wEst;
      // A fit that has the ball circling for most of a minute more has run away (too few
      // sightings to pin the slow-down): no roulette ball stays up that long.
      const wc = Math.exp(pr.lwc.mu);
      if (ok && w > wc && !(toCritical(w, fit.alpha, fit.beta, wc).tau < 45)) ok = false;
    }
    if (ok) { s.fit = fit; return; }
    const la = pr.la.mu, lb = pr.lb.mu;
    const cov = Array.from({ length: 8 }, () => new Array(8).fill(0));
    cov[0][0] = 0.03 ** 2; cov[1][1] = (0.12 * s.wEst) ** 2; cov[2][2] = pr.la.sd ** 2; cov[3][3] = pr.lb.sd ** 2;
    for (let i = 4; i < 8; i++) cov[i][i] = 1e-6;
    s.fit = { t0: tl, u0: s.u[n - 1], w0: s.wEst, alpha: Math.exp(la), beta: Math.exp(lb), la, lb, harm: [0, 0, 0, 0], p: [s.u[n - 1], s.wEst, la, lb, 0, 0, 0, 0], cov, sigma: 0.05, n, fallback: true };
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
      topIdx: p.top, top: String(this.wheel.numberAt(p.top)), topP: p.topP,
      windowIdx: p.window, window: p.window.map((i) => String(this.wheel.numberAt(i))), windowP: p.windowP,
      probs: p.probs, tDropPred: p.tDrop.p50, sinceLaunch: t - s.tStart,
      source: p.curve ? 'curve' : 'fit', sigPre: p.sigPre, sigLand: p.sigLand, tAnchor: p.tAnchor, uAnchor: p.uAnchor, own: p.own, rotSpan: p.rotSpan, rotSigma: p.rotSigma,
    };
    events.push({ type: 'lock', locked: s.locked });
  }

  commitDrop(s, tDrop, by, t, events) {
    s.tDrop = tDrop; s.dropBy = by; s.pending = null;
    if (!s.locked) this.lock(tDrop, true, events);
    this.state = 'dropped';
    s.tDropped = t; s.resumeHits = 0;
    events.push({ type: 'drop', t: tDrop, by });
  }

  // The ball has settled when one pocket wins almost every vote over the last 1.2 s.
  // A bouncing ball visits neighbours, so a strict share avoids reading the wrong one.
  pocketVote(s, t, pocket) {
    const votes = s.votes;
    // from a flat, low view pockets are partly hidden: only take a very clear sighting
    // and the pocket has to stand well clear of anything else on the ring
    if (pocket.strength > (this.flatView ? 8 : 4.5) && pocket.clear > 1.8) votes.push({ t, k: this.wheel.pocketAtRotorAngle(pocket.psi, this.numDir) });
    while (votes.length && t - votes[0].t > 1.2) votes.shift();
    if (votes.length < 26) return false;
    const cnt = new Map();
    for (const v of votes) cnt.set(v.k, (cnt.get(v.k) || 0) + 1);
    let bestK = -1, bestN = 0;
    for (const [k, n] of cnt) if (n > bestN) { bestN = n; bestK = k; }
    if (bestN / votes.length < 0.85) return false;
    s.voteK = bestK;
    return true;
  }

  // After the spin is over: fill in a result that could not be read in time, or put right
  // one that was read while the ball was still rolling on the rotor. Where the ball stays
  // is the result. A number typed in by hand is never overwritten.
  lateRead(t, pocket, events) {
    const s = this.last;
    if (!s.tDropped || !s.confirmed || s.resultSource === 'manual') return;
    if (!this.pocketVote(s, t, pocket)) return;
    if (s.result === undefined) this.setResult(this.wheel.numberAt(s.voteK), t, events, 'auto');
    // (a correction has to come soon after the first reading: later than that it is the
    // dealer's hand lifting the ball out, not the ball still rolling)
    else if (s.voteK !== s.resultIdx && t - s.tDropped < 20 && t - s.tResult < 5) this.setResult(this.wheel.numberAt(s.voteK), t, events, 'auto');
  }

  droppedStep(t, bt, pocket, events) {
    const s = this.spin;
    // A ball plainly circling the rim is never ignored. Either the drop was a false alarm
    // (same direction, a speed that fits: carry on with this spin), or this is the next
    // spin (anything else: the old spin is over, start afresh with the new ball).
    let rimBall = false, same = false;
    if (bt && bt.fresh) {
      const lp = bt.pts[bt.pts.length - 1], q = this.polar(lp.x, lp.y);
      const onRim = this.track ? q.rho > 0.9 : q.rho > 0.85 * (s.rhoTyp || 1.3);
      const ratio = Math.abs(bt.w) / Math.max(0.3, s.wEst);
      rimBall = onRim && launchLike(bt, t);
      same = s.confirmed && Math.sign(bt.w) === s.dir && t - s.tDropped < 8 && ratio > 0.35 && ratio < 2 && onRim;
    }
    s.newHits = rimBall && !same ? (s.newHits || 0) + 1 : Math.max(0, (s.newHits || 0) - 2);
    if (s.newHits >= 5) {
      if (s.confirmed) { events.push({ type: 'need-result' }); this.last = s; }
      else events.push({ type: 'spin-abort' });
      this.spin = null; this.state = 'idle';
      this.startSpin(bt, events);
      return;
    }
    {
      s.resumeHits = same ? s.resumeHits + 1 : Math.max(0, s.resumeHits - 2);
      if (s.resumeHits >= 5) {
        this.state = 'tracking';
        s.tDrop = undefined; s.votes = []; s.pending = null; s.lowRho = 0; s.unseenAngle = 0; s.unseenTime = 0;
        if (s.locked && s.locked.late) s.locked = null;
        let first = true;
        for (const p of bt.pts) { if (this.append(s, p, first)) first = false; }
        s.trackId = bt.id; s.fit = null;
        events.push({ type: 'resume' });
        return;
      }
    }
    if (pocket && t - s.tDropped > 0.3 && this.pocketVote(s, t, pocket)) {
      // A ball still sitting in the last spin's pocket is not a new result: without a
      // proper spin in between, the same pocket again is the old ball (or the dealer's hand).
      const stale = !s.confirmed && this.last && this.last.result !== undefined && this.last.resultIdx === s.voteK && t - (this.last.tResult || 0) < 45;
      if (!stale) { this.setResult(this.wheel.numberAt(s.voteK), t, events, 'auto'); return; }
      s.votes = [];
    }
    // never wait forever: after a while, ask for the result and get ready for the next spin
    if (t - s.tDropped > 9) {
      if (s.confirmed) { events.push({ type: 'need-result' }); this.last = s; }
      else events.push({ type: 'spin-abort' });
      this.spin = null; this.state = 'idle';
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
    s.tResult = t;
    if (!s.tDrop) { s.tDrop = s.lastSeenT; s.dropBy = 'lost'; }
    if (fresh) this.finalize(s);
    else if (s.record) {
      // correcting an earlier result: replace the learned record
      this.profile.spins = this.profile.spins.filter((r) => r !== s.record);
      this.finalize(s);
    }
    events.push({ type: 'result', spin: s, number: s.result, source });
    if (this.spin === s) { this.last = s; this.spin = null; this.state = 'idle'; }
    return events;
  }

  finalize(s) {
    const rec = { at: Date.now(), dir: s.dir, result: s.result };
    const fit = s.fit;
    if (fit && s.tDrop) {
      const st = ballAt(fit, s.tDrop);
      // only a drop that was actually seen teaches the drop speed
      if (st.w > 0.3 && s.dropBy === 'radius') rec.lwc = Math.log(st.w);
      if (!fit.fallback) {
        rec.la = fit.la; rec.lb = fit.lb;
        // camera distortion is the same every spin until the camera moves: carry it forward
        this.harm = this.harm ? this.harm.map((v, i) => 0.5 * v + 0.5 * fit.harm[i]) : fit.harm.slice();
      }
      rec.thetaD = ((s.thetaRef + s.dir * st.u) % TAU + TAU) % TAU;
      // store the raw physics so the offset can be recomputed as the model improves
      const rf = this.fitRotorWindow(Math.max(s.tStart + 0.2, s.tDrop - 6), s.tDrop + 4, s.tDrop) || this.rotorFit;
      // this spin's own slow-down curve, for the wheel's table (times relative to the drop)
      if (s.L && s.L.length >= 8) rec.ck = packCurve(spinCurve(s.L.filter((l) => l.t <= s.tDrop + 0.2)), s.tDrop, 0);
      rec.ball = { t0: fit.t0, u0: fit.u0, w0: fit.w0, alpha: fit.alpha, beta: fit.beta };
      rec.thetaRef = s.thetaRef;
      rec.tDrop = s.tDrop;
      if (rf) rec.rotor = { tRef: rf.tRef, phi: rf.phi, w: rf.w, a: rf.a };
      rec.psiRes = this.wheel.rotorAngleOfPocket(s.resultIdx, this.numDir);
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
  }
}

// The part of a track's history that is one steady run round the rim, counted back from the
// newest sighting. A track can begin on something else (a glint, a hand) before it finds the
// ball; that earlier stretch must not be counted as laps of this spin.
function coherentTail(bt) {
  const p = bt.pts, n = p.length, w = bt.w;
  let k = n - 1;
  for (; k > 0; k--) {
    const dt = p[k].t - p[k - 1].t;
    if (dt <= 0 || dt > 0.5) break;
    const step = wrapPi(Math.atan2(p[k].y, p[k].x) - Math.atan2(p[k - 1].y, p[k - 1].x)) / dt;
    if (Math.sign(step) !== Math.sign(w) || Math.abs(step) < 0.3 * Math.abs(w) || Math.abs(step) > 3 * Math.abs(w)) {
      // one jittery step is forgiven if the run carries on steadily before it
      if (k < 2) break;
      const dt2 = p[k].t - p[k - 2].t;
      const step2 = wrapPi(Math.atan2(p[k].y, p[k].x) - Math.atan2(p[k - 2].y, p[k - 2].x)) / dt2;
      if (dt2 > 0.5 || Math.sign(step2) !== Math.sign(w) || Math.abs(step2) < 0.4 * Math.abs(w) || Math.abs(step2) > 2.5 * Math.abs(w)) break;
    }
  }
  return p.slice(Math.min(k, n - 2));
}

function median(arr) {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  return s[s.length >> 1];
}
