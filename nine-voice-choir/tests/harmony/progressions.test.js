/* Progression generator tests: node tests/harmony/progressions.test.js */
'use strict';
const { Theory: T, makeSuite } = require('./fixtures.js');
const mod12 = (n) => ((Math.round(n) % 12) + 12) % 12;
const IDS = T.PROGRESSION_STYLES.map((s) => s.id);

function checkStep(s, st, voices, label, opts) {
  opts = opts || {};
  s.ok(st && st.chord && T.CHORD_TYPES[st.chord.type] && Number.isInteger(st.chord.root) && st.chord.root >= 0 && st.chord.root < 12, label + ': chord object');
  s.ok(typeof st.symbol === 'string' && st.symbol.length > 0 && typeof st.roman === 'string' && st.roman.length > 0 && typeof st.comment === 'string', label + ': symbol / roman / comment');
  s.ok(st.beats > 0, label + ': beats');
  const back = T.parseChord(st.symbol);
  s.ok(back && back.root === st.chord.root && back.type === st.chord.type && (back.bass == null ? st.chord.bass == null || st.chord.bass === st.chord.root : back.bass === st.chord.bass), label + ': symbol parses back (' + st.symbol + ')');
  const shift = (st.chord.cents || 0) / 100;
  const v = st.notes.map((n) => n - shift);
  s.eq(v.length, voices, label + ': one note per voice');
  s.ok(v.every((n) => Math.abs(n - Math.round(n)) < 1e-6), label + ': notes are chord pitches plus the declared cents');
  const r = v.map(Math.round);
  s.ok(r.every((n, i) => i === 0 || n >= r[i - 1]), label + ': ascending ' + r.join(' '));
  s.ok(r[0] >= T.RANGE.bass[0] && r[0] <= T.RANGE.bass[1] && r.slice(1).every((n) => n >= T.RANGE.upper[0] && n <= T.RANGE.upper[1]), label + ': in range ' + r.join(' '));
  s.eq(mod12(r[0]), st.chord.bass != null ? st.chord.bass : st.chord.root, label + ': bass voice sings the chord bass');
  if (!opts.loose) {
    const problems = T.checkVoicing(st.chord, r, { skipEssential: !!opts.fixedTop });
    s.ok(problems.length === 0, label + ' (' + st.symbol + '): ' + r.join(' ') + ' -> ' + problems.join('; '));
  }
}

{
  const s = makeSuite('progressions: every style, 6 and 9 voices, several seeds, lengths and keys');
  s.ok(IDS.length >= 11 && ['gospel', 'neo-soul', 'collier', 'negative', 'coltrane', 'planing', 'mediants', 'lydian-ladder', 'one-note', 'random', 'microtonal'].every((id) => IDS.includes(id)), 'all eleven styles listed');
  T.PROGRESSION_STYLES.forEach((p) => s.ok(typeof p.name === 'string' && typeof p.description === 'string' && p.description.length > 10, p.id + ': name and description'));
  let count = 0;
  for (const id of IDS) for (const voices of [6, 9]) for (const seed of [1, 2, 3, 4, 5]) for (const length of [4, 7, 8, 12, 16]) {
    const key = { tonic: (seed * 5 + length) % 12, mode: seed % 2 ? 'major' : 'minor' };
    const spice = [0.2, 0.5, 0.8, 1, 0][seed - 1];
    const label = id + ' x' + voices + ' seed ' + seed + ' len ' + length;
    const p = s.throwsNot(() => T.generateProgression({ style: id, key, length, spice, voices, rng: T.mulberry32(seed) }), label);
    if (!p) continue;
    count++;
    s.eq(p.steps.length, length, label + ': requested length');
    s.ok(p.name && p.description && p.key && p.key.tonic === key.tonic, label + ': header');
    // planing moves a fixed shape: the shape itself is checked, parallel copies only for range
    p.steps.forEach((st, i) => checkStep(s, st, voices, label + ' #' + i, { loose: id === 'planing' || id === 'microtonal' && false, fixedTop: id === 'one-note' }));
    const again = T.generateProgression({ style: id, key, length, spice, voices, rng: T.mulberry32(seed) });
    s.ok(JSON.stringify(again) === JSON.stringify(p), label + ': deterministic');
    if (id !== 'lydian-ladder' && id !== 'negative' && id !== 'coltrane') {
      const other = T.generateProgression({ style: id, key, length, spice, voices, rng: T.mulberry32(seed + 100) });
      if (length >= 8) s.ok(JSON.stringify(other.steps.map((x) => x.notes)) !== JSON.stringify(p.steps.map((x) => x.notes)), label + ': a different seed gives a different result');
    }
    const last = p.steps[length - 1].chord;
    if (!['planing', 'lydian-ladder', 'one-note'].includes(id)) s.eq(last.root, key.tonic, label + ': ends on the tonic (' + p.steps[length - 1].symbol + ')');
  }
  console.log('     (' + count + ' progressions generated)');
  s.done();
}

