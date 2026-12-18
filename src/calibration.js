// Turn the user's clicks into wheel geometry.
//   trackPts: points on the outer edge of the ball track (where the ball rolls), >= 5
//   rotorPts: points on the outer edge of the spinning number ring, >= 3
//   zeroPt:   the green 0 pocket
//   nextPt:   the pocket right next to 0 (32 on a European wheel, 28 on an American one)
// All points are stored as fractions of the frame (0..1) so any processing size works.
// With the frozen frame available, the camera's perspective is found automatically.

import { fitEllipse, fitCircle, planeMapFrom } from './geometry.js';
import { findPerspective } from './perspective.js';
import { wrapPi } from './wheel.js';

export const STEPS = [
  { key: 'trackPts', min: 5, max: 12, title: 'Outer edge of the ball track', hint: 'Tap 6 to 8 points around the outer edge where the ball rolls. Spread them all the way round.' },
  { key: 'rotorPts', min: 4, max: 12, title: 'Edge of the spinning part', hint: 'Tap 5 or more points around the outer edge of the number ring (the part that spins).' },
  { key: 'zeroPt', min: 1, max: 1, title: 'The green 0', hint: 'Tap the middle of the green 0 pocket.' },
  { key: 'nextPt', min: 1, max: 1, title: 'The pocket next to 0', hint: 'Tap the pocket next to 0 that shows NEXT.' },
];

// rgba (optional): the frozen frame, used to lock the perspective. N: pockets on the wheel.
export function deriveCalibration(clicks, W, H, rgba = null, N = 37) {
  const px = (p) => ({ x: p.x * W, y: p.y * H });
  const E = fitEllipse(clicks.trackPts.map(px));
  if (!E) return { error: 'Could not fit the ball track. Tap points spread all the way round its edge.' };
  // the points must go all the way round, or the fit is guesswork on the side with none
  const angs = clicks.trackPts.map(px).map((p) => {
    const c = Math.cos(E.rot), s = Math.sin(E.rot);
    const dx = p.x - E.cx, dy = p.y - E.cy;
    return Math.atan2((-s * dx + c * dy) / E.b, (c * dx + s * dy) / E.a);
  }).sort((a, b) => a - b);
  let gap = angs[0] + 2 * Math.PI - angs[angs.length - 1];
  for (let i = 1; i < angs.length; i++) gap = Math.max(gap, angs[i] - angs[i - 1]);
  if (gap > 2.2) return { error: 'The track taps leave a big part of the wheel empty. Add points on the side nearest the camera too.' };
  if (E.b / E.a < 0.15) return { error: 'The wheel looks too flat. Raise the camera so it looks down at the wheel more.' };
  const rotorPx = clicks.rotorPts.map(px);
  let map = planeMapFrom(E, { u: 0, v: 0 });
  let persp = null;
  if (rgba && rotorPx.length >= 3) {
    persp = findPerspective(E, rotorPx, rgba, W, H, N);
    if (persp.map && persp.score > persp.affineScore) map = persp.map;
  }
  const rotor = fitCircle(rotorPx.map((p) => map.toPlane(p.x, p.y)));
  if (!rotor || rotor.r > 0.98 || rotor.r < 0.3) return { error: 'The spinning ring did not fit inside the track. Tap its outer edge again.' };
  const ang = (p) => {
    const q = px(p);
    const n = map.toPlane(q.x, q.y);
    return Math.atan2(n.y - rotor.y, n.x - rotor.x);
  };
  const result = { E, map, rotor, W, H, N, persp: persp && { score: persp.score, affineScore: persp.affineScore, o: persp.o } };
  if (clicks.zeroPt) result.zeroAngle = ang(clicks.zeroPt);
  if (clicks.zeroPt && clicks.nextPt) {
    const d = wrapPi(ang(clicks.nextPt) - result.zeroAngle);
    if (Math.abs(d) < 0.03 || Math.abs(d) > 0.6) return { ...result, error: 'The second tap should be the pocket right next to 0.' };
    result.numDir = Math.sign(d);
  }
  return result;
}

export function emptyClicks() {
  return { trackPts: [], rotorPts: [], zeroPt: null, nextPt: null };
}
