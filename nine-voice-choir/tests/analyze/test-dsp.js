'use strict';
/*
 * Unit checks of the DSP building blocks (FFT, resampler, beat timing).
 * Run:  node tests/analyze/test-dsp.js
 */
const { analyze, test, check, run, beatScore } = require('./helpers');
const { Synth, mulberry32 } = require('./synth');

const I = analyze._internals;

test('radix-2 FFT matches a direct DFT', () => {
  const rand = mulberry32(5);
  for (const n of [2, 8, 64, 512]) {
    const re = new Float64Array(n), im = new Float64Array(n);
    for (let i = 0; i < n; i++) { re[i] = rand() * 2 - 1; im[i] = rand() * 2 - 1; }
    const fr = Float64Array.from(re), fi = Float64Array.from(im);
    I.fftForward(I.createFFT(n), fr, fi);
    let err = 0;
    for (let k = 0; k < n; k++) {
      let sr = 0, si = 0;
      for (let t = 0; t < n; t++) {
        const a = -2 * Math.PI * k * t / n;
        sr += re[t] * Math.cos(a) - im[t] * Math.sin(a);
        si += re[t] * Math.sin(a) + im[t] * Math.cos(a);
      }
      err = Math.max(err, Math.abs(sr - fr[k]), Math.abs(si - fi[k]));
    }
    check(err < 1e-9 * n, 'complex FFT n=' + n + ' max error ' + err);
  }
});

test('real-input FFT power spectrum matches a direct DFT', () => {
  const rand = mulberry32(6);
  for (const n of [4, 64, 1024]) {
    const x = new Float64Array(n);
    for (let i = 0; i < n; i++) x[i] = rand() * 2 - 1 + Math.sin(i * 0.3);
    const out = new Float64Array(n / 2 + 1);
    I.rfftPower(I.createRFFT(n), x, out);
    let err = 0, scale = 0;
    for (let k = 0; k <= n / 2; k++) {
      let sr = 0, si = 0;
      for (let t = 0; t < n; t++) { sr += x[t] * Math.cos(2 * Math.PI * k * t / n); si -= x[t] * Math.sin(2 * Math.PI * k * t / n); }
      const p = sr * sr + si * si;
      err = Math.max(err, Math.abs(p - out[k]));
      scale = Math.max(scale, p);
    }
    check(err < 1e-9 * scale, 'rfft n=' + n + ' relative error ' + err / scale);
  }
  let threw = false;
  try { I.createFFT(12); } catch (e) { threw = true; }
  check(threw, 'non power-of-two sizes are rejected');
});

function tone(sr, freq, seconds) {
  const x = new Float32Array(Math.round(sr * seconds));
  for (let i = 0; i < x.length; i++) x[i] = Math.sin(2 * Math.PI * freq * i / sr);
  return x;
}
function rmsMid(x) {
  let s = 0, c = 0;
  for (let i = Math.floor(x.length * 0.25); i < x.length * 0.75; i++) { s += x[i] * x[i]; c++; }
  return Math.sqrt(s / c);
}

test('resampler: passband is flat, aliases are suppressed, pitch is preserved', () => {
  for (const srIn of [44100, 48000, 32000, 96000, 16000]) {
    const pass = I.resample(tone(srIn, 1000, 1), srIn, srIn, 22050, 0, 1);
    check(Math.abs(pass.length - 22050) <= 1, srIn + ': output length ' + pass.length);
    check(Math.abs(rmsMid(pass) - Math.SQRT1_2) < 0.01, srIn + ': 1 kHz passes at unity gain (' + rmsMid(pass).toFixed(4) + ')');
    // zero crossings => frequency preserved
    let zc = 0;
    for (let i = 1; i < pass.length; i++) if (pass[i - 1] < 0 && pass[i] >= 0) zc++;
    check(Math.abs(zc - 1000) <= 2, srIn + ': 1 kHz stays 1 kHz (' + zc + ' cycles)');
    if (srIn > 30000) {
      // a tone above the new Nyquist frequency would alias; it must be strongly attenuated
      const stop = I.resample(tone(srIn, 14000, 1), srIn, srIn, 22050, 0, 1);
      const db = 20 * Math.log10(rmsMid(stop) / Math.SQRT1_2 + 1e-12);
      check(db < -50, srIn + ': 14 kHz alias attenuated by ' + (-db).toFixed(1) + ' dB');
    }
  }
  // DC offset removal + gain
  const dc = new Float32Array(44100).fill(0.5);
  const y = I.resample(dc, dc.length, 44100, 22050, 0.5, 2);
  let mx = 0;
  for (const v of y) mx = Math.max(mx, Math.abs(v));
  check(mx < 1e-5, 'constant offset is removed exactly (residual ' + mx + ')');
});

test('beat times are sample-accurate to a few milliseconds on a click track', () => {
  const sr = 44100;
  // An isochronous click track has no accent pattern, so every metrical reading fits equally
  // well and the log-normal prior (centre 110 BPM) alone picks the level: above ~155 BPM the
  // half tempo is closer to 110 and wins.  That exact halving is accepted (and checked) here.
  for (const bpm of [72, 97, 120, 150, 176]) {
    const period = 60 / bpm;
    const synth = new Synth(sr, 30, { seed: 1 });
    const truth = [];
    for (let t = 0.37; t < 29.5; t += period) { synth.kick(t, 0.7); synth.hat(t, 0.2); truth.push(t); }
    const r = analyze(synth.buf, sr);
    const s = beatScore(truth, r.beats, 0.04);
    console.log('        ' + bpm + ' BPM clicks: tempo ' + r.tempo + ', F ' + s.f.toFixed(3) + ', mean offset ' + (s.meanOffset * 1000).toFixed(1) + ' ms, beatConf ' + r.beatConfidence);
    const expected = bpm > 155 ? bpm / 2 : bpm;
    check(Math.abs(r.tempo - expected) / expected < 0.01, 'tempo ' + r.tempo + ' vs ' + expected);
    check(bpm > 155 ? s.precision > 0.95 : s.recall > 0.95, 'beats sit on the clicks');
    check(Math.abs(s.meanOffset) < 0.012, 'beat latency within 12 ms, got ' + (s.meanOffset * 1000).toFixed(1) + ' ms');
    check(r.beatConfidence > 0.7, 'a click track is a confident beat');
  }
});

if (require.main === module) run('analyze-worker: dsp');
module.exports = { run: () => run('analyze-worker: dsp') };
