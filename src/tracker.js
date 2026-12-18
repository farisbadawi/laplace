// Frame analyzer: turns each camera frame into two measurements.
//  1. Rotor angle: unwrap the ring of pockets into a 360-degree colour strip and slide it
//     against a reference strip (circular cross-correlation via FFT). The best match tells
//     us how far the rotor has turned since calibration.
//  2. Ball angle: the ball track never moves, so we keep a background picture of it.
//     Anything bright and new on the track is the ball.

import { buildAnnulusLUT, sampleLUT, polarToImage } from './geometry.js';
import { spectra, correlate, circularPeak } from './fft.js';
import { TAU, wrapPi } from './wheel.js';

const NA_R = 512; // rotor angle bins (power of two for the FFT)
const NR_R = 6;
const NA_B = 360; // ball-track angle bins
const NR_B = 10;

export class FrameAnalyzer {
  // calib: { map (plane <-> image), rotor: {x, y, r} (plane coords),
  //          zeroAngle (stator angle of pocket 0 at reference time), W, H }
  constructor(calib) {
    this.c = calib;
    const { map, rotor, W, H } = calib;
    this.d = { x: rotor.x, y: rotor.y };
    this.R = rotor.r;
    this.rotorLUT = buildAnnulusLUT(map, this.d, this.R, 0.6, 0.98, NA_R, NR_R, W, H);
    const off = Math.hypot(rotor.x, rotor.y);
    this.ballRho0 = Math.min(0.88, rotor.r + off + 0.05);
    this.ballLUT = buildAnnulusLUT(map, { x: 0, y: 0 }, 1, this.ballRho0, 1.05, NA_B, NR_B, W, H);
    this.rotorBuf = new Float32Array(NA_R * NR_R * 3);
    this.ballBuf = new Float32Array(NA_B * NR_B * 3);
    this.bg = null;
    this.noise = new Float32Array(NA_B * NR_B).fill(6);
    this.ref = null; // reference rotor strip features
    this.refLuma = null;
    this.phiRef = calib.zeroAngle ?? 0;
    this.lastShift = null;
    this.lastT = null;
    this.rotorRate = 0; // bins per second, for the search prior
    this.frames = 0;
    this.lastBall = null;
  }

  // ---- rotor ----------------------------------------------------------------
  rotorFeatures(buf) {
    // Channels: luma / red-ness / green-ness for an inner band (pockets) and an outer band
    // (numbers). Bands are wide on purpose: a tilted camera bends the ring a little, so fine
    // radial slices would not line up as it turns. Slow brightness changes around the ring
    // (fixed room lighting, which does not turn with the rotor) are filtered out.
    const chans = [];
    const luma = new Float32Array(NA_R * NR_R);
    const counts = this.rotorLUT.counts;
    const bands = [[0, 1, 2], [3, 4, 5]];
    for (const band of bands) {
      const L = new Float64Array(NA_R), Rd = new Float64Array(NA_R), G = new Float64Array(NA_R);
      const valid = new Uint8Array(NA_R);
      for (let a = 0; a < NA_R; a++) {
        let sR = 0, sG = 0, sB = 0, n = 0;
        for (const r of band) {
          const b = a * NR_R + r;
          const c = counts[b];
          if (!c) continue;
          const R = buf[3 * b], Gc = buf[3 * b + 1], B = buf[3 * b + 2];
          luma[b] = 0.299 * R + 0.587 * Gc + 0.114 * B;
          sR += R * c; sG += Gc * c; sB += B * c; n += c;
        }
        if (!n) continue;
        valid[a] = 1;
        sR /= n; sG /= n; sB /= n;
        L[a] = 0.299 * sR + 0.587 * sG + 0.114 * sB;
        Rd[a] = sR - sG;
        G[a] = sG - 0.5 * (sR + sB);
      }
      for (const ch of [L, Rd, G]) chans.push(normalize(highpass(ch, valid, 41), valid));
    }
    return { chans, luma };
  }

