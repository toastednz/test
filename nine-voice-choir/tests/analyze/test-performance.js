'use strict';
/*
 * Performance: a 4-minute 44.1 kHz song must analyse in well under 20 s.
 * Run:  node tests/analyze/test-performance.js
 */
const { analyze, test, check, run, pct, keyName, chordAccuracy, beatScore, melodyScore, assertWellFormed } = require('./helpers');
const { buildBand } = require('./synth');

const LIMIT_MS = 20000;

function timed(pcm, sr) {
  const stages = [];
  let last = Date.now();
  const t0 = last;
  const r = analyze(pcm, sr, {}, (stage, fraction) => {
    const now = Date.now();
    stages.push(stage + ' ' + (now - last) + ' ms');
    last = now;
  });
  return { r, ms: Date.now() - t0, stages };
}

test('6. 240 s of synthetic band music at 44.1 kHz analyses in < 20 s', () => {
  // 110 bars of 4/4 at 110 BPM = 240 s
  const g0 = Date.now();
  const song = buildBand({ sr: 44100, bpm: 110, bars: 110, drift: 0.01, progression: ['F:maj', 'D:min', 'Bb:maj', 'C:dom7', 'F:maj', 'A:min', 'Bb:maj', 'C:maj'], scale: [5, 7, 9, 10, 0, 2, 4], seed: 17, tail: 0 });
  const genMs = Date.now() - g0;
  const seconds = song.pcm.length / song.sr;
  analyze(song.pcm.subarray(0, 44100 * 5), 44100);          // warm up the JIT a little, as a long-lived worker would be
  const runs = [timed(song.pcm, song.sr), timed(song.pcm, song.sr)];
  const best = Math.min(runs[0].ms, runs[1].ms);
  const r = runs[0].r;
  assertWellFormed(r, 'perf');
  console.log('        audio: ' + seconds.toFixed(1) + ' s (' + song.pcm.length + ' samples), synthesised in ' + genMs + ' ms');
  console.log('        analyze(): first run ' + runs[0].ms + ' ms, second run ' + runs[1].ms + ' ms  => ' + (seconds / (best / 1000)).toFixed(0) + 'x real time');
  console.log('        stages (first run): ' + runs[0].stages.join(', '));
  const b = beatScore(song.truth.beats, r.beats);
  const fam = chordAccuracy(song.truth.chords, r.chords, 'family');
  const mel = melodyScore(song.truth.melody, r.melody);
  console.log('        sanity: tempo ' + r.tempo + ', beat F ' + b.f.toFixed(3) + ', key ' + keyName(r.key) + ', chords ' + pct(fam) +
    ', melody raw ' + pct(mel.raw) + ', ' + r.chords.length + ' chord segments, ' + r.melody.length + ' melody notes, ' + r.sections.length + ' sections');
  check(seconds >= 239, 'test audio is 4 minutes long');
  check(runs[0].ms < LIMIT_MS, 'first run took ' + runs[0].ms + ' ms (limit ' + LIMIT_MS + ')');
  check(Math.abs(r.tempo - 110) < 2, 'tempo, got ' + r.tempo);
  check(b.f > 0.9, 'beats over the full 4 minutes, F=' + b.f.toFixed(3));
  check(r.key.tonic === 5 && r.key.mode === 'major', 'key F major, got ' + keyName(r.key));
  check(fam > 0.8, 'chords, got ' + pct(fam));
  // result must stay cheap to structured-clone
  const bytes = JSON.stringify(r).length;
  console.log('        result size as JSON: ' + (bytes / 1024).toFixed(0) + ' kB');
  check(bytes < 2e6, 'result is small');
});

test('8-minute 48 kHz input stays within budget', () => {
  const song = buildBand({ sr: 48000, bpm: 124, bars: 62, progression: ['A:min', 'F:maj', 'C:maj', 'G:maj'], seed: 23, tail: 0 });
  // tile the two-minute song four times -> 8 minutes
  const pcm = new Float32Array(song.pcm.length * 4);
  for (let k = 0; k < 4; k++) pcm.set(song.pcm, k * song.pcm.length);
  const seconds = pcm.length / 48000;
  const t = timed(pcm, 48000);
  assertWellFormed(t.r, 'perf8');
  console.log('        audio: ' + seconds.toFixed(1) + ' s at 48 kHz, analyze(): ' + t.ms + ' ms, tempo ' + t.r.tempo + ', ' + t.r.beats.length + ' beats, ' + t.r.chords.length + ' chords');
  check(seconds > 470, 'about 8 minutes');
  check(t.ms < 2 * LIMIT_MS, 'took ' + t.ms + ' ms');
  check(Math.abs(t.r.tempo - 124) < 2, 'tempo, got ' + t.r.tempo);
});

if (require.main === module) run('analyze-worker: performance');
module.exports = { run: () => run('analyze-worker: performance') };
