// Geometry: fit the wheel's ellipses from clicked points, and build lookup tables
// that turn image pixels into (angle, radius) bins on the wheel.
//
// Model: under an affine camera, the wheel's ball track (a circle) appears as an ellipse.
// We map that ellipse back to a unit circle ("track frame"). The rotor sits lower and is
// smaller, so in the track frame it is a circle of radius k centred at d.

import { TAU } from './wheel.js';

// Solve a small dense linear system (Gaussian elimination, partial pivoting).
export function solve(A, b) {
  const n = b.length;
  const M = A.map((row, i) => [...row, b[i]]);
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
    if (Math.abs(M[p][c]) < 1e-14) return null;
    [M[c], M[p]] = [M[p], M[c]];
    for (let r = 0; r < n; r++) {
      if (r === c) continue;
      const f = M[r][c] / M[c][c];
      for (let k = c; k <= n; k++) M[r][k] -= f * M[c][k];
    }
  }
  return M.map((row, i) => row[n] / row[i]);
}

// Least-squares ellipse through >= 5 points [{x,y}]. Returns {cx, cy, a, b, rot} or null.
// Points are centred first so the conic's constant term can be fixed to -1.
export function fitEllipse(pts) {
  if (pts.length < 5) return null;
  const mx = pts.reduce((s, p) => s + p.x, 0) / pts.length;
  const my = pts.reduce((s, p) => s + p.y, 0) / pts.length;
  const sc = Math.sqrt(pts.reduce((s, p) => s + (p.x - mx) ** 2 + (p.y - my) ** 2, 0) / pts.length) || 1;
  // A x^2 + B xy + C y^2 + D x + E y = 1  (in centred, scaled coords)
  const ATA = Array.from({ length: 5 }, () => new Array(5).fill(0));
  const ATb = new Array(5).fill(0);
  for (const p of pts) {
    const x = (p.x - mx) / sc, y = (p.y - my) / sc;
    const row = [x * x, x * y, y * y, x, y];
    for (let i = 0; i < 5; i++) {
      ATb[i] += row[i];
      for (let j = 0; j < 5; j++) ATA[i][j] += row[i] * row[j];
    }
  }
  // tiny ridge keeps exactly-5-point fits stable
  for (let i = 0; i < 5; i++) ATA[i][i] += 1e-9;
  const s = solve(ATA, ATb);
  if (!s) return null;
  const [A, B, C, D, E] = s;
  if (B * B - 4 * A * C >= 0) return null; // not an ellipse
  // centre: grad = 0
  const c = solve([[2 * A, B], [B, 2 * C]], [-D, -E]);
  if (!c) return null;
  const [x0, y0] = c;
  const Fc = A * x0 * x0 + B * x0 * y0 + C * y0 * y0 + D * x0 + E * y0 - 1;
  // eigen of [[A, B/2],[B/2, C]]
  const tr = A + C, det = A * C - (B * B) / 4;
  const disc = Math.sqrt(Math.max(0, (tr * tr) / 4 - det));
  const l1 = tr / 2 - disc, l2 = tr / 2 + disc; // l1 <= l2 -> l1 gives the major axis
  if (l1 <= 0 || -Fc <= 0) return null;
  const a = Math.sqrt(-Fc / l1) * sc;
  const b = Math.sqrt(-Fc / l2) * sc;
  // eigenvector for l1
  let vx, vy;
  if (Math.abs(B) > 1e-12) { vx = B / 2; vy = l1 - A; } else if (A <= C) { vx = 1; vy = 0; } else { vx = 0; vy = 1; }
  const rot = Math.atan2(vy, vx);
  return { cx: x0 * sc + mx, cy: y0 * sc + my, a, b, rot };
}

