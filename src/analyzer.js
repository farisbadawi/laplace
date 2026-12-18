// Per-frame measurements, taken in wheel coordinates supplied by the automatic lock
// (wheelfind.js). Because the lock is refreshed every frame, these stay steady even when
// the camera is hand-held.
//
//  rotor angle  unroll the pocket ring into a colour strip, slide it against a reference
//               strip (FFT cross-correlation)
//  camera roll  the stator (everything that does not spin) is also unrolled and matched to
//               its own reference, so twisting the phone does not look like wheel motion
//  ball         brighter-than-background spot on the stator, in roll-corrected coordinates
//  result       bright spot riding with the rotor inside the pocket ring

import { bilinear } from './geometry.js';
import { TAU, wrapPi } from './wheel.js';

const NA_R = 512;
const NA_S = 360, NR_S = 24, S_R0 = 1.05, S_R1 = 2.1;

const COS_R = new Float64Array(NA_R), SIN_R = new Float64Array(NA_R);
for (let a = 0; a < NA_R; a++) { COS_R[a] = Math.cos(((a + 0.5) / NA_R) * TAU); SIN_R[a] = Math.sin(((a + 0.5) / NA_R) * TAU); }
const COS_S = new Float64Array(NA_S), SIN_S = new Float64Array(NA_S);
for (let a = 0; a < NA_S; a++) { COS_S[a] = Math.cos(((a + 0.5) / NA_S) * TAU); SIN_S[a] = Math.sin(((a + 0.5) / NA_S) * TAU); }

export class Analyzer {
  constructor() {
    this.statL = new Float32Array(NA_S * NR_S);
    this.aligned = new Float32Array(NA_S * NR_S);
    this.reset();
  }

  // forget references (new wheel lock)
  reset() {
    this.lastPhi = null; this.lastT = null; this.rotorRate = 0; this.steady = 0; this.phiImg = 0;
    this.bg = null; this.noise = new Float32Array(NA_S * NR_S).fill(4);
    this.statRef = null; this.alphaBins = 0; this.alphaConf = 0;
    this.lastBallBin = -1; this.pkRef = null; this.candHist = [];
    // rotor extent: until tested, assume the rotor may reach 1.2 lock radii
    this.extSnap = null; this.extRot = new Uint16Array(NR_S); this.extStat = new Uint16Array(NR_S); this.extTests = 0;
    this.ballR0 = Math.ceil(((1.2 - S_R0) / (S_R1 - S_R0)) * NR_S); this.alignShift = 0;
  }

