// "Perspective lock": find how the camera is tilted, from one frame.
// The 37 (or 38) pockets are exactly evenly spaced around the rotor. Seen through a tilted
// camera they are not: the near side looks stretched, the far side squashed. We try camera
// tilts and keep the one that makes the pocket edges most perfectly periodic.
// Score = share of the ring's edge energy that sits exactly at N cycles per turn.

import { planeMapFrom, fitCircle, bilinear } from './geometry.js';
import { TAU } from './wheel.js';

const NA = 720;
const RHOS = [0.66, 0.73, 0.8, 0.87, 0.94];

export function combScore(map, rotorPtsPx, rgba, W, H, N) {
  const pts = rotorPtsPx.map((p) => map.toPlane(p.x, p.y));
  const circ = fitCircle(pts);
  if (!circ || circ.r < 0.3 || circ.r > 0.98) return { score: -1 };
  const col = new Float32Array(NA * RHOS.length * 3);
  const ok = new Uint8Array(NA * RHOS.length);
  const tmp = [0, 0, 0];
  for (let a = 0; a < NA; a++) {
    const th = ((a + 0.5) / NA) * TAU;
    const c = Math.cos(th), s = Math.sin(th);
    for (let k = 0; k < RHOS.length; k++) {
      const r = circ.r * RHOS[k];
      const p = map.toImage(circ.x + r * c, circ.y + r * s);
      const i = a * RHOS.length + k;
      if (bilinear(rgba, W, H, p.x, p.y, tmp)) {
        ok[i] = 1;
        col[3 * i] = tmp[0]; col[3 * i + 1] = tmp[1]; col[3 * i + 2] = tmp[2];
      }
    }
  }
  const sig = new Float64Array(NA);
  for (let a = 0; a < NA; a++) {
    const p = (a + 1) % NA, q = (a - 1 + NA) % NA;
    let e = 0;
    for (let k = 0; k < RHOS.length; k++) {
      const ip = p * RHOS.length + k, iq = q * RHOS.length + k;
      if (!ok[ip] || !ok[iq]) continue;
      const dr = col[3 * ip] - col[3 * iq], dg = col[3 * ip + 1] - col[3 * iq + 1], db = col[3 * ip + 2] - col[3 * iq + 2];
      e += Math.sqrt(dr * dr + dg * dg + db * db);
    }
    sig[a] = e;
  }
  // DFT power for frequencies around N
  let band = 0, atN = 0;
  for (let f = N - 10; f <= N + 10; f++) {
    let re = 0, im = 0;
    for (let a = 0; a < NA; a++) {
      const ph = (f * (a + 0.5) * TAU) / NA;
      re += sig[a] * Math.cos(ph);
      im -= sig[a] * Math.sin(ph);
    }
    const P = re * re + im * im;
    band += P;
    if (f === N) atN = P;
  }
  return { score: band > 0 ? atN / band : 0, circ };
}

// Search the true-centre offset {u, v} (fractions of the ellipse's axes).
export function findPerspective(E, rotorPtsPx, rgba, W, H, N) {
  let best = { score: -Infinity, o: { u: 0, v: 0 } };
  const tryO = (u, v) => {
    const map = planeMapFrom(E, { u, v });
    if (!map) return;
    const r = combScore(map, rotorPtsPx, rgba, W, H, N);
    if (r.score > best.score) best = { score: r.score, o: { u, v }, map, circ: r.circ };
  };
  const affine = (() => {
    const map = planeMapFrom(E, { u: 0, v: 0 });
    return { map, ...combScore(map, rotorPtsPx, rgba, W, H, N) };
  })();
  for (let u = -0.2; u <= 0.2001; u += 0.05) for (let v = -0.4; v <= 0.4001; v += 0.05) tryO(u, v);
  for (const step of [0.0125, 0.003]) {
    const c = best.o;
    for (let i = -4; i <= 4; i++) for (let j = -4; j <= 4; j++) tryO(c.u + i * step, c.v + j * step);
  }
  return { ...best, affineScore: affine.score };
}
