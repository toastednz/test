/* Arranger tests: node tests/harmony/arranger.test.js */
'use strict';
const { Theory: T, Arranger: A, makeSuite, syntheticAnalysis } = require('./fixtures.js');

const STYLES = ['pad', 'rhythmic', 'collier', 'bells'];
const TOL = 0.6; // semitones of slack for tuning / just-intonation offsets

// structural checks every arrangement must pass; returns a list of problems
function validate(arr, analysis, opt) {
  const bad = [];
  const N = arr.voices, dur = analysis.duration || 0;
  if (!Array.isArray(arr.events) || !Array.isArray(arr.chords) || !arr.summary) return ['malformed result'];
  let lastStart = -Infinity;
  const byVoice = [];
  for (let v = 0; v < N; v++) byVoice.push([]);
  arr.events.forEach((e, i) => {
    if (!(e.voice >= 0 && e.voice < N && Number.isInteger(e.voice))) { bad.push('bad voice index at ' + i); return; }
    if (![e.start, e.end, e.midi, e.vel].every(Number.isFinite)) bad.push('non-finite field at ' + i);
    if (e.start < lastStart - 1e-9) bad.push('events not sorted at ' + i);
    lastStart = e.start;
    if (e.end - e.start < 0.08 - 1e-6) bad.push('event shorter than 80 ms at ' + i + ' (' + (e.end - e.start).toFixed(3) + ')');
    if (e.start < -1e-9 || e.end > dur + 1e-6) bad.push('event outside the song at ' + i);
    if (!(e.vel > 0 && e.vel <= 1)) bad.push('velocity out of range at ' + i);
    const R = e.voice === 0 ? T.RANGE.bass : T.RANGE.upper;
    if (e.midi < R[0] - TOL || e.midi > R[1] + TOL) bad.push('voice ' + e.voice + ' out of range: ' + e.midi + ' at ' + e.start);
    if (e.glideFrom != null && (!Number.isFinite(e.glideFrom) || !(e.glideTime > 0) || e.glideTime > e.end - e.start + 1e-6)) bad.push('bad glide at ' + i);
    if (e.vowel != null && e.vowel !== 'oo' && e.vowel !== 'ah') bad.push('bad vowel at ' + i);
    byVoice[e.voice].push(e);
  });
  byVoice.forEach((list, v) => {
    for (let i = 1; i < list.length; i++) {
      const gap = list[i].start - list[i - 1].end;
      if (gap < -1e-6) bad.push('overlap in voice ' + v + ' at ' + list[i].start);
      else if (gap < 0.03 - 1e-6 && list[i].glideFrom == null) bad.push('no breath gap in voice ' + v + ' at ' + list[i].start + ' (' + gap.toFixed(4) + ')');
    }
  });
  arr.chords.forEach((c, i) => {
    if (!(c.end > c.start) || typeof c.symbol !== 'string' || typeof c.roman !== 'string' || !Array.isArray(c.notes) || c.notes.length < Math.min(3, N) || c.notes.length > N ||
      c.notes.some((p, k) => k && p < c.notes[k - 1])) bad.push('bad chord entry ' + i);
    if (!['detected', 'reharm', 'passing'].includes(c.source)) bad.push('bad chord source ' + c.source);
    if (i && c.start < arr.chords[i - 1].start) bad.push('chords not sorted');
  });
  return bad;
}

// every detected chord region must be carried by at least three voices
function coverage(arr, analysis) {
  const bad = [];
  analysis.chords.forEach((c) => {
    if (c.quality === 'N') return;
    const voices = new Set();
    arr.events.forEach((e) => { if (Math.min(e.end, c.end) - Math.max(e.start, c.start) > 0.05) voices.add(e.voice); });
    if (voices.size < 3) bad.push('only ' + voices.size + ' voices in chord region ' + c.start + '-' + c.end);
  });
  return bad;
}

