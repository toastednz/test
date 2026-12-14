'use strict';
/*
 * Accuracy tests on synthesized songs with known beats / key / chords / melody.
 * Run:  node tests/analyze/test-songs.js
 */
const { analyze, test, check, run, pct, keyName, chordName, chordAccuracy, beatScore, downbeatAccuracy, melodyScore, assertWellFormed } = require('./helpers');
const { buildSong, buildBand, Synth, parseChord } = require('./synth');

function report(label, song, r) {
  const b = beatScore(song.truth.beats, r.beats);
  const root = chordAccuracy(song.truth.chords, r.chords, 'root');
  const fam = chordAccuracy(song.truth.chords, r.chords, 'family');
  const exact = chordAccuracy(song.truth.chords, r.chords, 'exact');
  const mel = song.truth.melody.length ? melodyScore(song.truth.melody, r.melody) : null;
  console.log('        ' + label + ': tempo ' + r.tempo.toFixed(2) + ' (true ' + song.truth.bpm + '), beatConf ' + r.beatConfidence +
    ', beat F ' + b.f.toFixed(3) + ' (offset ' + (b.meanOffset * 1000).toFixed(1) + ' ms), meter ' + r.meter +
    ', downbeats ' + pct(downbeatAccuracy(song.truth.downbeats, r)));
  console.log('        key ' + keyName(r.key) + ' (' + r.key.confidence + '), tuning ' + r.tuningCents + ' c, chords root ' + pct(root) +
    ' / root+third ' + pct(fam) + ' / exact ' + pct(exact) + ' in ' + r.chords.length + ' segments' +
    (mel ? ', melody ' + r.melody.length + ' notes raw ' + pct(mel.raw) + ' false ' + pct(mel.falseTime) : ', melody ' + r.melody.length + ' notes'));
  return { b, root, fam, exact, mel };
}

function progressCollector() {
  const calls = [];
  const fn = (stage, fraction) => calls.push([stage, fraction]);
  fn.calls = calls;
  return fn;
}

// ---------------------------------------------------------------------------------------------
test('1. 100 BPM 4/4, C major, I-vi-IV-V with drums, bass, pad and saw melody', () => {
  const song = buildSong({ sr: 44100, bpm: 100, bars: 16, progression: ['C:maj', 'A:min', 'F:maj', 'G:maj'], melody: 'saw' });
  const prog = progressCollector();
  const r = analyze(song.pcm, song.sr, {}, prog);
  assertWellFormed(r, 'test1');
  const m = report('result', song, r);
  check(Math.abs(r.tempo - 100) / 100 < 0.02, 'tempo within 2% of 100, got ' + r.tempo);
  check(r.beatConfidence > 0.6, 'steady drums should give a confident beat, got ' + r.beatConfidence);
  check(m.b.f > 0.95, 'beats should line up with the true beats, F=' + m.b.f);
  check(Math.abs(m.b.meanOffset) < 0.02, 'beat offset should be small');
  check(r.meter === 4, 'meter 4');
  check(downbeatAccuracy(song.truth.downbeats, r) > 0.9, 'downbeats on the bar lines');
  check(r.key.tonic === 0 && r.key.mode === 'major', 'key C major, got ' + keyName(r.key));
  check(m.fam >= 0.8, 'chord root+maj/min accuracy >= 80%, got ' + pct(m.fam));
  check(Math.abs(r.tuningCents) < 8, 'tuning ~0 cents, got ' + r.tuningCents);
  check(m.mel.raw > 0.8, 'melody raw pitch accuracy > 80%, got ' + pct(m.mel.raw));
  check(m.mel.falseTime < 0.2, 'few false melody notes, got ' + pct(m.mel.falseTime));
  // progress callback: a handful of calls, non-decreasing, ending at 1
  check(prog.calls.length >= 4 && prog.calls.length <= 20, 'progress called a handful of times (' + prog.calls.length + ')');
  for (let i = 0; i < prog.calls.length; i++) {
    check(typeof prog.calls[i][0] === 'string' && prog.calls[i][1] >= 0 && prog.calls[i][1] <= 1, 'progress args');
    if (i > 0) check(prog.calls[i][1] >= prog.calls[i - 1][1], 'progress is monotonic');
  }
  check(prog.calls[prog.calls.length - 1][1] === 1, 'progress ends at 1');
  // energy curve: ~4 values per second
  check(Math.abs(r.energy.length / r.duration - 4) < 0.3, 'energy at ~4 Hz');
});