  // ---- rotor ----------------------------------------------------------------
  // Rotor angle without any reference picture. The lock already knows exactly where the
  // pocket boundaries are this frame (the phase of the pocket comb): that gives the angle
  // to a fraction of a pocket. Which pocket is which comes from the one thing on the ring
  // that is unique and survives motion blur: the green 0.
  measureRotor(G, rgba, W, H, t) {
    const N = G.N, pw = TAU / N, tmp = [0, 0, 0];
    const theta0 = -G.phase / N;
    const green = new Float64Array(N), red = new Float64Array(N);
    for (let k = 0; k < N; k++) {
      let r = 0, g = 0, b = 0, n = 0;
      for (const f of [-0.2, 0, 0.2]) {
        const th = theta0 + (k + 0.5 + f) * pw, c = Math.cos(th), sn = Math.sin(th);
        for (const rho of G.colourRadii) {
          const p = G.map.toImage(rho * c, rho * sn);
          if (bilinear(rgba, W, H, p.x, p.y, tmp)) { r += tmp[0]; g += tmp[1]; b += tmp[2]; n++; }
        }
      }
      green[k] = n ? (g - Math.max(r, b)) / n : -999;
      red[k] = n ? (r - g - Math.abs(g - b)) / n : 0;
    }
    // where we expect pocket 0 by now
    let pred = null;
    if (this.lastPhi !== null) pred = this.lastPhi + this.rotorRate * (t - this.lastT);
    else pred = G.zeroAngle;
    const order = Array.from(green.keys()).sort((a, b) => green[b] - green[a]);
    const angOf = (k) => theta0 + (k + 0.5) * pw;
    const off = (k) => Math.abs(wrapPi(angOf(k) - pred));
    let z = order[0];
    if (N === 38) {
      // American wheel: two greens. 0 sits between two black pockets, 00 between two red
      // ones, so which is which can be read off directly, every frame.
      const a = order[0], b = order[1];
      const nb = (k) => red[(k + 1) % N] + red[(k - 1 + N) % N];
      const opposite = Math.abs(Math.abs(a - b) - N / 2) <= 2;
      if (opposite && Math.abs(nb(a) - nb(b)) > 12) z = nb(a) < nb(b) ? a : b;
      else z = off(b) < off(a) ? b : a; // unclear this frame (blur): stay with the one we were following
    } else {
      // if two candidates are close in greenness (blur), prefer the expected one
      for (const k of order.slice(1, 3)) {
        if (green[k] > green[order[0]] - 6 && off(k) < off(z) - 0.5 * pw) z = k;
      }
    }
    const third = green[order[N === 38 ? 2 : 1]];
    let conf = Math.max(0, Math.min(1, (green[z] - third) / 25));
    const phiImg = angOf(z);
    // A jump far from the expected position, with a steady history, is usually a misread.
    // But the rotor really can change (a dealer flicks it the other way), so after a few
    // frames in a row of "misreads" that agree with each other, believe them.
    if (this.steady >= 6 && off(z) > 1.6 * pw && conf > 0.2) {
      this.rejects = (this.rejects || 0) + 1;
      if (this.rejects <= 4) conf = 0.1;
      else { this.steady = 0; this.rejects = 0; this.lastPhi = null; }
    } else this.rejects = 0;
    if (conf > 0.2) {
      if (this.lastPhi !== null && t > this.lastT) {
        const rate = wrapPi(phiImg - this.lastPhi) / (t - this.lastT);
        this.rotorRate = this.steady ? 0.7 * this.rotorRate + 0.3 * rate : rate;
        this.steady++;
      }
      this.lastPhi = phiImg; this.lastT = t;
    }
    this.phiImg = phiImg;
    return { phi: phiImg - this.alpha, phiImg, conf };
  }

  get alpha() { return (this.alphaBins / NA_S) * TAU; }

  // Where did the ball land? While the ball is still on the rim we keep a template of the
  // pocket ring's "compact bright blob" response in rotor coordinates (it rides with the
  // rotor). After the drop, a new blob that is not in the template, and stays put relative
  // to the rotor, is the ball. learn = true updates the template; false looks for the ball.
  pocketScan(G, rgba, W, H, learn) {
    const NR = 8, n = NA_R * NR, Hm = G.map.H, tmp = [0, 0, 0];
    const L = this.pkL || (this.pkL = new Float32Array(n));
    const T = this.pkT || (this.pkT = new Float32Array(n));
    for (let r = 0; r < NR; r++) {
      const rho = G.rin + ((r + 0.5) / NR) * (1 - G.rin);
      for (let a = 0; a < NA_R; a++) {
        const x = rho * COS_R[a], y = rho * SIN_R[a];
        const w = Hm[2][0] * x + Hm[2][1] * y + Hm[2][2];
        const px = (Hm[0][0] * x + Hm[0][1] * y + Hm[0][2]) / w, py = (Hm[1][0] * x + Hm[1][1] * y + Hm[1][2]) / w;
        L[a * NR + r] = bilinear(rgba, W, H, px, py, tmp) ? 0.299 * tmp[0] + 0.587 * tmp[1] + 0.114 * tmp[2] : -1;
      }
    }
    // Compare each spot with the same spot exactly one pocket to either side. Pockets all
    // look alike (frets, shading), so that structure cancels and only the ball is left.
    const K = Math.round(NA_R / G.N);
    for (let a = 0; a < NA_R; a++) {
      const am = ((a - K + NA_R) % NA_R) * NR, ap = ((a + K) % NA_R) * NR, a0 = a * NR;
      for (let r = 0; r < NR; r++) {
        const v = L[a0 + r], la = L[am + r], lb = L[ap + r];
        T[a0 + r] = v < 0 || la < 0 || lb < 0 ? -1 : Math.max(0, v - Math.max(la, lb));
      }
    }
    const k = Math.round((this.phiImg / TAU) * NA_R);
    if (!this.pkRef) this.pkRef = new Float32Array(n).fill(-1);
    const ref = this.pkRef;
    if (learn) {
      for (let a = 0; a < NA_R; a++) {
        const ar = ((((a - k) % NA_R) + NA_R) % NA_R) * NR, a0 = a * NR;
        for (let r = 0; r < NR; r++) {
          const v = T[a0 + r];
          if (v < 0) continue;
          const q = ref[ar + r];
          ref[ar + r] = q < 0 ? v : q + (v > q ? 0.2 : 0.04) * (v - q);
        }
      }
      return null;
    }
    const prof = new Float64Array(NA_R);
    const vals = [];
    for (let a = 0; a < NA_R; a++) {
      let m = 0;
      for (let r = 0; r < NR; r++) {
        const v = T[a * NR + r];
        if (v <= 0) continue;
        let top = 0;
        for (let da = -3; da <= 3; da++) {
          const ar = ((((a - k + da) % NA_R) + NA_R) % NA_R) * NR;
          for (let rr = Math.max(0, r - 1); rr <= Math.min(NR - 1, r + 1); rr++) if (ref[ar + rr] > top) top = ref[ar + rr];
        }
        if (v - top > m) m = v - top;
      }
      prof[a] = m;
      vals.push(m);
    }
    vals.sort((x, y) => x - y);
    const sc = vals[Math.floor(vals.length * 0.9)] + 4; // typical leftover response
    let best = 0, bestA = 0;
    for (let a = 0; a < NA_R; a++) if (prof[a] > best) { best = prof[a]; bestA = a; }
    // centroid of the blob for a steadier angle
    let sw = 0, sa = 0;
    for (let d = -6; d <= 6; d++) { const w = prof[(bestA + d + NA_R) % NA_R]; sw += w; sa += w * d; }
    const angImg = ((bestA + (sw ? sa / sw : 0) + 0.5) / NA_R) * TAU;
    return { strength: best / sc, psi: wrapPi(angImg - this.phiImg) };
  }