// share of sounding time that stays inside "detected chord + diatonic notes"
function purity(arr, analysis) {
  const scale = T.scalePcs(analysis.key.tonic, analysis.key.mode);
  const Q = { maj: [0, 4, 7], min: [0, 3, 7], dom7: [0, 4, 7, 10], maj7: [0, 4, 7, 11], min7: [0, 3, 7, 10], dim: [0, 3, 6], hdim: [0, 3, 6, 10], sus4: [0, 5, 7] };
  let inside = 0, total = 0;
  arr.events.forEach((e) => {
    const pc = ((Math.round(e.midi - analysis.tuningCents / 100) % 12) + 12) % 12;
    analysis.chords.forEach((c) => {
      const ov = Math.min(e.end, c.end) - Math.max(e.start, c.start);
      if (ov <= 0) return;
      total += ov;
      if (scale.includes(pc) || Q[c.quality].some((p) => (c.root + p) % 12 === pc)) inside += ov;
    });
  });
  return total ? inside / total : 1;
}

const s1 = makeSuite('arranger: synthetic song, every style / spice / voice count');
const song = syntheticAnalysis();
for (const style of STYLES) for (const spice of [0, 0.5, 1]) for (const voices of [6, 9]) {
  const label = style + ' spice ' + spice + ' x' + voices;
  const opt = { voices, spice, style, density: 0.5, tuning: 'equal', followMelody: true, seed: 11 };
  const arr = s1.throwsNot(() => A.arrange(song, opt), label);
  if (!arr) continue;
  s1.eq(arr.voices, voices, label + ': voices');
  s1.ok(arr.events.length > 50, label + ': has events (' + arr.events.length + ')');
  validate(arr, song, opt).slice(0, 4).forEach((p) => s1.ok(false, label + ': ' + p));
  coverage(arr, song).slice(0, 3).forEach((p) => s1.ok(false, label + ': ' + p));
  s1.ok(validate(arr, song, opt).length === 0, label + ': valid');
  s1.ok(coverage(arr, song).length === 0, label + ': coverage');
  // determinism
  const again = A.arrange(song, opt);
  s1.ok(JSON.stringify(again) === JSON.stringify(arr), label + ': same seed gives the same arrangement');
  const other = A.arrange(song, Object.assign({}, opt, { seed: 12 }));
  if (spice > 0 || style !== 'bells') s1.ok(JSON.stringify(other.events) !== JSON.stringify(arr.events), label + ': another seed gives another arrangement');
  if (spice === 0) {
    const p = purity(arr, song);
    s1.ok(p >= 0.9, label + ': at spice 0, ' + (p * 100).toFixed(1) + '% of sounding time is chord tones + diatonic notes');
    s1.eq(arr.summary.passing, 0, label + ': no passing chords at spice 0');
  }
  s1.ok(Array.isArray(A.describe(arr)) && A.describe(arr).length >= 2 && A.describe(arr).every((l) => typeof l === 'string'), label + ': describe()');
}
s1.done();

