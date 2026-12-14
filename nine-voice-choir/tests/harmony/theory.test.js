/* Theory tests: node tests/harmony/theory.test.js */
'use strict';
const { Theory: T, makeSuite } = require('./fixtures.js');
const TYPES = Object.keys(T.CHORD_TYPES);
const mod12 = (n) => ((Math.round(n) % 12) + 12) % 12;

// ---------------------------------------------------------------- basics
{
  const s = makeSuite('theory: names, rng, scales');
  s.eq(T.NOTE_NAMES.length, 12, 'twelve note names');
  s.eq(T.pcName(3), 'E♭', 'pcName default');
  s.eq(T.pcName(3, { flats: false }), 'D♯', 'pcName sharps');
  s.eq(T.pcName(6, { flats: true }), 'G♭', 'pcName flats');
  s.eq(T.pcName(-1), 'B', 'pcName wraps');
  s.eq(T.midiName(60), 'C4', 'midiName C4');
  s.eq(T.midiName(63), 'E♭4', 'midiName Eb4');
  s.eq(T.midiName(64.31), 'E4 +31¢', 'midiName fractional');
  s.eq(T.midiName(63.8), 'E4 −20¢', 'midiName fractional below');
  const a = T.mulberry32(42), b = T.mulberry32(42), c = T.mulberry32(43);
  const sa = [a(), a(), a()], sb = [b(), b(), b()], sc = [c(), c(), c()];
  s.ok(sa.every((x, i) => x === sb[i]), 'mulberry32 is deterministic');
  s.ok(sa.some((x, i) => x !== sc[i]), 'mulberry32 depends on the seed');
  s.ok(sa.every((x) => x >= 0 && x < 1), 'mulberry32 range');
  s.eq(T.scalePcs(0, 'major').join(), '0,2,4,5,7,9,11', 'C major');
  s.eq(T.scalePcs(5, 'lydian').join(), '5,7,9,11,0,2,4', 'F lydian');
  s.eq(T.scalePcs(7, 'altered').join(), '7,8,10,11,1,3,5', 'G altered');
  s.eq(T.scalePcs(0, 'whole tone').length, 6, 'whole tone');
  s.eq(T.scalePcs(0, 'diminished').length, 8, 'diminished');
  s.eq(T.scalePcs(9, 'harmonic minor').join(), '9,11,0,2,4,5,8', 'A harmonic minor');
  s.eq(T.scalePcs(0, 'lydian dominant').join(), '0,2,4,6,7,9,10', 'C lydian dominant');
  s.eq(T.scalePcs(2, 'melodic minor').join(), '2,4,5,7,9,11,1', 'D melodic minor');
  const key = { tonic: 0, mode: 'major' };
  s.eq(T.chordScale({ root: 7, type: '7' }, key).mode, 'mixolydian', 'G7 in C: mixolydian');
  s.eq(T.chordScale({ root: 1, type: '7' }, key).mode, 'lydian dominant', 'Db7 in C: lydian dominant');
  s.eq(T.chordScale({ root: 5, type: 'maj7' }, key).mode, 'lydian', 'Fmaj7 in C: lydian');
  s.eq(T.chordScale({ root: 0, type: 'maj7' }, key).mode, 'ionian', 'Cmaj7 in C: ionian');
  s.eq(T.chordScale({ root: 2, type: 'm7' }, key).mode, 'dorian', 'Dm7 in C: dorian');
  s.eq(T.chordScale({ root: 4, type: 'm7' }, key).mode, 'phrygian', 'Em7 in C: phrygian');
  s.eq(T.chordScale({ root: 7, type: '7alt' }, key).mode, 'altered', 'G7alt: altered');
  TYPES.forEach((id) => { const cs = T.chordScale({ root: 4, type: id }, key); s.ok(cs && cs.pcs.length >= 5 && T.chordPcs({ root: 4, type: id }).every((p) => cs.pcs.includes(p)), 'chordScale covers ' + id + ' (' + (cs && cs.mode) + ')'); });
  s.done();
}

