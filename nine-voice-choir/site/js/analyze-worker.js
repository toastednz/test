/*
 * analyze-worker.js — music analysis for the Nine Voice Choir.
 *
 * Classic Web Worker script, fully self-contained (no imports, no network).
 * Takes mono PCM and returns beats / bars, tuning, key, chords, melody and a
 * loudness curve for the arranger.  Also loadable in Node (`require`) for tests.
 *
 * Worker protocol
 *   page   -> worker : { type:'analyze', id, pcm:Float32Array, sampleRate, options }
 *   worker -> page   : { type:'progress', id, stage, fraction }   (zero or more)
 *                      { type:'result', id, result }  |  { type:'error', id, message }
 *
 * Pipeline (all times in seconds)
 *   1. sanitise, remove DC, peak-normalise, windowed-sinc resample to 22.05 kHz and 11.025 kHz
 *   2. onset strength (log-mel spectral flux) -> tempo (comb-filtered autocorrelation with a
 *      log-normal prior) -> dynamic-programming beat tracker (Ellis 2007)
 *   3. long-window STFT -> sinusoidal peaks -> tuning estimate -> semitone spectrogram
 *   4. half-beat synchronous treble + bass chroma -> chord templates + Viterbi
 *   5. key (Krumhansl profiles cross-checked with the chord histogram), second chord pass
 *      with key and bar-position priors, bar phase / meter
 *   6. melody: harmonic-summation salience + Viterbi contour tracking -> notes
 */
'use strict';