// Algebraic (Kasa) circle fit to >= 3 points [{x,y}] -> {x, y, r}
export function fitCircle(pts) {
  if (pts.length < 3) return null;
  const ATA = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
  const ATb = [0, 0, 0];
  for (const p of pts) {
    const row = [p.x, p.y, 1];
    const rhs = -(p.x * p.x + p.y * p.y);
    for (let i = 0; i < 3; i++) {
      ATb[i] += row[i] * rhs;
      for (let j = 0; j < 3; j++) ATA[i][j] += row[i] * row[j];
    }
  }
  const s = solve(ATA, ATb);
  if (!s) return null;
  const [D, E, F] = s;
  const x = -D / 2, y = -E / 2;
  const r2 = x * x + y * y - F;
  if (r2 <= 0) return null;
  return { x, y, r: Math.sqrt(r2) };
}

// ---------------------------------------------------------------------------
// Perspective. A circle seen in perspective is still an ellipse, but its true centre does
// not land at the ellipse's centre. Given the ellipse and where the true centre lands (o),
// the plane-to-image map (a homography) is fixed, up to a rotation we do not care about.
// Construction: the polar line of o is the plane's horizon; send it to infinity, and what
// is left is an ordinary affine map of the unit circle.

const mat3 = {
  mul(A, B) {
    const C = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
    for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) for (let k = 0; k < 3; k++) C[i][j] += A[i][k] * B[k][j];
    return C;
  },
  inv(A) {
    const [a, b, c] = A[0], [d, e, f] = A[1], [g, h, i] = A[2];
    const co = [e * i - f * h, -(d * i - f * g), d * h - e * g];
    const det = a * co[0] + b * co[1] + c * co[2];
    if (Math.abs(det) < 1e-18) return null;
    return [
      [co[0] / det, -(b * i - c * h) / det, (b * f - c * e) / det],
      [co[1] / det, (a * i - c * g) / det, -(a * f - c * d) / det],
      [co[2] / det, -(a * h - b * g) / det, (a * e - b * d) / det],
    ];
  },
  apply(A, x, y) {
    const w = A[2][0] * x + A[2][1] * y + A[2][2];
    return { x: (A[0][0] * x + A[0][1] * y + A[0][2]) / w, y: (A[1][0] * x + A[1][1] * y + A[1][2]) / w };
  },
  T(A) { return [[A[0][0], A[1][0], A[2][0]], [A[0][1], A[1][1], A[2][1]], [A[0][2], A[1][2], A[2][2]]]; },
};
export { mat3 };

export function ellipseToConic(E) {
  const c = Math.cos(E.rot), s = Math.sin(E.rot);
  const ia = 1 / (E.a * E.a), ib = 1 / (E.b * E.b);
  const q11 = c * c * ia + s * s * ib, q22 = s * s * ia + c * c * ib, q12 = c * s * (ia - ib);
  const qx = q11 * E.cx + q12 * E.cy, qy = q12 * E.cx + q22 * E.cy;
  return [
    [q11, q12, -qx],
    [q12, q22, -qy],
    [-qx, -qy, E.cx * qx + E.cy * qy - 1],
  ];
}

export function conicToEllipse(Cm) {
  const A = Cm[0][0], B = 2 * Cm[0][1], C = Cm[1][1], D = 2 * Cm[0][2], E = 2 * Cm[1][2], F = Cm[2][2];
  const den = B * B - 4 * A * C;
  if (den >= 0) return null;
  const x0 = (2 * C * D - B * E) / den, y0 = (2 * A * E - B * D) / den;
  const Fc = A * x0 * x0 + B * x0 * y0 + C * y0 * y0 + D * x0 + E * y0 + F;
  const sgn = Fc < 0 ? 1 : -1; // make the quadratic part positive definite
  const tr = (A + C) * sgn, det = (A * C - (B * B) / 4);
  const disc = Math.sqrt(Math.max(0, (tr * tr) / 4 - det));
  const l1 = tr / 2 - disc, l2 = tr / 2 + disc;
  const k = -Fc * sgn;
  if (l1 <= 0 || k <= 0) return null;
  const a = Math.sqrt(k / l1), b = Math.sqrt(k / l2);
  const As = A * sgn, Bs = B * sgn, Cs = C * sgn;
  let vx, vy;
  if (Math.abs(Bs) > 1e-14) { vx = Bs / 2; vy = l1 - As; } else if (As <= Cs) { vx = 1; vy = 0; } else { vx = 0; vy = 1; }
  return { cx: x0, cy: y0, a, b, rot: Math.atan2(vy, vx) };
}