// ------------------------------------------------------------ dictionary
{
  const s = makeSuite('theory: chord dictionary');
  const wanted = ['maj', 'min', '6', 'm6', '69', 'm69', 'maj7', 'maj9', 'maj13', 'maj7#11', 'maj9#11', 'maj13#11', 'maj7#5', 'add9', 'madd9', 'm7', 'm9', 'm11', 'm13', 'mMaj7', 'mMaj9',
    '7', '9', '13', '7sus4', '9sus4', '13sus4', '7b9', '7#9', '7#11', '9#11', '13#11', '7b13', '7b9b13', '7alt', '13b9', 'dim', 'dim7', 'm7b5', 'm9b5', 'm11b5', 'aug', 'aug7', 'sus2', 'sus4',
    'quartal4', 'quartal5', 'sowhat', 'mu', 'wholetone', 'cluster', 'superlydian', 'lydianstack'];
  wanted.forEach((id) => s.ok(!!T.CHORD_TYPES[id], 'has chord type ' + id));
  const fams = ['major', 'minor', 'dominant', 'diminished', 'suspended', 'other'];
  TYPES.forEach((id) => {
    const t = T.CHORD_TYPES[id];
    s.ok(t.id === id && typeof t.symbol === 'string' && typeof t.name === 'string' && t.name.length > 2, id + ': id/symbol/name');
    s.ok(Array.isArray(t.intervals) && t.intervals[0] === 0 && t.intervals.every((x, i) => i === 0 || x > t.intervals[i - 1]), id + ': intervals form an ascending stack');
    s.ok(t.essential.length >= 1 && t.essential.every((e) => t.intervals.some((i) => i % 12 === e)), id + ': essential tones belong to the chord');
    s.ok(t.spice >= 0 && t.spice <= 1 && fams.includes(t.family), id + ': spice and family');
    s.ok(Array.isArray(t.avoid) && Array.isArray(t.omit) && t.avoid.every((a) => !t.intervals.some((i) => i % 12 === a)), id + ': avoid notes are not chord tones');
    const tones = T.chordTones({ root: 2, type: id });
    s.ok(tones.length === t.intervals.length && tones[0].role === 'root' && tones.every((x) => typeof x.degree === 'string' && ['root', 'third', 'fifth', 'seventh', 'tension'].includes(x.role)), id + ': chordTones');
    s.eq(T.chordPcs({ root: 2, type: id })[0], 2, id + ': chordPcs starts at the root');
  });
  s.eq(T.CHORD_TYPES.lydianstack.intervals.join(), '0,7,14,21,28,35,42', 'lydian stack is root,5,9,13,3,7,#11');
  s.eq(T.CHORD_TYPES.sowhat.intervals.join(), '0,5,10,15,19', 'so what chord');
  s.eq(T.CHORD_TYPES.quartal5.intervals.join(), '0,5,10,15,20', 'five-note quartal stack');
  s.eq(T.chordTones({ root: 0, type: 'maj7#11' }).map((x) => x.degree).join(' '), '1 3 5 7 ♯11', 'degrees of maj7#11');
  s.eq(T.chordTones({ root: 0, type: '7alt' }).map((x) => x.role).join(' '), 'root third seventh tension tension', 'roles of 7alt');
  s.eq(T.chordPcs({ root: 0, type: 'maj', bass: 2 }).join(), '0,4,7,2', 'chordPcs includes a foreign slash bass');
  s.ok(T.CHORD_TYPES.maj7.avoid.includes(5) && T.CHORD_TYPES['7'].avoid.includes(5) && !T.CHORD_TYPES['9sus4'].avoid.includes(5), 'natural 11 is an avoid note on major/dominant, not on sus');
  s.done();
}