var analyze = (function () {
  const TWO_PI = Math.PI * 2;
  const SR_ONSET = 22050;   // onset / beat analysis rate
  const SR_HARM = 11025;    // harmonic (chroma, melody) analysis rate
  const MAX_SECONDS = 1200; // hard cap on analysed audio (memory guard)
  const DEFAULT_BPM = 110;

  const QUALITIES = ['maj', 'min', 'dom7', 'maj7', 'min7', 'dim', 'hdim', 'sus4'];
  const QUALITY_PCS = [[0, 4, 7], [0, 3, 7], [0, 4, 7, 10], [0, 4, 7, 11], [0, 3, 7, 10], [0, 3, 6], [0, 3, 6, 10], [0, 5, 7]];
  // score offsets: plain triads are preferred unless the extra tone is clearly present
  const QUALITY_PRIOR = [0, 0, -0.045, -0.045, -0.045, -0.025, -0.05, -0.06];
  const N_STATES = 97;      // 8 qualities x 12 roots + 'N'
  const STATE_N = 96;

  // ------------------------------------------------------------------ utils

  function clamp(x, lo, hi) { return x < lo ? lo : (x > hi ? hi : x); }
  function round5(x) { return Math.round(x * 1e5) / 1e5; }
  function round3(x) { return Math.round(x * 1e3) / 1e3; }

  function hann(n) {
    const w = new Float64Array(n);
    for (let i = 0; i < n; i++) w[i] = 0.5 - 0.5 * Math.cos(TWO_PI * i / n);
    return w;
  }

  /* Centered moving average with half-width `hw` samples (edges use the available span). */
  function movingAverage(x, hw) {
    const n = x.length;
    const out = new Float32Array(n);
    if (!n) return out;
    const cs = new Float64Array(n + 1);
    for (let i = 0; i < n; i++) cs[i + 1] = cs[i] + x[i];
    for (let i = 0; i < n; i++) {
      const a = i - hw < 0 ? 0 : i - hw;
      const b = i + hw + 1 > n ? n : i + hw + 1;
      out[i] = (cs[b] - cs[a]) / (b - a);
    }
    return out;
  }

  /* Running median with half-width `hw`, evaluated every `step` samples and linearly interpolated. */
  function blockMedian(x, hw, step) {
    const n = x.length;
    const out = new Float32Array(n);
    if (!n) return out;
    const nb = Math.floor((n - 1) / step) + 2;
    const med = new Float64Array(nb);
    const buf = new Float32Array(2 * hw + 1);
    for (let b = 0; b < nb; b++) {
      const c = Math.min(n - 1, b * step);
      const a0 = Math.max(0, c - hw), a1 = Math.min(n, c + hw + 1);
      const m = a1 - a0;
      const sub = buf.subarray(0, m);
      sub.set(x.subarray(a0, a1));
      sub.sort();
      med[b] = m & 1 ? sub[m >> 1] : 0.5 * (sub[(m >> 1) - 1] + sub[m >> 1]);
    }
    for (let i = 0; i < n; i++) {
      const p = i / step, b = Math.floor(p), f = p - b;
      out[i] = med[b] * (1 - f) + med[Math.min(nb - 1, b + 1)] * f;
    }
    return out;
  }

  function gaussianSmooth(x, sigma) {
    const n = x.length;
    if (!(sigma > 0.3) || n < 3) return Float32Array.from(x);
    const r = Math.max(1, Math.ceil(sigma * 3));
    const k = new Float64Array(2 * r + 1);
    let s = 0;
    for (let i = -r; i <= r; i++) { k[i + r] = Math.exp(-0.5 * i * i / (sigma * sigma)); s += k[i + r]; }
    for (let i = 0; i < k.length; i++) k[i] /= s;
    const out = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      let acc = 0;
      const a = i - r < 0 ? 0 : i - r, b = i + r >= n ? n - 1 : i + r;
      for (let j = a; j <= b; j++) acc += x[j] * k[j - i + r];
      out[i] = acc;
    }
    return out;
  }

  /* q-th quantile (0..1) of the values in x (copy + sort; only used on small arrays). */
  function quantile(x, q) {
    const n = x.length;
    if (!n) return 0;
    const s = Float64Array.from(x).sort();
    const p = clamp(q, 0, 1) * (n - 1);
    const i = Math.floor(p), f = p - i;
    return i + 1 < n ? s[i] * (1 - f) + s[i + 1] * f : s[i];
  }

  // ------------------------------------------------------------------ FFT

  /* Radix-2 decimation-in-time complex FFT (tables precomputed per size). */
  function createFFT(n) {
    const levels = Math.round(Math.log(n) / Math.LN2);
    if (n < 2 || (1 << levels) !== n) throw new Error('FFT size must be a power of two');
    const half = n >> 1;
    const cosT = new Float64Array(half), sinT = new Float64Array(half);
    for (let i = 0; i < half; i++) { cosT[i] = Math.cos(TWO_PI * i / n); sinT[i] = Math.sin(TWO_PI * i / n); }
    const rev = new Uint32Array(n);
    for (let i = 0; i < n; i++) {
      let r = 0;
      for (let b = 0; b < levels; b++) r |= ((i >>> b) & 1) << (levels - 1 - b);
      rev[i] = r;
    }
    return { n, cosT, sinT, rev };
  }

  /* In-place butterflies; input must already be in bit-reversed order. */
  function fftButterflies(f, re, im) {
    const n = f.n, cosT = f.cosT, sinT = f.sinT;
    for (let size = 2; size <= n; size <<= 1) {
      const half = size >> 1, step = n / size;
      for (let i = 0; i < n; i += size) {
        for (let j = i, k = 0; j < i + half; j++, k += step) {
          const l = j + half;
          const wr = cosT[k], wi = sinT[k];
          const xr = re[l], xi = im[l];
          const tr = xr * wr + xi * wi;
          const ti = xi * wr - xr * wi;
          re[l] = re[j] - tr; im[l] = im[j] - ti;
          re[j] += tr; im[j] += ti;
        }
      }
    }
  }

  function fftForward(f, re, im) {
    const n = f.n, rev = f.rev;
    for (let i = 0; i < n; i++) {
      const j = rev[i];
      if (j > i) {
        let t = re[i]; re[i] = re[j]; re[j] = t;
        t = im[i]; im[i] = im[j]; im[j] = t;
      }
    }
    fftButterflies(f, re, im);
  }

  /* Real-input FFT of size N computed with one complex FFT of size N/2. */
  function createRFFT(N) {
    const h = N >> 1;
    const f = createFFT(h);
    const wr = new Float64Array(h + 1), wi = new Float64Array(h + 1);
    for (let k = 0; k <= h; k++) { wr[k] = Math.cos(TWO_PI * k / N); wi[k] = -Math.sin(TWO_PI * k / N); }
    return { N, h, f, zr: new Float64Array(h), zi: new Float64Array(h), wr, wi };
  }

  /* Power spectrum |X[k]|^2, k = 0..N/2, of the real frame x (length N). */
  function rfftPower(r, x, out) {
    const h = r.h, zr = r.zr, zi = r.zi, wr = r.wr, wi = r.wi, rev = r.f.rev;
    for (let k = 0; k < h; k++) {
      const j = rev[k];
      zr[j] = x[2 * k]; zi[j] = x[2 * k + 1];
    }
    fftButterflies(r.f, zr, zi);
    for (let k = 0; k <= h; k++) {
      const a = k === h ? 0 : k, b = k === 0 ? 0 : h - k;
      const er = 0.5 * (zr[a] + zr[b]), ei = 0.5 * (zi[a] - zi[b]);
      const or = 0.5 * (zi[a] + zi[b]), oi = 0.5 * (zr[b] - zr[a]);
      const xr = er + wr[k] * or - wi[k] * oi;
      const xi = ei + wr[k] * oi + wi[k] * or;
      out[k] = xr * xr + xi * xi;
    }
  }

  // ------------------------------------------------------------------ input conditioning / resampling

  function besselI0(x) {
    let sum = 1, term = 1;
    const q = x * x / 4;
    for (let k = 1; k < 40; k++) {
      term *= q / (k * k);
      sum += term;
      if (term < sum * 1e-12) break;
    }
    return sum;
  }

  /*
   * Windowed-sinc (Kaiser) polyphase resampler with anti-alias low-pass.
   * Output sample j is at input position j * srIn / srOut.  `offset` is subtracted from
   * and `gain` applied to every input sample (DC removal + normalisation).
   */
  function resample(x, n, srIn, srOut, offset, gain) {
    const ratio = srIn / srOut;
    const outLen = Math.max(0, Math.floor(n / ratio));
    const out = new Float32Array(outLen);
    if (!outLen) return out;
    const scale = ratio > 1 ? ratio : 1;
    const L = Math.ceil(12 * scale);              // kernel half-length in input samples
    const taps = 2 * L;
    const fc = 0.5 / scale * 0.92;                // cutoff, cycles per input sample
    const isInt = Math.abs(ratio - Math.round(ratio)) < 1e-9;
    const P = isInt ? 1 : 128;                    // sub-sample phases
    const beta = 6.5;
    const i0b = besselI0(beta);
    const table = new Float32Array((P + 1) * taps);
    for (let p = 0; p <= P; p++) {
      const frac = p / P;
      let sum = 0;
      for (let k = 0; k < taps; k++) {
        const d = (k - L + 1) - frac;
        const u = d / L;
        let w = 0;
        if (u > -1 && u < 1) w = besselI0(beta * Math.sqrt(1 - u * u)) / i0b;
        const s = Math.abs(d) < 1e-9 ? 2 * fc : Math.sin(TWO_PI * fc * d) / (Math.PI * d);
        const v = s * w;
        table[p * taps + k] = v;
        sum += v;
      }
      const norm = gain / sum;
      for (let k = 0; k < taps; k++) table[p * taps + k] *= norm;
    }
    const dcOut = offset * gain;
    for (let j = 0; j < outLen; j++) {
      const c = j * ratio;
      const i0 = Math.floor(c);
      const ph = Math.round((c - i0) * P);
      const base = i0 - L + 1;
      const row = ph * taps;
      let acc = 0;
      if (base >= 0 && base + taps <= n) {
        for (let k = 0; k < taps; k++) acc += x[base + k] * table[row + k];
      } else {
        for (let k = 0; k < taps; k++) {
          const idx = base + k;
          // outside the signal: hold the DC level so the offset removal stays exact
          acc += (idx >= 0 && idx < n ? x[idx] : offset) * table[row + k];
        }
      }
      out[j] = acc - dcOut;
    }
    return out;
  }

  /*
   * Scan the input for NaN/Inf, DC offset and peak level.  Returns a clean view of the data
   * (a sanitised copy only when something was wrong) plus normalisation constants.
   */
  function conditionInput(pcm, n) {
    let sum = 0, mn = Infinity, mx = -Infinity, bad = 0;
    for (let i = 0; i < n; i++) {
      const v = pcm[i];
      if (v - v !== 0) { bad++; continue; }       // NaN or +-Infinity (or a non-number)
      sum += v;
      if (v < mn) mn = v;
      if (v > mx) mx = v;
    }
    let x = pcm;
    if (bad > 0) {
      const copy = new Float32Array(n);
      for (let i = 0; i < n; i++) { const v = +pcm[i]; copy[i] = v - v !== 0 ? 0 : v; }
      x = copy;
      if (mn > 0) mn = 0;
      if (mx < 0) mx = 0;
    }
    const good = n;                                // non-finite samples became zeros
    const mean = good > 0 ? sum / good : 0;
    let peak = 0;
    if (mx >= mn) peak = Math.max(mx - mean, mean - mn);
    if (!(peak > 0) || !isFinite(peak)) peak = 0;
    return { x, mean: isFinite(mean) ? mean : 0, peak };
  }

  /* One-pole DC blocker (~20 Hz high-pass), in place. */
  function dcBlock(y, sr) {
    const R = 1 - TWO_PI * 20 / sr;
    let px = 0, py = 0;
    for (let i = 0; i < y.length; i++) {
      const xv = y[i];
      py = xv - px + R * py;
      px = xv;
      y[i] = py;
    }
  }

  // ------------------------------------------------------------------ onset strength

  /*
   * Log-compressed mel-band spectral flux ("SuperFlux"-lite: lag of two frames, max-filtered
   * reference across neighbouring bands).  Returns the full-band envelope and a low-band
   * (< ~180 Hz) envelope used for bar-phase estimation.
   */
  function onsetStrength(y, sr) {
    const N = 1024, hop = 256, half = N >> 1;
    const len = y.length;
    const nFrames = Math.floor(len / hop) + 1;
    const fps = sr / hop;
    const rf = createRFFT(N);
    const win = hann(N);
    const nMel = 40;
    const hz2mel = (f) => 2595 * Math.log10(1 + f / 700);
    const fMin = 30, fMax = Math.min(10000, sr * 0.47);
    const m0 = hz2mel(fMin), mStep = (hz2mel(fMax) - m0) / (nMel + 1);
    const binBand = new Int16Array(half + 1), binFrac = new Float32Array(half + 1);
    let kMin = half, kMax = 0;
    for (let k = 1; k <= half; k++) {
      const pos = (hz2mel(k * sr / N) - m0) / mStep;
      if (pos < 0 || pos >= nMel + 1) { binBand[k] = -2; continue; }
      const fl = Math.floor(pos);
      binBand[k] = fl - 1;
      binFrac[k] = pos - fl;
      if (k < kMin) kMin = k;
      if (k > kMax) kMax = k;
    }
    let nLow = 0;
    for (let b = 0; b < nMel; b++) {
      const centre = 700 * (Math.pow(10, (m0 + (b + 1) * mStep) / 2595) - 1);
      if (centre < 180) nLow = b + 1;
    }
    const mel = new Float32Array(nFrames * nMel);
    const frame = new Float64Array(N), pw = new Float64Array(half + 1);
    let maxE = 0;
    for (let t = 0; t < nFrames; t++) {
      const start = t * hop - half;
      const lo = start < 0 ? -start : 0;
      const hi = start + N > len ? len - start : N;
      for (let i = 0; i < lo; i++) frame[i] = 0;
      for (let i = lo; i < hi; i++) frame[i] = y[start + i] * win[i];
      for (let i = hi < lo ? lo : hi; i < N; i++) frame[i] = 0;
      rfftPower(rf, frame, pw);
      const off = t * nMel;
      for (let k = kMin; k <= kMax; k++) {
        const b = binBand[k];
        if (b < -1) continue;
        const fr = binFrac[k], p = pw[k];
        if (b >= 0) mel[off + b] += p * (1 - fr);
        if (b + 1 < nMel) mel[off + b + 1] += p * fr;
      }
      for (let b = 0; b < nMel; b++) if (mel[off + b] > maxE) maxE = mel[off + b];
    }
    const env = new Float32Array(nFrames), low = new Float32Array(nFrames);
    if (maxE > 0) {
      const g = 1e5 / maxE;
      for (let i = 0; i < mel.length; i++) mel[i] = Math.log(1 + g * mel[i]);
      const LAG = 2;
      for (let t = LAG; t < nFrames; t++) {
        const cur = t * nMel, ref = (t - LAG) * nMel;
        let acc = 0, accLow = 0;
        for (let b = 0; b < nMel; b++) {
          let r = mel[ref + b];
          if (b > 0 && mel[ref + b - 1] > r) r = mel[ref + b - 1];
          if (b + 1 < nMel && mel[ref + b + 1] > r) r = mel[ref + b + 1];
          const d = mel[cur + b] - r;
          if (d > 0) { acc += d; if (b < nLow) accLow += d; }
        }
        env[t] = acc; low[t] = accLow;
      }
    }
    return { env, low, fps, nFrames, hop };
  }

  // ------------------------------------------------------------------ tempo + beats

  // Spectral flux peaks slightly before the nominal frame centre of an attack; measured on
  // synthetic clicks/kicks (see tests) and subtracted from the reported beat times.
  const ONSET_LATENCY = 0.002;
  const HIT_LEVEL = 1.5;

  function tempoPrior(bpm) {
    const z = Math.log(bpm / DEFAULT_BPM) / Math.LN2 / 0.9;
    return Math.exp(-0.5 * z * z);
  }

  /*
   * Tempo from the autocorrelation of the onset envelope, scored with a comb over lags
   * (tau, 2 tau, 4 tau) and a log-normal prior centred on 110 BPM, range 60..190.
   */
  function estimateTempo(e, fps) {
    const n = e.length;
    const maxLag = Math.min(n - 1, Math.ceil(fps * 4.2));
    const acf = new Float64Array(Math.max(1, maxLag + 1));
    let r0 = 0;
    for (let i = 0; i < n; i++) r0 += e[i] * e[i];
    r0 = r0 / Math.max(1, n);
    if (!(r0 > 1e-12) || maxLag < 8) return { period: fps * 60 / DEFAULT_BPM, bpm: DEFAULT_BPM, strength: 0, acf, ok: false };
    for (let l = 1; l <= maxLag; l++) {
      let s = 0;
      for (let i = 0, m = n - l; i < m; i++) s += e[i] * e[i + l];
      acf[l] = s / (n - l) / r0;
    }
    acf[0] = 1;
    const at = (lag) => {
      if (lag >= maxLag) return NaN;
      const i = Math.floor(lag), f = lag - i;
      return acf[i] * (1 - f) + acf[i + 1] * f;
    };
    let best = -Infinity, bestBpm = DEFAULT_BPM, bestRaw = 0;
    for (let bpm = 60; bpm <= 190.001; bpm += 0.25) {
      const tau = fps * 60 / bpm;
      let num = 0, den = 0;
      const mults = [1, 2, 4], weights = [1, 0.5, 0.25];
      for (let m = 0; m < 3; m++) {
        const v = at(tau * mults[m]);
        if (v === v) { num += weights[m] * (v > 0 ? v : 0); den += weights[m]; }
      }
      if (!(den > 0)) continue;
      const raw = num / den;
      const score = raw * tempoPrior(bpm);
      if (score > best) { best = score; bestBpm = bpm; bestRaw = raw; }
    }
    if (!(best > -Infinity)) return { period: fps * 60 / DEFAULT_BPM, bpm: DEFAULT_BPM, strength: 0, acf, ok: false };
    return { period: fps * 60 / bestBpm, bpm: bestBpm, strength: bestRaw, acf, ok: true };
  }

  /* Ellis-style dynamic programming beat tracker.  Returns beat positions in (fractional) frames. */
  function dpBeats(local, period, tightness) {
    const n = local.length;
    const dMin = Math.max(1, Math.round(period * 0.5)), dMax = Math.max(dMin + 1, Math.round(period * 2));
    const tx = new Float32Array(dMax - dMin + 1);
    for (let d = dMin; d <= dMax; d++) {
      const l = Math.log(d / period);
      tx[d - dMin] = -tightness * l * l;
    }
    const cum = new Float32Array(n);
    const back = new Int32Array(n);
    const startLimit = period * 1.5;
    for (let t = 0; t < n; t++) {
      let best = -Infinity, bi = -1;
      const a = t - dMax < 0 ? 0 : t - dMax, b = t - dMin;
      for (let p = a; p <= b; p++) {
        const v = cum[p] + tx[t - p - dMin];
        if (v > best) { best = v; bi = p; }
      }
      if (bi < 0 || (t < startLimit && best < 0)) { cum[t] = local[t]; back[t] = -1; }
      else { cum[t] = local[t] + best; back[t] = bi; }
    }
    let tail = n - 1, bestTail = -Infinity;
    for (let t = Math.max(0, n - Math.ceil(period)); t < n; t++) if (cum[t] > bestTail) { bestTail = cum[t]; tail = t; }
    const frames = [];
    for (let t = tail; t >= 0; t = back[t]) frames.push(t);
    frames.reverse();
    return frames;
  }

  function trackBeats(onset, duration) {
    const env = onset.env, fps = onset.fps, n = env.length;
    const fallbackPeriod = 60 / DEFAULT_BPM;
    const res = { beats: [], tempo: DEFAULT_BPM, confidence: 0, period: fallbackPeriod };
    const steadyGrid = (period, phase) => {
      const out = [];
      let t0 = phase - Math.floor(phase / period) * period;
      for (let t = t0; t < duration - 1e-6; t += period) out.push(t);
      if (!out.length && duration > 0) out.push(0);
      return out;
    };
    let total = 0;
    for (let i = 0; i < n; i++) total += env[i];
    if (!(total > 0) || n < 16) { res.beats = steadyGrid(fallbackPeriod, 0); return res; }

    // Compress the envelope against its local floor so that every clear onset counts about the
    // same (a kick should not be dwarfed by a broadband vocal/snare attack), and quiet passages
    // still steer the tracker:  envC = log(1 + env / kappa),  kappa ~ local median level.
    const gMean = total / n;
    const localMean = movingAverage(env, Math.round(fps * 4));
    const floor = blockMedian(env, Math.round(fps * 4), Math.max(1, Math.round(fps)));
    const pos = new Float32Array(n), e = new Float32Array(n);
    let mean = 0;
    for (let i = 0; i < n; i++) {
      const kappa = floor[i] + 0.1 * localMean[i] + 0.05 * gMean;
      pos[i] = Math.log(1 + env[i] / kappa);
      mean += pos[i];
    }
    mean /= n;
    for (let i = 0; i < n; i++) e[i] = pos[i] - mean;

    const tempo = estimateTempo(e, fps);
    const period = tempo.period;

    // local score: smoothed, unit variance
    let local = gaussianSmooth(pos, period / 32);
    let sd = 0;
    for (let i = 0; i < n; i++) sd += local[i] * local[i];
    sd = Math.sqrt(sd / n);
    if (!(sd > 0)) { res.beats = steadyGrid(period / fps, 0); res.tempo = tempo.bpm; res.period = period / fps; return res; }
    for (let i = 0; i < n; i++) local[i] /= sd;

    const frames = dpBeats(local, period, 100);
    const K = frames.length;

    // sub-frame refinement + onset support per beat
    const pos2 = new Float64Array(K), support = new Float32Array(K);
    const reach = Math.max(1, Math.round(period * 0.08));
    for (let i = 0; i < K; i++) {
      const f = frames[i];
      let best = f, bv = local[f];
      for (let j = Math.max(1, f - 1); j <= Math.min(n - 2, f + 1); j++) if (local[j] > bv) { bv = local[j]; best = j; }
      let off = 0;
      if (best > 0 && best < n - 1) {
        const a = local[best - 1], b = local[best], c = local[best + 1];
        const den = a - 2 * b + c;
        if (den < 0 && b >= a && b >= c) off = clamp(0.5 * (a - c) / den, -0.5, 0.5);
      }
      pos2[i] = best + off;
      let m = 0;
      for (let j = Math.max(0, f - reach); j <= Math.min(n - 1, f + reach); j++) if (local[j] > m) m = local[j];
      support[i] = m;
    }
    const supTypical = quantile(support, 0.75);
    const supported = new Uint8Array(K);
    let nSup = 0;
    const hitLevel = HIT_LEVEL / sd;               // envC >= HIT_LEVEL  <=>  onset >= ~3.5x the local floor
    for (let i = 0; i < K; i++) if (support[i] > 0.3 * supTypical && support[i] >= hitLevel) { supported[i] = 1; nSup++; }

    // Regularise beats without onset support: keep a steady grid through quiet stretches.
    let times = new Float64Array(K);
    for (let i = 0; i < K; i++) times[i] = pos2[i] / fps - ONSET_LATENCY;
    if (nSup >= 4) {
      let first = 0, last = K - 1;
      while (!supported[first]) first++;
      while (!supported[last]) last--;
      const localPeriod = (from, dir) => {
        const d = [];
        for (let i = from, c = 0; c < 8 && i + dir >= 0 && i + dir < K && i >= first && i <= last && i + dir >= first && i + dir <= last; i += dir, c++) {
          d.push(Math.abs(times[i + dir] - times[i]));
        }
        return d.length ? quantile(d, 0.5) : period / fps;
      };
      const pHead = localPeriod(first, 1), pTail = localPeriod(last, -1);
      for (let i = first - 1; i >= 0; i--) times[i] = times[i + 1] - pHead;
      for (let i = last + 1; i < K; i++) times[i] = times[i - 1] + pTail;
      let i = first + 1;
      while (i < last) {
        if (supported[i]) { i++; continue; }
        let j = i;
        while (j < last && !supported[j]) j++;
        if (j - i >= 2) {
          const a = times[i - 1], b = times[j];
          for (let k = i; k < j; k++) times[k] = a + (b - a) * (k - i + 1) / (j - i + 1);
        }
        i = j + 1;
      }
    }

    // tempo from the tracked beats (robust mean of inter-beat intervals)
    let beatPeriod = period / fps;
    if (K >= 4) {
      const ibi = new Float64Array(K - 1);
      for (let i = 0; i + 1 < K; i++) ibi[i] = times[i + 1] - times[i];
      const med = quantile(ibi, 0.5);
      let s = 0, c = 0;
      for (let i = 0; i < ibi.length; i++) if (Math.abs(ibi[i] - med) < 0.12 * med) { s += ibi[i]; c++; }
      if (c > 0 && s > 0) beatPeriod = s / c;
    }

    // ----- confidence: periodicity of the envelope x fraction of beats that sit on an onset
    const lagF = beatPeriod * fps;
    const acfAt = (lag) => {
      const i = Math.floor(lag);
      if (i + 1 >= tempo.acf.length) return 0;
      const f = lag - i;
      return tempo.acf[i] * (1 - f) + tempo.acf[i + 1] * f;
    };
    let periodicity = 0;
    for (let d = -1; d <= 1; d++) periodicity = Math.max(periodicity, acfAt(lagF + d), acfAt(2 * lagF + d));
    // count hits only where there is any activity
    let active = 0, hits = 0;
    const act = movingAverage(env, Math.round(fps * 1.0));
    for (let i = 0; i < K; i++) {
      const f = clamp(Math.round(frames[i]), 0, n - 1);
      if (act[f] > 0.1 * gMean) { active++; if (supported[i]) hits++; }
    }
    const hitRate = active > 0 ? hits / active : 0;
    res.acf = tempo.acf;
    res.debug = { periodicity, hitRate, strength: tempo.strength, tempoGuess: tempo.bpm, supTypical: supTypical * sd, active, K };
    let conf = clamp((periodicity - 0.05) / 0.3, 0, 1) * (0.15 + 0.85 * clamp((hitRate - 0.15) / 0.5, 0, 1));
    if (K < 4 || active < 4) conf = 0;
    res.confidence = conf;

    let beats;
    if (conf < 0.12 || hitRate < 0.15 || K < 4) {
      // unreliable: steady grid at the best tempo guess, phase aligned to the onset envelope
      // (period refined within +-2 % so that the grid does not drift against whatever pulse there is)
      let pf = period, bestPhase = 0, bestSum = -1;
      for (let r = -40; r <= 40; r++) {
        const cand = period * (1 + r * 0.0005);
        for (let ph = 0; ph < cand; ph += 0.5) {
          let s = 0, c = 0;
          for (let t = ph; t < n; t += cand) { s += local[Math.min(n - 1, Math.round(t))]; c++; }
          s /= c;
          if (s > bestSum) { bestSum = s; bestPhase = ph; pf = cand; }
        }
      }
      beatPeriod = pf / fps;
      beats = steadyGrid(beatPeriod, bestPhase / fps - ONSET_LATENCY);
    } else {
      beats = Array.from(times);
      if (beats.length && beats[0] < 0 && beats[0] > -0.05) beats[0] = 0;
      // make strictly increasing & cover the whole file
      const clean = [];
      for (let i = 0; i < beats.length; i++) {
        if (!clean.length || beats[i] > clean[clean.length - 1] + 0.25 * beatPeriod) clean.push(beats[i]);
      }
      beats = clean;
      while (beats.length && beats[0] - beatPeriod >= 0) beats.unshift(beats[0] - beatPeriod);
      while (beats.length && beats[0] < 0) beats.shift();
      while (beats.length && beats[beats.length - 1] + beatPeriod < duration) beats.push(beats[beats.length - 1] + beatPeriod);
      while (beats.length && beats[beats.length - 1] >= duration) beats.pop();
      if (!beats.length) beats = steadyGrid(beatPeriod, 0);
    }
    res.beats = beats;
    res.period = beatPeriod;
    res.tempo = 60 / beatPeriod;
    return res;
  }

  // ------------------------------------------------------------------ harmonic analysis

  /*
   * Long-window STFT (4096 @ 11.025 kHz) -> sinusoidal peaks with parabolic interpolation and
   * local noise-floor subtraction.  Peaks are stored as (untuned MIDI pitch, amplitude).
   */
  function harmonicPeaks(y, sr) {
    const N = 4096, hop = 512, half = N >> 1;
    const len = y.length;
    const nFrames = Math.floor(len / hop) + 1;
    const binHz = sr / N;
    const kLo = Math.max(3, Math.floor(36 / binHz));
    const kHi = Math.min(half - 2, Math.ceil(2200 / binHz));
    const wOf = (k) => (k * 0.035 < 6 ? 6 : Math.round(k * 0.035));
    const kTop = Math.min(half, kHi + wOf(kHi) + 1);
    const rf = createRFFT(N);
    const win = hann(N);
    const frame = new Float64Array(N), pw = new Float64Array(half + 1);
    const mag = new Float64Array(half + 2), cs = new Float64Array(half + 3);
    let cap = nFrames * 48 + 256;
    let pitch = new Float32Array(cap), amp = new Float32Array(cap);
    const frameStart = new Uint32Array(nFrames + 1);
    const frameEnergy = new Float32Array(nFrames);
    const tonal = new Float32Array(nFrames);       // share of the 100-2200 Hz spectrum held by sinusoidal peaks
    const kTon = Math.ceil(100 / binHz);
    let count = 0, maxAmp = 0;
    const LOG2_440 = Math.log(440) / Math.LN2;
    for (let t = 0; t < nFrames; t++) {
      const start = t * hop - half;
      const lo = start < 0 ? -start : 0;
      const hi = start + N > len ? len - start : N;
      let en = 0;
      for (let i = 0; i < lo; i++) frame[i] = 0;
      for (let i = lo; i < hi; i++) { const v = y[start + i]; en += v * v; frame[i] = v * win[i]; }
      for (let i = hi < lo ? lo : hi; i < N; i++) frame[i] = 0;
      frameEnergy[t] = hi > lo ? en / (hi - lo) : 0;
      frameStart[t] = count;
      if (!(en > 0)) continue;
      rfftPower(rf, frame, pw);
      let mx = 0;
      cs[0] = 0;
      for (let k = 0; k <= kTop; k++) {
        const m = Math.sqrt(pw[k]);
        mag[k] = m; cs[k + 1] = cs[k] + m;
        if (m > mx && k >= kLo && k <= kHi) mx = m;
      }
      if (!(mx > 0)) continue;
      const thr = mx * 0.004;
      if (count + (kHi - kLo) > cap) {
        cap = cap * 2 + (kHi - kLo);
        const p2 = new Float32Array(cap), a2 = new Float32Array(cap);
        p2.set(pitch.subarray(0, count)); a2.set(amp.subarray(0, count));
        pitch = p2; amp = a2;
      }
      let peakSum = 0;
      for (let k = kLo; k <= kHi; k++) {
        const m = mag[k];
        if (m > thr && m > mag[k - 1] && m >= mag[k + 1]) {
          const W = wOf(k);
          const a0 = k - W < 0 ? 0 : k - W, a1 = k + W > kTop ? kTop : k + W;
          const lm = (cs[a1 + 1] - cs[a0]) / (a1 - a0 + 1);
          const la = Math.log(mag[k - 1] + 1e-30), lb = Math.log(m), lc = Math.log(mag[k + 1] + 1e-30);
          const den = la - 2 * lb + lc;
          let p = den < 0 ? 0.5 * (la - lc) / den : 0;
          if (p > 0.5) p = 0.5; else if (p < -0.5) p = -0.5;
          const a = Math.exp(lb - 0.25 * (la - lc) * p) - 1.5 * lm;
          if (a > 0) {
            pitch[count] = 69 + 12 * (Math.log((k + p) * binHz) / Math.LN2 - LOG2_440);
            amp[count] = a;
            if (a > maxAmp) maxAmp = a;
            if (k >= kTon) peakSum += a;
            count++;
          }
        }
      }
      const band = cs[kHi + 1] - cs[kTon];
      tonal[t] = band > 0 ? peakSum / band : 0;
    }
    frameStart[nFrames] = count;
    return { nFrames, hop, fps: sr / hop, frameStart, frameEnergy, tonal, pitch, amp, count, maxAmp };
  }

  /* Tuning (cents relative to A440, -50..50) from the histogram of peak deviations. */
  function estimateTuning(pk) {
    const hist = new Float64Array(100);
    const gate = pk.maxAmp * 1e-3;
    let total = 0;
    for (let t = 0; t < pk.nFrames; t++) {
      const a = pk.frameStart[t], b = pk.frameStart[t + 1];
      let fm = 0;
      for (let i = a; i < b; i++) if (pk.amp[i] > fm) fm = pk.amp[i];
      const thr = Math.max(gate, fm * 0.1);
      for (let i = a; i < b; i++) {
        const am = pk.amp[i], p = pk.pitch[i];
        if (am < thr || p < 47) continue;
        const d = p - Math.round(p);
        let bin = Math.floor((d + 0.5) * 100);
        if (bin > 99) bin = 99; else if (bin < 0) bin = 0;
        const w = Math.sqrt(am / pk.maxAmp);
        hist[bin] += w; total += w;
      }
    }
    if (!(total > 0)) return { cents: 0, strength: 0 };
    const sm = new Float64Array(100);
    let best = 0, mean = 0;
    for (let i = 0; i < 100; i++) {
      let acc = 0;
      for (let d = -9; d <= 9; d++) acc += hist[(i + d + 100) % 100] * Math.exp(-0.5 * d * d / 9);
      sm[i] = acc; mean += acc;
      if (acc > sm[best]) best = i;
    }
    mean /= 100;
    let num = 0, den = 0;
    for (let d = -10; d <= 10; d++) {
      const w = hist[(best + d + 100) % 100];
      num += w * d; den += w;
    }
    let cents = (best - 49.5) + (den > 0 ? num / den : 0);
    if (cents >= 50) cents -= 100;
    if (cents < -50) cents += 100;
    const strength = mean > 0 ? sm[best] / mean : 0;
    if (strength < 1.2) cents = 0;                // no clear tuning reference (noise / percussion)
    return { cents, strength };
  }

  const SEMI_LO = 24, SEMI_HI = 96, N_SEMI = SEMI_HI - SEMI_LO + 1;

  /* Semitone-resolution spectrogram from the peaks, tuning applied, sqrt amplitude compression. */
  function semitoneSpectrogram(pk, tuningCents) {
    const S = new Float32Array(pk.nFrames * N_SEMI);
    if (!(pk.maxAmp > 0)) return S;
    const tune = tuningCents / 100;
    const gate = pk.maxAmp * 1e-3;
    const inv = 1 / pk.maxAmp;
    for (let t = 0; t < pk.nFrames; t++) {
      const off = t * N_SEMI;
      for (let i = pk.frameStart[t], b = pk.frameStart[t + 1]; i < b; i++) {
        const am = pk.amp[i];
        if (am < gate) continue;
        const p = pk.pitch[i] - tune;
        const m = Math.round(p);
        if (m < SEMI_LO || m > SEMI_HI) continue;
        const c = Math.cos(Math.PI * (p - m));
        S[off + m - SEMI_LO] += c * c * Math.sqrt(am * inv);
      }
    }
    return S;
  }

  /*
   * Copy of the semitone spectrogram with each note's likely overtones removed, bottom-up:
   * the twelfth (3rd harmonic), two octaves + major third (5th) and two octaves + fifth (6th).
   * Only used to judge chord extensions (a loud bass or third otherwise fakes a seventh through
   * its overtones); chord roots are decoded from the untouched data, because the subtraction
   * also eats into genuine fifths that sit a twelfth above the bass.
   */
  function reduceOvertones(S, nFrames) {
    const R = Float32Array.from(S);
    const A3 = 0.25, A5 = 0.125, A6 = 0.1;
    for (let t = 0; t < nFrames; t++) {
      const off = t * N_SEMI;
      for (let i = 0; i + 19 < N_SEMI; i++) {
        const v = R[off + i];
        if (v <= 0) continue;
        let j = off + i + 19;
        R[j] = R[j] > A3 * v ? R[j] - A3 * v : 0;
        if (i + 28 < N_SEMI) { j = off + i + 28; R[j] = R[j] > A5 * v ? R[j] - A5 * v : 0; }
        if (i + 31 < N_SEMI) { j = off + i + 31; R[j] = R[j] > A6 * v ? R[j] - A6 * v : 0; }
      }
    }
    return R;
  }

  // ------------------------------------------------------------------ half-beat grid + chroma

  /* Half-beat ("tatum") segments covering 0..duration. */
  function buildTatums(beats, duration) {
    const st = [], bi = [];
    const K = beats.length;
    if (K === 0) { st.push(0); bi.push(-1); }
    else {
      const d0 = K > 1 ? beats[1] - beats[0] : Math.max(0.1, duration - beats[0]);
      if (beats[0] > 0.02) {
        st.push(0); bi.push(-1);
        if (beats[0] > 0.6 * d0 && beats[0] - d0 / 2 > 0.02) { st.push(beats[0] - d0 / 2); bi.push(-1); }
      }
      for (let i = 0; i < K; i++) {
        const b = i === 0 && beats[0] <= 0.02 ? 0 : beats[i];
        const d = i + 1 < K ? beats[i + 1] - beats[i] : (i > 0 ? beats[i] - beats[i - 1] : d0);
        st.push(b); bi.push(i);
        const mid = beats[i] + d / 2;
        if (mid < duration - 0.02) { st.push(mid); bi.push(-1); }
      }
    }
    const n = st.length;
    const start = Float64Array.from(st), end = new Float64Array(n), beatIdx = Int32Array.from(bi);
    for (let j = 0; j < n; j++) end[j] = j + 1 < n ? start[j + 1] : duration;
    return { n, start, end, beatIdx };
  }

  /*
   * Aggregate the semitone spectrogram over each tatum (blend of mean and median across frames:
   * the median rejects drum transients and short passing notes), then fold into a treble chroma
   * and a bass chroma.
   */
  function tatumChroma(S, pk, tat) {
    const T = tat.n, fps = pk.fps, nF = pk.nFrames;
    const chroma = new Float32Array(T * 12), bass = new Float32Array(T * 12), energy = new Float32Array(T), tonal = new Float32Array(T);
    const wT = new Float32Array(N_SEMI), wB = new Float32Array(N_SEMI);
    for (let i = 0; i < N_SEMI; i++) {
      const m = SEMI_LO + i;
      const z = (m - 62) / 14;
      wT[i] = m >= 40 ? Math.exp(-0.5 * z * z) : 0;
      wB[i] = m < 28 ? 0 : (m < 33 ? 0.7 : (m <= 50 ? 1 : (m < 62 ? (62 - m) / 12 : 0)));
    }
    const agg = new Float32Array(N_SEMI);
    const tmp = new Float32Array(256);
    for (let j = 0; j < T; j++) {
      const s = tat.start[j], e = tat.end[j], len = e - s;
      let fa = Math.ceil((s + 0.15 * len) * fps), fb = Math.floor((e - 0.1 * len) * fps);
      if (fb < fa) fa = fb = Math.round((s + e) * 0.5 * fps);
      fa = clamp(fa, 0, nF - 1); fb = clamp(fb, fa, nF - 1);
      if (fb - fa + 1 > 256) fb = fa + 255;
      const nf = fb - fa + 1;
      let en = 0, tn = 0;
      for (let f = fa; f <= fb; f++) { en += pk.frameEnergy[f]; tn += pk.tonal[f]; }
      energy[j] = en / nf;
      tonal[j] = tn / nf;
      for (let i = 0; i < N_SEMI; i++) {
        let sum = 0;
        for (let f = 0; f < nf; f++) { const v = S[(fa + f) * N_SEMI + i]; tmp[f] = v; sum += v; }
        let med = sum / nf;
        if (nf >= 3) {
          // insertion sort (nf is small)
          for (let a = 1; a < nf; a++) {
            const v = tmp[a]; let b = a - 1;
            while (b >= 0 && tmp[b] > v) { tmp[b + 1] = tmp[b]; b--; }
            tmp[b + 1] = v;
          }
          med = nf & 1 ? tmp[nf >> 1] : 0.5 * (tmp[(nf >> 1) - 1] + tmp[nf >> 1]);
        }
        agg[i] = 0.5 * (sum / nf) + 0.5 * med;
      }
      const o = j * 12;
      for (let i = 0; i < N_SEMI; i++) {
        const pc = (SEMI_LO + i) % 12;
        chroma[o + pc] += wT[i] * agg[i];
        bass[o + pc] += wB[i] * agg[i];
      }
    }
    return { chroma, bass, energy, tonal };
  }

  // ------------------------------------------------------------------ chords

  let TEMPLATES = null;
  function chordTemplates() {
    if (TEMPLATES) return TEMPLATES;
    // each chord tone also contributes a little energy at its 3rd (fifth) and 5th (major third) harmonic
    const H3 = 0.2, H5 = 0.05;
    const t = new Float32Array(QUALITIES.length * 12);
    for (let q = 0; q < QUALITIES.length; q++) {
      const v = new Float64Array(12);
      for (const pc of QUALITY_PCS[q]) { v[pc] += 1; v[(pc + 7) % 12] += H3; v[(pc + 4) % 12] += H5; }
      let mean = 0;
      for (let i = 0; i < 12; i++) mean += v[i] / 12;
      let norm = 0;
      for (let i = 0; i < 12; i++) { v[i] -= mean; norm += v[i] * v[i]; }
      norm = Math.sqrt(norm);
      for (let i = 0; i < 12; i++) t[q * 12 + i] = v[i] / norm;
    }
    TEMPLATES = t;
    return t;
  }

  /* Diatonic membership: bonus[q*12 + root] in 0..1 for a given key. */
  function diatonicTable(tonic, mode) {
    const tab = new Float32Array(96);
    const set = (deg, quals, w) => {
      const r = (tonic + deg) % 12;
      for (const q of quals) tab[QUALITIES.indexOf(q) * 12 + r] = w;
    };
    if (mode === 'major') {
      set(0, ['maj', 'maj7'], 1); set(0, ['sus4'], 0.5);
      set(2, ['min', 'min7'], 1); set(4, ['min', 'min7'], 1);
      set(5, ['maj', 'maj7'], 1);
      set(7, ['maj', 'dom7'], 1); set(7, ['sus4'], 0.5);
      set(9, ['min', 'min7'], 1); set(11, ['dim', 'hdim'], 1);
    } else {
      set(0, ['min', 'min7'], 1); set(0, ['sus4'], 0.5);
      set(2, ['dim', 'hdim'], 1);
      set(3, ['maj', 'maj7'], 1);
      set(5, ['min', 'min7'], 1);
      set(7, ['min', 'min7', 'maj', 'dom7'], 1); set(7, ['sus4'], 0.5);
      set(8, ['maj', 'maj7'], 1);
      set(10, ['maj', 'dom7'], 1);
      set(11, ['dim'], 0.7);
    }
    return tab;
  }

  /*
   * Observation scores obs[t*97 + state]: Pearson correlation between the tatum chroma and the
   * chord template, plus bass-chroma support for the root, quality priors and (optionally) a
   * mild bonus for chords diatonic to the key.  Silent tatums force the 'N' state.
   */
  function chordObservations(tc, T, silent, keyTab) {
    const tpl = chordTemplates();
    const obs = new Float32Array(T * N_STATES);
    const c = new Float64Array(12);
    const LAMBDA_BASS = 0.3, BASS_THIRD = 0.45, BASS_FIFTH = 0.35, N_SCORE = 0.12, KEY_BONUS = 0.04, ROOT_EMPHASIS = 0.08;
    for (let t = 0; t < T; t++) {
      const o = t * N_STATES, co = t * 12;
      if (silent[t]) {
        for (let s = 0; s < STATE_N; s++) obs[o + s] = -1;
        obs[o + STATE_N] = 1;
        continue;
      }
      let mean = 0, cmax = 0;
      for (let i = 0; i < 12; i++) { mean += tc.chroma[co + i] / 12; if (tc.chroma[co + i] > cmax) cmax = tc.chroma[co + i]; }
      let norm = 0;
      for (let i = 0; i < 12; i++) { c[i] = tc.chroma[co + i] - mean; norm += c[i] * c[i]; }
      norm = Math.sqrt(norm);
      if (norm > 1e-9) for (let i = 0; i < 12; i++) c[i] /= norm; else c.fill(0);
      let bsum = 0;
      for (let i = 0; i < 12; i++) bsum += tc.bass[co + i];
      for (let q = 0; q < 8; q++) {
        const qo = q * 12;
        for (let r = 0; r < 12; r++) {
          let s = 0;
          for (let i = 0; i < 12; i++) s += tpl[qo + i] * c[(i + r) % 12];
          if (bsum > 0) {
            // bass on the root (mostly), or an inversion with the third / fifth in the bass
            const third = (r + QUALITY_PCS[q][1]) % 12, fifth = (r + QUALITY_PCS[q][2]) % 12;
            s += LAMBDA_BASS * (tc.bass[co + r] + BASS_THIRD * tc.bass[co + third] + BASS_FIFTH * tc.bass[co + fifth]) / bsum;
          }
          if (cmax > 0) s += ROOT_EMPHASIS * tc.chroma[co + r] / cmax;   // the root itself should sound
          s += QUALITY_PRIOR[q];
          if (keyTab) s += KEY_BONUS * keyTab[qo + r];
          obs[o + qo + r] = s;
        }
      }
      // noise / unpitched percussion: hardly any of the spectrum sits in sinusoidal peaks
      obs[o + STATE_N] = N_SCORE + 1.1 * clamp((0.06 - tc.tonal[t]) / 0.012, 0, 1);
    }
    return obs;
  }

  /* Viterbi with a time-varying change penalty (cheaper between qualities of the same root). */
  function viterbiChords(obs, T, changePen) {
    const S = N_STATES;
    const path = new Uint8Array(T);
    if (!T) return path;
    const psi = new Uint8Array(T * S);
    let delta = new Float32Array(S), next = new Float32Array(S);
    for (let s = 0; s < S; s++) delta[s] = obs[s];
    const rootBest = new Float32Array(12), rootArg = new Uint8Array(12);
    for (let t = 1; t < T; t++) {
      let best = -Infinity, bi = 0;
      for (let s = 0; s < S; s++) if (delta[s] > best) { best = delta[s]; bi = s; }
      for (let r = 0; r < 12; r++) {
        let b = -Infinity, a = 0;
        for (let q = 0; q < 8; q++) { const v = delta[q * 12 + r]; if (v > b) { b = v; a = q * 12 + r; } }
        rootBest[r] = b; rootArg[r] = a;
      }
      const pen = changePen[t];
      const o = t * S;
      for (let s = 0; s < S; s++) {
        let v = delta[s], from = s;
        const sw = best - pen;
        if (sw > v) { v = sw; from = bi; }
        if (s < STATE_N) {
          const r = s % 12;
          const sq = rootBest[r] - 0.8 * pen;
          if (sq > v) { v = sq; from = rootArg[r]; }
        }
        next[s] = v + obs[o + s];
        psi[o + s] = from;
      }
      const tmp = delta; delta = next; next = tmp;
    }
    let best = -Infinity, bi = 0;
    for (let s = 0; s < S; s++) if (delta[s] > best) { best = delta[s]; bi = s; }
    for (let t = T - 1; t >= 0; t--) { path[t] = bi; bi = psi[t * S + bi]; }
    return path;
  }

  /* Remove chord runs shorter than one beat (two tatums) by giving them to the better neighbour. */
  function enforceMinRun(path, obs, T) {
    for (let guard = 0; guard < 4 * T; guard++) {
      let changed = false;
      let i = 0;
      while (i < T) {
        let j = i;
        while (j + 1 < T && path[j + 1] === path[i]) j++;
        const len = j - i + 1;
        if (len < 2 && T > 2 && !(i === 0 && j === T - 1)) {
          const left = i > 0 ? path[i - 1] : -1, right = j + 1 < T ? path[j + 1] : -1;
          let pick;
          if (left < 0) pick = right;
          else if (right < 0) pick = left;
          else pick = obs[i * N_STATES + left] >= obs[i * N_STATES + right] ? left : right;
          path[i] = pick;
          changed = true;
        }
        i = j + 1;
      }
      if (!changed) break;
    }
    return path;
  }

  function decodeChords(obs, tat, T, beatPos, meter) {
    const pen = new Float32Array(T);
    // Evidence accumulates per tatum, so short tatums (fast or double-time beat grids) need a
    // proportionally larger change penalty to keep the same smoothing in seconds.
    const durs = new Float64Array(T);
    for (let t = 0; t < T; t++) durs[t] = tat.end[t] - tat.start[t];
    const scale = clamp(0.3 / Math.max(0.05, quantile(durs, 0.5)), 0.8, 1.7);
    for (let t = 0; t < T; t++) {
      const b = tat.beatIdx[t];
      let p;
      if (b < 0) p = 0.62;                                       // off-beat change
      else if (!beatPos) p = 0.38;
      else {
        const bp = beatPos[b];
        p = bp === 0 ? 0.28 : (meter === 4 && bp === 2 ? 0.36 : 0.46);
      }
      pen[t] = p * scale;
    }
    return enforceMinRun(viterbiChords(obs, T, pen), obs, T);
  }

  /*
   * Decide triad vs seventh chord inside every run of tatums that keeps the same root and the
   * same third.  The Viterbi labels are biased towards whichever chord tone happens to be loud;
   * here the seventh is compared with the chord's own third and fifth instead: it counts as
   * "clearly present" when it reaches SEVENTH_LEVEL of their mean level.  A tiny two/three
   * state Viterbi per run keeps real changes such as C -> C7.
   */
  const SEVENTH_LEVEL = 0.45, SEVENTH_SWITCH = 0.8;
  function refineSevenths(path, tc, clean, T) {
    const famOf = (q) => (q === 0 || q === 2 || q === 3 ? 0 : (q === 1 || q === 4 ? 1 : (q === 5 || q === 6 ? 2 : 3)));
    const OPTIONS = [
      { third: 4, fifth: 7, quals: [0, 2, 3], sevenths: [-1, 10, 11] },   // maj, dom7, maj7
      { third: 3, fifth: 7, quals: [1, 4], sevenths: [-1, 10] },          // min, min7
      { third: 3, fifth: 6, quals: [5, 6], sevenths: [-1, 10] }           // dim, hdim
    ];
    let i = 0;
    while (i < T) {
      const st = path[i];
      if (st >= STATE_N) { i++; continue; }
      const root = st % 12, fam = famOf((st / 12) | 0);
      let j = i;
      while (j + 1 < T && path[j + 1] < STATE_N && path[j + 1] % 12 === root && famOf((path[j + 1] / 12) | 0) === fam) j++;
      if (fam < 3) {
        const opt = OPTIONS[fam];
        const n = j - i + 1, K = opt.quals.length;
        // per-tatum reference level: mean of third and fifth (sum-normalised chroma)
        const ref = new Float64Array(n);
        let refRun = 0;
        const norm = new Float64Array(n);
        for (let t = 0; t < n; t++) {
          let sum = 0;
          const o = (i + t) * 12;
          for (let k = 0; k < 12; k++) sum += tc.chroma[o + k];
          norm[t] = sum > 0 ? 1 / sum : 0;
          ref[t] = 0.5 * (tc.chroma[o + (root + opt.third) % 12] + tc.chroma[o + (root + opt.fifth) % 12]) * norm[t];
          refRun += ref[t] / n;
        }
        // Viterbi over {triad, seventh variants}
        const psi = new Uint8Array(n * K);
        let delta = new Float64Array(K), next = new Float64Array(K);
        const score = (t, k) => {
          if (k === 0) return 0;
          const o = (i + t) * 12;
          const lvl = clean[o + (root + opt.sevenths[k]) % 12] * norm[t];
          const r = lvl / Math.max(ref[t], 0.5 * refRun, 1e-9);
          return (r > 1.5 ? 1.5 : r) - SEVENTH_LEVEL;
        };
        for (let k = 0; k < K; k++) delta[k] = score(0, k);
        for (let t = 1; t < n; t++) {
          for (let k = 0; k < K; k++) {
            let best = delta[k], from = k;
            for (let m = 0; m < K; m++) if (m !== k && delta[m] - SEVENTH_SWITCH > best) { best = delta[m] - SEVENTH_SWITCH; from = m; }
            next[k] = best + score(t, k);
            psi[t * K + k] = from;
          }
          const tmp = delta; delta = next; next = tmp;
        }
        let k = 0;
        for (let m = 1; m < K; m++) if (delta[m] > delta[k]) k = m;
        for (let t = n - 1; t >= 0; t--) { path[i + t] = opt.quals[k] * 12 + root; k = psi[t * K + k]; }
      }
      i = j + 1;
    }
    return path;
  }

  // ------------------------------------------------------------------ key

  const KS_MAJOR = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
  const KS_MINOR = [6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];

  function pearson12(a, b, rot) {
    let ma = 0, mb = 0;
    for (let i = 0; i < 12; i++) { ma += a[i]; mb += b[i]; }
    ma /= 12; mb /= 12;
    let num = 0, da = 0, db = 0;
    for (let i = 0; i < 12; i++) {
      const x = a[(i + rot) % 12] - ma, y = b[i] - mb;
      num += x * y; da += x * x; db += y * y;
    }
    return da > 0 && db > 0 ? num / Math.sqrt(da * db) : 0;
  }

  /* Weight of chord (q, root) when the key is (tonic, mode): tonal function strength. */
  function chordKeyWeight(q, root, tonic, mode) {
    const deg = (root - tonic + 12) % 12;
    const name = QUALITIES[q];
    const majLike = name === 'maj' || name === 'maj7' || name === 'dom7' || name === 'sus4';
    const minLike = name === 'min' || name === 'min7';
    const dimLike = name === 'dim' || name === 'hdim';
    if (mode === 'major') {
      if (deg === 0) return name === 'maj' || name === 'maj7' ? 1 : (name === 'sus4' ? 0.6 : (name === 'dom7' ? 0.5 : -0.4));
      if (deg === 7) return majLike && name !== 'maj7' ? 0.8 : (name === 'maj7' ? 0.2 : -0.2);
      if (deg === 5) return name === 'maj' || name === 'maj7' ? 0.7 : (minLike ? 0.1 : 0);
      if (deg === 9) return minLike ? 0.5 : -0.2;
      if (deg === 2) return minLike ? 0.5 : (name === 'dom7' ? 0.1 : -0.2);
      if (deg === 4) return minLike ? 0.3 : -0.2;
      if (deg === 11) return dimLike ? 0.4 : -0.3;
      return -0.3;
    }
    if (deg === 0) return minLike ? 1 : (name === 'sus4' ? 0.5 : -0.4);
    if (deg === 7) return name === 'maj' || name === 'dom7' || name === 'sus4' ? 0.8 : (minLike ? 0.5 : -0.2);
    if (deg === 5) return minLike ? 0.7 : (majLike ? 0.1 : -0.1);
    if (deg === 2) return dimLike ? 0.6 : -0.2;
    if (deg === 3) return name === 'maj' || name === 'maj7' ? 0.4 : -0.2;
    if (deg === 8) return name === 'maj' || name === 'maj7' ? 0.5 : -0.2;
    if (deg === 10) return name === 'maj' || name === 'dom7' ? 0.45 : -0.2;
    if (deg === 11) return name === 'dim' ? 0.4 : -0.3;
    return -0.3;
  }

  function estimateKey(tc, tat, path, silent) {
    const T = tat.n;
    const g = new Float64Array(12);
    const chordDur = new Float64Array(96);
    let total = 0, firstState = -1, lastState = -1;
    for (let t = 0; t < T; t++) {
      if (silent[t]) continue;
      const d = tat.end[t] - tat.start[t];
      let s = 0;
      for (let i = 0; i < 12; i++) s += tc.chroma[t * 12 + i];
      if (s > 0) for (let i = 0; i < 12; i++) g[i] += d * tc.chroma[t * 12 + i] / s;
      const st = path[t];
      if (st < STATE_N) {
        chordDur[st] += d; total += d;
        if (firstState < 0) firstState = st;
        lastState = st;
      }
    }
    const scores = new Float64Array(24), ksAll = new Float64Array(24), chAll = new Float64Array(24);
    let best = 0;
    for (let k = 0; k < 24; k++) {
      const tonic = k % 12, mode = k < 12 ? 'major' : 'minor';
      const ks = pearson12(g, k < 12 ? KS_MAJOR : KS_MINOR, tonic);
      let h = 0;
      if (total > 0) {
        for (let s = 0; s < 96; s++) if (chordDur[s] > 0) h += chordDur[s] * chordKeyWeight((s / 12) | 0, s % 12, tonic, mode);
        h /= total;
        // songs tend to start and (especially) end on the tonic chord
        const tonicLike = (s) => s >= 0 && s % 12 === tonic && chordKeyWeight((s / 12) | 0, tonic, tonic, mode) >= 0.9;
        if (tonicLike(lastState)) h += 0.06;
        if (tonicLike(firstState)) h += 0.04;
      }
      ksAll[k] = ks; chAll[k] = h;
      scores[k] = 0.45 * ks + 0.55 * h;
      if (scores[k] > scores[best]) best = k;
    }
    let second = -Infinity;
    for (let k = 0; k < 24; k++) if (k !== best && scores[k] > second) second = scores[k];
    const margin = scores[best] - second;
    // little harmonic material (a few seconds) cannot establish a key with much certainty
    const evidence = clamp(total / 12, 0.25, 1);
    const conf = total > 0 ? evidence * clamp(0.5 * clamp(margin / 0.2, 0, 1) + 0.5 * clamp(scores[best] / 0.75, 0, 1), 0, 1) : 0;
    return { tonic: best % 12, mode: best < 12 ? 'major' : 'minor', confidence: conf, scores, ks: ksAll, ch: chAll };
  }

  /*
   * True when the harmonic rhythm and the low drums sit on the off-beats of the tracked grid:
   * most chord (root) changes start half-way between beats AND the low-band onset accents are
   * at least as strong there as on the beats.
   */
  function halfBeatShiftNeeded(beats, tat, path, onset) {
    let on = 0, off = 0;
    for (let t = 1; t < tat.n; t++) {
      if (path[t] === path[t - 1] || path[t] === STATE_N || path[t - 1] === STATE_N) continue;
      if ((path[t] % 12) === (path[t - 1] % 12)) continue;
      if (tat.beatIdx[t] >= 0) on++; else off++;
    }
    if (off < 5 || off < 2.5 * on) return false;
    const reach = Math.max(1, Math.round(onset.fps * 0.045));
    const accent = (time) => {
      const f = Math.round((time + ONSET_LATENCY) * onset.fps);
      let m = 0;
      for (let j = Math.max(0, f - reach); j <= Math.min(onset.nFrames - 1, f + reach); j++) if (onset.low[j] > m) m = onset.low[j];
      return m;
    };
    let lfOn = 0, lfOff = 0;
    for (let i = 0; i + 1 < beats.length; i++) {
      lfOn += accent(beats[i]);
      lfOff += accent(0.5 * (beats[i] + beats[i + 1]));
    }
    return lfOff >= 0.8 * lfOn;
  }

  // ------------------------------------------------------------------ meter / downbeats

  /*
   * Bar phase from chord changes and low-frequency accents.  Assumes 4/4 unless a period of
   * three beats explains the accents clearly better.
   */
  function estimateDownbeats(beats, tat, path, onset, beatConf) {
    const K = beats.length;
    if (K < 2) return { meter: 4, phase: 0, beatPos: new Int8Array(K) };
    const feat = new Float64Array(K), cc = new Float64Array(K), lf = new Float64Array(K);
    // chord changes on beats (changes on the preceding off-beat count as anticipations)
    let first = true;
    for (let t = 0; t < tat.n; t++) {
      if (path[t] === STATE_N) continue;
      // t = 0 only counts when the music starts right away (songs usually start on a bar line)
      if (t > 0 && path[t] === path[t - 1]) continue;
      const rootChange = t === 0 || path[t - 1] === STATE_N || (path[t] % 12) !== (path[t - 1] % 12);
      // long chords tend to start on bar lines: weight the change by the new chord's length (up to a bar)
      let run = 1;
      while (t + run < tat.n && path[t + run] === path[t] && run < 8) run++;
      let w = (rootChange ? 1 : 0.5) * (0.25 + 0.75 * Math.min(1, run / 8));
      if (first) { w *= 3; first = false; }       // the harmony almost always enters on a bar line
      let b = tat.beatIdx[t];
      if (b >= 0) cc[b] += w;
      else if (t + 1 < tat.n && tat.beatIdx[t + 1] >= 0) cc[tat.beatIdx[t + 1]] += 0.6 * w;
    }
    // low-band onset accent near each beat
    const reach = Math.max(1, Math.round(onset.fps * 0.045));
    let lfMean = 0;
    for (let i = 0; i < K; i++) {
      const f = Math.round((beats[i] + ONSET_LATENCY) * onset.fps);
      let m = 0;
      for (let j = Math.max(0, f - reach); j <= Math.min(onset.nFrames - 1, f + reach); j++) if (onset.low[j] > m) m = onset.low[j];
      lf[i] = m; lfMean += m / K;
    }
    // the accent is saturated: it separates kick beats from backbeats, while telling beat 1 from
    // beat 3 is left to the harmony (the level of a kick is not a reliable cue for that)
    for (let i = 0; i < K; i++) feat[i] = cc[i] + (lfMean > 0 ? 0.5 * Math.min(1.5, lf[i] / lfMean) : 0);
    const phaseScore = (m) => {
      let best = -Infinity, bp = 0, all = 0;
      for (let i = 0; i < K; i++) all += feat[i];
      for (let ph = 0; ph < m; ph++) {
        let s = 0, c = 0, s2 = 0;
        for (let i = ph; i < K; i += m) { s += feat[i]; c++; }
        if (m === 4) for (let i = (ph + 2) % 4; i < K; i += 4) s2 += feat[i];
        const v = c > 0 ? (s + 0.3 * s2) / c : 0;
        if (v > best) { best = v; bp = ph; }
      }
      const mean = all / K;
      let pure = 0, c = 0;
      for (let i = bp; i < K; i += m) { pure += feat[i]; c++; }
      return { phase: bp, contrast: mean > 0 && c > 0 ? (pure / c) / mean : 1 };
    };
    const p4 = phaseScore(4), p3 = phaseScore(3), p2 = phaseScore(2);
    let meter = 4, phase = p4.phase;
    if (beatConf > 0.4 && K >= 24 && p3.contrast > 1.6 && p3.contrast > 1.35 * p4.contrast && p3.contrast > 1.35 * p2.contrast) {
      meter = 3; phase = p3.phase;
    }
    const beatPos = new Int8Array(K);
    for (let i = 0; i < K; i++) beatPos[i] = (((i - phase) % meter) + meter) % meter;
    return { meter, phase, beatPos, contrast4: p4.contrast, contrast3: p3.contrast, cc, lf };
  }

  // ------------------------------------------------------------------ melody

  /*
   * Predominant melody: harmonic-summation salience (Salamon & Gomez style, 4 bins/semitone,
   * MIDI 50..86) from a 93 ms STFT, Viterbi contour tracking with an unvoiced state, then
   * quantisation to notes.  Returns [] when the result does not look trustworthy.
   */
  function extractMelody(y, sr, tuningCents, duration) {
    const N = 1024, NF = 2048, hop = 256, half = NF >> 1;
    const len = y.length;
    const nFrames = Math.floor(len / hop) + 1;
    const fps = sr / hop;
    const BPS = 4, P_LO = 50, P_HI = 86, NB = (P_HI - P_LO) * BPS + 1;
    const NH = 8, ALPHA = 0.8;
    if (nFrames < 8) return { notes: [], confidence: 0 };
    const binHz = sr / NF;
    const kLo = Math.max(2, Math.floor(130 / binHz)), kHi = Math.min(half - 2, Math.ceil(5200 / binHz));
    const rf = createRFFT(NF);
    const win = hann(N);
    const frame = new Float64Array(NF), pw = new Float64Array(half + 1);
    const sal = new Float32Array(nFrames * NB);
    const hOff = new Float64Array(NH + 1), hW = new Float64Array(NH + 1);
    for (let h = 1; h <= NH; h++) { hOff[h] = 12 * Math.log(h) / Math.LN2; hW[h] = Math.pow(ALPHA, h - 1); }
    const LOG2_440 = Math.log(440) / Math.LN2;
    const tune = tuningCents / 100;
    const frameMax = new Float32Array(nFrames);
    const halfN = N >> 1;
    for (let t = 0; t < nFrames; t++) {
      const start = t * hop - halfN;
      const lo = start < 0 ? -start : 0;
      const hi = start + N > len ? len - start : N;
      for (let i = 0; i < lo; i++) frame[i] = 0;
      for (let i = lo; i < hi; i++) frame[i] = y[start + i] * win[i];
      for (let i = hi < lo ? lo : hi; i < N; i++) frame[i] = 0;
      // frame[N..NF) stays zero (zero padding)
      rfftPower(rf, frame, pw);
      let mx = 0;
      for (let k = kLo; k <= kHi; k++) if (pw[k] > mx) mx = pw[k];
      if (!(mx > 0)) continue;
      const thr = mx * 2.5e-5;                     // -46 dB
      const off = t * NB;
      let fm = 0;
      for (let k = kLo; k <= kHi; k++) {
        const b = pw[k];
        if (b > thr && b > pw[k - 1] && b >= pw[k + 1]) {
          const la = Math.log(pw[k - 1] + 1e-60), lb = Math.log(b), lc = Math.log(pw[k + 1] + 1e-60);
          const den = la - 2 * lb + lc;
          let p = den < 0 ? 0.5 * (la - lc) / den : 0;
          if (p > 0.5) p = 0.5; else if (p < -0.5) p = -0.5;
          const a = Math.exp(0.5 * (lb - 0.25 * (la - lc) * p));
          const pitch = 69 + 12 * (Math.log((k + p) * binHz) / Math.LN2 - LOG2_440) - tune;
          for (let h = 1; h <= NH; h++) {
            const pos = (pitch - hOff[h] - P_LO) * BPS;
            if (pos < -2) break;
            if (pos > NB + 1) continue;
            const c = Math.round(pos);
            const w = a * hW[h];
            for (let d = -1; d <= 1; d++) {
              const i = c + d;
              if (i < 0 || i >= NB) continue;
              const cw = Math.cos(Math.PI * (i - pos) / (2 * BPS) * 2);   // cos over +-0.5 semitone
              if (cw > 0) sal[off + i] += w * cw * cw;
            }
          }
        }
      }
      for (let i = 0; i < NB; i++) if (sal[off + i] > fm) fm = sal[off + i];
      frameMax[t] = fm;
    }
    const s95 = quantile(frameMax, 0.95);
    if (!(s95 > 0)) return { notes: [], confidence: 0 };

    // ---- Viterbi over pitch bins + unvoiced state
    const U = NB, S = NB + 1;
    const J = 2 * BPS;                             // smooth moves up to +-2 semitones per frame
    const C_STEP = 0.022, C_JUMP = 0.3, C_UV = 0.3, E_UNVOICED = 0.3;
    const inv = 1 / s95;
    const tilt = new Float32Array(NB);
    for (let i = 0; i < NB; i++) tilt[i] = 0.8 + 0.4 * i / (NB - 1);
    let delta = new Float32Array(S), next = new Float32Array(S);
    const psi = new Uint8Array(nFrames * S);
    for (let i = 0; i < NB; i++) delta[i] = Math.min(1.5, sal[i] * inv) * tilt[i];
    delta[U] = E_UNVOICED;
    for (let t = 1; t < nFrames; t++) {
      const off = t * NB, po = t * S;
      let bestAll = -Infinity, bestArg = 0;
      for (let i = 0; i < NB; i++) if (delta[i] > bestAll) { bestAll = delta[i]; bestArg = i; }
      const fromU = delta[U] - C_UV;
      for (let j = 0; j < NB; j++) {
        let v = bestAll - C_JUMP, from = bestArg;
        if (fromU > v) { v = fromU; from = U; }
        const a = j - J < 0 ? 0 : j - J, b = j + J >= NB ? NB - 1 : j + J;
        for (let i = a; i <= b; i++) {
          const c = delta[i] - C_STEP * (i > j ? i - j : j - i);
          if (c > v) { v = c; from = i; }
        }
        let em = sal[off + j] * inv;
        if (em > 1.5) em = 1.5;
        next[j] = v + em * tilt[j];
        psi[po + j] = from;
      }
      let vu = delta[U], fu = U;
      if (bestAll - C_UV > vu) { vu = bestAll - C_UV; fu = bestArg; }
      next[U] = vu + E_UNVOICED;
      psi[po + U] = fu;
      const tmp = delta; delta = next; next = tmp;
    }
    const path = new Uint8Array(nFrames);
    {
      let bi = 0, bv = -Infinity;
      for (let s = 0; s < S; s++) if (delta[s] > bv) { bv = delta[s]; bi = s; }
      for (let t = nFrames - 1; t >= 0; t--) { path[t] = bi; bi = psi[t * S + bi]; }
    }

    // ---- per-frame pitch (refined), salience and prominence against the strongest unrelated peak
    // (bins at harmonic intervals from the tracked pitch are "ghosts" of the same tone, not rivals)
    const related = new Uint8Array(NB);
    for (let d = 0; d < NB; d++) {
      if (d <= 6) { related[d] = 1; continue; }
      for (const iv of [7, 12, 19, 24, 28, 31]) if (Math.abs(d - iv * BPS) <= 2) related[d] = 1;
    }
    const pit = new Float32Array(nFrames), sv = new Float32Array(nFrames), prom = new Float32Array(nFrames);
    for (let t = 0; t < nFrames; t++) {
      const b = path[t];
      if (b === U) { pit[t] = -1; continue; }
      const off = t * NB;
      let num = 0, den = 0;
      for (let d = -2; d <= 2; d++) {
        const i = b + d;
        if (i < 0 || i >= NB) continue;
        num += sal[off + i] * i; den += sal[off + i];
      }
      const pb = den > 0 ? num / den : b;
      pit[t] = P_LO + pb / BPS;
      const s0 = sal[off + b];
      sv[t] = s0 * inv;
      let other = 0;
      for (let i = 0; i < NB; i++) {
        if (related[i > b ? i - b : b - i]) continue;
        if (sal[off + i] > other) other = sal[off + i];
      }
      prom[t] = s0 + other > 0 ? s0 / (s0 + other) : 0;
    }

    // ---- notes: sticky semitone labels inside each voiced run
    const label = new Int16Array(nFrames).fill(-1);
    for (let t = 0; t < nFrames; t++) {
      if (pit[t] < 0) continue;
      const r = Math.round(pit[t]);
      if (t > 0 && label[t - 1] >= 0 && Math.abs(pit[t] - label[t - 1]) <= 0.62) label[t] = label[t - 1];
      else label[t] = r;
    }
    const minFrames = Math.max(2, Math.round(0.115 * fps));
    // absorb very short runs into an adjacent run a semitone or two away (glides, ornaments)
    for (let pass = 0; pass < 3; pass++) {
      let i = 0;
      while (i < nFrames) {
        if (label[i] < 0) { i++; continue; }
        let j = i;
        while (j + 1 < nFrames && label[j + 1] === label[i]) j++;
        if (j - i + 1 < minFrames) {
          const l = i > 0 ? label[i - 1] : -1, r = j + 1 < nFrames ? label[j + 1] : -1;
          let pick = -1;
          const dl = l >= 0 ? Math.abs(l - label[i]) : 99, dr = r >= 0 ? Math.abs(r - label[i]) : 99;
          if (dl <= 2 || dr <= 2) pick = dl <= dr ? l : r;
          for (let k = i; k <= j; k++) label[k] = pick;
        }
        i = j + 1;
      }
    }
    const raw = [];
    {
      let i = 0;
      while (i < nFrames) {
        if (label[i] < 0) { i++; continue; }
        let j = i;
        while (j + 1 < nFrames && label[j + 1] === label[i]) j++;
        const nfr = j - i + 1;
        if (nfr >= minFrames) {
          let ms = 0, mp = 0;
          for (let k = i; k <= j; k++) { ms += sv[k]; mp += prom[k]; }
          raw.push({ a: i, b: j, midi: label[i], sal: ms / nfr, prom: mp / nfr });
        }
        i = j + 1;
      }
    }
    if (!raw.length) return { notes: [], confidence: 0 };
    // Register filter: the melody is one stream.  Notes far outside the local register (median
    // pitch of the notes within +-8 s, weighted by duration x salience) are almost always
    // accompaniment picked up while the melody rests.
    const mids = raw.map((n) => 0.5 * (n.a + n.b) / fps);
    const keep = new Uint8Array(raw.length);
    const pool = [];
    for (let i = 0; i < raw.length; i++) {
      pool.length = 0;
      let wTot = 0;
      for (let j = 0; j < raw.length; j++) {
        if (Math.abs(mids[j] - mids[i]) > 8) continue;
        const w = (raw[j].b - raw[j].a + 1) * raw[j].sal;
        pool.push([raw[j].midi, w]); wTot += w;
      }
      pool.sort((x, y) => x[0] - y[0]);
      let acc = 0, ref = raw[i].midi;
      for (let k = 0; k < pool.length; k++) { acc += pool[k][1]; if (acc >= 0.5 * wTot) { ref = pool[k][0]; break; } }
      keep[i] = raw[i].midi >= ref - 9 && raw[i].midi <= ref + 14 ? 1 : 0;
    }
    const notes = [];
    let cSum = 0, cDur = 0;
    for (let i = 0; i < raw.length; i++) {
      const n = raw[i];
      const conf = clamp((n.prom - 0.5) / 0.22, 0, 1) * clamp(n.sal / 0.5, 0, 1);
      const d = n.b - n.a + 1;
      cSum += conf * d; cDur += d;
      if (!keep[i]) continue;
      notes.push({
        start: round5(clamp((n.a - 0.5) / fps, 0, duration)),
        end: round5(clamp((n.b + 0.5) / fps, 0, duration)),
        midi: n.midi,
        confidence: round3(conf)
      });
    }
    // An accompaniment-only texture makes the tracker hop between chord tones: many large leaps
    // between back-to-back notes.  A real melodic line moves mostly by step.
    let leaps = 0, pairs = 0;
    for (let i = 1; i < notes.length; i++) {
      if (notes[i].start - notes[i - 1].end > 0.12) continue;
      pairs++;
      if (Math.abs(notes[i].midi - notes[i - 1].midi) >= 7) leaps++;
    }
    const leapRate = pairs >= 4 ? leaps / pairs : 0;
    const overall = (cDur > 0 ? cSum / cDur : 0) * (1 - clamp((leapRate - 0.1) / 0.3, 0, 1));
    const voicedFrac = cDur / nFrames;
    return { notes, confidence: overall, voicedFrac, leapRate };
  }

  // ------------------------------------------------------------------ loudness

  function energyCurve(y, sr, duration) {
    const win = Math.max(1, Math.round(sr * 0.25));
    const n = Math.max(1, Math.ceil(y.length / win));
    const rms = new Float32Array(n);
    let mx = 0;
    for (let i = 0; i < n; i++) {
      const a = i * win, b = Math.min(y.length, a + win);
      let s = 0;
      for (let k = a; k < b; k++) s += y[k] * y[k];
      rms[i] = b > a ? Math.sqrt(s / (b - a)) : 0;
      if (rms[i] > mx) mx = rms[i];
    }
    const out = [];
    for (let i = 0; i < n; i++) {
      const t = Math.min(duration, (i + 0.5) * win / sr);
      out.push({ t: round3(t), rms: mx > 0 ? round3(rms[i] / mx) : 0 });
    }
    return { list: out, rms, max: mx, step: win / sr };
  }

  /* Coarse loudness sections: boundaries where the smoothed level changes markedly. */
  function loudnessSections(en, duration, barTimes) {
    const n = en.rms.length;
    if (!(en.max > 0) || n < 2) return [];
    const perSec = 1 / en.step;
    const sm = movingAverage(en.rms, Math.round(perSec * 2));
    const W = Math.max(2, Math.round(perSec * 6));
    const nov = new Float32Array(n);
    const cs = new Float64Array(n + 1);
    for (let i = 0; i < n; i++) cs[i + 1] = cs[i] + sm[i];
    for (let i = 2; i < n - 2; i++) {
      const a0 = Math.max(0, i - W), b1 = Math.min(n, i + W);
      const before = (cs[i] - cs[a0]) / (i - a0), after = (cs[b1] - cs[i]) / (b1 - i);
      nov[i] = Math.abs(after - before) / (Math.max(after, before) + 0.02 * en.max);
    }
    const minGap = Math.round(perSec * 8);
    const cands = [];
    for (let i = 2; i < n - 2; i++) {
      if (nov[i] < 0.28) continue;
      let isMax = true;
      for (let j = Math.max(0, i - minGap); j <= Math.min(n - 1, i + minGap); j++) {
        if (nov[j] > nov[i] || (nov[j] === nov[i] && j < i)) { isMax = false; break; }
      }
      if (isMax) cands.push(i * en.step);
    }
    const bounds = [0];
    for (let t of cands) {
      if (barTimes && barTimes.length) {
        let best = t, bd = 1.5;
        for (let k = 0; k < barTimes.length; k++) { const d = Math.abs(barTimes[k] - t); if (d < bd) { bd = d; best = barTimes[k]; } }
        t = best;
      }
      if (t - bounds[bounds.length - 1] >= 6 && duration - t >= 6) bounds.push(t);
    }
    bounds.push(duration);
    const secs = [];
    let mxLevel = 0;
    for (let i = 0; i + 1 < bounds.length; i++) {
      const a = Math.floor(bounds[i] / en.step), b = Math.min(n, Math.max(a + 1, Math.ceil(bounds[i + 1] / en.step)));
      let s = 0;
      for (let k = a; k < b; k++) s += en.rms[k];
      const level = s / (b - a);
      if (level > mxLevel) mxLevel = level;
      secs.push({ start: round5(bounds[i]), end: round5(bounds[i + 1]), level });
    }
    for (const s of secs) s.level = mxLevel > 0 ? round3(s.level / mxLevel) : 0;
    return secs;
  }

  // ------------------------------------------------------------------ result assembly

  function emptyResult(duration, sampleRate, energyList) {
    const beats = [];
    const period = 60 / DEFAULT_BPM;
    for (let t = 0; t < duration - 1e-6; t += period) beats.push(round5(t));
    const downbeats = [];
    for (let i = 0; i < beats.length; i += 4) downbeats.push(i);
    return {
      duration, sampleRate,
      tempo: DEFAULT_BPM,
      beatConfidence: 0,
      beats,
      meter: 4,
      downbeats,
      tuningCents: 0,
      key: { tonic: 0, mode: 'major', confidence: 0 },
      chords: duration > 0 ? [{ start: 0, end: duration, root: -1, quality: 'N', bass: -1, confidence: 1 }] : [],
      melody: [],
      energy: energyList || [],
      sections: []
    };
  }

  function buildChordSegments(path, obs, tc, tat, duration) {
    const T = tat.n;
    const segs = [];
    let i = 0;
    while (i < T) {
      let j = i;
      while (j + 1 < T && path[j + 1] === path[i]) j++;
      const st = path[i];
      let conf = 0;
      const bassAcc = new Float64Array(12);
      for (let t = i; t <= j; t++) {
        const o = t * N_STATES;
        // margin against the best chord on a different root
        let other = -Infinity;
        for (let s = 0; s < N_STATES; s++) {
          if (s === st) continue;
          if (st < STATE_N && s < STATE_N && s % 12 === st % 12) continue;
          if (obs[o + s] > other) other = obs[o + s];
        }
        conf += 1 / (1 + Math.exp(-10 * (obs[o + st] - other)));
        let bs = 0;
        for (let k = 0; k < 12; k++) bs += tc.bass[t * 12 + k];
        if (bs > 0) for (let k = 0; k < 12; k++) bassAcc[k] += tc.bass[t * 12 + k] / bs;
      }
      conf /= (j - i + 1);
      let root = -1, quality = 'N', bass = -1;
      if (st < STATE_N) {
        const q = (st / 12) | 0;
        root = st % 12; quality = QUALITIES[q];
        bass = root;
        // inversion: another chord tone clearly dominates the bass register
        let bv = bassAcc[root];
        for (const iv of QUALITY_PCS[q]) {
          const pc = (root + iv) % 12;
          if (bassAcc[pc] > 1.6 * bv && bassAcc[pc] > 1.6 * bassAcc[bass] * (bass === root ? 1 : 0.625)) { bass = pc; }
        }
      }
      segs.push({
        start: i === 0 ? 0 : round5(tat.start[i]),
        end: j === T - 1 ? duration : round5(tat.end[j]),
        root, quality, bass,
        confidence: round3(clamp(conf, 0, 1))
      });
      i = j + 1;
    }
    return segs;
  }

  function analyze(pcm, sampleRate, options, onProgress) {
    options = options || {};
    const progress = (stage, fraction) => {
      if (typeof onProgress === 'function') { try { onProgress(stage, fraction); } catch (e) { /* ignore listener errors */ } }
    };
    if (!pcm || typeof pcm.length !== 'number') pcm = new Float32Array(0);
    const sr = (typeof sampleRate === 'number' && isFinite(sampleRate) && sampleRate >= 2000 && sampleRate <= 768000) ? sampleRate : 44100;
    let maxDur = MAX_SECONDS;
    if (typeof options.maxDuration === 'number' && options.maxDuration > 0) maxDur = Math.min(maxDur, options.maxDuration);
    const n = Math.min(pcm.length, Math.floor(maxDur * sr));
    const duration = n / sr;
    progress('decode', 0.01);

    // ---- 1. conditioning + resampling
    const cond = conditionInput(pcm, n);
    if (n < 16 || !(cond.peak > 1e-7)) {
      const steps = Math.max(0, Math.ceil(duration / 0.25));
      const el = [];
      for (let i = 0; i < steps; i++) el.push({ t: round3(Math.min(duration, (i + 0.5) * 0.25)), rms: 0 });
      progress('done', 1);
      return emptyResult(duration, sr, el);
    }
    const y22 = resample(cond.x, n, sr, SR_ONSET, cond.mean, 1 / cond.peak);
    dcBlock(y22, SR_ONSET);
    const y11 = resample(y22, y22.length, SR_ONSET, SR_HARM, 0, 1);
    progress('resample', 0.12);

    const en = energyCurve(y22, SR_ONSET, duration);
    if (y22.length < 64 || !(en.max > 1e-6)) { progress('done', 1); return emptyResult(duration, sr, en.list); }

    // ---- 2. beats
    const onset = onsetStrength(y22, SR_ONSET);
    progress('onsets', 0.3);
    const bt = trackBeats(onset, duration);
    progress('beats', 0.36);

    // ---- 3. harmonic content
    const pk = harmonicPeaks(y11, SR_HARM);
    const tuning = estimateTuning(pk);
    const S = semitoneSpectrogram(pk, tuning.cents);
    progress('spectrum', 0.62);

    // ---- 4. chords, key, bars
    let beats = bt.beats;
    const firstPass = (beatList) => {
      const tat = buildTatums(beatList, duration);
      const T = tat.n;
      const tc = tatumChroma(S, pk, tat);
      const loud = quantile(tc.energy, 0.95);
      const silent = new Uint8Array(T);
      for (let t = 0; t < T; t++) {
        let cs = 0;
        for (let i = 0; i < 12; i++) cs += tc.chroma[t * 12 + i];
        if (!(tc.energy[t] > loud * 3e-5) || !(cs > 0)) silent[t] = 1;
      }
      const obs = chordObservations(tc, T, silent, null);
      const path = decodeChords(obs, tat, T, null, 4);
      return { tat, T, tc, silent, obs, path };
    };
    let hp = firstPass(beats);
    if (bt.confidence > 0.3 && halfBeatShiftNeeded(beats, hp.tat, hp.path, onset)) {
      // The tracker locked onto the off-beats (typically the snare when the tempo came out
      // halved): chords change, and the low drums hit, half-way between the beats.  Shift.
      const shifted = [];
      const K = beats.length;
      const d0 = K > 1 ? beats[1] - beats[0] : bt.period;
      if (beats[0] - d0 / 2 >= 0) shifted.push(beats[0] - d0 / 2);
      for (let i = 0; i + 1 < K; i++) shifted.push(0.5 * (beats[i] + beats[i + 1]));
      const dl = K > 1 ? beats[K - 1] - beats[K - 2] : bt.period;
      if (beats[K - 1] + dl / 2 < duration) shifted.push(beats[K - 1] + dl / 2);
      if (shifted.length >= 2) { beats = shifted; hp = firstPass(beats); }
    }
    const tat = hp.tat, T = hp.T, tc = hp.tc, silent = hp.silent;
    let obs = hp.obs, path = hp.path;
    const key = estimateKey(tc, tat, path, silent);
    let bars = estimateDownbeats(beats, tat, path, onset, bt.confidence);
    obs = chordObservations(tc, T, silent, diatonicTable(key.tonic, key.mode));
    path = decodeChords(obs, tat, T, bars.beatPos, bars.meter);
    const clean = tatumChroma(reduceOvertones(S, pk.nFrames), pk, tat).chroma;
    path = enforceMinRun(refineSevenths(path, tc, clean, T), obs, T);
    bars = estimateDownbeats(beats, tat, path, onset, bt.confidence);
    const chords = buildChordSegments(path, obs, tc, tat, duration);
    const downbeats = [];
    for (let i = 0; i < beats.length; i++) if (bars.beatPos[i] === 0) downbeats.push(i);
    progress('chords', 0.72);

    // ---- 5. melody
    const mel = extractMelody(y11, SR_HARM, tuning.cents, duration);
    const melody = mel.confidence >= 0.3 ? mel.notes : [];
    progress('melody', 0.96);

    // ---- 6. loudness sections
    const barTimes = downbeats.map((i) => beats[i]);
    const sections = loudnessSections(en, duration, bt.confidence > 0.3 ? barTimes : null);
    progress('done', 1);

    const result = {
      duration, sampleRate: sr,
      tempo: round3(bt.tempo),
      beatConfidence: round3(clamp(bt.confidence, 0, 1)),
      beats: beats.map(round5),
      meter: bars.meter,
      downbeats,
      tuningCents: Math.round(tuning.cents * 10) / 10,
      key: { tonic: key.tonic, mode: key.mode, confidence: round3(key.confidence) },
      chords,
      melody,
      energy: en.list,
      sections
    };
    if (options.debug) {
      const top = [];
      for (let t = 0; t < T; t++) {
        const arr = [];
        for (let st = 0; st < N_STATES; st++) arr.push([st, obs[t * N_STATES + st]]);
        arr.sort((a, b) => b[1] - a[1]);
        top.push({ start: tat.start[t], on: tat.beatIdx[t] >= 0, chosen: path[t], top: arr.slice(0, 5), tonal: tc.tonal[t], chroma: Array.from(tc.chroma.subarray(t * 12, t * 12 + 12)), bass: Array.from(tc.bass.subarray(t * 12, t * 12 + 12)) });
      }
      result.debug = { tatums: top, beat: bt.debug, tuningStrength: tuning.strength, key: { ks: Array.from(key.ks), ch: Array.from(key.ch) }, melodyConfidence: mel.confidence, melodyVoiced: mel.voicedFrac, melodyRaw: mel.notes, bars: { c4: bars.contrast4, c3: bars.contrast3, cc: Array.from(bars.cc || []), lf: Array.from(bars.lf || []) } };
    }
    return result;
  }

  // internals exposed for unit tests only
  analyze._internals = { createFFT, fftForward, createRFFT, rfftPower, resample, onsetStrength, trackBeats, harmonicPeaks, estimateTuning };
  return analyze;
})();

if (typeof WorkerGlobalScope !== 'undefined' && typeof self !== 'undefined' && self instanceof WorkerGlobalScope) {
  self.onmessage = function (ev) {
    var msg = ev && ev.data;
    if (!msg || msg.type !== 'analyze') return;
    var id = msg.id;
    try {
      var result = analyze(msg.pcm, msg.sampleRate, msg.options, function (stage, fraction) {
        self.postMessage({ type: 'progress', id: id, stage: stage, fraction: fraction });
      });
      self.postMessage({ type: 'result', id: id, result: result });
    } catch (err) {
      self.postMessage({ type: 'error', id: id, message: String((err && err.message) || err) });
    }
  };
}

if (typeof module !== 'undefined' && module.exports) module.exports = { analyze };