{
  const s = makeSuite('progressions: style-specific musical logic');
  const C = { tonic: 0, mode: 'major' };
  const gen = (style, o) => T.generateProgression(Object.assign({ style, key: C, length: 8, spice: 0.6, voices: 6, rng: T.mulberry32(1) }, o));
  const types = (p) => p.steps.map((x) => x.chord.type);
  const roots = (p) => p.steps.map((x) => x.chord.root);
  // gospel: over many seeds we must meet passing diminished chords, 7#9 turnarounds and secondary dominants
  let dim = 0, sharp9 = 0, secdom = 0, plagal = 0, tritone = 0, backdoor = 0, m11 = 0, iiVI = 0;
  for (let seed = 1; seed <= 20; seed++) {
    const g = gen('gospel', { length: 12, rng: T.mulberry32(seed) });
    g.steps.forEach((st, i) => {
      if (st.chord.type === 'dim7') dim++;
      if (st.chord.type === '7#9') sharp9++;
      if (T.CHORD_TYPES[st.chord.type].family === 'dominant' && st.chord.root !== 7) secdom++;
      if (i && g.steps[i - 1].chord.root === 5 && st.chord.root === 0) plagal++;
    });
    const n = gen('neo-soul', { length: 12, rng: T.mulberry32(seed) });
    n.steps.forEach((st, i) => {
      const nx = n.steps[i + 1];
      if (nx && T.CHORD_TYPES[st.chord.type].family === 'dominant' && mod12(st.chord.root - nx.chord.root) === 1) tritone++;
      if (nx && T.CHORD_TYPES[st.chord.type].family === 'dominant' && st.chord.root === 10 && nx.chord.root === 0) backdoor++;
      if (st.chord.type === 'm11') m11++;
      if (nx && n.steps[i + 2] && st.chord.root === 2 && nx.chord.root === 7 && n.steps[i + 2].chord.root === 0) iiVI++;
    });
  }
  s.ok(dim > 5 && sharp9 > 5 && secdom > 10 && plagal > 3, 'gospel vocabulary: ' + dim + ' passing dim7, ' + sharp9 + ' 7#9, ' + secdom + ' secondary dominants, ' + plagal + ' plagal IV-I');
  s.ok(tritone > 5 && backdoor > 2 && m11 > 5 && iiVI > 3, 'neo-soul vocabulary: ' + tritone + ' tritone subs, ' + backdoor + ' backdoor resolutions, ' + m11 + ' minor 11ths, ' + iiVI + ' ii-V-I');
  // collier: falling fifths and plagal chains dominate the root motion; ends lydian at high spice
  let fifths = 0, plag = 0, moves = 0, lyd = 0;
  for (let seed = 1; seed <= 20; seed++) {
    const c = gen('collier', { length: 12, spice: 0.8, rng: T.mulberry32(seed) });
    roots(c).forEach((r, i, a) => { if (!i) return; moves++; const m = mod12(r - a[i - 1]); if (m === 5) fifths++; if (m === 7) plag++; });
    if (T.CHORD_TYPES[c.steps[11].chord.type].pcs.includes(6)) lyd++;
  }
  s.ok(fifths / moves > 0.25 && plag > 5, 'collier: ' + fifths + ' falling fifths and ' + plag + ' plagal moves in ' + moves + ' changes');
  s.eq(lyd, 20, 'collier: lydian arrival every time at high spice');
  // negative harmony: second half is the mirror of the first
  const neg = gen('negative', { length: 9, spice: 0.3 });
  for (let i = 0; i < 4; i++) {
    const mirror = T.negativeHarmony(neg.steps[i].chord, 0);
    s.ok(T.sameChord(mirror, neg.steps[i + 4].chord), 'negative: step ' + (i + 4) + ' (' + neg.steps[i + 4].symbol + ') mirrors step ' + i + ' (' + neg.steps[i].symbol + ')');
  }
  s.eq(neg.steps[3].symbol + ' -> ' + neg.steps[7].symbol + ' -> ' + neg.steps[8].chord.root, 'G7 -> Fm6 -> 0', 'negative: V7 becomes iv6, then home');
  // coltrane: key centres a major third apart, each preceded by its dominant
  const col = gen('coltrane', { length: 7 });
  s.eq(roots(col).join(), '0,3,8,11,4,7,0', 'coltrane: C Eb7 Ab B7 E G7 C');
  col.steps.forEach((st, i) => { if (i % 2) s.eq(T.CHORD_TYPES[st.chord.type].family, 'dominant', 'coltrane: step ' + i + ' is a dominant'); else s.eq(T.CHORD_TYPES[st.chord.type].family, 'major', 'coltrane: step ' + i + ' is a major arrival'); });
  for (let seed = 1; seed <= 6; seed++) {
    const c = gen('coltrane', { length: 13, rng: T.mulberry32(seed) });
    const centres = c.steps.filter((x) => T.CHORD_TYPES[x.chord.type].family === 'major').map((x) => x.chord.root);
    s.ok(centres.every((r, i) => !i || [4, 8].includes(mod12(r - centres[i - 1]))), 'coltrane: centres move by major thirds: ' + centres.join(' '));
  }
  // planing: one shape, moved in parallel
  for (let seed = 1; seed <= 12; seed++) for (const voices of [6, 9]) {
    const p = gen('planing', { rng: T.mulberry32(seed), voices });
    const chromatic = /chromatic/.test(p.steps[0].comment);
    const shape = (st) => st.notes.slice(1).map((n, i) => n - st.notes[i]).join();
    if (chromatic) s.ok(p.steps.every((st) => shape(st) === shape(p.steps[0])), 'planing (chromatic): identical interval shape on every chord');
    else s.ok(p.steps.every((st) => st.notes.every((n) => T.scalePcs(0, 'major').includes(mod12(n)))), 'planing (diatonic): every note stays in the key');
    s.ok(p.steps.every((st, i) => !i || st.notes.every((n, k) => Math.sign(n - p.steps[i - 1].notes[k]) === Math.sign(st.notes[0] - p.steps[i - 1].notes[0]))), 'planing: all voices move in the same direction');
    s.ok(p.steps.some((st, i) => i && st.notes[0] !== p.steps[0].notes[0]), 'planing: the shape actually moves');
    s.eq(p.steps[7].notes.join(), p.steps[0].notes.join(), 'planing: comes back home');
    s.ok(T.checkVoicing(p.steps[0].chord, p.steps[0].notes).length === 0, 'planing: the home shape is a clean voicing');
  }
  // mediants: every root move is a third (or the tritone pole)
  for (let seed = 1; seed <= 10; seed++) {
    const m = gen('mediants', { rng: T.mulberry32(seed), length: 9 });
    s.ok(roots(m).every((r, i, a) => !i || [3, 4, 8, 9, 6].includes(mod12(r - a[i - 1]))), 'mediants: roots move by thirds: ' + roots(m).join(' '));
    s.ok(new Set(roots(m)).size >= 4, 'mediants: visits several roots');
  }
  // lydian ladder: each rung adds a fifth, then the stack climbs over a pedal
  const lad = gen('lydian-ladder', { length: 8 });
  s.eq(types(lad).slice(0, 4).join(), 'sus2,69,maj13,lydianstack', 'ladder: sus2, 6/9, maj13, lydian');
  s.eq(lad.steps[4].chord.root + '/' + lad.steps[4].chord.bass, '7/0', 'ladder: then G lydian over the C pedal');
  s.eq(lad.steps[5].chord.root + '/' + lad.steps[5].chord.bass, '2/0', 'ladder: then D lydian over the C pedal');
  s.ok(lad.steps.every((st) => mod12(st.notes[0]) === 0), 'ladder: the pedal never moves');
  for (let i = 1; i < 4; i++) s.ok(T.chordPcs(lad.steps[i].chord).length > T.chordPcs(lad.steps[i - 1].chord).length, 'ladder: rung ' + i + ' has more fifths than rung ' + (i - 1));
  // one note
  for (let seed = 1; seed <= 10; seed++) for (const voices of [6, 9]) {
    const o = gen('one-note', { rng: T.mulberry32(seed), voices, length: 10, spice: 0.3 + 0.07 * seed });
    const top = o.steps[0].notes[voices - 1];
    s.ok(o.steps.every((st) => st.notes[voices - 1] === top), 'one-note: the top note never changes (' + T.midiName(top) + ')');
    s.ok(o.steps.every((st) => T.chordPcs(st.chord).includes(mod12(top))), 'one-note: the note belongs to every chord');
    s.ok(new Set(o.steps.map((st) => st.symbol)).size >= 8, 'one-note: reharmonised differently on (almost) every chord: ' + new Set(o.steps.map((st) => st.symbol)).size);
    s.ok(o.steps.every((st, i) => !i || st.symbol !== o.steps[i - 1].symbol), 'one-note: no chord repeated back to back');
  }
  const fixed = gen('one-note', { top: 69 });
  s.ok(fixed.steps.every((st) => st.notes[5] === 69), 'one-note: caller-supplied top note');
  // microtonal
  let lifts = 0, pumps = 0;
  for (let seed = 1; seed <= 12; seed++) {
    const m = gen('microtonal', { rng: T.mulberry32(seed) });
    const cents = m.steps.map((st) => st.chord.cents || 0);
    s.ok(cents.some((c) => c !== 0), 'microtonal: some steps are shifted');
    s.ok(m.steps.every((st) => st.notes.every((n) => Math.abs((n - Math.round(n - (st.chord.cents || 0) / 100)) * 100 - (st.chord.cents || 0)) < 0.01)), 'microtonal: notes carry exactly the cents the chord declares');
    if (cents.includes(50)) { lifts++; s.eq(cents[7], 50, 'quarter-tone lift arrives a quarter-tone up'); }
    else { pumps++; s.ok(cents[7] < -20 && cents.every((c, i) => !i || c <= cents[i - 1]), 'comma pump only sinks: ' + cents.join(' ')); s.near(Math.min.apply(null, cents) % 21.5, 0, 0.11, 'comma pump moves in syntonic commas'); }
  }
  s.ok(lifts > 0 && pumps > 0, 'microtonal: both the quarter-tone lift (' + lifts + ') and the comma pump (' + pumps + ') occur');
  // random: still a voice-led walk that cadences home
  const rw = gen('random', { length: 12 });
  s.ok([7, 1, 5, 10].includes(rw.steps[10].chord.root), 'random: cadential approach before the final tonic');
  // spice controls colour everywhere
  for (const id of ['gospel', 'neo-soul', 'collier', 'random', 'mediants']) {
    const mean = (spice) => { let t = 0, n = 0; for (let seed = 1; seed <= 8; seed++) gen(id, { spice, length: 12, rng: T.mulberry32(seed) }).steps.forEach((st) => { t += T.CHORD_TYPES[st.chord.type].spice; n++; }); return t / n; };
    const lo = mean(0.1), hi = mean(0.9);
    s.ok(hi > lo + 0.15, id + ': spice 0.9 is richer than spice 0.1 (' + lo.toFixed(2) + ' -> ' + hi.toFixed(2) + ')');
  }
  // voice leading inside progressions
  for (const id of ['gospel', 'neo-soul', 'collier', 'negative', 'random']) {
    let move = 0, n = 0;
    for (let seed = 1; seed <= 5; seed++) gen(id, { length: 12, rng: T.mulberry32(seed) }).steps.forEach((st, i, a) => { if (!i) return; for (let k = 1; k < 6; k++) { move += Math.abs(st.notes[k] - a[i - 1].notes[k]); n++; } });
    s.ok(move / n < 3.2, id + ': upper voices move ' + (move / n).toFixed(2) + ' semitones per change on average');
  }
  s.eq(gen('no-such-style').style, 'random', 'unknown style falls back to the random walk');
  s.eq(T.generateProgression().steps.length, 8, 'defaults');
  for (const L of [1, 2, 3]) for (const id of IDS) s.eq(gen(id, { length: L }).steps.length, L, id + ': tiny length ' + L);
  s.done();
}

