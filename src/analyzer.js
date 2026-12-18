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
import { ringColour, matchPattern, greenShift } from './wheelfind.js';

// Where is the green smudge on a blurred ring? col: {green, ok} round the ring.
// near: expected angle (needed on a wheel with two zeros, which look the same blurred).
function greenSmear(col, N, near, twoZeros) {
  const n = col.green.length, half = Math.round((n / N) * 1.5);
  // running mean over three pockets
  const sm = new Float64Array(n);
  let acc = 0, cnt = 0;
  for (let k = -half; k <= half; k++) { const j = ((k % n) + n) % n; if (col.ok[j]) { acc += col.green[j]; cnt++; } }
  for (let a = 0; a < n; a++) {
    sm[a] = cnt ? acc / cnt : 0;
    const out = (((a - half) % n) + n) % n, inn = (a + half + 1) % n;
    if (col.ok[out]) { acc -= col.green[out]; cnt--; }
    if (col.ok[inn]) { acc += col.green[inn]; cnt++; }
  }
  const sorted = Array.from(sm).sort((p, q) => p - q);
  const med = sorted[n >> 1], mad = sorted.map((v) => Math.abs(v - med)).sort((p, q) => p - q)[n >> 1] + 0.5;
  let best = -1, bv = -Infinity;
  for (let a = 0; a < n; a++) {
    if (near !== null && near !== undefined) {
      const d = Math.abs(wrapPi((a + 0.5) / n * TAU - near));
      if (d > 0.6) continue;
    }
    if (sm[a] > bv) { bv = sm[a]; best = a; }
  }
  if (best < 0) return null;
  if (twoZeros && (near === null || near === undefined)) return null; // cannot tell 0 from 00 without history
  const z = (bv - med) / (1.4826 * mad);
  if (z < 7 || bv - med < 8) return null;
  // centre of mass of the smudge around the peak
  let sw = 0, sx = 0;
  for (let k = -2 * half; k <= 2 * half; k++) { const j = (((best + k) % n) + n) % n; const w = Math.max(0, sm[j] - med - 0.5 * (bv - med)); sw += w; sx += w * k; }
  const c = best + (sw > 0 ? sx / sw : 0);
  return { phi: ((c + 0.5) / n) * TAU, conf: Math.min(0.6, 0.3 + z / 60) };
}
import { TAU, wrapPi } from './wheel.js';

