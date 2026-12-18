// Radix-2 FFT and circular cross-correlation, used to measure how far the rotor has
// turned by sliding today's ring of colours against a reference ring.

export function fft(re, im, inverse = false) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = ((inverse ? 2 : -2) * Math.PI) / len;
    const wr = Math.cos(ang), wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const a = i + k, b = a + len / 2;
        const tr = re[b] * cr - im[b] * ci;
        const ti = re[b] * ci + im[b] * cr;
        re[b] = re[a] - tr; im[b] = im[a] - ti;
        re[a] += tr; im[a] += ti;
        const ncr = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = ncr;
      }
    }
  }
  if (inverse) for (let i = 0; i < n; i++) { re[i] /= n; im[i] /= n; }
}

// Multi-channel circular cross-correlation.
// refSpec: precomputed spectra of the reference channels [{re, im}], cur: array of
// Float64Array channels (length N, power of two). Returns Float64Array c where
// c[k] = sum_ch sum_i ref[i] * cur[(i + k) mod N].
export function spectra(channels) {
  return channels.map((ch) => {
    const re = Float64Array.from(ch), im = new Float64Array(ch.length);
    fft(re, im);
    return { re, im };
  });
}

export function correlate(refSpec, curChannels, weights) {
  const N = curChannels[0].length;
  const accRe = new Float64Array(N), accIm = new Float64Array(N);
  curChannels.forEach((ch, c) => {
    const re = Float64Array.from(ch), im = new Float64Array(N);
    fft(re, im);
    const R = refSpec[c], w = weights ? weights[c] : 1;
    for (let k = 0; k < N; k++) {
      // conj(R) * C
      accRe[k] += w * (R.re[k] * re[k] + R.im[k] * im[k]);
      accIm[k] += w * (R.re[k] * im[k] - R.im[k] * re[k]);
    }
  });
  fft(accRe, accIm, true);
  return accRe;
}

// Sub-bin peak position via parabola through the max and its neighbours.
export function circularPeak(c, prior = null, priorWidth = 0) {
  const N = c.length;
  let best = 0, bestV = -Infinity;
  for (let k = 0; k < N; k++) {
    let v = c[k];
    if (prior !== null) {
      let dk = k - prior;
      dk -= N * Math.round(dk / N);
      v -= priorWidth * dk * dk;
    }
    if (v > bestV) { bestV = v; best = k; }
  }
  const a = c[(best - 1 + N) % N], b = c[best], d = c[(best + 1) % N];
  const den = a - 2 * b + d;
  const off = den < 0 ? (0.5 * (a - d)) / den : 0;
  return { k: best + Math.max(-0.5, Math.min(0.5, off)), value: b };
}