test('2. 128 BPM, A minor, ii-V-i with 7th chords (Bm7b5 - E7 - Am7)', () => {
  const song = buildSong({ sr: 44100, bpm: 128, bars: 24, progression: ['B:hdim', 'E:dom7', 'A:min7', 'A:min7'], scale: [9, 11, 0, 2, 4, 5, 7, 8] });
  const r = analyze(song.pcm, song.sr);
  assertWellFormed(r, 'test2');
  const m = report('result', song, r);
  check(Math.abs(r.tempo - 128) / 128 < 0.02, 'tempo within 2% of 128, got ' + r.tempo);
  check(r.key.tonic === 9 && r.key.mode === 'minor', 'key must be A minor (not the relative major), got ' + keyName(r.key));
  check(r.key.confidence > 0.5, 'confident key');
  check(m.root >= 0.75, 'chord roots >= 75%, got ' + pct(m.root));
  check(m.exact >= 0.6, 'the 7th chords are clearly present and should mostly be labelled as such, got ' + pct(m.exact));
});

test('3. 76 BPM, E-flat major, recording detuned +30 cents (48 kHz)', () => {
  const song = buildSong({ sr: 48000, bpm: 76, bars: 12, progression: ['Eb:maj', 'C:min', 'Ab:maj', 'Bb:maj'], detuneCents: 30, scale: [3, 5, 7, 8, 10, 0, 2] });
  const r = analyze(song.pcm, song.sr);
  assertWellFormed(r, 'test3');
  const m = report('result', song, r);
  check(Math.abs(r.tuningCents - 30) <= 12, 'tuningCents ~ +30 (+-12), got ' + r.tuningCents);
  check(r.key.tonic === 3 && r.key.mode === 'major', 'key Eb major, got ' + keyName(r.key));
  check(Math.abs(r.tempo - 76) / 76 < 0.02, 'tempo within 2% of 76, got ' + r.tempo);
  check(m.fam >= 0.8, 'chords still right with the tuning offset applied, got ' + pct(m.fam));
});

test('3b. flat tuning: F# minor / A major material detuned -20 cents (32 kHz input)', () => {
  const song = buildSong({ sr: 32000, bpm: 92, bars: 16, progression: ['F#:min', 'D:maj', 'A:maj', 'E:maj'], detuneCents: -20, scale: [6, 8, 9, 11, 1, 2, 4] });
  const r = analyze(song.pcm, song.sr);
  assertWellFormed(r, 'test3b');
  const m = report('result', song, r);
  check(Math.abs(r.tuningCents + 20) <= 12, 'tuningCents ~ -20, got ' + r.tuningCents);
  // i-VI-III-VII in F# minor is also vi-IV-I-V in A major: either reading of the same scale is fine
  const ok = (r.key.tonic === 6 && r.key.mode === 'minor') || (r.key.tonic === 9 && r.key.mode === 'major');
  check(ok, 'key F# minor or its relative A major, got ' + keyName(r.key));
  check(m.fam >= 0.8, 'chords, got ' + pct(m.fam));
});

test('4. beat-less pad: slow chords with long attacks, irregular lengths, no drums', () => {
  const sr = 44100;
  const names = ['D:min', 'Bb:maj', 'F:maj', 'C:maj', 'G:min', 'Bb:maj', 'A:min', 'D:min', 'F:maj', 'C:maj'];
  const lens = [4.3, 5.9, 3.7, 6.4, 4.9, 3.4, 5.6, 4.1, 6.2, 5.0];
  const total = lens.reduce((a, b) => a + b, 0) + 1.5;
  const synth = new Synth(sr, total, { seed: 99 });
  const truth = [];
  let t = 0;
  for (let i = 0; i < names.length; i++) {
    const c = parseChord(names[i]);
    const notes = [36 + c.root, 48 + c.root].concat(c.pcs.map((pc) => 55 + ((pc - 55 % 12) + 12) % 12));
    for (const m of notes) {
      // overlapping swells: 0.9 s attack, 1.2 s release reaching into the next chord
      synth.tone(m, t, lens[i] + 0.6, { harmonics: 6, rolloff: 1.2, amp: m < 48 ? 0.1 : 0.07, detune: [-5, 5], attack: 0.9, release: 1.2 });
    }
    truth.push({ start: t, end: t + lens[i], root: c.root, quality: c.quality });
    t += lens[i];
  }
  const r = analyze(synth.buf, sr);
  assertWellFormed(r, 'test4');
  const root = chordAccuracy(truth, r.chords, 'root');
  const fam = chordAccuracy(truth, r.chords, 'family');
  console.log('        result: tempo ' + r.tempo + ', beatConf ' + r.beatConfidence + ', ' + r.beats.length + ' beats, key ' + keyName(r.key) +
    ' (' + r.key.confidence + '), chords root ' + pct(root) + ' / root+third ' + pct(fam) + ', melody notes ' + r.melody.length);
  console.log('        chords: ' + r.chords.map((c) => c.start.toFixed(1) + ' ' + chordName(c)).join(' | '));
  check(r.beatConfidence < 0.3, 'beatConfidence must be low for a pad, got ' + r.beatConfidence);
  check(root >= 0.7, 'chords still roughly right (roots >= 70%), got ' + pct(root));
  // low confidence => steady grid at the tempo guess
  const ibis = [];
  for (let i = 1; i < r.beats.length; i++) ibis.push(r.beats[i] - r.beats[i - 1]);
  const mean = ibis.reduce((a, b) => a + b, 0) / ibis.length;
  check(ibis.every((d) => Math.abs(d - mean) < 0.02 * mean), 'unreliable beat => steady grid');
  check(Math.abs(60 / mean - r.tempo) < 0.5, 'grid matches the reported tempo');
  // D minor / F major share a scale; either is acceptable for this progression
  check([2, 5].indexOf(r.key.tonic) >= 0, 'key D minor or F major, got ' + keyName(r.key));
});