  // Perspective fix from a single frame. The pockets are equally spaced, so the ring has a
  // "comb" pattern that repeats exactly N times per turn (frets, number plates). A tilted
  // camera squashes the far side and stretches the near side, which shows up as the comb's
  // phase drifting around the ring. Measuring that drift tells us the true angle of every
  // point on the ring, with no lens or focal-length information needed.
  combCorrection(rgba) {
    const N = this.c.N || 37;
    const NA = 1024, NR = 6;
    const { map, W, H } = this.c;
    const lut = buildAnnulusLUT(map, this.d, this.R, 0.6, 0.98, NA, NR, W, H);
    const buf = sampleLUT(lut, rgba, new Float32Array(NA * NR * 3));
    const per = NA / N;
    const win = 2 * Math.round(per) + 1;
    const totRe = new Float64Array(NA), totIm = new Float64Array(NA);
    let bandsUsed = 0;
    for (const band of [[0, 1, 2], [3, 4, 5]]) {
      // band colour per angle
      const col = new Float64Array(NA * 3), valid = new Uint8Array(NA);
      for (let a = 0; a < NA; a++) {
        let r = 0, g = 0, bl = 0, n = 0;
        for (const rr of band) {
          const b = a * NR + rr, c = lut.counts[b];
          if (!c) continue;
          r += buf[3 * b] * c; g += buf[3 * b + 1] * c; bl += buf[3 * b + 2] * c;
          n += c;
        }
        if (n) { col[3 * a] = r / n; col[3 * a + 1] = g / n; col[3 * a + 2] = bl / n; valid[a] = 1; }
      }
      // edge strength: every pocket boundary is a colour change, so this is a clean
      // N-per-turn pulse train (unlike brightness, where red/black alternation leaks in)
      const s = new Float64Array(NA);
      for (let a = 0; a < NA; a++) {
        const p = (a + 1) % NA, q = (a - 1 + NA) % NA;
        if (!valid[p] || !valid[q]) continue;
        const dr = col[3 * p] - col[3 * q], dg = col[3 * p + 1] - col[3 * q + 1], db = col[3 * p + 2] - col[3 * q + 2];
        s[a] = Math.sqrt(dr * dr + dg * dg + db * db);
      }
      const hp = highpass(s, valid, win);
      const zr = new Float64Array(NA), zi = new Float64Array(NA);
      for (let a = 0; a < NA; a++) {
        const th = ((a + 0.5) / NA) * TAU * N;
        zr[a] = hp[a] * Math.cos(th);
        zi[a] = -hp[a] * Math.sin(th);
      }
      const sr = boxCircular(zr, win), si = boxCircular(zi, win);
      let mr = 0, mi = 0;
      for (let a = 0; a < NA; a++) { mr += sr[a]; mi += si[a]; }
      const m = Math.hypot(mr, mi);
      if (m < 1e-9) continue;
      // align this band's average phase to zero, weight by its strength
      const cr = mr / m, ci = -mi / m;
      for (let a = 0; a < NA; a++) {
        totRe[a] += sr[a] * cr - si[a] * ci;
        totIm[a] += sr[a] * ci + si[a] * cr;
      }
      bandsUsed++;
    }
    if (!bandsUsed) return null;
    const psi = new Float64Array(NA), amp = new Float64Array(NA);
    for (let a = 0; a < NA; a++) { psi[a] = Math.atan2(totIm[a], totRe[a]); amp[a] = Math.hypot(totRe[a], totIm[a]); }
    for (let a = 1; a < NA; a++) psi[a] = psi[a - 1] + wrapPi(psi[a] - psi[a - 1]);
    const winding = psi[NA - 1] + wrapPi(psi[0] - psi[NA - 1]) - psi[0];
    this.combDiag = { winding };
    if (Math.abs(winding) > Math.PI) return null;
    // smooth with a few harmonics, weighted by comb strength
    const K = 3, P = 2 * K + 1;
    const A = Array.from({ length: P }, () => new Array(P).fill(0)), B = new Array(P).fill(0);
    let wsum = 0;
    for (let a = 0; a < NA; a++) {
      const x = ((a + 0.5) / NA) * TAU, w = amp[a];
      const row = [1];
      for (let k = 1; k <= K; k++) row.push(Math.cos(k * x), Math.sin(k * x));
      for (let i = 0; i < P; i++) {
        B[i] += w * row[i] * psi[a];
        for (let j = 0; j < P; j++) A[i][j] += w * row[i] * row[j];
      }
      wsum += w;
    }
    for (let i = 1; i < P; i++) A[i][i] += 1e-6 * wsum;
    const coef = solveSmall(A, B);
    if (!coef) return null;
    let res = 0;
    for (let a = 0; a < NA; a++) {
      const x = ((a + 0.5) / NA) * TAU;
      let v = coef[0];
      for (let k = 1; k <= K; k++) v += coef[2 * k - 1] * Math.cos(k * x) + coef[2 * k] * Math.sin(k * x);
      res += amp[a] * (psi[a] - v) ** 2;
    }
    const rms = Math.sqrt(res / wsum);
    const c = coef.slice(1).map((v) => v / N);
    const fn = (x) => {
      let v = 0;
      for (let k = 1; k <= K; k++) v += c[2 * k - 2] * Math.cos(k * x) + c[2 * k - 1] * Math.sin(k * x);
      return v;
    };
    const maxDeg = (Math.max(...Array.from({ length: 72 }, (_, i) => Math.abs(fn((i / 72) * TAU)))) * 180) / Math.PI;
    Object.assign(this.combDiag, { rms, maxDeg });
    // a correction bigger than ~25 degrees means we read noise, not a comb
    if (rms > 1.2 || maxDeg > 25) return null;
    return { fn, coef: c, rms, maxDeg };
  }