  // ---- stator: camera roll and ball ------------------------------------------
  sampleStator(G, rgba, W, H) {
    const Hm = G.map.H, L = this.statL, tmp = [0, 0, 0];
    for (let r = 0; r < NR_S; r++) {
      const rho = S_R0 + ((r + 0.5) / NR_S) * (S_R1 - S_R0);
      for (let a = 0; a < NA_S; a++) {
        const x = rho * COS_S[a], y = rho * SIN_S[a];
        const w = Hm[2][0] * x + Hm[2][1] * y + Hm[2][2];
        const px = (Hm[0][0] * x + Hm[0][1] * y + Hm[0][2]) / w, py = (Hm[1][0] * x + Hm[1][1] * y + Hm[1][2]) / w;
        L[a * NR_S + r] = bilinear(rgba, W, H, px, py, tmp) ? 0.299 * tmp[0] + 0.587 * tmp[1] + 0.114 * tmp[2] : -1;
      }
    }
  }

  // How far the stator has turned in the picture since the reference (camera roll), in bins.
  measureRoll() {
    const L = this.statL;
    const chans = [];
    for (let g = 0; g < 3; g++) {
      const ch = new Float64Array(NA_S), valid = new Uint8Array(NA_S);
      for (let a = 0; a < NA_S; a++) {
        let s = 0, n = 0;
        for (let r = g * 8; r < g * 8 + 8; r++) { const v = L[a * NR_S + r]; if (v >= 0) { s += v; n++; } }
        if (n >= 3) { ch[a] = s / n; valid[a] = 1; }
      }
      // the ball is not part of the stator: leave its neighbourhood out of the match
      if (this.lastBallBin >= 0) for (let d = -7; d <= 7; d++) valid[(((this.lastBallBin + d) % NA_S) + NA_S) % NA_S] = 0;
      // sharp features (deflectors, joints, glints) pin the roll; soft lighting does not
      chans.push(normalize(highpass(ch, valid, 31), valid));
    }
    if (!this.statRef) { this.statRef = chans; this.alphaBins = 0; this.alphaConf = 1; return; }
    const c0 = Math.round(this.alphaBins);
    let best = -Infinity, bs = c0;
    const vals = [];
    for (let s = c0 - 6; s <= c0 + 6; s++) {
      let acc = 0;
      for (let g = 0; g < 3; g++) {
        const ref = this.statRef[g], cur = chans[g];
        for (let a = 0; a < NA_S; a++) acc += ref[a] * cur[(((a + s) % NA_S) + NA_S) % NA_S];
      }
      acc /= 3 * NA_S;
      vals.push(acc);
      if (acc > best) { best = acc; bs = s; }
    }
    this.alphaConf = best;
    if (best < 0.4) return; // featureless or changed stator: keep the last roll
    const i = bs - (c0 - 6);
    let sub = 0;
    if (i > 0 && i < vals.length - 1) {
      const den = vals[i - 1] - 2 * vals[i] + vals[i + 1];
      if (den < 0) sub = Math.max(-0.5, Math.min(0.5, (0.5 * (vals[i - 1] - vals[i + 1])) / den));
    }
    // small disagreements are mostly noise (follow slowly); real hand roll shows up as a
    // consistent push (follow fast)
    const d = bs + sub - this.alphaBins;
    this.alphaBins += (Math.abs(d) < 0.6 ? 0.12 : 0.6) * d;
    if (best > 0.6) {
      const sh = Math.round(this.alphaBins);
      for (let g = 0; g < 3; g++) {
        const ref = this.statRef[g], cur = chans[g];
        for (let a = 0; a < NA_S; a++) ref[a] = 0.98 * ref[a] + 0.02 * cur[(((a + sh) % NA_S) + NA_S) % NA_S];
      }
    }
  }