// ---------------------------------------------------------------------------------------------
// Extra coverage beyond the required scenarios
// ---------------------------------------------------------------------------------------------

test('quiet intro and outro: beat grid is extrapolated, silence is labelled N', () => {
  const song = buildSong({ sr: 44100, bpm: 140, bars: 24, progression: ['G:maj', 'E:min', 'C:maj', 'D:dom7'], leadIn: 3.1, tail: 3, scale: [7, 9, 11, 0, 2, 4, 6] });
  const r = analyze(song.pcm, song.sr);
  assertWellFormed(r, 'intro');
  const m = report('result', song, r);
  check(Math.abs(r.tempo - 140) / 140 < 0.02, 'tempo, got ' + r.tempo);
  check(r.key.tonic === 7 && r.key.mode === 'major', 'key G major, got ' + keyName(r.key));
  check(m.fam >= 0.8, 'chords');
  check(r.chords[0].quality === 'N' && r.chords[0].end > 2.3, 'leading silence is an N segment');
  check(r.chords[r.chords.length - 1].quality === 'N', 'trailing silence is an N segment');
  // beats cover the whole file with a steady spacing, including the silent parts
  const period = 60 / r.tempo;
  check(r.beats[0] < period * 1.05, 'first beat within one period of 0, got ' + r.beats[0]);
  check(r.duration - r.beats[r.beats.length - 1] < period * 1.05, 'last beat within one period of the end');
  for (let i = 1; i < r.beats.length; i++) {
    const d = r.beats[i] - r.beats[i - 1];
    check(Math.abs(d - period) < 0.12 * period, 'steady grid through silence (interval ' + d.toFixed(3) + ' at ' + r.beats[i].toFixed(2) + ' s)');
  }
});

test('3/4 waltz is recognised as triple meter', () => {
  const song = buildSong({ sr: 44100, bpm: 150, bars: 32, beatsPerBar: 3, progression: ['C:maj', 'F:maj', 'G:dom7', 'C:maj'] });
  const r = analyze(song.pcm, song.sr);
  assertWellFormed(r, 'waltz');
  const m = report('result', song, r);
  check(r.meter === 3, 'meter 3, got ' + r.meter);
  check(Math.abs(r.tempo - 150) / 150 < 0.02, 'tempo, got ' + r.tempo);
  check(downbeatAccuracy(song.truth.downbeats, r) > 0.9, 'downbeats');
  check(m.fam >= 0.8, 'chords');
});

test('two chords per bar: changes follow at beat resolution, bar phase from long chords', () => {
  const song = buildSong({ sr: 44100, bpm: 96, bars: 16, chordBeats: 2, progression: ['C:maj', 'G:maj', 'A:min', 'F:maj', 'C:maj', 'F:maj', 'G:maj', 'G:maj'] });
  const r = analyze(song.pcm, song.sr);
  assertWellFormed(r, 'halfbar');
  const m = report('result', song, r);
  check(m.fam >= 0.85, 'chords, got ' + pct(m.fam));
  check(downbeatAccuracy(song.truth.downbeats, r) > 0.9, 'downbeats');
  // every chord segment is at least one beat long
  const beat = 60 / r.tempo;
  for (const c of r.chords.slice(1, -1)) check(c.end - c.start > 0.8 * beat, 'chord segments >= 1 beat (' + (c.end - c.start).toFixed(2) + ' s)');
});

