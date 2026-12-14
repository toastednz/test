/* Prints example progressions and an arrangement excerpt for a human to read:
 *   node tests/harmony/examples.js [style,style...] [length] [spice] [seed] [voices] [major|minor]
 */
'use strict';
const { Theory: T, Arranger: A, syntheticAnalysis } = require('./fixtures.js');
const arg = process.argv.slice(2);
const styles = arg[0] && arg[0] !== 'all' ? arg[0].split(',') : T.PROGRESSION_STYLES.map((s) => s.id);
const length = +(arg[1] || 8), spice = arg[2] == null ? 0.65 : +arg[2], seed = +(arg[3] || 7), voices = +(arg[4] || 6), mode = arg[5] || 'major';
const pad = (s, n) => { s = String(s); while ([...s].length < n) s += ' '; return s; };

function printProgression(style) {
  const p = T.generateProgression({ style, key: { tonic: 0, mode }, length, spice, voices, rng: T.mulberry32(seed) });
  console.log('\n' + p.name + ' — ' + p.description);
  console.log('  ' + p.steps.map((s) => s.symbol).join(' | '));
  p.steps.forEach((s) => console.log('    ' + pad(s.symbol, 20) + pad(s.roman, 16) + pad(s.notes.map((n) => T.midiName(n)).join(' '), 8 * voices) + s.comment));
}

function printArrangement(style, sp, v) {
  const song = syntheticAnalysis({ endOnTonic: true });
  const arr = A.arrange(song, { voices: v, spice: sp, style, density: 0.6, followMelody: true, seed });
  console.log('\nArrangement of | C | Am | F | G | ×8 (ending on C) — ' + style + ', spice ' + sp + ', ' + v + ' voices');
  A.describe(arr).forEach((l) => console.log('  ' + l));
  const bars = [];
  arr.chords.forEach((c) => { const b = Math.floor(c.start / 2 + 1e-6); (bars[b] = bars[b] || []).push(c.symbol + (c.source === 'passing' ? '*' : c.source === 'reharm' ? '†' : '')); });
  for (let b = 0; b < bars.length; b += 4) console.log('  bar ' + pad(b + 1, 3) + '| ' + bars.slice(b, b + 4).map((x) => pad((x || ['-']).join('  '), 30)).join('| '));
  console.log('  (* passing chord, † reharmonisation)');
  return arr;
}

console.log('=== progressions: C ' + mode + ', ' + length + ' chords, spice ' + spice + ', ' + voices + ' voices, seed ' + seed + ' ===');
styles.forEach(printProgression);
if (!arg[0] || arg[0] === 'all') {
  console.log('\n=== reharmonizeNote(G4) ===');
  const steps = T.reharmonizeNote(67, { count: 8, spice: 0.8, key: { tonic: 0, mode: 'major' }, rng: T.mulberry32(seed), voices: 6 });
  steps.forEach((s) => console.log('    ' + pad(s.symbol, 20) + pad(s.notes.map((n) => T.midiName(n)).join(' '), 48) + s.comment));
  console.log('\n=== arrangements ===');
  printArrangement('pad', 0, 6);
  const arr = printArrangement('collier', 0.8, 9);
  console.log('\n  first events of the collier arrangement (bars 17-18, the chorus entry):');
  arr.events.filter((e) => e.start >= 31.4 && e.start < 34).slice(0, 40).forEach((e) => console.log('    v' + e.voice + '  ' + e.start.toFixed(2) + '-' + e.end.toFixed(2) + '  ' + pad(T.midiName(e.midi), 12) +
    ' vel ' + e.vel.toFixed(2) + ' ' + e.vowel + (e.glideFrom != null ? '  gliss from ' + T.midiName(e.glideFrom) + ' over ' + e.glideTime.toFixed(2) + 's' : '')));
}
