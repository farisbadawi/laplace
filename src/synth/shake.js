// Hand-held camera model for the simulator: the camera wobbles (yaw, pitch) and twists
// (roll) like a phone held in the hand, and the frame is warped to match.

export class HandShake {
  constructor({ W, H, fovX = 0.9, amount = 1, seed = 1 }) {
    this.W = W; this.H = H; this.amount = amount;
    this.F = W / 2 / Math.tan(fovX / 2);
    let s = seed >>> 0;
    const rnd = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296) * Math.PI * 2;
    this.ph = Array.from({ length: 12 }, rnd);
  }

  // camera angles at time t (radians)
  angles(t) {
    const p = this.ph, A = 0.012 * this.amount, w = (f, i) => Math.sin(2 * Math.PI * f * t + p[i]);
    return {
      yaw: A * (0.6 * w(0.7, 0) + 0.3 * w(1.9, 1) + 0.1 * w(4.3, 2)) + 0.02 * this.amount * w(0.07, 3),
      pitch: A * (0.6 * w(0.6, 4) + 0.3 * w(2.3, 5) + 0.1 * w(3.7, 6)) + 0.015 * this.amount * w(0.05, 7),
      roll: 0.02 * this.amount * (0.7 * w(0.4, 8) + 0.3 * w(1.3, 9)) + 0.03 * this.amount * w(0.06, 10),
    };
  }

  // warp src (RGBA) into dst for the camera pose at time t
  warp(src, dst, t) {
    const { W, H, F } = this;
    const { yaw, pitch, roll } = this.angles(t);
    const cy = Math.cos(yaw), sy = Math.sin(yaw), cp = Math.cos(pitch), sp = Math.sin(pitch), cr = Math.cos(roll), sr = Math.sin(roll);
    // R = Rz(roll) * Rx(pitch) * Ry(yaw); we need K R^T K^-1 (output pixel -> source pixel)
    const R = [
      [cr * cy - sr * sp * sy, -sr * cp, cr * sy + sr * sp * cy],
      [sr * cy + cr * sp * sy, cr * cp, sr * sy - cr * sp * cy],
      [-cp * sy, sp, cp * cy],
    ];
    const cx = W / 2, cyy = H / 2;
    const out32 = new Uint32Array(dst.buffer, dst.byteOffset, W * H), in32 = new Uint32Array(src.buffer, src.byteOffset, W * H);
    for (let y = 0; y < H; y++) {
      const v = (y + 0.5 - cyy) / F;
      for (let x = 0; x < W; x++) {
        const u = (x + 0.5 - cx) / F;
        // R^T * (u, v, 1)
        const X = R[0][0] * u + R[1][0] * v + R[2][0];
        const Y = R[0][1] * u + R[1][1] * v + R[2][1];
        const Z = R[0][2] * u + R[1][2] * v + R[2][2];
        const sx = Math.floor((X / Z) * F + cx), syy = Math.floor((Y / Z) * F + cyy);
        out32[y * W + x] = sx >= 0 && syy >= 0 && sx < W && syy < H ? in32[syy * W + sx] : 0xff202020;
      }
    }
  }
}