// --------------------------------------------------- symbols and parsing
{
  const s = makeSuite('theory: chordSymbol / parseChord');
  s.eq(T.chordSymbol({ root: 1, type: 'maj13#11', bass: 5 }), 'D♭maj13(♯11)/F', 'the spec example');
  s.eq(T.chordSymbol({ root: 1, type: 'maj13#11', bass: 5 }, { flats: false }), 'C♯maj13(♯11)/F', 'sharp spelling');
  TYPES.forEach((id) => {
    for (let r = 0; r < 12; r++) for (const flats of [undefined, true, false]) {
      const chord = { root: r, type: id }, sym = T.chordSymbol(chord, { flats });
      const back = T.parseChord(sym);
      s.ok(back && back.root === r && back.type === id && back.bass == null, 'round trip ' + sym + ' -> ' + JSON.stringify(back));
      const slash = { root: r, type: id, bass: (r + 4) % 12 }, sym2 = T.chordSymbol(slash, { flats });
      const back2 = T.parseChord(sym2);
      s.ok(back2 && back2.root === r && back2.type === id && back2.bass === (r + 4) % 12, 'round trip ' + sym2 + ' -> ' + JSON.stringify(back2));
    }
  });
  const spell = {
    'Dbmaj7#11': [1, 'maj7#11'], 'C7alt': [0, '7alt'], 'F#m9': [6, 'm9'], 'Bb13sus': [10, '13sus4'], 'G/B': [7, 'maj', 11], 'C': [0, 'maj'], 'Am': [9, 'min'], 'A-7': [9, 'm7'],
    'Cmin7': [0, 'm7'], 'CM7': [0, 'maj7'], 'Cmaj7': [0, 'maj7'], 'CΔ7': [0, 'maj7'], 'CΔ': [0, 'maj7'], 'Cm7b5': [0, 'm7b5'], 'Cø': [0, 'm7b5'], 'Cø7': [0, 'm7b5'], 'Cdim7': [0, 'dim7'],
    'C°7': [0, 'dim7'], 'C°': [0, 'dim'], 'C+': [0, 'aug'], 'C7#5': [0, 'aug7'], 'C7(b9)': [0, '7b9'], 'C7b9b13': [0, '7b9b13'], 'C7#9': [0, '7#9'], 'C13(#11)': [0, '13#11'], 'C6/9': [0, '69'],
    'Cm6/9': [0, 'm69'], 'C69': [0, '69'], 'Cm(maj7)': [0, 'mMaj7'], 'CmMaj7': [0, 'mMaj7'], 'CmM7': [0, 'mMaj7'], 'Csus': [0, 'sus4'], 'Csus2': [0, 'sus2'], 'C7sus': [0, '7sus4'], 'C9sus4': [0, '9sus4'],
    'C11': [0, '9sus4'], 'Cadd9': [0, 'add9'], 'Cm(add9)': [0, 'madd9'], 'Cadd2': [0, 'mu'], 'E♭maj9': [3, 'maj9'], 'F♯7(♯9)': [6, '7#9'], 'Ab7(b9)/C': [8, '7b9', 0], 'D/F#': [2, 'maj', 6],
    'Bbm11': [10, 'm11'], 'Gmaj13#11': [7, 'maj13#11'], 'C 7': [0, '7'], 'Cmaj7(#5)': [0, 'maj7#5'], 'Calt': [0, '7alt'], 'Cm13': [0, 'm13'], 'Cmaj9(#11)/E': [0, 'maj9#11', 4], 'C7(#11)': [0, '7#11'], 'Fmin': [5, 'min']
  };
  Object.keys(spell).forEach((txt) => {
    const c = T.parseChord(txt), w = spell[txt];
    s.ok(c && c.root === w[0] && c.type === w[1] && (w[2] == null ? c.bass == null : c.bass === w[2]), 'parse "' + txt + '" -> ' + JSON.stringify(c));
  });
  ['', 'H7', 'Cfoo', 'hello', '7', null, undefined, 42].forEach((txt) => s.eq(T.parseChord(txt), null, 'parse garbage ' + JSON.stringify(txt)));
  s.done();
}

