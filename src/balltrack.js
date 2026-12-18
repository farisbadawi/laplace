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
      let best = null, be = Infinity;
      for (const p of pts) {
        if (p.used) continue;
        let da, dr, ga, gr;
        if (tr.n >= 2) {
          // predicted from this track's own motion
          da = wrapPi(p.a - (tr.a + tr.w * dt)); dr = p.r - (tr.r + tr.vr * dt);
          ga = 0.1 + 0.3 * Math.abs(tr.w) * dt + 0.5 * Math.max(0, dt - 0.05);
          gr = 0.1 + 0.25 * Math.abs(tr.w) * dt;
        } else {
          // second sighting: anywhere a ball could have got to (up to ~4 rev/s either way)
          da = wrapPi(p.a - tr.a); dr = p.r - tr.r;
          ga = Math.min(1.2, 26 * dt); gr = 0.12 + 0.3 * Math.abs(da);
        }
        if (Math.abs(da) > ga || Math.abs(dr) > gr) continue;
        const e = (da / ga) ** 2 + (dr / gr) ** 2;
        if (e < be) { be = e; best = p; }
      }
      if (!best) continue;
      best.used = true;
      const w = wrapPi(best.a - tr.a) / dt, vr = (best.r - tr.r) / dt;
      const k = tr.n >= 2 ? 0.5 : 1;
      tr.w += k * (w - tr.w); tr.vr += k * (vr - tr.vr) * 0.6;
      tr.travel += wrapPi(best.a - tr.a);
      tr.a = best.a; tr.r = best.r; tr.t = t; tr.n++; tr.fresh = true;
      tr.pts.push({ t, x: best.x, y: best.y });
      if (tr.pts.length > 90) tr.pts.shift();
      // does it turn with the rotor? (a reflection of the rotor in the bowl does)
      if (Math.abs(rotorRate) > 0.15) {
        const locked = Math.abs(tr.w - rotorRate) < 0.3 * Math.abs(rotorRate) + 0.2;
        tr.lockedScore += ((locked ? 1 : 0) - tr.lockedScore) * 0.15;
      }
    }
    for (const p of pts) {
      if (!p.used) this.tracks.push({ id: NEXT_ID++, t, t0: t, a: p.a, r: p.r, w: 0, vr: 0, n: 1, travel: 0, lockedScore: 0, fresh: true, pts: [{ t, x: p.x, y: p.y }] });
    }
    this.tracks = this.tracks.filter((tr) => t - tr.t < (tr.n >= 6 ? 0.5 : 0.2));
    // which one is the ball?
    let ball = null;
    for (const tr of this.tracks) {
      if (!isBall(tr, t)) continue;
      if (!ball || tr.n > ball.n) ball = tr;
    }
    return ball;
  }
}

// A track counts as the ball when it has been seen frame after frame, has really travelled
// round the wheel, is not creeping, and is not locked to the rotor.
export function isBall(tr, t) {
  if (tr.n < 6) return false;
  const p = tr.pts;
  if (t - p[p.length - 6].t > 0.36) return false; // six sightings bunched together
  if (Math.abs(tr.travel) < 0.22) return false; // must actually go round
  if (Math.abs(tr.w) < 0.08 * TAU || Math.abs(tr.w) > 6 * TAU) return false;
  if (tr.lockedScore > 0.5) return false; // rides with the rotor: a reflection
  if (tr.r < 1.03 || tr.r > 2.4) return false;
  return true;
}