// Plane <-> image map. Plane coords: the ball track is the unit circle centred at 0.
export class PlaneMap {
  constructor(H) {
    this.H = H;
    this.Hi = mat3.inv(H);
  }
  toImage(x, y) { return mat3.apply(this.H, x, y); }
  toPlane(px, py) { return mat3.apply(this.Hi, px, py); }
}

// E: track ellipse in pixels. o: where the true wheel centre lands, as an offset from the
// ellipse centre in units of the ellipse's own axes {u (major), v (minor)}. o = {0,0} is the
// plain affine model.
export function planeMapFrom(E, o = { u: 0, v: 0 }) {
  const c = Math.cos(E.rot), s = Math.sin(E.rot);
  // normalised image coords: ellipse centred at 0, major axis on x, scaled by a
  const N = [[c / E.a, s / E.a, -(c * E.cx + s * E.cy) / E.a], [-s / E.a, c / E.a, (s * E.cx - c * E.cy) / E.a], [0, 0, 1]];
  const q = E.b / E.a;
  const Cn = [[1, 0, 0], [0, 1 / (q * q), 0], [0, 0, -1]]; // x^2 + y^2/q^2 = 1
  const ox = o.u, oy = o.v * q;
  // polar line of o: l = Cn * o
  const l = [ox, oy / (q * q), -1];
  // send l to infinity: T = [[1,0,0],[0,1,0],[l1,l2,l3]] scaled so l3 = 1
  const T = [[1, 0, 0], [0, 1, 0], [l[0] / l[2], l[1] / l[2], 1]];
  const Ti = mat3.inv(T);
  // rectified conic C' = Ti^T Cn Ti
  const Cr = mat3.mul(mat3.T(Ti), mat3.mul(Cn, Ti));
  const Er = conicToEllipse(Cr);
  if (!Er) return null;
  const cr = Math.cos(Er.rot), sr = Math.sin(Er.rot);
  const A = [[cr * Er.a, -sr * Er.b, Er.cx], [sr * Er.a, cr * Er.b, Er.cy], [0, 0, 1]];
  // plane -> normalised image -> pixels
  const H = mat3.mul(mat3.inv(N), mat3.mul(Ti, A));
  // keep orientation consistent with the image (angles increase the same way as atan2 on screen)
  const m = new PlaneMap(H);
  const p0 = m.toImage(0, 0), px = m.toImage(0.1, 0), py = m.toImage(0, 0.1);
  const cross = (px.x - p0.x) * (py.y - p0.y) - (px.y - p0.y) * (py.x - p0.x);
  if (cross < 0) {
    const F = [[1, 0, 0], [0, -1, 0], [0, 0, 1]];
    return new PlaneMap(mat3.mul(H, F));
  }
  return m;
}

// Image point -> track frame (ellipse mapped to unit circle)
export function toTrack(E, px, py) {
  const dx = px - E.cx, dy = py - E.cy;
  const c = Math.cos(E.rot), s = Math.sin(E.rot);
  return { x: (c * dx + s * dy) / E.a, y: (-s * dx + c * dy) / E.b };
}

// Track frame -> image point
export function fromTrack(E, nx, ny) {
  const c = Math.cos(E.rot), s = Math.sin(E.rot);
  const u = nx * E.a, v = ny * E.b;
  return { x: E.cx + c * u - s * v, y: E.cy + s * u + c * v };
}

// Point on a circle (centre d, radius r) in the plane at angle th, mapped to the image.
// `map` is a PlaneMap (perspective) or anything with toImage/toPlane.
export function polarToImage(map, d, r, th, rho = 1) {
  return map.toImage(d.x + r * rho * Math.cos(th), d.y + r * rho * Math.sin(th));
}