// --------------------------------------------------------------- identify
{
  const s = makeSuite('theory: identify / negativeHarmony / justOffsets');
  TYPES.forEach((id) => {
    const t = T.CHORD_TYPES[id];
    for (let r = 0; r < 12; r++) {
      const got = T.identify(T.chordPcs({ root: r, type: id }), r);
      const want = t.alias || id; // mu = add9 and the lydian stack = maj13(#11) as pitch-class sets
      s.ok(got && got.root === r && got.type === want && got.bass == null, 'identify ' + T.chordSymbol({ root: r, type: id }) + ' -> ' + (got && got.symbol));
    }
  });
  s.eq(T.identify([0, 4, 7], 4).symbol, 'C/E', 'first inversion triad');
  s.eq(T.identify([9, 0, 4, 7]).type === 'm7' || T.identify([9, 0, 4, 7]).type === '6', true, 'Am7 / C6 without a bass');
  s.eq(T.identify([9, 0, 4, 7], 9).symbol, 'Am7', 'Am7 over A');
  s.eq(T.identify([9, 0, 4, 7], 0).symbol, 'C6', 'C6 over C');
  s.ok(typeof T.identify([0, 1, 2, 6, 11], 0).symbol === 'string', 'identify always answers for odd sets');
  s.eq(T.identify([]), null, 'identify of nothing');
  // negative harmony
  const neg = T.negativeHarmony({ root: 7, type: '7' }, 0);
  s.ok((neg.root === 5 && neg.type === 'm6') || (neg.root === 2 && neg.type === 'm7b5'), 'V7 in C mirrors to iv6 / ii half-diminished: ' + T.chordSymbol(neg));
  s.eq(T.chordSymbol(neg), 'Fm6', 'G7 -> Fm6');
  const negI = T.negativeHarmony({ root: 0, type: 'maj' }, 0);
  s.ok(negI.root === 0 && negI.type === 'min', 'the tonic triad mirrors onto the same root (C -> Cm): ' + T.chordSymbol(negI));
  s.eq(T.chordSymbol(T.negativeHarmony({ root: 2, type: 'm7' }, 0)), 'B♭6', 'Dm7 mirrors to Bb6 (= Gm7)');
  s.eq(T.chordSymbol(T.negativeHarmony({ root: 5, type: 'maj' }, 0)), 'Gm', 'F mirrors to Gm');
  s.eq(T.chordSymbol(T.negativeHarmony({ root: 7, type: '9' }, 0)), 'B♭9', 'G9 mirrors to the backdoor Bb9');
  for (let k = 0; k < 12; k++) TYPES.forEach((id) => {
    const c = { root: (k * 5) % 12, type: id }, n = T.negativeHarmony(c, k);
    const refl = T.chordPcs(c).map((p) => mod12(2 * k + 7 - p)).sort().join();
    s.ok(n && T.CHORD_TYPES[n.type] && Number.isInteger(n.root), 'negativeHarmony answers for ' + id);
    if (!T.CHORD_TYPES[id].alias) s.eq(T.chordPcs(n).slice().sort().join() === refl || !T.identify(T.chordPcs(c).map((p) => mod12(2 * k + 7 - p))).exact, true, 'mirror of ' + T.chordSymbol(c) + ' keeps the reflected pitch classes: ' + T.chordSymbol(n));
  });
  // just intonation
  const jo = T.justOffsets({ root: 0, type: 'maj' }, [48, 52, 55, 60, 64]);
  s.near(jo[1], -13.69, 0.05, 'major third');
  s.near(jo[2], 1.96, 0.05, 'fifth');
  s.near(jo[0], 0, 1e-9, 'root');
  s.near(jo[4], -13.69, 0.05, 'third an octave up');
  s.near(T.justOffsets({ root: 9, type: 'min' }, [45, 48, 52])[1], 15.64, 0.05, 'minor third');
  s.near(T.justOffsets({ root: 7, type: '7' }, [43, 47, 50, 53])[3], -31.17, 0.05, 'harmonic seventh 7:4 on a dominant');
  s.near(T.justOffsets({ root: 7, type: '7' }, [53], { harmonic7: false })[0], 17.6, 0.05, '5-limit seventh when asked');
  s.near(T.justOffsets({ root: 2, type: 'm7' }, [60])[0], 17.6, 0.05, 'minor seventh 9:5 on a minor chord');
  s.near(T.justOffsets({ root: 0, type: 'maj7#11' }, [66], { undecimal: true })[0], -48.68, 0.05, '11:8 for #11 when flagged');
  s.near(T.justOffsets({ root: 0, type: 'maj7#11' }, [66])[0], -9.78, 0.05, '45:32 for #11 by default');
  s.near(T.justOffsets({ root: 0, type: 'lydianstack' }, [43, 50, 66])[2], 11.73, 0.05, 'stack of fifths stays Pythagorean');
  TYPES.forEach((id) => { const off = T.justOffsets({ root: 3, type: id }, [39, 46, 51, 55, 58, 62, 65, 69, 72]); s.ok(off.length === 9 && off.every((c) => Number.isFinite(c) && Math.abs(c) < 50), 'offsets finite for ' + id); });
  s.done();
}

