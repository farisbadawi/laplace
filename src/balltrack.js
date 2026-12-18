// Ball tracker: follow every bright candidate as its own track, then decide which track is
// the ball by how it behaves. Nothing here assumes where the rim is.
//
// Each frame the analyzer offers a few candidates: the ball, glints on a shiny wheel, and
// reflections of the spinning rotor in a polished bowl. Positions are in wheel coordinates
// (rotor centre at 0, rotor edge at radius 1), with camera roll already removed.
//
//   the ball        keeps going round the wheel, frame after frame, at its own speed
//   a glint         stays put (or blinks at one spot)
//   a reflection    goes round at exactly the rotor's speed, in the rotor's direction
//
// Tracks are kept in polar form about the rotor centre. The ball's rim is usually NOT
// centred there in the picture (the rim sits higher than the rotor and the camera looks
// from the side), so both the angular speed and the radius are allowed to drift smoothly.

import { TAU, wrapPi } from './wheel.js';

let NEXT_ID = 1;

export class BallTracker {
  constructor() {
    this.tracks = [];
  }

  reset() { this.tracks = []; }

  // cands: [{x, y, strength}], rotorRate: rotor angular speed (rad/s). Returns the track
  // judged to be the ball (or null). A returned track has .fresh = true when it was seen
  // in this very frame.
  update(t, cands, rotorRate) {
    const pts = cands.map((c) => ({ x: c.x, y: c.y, r: Math.hypot(c.x, c.y), a: Math.atan2(c.y, c.x), s: c.strength, used: false }));
    // extend existing tracks, longest first (an established track gets first pick)
    this.tracks.sort((p, q) => q.n - p.n);
    for (const tr of this.tracks) {
      tr.fresh = false;
      const dt = t - tr.t;
      if (dt <= 0) continue;
      // How far from where the track says the ball should be may a sighting lie? A ball
      // slows gently, so once its speed is known the answer is: not far, however fast it
      // goes. (A window that simply grew with speed would let a fast track feed itself on
      // any flicker that came along, and run away.)
      let ga, gr, pa, pr;
      if (tr.n >= 4) {
        pa = tr.a + tr.w * dt; pr = tr.r + tr.vr * dt;
        ga = 0.12 + 0.12 * Math.abs(tr.w) * dt + 0.3 * Math.max(0, dt - 0.1);
        gr = Math.min(0.25, 0.08 + 0.15 * Math.abs(tr.w) * dt);
      } else if (tr.n >= 2) {
        pa = tr.a + tr.w * dt; pr = tr.r;
        ga = 0.15 + 0.3 * Math.abs(tr.w) * dt;
        gr = Math.min(0.3, 0.1 + 0.25 * Math.abs(tr.w) * dt);
      } else {
        // second sighting: anywhere a ball could have got to (up to ~4 rev/s either way)
        pa = tr.a; pr = tr.r;
        ga = Math.min(1.2, 26 * dt); gr = 0.15;
      }
      let best = null, be = Infinity;
      for (const p of pts) {
        if (p.used) continue;
        const da = wrapPi(p.a - pa), dr = p.r - pr;
        if (Math.abs(da) > ga || Math.abs(dr) > gr) continue;
        const e = (da / ga) ** 2 + (dr / gr) ** 2;
        if (e < be) { be = e; best = p; }
      }
      if (!best) continue;
      best.used = true;
      const step = wrapPi(best.a - (tr.a + tr.w * dt)) + tr.w * dt; // nearest turn to the prediction
      tr.ua += tr.n >= 2 ? step : wrapPi(best.a - tr.a);
      tr.travel = tr.ua;
      tr.a = best.a; tr.r = best.r; tr.t = t; tr.n++; tr.fresh = true;
      tr.pts.push({ t, x: best.x, y: best.y, ua: tr.ua, r: best.r });
      if (tr.pts.length > 90) tr.pts.shift();
      fitMotion(tr);
      // does it turn with the rotor? (a reflection of the rotor in the bowl does)
      if (Math.abs(rotorRate) > 0.15) {
        const locked = Math.abs(tr.w - rotorRate) < 0.3 * Math.abs(rotorRate) + 0.2;
        tr.lockedScore += ((locked ? 1 : 0) - tr.lockedScore) * 0.15;
      }
    }
    for (const p of pts) {
      if (!p.used) this.tracks.push({ id: NEXT_ID++, t, t0: t, a: p.a, r: p.r, w: 0, vr: 0, n: 1, ua: 0, travel: 0, res: 0, rres: 0, lockedScore: 0, fresh: true, pts: [{ t, x: p.x, y: p.y, ua: 0, r: p.r }] });
    }
    this.tracks = this.tracks.filter((tr) => t - tr.t < (tr.n >= 6 ? 0.5 : 0.2));
    // Which one is the ball? One that passes as a ball on the rim, if any; among equals,
    // the one seen most often lately.
    let ball = null, bs = -1;
    for (const tr of this.tracks) {
      if (!isBall(tr, t)) continue;
      tr.launch = launchLike(tr, t);
      const sc = (tr.launch ? 1000 : 0) + recent(tr, t, 0.5);
      if (sc > bs) { bs = sc; ball = tr; }
    }
    return ball;
  }

