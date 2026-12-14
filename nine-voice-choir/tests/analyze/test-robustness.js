'use strict';
/*
 * Robustness: analyze() must never throw and must always return a well-formed result,
 * whatever it is fed.  Run:  node tests/analyze/test-robustness.js
 */
const { analyze, test, check, run, keyName, chordName, chordAccuracy, assertWellFormed } = require('./helpers');
const { buildSong, mulberry32 } = require('./synth');

const SR = 44100;
const song = buildSong({ sr: SR, bpm: 100, bars: 8, progression: ['C:maj', 'A:min', 'F:maj', 'G:maj'] });

function go(label, pcm, sr, options) {
  const r = analyze(pcm, sr, options);          // must not throw
  assertWellFormed(r, label);
  return r;
}

function describe(r) {
  return 'dur ' + r.duration.toFixed(2) + ' s, tempo ' + r.tempo + ', beatConf ' + r.beatConfidence + ', ' + r.beats.length + ' beats, key ' +
    keyName(r.key) + ' (' + r.key.confidence + '), chords [' + r.chords.slice(0, 5).map(chordName).join(' ') + (r.chords.length > 5 ? ' ...' : '') +
    '], melody ' + r.melody.length;
}

test('5a. silence (10 s of zeros)', () => {
  const r = go('silence', new Float32Array(SR * 10), SR);
  console.log('        ' + describe(r));
  check(r.duration === 10, 'duration');
  check(r.beatConfidence === 0, 'no beat confidence');
  check(r.beats.length > 5, 'still a steady default grid');
  check(r.chords.length === 1 && r.chords[0].quality === 'N' && r.chords[0].root === -1 && r.chords[0].bass === -1, 'one N chord');
  check(r.chords[0].start === 0 && r.chords[0].end === 10, 'N chord covers the file');
  check(r.melody.length === 0, 'no melody');
  check(r.key.confidence === 0, 'no key confidence');
  check(r.energy.length === 40 && r.energy.every((e) => e.rms === 0), 'flat zero energy curve');
});

test('5b. 2-second clip of music', () => {
  const r = go('clip2s', song.pcm.subarray(0, 2 * SR), SR);
  console.log('        ' + describe(r));
  check(Math.abs(r.duration - 2) < 1e-9, 'duration');
  check(r.chords[0].root === 0, 'the C major chord is still found, got ' + chordName(r.chords[0]));
  check(r.key.confidence <= 0.5, 'key confidence is tempered for a tiny excerpt');
});

test('degenerate lengths: empty, 1 sample, 10 ms, 100 ms, 0.5 s, 5 s', () => {
  for (const n of [0, 1, 441, 4410, 22050, 5 * SR]) {
    const r = go('len' + n, song.pcm.subarray(SR, SR + n), SR);
    check(Math.abs(r.duration - n / SR) < 1e-9, 'duration for n=' + n);
    if (n === 0) check(r.beats.length === 0 && r.chords.length === 0 && r.energy.length === 0, 'empty result for empty input');
  }
  console.log('        5 s excerpt: ' + describe(go('len5s', song.pcm.subarray(0, 5 * SR), SR)));
});

test('missing / malformed arguments', () => {
  go('null pcm', null, SR);
  go('undefined everything', undefined, undefined, undefined);
  const r1 = go('NaN sample rate', song.pcm, NaN);
  check(r1.sampleRate === 44100, 'falls back to 44100 for a bad sample rate');
  go('negative sample rate', song.pcm.subarray(0, SR), -5);
  go('string options', song.pcm.subarray(0, SR), SR, 'nope');
  go('bad maxDuration', song.pcm.subarray(0, SR), SR, { maxDuration: -3 });
  go('throwing progress callback', song.pcm.subarray(0, SR), SR, {}, () => { throw new Error('listener bug'); });
  const viaThrow = analyze(song.pcm.subarray(0, SR), SR, {}, () => { throw new Error('listener bug'); });
  assertWellFormed(viaThrow, 'throwing progress');
});

test('NaN / Infinity samples are treated as zeros', () => {
  const all = go('all NaN', new Float32Array(SR * 3).fill(NaN), SR);
  check(all.chords.length === 1 && all.chords[0].quality === 'N', 'all-NaN behaves like silence');
  const dirty = Float32Array.from(song.pcm);
  for (let i = 0; i < dirty.length; i += 997) dirty[i] = NaN;
  dirty[5000] = Infinity; dirty[6000] = -Infinity;
  const r = go('some NaN', dirty, SR);
  console.log('        ' + describe(r));
  check(Math.abs(r.tempo - 100) < 2, 'tempo survives sparse NaNs, got ' + r.tempo);
  check(r.key.tonic === 0 && r.key.mode === 'major', 'key survives, got ' + keyName(r.key));
});