{
  const s = makeSuite('reharmonizeNote');
  for (const midi of [60, 64, 67, 70, 73]) for (const voices of [4, 6, 9]) for (const seed of [1, 2, 3]) {
    const steps = T.reharmonizeNote(midi, { count: 8, spice: 0.3 * seed, key: { tonic: 0, mode: 'major' }, rng: T.mulberry32(seed), voices });
    const label = T.midiName(midi) + ' x' + voices + ' seed ' + seed;
    s.eq(steps.length, 8, label + ': count');
    s.ok(steps.every((st) => st.notes[voices - 1] === midi), label + ': note on top of every voicing');
    s.ok(steps.every((st) => T.chordPcs(st.chord).includes(mod12(midi))), label + ': note is in every chord');
    s.ok(steps.every((st) => st.notes.every((n, i) => !i || n >= st.notes[i - 1])), label + ': ascending');
    s.ok(steps.every((st) => /is the/.test(st.comment)), label + ': comments explain the note function');
    const good = steps.filter((st, i) => !i || [5, 11, 7, 10, 1].includes(mod12(st.chord.root - steps[i - 1].chord.root))).length;
    s.ok(good >= 5, label + ': roots mostly move by fifths and semitones (' + steps.map((x) => x.symbol).join(' | ') + ')');
    const tension = steps.map((st) => T.CHORD_TYPES[st.chord.type].spice);
    s.ok(Math.max.apply(null, tension.slice(2, 7)) >= tension[7] - 1e-9, label + ': tension peaks before the end');
  }
  const home = T.reharmonizeNote(67, { count: 6, spice: 0.7, key: { tonic: 0, mode: 'major' }, rng: T.mulberry32(4) });
  s.eq(home[5].chord.root, 0, 'resolves onto the tonic when the note allows it');
  s.eq(T.reharmonizeNote(64.5, { count: 4 }).every((st) => Math.abs(st.notes[st.notes.length - 1] - 64.5) < 1e-9 || Math.abs(st.notes[st.notes.length - 1] - 65.5) < 1e-9), true, 'fractional notes keep their cents');
  s.eq(T.reharmonizeNote(60).length, 8, 'defaults');
  s.done();
}