  // Tracks worth drawing right now, before anything is decided: anything going steadily
  // round the wheel. Lets the picture show the ball the instant it is thrown in.
  moving(t) {
    return this.tracks.filter((tr) => tr.fresh && tr.n >= 4 && Math.abs(tr.ua) > 0.3 && Math.abs(tr.w) > 0.25 * TAU && tr.lockedScore <= 0.5 && tr.res < RES0 + RES1 * Math.abs(tr.w));
  }
}

// how many sightings in the last `span` seconds
function recent(tr, t, span) {
  let c = 0;
  for (let i = tr.pts.length - 1; i >= 0 && t - tr.pts[i].t <= span; i--) c++;
  return c;
}

// Straight-line fit through the last few sightings (angle against time, radius against
// time). Its slope is the speed; how far the sightings stray from the line says whether
// this is one thing moving steadily or a string of unrelated flickers.
function fitMotion(tr) {
  const p = tr.pts, n = p.length, k = Math.min(n, 7);
  if (k < 2) return;
  let st = 0, sa = 0, sr = 0;
  const t0 = p[n - 1].t;
  for (let i = n - k; i < n; i++) { st += p[i].t - t0; sa += p[i].ua; sr += p[i].r; }
  const mt = st / k, ma = sa / k, mr = sr / k;
  let stt = 0, sta = 0, str = 0;
  for (let i = n - k; i < n; i++) { const dt = p[i].t - t0 - mt; stt += dt * dt; sta += dt * (p[i].ua - ma); str += dt * (p[i].r - mr); }
  if (stt < 1e-9) return;
  const w = sta / stt, vr = str / stt;
  let ea = 0, er = 0;
  for (let i = n - k; i < n; i++) { const dt = p[i].t - t0 - mt; ea += (p[i].ua - ma - w * dt) ** 2; er += (p[i].r - mr - vr * dt) ** 2; }
  tr.w = w; tr.vr = k >= 4 ? vr : 0;
  tr.res = Math.sqrt(ea / k); tr.rres = Math.sqrt(er / k);
}

// allowed stray from the line: a slow ball is a sharp dot, a fast one a streak whose middle
// is less certain
const RES0 = 0.05, RES1 = 0.008;

// A track counts as the ball when it has been seen frame after frame, has really travelled
// round the wheel in one steady run, is not creeping, and is not locked to the rotor.
export function isBall(tr, t) {
  if (tr.n < 6) return false;
  const p = tr.pts;
  if (t - p[p.length - 6].t > 0.45) return false; // six sightings bunched together
  if (Math.abs(p[p.length - 1].ua - p[p.length - 6].ua) < 0.22) return false; // must actually go round
  if (Math.abs(tr.w) < 0.08 * TAU || Math.abs(tr.w) > 5 * TAU) return false;
  if (tr.res > RES0 + RES1 * Math.abs(tr.w) || tr.rres > 0.06) return false; // one steady run
  if (tr.lockedScore > 0.5) return false; // rides with the rotor: a reflection
  if (tr.r < 1.03 || tr.r > 2.4) return false;
  return true;
}

// Is this a ball going round the rim, as opposed to anything else that moves? A new spin is
// only started on this. Three things a hand, a sleeve or a reflection do not do together:
// cover a real stretch of the rim, at a speed a ball can hold the rim at, without straying
// in or out. (No ball stays up on any rim below about 0.3 turns a second: gravity wins.)
export function launchLike(tr, t) {
  if (!isBall(tr, t)) return false;
  if (Math.abs(tr.w) < LAUNCH_W) return false;
  const p = tr.pts, n = p.length, k = Math.min(n, 12);
  let rmin = Infinity, rmax = -Infinity;
  for (let i = n - k; i < n; i++) {
    if (p[i].r < rmin) rmin = p[i].r;
    if (p[i].r > rmax) rmax = p[i].r;
  }
  const trav = Math.abs(p[n - 1].ua - p[n - k].ua);
  if (trav < LAUNCH_TRAVEL) return false;
  // the rim is rarely centred on the rotor in the picture, so the radius may drift as the
  // ball goes round, but only gently
  return rmax - rmin <= 0.1 + 0.3 * trav;
}
const LAUNCH_W = 0.3 * TAU, LAUNCH_TRAVEL = 0.7;