test('band mix: syncopated stabs, moving bass, 16th hats, vibrato lead, echo, noise, tempo drift', () => {
  const song = buildBand({ sr: 44100, bpm: 118, bars: 32, drift: 0.025, progression: ['D:min7', 'G:dom7', 'C:maj7', 'A:min7'], seed: 5 });
  const r = analyze(song.pcm, song.sr);
  assertWellFormed(r, 'band');
  const m = report('result', song, r);
  check(Math.abs(r.tempo - 118) / 118 < 0.03, 'mean tempo, got ' + r.tempo);
  check(m.b.f > 0.9, 'beats follow the drifting tempo, F=' + m.b.f.toFixed(3));
  check(r.key.tonic === 0 && r.key.mode === 'major', 'key C major, got ' + keyName(r.key));
  check(m.fam >= 0.8, 'chords root+third, got ' + pct(m.fam));
  check(m.mel.raw > 0.7, 'vibrato lead melody, got ' + pct(m.mel.raw));
});

test('band mix in a minor key with harmonic-minor V7, clipped master, detuned', () => {
  const song = buildBand({ sr: 48000, bpm: 88, bars: 24, progression: ['E:min', 'C:maj', 'A:min', 'B:dom7'], scale: [4, 6, 7, 9, 11, 0, 2, 3], seed: 11, clip: 0.6, detuneCents: -18 });
  const r = analyze(song.pcm, song.sr);
  assertWellFormed(r, 'bandMinor');
  const m = report('result', song, r);
  check(Math.abs(r.tempo - 88) / 88 < 0.02, 'tempo, got ' + r.tempo);
  check(r.key.tonic === 4 && r.key.mode === 'minor', 'key E minor, got ' + keyName(r.key));
  check(Math.abs(r.tuningCents + 18) <= 12, 'tuning, got ' + r.tuningCents);
  check(m.fam >= 0.8, 'chords, got ' + pct(m.fam));
});

test('fast band (174 BPM): the half-tempo reading is accepted, grid and chords stay aligned', () => {
  // Kick/snare alternate on the beats, so the onset pattern repeats best every two beats and the
  // 110 BPM prior prefers 87 over 174.  Half tempo is a legitimate tactus here (documented);
  // what matters is that the grid sits on true beats and the bars on true bar lines.
  const song = buildBand({ sr: 44100, bpm: 174, bars: 48, progression: ['A:maj', 'F#:min', 'D:maj', 'E:maj'], scale: [9, 11, 1, 2, 4, 6, 8], seed: 13, noise: 0.01 });
  const r = analyze(song.pcm, song.sr);
  assertWellFormed(r, 'bandFast');
  const m = report('result', song, r);
  const ratio = r.tempo / 174;
  check(Math.abs(ratio - 1) < 0.02 || Math.abs(ratio - 0.5) < 0.01, 'tempo 174 or exactly half, got ' + r.tempo);
  check(m.b.precision > 0.95, 'every reported beat is on a true beat, precision ' + m.b.precision.toFixed(3));
  check(downbeatAccuracy(song.truth.downbeats, r) > 0.9, 'bars start on true bar lines');
  check(m.fam >= 0.8, 'chords, got ' + pct(m.fam));
});

test('accompaniment without a lead: melody is withheld rather than guessed', () => {
  const song = buildBand({ sr: 44100, bpm: 96, bars: 16, progression: ['F:maj', 'C:maj', 'D:min', 'Bb:maj'], scale: [5, 7, 9, 10, 0, 2, 4], seed: 8, lead: false });
  const r = analyze(song.pcm, song.sr);
  assertWellFormed(r, 'noLead');
  const m = report('result', song, r);
  check(r.melody.length === 0, 'melody should be [] when there is no clear lead, got ' + r.melody.length + ' notes');
  check(m.fam >= 0.8, 'chords');
});

test('unpitched material (drums only) yields N chords, a confident beat and no melody', () => {
  const sr = 44100;
  const synth = new Synth(sr, 24, { seed: 3 });
  for (let b = 0; b < 48; b++) {
    const t = b * 0.5;
    if (b % 2 === 0) synth.kick(t, 0.6); else synth.snare(t, 0.35);
    synth.hat(t, 0.12); synth.hat(t + 0.25, 0.08);
  }
  const r = analyze(synth.buf, sr);
  assertWellFormed(r, 'drums');
  let nTime = 0;
  for (const c of r.chords) if (c.quality === 'N') nTime += c.end - c.start;
  console.log('        result: tempo ' + r.tempo + ', beatConf ' + r.beatConfidence + ', N time ' + pct(nTime / r.duration) + ', melody ' + r.melody.length);
  check(Math.abs(r.tempo - 120) / 120 < 0.02, 'tempo 120, got ' + r.tempo);
  check(r.beatConfidence > 0.6, 'confident beat');
  check(nTime / r.duration > 0.8, 'mostly N chords, got ' + pct(nTime / r.duration));
  check(r.melody.length === 0, 'no melody');
});

if (require.main === module) run('analyze-worker: songs');
module.exports = { run: () => run('analyze-worker: songs') };