  // hint: { angle, gate } in stator coordinates, or null
  //
  // The ball is thin across the track: a dot when slow, a streak along the track when fast.
  // For every bin we ask "is this brighter than the strip a little further in AND a little
  // further out?". Edges and lighting gradients fail that by construction. (We do not ask
  // the same along the track: a real rim often has a bright highlight running along it at
  // exactly the ball's radius, and the ball must still be seen riding on it.) Fixed thin
  // things (that highlight, rings, deflectors, glints) are removed with a background that
  // only admits what stays put, compared with a little slack so a jittery hand-held lock
  // does not turn them into a ball.
  // Roll-corrected copy of the stator strip (whole bins; the fraction is put back later)
  alignStator() {
    const L = this.aligned, raw = this.statL;
    const sh = Math.round(this.alphaBins);
    for (let a = 0; a < NA_S; a++) {
      const src = ((((a + sh) % NA_S) + NA_S) % NA_S) * NR_S, dst = a * NR_S;
      for (let r = 0; r < NR_S; r++) L[dst + r] = raw[src + r];
    }
    this.alignShift = sh;
  }

  // Where does the rotor really end? The lock's ring ends where the pocket comb ends, but on
  // some wheels the number ring carries on beyond that. Rule: whatever turns with the rotor
  // is rotor. Compare each radius now with a moment ago: does its pattern match better
  // shifted by the rotor's turn, or not shifted at all? The ball is only looked for beyond
  // the last radius that turns.
  scanExtent(t, phi) {
    const L = this.aligned;
    if (!this.extSnap) { this.extSnap = { t, phi, L: Float32Array.from(L) }; return; }
    const dphi = wrapPi(phi - this.extSnap.phi);
    if (t - this.extSnap.t > 1.5) { this.extSnap = null; return; }
    if (Math.abs(dphi) < 0.14) return;
    const old = this.extSnap.L;
    this.extSnap = null;
    if (Math.abs(dphi) > 1.2) return;
    const d = Math.round((dphi / TAU) * NA_S);
    const a = new Float64Array(NA_S), b = new Float64Array(NA_S), va = new Uint8Array(NA_S), vb = new Uint8Array(NA_S);
    for (let r = 0; r < NR_S; r++) {
      for (let i = 0; i < NA_S; i++) {
        const x = old[i * NR_S + r], y = L[i * NR_S + r];
        va[i] = x >= 0 ? 1 : 0; vb[i] = y >= 0 ? 1 : 0;
        a[i] = x; b[i] = y;
      }
      const A = normalize(highpass(a, va, 31), va), B = normalize(highpass(b, vb, 31), vb);
      let c0 = 0, cr = 0;
      for (let i = 0; i < NA_S; i++) {
        c0 += A[i] * B[i];
        cr += A[i] * B[(((i + d) % NA_S) + NA_S) % NA_S];
      }
      c0 /= NA_S; cr /= NA_S;
      if (cr > 0.35 && cr > c0 + 0.15) this.extRot[r]++;
      else if (c0 > 0.35 && c0 > cr + 0.15) this.extStat[r]++;
    }
    this.extTests++;
    if (this.extTests >= 2) {
      let ext = -1;
      for (let r = 0; r < NR_S; r++) {
        if (this.extRot[r] > this.extStat[r]) ext = r;
        else if (this.extStat[r] > this.extRot[r]) break;
      }
      this.ballR0 = Math.min(NR_S - 6, ext + 2);
    }
  }