// Wheel angle (in the track frame) that faces the camera: the near end of the ellipse's
// minor axis, i.e. the track-frame point that lands lowest in the image.
export function frontAngle(map) {
  let best = 0, bestY = -Infinity;
  for (let i = 0; i < 360; i++) {
    const th = (i / 360) * TAU;
    const p = map.toImage(Math.cos(th), Math.sin(th));
    if (p.y > bestY) { bestY = p.y; best = th; }
  }
  return best;
}

// Build a pixel -> (angle bin, radius bin) table for an annulus.
// map: plane <-> image map, d/R: circle centre and radius in the plane,
// rho0..rho1: radial extent as a fraction of R, NA/NR: bin counts, W/H: image size.
export function buildAnnulusLUT(map, d, R, rho0, rho1, NA, NR, W, H, angleMap = null) {
  // bounding box of the outer circle in the image
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (let i = 0; i < 64; i++) {
    const p = polarToImage(map, d, R * rho1, (i / 64) * TAU);
    x0 = Math.min(x0, p.x); x1 = Math.max(x1, p.x);
    y0 = Math.min(y0, p.y); y1 = Math.max(y1, p.y);
  }
  x0 = Math.max(0, Math.floor(x0) - 2); y0 = Math.max(0, Math.floor(y0) - 2);
  x1 = Math.min(W - 1, Math.ceil(x1) + 2); y1 = Math.min(H - 1, Math.ceil(y1) + 2);
  const pix = [], bins = [];
  const counts = new Float32Array(NA * NR);
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const n = map.toPlane(x + 0.5, y + 0.5);
      const qx = n.x - d.x, qy = n.y - d.y;
      const rho = Math.hypot(qx, qy) / R;
      if (rho < rho0 || rho >= rho1) continue;
      let th = Math.atan2(qy, qx);
      if (angleMap) th = angleMap(th);
      th %= TAU;
      if (th < 0) th += TAU;
      const ai = Math.min(NA - 1, Math.floor((th / TAU) * NA));
      const ri = Math.min(NR - 1, Math.floor(((rho - rho0) / (rho1 - rho0)) * NR));
      const b = ai * NR + ri;
      pix.push(y * W + x);
      bins.push(b);
      counts[b]++;
    }
  }
  return {
    NA, NR, rho0, rho1, d, R,
    pix: Int32Array.from(pix),
    bins: Int32Array.from(bins),
    counts,
  };
}

// Average RGB of each bin for one frame. out: Float32Array(NA*NR*3)
export function sampleLUT(lut, rgba, out) {
  out.fill(0);
  const { pix, bins } = lut;
  for (let i = 0; i < pix.length; i++) {
    const p = pix[i] << 2, b = bins[i] * 3;
    out[b] += rgba[p];
    out[b + 1] += rgba[p + 1];
    out[b + 2] += rgba[p + 2];
  }
  const c = lut.counts;
  for (let b = 0; b < c.length; b++) {
    const n = c[b];
    if (n > 0) { out[3 * b] /= n; out[3 * b + 1] /= n; out[3 * b + 2] /= n; }
  }
  return out;
}

// Bilinear RGB sample from an RGBA buffer. out: [r, g, b]
export function bilinear(rgba, W, H, x, y, out) {
  x -= 0.5; y -= 0.5;
  if (x < 0 || y < 0 || x >= W - 1 || y >= H - 1) return false;
  const x0 = x | 0, y0 = y | 0, fx = x - x0, fy = y - y0;
  const i = (y0 * W + x0) * 4, j = i + W * 4;
  for (let c = 0; c < 3; c++) {
    const top = rgba[i + c] * (1 - fx) + rgba[i + 4 + c] * fx;
    const bot = rgba[j + c] * (1 - fx) + rgba[j + 4 + c] * fx;
    out[c] = top * (1 - fy) + bot * fy;
  }
  return true;
}