const s2 = makeSuite('arranger: options and tuning');
{
  const base = { voices: 6, spice: 0.5, style: 'pad', seed: 3 };
  const eq = A.arrange(song, Object.assign({ tuning: 'equal' }, base));
  const ji = A.arrange(song, Object.assign({ tuning: 'just' }, base));
  s2.eq(eq.events.length, ji.events.length, 'just tuning keeps the notes');
  const frac = (x) => Math.abs(x - Math.round(x));
  s2.ok(eq.events.every((e) => Math.abs(frac(e.midi) - 0.12) < 1e-6), 'equal tuning: every pitch carries the recording offset (+12 cents)');
  s2.ok(ji.events.some((e, i) => Math.abs(e.midi - eq.events[i].midi) > 0.05), 'just tuning moves thirds/sevenths');
  s2.ok(ji.events.every((e, i) => Math.abs(e.midi - eq.events[i].midi) < 0.5), 'just offsets stay below a quarter-tone');
  s2.ok(validate(ji, song).length === 0, 'just-tuned arrangement is valid: ' + validate(ji, song)[0]);
  for (const v of [3, 4, 5, 7, 8]) {
    const arr = s2.throwsNot(() => A.arrange(song, { voices: v, spice: 0.7, style: 'collier', seed: 5 }), v + ' voices');
    if (arr) { s2.eq(arr.voices, v, 'voice count ' + v); s2.ok(validate(arr, song).length === 0, v + ' voices valid: ' + validate(arr, song)[0]); }
  }
  // melody following: the top harmony voice sits under the tune and never a semitone from it
  const fm = A.arrange(song, { voices: 6, spice: 0.5, style: 'pad', followMelody: true, seed: 2 });
  let below = 0, clash = 0, n = 0;
  fm.chords.forEach((c) => {
    const m = song.melody.find((x) => x.start >= c.start - 1e-6 && x.start < c.end);
    if (!m) return;
    n++;
    const top = c.notes[c.notes.length - 1];
    if (top < m.midi) below++;
    if (c.notes.some((p) => Math.abs(p - m.midi) === 1)) clash++;
  });
  s2.ok(below / n > 0.9, 'top voice stays below the melody on ' + below + '/' + n + ' chords');
  s2.eq(clash, 0, 'no voice a semitone away from the melody note');
  // density changes the amount of singing
  const thin = A.arrange(song, { voices: 9, spice: 0.5, style: 'rhythmic', density: 0.1, seed: 2 });
  const busy = A.arrange(song, { voices: 9, spice: 0.5, style: 'rhythmic', density: 0.9, seed: 2 });
  s2.ok(busy.events.length > thin.events.length, 'higher density sings more notes (' + thin.events.length + ' -> ' + busy.events.length + ')');
  // a song that ends on the tonic gets its final colour
  const endC = A.arrange(syntheticAnalysis({ endOnTonic: true }), { voices: 9, spice: 0.9, style: 'collier', seed: 4 });
  s2.ok(/♯11|lyd|6\/9/.test(endC.summary.finalChord), 'final tonic gets a lydian or 6/9 colour: ' + endC.summary.finalChord);
  const lastEnd = Math.max.apply(null, endC.events.map((e) => e.end));
  s2.ok(lastEnd > 63.5, 'final chord is held to the end of the song');
}
s2.done();