// ---------------------------------------------------------------- voicing
function checkBasic(s, chord, v, n, style, label) {
  s.eq(v.length, n, label + ': length');
  s.ok(v.every((x) => Number.isInteger(x)), label + ': integer pitches');
  const problems = T.checkVoicing(chord, v, { style });
  s.ok(problems.length === 0, label + ': ' + v.join(' ') + ' -> ' + problems.join('; '));
}
{
  const s = makeSuite('theory: voice() for every chord type, N = 3..9, every style, every root');
  const t0 = Date.now();
  TYPES.forEach((id) => {
    for (let r = 0; r < 12; r++) for (let n = 3; n <= 9; n++) for (const style of T.STYLES) {
      const chord = { root: r, type: id };
      const v = T.voice(chord, { voices: n, style });
      checkBasic(s, chord, v, n, style, T.chordSymbol(chord) + ' x' + n + ' ' + style);
    }
  });
  console.log('     (' + (TYPES.length * 12 * 7 * T.STYLES.length) + ' voicings in ' + (Date.now() - t0) + ' ms)');
  // independent re-statement of the rules on a sample, so checkVoicing itself is checked
  for (const id of ['maj', 'm9', '13', 'maj13#11', '7alt', 'dim7', '13sus4']) for (let r = 0; r < 12; r++) for (const n of [3, 5, 6, 9]) for (const style of ['gospel', 'collier', 'close', 'spread', 'drop2']) {
    const chord = { root: r, type: id }, v = T.voice(chord, { voices: n, style }), t = T.CHORD_TYPES[id], label = T.chordSymbol(chord) + ' x' + n + ' ' + style;
    s.ok(v[0] % 12 === r && v[0] >= 36 && v[0] <= 55, label + ': bass sings the root in the bass range');
    for (let i = 1; i < n; i++) {
      const lo = v[i - 1], d = v[i] - lo;
      s.ok(v[i] >= 45 && v[i] <= 76 && d >= 0, label + ': ascending, in range');
      s.ok(!(lo < 48 && d < 7) && !(lo < 52 && (d === 3 || d === 4)) && !(lo < 60 && (d === 1 || d === 2)), label + ': low interval limits (' + v.join(' ') + ')');
      s.ok(t.pcs.includes(mod12(v[i] - r)), label + ': only chord tones');
      if (n <= t.pcs.length) s.ok(d > 0, label + ': no unison');
    }
    t.essential.forEach((e) => s.ok(v.some((p) => mod12(p - r) === e), label + ': essential tone ' + e));
    if (t.family === 'dominant') s.ok(v.filter((p) => mod12(p - r) === 10).length <= 1, label + ': dominant seventh not doubled (' + v.join(' ') + ')');
  }
  // options
  for (let r = 0; r < 12; r++) {
    const slash = { root: r, type: 'maj9', bass: (r + 4) % 12 };
    for (const n of [4, 6, 9]) { const v = T.voice(slash, { voices: n }); s.eq(v[0] % 12, (r + 4) % 12, 'slash bass in the bass voice'); s.ok(T.checkVoicing(slash, v).length === 0, 'slash voicing valid: ' + T.checkVoicing(slash, v)[0]); }
  }
  s.eq(T.voice({ root: 0, type: 'maj' }, { voices: 1 }).length, 1, 'one voice');
  s.eq(T.voice({ root: 0, type: 'maj7' }, { voices: 2 }).length, 2, 'two voices');
  s.eq(T.voice({ root: 0, type: 'maj9' }, { voices: 6, top: 71, topFixed: true })[5], 71, 'fixed top note');
  s.ok(Math.abs(T.voice({ root: 0, type: 'maj9' }, { voices: 6, top: 74 })[5] - 74) <= 2, 'top note near the requested pitch');
  const narrow = T.voice({ root: 2, type: 'm11' }, { voices: 5, range: { bass: [40, 52], upper: [50, 70], comfortTop: 67 } });
  s.ok(narrow[0] >= 40 && narrow[0] <= 52 && narrow.slice(1).every((p) => p >= 50 && p <= 70), 'range override respected: ' + narrow.join(' '));
  const lo = T.voice({ root: 0, type: 'maj9' }, { voices: 6, spread: 0 }), hi = T.voice({ root: 0, type: 'maj9' }, { voices: 6, spread: 1 });
  s.ok(hi[5] - hi[0] > lo[5] - lo[0], 'spread widens the voicing (' + lo.join(' ') + ' | ' + hi.join(' ') + ')');
  // style fingerprints
  const mu = T.voice({ root: 4, type: 'mu' }, { voices: 6 });
  s.ok(mu.some((p, i) => i > 0 && p - mu[i - 1] === 2 && mod12(p - 4) === 4), 'mu chord keeps its second-against-third rub: ' + mu.join(' '));
  const q = T.voice({ root: 4, type: 'quartal5' }, { voices: 5 });
  s.eq(q.slice(1).map((p, i) => (i ? p - q[i] : 0)).slice(1).join(), '5,5,5', 'quartal chord stacked in fourths: ' + q.join(' '));
  const sw = T.voice({ root: 2, type: 'sowhat' }, { voices: 5 });
  s.eq(sw.slice(2).map((p, i) => p - sw[i + 1]).join(), '5,5,4', 'so what voicing: fourths and a third on top: ' + sw.join(' '));
  const g = T.voice({ root: 0, type: '13' }, { voices: 7, style: 'gospel' });
  s.ok([0, 7].includes(mod12(g[1])) && [0, 7].includes(mod12(g[2])), 'gospel: root/fifth foundation at the bottom: ' + g.join(' '));
  s.ok(g.slice(4).some((p) => [2, 9].includes(mod12(p))), 'gospel: tensions on top: ' + g.join(' '));
  const col = T.voice({ root: 0, type: 'maj13#11' }, { voices: 9, style: 'collier' });
  s.ok(col[1] - col[0] === 7 || col[2] - col[1] === 7, 'collier: a fifth at the bottom: ' + col.join(' '));
  s.ok(col.slice(-4).some((p, i, a) => i > 0 && p - a[i - 1] <= 2), 'collier: a second near the top: ' + col.join(' '));
  const cl = T.voice({ root: 0, type: 'maj9' }, { voices: 6, style: 'cluster' }), sp = T.voice({ root: 0, type: 'maj9' }, { voices: 6, style: 'spread' });
  s.ok(cl[5] - cl[1] < sp[5] - sp[1], 'cluster is tighter than spread');
  const d2 = T.voice({ root: 0, type: 'maj7' }, { voices: 5, style: 'drop2' });
  s.ok(d2[4] - d2[3] >= 5, 'drop2 opens a gap under the top voice: ' + d2.join(' '));
  // determinism with an rng
  const v1 = T.voice({ root: 5, type: '13#11' }, { voices: 8, rng: T.mulberry32(5) }), v2 = T.voice({ root: 5, type: '13#11' }, { voices: 8, rng: T.mulberry32(5) });
  s.eq(v1.join(), v2.join(), 'same rng seed, same voicing');
  s.done();
}