const STREAK_HALF = [2, 5, 10];
const HOT_MAX = 8; // a ball at 3 turns a second, two frames a pass, reaches about 6.7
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
    this.bgRot = null; this.mu = null;
    this.statRef = null; this.alphaBins = 0; this.alphaConf = 0;
    this.lastBallBin = -1; this.pkRef = null; this.candHist = [];
    // rotor extent: until tested, assume the rotor may reach 1.2 lock radii
    this.extSnap = null; this.extRot = new Uint16Array(NR_S); this.extStat = new Uint16Array(NR_S); this.extTests = 0;
    this.ballR0 = Math.ceil(((1.2 - S_R0) / (S_R1 - S_R0)) * NR_S); this.alignShift = 0;
  }

  // ---- rotor ----------------------------------------------------------------
  // Rotor angle with no reference picture: slide the wheel's known colour code (the fixed
  // order of red, black and green) round the ring as it looks this frame and take the best
  // match. All the pockets vote, so numerals, blur and glare cannot pull it off.
  measureRotor(G, rgba, W, H, t) {
    const pw = TAU / G.N;
    const col = ringColour(G.map, G.colourRadii, rgba, W, H);
    let pred = null;
    if (this.lastPhi !== null) pred = this.lastPhi + this.rotorRate * (t - this.lastT);
    let m;
    this.rotorFrames = (this.rotorFrames || 0) + 1;
    if (pred !== null && this.steady >= 3) {
      m = matchPattern(col, G.type, G.numDir, pred, 2.5 * pw);
      // every so often (or if the local match is weak) look all the way round, in case the
      // rotor was flicked or we slipped
      if (m.score < 0.35 || this.rotorFrames % 15 === 0) {
        const all = matchPattern(col, G.type, G.numDir);
        if (all.score > m.score + 0.08) { m = all; this.steady = 0; }
      }
    } else m = matchPattern(col, G.type, G.numDir);
    let conf = Math.max(0, Math.min(1, (m.score - 0.2) / 0.4));
    let phiImg = m.phi;
    // the green pocket has the last word on which pocket is 0 (see greenShift)
    if (conf > 0.25) {
      const gs = greenShift(col, G.type, G.numDir, phiImg);
      if (gs) { phiImg += G.numDir * gs * pw; this.steady = 0; this.zeroFixes = (this.zeroFixes || 0) + 1; }
    }
    // Rotor spinning too fast for the camera: the pockets smear into a plain ring and the
    // code cannot be read, but the green zero is still there as a green smudge. Its middle
    // is where the zero was at the middle of the exposure.
    if (conf <= 0.25) {
      const sm = greenSmear(col, G.N, G.type === 'american' ? pred : null, G.type === 'american');
      if (sm) { phiImg = sm.phi; conf = sm.conf; this.blurred = true; } else this.blurred = false;
    } else this.blurred = false;
    if (conf > 0.25) {
      if (this.lastPhi !== null && t > this.lastT) {
        const rate = wrapPi(phiImg - this.lastPhi) / (t - this.lastT);
        this.rotorRate = this.steady ? 0.7 * this.rotorRate + 0.3 * rate : rate;
        this.steady++;
      }
      this.lastPhi = phiImg; this.lastT = t;
    }
    this.phiImg = phiImg;
    return { phi: phiImg - this.alpha, phiImg, conf, score: m.score };
  }

  get alpha() { return (this.alphaBins / NA_S) * TAU; }

  // Where did the ball land? While the ball is still on the rim we keep a template of the
  // pocket ring's "compact bright blob" response in rotor coordinates (it rides with the
  // rotor). After the drop, a new blob that is not in the template, and stays put relative
  // to the rotor, is the ball. learn = true updates the template; false looks for the ball.
  pocketScan(G, rgba, W, H, learn) {
    // The lock's ring is wherever the pocket-edge comb is strongest, which on some wheels is
    // only the number ring. The ball rests in the pockets, which can sit further in, so scan
    // well inside the lock's inner edge too.
    // Radii are sampled finely: the ball is small, and must not slip between two of them.
    const NR = 22, n = NA_R * NR, Hm = G.map.H, tmp = [0, 0, 0];
    const r0 = Math.max(0.42, G.rin - 0.3);
    const L = this.pkL || (this.pkL = new Float32Array(n));
    const T = this.pkT || (this.pkT = new Float32Array(n));
    for (let r = 0; r < NR; r++) {
      const rho = r0 + ((r + 0.5) / NR) * (1 - r0);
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
          // remember the brightest each rotor spot gets, for several turns: a pocket looks
          // different as it passes through the room's light and shade, and a slow rotor
          // takes seconds to come round again
          ref[ar + r] = q < 0 ? v : q + (v > q ? 0.3 : 0.004) * (v - q);
        }
      }
      this.pkEv = null; // evidence starts afresh next time we look
      return null;
    }
    // Evidence is added up in the rotor's own (turning) frame. Glints from the room lights
    // flash on the metal separators as they pass, but they stay put in the room, so in the
    // rotor's frame they sweep all the way round and average out. The ball sits in one
    // pocket and builds up.
    if (!this.pkEv) this.pkEv = new Float32Array(n);
    const ev = this.pkEv;
    for (let a = 0; a < NA_R; a++) {
      const arI = (((a - k) % NA_R) + NA_R) % NA_R;
      for (let r = 0; r < NR; r++) {
        const v = T[a * NR + r];
        let res = 0;
        if (v > 0) {
          let top = 0;
          for (let da = -3; da <= 3; da++) {
            const q0 = (((arI + da) % NA_R) + NA_R) % NA_R * NR;
            for (let rr = Math.max(0, r - 1); rr <= Math.min(NR - 1, r + 1); rr++) if (ref[q0 + rr] > top) top = ref[q0 + rr];
          }
          // count it only if clearly brighter than anything this rotor spot has shown before
          res = v - top > 20 + 0.25 * top ? 1 : 0;
        }
        // how often, lately, has this rotor spot shown something new? The ball: nearly every
        // frame. A passing flash: a frame or two per turn.
        ev[arI * NR + r] += 0.08 * (res - ev[arI * NR + r]);
      }
    }
    const prof = new Float64Array(NA_R);
    for (let ar = 0; ar < NA_R; ar++) {
      let m = 0;
      for (let r = 0; r < NR; r++) if (ev[ar * NR + r] > m) m = ev[ar * NR + r];
      prof[ar] = m;
    }
    let best = 0, bestA = 0;
    for (let ar = 0; ar < NA_R; ar++) if (prof[ar] > best) { best = prof[ar]; bestA = ar; }
    let sw = 0, sa = 0;
    for (let d = -6; d <= 6; d++) { const w = prof[(bestA + d + NA_R) % NA_R]; sw += w; sa += w * d; }
    // how much does this pocket stand out from the next best spot elsewhere on the ring?
    let second = 0;
    for (let ar = 0; ar < NA_R; ar++) {
      const d = Math.min(Math.abs(ar - bestA), NA_R - Math.abs(ar - bestA));
      if (d > 2 * K && prof[ar] > second) second = prof[ar];
    }
    // rotor-frame angle of the blob: bins were shifted by k whole bins, phiImg is the exact shift
    const psi = ((bestA + (sw ? sa / sw : 0) + 0.5 + k) / NA_R) * TAU - this.phiImg;
    // strength: share of recent frames with the ball there, on a 0 to 10 scale
    return { strength: best * 10, psi: wrapPi(psi), clear: best / (second + 0.05) };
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

  // What stands out in the ball strip this frame, in units of the noise.
  //
  // The strip is compared with itself over time. Every bin keeps a running picture of what
  // is normally there and how much it normally flickers; what counts is light that is new,
  // well beyond that flicker, and thin across the track. That is exactly what a ball is,
  // at any speed: a slow ball is a dot, a fast one a long faint streak, and in both cases
  // the bowl behind it was there a moment ago and cancels out. A reaching hand is new too,
  // but it is wide across the track, so it cancels against itself.
  signalTemporal(rotorBin) {
    const n = NA_S * NR_S, L = this.aligned;
    if (!this.mu) {
      this.mu = Float32Array.from(L);
      this.dev = new Float32Array(n).fill(2);
      this.muStill = new Uint8Array(n);
      this.hot = new Float32Array(n);
      this.bgRot = new Float32Array(n);
      this.stillRot = new Uint8Array(n);
      this.sigma = 4;
      return false;
    }
    const mu = this.mu, dev = this.dev, st = this.muStill, hot = this.hot;
    const D = this.dif || (this.dif = new Float32Array(n));
    const busy = this.busy || (this.busy = new Uint8Array(n)); // bins that changed a lot this frame
    const lim = 3 * this.sigma;
    const res = [];
    for (let b = 0; b < n; b++) {
      const v = L[b];
      if (v < 0) { D[b] = NaN; mu[b] = -1; busy[b] = 0; continue; } // off the picture
      if (mu[b] < 0) { mu[b] = v; D[b] = 0; busy[b] = 0; continue; } // just came into the picture
      const d = v - mu[b], ad = d < 0 ? -d : d;
      D[b] = d;
      busy[b] = ad > 3 * (this.sigma + dev[b]) ? 1 : 0;
      // The background follows slow change freely, but something that suddenly differs a lot
      // (the ball going past) barely moves it, unless it stays: then it is the new background.
      // A bin that keeps flaring up is a flickering reflection or a screen graphic, not the
      // ball: the ball crosses any one spot once a lap. (Leaky count of recent flare-ups.)
      hot[b] *= 0.97;
      if (ad > lim + 2 * dev[b]) {
        hot[b] += 1;
        if (st[b] < 255) st[b]++;
        if (st[b] >= 10) { mu[b] += 0.3 * d; dev[b] += 0.1 * (ad - dev[b]); }
        else mu[b] += 0.05 * (d > 0 ? lim : -lim);
      } else {
        st[b] = 0;
        mu[b] += 0.15 * d;
        dev[b] += 0.05 * (ad - dev[b]);
      }
      if (b % 7 === 0) res.push(ad);
    }
    res.sort((x, y) => x - y);
    const sigma = (res.length ? res[res.length >> 1] * 1.48 : 0) + 2.5;
    this.sigma = sigma;
    // thin across the track: brighter than the bowl two bins in and two bins out
    const T = this.blob || (this.blob = new Float32Array(n));
    const KR = 2;
    for (let a = 0; a < NA_S; a++) {
      const a0 = a * NR_S;
      for (let r = 0; r < NR_S; r++) {
        const b = a0 + r;
        if (r < this.ballR0) { T[b] = 0; continue; } // still rotor here
        const v = D[b], lc = D[a0 + Math.max(0, r - KR)], ld = D[a0 + Math.min(NR_S - 1, r + KR)];
        if (v !== v || lc !== lc || ld !== ld) { T[b] = 0; continue; }
        if (hot[b] > HOT_MAX) { T[b] = 0; continue; }
        const side = lc > ld ? lc : ld;
        T[b] = (v - (side > 0 ? side : 0)) / (sigma + 1.5 * dev[b]);
      }
    }
    // Second background, riding on the rotor: bright marks that turn with the rotor (the
    // edge of the number ring, chrome, the rotor mirrored in a polished bowl) are new in
    // every frame as far as the picture goes. Looked at from the rotor they do not move at
    // all, while a ball on the rim always moves against the rotor.
    const X = this.excess || (this.excess = new Float32Array(n));
    const rot = rotorBin === null ? null : ((Math.round(rotorBin) % NA_S) + NA_S) % NA_S;
    if (rot === null) { X.set(T); this.ringVeto(X); return true; }
    const bgR = this.bgRot, stillR = this.stillRot;
    for (let a = 0; a < NA_S; a++) {
      const src = a * NR_S, dst = ((a - rot + NA_S) % NA_S) * NR_S;
      for (let r = this.ballR0; r < NR_S; r++) {
        // strongest response here or right next door (slack for a jittery lock)
        let e = 0;
        for (let da = -2; da <= 2; da++) {
          const aa = ((a + da + NA_S) % NA_S) * NR_S;
          for (let rr = r > 0 ? r - 1 : r; rr <= r + 1 && rr < NR_S; rr++) { const q = T[aa + rr]; if (q > e) e = q; }
        }
        const q = dst + r;
        if (e > bgR[q] + 2) {
          if (stillR[q] < 255) stillR[q]++;
          if (stillR[q] >= 6) bgR[q] += 0.3 * (e - bgR[q]);
        } else {
          stillR[q] = 0;
          bgR[q] += 0.03 * (e - bgR[q]);
        }
        X[src + r] = T[src + r] - bgR[q];
      }
      for (let r = 0; r < this.ballR0; r++) X[src + r] = 0;
    }
    this.ringVeto(X);
    return true;
  }

  // A ball is in one place. Something that lights up a whole ring of the strip at once (the
  // rotor's edge while it is being spun up too fast to read, a camera knock) is not a ball:
  // that radius is ignored for this frame.
  ringVeto(X) {
    for (let r = this.ballR0; r < NR_S; r++) {
      let c = 0;
      for (let a = 0; a < NA_S; a++) if (X[a * NR_S + r] > 2.5) c++;
      if (c > 0.16 * NA_S) for (let a = 0; a < NA_S; a++) X[a * NR_S + r] = 0;
    }
  }

  // How much else is changing round a candidate, apart from the candidate itself? A ball on
  // the rim is alone: the bowl around it is still. A hand reaching in changes everything
  // around its fingertips. Returns the share of nearby bins (other radii) that changed.
  commotion(aBin, rBin) {
    const busy = this.busy;
    if (!busy) return 0;
    let c = 0, tot = 0;
    for (let da = -12; da <= 12; da++) {
      const a0 = ((aBin + da + NA_S) % NA_S) * NR_S;
      for (let r = this.ballR0; r < NR_S; r++) {
        if (r >= rBin - 2 && r <= rBin + 2) continue;
        tot++; c += busy[a0 + r];
      }
    }
    return tot ? c / tot : 0;
  }

  // rotorBin: how far the rotor has turned, in strip bins (null when it cannot be read)
  measureBall(hint, rotorBin = null) {
    const sh = this.alignShift;
    const ready = this.signalTemporal(rotorBin);
    if (!ready) { this.lastBallBin = -1; return { found: false, cands: [] }; }
    const X = this.excess;
    // The faster the ball, the longer and fainter the streak, so the light is gathered over
    // three lengths (5, 11 and 21 degrees of track) and the best one counts.
    const P = new Float32Array(NA_S), Rb = new Int8Array(NA_S);
    const P5 = new Float32Array(NA_S); // the shortest length alone: sharpest for placing a dot
    const cum = this.cum || (this.cum = new Float64Array(3 * NA_S + 1));
    for (let r = this.ballR0; r < NR_S; r++) {
      for (let a = 0; a < 3 * NA_S; a++) cum[a + 1] = cum[a] + X[(a % NA_S) * NR_S + r];
      for (let k = 0; k < STREAK_HALF.length; k++) {
        const h = STREAK_HALF[k], norm = Math.sqrt(2 * h + 1);
        for (let a = 0; a < NA_S; a++) {
          const c = a + NA_S; // middle copy: windows wrap round cleanly
          const sc = (cum[c + h + 1] - cum[c - h]) / norm;
          if (sc > P[a]) { P[a] = sc; Rb[a] = r; }
          if (k === 0 && sc > P5[a]) P5[a] = sc;
        }
      }
    }
    const TH = 4.0;
    // centroid of the run of bright bins around a peak: the middle of a streak is where the
    // ball was at the middle of the exposure
    const describe = (pa) => {
      // a dot is placed by the short length (sharper); a faint streak only shows in the long ones
      const Q = P5[pa] >= TH ? P5 : P;
      let lo = 0, hi = 0;
      while (lo > -30 && Q[(pa + lo - 1 + NA_S) % NA_S] >= TH * 0.5) lo--;
      while (hi < 30 && Q[(pa + hi + 1) % NA_S] >= TH * 0.5) hi++;
      let sw = 0, sa = 0, sr = 0;
      for (let d = lo; d <= hi; d++) {
        const a = (pa + d + NA_S) % NA_S, w = Q[a];
        sw += w; sa += w * d; sr += w * Rb[a];
      }
      const aC = pa + sa / sw + 0.5, rC = sr / sw + 0.5;
      // the strip was shifted by a whole number of bins; put back the fraction
      const angle = (((((aC + sh - this.alphaBins) / NA_S) * TAU) % TAU) + TAU) % TAU;
      const rho = S_R0 + (rC / NR_S) * (S_R1 - S_R0);
      return { found: true, angle, rho, x: rho * Math.cos(angle), y: rho * Math.sin(angle), strength: P[pa], bin: Math.round(aC + sh), aBin: pa, rBin: Rb[pa] };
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
      if (this.commotion(c.aBin, c.rBin) > 0.1) return false;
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
    const ball = this.measureBall(hint, rotor.conf > 0.5 ? (rotor.phi / TAU) * NA_S : null);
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