  setReference(rgba) {
    this.rotorCorr = this.c.noCorrection ? null : this.combCorrection(rgba);
    if (this.rotorCorr) {
      const fn = this.rotorCorr.fn;
      const { map, W, H } = this.c;
      this.rotorLUT = buildAnnulusLUT(map, this.d, this.R, 0.6, 0.98, NA_R, NR_R, W, H, (a) => a + fn(a));
      this.phiRef = (this.c.zeroAngle ?? 0) + fn(this.c.zeroAngle ?? 0);
    }
    sampleLUT(this.rotorLUT, rgba, this.rotorBuf);
    const { chans, luma } = this.rotorFeatures(this.rotorBuf);
    this.ref = spectra(chans);
    this.refAuto = chans.reduce((s, ch) => s + ch.reduce((a, v) => a + v * v, 0), 0);
    this.refLuma = luma;
    this.lastShift = 0;
  }

  measureRotor(rgba, t) {
    if (!this.ref) this.setReference(rgba);
    sampleLUT(this.rotorLUT, rgba, this.rotorBuf);
    const { chans, luma } = this.rotorFeatures(this.rotorBuf);
    // weight green-ness channels more: the single green pocket breaks the red/black symmetry
    const weights = chans.map((_, i) => (i % 3 === 2 ? 2.0 : 1.0));
    const c = correlate(this.ref, chans, weights);
    const norm = this.refAuto * 1.33 || 1;
    for (let i = 0; i < c.length; i++) c[i] /= norm;
    let prior = null;
    if (this.lastShift !== null && this.lastT !== null) {
      prior = this.lastShift + this.rotorRate * (t - this.lastT);
      prior = ((prior % NA_R) + NA_R) % NA_R;
    }
    // Best match anywhere on the ring. Red/black alternation makes a weaker lookalike every
    // 2 pockets, so the "where it should be by now" guess only breaks near-ties: trusting it
    // more would lock onto a lookalike after dropped frames, before the speed is known.
    const glob = circularPeak(c);
    let pk = glob;
    if (prior !== null) {
      const near = circularPeak(c, prior, 0.0012);
      if (near.value >= glob.value - 0.03) pk = near;
    }
    const conf = pk.value;
    let shift = pk.k;
    if (this.lastShift !== null && this.lastT !== null && conf > 0.2) {
      let ds = shift - this.lastShift;
      ds -= NA_R * Math.round(ds / NA_R);
      const dt = Math.max(1e-3, t - this.lastT);
      this.rotorRate = 0.7 * this.rotorRate + 0.3 * (ds / dt);
    }
    if (conf > 0.2) { this.lastShift = shift; this.lastT = t; }
    const phi = this.phiRef + (shift / NA_R) * TAU; // stator angle of pocket 0
    this.lastLuma = luma;
    this.lastRotorShift = shift;
    return { phi, conf, shift };
  }