test('DC offset, hard clipping, int16-scaled and very quiet input give the same analysis', () => {
  const base = go('base', song.pcm, SR);
  const variants = {
    'DC offset +0.6': Float32Array.from(song.pcm, (v) => v * 0.3 + 0.6),
    'hard clipped x6': Float32Array.from(song.pcm, (v) => Math.max(-1, Math.min(1, v * 6))),
    'int16 scale': Float32Array.from(song.pcm, (v) => v * 32768),
    '-80 dB': Float32Array.from(song.pcm, (v) => v * 1e-4)
  };
  for (const name of Object.keys(variants)) {
    const r = go(name, variants[name], SR);
    const acc = chordAccuracy(song.truth.chords, r.chords, 'family');
    console.log('        ' + name + ': tempo ' + r.tempo + ', key ' + keyName(r.key) + ', chords ' + (100 * acc).toFixed(1) + '%');
    check(Math.abs(r.tempo - base.tempo) < 1, name + ': tempo');
    check(r.key.tonic === 0 && r.key.mode === 'major', name + ': key');
    check(acc > 0.8, name + ': chords');
  }
  const flat = go('constant DC only', new Float32Array(SR * 4).fill(0.25), SR);
  check(flat.chords.length === 1 && flat.chords[0].quality === 'N', 'a constant is silence');
});

test('other sample rates and container types', () => {
  for (const sr of [8000, 11025, 16000, 22050, 32000, 48000, 96000]) {
    const s = buildSong({ sr, bpm: 100, bars: 4, progression: ['C:maj', 'A:min', 'F:maj', 'G:maj'] });
    const r = go('sr' + sr, s.pcm, sr);
    const acc = chordAccuracy(s.truth.chords, r.chords, 'family');
    check(r.sampleRate === sr, 'sampleRate echoed');
    check(Math.abs(r.tempo - 100) < 2, sr + ' Hz: tempo, got ' + r.tempo);
    check(acc > 0.8, sr + ' Hz: chords ' + acc);
  }
  go('plain Array', Array.from(song.pcm.subarray(0, 3 * SR)), SR);
  const r64 = go('Float64Array', Float64Array.from(song.pcm.subarray(0, 6 * SR)), SR);
  check(r64.chords[0].root === 0, 'Float64Array input works');
});

test('options.maxDuration limits the analysed span', () => {
  const r = go('maxDuration', song.pcm, SR, { maxDuration: 5 });
  check(Math.abs(r.duration - 5) < 1e-6, 'duration is capped, got ' + r.duration);
  check(r.chords[r.chords.length - 1].end === r.duration, 'chords end at the cap');
  check(r.beats.every((b) => b <= 5), 'no beats past the cap');
});

test('noise, a single click, pure tones', () => {
  const rand = mulberry32(42);
  const noise = new Float32Array(SR * 8);
  for (let i = 0; i < noise.length; i++) noise[i] = rand() * 2 - 1;
  const rn = go('white noise', noise, SR);
  console.log('        white noise: ' + describe(rn));
  check(rn.beatConfidence < 0.3, 'noise has no beat');
  check(rn.chords.every((c) => c.quality === 'N'), 'noise has no chords');
  check(rn.melody.length === 0, 'noise has no melody');

  const click = new Float32Array(SR * 6); click[100000] = 1;
  const rc = go('single click', click, SR);
  check(rc.beatConfidence < 0.3, 'one click is not a beat');

  const sine = new Float32Array(SR * 6);
  for (let i = 0; i < sine.length; i++) sine[i] = 0.5 * Math.sin(2 * Math.PI * 440 * i / SR);
  const rs = go('sine 440', sine, SR);
  console.log('        sine 440: ' + describe(rs) + ', tuning ' + rs.tuningCents);
  check(Math.abs(rs.tuningCents) < 5, 'A440 is in tune');
  check(rs.beatConfidence < 0.3, 'a steady tone has no beat');

  const sharp = new Float32Array(SR * 6);
  const f = 440 * Math.pow(2, 25 / 1200);
  for (let i = 0; i < sharp.length; i++) sharp[i] = 0.5 * Math.sin(2 * Math.PI * f * i / SR);
  const rsh = go('sine +25c', sharp, SR);
  check(Math.abs(rsh.tuningCents - 25) < 5, 'tuning of a +25 cent tone, got ' + rsh.tuningCents);
});

test('music with long silent gaps', () => {
  const half = song.pcm.length >> 1;
  const gap = new Float32Array(song.pcm.length + SR * 8);
  gap.set(song.pcm.subarray(0, half), SR * 3);
  gap.set(song.pcm.subarray(half), SR * 3 + half + SR * 5);
  const r = go('gaps', gap, SR);
  console.log('        ' + describe(r));
  check(r.chords[0].quality === 'N', 'leading silence');
  check(r.chords.filter((c) => c.quality === 'N').length >= 2, 'the gap in the middle is N as well');
  check(r.key.tonic === 0 && r.key.mode === 'major', 'key');
});

if (require.main === module) run('analyze-worker: robustness');
module.exports = { run: () => run('analyze-worker: robustness') };