  measureBall(hint) {
    const n = NA_S * NR_S, L = this.aligned;
    const sh = this.alignShift;
    const T = this.blob || (this.blob = new Float32Array(n));
    const KR = 2;
    for (let a = 0; a < NA_S; a++) {
      const a0 = a * NR_S;
      for (let r = 0; r < NR_S; r++) {
        if (r < this.ballR0) { T[a0 + r] = 0; continue; } // still rotor here
        const v = L[a0 + r];
        const lc = L[a0 + Math.max(0, r - KR)], ld = L[a0 + Math.min(NR_S - 1, r + KR)];
        if (v < 0 || lc < 0 || ld < 0) { T[a0 + r] = -1; continue; }
        const t = v - Math.max(lc, ld);
        T[a0 + r] = t > 0 ? t : 0;
      }
    }
    // Neighbourhood maximum of the blob response (slack for a jittery lock)
    const M = this.blobMax0 || (this.blobMax0 = new Float32Array(n));
    for (let a = 0; a < NA_S; a++) {
      for (let r = 0; r < NR_S; r++) {
        let top = 0;
        for (let da = -2; da <= 2; da++) {
          const aa = (((a + da) % NA_S) + NA_S) % NA_S;
          for (let rr = Math.max(0, r - 1); rr <= Math.min(NR_S - 1, r + 1); rr++) {
            const q = T[aa * NR_S + rr];
            if (q > top) top = q;
          }
        }
        M[a * NR_S + r] = top;
      }
    }
    if (!this.bg) {
      this.bg = Float32Array.from(M);
      this.still = new Uint8Array(n);
      this.sigma = 6;
      this.lastBallBin = -1;
      return { found: false };
    }
    // Background = bright spots that stay put. A spot is only accepted as fixed after it has
    // sat in the same place for 12 frames running (0.4 s). A rolling ball never does, however
    // slowly it rolls, so it can never fade itself out; a glint or deflector always does.
    const bg = this.bg, still = this.still, margin = 2 * this.sigma;
    const res = [];
    for (let b = 0; b < n; b++) {
      const m = M[b];
      if (m > bg[b] + margin) {
        if (still[b] < 255) still[b]++;
        if (still[b] >= 12) bg[b] += 0.3 * (m - bg[b]);
      } else {
        still[b] = 0;
        bg[b] += (m > bg[b] ? 0.3 : 0.03) * (m - bg[b]);
      }
      if (b % 7 === 0 && T[b] >= 0) res.push(Math.abs(T[b] - bg[b]));
    }
    res.sort((x, y) => x - y);
    const sigma = (res.length ? res[res.length >> 1] * 1.48 : 0) + 2.5;
    this.sigma = sigma;
    // A fast ball is a faint streak: its light is spread along the track. Adding up five
    // neighbouring bins along the track gathers that light back (noise grows only as the
    // square root), so faint streaks stand out as clearly as slow bright dots.
    const P = new Float32Array(NA_S), Rb = new Int8Array(NA_S);
    const norm = sigma * Math.sqrt(5);
    for (let r = this.ballR0; r < NR_S; r++) {
      let acc = 0;
      const at = (a) => { const b = (((a % NA_S) + NA_S) % NA_S) * NR_S + r; return T[b] < 0 ? 0 : T[b] - bg[b]; };
      for (let d = -2; d <= 2; d++) acc += at(d);
      for (let a = 0; a < NA_S; a++) {
        const sc = acc / norm;
        if (sc > P[a]) { P[a] = sc; Rb[a] = r; }
        acc += at(a + 3) - at(a - 2);
      }
    }
    const TH = 4.0;
    // centroid of the run of bright bins around a peak: the middle of a streak is where the
    // ball was at the middle of the exposure
    const describe = (pa) => {
      let lo = 0, hi = 0;
      while (lo > -30 && P[(pa + lo - 1 + NA_S) % NA_S] >= TH * 0.5) lo--;
      while (hi < 30 && P[(pa + hi + 1) % NA_S] >= TH * 0.5) hi++;
      let sw = 0, sa = 0, sr = 0;
      for (let d = lo; d <= hi; d++) {
        const a = (pa + d + NA_S) % NA_S, w = P[a];
        sw += w; sa += w * d; sr += w * Rb[a];
      }
      const aC = pa + sa / sw + 0.5, rC = sr / sw + 0.5;
      // the strip was shifted by a whole number of bins; put back the fraction
      const angle = (((((aC + sh - this.alphaBins) / NA_S) * TAU) % TAU) + TAU) % TAU;
      const rho = S_R0 + (rC / NR_S) * (S_R1 - S_R0);
      return { found: true, angle, rho, x: rho * Math.cos(angle), y: rho * Math.sin(angle), strength: P[pa], bin: Math.round(aC + sh) };
    };
    // every local peak is a candidate. A shiny wheel throws brief reflections that can
    // outshine the ball, so the caller gets several and decides by how they move.
    const peaks = [];
    for (let a = 0; a < NA_S; a++) {
      const v = P[a];
      if (v < TH || v < P[(a + 1) % NA_S] || v < P[(a - 1 + NA_S) % NA_S]) continue;
      peaks.push(a);
    }
    peaks.sort((x, y) => P[y] - P[x]);
    const chosen = [];
    for (const a of peaks) {
      if (chosen.length >= 6) break;
      if (chosen.every((c) => Math.min(Math.abs(c - a), NA_S - Math.abs(c - a)) >= 8)) chosen.push(a);
    }
    // Reflections on a shiny wheel blink on and off at fixed spots, too briefly for the
    // background to absorb them. The ball never sits still: anything seen at the same spot
    // in 3 of the last 8 frames is a reflection and is dropped here.
    const all = chosen.map(describe);
    const hist = this.candHist || (this.candHist = []);
    const cands = all.filter((c) => {
      let same = 0;
      for (const fr of hist) {
        if (fr.some((q) => Math.abs(wrapPi(q.angle - c.angle)) < (2 * TAU) / NA_S && Math.abs(q.rho - c.rho) < 0.06)) same++;
      }
      return same < 3;
    });
    hist.push(all.map((c) => ({ angle: c.angle, rho: c.rho })));
    if (hist.length > 8) hist.shift();
    let result = { found: false, cands };
    this.lastBallBin = -1;
    if (cands.length) {
      let best = cands[0];
      if (hint) {
        // with a prediction to go on, take the candidate that fits it
        let bs = -Infinity;
        for (const c of cands) {
          const e = Math.abs(wrapPi(c.angle - hint.angle));
          const sc = c.strength - (e / hint.gate) ** 2 * 3 - (e > hint.gate ? 50 : 0);
          if (sc > bs) { bs = sc; best = c; }
        }
      }
      this.lastBallBin = best.bin;
      result = { ...best, cands };
    }
    return result;
  }

  // One frame. G: wheel geometry for this frame. Returns rotor, ball and roll.
  process(G, rgba, W, H, t, hint) {
    this.sampleStator(G, rgba, W, H);
    this.measureRoll();
    const rotor = this.measureRotor(G, rgba, W, H, t);
    this.alignStator();
    if (rotor.conf > 0.5) this.scanExtent(t, rotor.phi);
    const ball = this.measureBall(hint);
    return { rotor, ball, alpha: this.alpha };
  }
}

// Image position of a point given in stator coordinates (angle, radius in rotor radii)
export function statorToImage(G, alpha, angle, rho) {
  const th = angle + alpha;
  return G.map.toImage(rho * Math.cos(th), rho * Math.sin(th));
}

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
