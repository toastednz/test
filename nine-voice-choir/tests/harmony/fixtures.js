/* Shared helpers for the harmony tests: a tiny assert/report kit and a synthetic song analysis. */
'use strict';
const path = require('path');
const Theory = require(path.join(__dirname, '..', '..', 'site', 'js', 'theory.js'));
const Arranger = require(path.join(__dirname, '..', '..', 'site', 'js', 'arranger.js'));

function makeSuite(name) {
  let passed = 0, failed = 0;
  const failures = [];
  return {
    ok(cond, msg) { if (cond) passed++; else { failed++; if (failures.length < 25) failures.push(msg); } },
    eq(a, b, msg) { this.ok(a === b, msg + ' (got ' + JSON.stringify(a) + ', expected ' + JSON.stringify(b) + ')'); },
    near(a, b, tol, msg) { this.ok(Math.abs(a - b) <= tol, msg + ' (got ' + a + ', expected ' + b + ' ±' + tol + ')'); },
    throwsNot(fn, msg) { try { return fn(); } catch (e) { failed++; failures.push(msg + ': threw ' + (e && e.stack || e)); return undefined; } },
    done() {
      console.log((failed ? 'FAIL ' : 'ok   ') + name + ': ' + passed + ' passed, ' + failed + ' failed');
      failures.forEach((f) => console.log('   - ' + f));
      if (failed) process.exitCode = 1;
      return failed === 0;
    }
  };
}

// 120 BPM, 4/4, | C | Am | F | G | repeating; quiet intro, verse, loud chorus, outro.
function syntheticAnalysis(opts) {
  opts = opts || {};
  const bars = opts.bars || 32, bpm = opts.bpm || 120, beat = 60 / bpm, meter = 4;
  const loop = opts.loop || [[0, 'maj'], [9, 'min'], [5, 'maj'], [7, 'maj']];
  const beats = [], downbeats = [], chords = [], melody = [], energy = [];
  for (let i = 0; i < bars * meter; i++) { beats.push(i * beat); if (i % meter === 0) downbeats.push(i); }
  const duration = bars * meter * beat;
  for (let b = 0; b < bars; b++) {
    let c = loop[b % loop.length];
    if (opts.endOnTonic && b === bars - 1) c = [0, 'maj'];
    chords.push({ start: b * meter * beat, end: (b + 1) * meter * beat, root: c[0], quality: c[1], bass: c[0], confidence: 0.9 });
  }
  // a simple tune: chord tones on the strong beats with a passing note, an octave above middle C
  const tune = { 0: [72, 74, 76, 72], 9: [72, 71, 69, 72], 5: [69, 72, 77, 76], 7: [74, 71, 74, 79] };
  if (!opts.noMelody) {
    for (let b = 0; b < bars; b++) {
      const c = opts.endOnTonic && b === bars - 1 ? 0 : loop[b % loop.length][0];
      const notes = tune[c] || [60 + c + 12, 60 + c + 16, 60 + c + 19, 60 + c + 12];
      if (opts.endOnTonic && b === bars - 1) { melody.push({ start: b * meter * beat, end: (b + 1) * meter * beat - 0.1, midi: 76, confidence: 0.9 }); continue; }
      notes.forEach((m, k) => melody.push({ start: (b * meter + k) * beat, end: (b * meter + k + 0.9) * beat, midi: m, confidence: 0.8 }));
    }
  }
  const level = (bar) => (bar < 8 ? 0.12 : bar < 16 ? 0.4 : bar < 28 ? 0.85 : 0.3);
  for (let t = 0; t < duration; t += 0.1) energy.push({ t, rms: level(Math.floor(t / (meter * beat))) * (0.9 + 0.1 * Math.sin(t * 3)) });
  const sec = [[0, 8], [8, 16], [16, 28], [28, bars]].filter((s) => s[0] < bars).map((s) => ({ start: s[0] * meter * beat, end: Math.min(s[1], bars) * meter * beat, level: level(s[0]) }));
  return { duration, tempo: bpm, beatConfidence: 0.9, beats, meter, downbeats, tuningCents: opts.tuningCents == null ? 12 : opts.tuningCents,
    key: { tonic: 0, mode: 'major', confidence: 0.9 }, chords, melody, energy, sections: sec };
}

module.exports = { Theory, Arranger, makeSuite, syntheticAnalysis };