  // Bright spot sitting in a pocket, in rotor-frame angle (rad, 0 = pocket 0 centre).
  // Compares each rotor spot with how it looked in the reference frame. Room lighting does
  // not turn with the rotor, so we compare brightness as a ratio (lighting multiplies) and
  // then strip slow changes around the ring: only a small sharp bright spot survives.
  ballInPocket() {
    if (!this.refLuma || !this.lastLuma) return null;
    const k = Math.round(this.lastRotorShift);
    const prof = new Float64Array(NA_R), valid = new Uint8Array(NA_R);
    for (let a = 0; a < NA_R; a++) {
      const ar = (((a - k) % NA_R) + NA_R) % NA_R; // same rotor spot in the reference
      let m = -Infinity;
      for (let r = 0; r < 3; r++) {
        const cur = this.lastLuma[a * NR_R + r], ref = this.refLuma[ar * NR_R + r];
        if (!cur || !ref) continue;
        const v = Math.log(cur + 8) - Math.log(ref + 8);
        if (v > m) m = v;
      }
      if (m > -Infinity) { prof[a] = m; valid[a] = 1; }
    }
    const hp = highpass(prof, valid, Math.round((NA_R / (this.c.N || 37)) * 3) | 1);
    const vals = [];
    for (let a = 0; a < NA_R; a++) if (valid[a]) vals.push(hp[a]);
    if (vals.length < 50) return null;
    vals.sort((x, y) => x - y);
    const med = vals[vals.length >> 1];
    const iqr = vals[Math.floor(vals.length * 0.75)] - vals[Math.floor(vals.length * 0.25)];
    const sc = iqr / 1.35 + 0.02;
    let best = -Infinity, bestA = 0;
    for (let a = 0; a < NA_R; a++) {
      if (!valid[a]) continue;
      const v = (hp[a] - med) / sc;
      if (v > best) { best = v; bestA = a; }
    }
    const statorAngle = ((bestA + 0.5) / NA_R) * TAU;
    const rotorAngleAtSpot = statorAngle - this.phiRef - (this.lastRotorShift / NA_R) * TAU;
    return { strength: best, psi: wrapPi(rotorAngleAtSpot), statorAngle };
  }

  // ---- ball -----------------------------------------------------------------
  measureBall(rgba, t, predicted = null) {
    sampleLUT(this.ballLUT, rgba, this.ballBuf);
    const n = NA_B * NR_B;
    const L = new Float32Array(n);
    const counts = this.ballLUT.counts;
    for (let b = 0; b < n; b++) {
      L[b] = counts[b] ? 0.299 * this.ballBuf[3 * b] + 0.587 * this.ballBuf[3 * b + 1] + 0.114 * this.ballBuf[3 * b + 2] : -1;
    }
    this.frames++;
    if (!this.bg) {
      this.bg = Float32Array.from(L);
      return { found: false };
    }
    // global brightness shift (lighting flicker, auto exposure)
    const diffs = [];
    for (let b = 0; b < n; b += 7) if (L[b] >= 0) diffs.push(L[b] - this.bg[b]);
    diffs.sort((x, y) => x - y);
    const shift = diffs.length ? diffs[diffs.length >> 1] : 0;

    const S = new Float32Array(n);
    let changed = 0, validBins = 0;
    for (let b = 0; b < n; b++) {
      if (L[b] < 0) continue;
      validBins++;
      const dv = L[b] - this.bg[b] - shift;
      S[b] = dv / (this.noise[b] + 3);
      if (Math.abs(dv) > 40) changed++;
    }
    // camera bumped or lights changed: relearn the background
    if (validBins && changed / validBins > 0.35) {
      this.bg.set(L);
      return { found: false, reset: true };
    }
    // angular profile: strongest radial bin per angle
    const P = new Float32Array(NA_B), Rb = new Int8Array(NA_B);
    for (let a = 0; a < NA_B; a++) {
      let m = 0, mr = 0;
      for (let r = 0; r < NR_B; r++) {
        const v = S[a * NR_B + r];
        if (v > m) { m = v; mr = r; }
      }
      P[a] = m; Rb[a] = mr;
    }
    // candidate peaks
    let bestA = -1, bestScore = -Infinity;
    const TH = 4.0;
    for (let a = 0; a < NA_B; a++) {
      const v = P[a];
      if (v < TH) continue;
      if (v < P[(a + 1) % NA_B] || v < P[(a - 1 + NA_B) % NA_B]) continue;
      let score = v;
      if (predicted) {
        const th = ((a + 0.5) / NA_B) * TAU;
        const e = Math.abs(wrapPi(th - predicted.angle));
        score -= (e / predicted.gate) ** 2 * 3;
        if (e > predicted.gate) score -= 50;
      }
      if (score > bestScore) { bestScore = score; bestA = a; }
    }
    let result = { found: false, peak: P.reduce((m, v) => Math.max(m, v), 0) };
    if (bestA >= 0 && bestScore > TH - 3) {
      // centroid over neighbouring bins
      let sw = 0, sa = 0, sr = 0, width = 0;
      for (let d = -4; d <= 4; d++) {
        const a = (bestA + d + NA_B) % NA_B;
        const w = Math.max(0, P[a] - TH * 0.5);
        if (w > 0) width++;
        sw += w; sa += w * d;
        sr += w * Rb[a];
      }
      const aC = bestA + (sw ? sa / sw : 0) + 0.5;
      const rC = (sw ? sr / sw : Rb[bestA]) + 0.5;
      const angle = (((aC / NA_B) * TAU) % TAU + TAU) % TAU;
      const rho = this.ballRho0 + (rC / NR_B) * (1.05 - this.ballRho0);
      result = { found: true, angle, rho, strength: P[bestA], width };
    }
    // update background away from the ball
    const exclude = result.found ? Math.round((result.angle / TAU) * NA_B) : -1000;
    for (let a = 0; a < NA_B; a++) {
      let da = Math.abs(a - exclude);
      da = Math.min(da, NA_B - da);
      if (da < 8) continue;
      for (let r = 0; r < NR_B; r++) {
        const b = a * NR_B + r;
        if (L[b] < 0) continue;
        const dv = L[b] - this.bg[b] - shift;
        const rate = Math.abs(dv) / (this.noise[b] + 3) > TH ? 0.01 : 0.06;
        this.bg[b] += rate * (dv + shift);
        this.noise[b] += 0.03 * (Math.abs(dv) - this.noise[b]);
        if (this.noise[b] < 1.5) this.noise[b] = 1.5;
      }
    }
    this.lastBall = result;
    return result;
  }