const s3 = makeSuite('arranger: degenerate and hostile input');
{
  const wellFormed = (arr, label, analysis) => {
    s3.ok(arr && Array.isArray(arr.events) && Array.isArray(arr.chords) && arr.summary && typeof arr.summary.key === 'string', label + ': well-formed result');
    if (arr) { const v = validate(arr, analysis || { duration: Infinity }); s3.ok(v.length === 0, label + ': valid (' + v[0] + ')'); s3.ok(Array.isArray(A.describe(arr)), label + ': describe'); }
  };
  const cases = {
    'undefined analysis': undefined,
    'empty object': {},
    'no chords': Object.assign(syntheticAnalysis(), { chords: [] }),
    'no chords, no key': Object.assign(syntheticAnalysis(), { chords: [], key: null }),
    'no beats': Object.assign(syntheticAnalysis(), { beats: [], downbeats: [] }),
    'no beats, no tempo': Object.assign(syntheticAnalysis(), { beats: [], downbeats: [], tempo: 0 }),
    'empty melody': syntheticAnalysis({ noMelody: true }),
    'no energy, no sections': Object.assign(syntheticAnalysis(), { energy: [], sections: [] }),
    'three-second file': { duration: 3, tempo: 120, beats: [0.1, 0.6, 1.1, 1.6, 2.1, 2.6], meter: 4, downbeats: [0, 4], tuningCents: -8, key: { tonic: 9, mode: 'minor', confidence: 0.4 },
      chords: [{ start: 0, end: 3, root: 9, quality: 'min', bass: 9, confidence: 0.7 }], melody: [], energy: [{ t: 0, rms: 0.2 }, { t: 3, rms: 0.2 }], sections: [] },
    'all N chords': Object.assign(syntheticAnalysis(), { chords: [{ start: 0, end: 64, root: 0, quality: 'N', bass: 0, confidence: 0 }] }),
    'garbage fields': { duration: 20, tempo: NaN, beats: [0, 'x', null, 1, 1, 2, 3.5, -4], meter: 99, downbeats: [0, 400, -2], tuningCents: 'flat', key: { tonic: 14, mode: 7 },
      chords: [null, { start: 5, end: 2, root: 0, quality: 'maj' }, { start: 0, end: 9, root: 26, quality: 'dom7', bass: -3, confidence: 2 }, { start: 9, end: 15, root: 5, quality: 'weird' }, { start: 15, end: 40, root: 5, quality: 'maj7' }],
      melody: [{ start: 1, end: 0.5, midi: 60 }, { start: 2, end: 3, midi: 500 }, { start: 3, end: 4, midi: 67.3 }], energy: [{ t: 0, rms: -1 }, { t: 'a' }, { t: 10, rms: 0.5 }], sections: [{ start: 3 }, null] },
    'silent song': Object.assign(syntheticAnalysis(), { energy: [{ t: 0, rms: 0 }, { t: 64, rms: 0 }] }),
    'odd meter, slash chords, low-confidence blips': {
      duration: 21, tempo: 100, beats: Array.from({ length: 35 }, (_, i) => i * 0.6), meter: 7, downbeats: [0, 7, 14, 21, 28], tuningCents: 30, key: { tonic: 3, mode: 'major', confidence: 0.8 },
      chords: [{ start: 0, end: 4.2, root: 3, quality: 'maj7', bass: 7, confidence: 0.8 }, { start: 4.2, end: 4.5, root: 6, quality: 'dim', bass: 6, confidence: 0.1 }, { start: 4.5, end: 8.4, root: 8, quality: 'maj', bass: 0, confidence: 0.7 },
        { start: 8.4, end: 12.6, root: 10, quality: 'dom7', bass: 10, confidence: 0.9 }, { start: 12.6, end: 13, root: 1, quality: 'hdim', bass: 1, confidence: 0.3 }, { start: 13, end: 16.8, root: 5, quality: 'min7', bass: 5, confidence: 0.6 },
        { start: 16.8, end: 19, root: 10, quality: 'sus4', bass: 10, confidence: 0.8 }, { start: 19, end: 21, root: 3, quality: 'maj', bass: 3, confidence: 0.9 }],
      melody: [{ start: 0, end: 21, midi: 91, confidence: 0.9 }], energy: [{ t: 0, rms: 0.3 }, { t: 21, rms: 0.6 }], sections: [{ start: 0, end: 21, level: 0.5 }] }
  };
  Object.keys(cases).forEach((name) => {
    for (const style of STYLES) for (const voices of [3, 9]) {
      const label = name + ' / ' + style + ' x' + voices;
      const arr = s3.throwsNot(() => A.arrange(cases[name], { voices, spice: 0.8, style, density: 0.7, tuning: 'just', seed: 1 }), label);
      wellFormed(arr, label, cases[name] && cases[name].duration ? cases[name] : null);
    }
  });
  s3.eq(A.arrange(cases['all N chords'], {}).chords.filter((c) => c.source === 'detected').length, 0, 'N chords are never sung as detected chords');
  s3.eq(A.arrange(cases['no chords, no key'], {}).events.length, 0, 'no chords and no key: the choir rests');
  s3.ok(A.arrange(cases['no chords'], {}).events.length > 0, 'no chords but a key: key-based pads');
  s3.eq(A.arrange(cases['silent song'], {}).events.length, 0, 'silence in, silence out');
  s3.ok(A.arrange(cases['three-second file'], {}).events.length >= 3, 'three-second file still gets a chord');
  s3.throwsNot(() => A.arrange(song, { voices: 99, spice: -3, style: 'nonsense', density: 'x', seed: 'abc' }), 'nonsense options');
  s3.ok(Array.isArray(A.describe(null)) && Array.isArray(A.describe({})), 'describe() tolerates junk');
}
s3.done();
