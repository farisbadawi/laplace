// Wheel layouts: pocket order going clockwise when viewed from above.

export const LAYOUTS = {
  european: {
    name: 'European (single 0)',
    order: [0, 32, 15, 19, 4, 21, 2, 25, 17, 34, 6, 27, 13, 36, 11, 30, 8, 23, 10, 5, 24, 16, 33, 1, 20, 14, 31, 9, 22, 18, 29, 7, 28, 12, 35, 3, 26],
    neighborOfZero: 32,
  },
  american: {
    name: 'American (0 and 00)',
    order: [0, 28, 9, 26, 30, 11, 7, 20, 32, 17, 5, 22, 34, 15, 3, 24, 36, 13, 1, '00', 27, 10, 25, 29, 12, 8, 19, 31, 18, 6, 21, 33, 16, 4, 23, 35, 14, 2],
    neighborOfZero: 28,
  },
};

const RED = new Set([1, 3, 5, 7, 9, 12, 14, 16, 18, 19, 21, 23, 25, 27, 30, 32, 34, 36]);

export function colorOf(n) {
  if (n === 0 || n === '00') return 'green';
  return RED.has(n) ? 'red' : 'black';
}

export class Wheel {
  constructor(type = 'european') {
    this.setType(type);
  }

  setType(type) {
    const L = LAYOUTS[type];
    if (!L) throw new Error(`unknown wheel type ${type}`);
    this.type = type;
    this.order = L.order;
    this.N = L.order.length;
    this.pocketAngle = (2 * Math.PI) / this.N;
    this.neighborOfZero = L.neighborOfZero;
    this.indexOf = new Map(L.order.map((n, i) => [String(n), i]));
  }

  numberAt(i) {
    return this.order[((i % this.N) + this.N) % this.N];
  }

  index(n) {
    const i = this.indexOf.get(String(n));
    return i === undefined ? -1 : i;
  }

  // Pocket index under a rotor-frame angle. Rotor-frame angle 0 is the centre of pocket 0;
  // `numDir` is +1 if pocket indices increase with angle in our image frame, else -1.
  pocketAtRotorAngle(psi, numDir) {
    const k = Math.round((numDir * psi) / this.pocketAngle);
    return ((k % this.N) + this.N) % this.N;
  }

  rotorAngleOfPocket(i, numDir) {
    return numDir * i * this.pocketAngle;
  }

  // Pocket indices within +-w of pocket i (inclusive), in wheel order.
  neighbors(i, w = 2) {
    const out = [];
    for (let d = -w; d <= w; d++) out.push(((i + d) % this.N + this.N) % this.N);
    return out;
  }

  // Signed distance in pockets from a to b, shortest way round.
  pocketDistance(a, b) {
    let d = (b - a) % this.N;
    if (d > this.N / 2) d -= this.N;
    if (d < -this.N / 2) d += this.N;
    return d;
  }
}

// Angle helpers
export const TAU = Math.PI * 2;
export function wrapPi(a) {
  a = (a + Math.PI) % TAU;
  if (a < 0) a += TAU;
  return a - Math.PI;
}
export function wrap2Pi(a) {
  a %= TAU;
  return a < 0 ? a + TAU : a;
}