  // Image position of a track-frame polar point (for overlays)
  imagePoint(angle, rho) {
    return polarToImage(this.c.map, { x: 0, y: 0 }, 1, angle, rho);
  }
}

function boxCircular(x, w) {
  const N = x.length, h = w >> 1, out = new Float64Array(N);
  let s = 0;
  for (let k = -h; k <= h; k++) s += x[(k + N) % N];
  for (let a = 0; a < N; a++) {
    out[a] = s / w;
    s += x[(a + h + 1) % N] - x[(a - h + N) % N];
  }
  return out;
}

function solveSmall(A, b) {
  const n = b.length;
  const M = A.map((r, i) => [...r, b[i]]);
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
  return M.map((r, i) => r[n] / r[i]);
}

// subtract a circular moving average (window w bins) to remove slow lighting gradients
function highpass(ch, valid, w) {
  const N = ch.length, h = w >> 1;
  const out = new Float64Array(N);
  let s = 0, n = 0;
  for (let k = -h; k <= h; k++) { const i = (k + N) % N; if (valid[i]) { s += ch[i]; n++; } }
  for (let a = 0; a < N; a++) {
    out[a] = valid[a] && n ? ch[a] - s / n : 0;
    const add = (a + h + 1) % N, rem = (a - h + N) % N;
    if (valid[add]) { s += ch[add]; n++; }
    if (valid[rem]) { s -= ch[rem]; n--; }
  }
  return out;
}

function normalize(ch, valid) {
  let s = 0, n = 0;
  for (let i = 0; i < ch.length; i++) if (valid[i]) { s += ch[i]; n++; }
  const m = n ? s / n : 0;
  let v = 0;
  for (let i = 0; i < ch.length; i++) if (valid[i]) v += (ch[i] - m) ** 2;
  const sd = Math.sqrt(v / Math.max(1, n)) || 1;
  const out = new Float64Array(ch.length);
  for (let i = 0; i < ch.length; i++) out[i] = valid[i] ? (ch[i] - m) / sd : 0;
  return out;
}

export const TRACKER_CONST = { NA_R, NR_R, NA_B, NR_B };