// ----------------------------------------------------------- voice leading
{
  const s = makeSuite('theory: voice leading with prev');
  const rng = T.mulberry32(2024);
  let withPrev = 0, without = 0, steps = 0, common = 0, bigLeaps = 0, inner = 0, invalid = 0;
  for (const n of [4, 6, 9]) for (let run = 0; run < 12; run++) {
    let prev = null, prevFree = null;
    for (let k = 0; k < 10; k++) {
      const chord = T.randomChord({ spice: 0.2 + 0.6 * rng(), key: { tonic: run % 12, mode: 'major' }, rng });
      const led = T.voice(chord, { voices: n, prev }), free = T.voice(chord, { voices: n });
      if (T.checkVoicing(chord, led).length) invalid++;
      if (prev) {
        steps++;
        for (let i = 0; i < n; i++) {
          withPrev += Math.abs(led[i] - prev[i]); without += Math.abs(free[i] - prevFree[i]);
          if (led[i] === prev[i]) common++;
          if (i > 0 && i < n - 1) { inner++; if (Math.abs(led[i] - prev[i]) > 7) bigLeaps++; }
        }
      }
      prev = led; prevFree = free;
    }
  }
  console.log('     average movement per chord change: ' + (withPrev / steps).toFixed(1) + ' semitones with prev, ' + (without / steps).toFixed(1) + ' without; ' +
    (100 * bigLeaps / inner).toFixed(1) + '% inner-voice leaps beyond a fifth');
  s.ok(withPrev < without * 0.85, 'voice leading moves less in total');
  s.ok(common > steps, 'common tones are kept (' + common + ' over ' + steps + ' changes)');
  s.ok(bigLeaps / inner < 0.05, 'inner voices rarely leap more than a fifth');
  s.eq(invalid, 0, 'voice-led voicings still obey every rule');
  const a = T.voice({ root: 0, type: 'maj9' }, { voices: 6 }), b = T.voice({ root: 0, type: 'maj9' }, { voices: 6, prev: a });
  s.eq(b.join(), a.join(), 'same chord again: nothing moves');
  const c = T.voice({ root: 9, type: 'm9' }, { voices: 9, prev: [36, 48, 55, 60] });
  s.eq(c.length, 9, 'prev with a different voice count is tolerated');
  s.done();
}

// ----------------------------------------------------------- random chords
{
  const s = makeSuite('theory: randomChord');
  const rng = T.mulberry32(9);
  const avg = (spice, key) => { let t = 0, mx = 0; for (let i = 0; i < 400; i++) { const c = T.randomChord({ spice, key, rng }); const sp = T.CHORD_TYPES[c.type].spice; t += sp; mx = Math.max(mx, sp); s.ok(c.root >= 0 && c.root < 12 && !!T.CHORD_TYPES[c.type], 'valid chord'); } return { mean: t / 400, max: mx }; };
  const k = { tonic: 0, mode: 'major' };
  const lowK = avg(0, k), low = avg(0), mid = avg(0.5, k), high = avg(1, k);
  console.log('     mean type spice: ' + lowK.mean.toFixed(2) + ' (spice 0, in key), ' + low.mean.toFixed(2) + ' (spice 0, no key), ' + mid.mean.toFixed(2) + ' (0.5), ' + high.mean.toFixed(2) + ' (1)');
  s.ok(lowK.max <= 0.3, 'spice 0 in a key: plain triads / sevenths only');
  s.ok(low.mean < 0.2, 'spice 0 without a key: mostly plain');
  s.ok(lowK.mean < mid.mean && mid.mean < high.mean, 'spicier request, spicier chords');
  s.ok(high.mean > 0.6, 'spice 1: altered / lydian / cluster colours');
  s.done();
}
