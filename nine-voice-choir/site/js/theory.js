/* theory.js — the music-theory brain of the nine-voice choir.
 * Chord dictionary, symbols, voicing engine (candidate search + scoring),
 * just intonation, scales, negative harmony, chord identification and
 * progression generators.  No DOM, no audio, deterministic given an rng.
 * Classic script: attaches to the global HC namespace and to module.exports.
 */
(function (root) {
  'use strict';
  const HC = root.HC = root.HC || {};

  // ---------------------------------------------------------------- basics
  const SHARP = '♯', FLAT = '♭';
  const NAMES_SHARP = ['C', 'C' + SHARP, 'D', 'D' + SHARP, 'E', 'F', 'F' + SHARP, 'G', 'G' + SHARP, 'A', 'A' + SHARP, 'B'];
  const NAMES_FLAT = ['C', 'D' + FLAT, 'D', 'E' + FLAT, 'E', 'F', 'G' + FLAT, 'G', 'A' + FLAT, 'A', 'B' + FLAT, 'B'];
  // default spelling: the names a jazz chart would normally use
  const NOTE_NAMES = ['C', 'D' + FLAT, 'D', 'E' + FLAT, 'E', 'F', 'F' + SHARP, 'G', 'A' + FLAT, 'A', 'B' + FLAT, 'B'];
  const RANGE = { bass: [36, 55], upper: [45, 76], comfortTop: 72 };

  const mod12 = (n) => ((Math.round(n) % 12) + 12) % 12;
  const clamp = (x, lo, hi) => (x < lo ? lo : x > hi ? hi : x);
  const lerp = (a, b, t) => a + (b - a) * t;

  function mulberry32(seed) {
    let a = (seed >>> 0) || 0x9e3779b9;
    return function () {
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  const defaultRng = () => 0.5; // used when no rng is supplied: fully deterministic
  function pickWeighted(items, weights, rng) {
    let total = 0;
    for (let i = 0; i < items.length; i++) total += Math.max(0, weights[i]);
    if (total <= 0) return items[Math.floor((rng || defaultRng)() * items.length) % items.length];
    let r = (rng || defaultRng)() * total;
    for (let i = 0; i < items.length; i++) { r -= Math.max(0, weights[i]); if (r < 0) return items[i]; }
    return items[items.length - 1];
  }
  const choice = (arr, rng) => arr[Math.min(arr.length - 1, Math.floor((rng || defaultRng)() * arr.length))];

  function pcName(pc, opts) {
    const p = mod12(pc);
    if (opts && opts.flats === true) return NAMES_FLAT[p];
    if (opts && opts.flats === false) return NAMES_SHARP[p];
    return NOTE_NAMES[p];
  }
  function midiName(midi, opts) {
    const near = Math.floor(midi + 0.5 - 1e-6); // an exact quarter-tone reads as +50, not -50
    const cents = Math.round((midi - near) * 100);
    const name = pcName(near, opts) + (Math.floor(near / 12) - 1);
    if (!cents) return name;
    return name + ' ' + (cents > 0 ? '+' : '−') + Math.abs(cents) + '¢';
  }

  // ----------------------------------------------------------- chord types
  // degree label -> semitones above the root (as stacked: 9 = 14, 13 = 21 ...)
  const DEG = {
    '1': 0, 'b2': 1, '2': 2, 'b3': 3, '3': 4, '4': 5, '#4': 6, 'b5': 6, '5': 7, '#5': 8, 'b6': 8, '6': 9,
    'bb7': 9, 'b7': 10, '7': 11, 'b9': 13, '9': 14, '#9': 15, 'b10': 15, '10': 16, '11': 17, '#11': 18,
    '12': 19, 'b13': 20, '13': 21
  };
  const pretty = (s) => s.replace(/#/g, SHARP).replace(/b/g, FLAT);
  const CHORD_TYPES = {};
  const TYPE_LIST = [];

  // def(id, symbol, name, degrees, essential, spice, family, extra)
  function def(id, symbol, name, degs, ess, spice, family, extra) {
    const labels = [], intervals = [];
    degs.split(' ').forEach((tok) => {
      const parts = tok.split('@');
      labels.push(pretty(parts[0]));
      intervals.push(parts.length > 1 ? +parts[1] : DEG[parts[0]]);
    });
    const pcs = intervals.map((i) => i % 12);
    const hasThird = pcs.includes(3) || pcs.includes(4);
    const hasSeventh = pcs.includes(10) || pcs.includes(11);
    const roles = labels.map((lab, k) => {
      const base = lab.replace(/[^0-9]/g, '');
      if (k === 0 && pcs[k] === 0) return 'root';
      if (base === '3' || base === '10') return 'third';
      if ((base === '4' || base === '2') && !hasThird) return 'third';
      if (base === '5' || base === '12') return 'fifth';
      if (base === '7') return 'seventh';
      if (base === '6' && !hasSeventh) return 'seventh';
      return 'tension';
    });
    const essential = ess.split(' ').map((d) => DEG[d] % 12);
    const t = Object.assign({
      id, symbol: pretty(symbol), name, intervals, degrees: labels, roles, pcs,
      essential, spice, family,
      avoid: [], omit: [], noDouble: [], aliases: [], scales: null, voicing: null, alias: null
    }, extra || {});
    // tones that must never be doubled: dominant sevenths, b9s and other alterations
    const nd = new Set(t.noDouble);
    if (family === 'dominant' && pcs.includes(10)) nd.add(10);
    [1, 3, 6, 8].forEach((p) => {
      const k = pcs.indexOf(p);
      if (k >= 0 && roles[k] === 'tension') nd.add(p);
    });
    if (pcs.includes(11)) nd.add(11);
    t.noDouble = Array.from(nd);
    // omit order: what to drop first when voices are few (perfect fifth, then upper root, then 9, 13 ...)
    if (!t.omit.length) {
      const order = [];
      if (pcs.includes(7) && !essential.includes(7)) order.push(7);
      [2, 9, 5, 6, 8, 1, 3].forEach((p) => {
        const k = pcs.indexOf(p);
        if (k >= 0 && roles[k] === 'tension' && !essential.includes(p)) order.push(p);
      });
      t.omit = order;
    }
    // avoid notes: tones that must not be added on top of this chord
    if (!t.avoid.length) {
      if (family === 'major') t.avoid = pcs.includes(5) ? [1, 3, 8, 10] : [1, 5, 8, 10];
      else if (family === 'dominant') t.avoid = pcs.includes(5) ? [11] : [5, 11];
      else if (family === 'minor') t.avoid = [1, 4, 8].filter((p) => !pcs.includes(p));
      else if (family === 'suspended') t.avoid = [4, 11, 1].filter((p) => !pcs.includes(p));
      else t.avoid = [];
    }
    CHORD_TYPES[id] = t;
    TYPE_LIST.push(t);
    return t;
  }

  const ION = ['ionian', 'lydian'], LYD = ['lydian'], DOR = ['dorian', 'aeolian', 'phrygian'];
  const MIX = ['mixolydian', 'lydian dominant'];
  // --- major family
  def('maj', '', 'major triad', '1 3 5', '3 5', 0.0, 'major', { scales: ION, aliases: ['', 'maj', 'major'] });
  def('6', '6', 'major sixth', '1 3 5 6', '3 6', 0.1, 'major', { scales: ION, aliases: ['maj6'] });
  def('69', '6/9', 'six-nine', '1 3 5 6 9', '3 6', 0.3, 'major', { scales: ION, aliases: ['69', 'maj69'] });
  def('add9', 'add9', 'major add 9', '1 3 5 9', '3 2', 0.2, 'major', { scales: ION, aliases: ['2', 'add9'] });
  def('mu', 'add2', 'mu chord (add 2, the second rubbing against the third)', '1 2 3 5', '3 2', 0.3, 'major',
    { scales: ION, aliases: ['mu', 'μ', 'add2'], alias: 'add9', voicing: 'mu' });
  def('maj7', 'maj7', 'major seventh', '1 3 5 7', '3 7', 0.15, 'major', { scales: ION });
  def('maj9', 'maj9', 'major ninth', '1 3 5 7 9', '3 7', 0.35, 'major', { scales: ION });
  def('maj13', 'maj13', 'major thirteenth', '1 3 5 7 9 13', '3 7', 0.5, 'major', { scales: ION });
  def('maj7#11', 'maj7(#11)', 'lydian major seventh', '1 3 5 7 #11', '3 7', 0.55, 'major', { scales: LYD, aliases: ['lyd', 'lydian', 'maj7b5'] });
  def('maj9#11', 'maj9(#11)', 'lydian major ninth', '1 3 5 7 9 #11', '3 7', 0.65, 'major', { scales: LYD });
  def('maj13#11', 'maj13(#11)', 'lydian major thirteenth', '1 3 5 7 9 #11 13', '3 7', 0.75, 'major', { scales: LYD });
  def('maj7#5', 'maj7(#5)', 'augmented major seventh', '1 3 #5 7', '3 7', 0.7, 'major',
    { scales: ['lydian augmented', 'ionian #5'], aliases: ['augmaj7', 'maj7aug', '+maj7', 'maj7+'], avoid: [1, 5, 7, 10] });
  def('superlydian', 'maj7(#9#11)', 'super lydian (maj7 with ♯9 and ♯11)', '1 3 5 7 #9 #11', '3 7', 0.95, 'major',
    { scales: ['lydian #2'], aliases: ['superlydian', 'maj7#9#11'] });
  def('lydianstack', 'lyd(5ths)', 'lydian stack of fifths (1 5 9 13 3 7 ♯11)', '1 5@7 9@14 13@21 3@28 7@35 #11@42', '3 7', 0.85, 'major',
    { scales: LYD, aliases: ['lydianstack', 'lydstack', 'lyd5ths'], alias: 'maj13#11', voicing: 'fifths' });
  // --- minor family
  def('min', 'm', 'minor triad', '1 b3 5', 'b3 5', 0.0, 'minor', { scales: DOR, aliases: ['m', 'min'] });
  def('m6', 'm6', 'minor sixth', '1 b3 5 6', 'b3 6', 0.25, 'minor', { scales: ['dorian', 'melodic minor'] });
  def('m69', 'm6/9', 'minor six-nine', '1 b3 5 6 9', 'b3 6', 0.45, 'minor', { scales: ['dorian', 'melodic minor'], aliases: ['m69'] });
  def('madd9', 'm(add9)', 'minor add 9', '1 b3 5 9', 'b3 2', 0.25, 'minor', { scales: ['aeolian', 'dorian'], aliases: ['madd9', 'madd2'] });
  def('m7', 'm7', 'minor seventh', '1 b3 5 b7', 'b3 b7', 0.15, 'minor', { scales: DOR });
  def('m9', 'm9', 'minor ninth', '1 b3 5 b7 9', 'b3 b7', 0.35, 'minor', { scales: ['dorian', 'aeolian'] });
  def('m11', 'm11', 'minor eleventh', '1 b3 5 b7 9 11', 'b3 b7', 0.5, 'minor', { scales: ['dorian', 'aeolian'] });
  def('m13', 'm13', 'minor thirteenth', '1 b3 5 b7 9 13', 'b3 b7', 0.6, 'minor', { scales: ['dorian'] });
  def('mMaj7', 'mMaj7', 'minor major seventh', '1 b3 5 7', 'b3 7', 0.6, 'minor', { scales: ['melodic minor', 'harmonic minor'], aliases: ['mmaj7'] });
  def('mMaj9', 'mMaj9', 'minor major ninth', '1 b3 5 7 9', 'b3 7', 0.7, 'minor', { scales: ['melodic minor', 'harmonic minor'], aliases: ['mmaj9'] });
  def('sowhat', 'm11(so what)', '"So What" chord (three fourths and a third)', '1 4@5 b7@10 b3@15 5@19', 'b3 b7', 0.5, 'minor',
    { scales: ['dorian', 'aeolian'], aliases: ['sowhat', 'm7add11', 'm7add4'], voicing: 'sowhat' });
  // --- dominant family
  def('7', '7', 'dominant seventh', '1 3 5 b7', '3 b7', 0.15, 'dominant', { scales: MIX, aliases: ['dom7', 'dom'] });
  def('9', '9', 'dominant ninth', '1 3 5 b7 9', '3 b7', 0.3, 'dominant', { scales: MIX });
  def('13', '13', 'dominant thirteenth', '1 3 5 b7 9 13', '3 b7', 0.45, 'dominant', { scales: MIX });
  def('7b9', '7(b9)', 'dominant seventh flat nine', '1 3 5 b7 b9', '3 b7', 0.6, 'dominant', { scales: ['phrygian dominant', 'half-whole diminished'] });
  def('7#9', '7(#9)', 'dominant seventh sharp nine', '1 3 5 b7 #9', '3 b7', 0.6, 'dominant', { scales: ['half-whole diminished', 'altered'] });
  def('7#11', '7(#11)', 'lydian dominant seventh', '1 3 5 b7 #11', '3 b7', 0.55, 'dominant', { scales: ['lydian dominant'], aliases: ['7b5'] });
  def('9#11', '9(#11)', 'lydian dominant ninth', '1 3 5 b7 9 #11', '3 b7', 0.65, 'dominant', { scales: ['lydian dominant'] });
  def('13#11', '13(#11)', 'lydian dominant thirteenth', '1 3 5 b7 9 #11 13', '3 b7', 0.75, 'dominant', { scales: ['lydian dominant'] });
  def('7b13', '7(b13)', 'dominant seventh flat thirteen', '1 3 5 b7 b13', '3 b7', 0.6, 'dominant', { scales: ['mixolydian b6', 'phrygian dominant'] });
  def('7b9b13', '7(b9b13)', 'dominant seventh flat nine flat thirteen', '1 3 b7 b9 b13', '3 b7', 0.8, 'dominant', { scales: ['phrygian dominant', 'altered'] });
  def('7alt', '7alt', 'altered dominant (♯9 ♭13)', '1 3 b7 #9 b13', '3 b7', 0.85, 'dominant',
    { scales: ['altered'], aliases: ['alt', '7alt', '7#9b13', '7#5#9', '7b13#9', '7#9#5'] });
  def('13b9', '13(b9)', 'dominant thirteenth flat nine', '1 3 5 b7 b9 13', '3 b7', 0.8, 'dominant', { scales: ['half-whole diminished'] });
  def('aug7', '7(#5)', 'augmented dominant seventh', '1 3 #5 b7', '3 b7', 0.55, 'dominant',
    { scales: ['whole tone', 'altered'], aliases: ['aug7', '7aug', '+7', '7+', '7#5'] });
  def('wholetone', '9(#5#11)', 'whole-tone cluster', '1 2 3 #4 #5 b7', '3 b7', 0.9, 'dominant',
    { scales: ['whole tone'], aliases: ['wholetone', 'wt', '9#5#11', '9#11#5'], voicing: 'cluster', noDouble: [10, 6, 8] });
  // --- suspended
  def('sus2', 'sus2', 'suspended second', '1 2 5', '2 5', 0.1, 'suspended', { scales: ['ionian', 'mixolydian', 'dorian'] });
  def('sus4', 'sus4', 'suspended fourth', '1 4 5', '4 5', 0.1, 'suspended', { scales: ['ionian', 'mixolydian', 'dorian'], aliases: ['sus'] });
  def('7sus4', '7sus4', 'dominant seventh suspended', '1 4 5 b7', '4 b7', 0.25, 'suspended', { scales: ['mixolydian', 'dorian'] });
  def('9sus4', '9sus4', 'dominant ninth suspended', '1 4 5 b7 9', '4 b7', 0.4, 'suspended', { scales: ['mixolydian', 'dorian'], aliases: ['11'] });
  def('13sus4', '13sus4', 'dominant thirteenth suspended', '1 4 5 b7 9 13', '4 b7', 0.5, 'suspended', { scales: ['mixolydian'] });
  def('quartal4', '(4ths)', 'quartal stack, four notes', '1 4@5 b7@10 b3@15', '4 b7', 0.55, 'suspended',
    { scales: ['dorian', 'aeolian'], aliases: ['4ths', 'q4', 'quartal', 'quartal4'], voicing: 'quartal' });
  def('quartal5', '(4ths+)', 'quartal stack, five notes', '1 4@5 b7@10 b3@15 b6@20', '4 b7', 0.7, 'suspended',
    { scales: ['aeolian', 'phrygian'], aliases: ['4ths+', 'q5', 'quartal5'], voicing: 'quartal' });
  // --- diminished / augmented / other
  def('dim', 'dim', 'diminished triad', '1 b3 b5', 'b3 b5', 0.3, 'diminished', { scales: ['whole-half diminished', 'locrian'], aliases: ['mb5'] });
  def('dim7', 'dim7', 'diminished seventh', '1 b3 b5 bb7', 'b3 b5', 0.4, 'diminished', { scales: ['whole-half diminished'] });
  def('m7b5', 'm7(b5)', 'half-diminished seventh', '1 b3 b5 b7', 'b3 b7', 0.4, 'diminished',
    { scales: ['locrian', 'locrian n2'], aliases: ['hdim', 'halfdim', 'm7b5'], omit: [5, 2] });
  def('m9b5', 'm9(b5)', 'half-diminished ninth', '1 b3 b5 b7 9', 'b3 b7', 0.65, 'diminished', { scales: ['locrian n2'], omit: [2] });
  def('m11b5', 'm11(b5)', 'half-diminished eleventh', '1 b3 b5 b7 11', 'b3 b7', 0.65, 'diminished', { scales: ['locrian', 'locrian n2'], omit: [5] });
  def('aug', 'aug', 'augmented triad', '1 3 #5', '3 #5', 0.4, 'other', { scales: ['whole tone', 'lydian augmented'], aliases: ['+', '#5'] });
  def('cluster', '(cluster)', 'diatonic cluster (1 2 3 4 5)', '1 2 3 4 5', '3 4', 0.8, 'other',
    { scales: ['ionian', 'mixolydian'], aliases: ['cluster'], voicing: 'cluster', avoid: [1, 3, 6, 8] });

  const typeOf = (chord) => CHORD_TYPES[chord && chord.type] || CHORD_TYPES.maj;
  const sameChord = (a, b) => !!a && !!b && mod12(a.root) === mod12(b.root) && a.type === b.type &&
    (a.bass == null ? mod12(a.root) : mod12(a.bass)) === (b.bass == null ? mod12(b.root) : mod12(b.bass));
  const bassPcOf = (chord) => (chord.bass == null ? mod12(chord.root) : mod12(chord.bass));
  function transposeChord(chord, semis) {
    const c = Object.assign({}, chord, { root: mod12(chord.root + semis) });
    if (chord.bass != null) c.bass = mod12(chord.bass + semis);
    return c;
  }

  // ------------------------------------------------------ symbols / parsing
  function chordSymbol(chord, opts) {
    if (!chord) return 'N.C.';
    const t = typeOf(chord);
    let s = pcName(chord.root, opts) + t.symbol;
    if (chord.bass != null && mod12(chord.bass) !== mod12(chord.root)) s += '/' + pcName(chord.bass, opts);
    if (chord.cents) s += ' ' + (chord.cents > 0 ? '+' : '−') + Math.abs(Math.round(chord.cents * 10) / 10) + '¢';
    return s;
  }

  function normQuality(q) {
    let s = String(q).replace(/♯/g, '#').replace(/♭/g, 'b').replace(/[\s(),\/]/g, '');
    s = s.replace(/[Δ△](\d+)/g, 'maj$1').replace(/[Δ△]/g, 'maj7');
    s = s.replace(/ø|Ø/g, 'm7b5').replace(/m7b57/g, 'm7b5').replace(/°|º/g, 'dim');
    s = s.replace(/major/ig, 'maj').replace(/minor/ig, 'm');
    s = s.replace(/MAJ|Maj|MA|Ma/g, 'maj').replace(/M/g, 'maj').toLowerCase();
    s = s.replace(/^min/, 'm').replace(/^-/, 'm').replace(/^o(?=7|$)/, 'dim');
    s = s.replace(/-(\d)/g, 'b$1').replace(/\+(\d)/g, '#$1');
    s = s.replace(/sus(?![24])/g, 'sus4');
    return s;
  }
  const QUALITY_ALIASES = {};
  TYPE_LIST.forEach((t) => {
    [t.id, t.symbol].concat(t.aliases).forEach((a) => {
      const k = normQuality(a);
      if (!(k in QUALITY_ALIASES)) QUALITY_ALIASES[k] = t.id;
    });
  });
  // the canonical symbol always wins over somebody else's alias
  TYPE_LIST.forEach((t) => { QUALITY_ALIASES[normQuality(t.symbol)] = t.id; });

  const LETTER_PC = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
  function parseNote(text) {
    const m = /^\s*([A-Ga-g])\s*([#♯b♭]{0,2})\s*$/.exec(String(text));
    if (!m) return null;
    let pc = LETTER_PC[m[1].toUpperCase()];
    for (const ch of m[2]) pc += (ch === '#' || ch === SHARP) ? 1 : -1;
    return mod12(pc);
  }
  function parseChord(text) {
    if (typeof text !== 'string') return null;
    let s = text.trim();
    let cents = 0;
    const cm = /\s([+−-])\s*(\d+(?:\.\d+)?)\s*¢\s*$/.exec(s);
    if (cm) { cents = (cm[1] === '+' ? 1 : -1) * parseFloat(cm[2]); s = s.slice(0, cm.index).trim(); }
    const m = /^([A-G])([#♯b♭]?)(.*)$/.exec(s);
    if (!m) return null;
    let rootPc = LETTER_PC[m[1]];
    if (m[2]) rootPc += (m[2] === '#' || m[2] === SHARP) ? 1 : -1;
    let rest = m[3], bass = null;
    const slash = rest.lastIndexOf('/');
    if (slash >= 0) {
      const b = parseNote(rest.slice(slash + 1));
      if (b != null) { bass = b; rest = rest.slice(0, slash); }
    }
    const id = QUALITY_ALIASES[normQuality(rest)];
    if (id == null) return null;
    const chord = { root: mod12(rootPc), type: id };
    if (bass != null && bass !== chord.root) chord.bass = bass;
    if (cents) chord.cents = cents;
    return chord;
  }

  // ------------------------------------------------------------ chord tones
  function typePcs(chord) {
    const t = typeOf(chord), r = mod12(chord.root), out = [];
    t.pcs.forEach((p) => { const pc = (r + p) % 12; if (!out.includes(pc)) out.push(pc); });
    return out;
  }
  function chordPcs(chord) {
    const out = typePcs(chord);
    if (chord.bass != null && !out.includes(mod12(chord.bass))) out.push(mod12(chord.bass));
    return out;
  }
  const GENERIC_DEGREE = ['1', FLAT + '9', '9', FLAT + '3', '3', '11', SHARP + '11', '5', FLAT + '13', '13', FLAT + '7', '7'];
  function chordTones(chord) {
    const t = typeOf(chord), r = mod12(chord.root);
    const out = t.intervals.map((iv, k) => ({ pc: (r + iv) % 12, degree: t.degrees[k], role: t.roles[k], interval: iv }));
    if (chord.bass != null && !out.some((o) => o.pc === mod12(chord.bass))) {
      out.unshift({ pc: mod12(chord.bass), degree: GENERIC_DEGREE[mod12(chord.bass - r)], role: 'bass', interval: mod12(chord.bass - r) - 12 });
    }
    return out;
  }
  // role of an arbitrary pitch class against a chord ('root','third','fifth','seventh','tension' or null)
  function roleOf(chord, pc) {
    const t = typeOf(chord), k = t.pcs.indexOf(mod12(pc - chord.root));
    return k < 0 ? null : t.roles[k];
  }
  function degreeOf(chord, pc) {
    const t = typeOf(chord), iv = mod12(pc - chord.root), k = t.pcs.indexOf(iv);
    return k < 0 ? GENERIC_DEGREE[iv] : t.degrees[k];
  }

  // ----------------------------------------------------------------- scales
  const SCALES = {
    'ionian': [0, 2, 4, 5, 7, 9, 11], 'dorian': [0, 2, 3, 5, 7, 9, 10], 'phrygian': [0, 1, 3, 5, 7, 8, 10],
    'lydian': [0, 2, 4, 6, 7, 9, 11], 'mixolydian': [0, 2, 4, 5, 7, 9, 10], 'aeolian': [0, 2, 3, 5, 7, 8, 10],
    'locrian': [0, 1, 3, 5, 6, 8, 10],
    'melodic minor': [0, 2, 3, 5, 7, 9, 11], 'dorian b2': [0, 1, 3, 5, 7, 9, 10], 'lydian augmented': [0, 2, 4, 6, 8, 9, 11],
    'lydian dominant': [0, 2, 4, 6, 7, 9, 10], 'mixolydian b6': [0, 2, 4, 5, 7, 8, 10], 'locrian n2': [0, 2, 3, 5, 6, 8, 10],
    'altered': [0, 1, 3, 4, 6, 8, 10],
    'harmonic minor': [0, 2, 3, 5, 7, 8, 11], 'locrian n6': [0, 1, 3, 5, 6, 9, 10], 'ionian #5': [0, 2, 4, 5, 8, 9, 11],
    'dorian #4': [0, 2, 3, 6, 7, 9, 10], 'phrygian dominant': [0, 1, 4, 5, 7, 8, 10], 'lydian #2': [0, 3, 4, 6, 7, 9, 11],
    'ultralocrian': [0, 1, 3, 4, 6, 8, 9],
    'harmonic major': [0, 2, 4, 5, 7, 8, 11],
    'whole tone': [0, 2, 4, 6, 8, 10], 'whole-half diminished': [0, 2, 3, 5, 6, 8, 9, 11],
    'half-whole diminished': [0, 1, 3, 4, 6, 7, 9, 10], 'augmented': [0, 3, 4, 7, 8, 11],
    'major pentatonic': [0, 2, 4, 7, 9], 'minor pentatonic': [0, 3, 5, 7, 10], 'blues': [0, 3, 5, 6, 7, 10],
    'bebop dominant': [0, 2, 4, 5, 7, 9, 10, 11], 'chromatic': [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]
  };
  const SCALE_ALIASES = {
    'major': 'ionian', 'minor': 'aeolian', 'natural minor': 'aeolian', 'maj': 'ionian', 'min': 'aeolian',
    'super locrian': 'altered', 'superlocrian': 'altered', 'diminished': 'whole-half diminished',
    'octatonic': 'half-whole diminished', 'wholetone': 'whole tone', 'whole-tone': 'whole tone',
    'acoustic': 'lydian dominant', 'overtone': 'lydian dominant', 'jazz minor': 'melodic minor',
    'mixolydian b13': 'mixolydian b6', 'locrian #2': 'locrian n2', 'half-whole': 'half-whole diminished',
    'whole-half': 'whole-half diminished', 'pentatonic': 'major pentatonic'
  };
  function scaleName(mode) {
    let m = String(mode == null ? 'major' : mode).toLowerCase().replace(/♯/g, '#').replace(/♭/g, 'b').replace(/♮/g, 'n').trim();
    if (SCALE_ALIASES[m]) m = SCALE_ALIASES[m];
    return SCALES[m] ? m : null;
  }
  function scalePcs(tonic, modeName) {
    const name = scaleName(modeName) || 'ionian';
    return SCALES[name].map((i) => mod12(tonic + i));
  }
  const keyOf = (key) => {
    if (key == null) return { tonic: 0, mode: 'major' };
    if (typeof key === 'number') return { tonic: mod12(key), mode: 'major' };
    const mode = /min|aeol|dor|phryg/i.test(String(key.mode || '')) ? 'minor' : 'major';
    return { tonic: mod12(key.tonic || 0), mode };
  };
  const keyScale = (key) => scalePcs(key.tonic, key.mode === 'minor' ? 'aeolian' : 'ionian');
  function keyName(key) { const k = keyOf(key); return pcName(k.tonic) + ' ' + k.mode; }

  // best scale to improvise / add tensions over a chord in a key
  function chordScale(chord, key) {
    const t = typeOf(chord), k = keyOf(key), ks = keyScale(k), pcs = typePcs(chord);
    const cands = (t.scales || ['ionian']).concat(['chromatic']);
    let best = null, bestScore = -1e9;
    cands.forEach((name, idx) => {
      const sp = scalePcs(chord.root, name);
      if (!pcs.every((p) => sp.includes(p)) && name !== 'chromatic') return;
      let score = -idx * 0.6 - (name === 'chromatic' ? 20 : 0);
      sp.forEach((p) => { if (ks.includes(p)) score += 1; else score -= 0.5; });
      if (score > bestScore) { bestScore = score; best = name; }
    });
    return { tonic: mod12(chord.root), mode: best, name: pcName(chord.root) + ' ' + pretty(best.replace(' n', ' ♮')), pcs: scalePcs(chord.root, best) };
  }

  // ------------------------------------------------------- just intonation
  const cents = (ratio) => 1200 * Math.log2(ratio);
  const JI_5 = [1, 16 / 15, 9 / 8, 6 / 5, 5 / 4, 4 / 3, 45 / 32, 3 / 2, 8 / 5, 5 / 3, 9 / 5, 15 / 8].map((r, i) => cents(r) - 100 * i);
  // cents to add to each (equal-tempered) note so the chord rings in just intonation around its root
  function justOffsets(chord, notes, opts) {
    const o = Object.assign({ harmonic7: true, undecimal: false }, opts || {});
    const t = typeOf(chord), r = mod12(chord.root);
    const pyth = t.voicing === 'fifths' || t.voicing === 'quartal';
    const FIFTH = cents(3 / 2) - 700;
    return notes.map((n) => {
      const iv = mod12(Math.round(n) - r);
      if (pyth) { // stacks of fifths / fourths stay Pythagorean: pure fifths all the way up
        const steps = (iv * 7) % 12; // number of fifths above the root
        return (steps > 6 ? steps - 12 : steps) * FIFTH;
      }
      if (iv === 10) {
        if (t.family === 'dominant' && o.harmonic7) return cents(7 / 4) - 1000;
        if (t.family === 'suspended') return cents(16 / 9) - 1000;
        return JI_5[10];
      }
      if (iv === 6) {
        if (o.undecimal && t.pcs.includes(6) && t.family !== 'diminished') return cents(11 / 8) - 600;
        if (t.family === 'diminished') return t.pcs.includes(10) ? cents(7 / 5) - 600 : cents(36 / 25) - 600;
        return JI_5[6];
      }
      return JI_5[iv];
    });
  }

  // ------------------------------------------------------------ identify
  // Best chord for an arbitrary pitch-class set. Prefers the bass as root when that reads well.
  function identify(pcs, bassPc) {
    const set = [];
    (pcs || []).forEach((p) => { const q = mod12(p); if (!set.includes(q)) set.push(q); });
    const bass = bassPc == null ? null : mod12(bassPc);
    if (bass != null && !set.includes(bass)) set.push(bass);
    if (!set.length) return null;
    let best = null;
    for (let r = 0; r < 12; r++) {
      if (!set.includes(r)) continue;
      const rel = set.map((p) => mod12(p - r));
      for (const t of TYPE_LIST) {
        if (t.alias) continue;
        let score = 0, missing = 0, extra = 0, ok = true;
        t.pcs.forEach((p, k) => {
          if (rel.includes(p)) { score += (t.essential.includes(p) ? 3 : 2); return; }
          missing++;
          if (t.essential.includes(p)) { score -= 6; ok = false; }
          else if (p === 7) score -= 0.6;                // a missing perfect fifth hardly matters
          else if (t.roles[k] === 'tension' && (p === 2 || p === 9)) score -= 1.6;
          else score -= 3;
        });
        rel.forEach((p) => { if (!t.pcs.includes(p)) { extra++; score -= (t.avoid.includes(p) ? 5 : 3.2); } });
        const exact = missing === 0 && extra === 0;
        if (exact) score += 4;
        if (bass != null) score += (r === bass ? 3.5 : (t.pcs.includes(mod12(bass - r)) ? 0 : -2));
        score -= t.spice * 0.8 + t.pcs.length * 0.01;
        if (!best || score > best.score + 1e-9) best = { root: r, type: t.id, score, exact, ok };
      }
    }
    if (!best) return null;
    const chord = { root: best.root, type: best.type };
    if (bass != null && bass !== best.root) chord.bass = bass;
    chord.symbol = chordSymbol(chord);
    chord.exact = best.exact;
    chord.score = best.score;
    return chord;
  }

  // ------------------------------------------------------ negative harmony
  // Mirror a chord around the axis between the tonic and its fifth (C<->G, E<->Eb, D<->F, A<->Bb, B<->Ab ...).
  const reflectPc = (pc, tonic) => mod12(2 * tonic + 7 - pc);
  function negativeHarmony(chord, keyTonic) {
    const tonic = mod12(keyTonic || 0), t = typeOf(chord);
    const pcs = typePcs(chord).map((p) => reflectPc(p, tonic));
    // the mirrored fifth is the natural new root (C E G -> G Eb C = C minor, rooted on the mirror of G)
    const fifth = t.pcs.includes(7) ? 7 : (t.pcs.includes(6) ? 6 : (t.pcs.includes(8) ? 8 : null));
    const newRoot = fifth != null ? reflectPc(chord.root + fifth, tonic) : null;
    let best = newRoot != null ? identify(pcs, newRoot) : identify(pcs);
    const free = identify(pcs);
    if (!best || (free && !best.exact && free.exact)) best = free;
    const out = { root: best.root, type: best.type };
    if (chord.bass != null && mod12(chord.bass) !== mod12(chord.root)) {
      const nb = reflectPc(chord.bass, tonic);
      if (nb !== out.root) out.bass = nb;
    }
    if (chord.cents) out.cents = chord.cents;
    return out;
  }

  // ---------------------------------------------------------- roman numerals
  const ROMAN = ['I', FLAT + 'II', 'II', FLAT + 'III', 'III', 'IV', SHARP + 'IV', 'V', FLAT + 'VI', 'VI', FLAT + 'VII', 'VII'];
  function roman(chord, key) {
    const k = keyOf(key), t = typeOf(chord);
    let num = ROMAN[mod12(chord.root - k.tonic)];
    let suffix = t.symbol;
    const minorish = t.pcs.includes(3) && !t.pcs.includes(4);
    if (minorish) {
      num = num.toLowerCase();
      if (t.id === 'dim') suffix = '°';
      else if (t.id === 'dim7') suffix = '°7';
      else if (t.id === 'm7b5') suffix = 'ø7';
      else if (t.id === 'm9b5') suffix = 'ø9';
      else if (t.id === 'm11b5') suffix = 'ø11';
      else if (t.id === 'mMaj7') suffix = '(maj7)';
      else if (t.id === 'mMaj9') suffix = '(maj9)';
      else if (suffix.charAt(0) === 'm') suffix = suffix.slice(1);
    }
    let s = num + suffix;
    if (chord.bass != null && mod12(chord.bass) !== mod12(chord.root)) s += '/' + pcName(chord.bass);
    return s;
  }

  // ---------------------------------------------------------------- voicing
  const STYLES = ['close', 'drop2', 'spread', 'quartal', 'cluster', 'gospel', 'collier', 'auto'];
  const INTERNAL_STYLES = ['fifths', 'mu', 'sowhat'];
  const STYLE_TOP = { close: 66, drop2: 68, spread: 70, quartal: 68, cluster: 66, gospel: 69, collier: 72, fifths: 73, mu: 68, sowhat: 67 };

  // low-interval limits: lower note q, interval d above it
  function lowLimitOk(q, d, cluster) {
    if (q < 48 && d < 7) return false;                 // nothing closer than a fifth below C3
    if (q < 52 && (d === 3 || d === 4)) return false;  // no thirds below E3
    if ((d === 1 || d === 2) && q < (cluster ? 53 : 60)) return false; // no seconds below C4 (clusters: F3)
    return true;
  }
  function resolveStyle(style, t, N, spice) {
    if (style && style !== 'auto' && (STYLES.includes(style) || INTERNAL_STYLES.includes(style))) return style;
    if (t.voicing) return t.voicing;
    if (N <= 4) return 'close';
    if (N === 5) return 'drop2';
    if (N >= 8 && (spice == null ? t.spice : spice) > 0.6) return 'collier';
    return 'gospel';
  }
  function doubleCost(t, rel, isChordTone) {
    if (!isChordTone) return 3.5;
    if (t.noDouble.includes(rel)) return (rel === 1 || (rel === 10 && t.family === 'dominant')) ? 40 : 7;
    const role = t.roles[t.pcs.indexOf(rel)];
    if (role === 'root') return 0.6;
    if (role === 'fifth') return rel === 7 ? 1.0 : 6;
    if (role === 'third') return 3;
    if (role === 'seventh') return 3.5;
    return (rel === 2 || rel === 9) ? 2.2 : 3;
  }
  // which pitch classes the upper voices must / may sing
  function tonePlan(chord, N, topPc, topFixed) {
    const t = typeOf(chord), r = mod12(chord.root), bassPc = bassPcOf(chord);
    const bassIsTone = t.pcs.includes(mod12(bassPc - r));
    const others = t.pcs.filter((p) => p !== 0 && !t.essential.includes(p) && !t.omit.includes(p));
    let relPrio = t.essential.concat(others, t.omit.slice().reverse().filter((p) => t.pcs.includes(p)));
    let prio = relPrio.map((p) => (r + p) % 12).filter((pc) => pc !== bassPc);
    const nEss = t.essential.map((p) => (r + p) % 12).filter((pc) => pc !== bassPc).length;
    if (bassPc !== r) { if (bassIsTone) prio.splice(nEss, 0, r); else prio.unshift(r); }
    const U = N - 1;
    let required;
    if (U <= prio.length) {
      required = prio.slice(0, U);
      if (topPc != null && !required.includes(topPc) && (prio.includes(topPc) || topPc === bassPc || topFixed) && U >= 1) {
        const keep = Math.min(nEss, topFixed ? U - 1 : U);
        if (U - 1 >= keep) required[U - 1] = topPc; else if (topFixed) required[U - 1] = topPc;
      }
    } else {
      required = prio.slice();
      if (topFixed && topPc != null && !required.includes(topPc) && topPc !== bassPc) required.push(topPc);
    }
    const dbl = new Array(12).fill(null);
    const allowDouble = U > required.length;
    required.forEach((pc) => { dbl[pc] = doubleCost(t, mod12(pc - r), t.pcs.includes(mod12(pc - r))); });
    if (allowDouble && dbl[bassPc] == null) dbl[bassPc] = doubleCost(t, mod12(bassPc - r), bassIsTone);
    if (topFixed && topPc != null && dbl[topPc] == null) dbl[topPc] = 3;
    return { t, r, bassPc, required, dbl, allowDouble, bassIsTone };
  }

  function firstGapCost(style, d) { // interval between the bass and the next voice up
    let c = d > 19 ? (d - 19) * 1.0 : 0;
    if (style === 'gospel') c += d === 7 ? 0 : d === 12 ? 0.3 : (d === 10 || d === 11) ? 0.9 : (d === 15 || d === 16) ? 1.1 : 1.6;
    else if (style === 'collier' || style === 'fifths') c += d === 7 ? 0 : d === 14 ? 0.7 : d === 12 ? 1.0 : (d === 10 || d === 11) ? 1.2 : 1.8;
    else if (style === 'spread') c += (d === 7 || d === 10 || d === 11) ? 0 : (d === 12 || d === 15 || d === 16) ? 0.3 : 1.2;
    else if (style === 'quartal' || style === 'sowhat') c += d === 5 ? 0 : (d === 10 || d === 17) ? 0.3 : d === 7 ? 0.6 : 1.2;
    else c += d < 7 ? 0.6 : d > 16 ? (d - 16) * 0.4 : 0;
    return c;
  }
  function gapCost(style, d, z, isTop, N) { // interval between two adjacent upper voices
    let c = 0;
    switch (style) {
      case 'close': case 'mu': c = d <= 4 ? 0 : (d - 4) * 1.3; if (d === 1) c += 0.8; break;
      case 'drop2':
        if (isTop && N >= 4) c = (d >= 5 && d <= 9) ? 0 : Math.min(Math.abs(d - 5), Math.abs(d - 9)) + 0.6;
        else { c = d <= 4 ? 0 : (d - 4) * 1.2; if (d === 1) c += 0.8; }
        break;
      case 'spread': {
        const lo = z < 0.34 ? 5 : 3, hi = z < 0.34 ? 10 : z < 0.7 ? 7 : 5;
        c = d < lo ? (lo - d) * 1.2 : d > hi ? (d - hi) * 0.8 : 0; break;
      }
      case 'quartal': c = d === 5 ? 0 : d === 6 ? 1.0 : Math.abs(d - 5) * 1.4; break;
      case 'sowhat': c = isTop ? Math.abs(d - 4) * 1.3 : (d === 5 ? 0 : Math.abs(d - 5) * 1.4); break;
      case 'cluster': c = d <= 2 ? 0 : (d - 2) * 1.6; break;
      case 'fifths': c = Math.abs(d - 7) * 1.3; break;
      case 'collier':
        if (z < 0.34) c = Math.abs(d - 7) * 0.9;
        else if (z < 0.75) c = (d >= 3 && d <= 5) ? 0 : d < 3 ? (3 - d) * 1.0 : (d - 5) * 0.8;
        else c = (d >= 1 && d <= 4) ? 0 : (d - 4) * 0.9;
        break;
      default: // gospel
        if (z < 0.34) c = (d === 7 || d === 5) ? 0 : d === 12 ? 0.5 : Math.abs(d - 6) * 0.6 + 0.5;
        else if (z < 0.7) c = (d >= 3 && d <= 6) ? 0 : d < 3 ? (3 - d) * 1.2 : (d - 6) * 0.9;
        else c = (d >= 2 && d <= 5) ? 0 : d < 2 ? 1.2 : (d - 5) * 0.9;
    }
    if (d > 12) c += 2 + (d - 12) * 1.5;
    return c;
  }
  const ROLE_POS = {
    gospel: [{ root: 0, fifth: 0, seventh: 1.5, third: 2, tension: 3.5 }, { third: 0, seventh: 0, fifth: 1.2, root: 2, tension: 1.2 }, { tension: 0, third: 0.8, fifth: 0.8, seventh: 1.4, root: 1.8 }],
    collier: [{ fifth: 0, root: 1, tension: 3, seventh: 1.5, third: 2 }, { third: 0, seventh: 0, tension: 0.8, fifth: 1.2, root: 2.2 }, { tension: 0, fifth: 0.6, third: 0.6, seventh: 1, root: 1.6 }],
    spread: [{ fifth: 0, seventh: 0.3, third: 0.6, root: 1.2, tension: 2.5 }, { tension: 0.5, third: 0.3, seventh: 0.3, fifth: 0.6, root: 1.2 }, { tension: 0, third: 0.3, seventh: 0.5, fifth: 0.6, root: 1.2 }]
  };
  function rolePosCost(style, role, z, rel, nPcs) {
    const table = ROLE_POS[style];
    if (!table) return (z > 0.9 && role === 'root' && nPcs >= 4) ? 0.8 : 0;
    const row = table[z < 0.34 ? 0 : z < 0.72 ? 1 : 2];
    if (style === 'collier' && z < 0.34 && rel === 2) return 0.4; // the ninth as third storey of the fifths
    const c = row[role || 'tension'];
    return c == null ? 1 : c;
  }

  function voice(chord, opts) {
    opts = opts || {};
    const N = clamp(Math.round(opts.voices || (opts.prev ? opts.prev.length : 6)), 1, 9);
    const range = opts.range || RANGE;
    const bR = range.bass || RANGE.bass, uR = range.upper || RANGE.upper;
    const comfort = range.comfortTop != null ? range.comfortTop : RANGE.comfortTop;
    const rng = opts.rng || null;
    const spread = opts.spread == null ? 0.5 : clamp(opts.spread, 0, 1);
    const topFixed = !!opts.topFixed && opts.top != null;
    const topReq = opts.top != null ? Math.round(opts.top) : null;
    const plan = tonePlan(chord, N, topReq != null ? mod12(topReq) : null, topFixed);
    const t = plan.t, r = plan.r;
    const style = resolveStyle(opts.style, t, N, opts.spice);
    const cluster = style === 'cluster';
    const nPcs = chordPcs(chord).length;
    let prev = null;
    if (opts.prev && opts.prev.length) {
      const P = opts.prev.map((x) => Math.round(x)), M = P.length;
      prev = [];
      for (let i = 0; i < N; i++) prev.push(P[N === 1 ? 0 : Math.round(i * (M - 1) / (N - 1))]);
    }
    const mel = opts.melody != null ? Math.round(opts.melody) : null;
    const styleW = prev ? 0.55 : 1;
    let topTarget = clamp((STYLE_TOP[style] || 69) + (N - 5) + (spread - 0.5) * 8, uR[0] + 4, uR[1]);
    let topW = prev ? 0.22 : 0.8;
    if (topReq != null) { topTarget = clamp(topReq, uR[0], uR[1]); topW = opts.topWeight != null ? opts.topWeight : 3; }
    const roleByPc = new Array(12).fill(null), relByPc = new Array(12).fill(0);
    for (let pc = 0; pc < 12; pc++) { relByPc[pc] = mod12(pc - r); roleByPc[pc] = roleOf(chord, pc); }
    const hasB9 = t.pcs.includes(1);
    const lowFree = cluster || style === 'quartal' || style === 'sowhat';
    const hasSharp9 = t.pcs.includes(3) && t.pcs.includes(4);

    // bass candidates
    let bassCands = [];
    if (opts.bass != null) bassCands = [Math.round(opts.bass)];
    else for (let p = bR[0]; p <= bR[1]; p++) if (p % 12 === plan.bassPc) bassCands.push(p);
    if (!bassCands.length) { // range override too narrow: nearest pitch of that class
      let p = bR[0]; while (mod12(p) !== plan.bassPc) p++; bassCands = [p];
    }
    const bassIdeal = (style === 'close' || style === 'cluster' || style === 'drop2' ? 45 : 41) - (spread - 0.5) * 6;
    const bassCost = (p) => (prev ? Math.abs(p - prev[0]) * 0.3 + (Math.abs(p - prev[0]) > 7 ? 1.5 : 0) + Math.abs(p - 42) * 0.08 : Math.abs(p - bassIdeal) * 0.25);
    if (N === 1) {
      return [bassCands.slice().sort((a, b) => bassCost(a) - bassCost(b))[0]];
    }

    function vlCost(i, p) {
      if (!prev) return 0;
      const m = Math.abs(p - prev[i]);
      if (i === N - 1) return (m * 1.3 + (m > 4 ? (m - 4) * 2 : 0) - (m === 0 ? 0.8 : 0)) * (topReq != null ? 0.3 : 1); // a requested top note outranks smoothness
      return m + (m > 2 ? (m - 2) * 0.8 : 0) + (m > 5 ? (m - 5) * 2 : 0) - (m === 0 ? 1 : 0);
    }

    function search(relax) {
      const allowUnison = relax >= 1 || (N > nPcs);
      const softLimits = relax >= 2;
      const hiCap = topFixed ? Math.min(uR[1], topReq) : uR[1];
      const pool = [];
      for (let p = uR[0]; p <= Math.max(hiCap, uR[0]); p++) if (plan.dbl[p % 12] != null) pool.push(p);
      if (topFixed && !pool.includes(topReq)) pool.push(topReq);
      const maxPitch = new Array(12).fill(-1); // highest place each pitch class can still be sung
      pool.forEach((p) => { if (!(topFixed && p === topReq)) maxPitch[p % 12] = Math.max(maxPitch[p % 12], p); });
      if (topFixed) maxPitch[topReq % 12] = topReq;
      const BEAM = opts.beam || 140;
      let beam = bassCands.map((b) => ({ notes: [b], cost: bassCost(b), cnt: new Array(12).fill(0), need: plan.required.length }));
      for (let i = 1; i < N; i++) {
        const remaining = N - 1 - i;
        const z = N > 2 ? (i - 1) / (N - 2) : 1;
        const next = [];
        for (const s of beam) {
          const q = s.notes[i - 1];
          for (let k = 0; k < pool.length; k++) {
            const p = pool[k];
            if (p < q || (p === q && !(allowUnison && i >= 2))) continue;
            if (topFixed && (i === N - 1 ? p !== topReq : p > topReq)) continue;
            if (!allowUnison && pool.length - 1 - k < remaining) break;
            const d = p - q, pc = p % 12;
            let c = 0;
            if (!lowLimitOk(q, d, cluster)) { if (!softLimits) continue; c += 15; }
            const first = s.cnt[pc] === 0;
            const isReq = plan.required.includes(pc);
            if (!first && !plan.allowDouble && !topFixed) continue;
            const need = s.need - (first && isReq ? 1 : 0);
            if (need > remaining) continue;
            if (need > 0) {
              let dead = false;
              for (const rp of plan.required) if (rp !== pc && s.cnt[rp] === 0 && maxPitch[rp] <= p) { dead = true; break; }
              if (dead) continue;
            }
            if (!first || !isReq) c += plan.dbl[pc] + (first ? 0 : s.cnt[pc] - 1) * 1.5;
            if (d === 0) c += 20;
            // spacing, register and role
            c += styleW * (i === 1 ? firstGapCost(style, d) : gapCost(style, d, z, i === N - 1, N));
            c += styleW * rolePosCost(style, roleByPc[pc], z, relByPc[pc], nPcs);
            if (d === 1 && !cluster && !(style === 'collier' && z > 0.6)) c += 1.2;
            if (d === 1 && i === N - 1 && !cluster) c += 4.5;      // keep the top note clear of a semitone rub
            if (!cluster && d > 0 && d <= 2 && i >= 2 && q - s.notes[i - 2] <= 2 && q > s.notes[i - 2]) c += (style === 'collier' && z > 0.7) ? 0.5 : 1.6; // no chains of seconds
            if (relByPc[pc] === 4 && hasSharp9) { // the sharp nine sits above the third, never under it
              for (let j = 1; j < i; j++) if (relByPc[s.notes[j] % 12] === 3) { c += 4; break; }
            }
            if (d > 0 && d <= 4 && q < 55) c += 0.6;
            // mud control: only roots and fifths sit low; colour tones live above G3
            if (!lowFree) {
              const role = roleByPc[pc];
              if (p < 50 && role !== 'root' && role !== 'fifth') c += 5 + (50 - p) * 0.5;
              if (role === 'tension' && p < 55 && !(relByPc[pc] === 2 && p >= 50)) c += 3;
              if (role === 'tension' && N >= 4 && style !== 'fifths' && !(relByPc[pc] === 2 && style === 'collier')) { // tensions sit above a guide tone
                let guide = false;
                for (let j = 1; j < i; j++) { const rj = roleByPc[s.notes[j] % 12]; if (rj === 'third' || rj === 'seventh') { guide = true; break; } }
                if (!guide) c += 2;
              }
              if (relByPc[pc] === 6 && role === 'tension' && p < 60) c += 2.5;
            }
            if (p > comfort) c += (p - comfort) * (i === N - 1 ? 0.5 : 0.8);
            // minor ninths against lower voices are harsh (except root -> b9 on a b9 chord)
            for (let j = 0; j < i; j++) {
              const iv = p - s.notes[j];
              if (iv > 1 && iv % 12 === 1) c += (hasB9 && relByPc[s.notes[j] % 12] === 0) ? 0.3 : (cluster ? 1 : 3);
            }
            if (mel != null) {
              const dm = mel - p;
              if (dm === 1 || dm === -1 || dm === 13 || dm === 11) c += 8;
              else if (dm === 2 && i === N - 1) c += 1;
              if (p > mel) c += (p - mel) * 1.5 + 3; else if (p === mel) c += 2.5;   // stay under the tune
            }
            c += vlCost(i, p);
            if (i === N - 1) c += Math.abs(p - topTarget) * topW;
            else if (!prev) { // keep partial voicings on course towards the top target
              const start = s.notes[0] + 7;
              const ideal = start + (topTarget - start) * Math.pow(i / (N - 1), 0.85);
              c += Math.abs(p - ideal) * 0.12;
            }
            const cnt = s.cnt.slice(); cnt[pc]++;
            const notes = s.notes.slice(); notes.push(p);
            next.push({ notes, cost: s.cost + c, cnt, need });
          }
        }
        if (!next.length) return null;
        next.sort((a, b) => a.cost - b.cost);
        beam = next.length > BEAM ? next.slice(0, BEAM) : next;
      }
      // whole-voicing terms
      let best = null;
      for (const s of beam) {
        if (s.need > 0) continue;
        let c = s.cost;
        const v = s.notes;
        t.essential.forEach((e) => { // guide tones belong in the middle register
          const pc = (r + e) % 12;
          for (let i = 1; i < N; i++) if (v[i] % 12 === pc) { c += (v[i] < 50 ? (50 - v[i]) : v[i] > 70 ? (v[i] - 70) : 0) * 0.5; break; }
        });
        if (t.voicing === 'mu' || style === 'mu') {
          let rub = false;
          for (let i = 2; i < N; i++) if (v[i] - v[i - 1] === 2 && relByPc[v[i] % 12] === 4) rub = true;
          if (!rub) c += 5;
        }
        if (style === 'collier' && N >= 5) {
          let second = false;
          for (let i = Math.max(2, N - 3); i < N; i++) if (v[i] - v[i - 1] <= 2 && v[i] - v[i - 1] >= 1) second = true;
          if (!second) c += 1.5 * styleW;
        }
        if (prev) { // contrary motion against the bass
          const db = Math.sign(v[0] - prev[0]);
          if (db !== 0) {
            let same = 0;
            for (let i = 1; i < N; i++) { const dv = Math.sign(v[i] - prev[i]); if (dv === db) same++; else if (dv === -db) c -= 0.3; }
            if (same === N - 1) c += 2.5; else c += same * 0.15;
          }
        }
        if (rng) c += rng() * (opts.variety == null ? 0.5 : opts.variety);
        if (!best || c < best.cost) best = { notes: v, cost: c };
      }
      return best;
    }
    let res = search(0) || search(1);
    if (!res) { // still impossible: give up the least important colour tones one by one before bending the spacing rules
      const essPcs = t.essential.map((e) => (r + e) % 12), topPc = topReq != null ? mod12(topReq) : -1, saved = plan.required.slice();
      while (!res) {
        let k = -1;
        for (let i = plan.required.length - 1; i >= 0; i--) if (!essPcs.includes(plan.required[i]) && plan.required[i] !== topPc) { k = i; break; }
        if (k < 0) break;
        plan.required.splice(k, 1); plan.allowDouble = true;
        if (plan.dbl[plan.bassPc] == null) plan.dbl[plan.bassPc] = doubleCost(t, mod12(plan.bassPc - r), plan.bassIsTone);
        res = search(1);
      }
      if (!res) plan.required = saved;
    }
    if (!res) res = search(2);
    if (!res) { // last resort: plain stack of chord tones
      const pcs = [plan.bassPc].concat(plan.required);
      const notes = [bassCands[0]];
      let p = notes[0] + 7, k = 1;
      while (notes.length < N) {
        while (p <= uR[1] && !plan.required.concat([plan.bassPc]).includes(p % 12)) p++;
        if (p > uR[1]) p = notes[notes.length - 1];
        notes.push(Math.max(p, uR[0])); p += pcs.length > 3 ? 3 : 4; k++;
      }
      res = { notes: notes.sort((a, b) => a - b), cost: 1e6 };
    }
    return res.notes;
  }

  // list of rule violations in a voicing (empty = fine); used by the tests and the generators
  function checkVoicing(chord, notes, opts) {
    opts = opts || {};
    const range = opts.range || RANGE, problems = [];
    const t = typeOf(chord), N = notes.length, cluster = resolveStyle(opts.style, t, N) === 'cluster';
    const v = notes.map((x) => Math.round(x));
    if (mod12(v[0]) !== bassPcOf(chord)) problems.push('bass is not the chord bass');
    if (v[0] < range.bass[0] || v[0] > range.bass[1]) problems.push('bass out of range');
    for (let i = 1; i < N; i++) {
      if (v[i] < range.upper[0] || v[i] > range.upper[1]) problems.push('voice ' + i + ' out of range');
      if (v[i] < v[i - 1]) problems.push('voice crossing at ' + i);
      if (v[i] === v[i - 1] && N <= chordPcs(chord).length) problems.push('unison at ' + i);
      if (v[i] > v[i - 1] && !lowLimitOk(v[i - 1], v[i] - v[i - 1], cluster)) problems.push('low interval limit at ' + i);
      if (!opts.allowNonChord && !chordPcs(chord).includes(mod12(v[i]))) problems.push('non-chord tone in voice ' + i);
    }
    if (N >= 3 && !opts.skipEssential) {
      t.essential.forEach((e) => {
        if (!v.some((n) => mod12(n - chord.root) === e)) problems.push('essential tone missing: ' + degreeOf(chord, chord.root + e));
      });
    }
    return problems;
  }

  // ------------------------------------------------ colours & random chords
  // chord colours by harmonic function, each with the spice level at which it becomes available
  const COLORS = {
    I: [['maj', 0], ['6', 0.1], ['maj7', 0.2], ['add9', 0.2], ['69', 0.35], ['maj9', 0.4], ['maj13', 0.6], ['maj9#11', 0.8], ['maj13#11', 0.9]],
    IV: [['maj', 0], ['maj7', 0.2], ['add9', 0.2], ['maj9', 0.4], ['69', 0.4], ['maj7#11', 0.55], ['maj9#11', 0.7], ['maj13#11', 0.85]],
    ii: [['min', 0], ['m7', 0.15], ['m9', 0.4], ['sowhat', 0.5], ['m11', 0.6], ['m13', 0.85]],
    iii: [['min', 0], ['m7', 0.15], ['sowhat', 0.55], ['m11', 0.85]],
    vi: [['min', 0], ['m7', 0.15], ['madd9', 0.3], ['m9', 0.45], ['sowhat', 0.5], ['m11', 0.65]],
    i: [['min', 0], ['m7', 0.15], ['madd9', 0.3], ['m9', 0.4], ['m69', 0.55], ['m11', 0.6], ['mMaj9', 0.92]],
    ivm: [['min', 0], ['m6', 0.15], ['m7', 0.25], ['m9', 0.45], ['m69', 0.5], ['mMaj7', 0.75], ['mMaj9', 0.9]],
    V: [['maj', 0], ['7', 0.12], ['9', 0.35], ['13', 0.5], ['13b9', 0.75], ['7#9', 0.7], ['7alt', 0.9]],
    Vsus: [['sus4', 0], ['7sus4', 0.15], ['9sus4', 0.35], ['13sus4', 0.55]],
    Vmin: [['7', 0.1], ['7b9', 0.4], ['7b13', 0.5], ['7#9', 0.6], ['7b9b13', 0.75], ['7alt', 0.9]],
    Vmaj: [['7', 0.1], ['9', 0.35], ['13', 0.5], ['13b9', 0.75], ['7#9', 0.8], ['7alt', 0.95]],
    tt: [['7', 0.15], ['9', 0.35], ['7#11', 0.5], ['9#11', 0.65], ['13#11', 0.8]],
    bVI: [['maj', 0], ['maj7', 0.2], ['maj9', 0.4], ['maj7#11', 0.55], ['maj9#11', 0.7], ['maj13#11', 0.9]],
    hdim: [['dim', 0], ['m7b5', 0.15], ['m11b5', 0.6], ['m9b5', 0.75]],
    dim: [['dim', 0], ['dim7', 0.15]],
    end: [['maj', 0], ['6', 0.1], ['69', 0.25], ['maj9', 0.45], ['maj13#11', 0.7], ['lydianstack', 0.9]],
    endm: [['min', 0], ['m7', 0.15], ['m9', 0.35], ['m69', 0.5], ['m11', 0.65], ['mMaj9', 0.9]]
  };
  function colour(fn, spice, rng) {
    if (CHORD_TYPES[fn]) return fn;
    const list = COLORS[fn] || COLORS.I, sp = clamp(spice == null ? 0.5 : spice, 0, 1);
    const ok = list.filter((e) => e[1] <= sp + 0.1);
    const pool = ok.length ? ok : [list[0]];
    return pickWeighted(pool.map((e) => e[0]), pool.map((e) => Math.exp(-Math.pow((e[1] - sp) / 0.2, 2)) + 0.003), rng);
  }
  const DIATONIC = { // function of each scale degree (semitones above the tonic)
    major: { 0: 'I', 2: 'ii', 4: 'iii', 5: 'IV', 7: 'V', 9: 'vi', 11: 'hdim' },
    minor: { 0: 'i', 2: 'hdim', 3: 'bVI', 5: 'ivm', 7: 'Vmin', 8: 'bVI', 10: 'tt' }
  };
  function randomChord(o) {
    o = o || {};
    const rng = o.rng || defaultRng, spice = clamp(o.spice == null ? 0.5 : o.spice, 0, 1);
    const key = o.key != null ? keyOf(o.key) : null;
    if (key && o.root == null && rng() < 1 - 0.75 * spice) { // a chord that belongs to the key
      const table = DIATONIC[key.mode], degs = Object.keys(table).map(Number);
      const deg = pickWeighted(degs, degs.map((d) => (d === 0 ? 3 : d === 11 ? 0.5 : 2)), rng);
      return { root: mod12(key.tonic + deg), type: colour(table[deg], spice, rng) };
    }
    const rootPc = o.root != null ? mod12(o.root) : Math.floor(rng() * 12) % 12;
    const types = TYPE_LIST.filter((t) => !o.family || t.family === o.family);
    const type = pickWeighted(types, types.map((t) => Math.exp(-Math.pow((t.spice - spice) / 0.22, 2)) + 0.003), rng);
    return { root: rootPc, type: type.id };
  }

  // ------------------------------------------------------- progressions
  const PROGRESSION_STYLES = [
    { id: 'gospel', name: 'Gospel', description: 'I–IV–V with passing diminished chords, secondary dominants, plagal walk-ups and 7♯9 turnarounds.' },
    { id: 'neo-soul', name: 'Neo-soul', description: 'ii9–V13–Imaj9, minor elevenths, tritone substitutions and the backdoor ♭VII13.' },
    { id: 'collier', name: 'Collier', description: 'Circle-of-fifths spirals, plagal chains (IV of IV of IV), chromatic mediants, planing and lydian arrivals.' },
    { id: 'negative', name: 'Negative harmony', description: 'A functional progression, then its mirror image around the tonic–dominant axis.' },
    { id: 'coltrane', name: 'Coltrane changes', description: 'Key centres a major third apart, each one tonicised by its dominant.' },
    { id: 'planing', name: 'Planing', description: 'One rich voicing shape slid in parallel, chromatically or along the scale.' },
    { id: 'mediants', name: 'Chromatic mediants', description: 'Film-score colours: roots moving by thirds while a common tone holds.' },
    { id: 'lydian-ladder', name: 'Lydian ladder', description: 'Every chord adds another fifth on top: super-ultra-hyper-mega-meta lydian.' },
    { id: 'one-note', name: 'One note', description: 'One sustained top note, reharmonised differently on every chord.' },
    { id: 'random', name: 'Random walk', description: 'A weighted random walk through chord space, glued together by voice leading.' },
    { id: 'microtonal', name: 'Microtonal', description: 'Quarter-tone lifts and a syntonic comma pump: harmony between the keys of the piano.' }
  ];

  // Chain idiomatic cells into exactly L chords. Cells declare how they end:
  // 'I' = on the tonic, 'T' = somewhere stable, 'D' = on a chord that wants the tonic next.
  function assemble(L, rng, G) {
    const out = [];
    let state = 'T';
    if (L >= 4) { out.push(G.tonic(false)); state = 'I'; }
    let guard = 0;
    while (out.length < L && guard++ < 200) {
      const rem = L - out.length;
      if (state === 'D') { out.push(G.tonic(rem === 1)); state = 'I'; continue; }
      if (rem === 1) { out.push(G.tonic(true)); break; }
      if (rem === 2) { G.cadence().forEach((c) => out.push(c)); out.push(G.tonic(true)); break; }
      const fits = G.cells.filter((c) => {
        const left = rem - c.len;
        if (left < 0 || (state === 'I' && c.startsI)) return false;
        if (c.end === 'I') return left === 0 || left >= 2;
        if (c.end === 'T') return left >= 2;
        return left === 1 || left >= 3;
      });
      if (!fits.length) { G.cadence().forEach((c) => out.push(c)); state = 'D'; continue; }
      const last = G._last;
      const cell = pickWeighted(fits, fits.map((c) => (c === last ? 0.15 : 1) * (c.w || 1)), rng);
      G._last = cell;
      const chords = cell.make();
      if (cell.end === 'I' && rem - cell.len === 0) chords[chords.length - 1] = G.tonic(true);
      chords.forEach((c) => out.push(c));
      state = cell.end;
    }
    return out.slice(0, L);
  }

  function genGospel(L, mk, rng, minor) {
    const r = () => rng();
    if (minor) {
      return assemble(L, rng, {
        tonic: (fin) => mk(0, fin ? 'endm' : 'i', null, fin ? 'home' : 'tonic minor'),
        cadence: () => [mk(7, '7#9', null, 'V7♯9 turnaround')],
        cells: [
          { len: 4, end: 'D', startsI: true, make: () => [mk(0, 'i'), mk(10, 'V', null, 'walking down'), mk(8, 'tt', null, '♭VI13'), mk(7, '7#9', null, 'V7♯9')] },
          { len: 4, end: 'D', make: () => [mk(5, 'ivm', null, 'subdominant'), mk(6, 'dim7', null, 'passing ♯iv°7', 2), mk(0, 'i', 7, 'tonic over its fifth', 2), mk(7, 'Vmin', null, 'dominant')] },
          { len: 2, end: 'D', make: () => [mk(2, 'hdim', null, 'iiø'), mk(7, 'Vmin', null, 'altered dominant')] },
          { len: 3, end: 'T', make: () => [mk(3, 'bVI', null, 'relative major'), mk(0, 'Vmin', null, 'V7 of iv'), mk(5, 'ivm', null, 'iv')] },
          { len: 2, end: 'D', make: () => [mk(8, 'tt', null, '♭VI13'), mk(7, '7#9', null, 'V7♯9 turnaround')] },
          { len: 2, end: 'D', make: () => [mk(5, 'ivm', null, 'plagal'), mk(5, 'tt', null, 'IV9: dorian brightening')] }
        ]
      });
    }
    const vdom = () => (r() < 0.5 ? mk(7, 'Vsus', null, 'IV over V') : mk(7, 'V', null, 'dominant'));
    return assemble(L, rng, {
      tonic: (fin) => mk(0, fin ? 'end' : 'I', null, fin ? 'home' : 'tonic'),
      cadence: () => [mk(7, r() < 0.6 ? '7#9' : 'Vsus', null, 'turnaround into the tonic')],
      cells: [
        { len: 8, end: 'D', startsI: true, w: 1.4, make: () => [mk(0, 'I'), mk(0, 'Vmaj', 4, 'V7 of IV, third in the bass'), mk(5, 'IV', null, 'IV'),
          mk(6, 'dim7', null, 'passing ♯iv°7', 2), mk(0, 'I', 7, 'tonic over its fifth', 2), mk(9, '7#9', null, 'VI7♯9 turnaround'), mk(2, 'ii', null, 'ii'), mk(7, 'Vsus', null, 'IV over V')] },
        { len: 4, end: 'D', make: () => [mk(5, 'IV', null, 'plagal walk-up'), mk(6, 'dim7', null, 'passing ♯iv°7', 2), mk(0, 'I', 7, 'tonic over its fifth', 2), mk(7, '7#9', null, 'V7♯9')] },
        { len: 4, end: 'D', w: 1.3, make: () => [mk(4, 'iii', null, 'iii stands in for I'), mk(9, '7#9', null, 'VI7♯9: V of ii'), mk(2, 'ii', null, 'ii'), vdom()] },
        { len: 2, end: 'D', make: () => [mk(5, 'IV', null, 'amen'), mk(5, 'ivm', null, 'minor plagal iv6')] },
        { len: 2, end: 'D', make: () => [mk(10, 'I', null, '♭VII: double plagal'), mk(5, 'IV', null, 'IV')] },
        { len: 6, end: 'D', startsI: true, make: () => [mk(0, 'I'), mk(1, 'dim7', null, 'passing ♯i°7', 2), mk(2, 'ii', null, 'ii', 2), mk(3, 'dim7', null, 'passing ♯ii°7', 2), mk(0, 'I', 4, 'first inversion', 2), mk(5, 'IV', null, 'IV')] },
        { len: 2, end: 'T', make: () => [mk(4, '7#9', null, 'III7♯9: V of vi'), mk(9, 'vi', null, 'vi')] },
        { len: 2, end: 'D', make: () => [mk(2, 'Vmaj', null, 'II9: V of V'), mk(7, 'Vsus', null, 'IV over V')] },
        { len: 2, end: 'T', startsI: true, make: () => [mk(0, 'I', 4, 'walking up: I over 3'), mk(5, 'IV', null, 'IV')] },
        { len: 3, end: 'I', w: 0.7, make: () => [mk(8, 'bVI', null, '♭VI'), mk(10, 'tt', null, '♭VII'), mk(0, 'I', null, 'home the back way')] }
      ]
    });
  }

  function genNeoSoul(L, mk, rng, minor) {
    const r = () => rng();
    const dom = () => (r() < 0.45 ? mk(1, 'tt', null, 'tritone sub of V') : (r() < 0.5 ? mk(7, 'Vsus', null, 'V13sus') : mk(7, 'Vmaj', null, 'V13')));
    if (minor) {
      return assemble(L, rng, {
        tonic: (fin) => mk(0, fin ? 'endm' : 'i', null, fin ? 'home' : 'tonic minor'),
        cadence: () => [r() < 0.5 ? mk(1, 'tt', null, 'tritone sub of V') : mk(7, 'Vmin', null, 'altered dominant')],
        cells: [
          { len: 3, end: 'I', make: () => [mk(2, 'hdim', null, 'iiø'), mk(7, 'Vmin', null, 'V7alt'), mk(0, 'i', null, 'i')] },
          { len: 3, end: 'T', make: () => [mk(5, 'ii', null, 'iv9'), mk(10, 'tt', null, '♭VII13'), mk(3, 'bVI', null, '♭IIImaj9: relative major')] },
          { len: 2, end: 'D', make: () => [mk(8, 'bVI', null, '♭VImaj9'), mk(1, 'tt', null, 'tritone sub of V')] },
          { len: 2, end: 'T', make: () => [mk(8, 'bVI', null, '♭VImaj9'), mk(7, 'ii', null, 'v minor eleventh')] },
          { len: 4, end: 'D', make: () => [mk(5, 'ii', null, 'iv11'), mk(4, 'tt', null, 'sliding down: III13'), mk(3, 'bVI', null, '♭IIImaj9'), mk(1, 'tt', null, 'tritone sub of V')] }
        ]
      });
    }
    return assemble(L, rng, {
      tonic: (fin) => mk(0, fin ? 'end' : 'I', null, fin ? 'home' : 'Imaj9'),
      cadence: () => [dom()],
      cells: [
        { len: 3, end: 'I', w: 1.5, make: () => [mk(2, 'ii', null, 'ii9'), dom(), mk(0, 'I', null, 'Imaj9')] },
        { len: 4, end: 'D', make: () => [mk(4, 'iii', null, 'iii7'), mk(9, 'Vmin', null, 'VI7alt: V of ii'), mk(2, 'ii', null, 'ii9'), dom()] },
        { len: 3, end: 'I', w: 1.3, make: () => [mk(5, 'ii', null, 'iv9: borrowed'), mk(10, 'tt', null, 'backdoor ♭VII13'), mk(0, 'I', null, 'Imaj9')] },
        { len: 4, end: 'D', make: () => [mk(5, 'IV', null, 'IVmaj9'), mk(4, 'iii', null, 'iii'), mk(2, 'ii', null, 'ii11'), mk(1, 'tt', null, 'tritone sub of V')] },
        { len: 3, end: 'T', make: () => [mk(11, 'hdim', null, 'viiø'), mk(4, 'Vmin', null, 'III7alt: V of vi'), mk(9, 'vi', null, 'vi11')] },
        { len: 2, end: 'D', make: () => [mk(8, 'bVI', null, '♭VImaj9: modal interchange'), mk(1, 'bVI', null, '♭IImaj7: neapolitan')] },
        { len: 2, end: 'T', startsI: true, make: () => [mk(0, 'I', null, 'Imaj9'), mk(5, 'IV', null, 'IVmaj9')] },
        { len: 2, end: 'T', make: () => [mk(9, 'vi', null, 'vi11'), mk(5, 'IV', null, 'IVmaj9')] },
        { len: 4, end: 'D', make: () => [mk(9, 'vi', null, 'vi11'), mk(8, 'tt', null, 'tritone sub of V/V'), mk(7, 'Vsus', null, 'V13sus'), mk(1, 'tt', null, 'tritone sub of V')] }
      ]
    });
  }

  function genCollier(L, mk, rng, minor, spice) {
    const out = [];
    if (L <= 2) {
      if (L === 2) out.push(mk(1, 'bVI', null, '♭II lydian leaning on the tonic'));
      out.push(mk(0, minor ? 'endm' : 'end', null, 'lydian arrival'));
      return out;
    }
    out.push(mk(0, minor ? 'i' : (spice > 0.3 ? 'mu' : 'I'), null, 'home'));
    const body = L - 1;
    const nseg = Math.max(1, Math.round(body / 4));
    const targets = [];
    const pool = minor ? [3, 8, 5, 10] : [9, 5, 8, 4, 3];
    let lastT = 0;
    for (let i = 0; i < nseg - 1; i++) {
      const c = pool.filter((d) => d !== lastT && !targets.slice(-2).includes(d));
      lastT = choice(c, rng); targets.push(lastT);
    }
    targets.push(0);
    const lens = targets.map(() => 2); // every segment: at least an approach and an arrival
    let spare = body - 2 * nseg;
    if (spare < 0) { lens.length = 0; targets.length = 0; targets.push(0); lens.push(body); spare = 0; }
    while (spare > 0) { const k = Math.floor(rng() * lens.length) % lens.length; if (lens[k] < 7) { lens[k]++; spare--; } else if (lens.every((x) => x >= 7)) { lens[0]++; spare--; } }
    const minorTarget = (d) => (minor ? [0, 5, 7].includes(d) : [9, 2, 4].includes(d));
    const lydEnd = minor ? 'endm' : (spice >= 0.75 ? 'lydianstack' : spice >= 0.4 ? 'maj13#11' : spice >= 0.2 ? '69' : 'maj');
    const tcol = (d, fin) => (d === 0 ? (fin ? lydEnd : (minor ? 'i' : 'I')) : minorTarget(d) ? 'vi' : (d === 5 ? 'IV' : 'bVI'));
    let cur = 0;
    targets.forEach((tg, si) => {
      const n = lens[si], fin = si === targets.length - 1, tm = minorTarget(tg);
      const arrive = mk(tg, tcol(tg, fin), null, fin ? 'lydian arrival' : 'arrival');
      const jump = mod12(tg - cur);
      const kinds = ['spiral', 'spiral', 'plagal', 'planing'];
      if (n === 1 || ((jump === 3 || jump === 4 || jump === 8 || jump === 9) && n <= 2 && rng() < 0.6)) kinds.length = 0;
      const kind = kinds.length ? choice(kinds, rng) : 'mediant';
      const seg = [];
      if (kind === 'mediant') {
        if (n >= 2) seg.push(mk(cur, tm ? 'ii' : 'IV', null, 'same root, new light'));
        arrive.cm = 'chromatic mediant'; seg.push(arrive);
        while (seg.length < n) seg.unshift(mk(cur + 5, 'IV', null, 'plagal breath'));
      } else if (kind === 'spiral') {
        for (let k = n - 1; k >= 1; k--) {
          const deg = tg + 7 * k;
          const col = k === 6 ? 'hdim' : (k % 2 === 1 ? (k === 1 && !tm && rng() < 0.4 ? 'Vsus' : (tm ? 'Vmin' : 'Vmaj')) : (tm && k === 2 ? 'hdim' : 'ii'));
          seg.push(mk(deg, col, null, k === n - 1 ? 'circle of fifths: far out' : 'falling fifth'));
        }
        seg.push(arrive);
      } else if (kind === 'plagal') {
        for (let k = n - 1; k >= 1; k--) seg.push(mk(tg + 5 * k, tm && k === 1 ? 'ivm' : (k % 2 ? 'IV' : 'I'), null, k === n - 1 ? 'IV of IV of IV…' : 'IV of the next'));
        seg.push(arrive);
      } else { // planing: the arrival chord's own colour sliding in
        const type = fin ? arrive.chord.type : colour(tcol(tg, false), Math.max(spice, 0.45), rng);
        const fromAbove = rng() < 0.6, stepSize = (n <= 4 && rng() < 0.3) ? 2 : 1;
        for (let k = n - 1; k >= 1; k--) seg.push(mk(tg + (fromAbove ? k : -k) * stepSize, type, null, 'planing ' + (fromAbove ? 'down' : 'up')));
        arrive.chord.type = type;
        seg.push(arrive);
      }
      seg.forEach((c) => out.push(c));
      cur = tg;
    });
    return out.slice(0, L);
  }

  function genNegative(L, mk, rng, minor, spice, key) {
    const fin = mk(0, minor ? 'endm' : 'end', null, 'home: the mirrored cadence lands like a minor plagal');
    if (L === 1) return [fin];
    const half = clamp(Math.floor((L - 1) / 2), 1, 7);
    const rich = spice > 0.55;
    const up = (t) => (rich ? ({ maj7: 'maj9', m7: 'm9', '7': '9' })[t] || t : t);
    const chain = minor
      ? [[5, 'm7'], [10, '7'], [3, 'maj7'], [8, 'maj7'], [2, 'm7b5'], [7, '7']]
      : [[5, 'maj7'], [11, 'm7b5'], [4, 'm7'], [9, 'm7'], [2, 'm7'], [7, '7']];
    const lead = half >= 3 ? [[0, minor ? 'm7' : 'maj7']] : [];
    const src = lead.concat(chain.slice(chain.length - (half - lead.length))).map((c) => mk(c[0], up(c[1]), null, 'functional'));
    const out = src.slice();
    let extra = L - 1 - 2 * half;
    while (extra-- > 0) out.push(mk(0, minor ? 'i' : 'I', null, 'resolve — now the same path through the mirror'));
    src.forEach((s) => out.push({ chord: negativeHarmony(s.chord, key.tonic), cm: 'mirror of ' + chordSymbol(s.chord), b: 4 }));
    out.push(fin);
    return out.slice(out.length - L);
  }

  function genColtrane(L, mk, rng, minor, spice, key) {
    const M = spice < 0.3 ? 'maj7' : spice < 0.6 ? 'maj9' : spice < 0.85 ? 'maj9#11' : 'maj13#11';
    const home = mk(0, M, null, 'home key');
    if (L === 1) return [home];
    if (L === 2) return [mk(7, 'Vmaj', null, 'V7'), home];
    const body = L - 1;
    let nLegs = Math.floor(body / 2); // as many key centres as fit, a whole cycle of three when possible
    for (let k = nLegs; k >= Math.ceil(body / 3); k--) if (k % 3 === 0) { nLegs = k; break; }
    const sizes = new Array(nLegs).fill(2);
    let threes = body - 2 * nLegs, guard = 0;
    while (threes > 0 && guard++ < 99) { const k = Math.floor(rng() * nLegs) % nLegs; if (sizes[k] === 2) { sizes[k] = 3; threes--; } }
    const out = [mk(0, M, null, 'home key')];
    for (let j = 0; j < nLegs; j++) {
      let tg = mod12(4 * (nLegs - 1 - j));
      if (nLegs % 3 === 1 && nLegs > 1 && j < 2) tg = j === 0 ? 4 : 8; // one extra leg: climb two thirds first, then fall home
      if (sizes[j] === 3) out.push(mk(tg + 2, 'ii', null, 'ii of the next key'));
      out.push(mk(tg + 7, 'Vmaj', null, 'V7 of ' + pcName(key.tonic + tg)));
      out.push(mk(tg, M, null, j === nLegs - 1 ? 'home again' : 'new key centre, a major third away'));
    }
    return out;
  }

  function contour(L, lo, hi, rng, steps) { // a walk of L offsets from 0 back to 0 inside [lo, hi]
    const out = [0];
    const maxStep = Math.max.apply(null, steps.map(Math.abs));
    for (let i = 1; i < L; i++) {
      const left = L - 1 - i, pos = out[i - 1];
      if (left === 0) { out.push(0); break; }
      const opts = steps.filter((s) => {
        const np = pos + s;
        return np >= lo && np <= hi && Math.abs(np) <= left * maxStep && np !== 0 && !(i >= 2 && np === out[i - 2]);
      });
      const pool = opts.length ? opts : steps.filter((s) => pos + s >= lo && pos + s <= hi && Math.abs(pos + s) <= left * maxStep && pos + s !== 0);
      if (!pool.length) { out.push(pos > 0 ? pos - 1 : pos < 0 ? pos + 1 : 0); continue; }
      // keep the momentum: prefer continuing in the same direction, turn around near the edges
      const dir = i >= 2 ? Math.sign(pos - out[i - 2]) : 0;
      out.push(pos + pickWeighted(pool, pool.map((s) => (Math.sign(s) === dir ? 2.2 : 1) * (Math.abs(s) === 1 ? 1.5 : 1)), rng));
    }
    return out;
  }

  function genPlaning(L, o) {
    const { key, rng, spice, voices, minor } = o;
    const diatonic = rng() < 0.5;
    const types = minor ? (diatonic ? ['m11', 'm9', 'sowhat', 'm7'] : ['m11', 'm9', 'sowhat', 'quartal5'])
      : (diatonic ? ['69', 'maj9', 'add9', 'maj7'] : (spice > 0.6 ? ['maj9#11', 'maj13#11', '13sus4', 'quartal5'] : ['maj9', '69', '13sus4', 'quartal4']));
    const base = { root: key.tonic, type: choice(types, rng) };
    const st = o.voicingStyle && o.voicingStyle !== 'auto' ? o.voicingStyle : (typeOf(base).voicing || (voices >= 6 ? 'spread' : 'auto'));
    const range = o.range || RANGE;
    // voice the shape in the middle of the range so it has room to travel both ways
    const mid = { bass: [range.bass[0] + 4, range.bass[1] - 4], upper: [range.upper[0] + 2, range.upper[1] - 6], comfortTop: range.upper[1] - 8 };
    const baseNotes = voice(base, { voices, style: st, rng, range: mid });
    const fitsRange = (ns) => ns.every((n, i) => (i === 0 ? n >= range.bass[0] && n <= range.bass[1] : n >= range.upper[0] && n <= range.upper[1])) &&
      ns.every((n, i) => i === 0 || n === ns[i - 1] || lowLimitOk(ns[i - 1], n - ns[i - 1], st === 'cluster'));
    const scale = keyScale(key);
    const shift = (ns, k) => {
      if (!diatonic) return ns.map((n) => n + k);
      return ns.map((n) => { // move every note k steps along the key's scale
        let m = n, left = Math.abs(k); const d = Math.sign(k);
        while (left > 0) { m += d; if (scale.includes(mod12(m))) left--; }
        return m;
      });
    };
    let lo = 0, hi = 0;
    while (lo > -7 && fitsRange(shift(baseNotes, lo - 1))) lo--;
    while (hi < 7 && fitsRange(shift(baseNotes, hi + 1))) hi++;
    if (lo === 0 && hi === 0) { lo = -2; hi = 2; }
    const offs = contour(L, lo, hi, rng, diatonic ? [-2, -1, 1, 2] : [-3, -2, -1, 1, 2, 3]);
    return offs.map((k, i) => {
      const notes = shift(baseNotes, k);
      let chord;
      if (diatonic) {
        const id = identify(notes.map(mod12), mod12(notes[0]));
        chord = { root: id.root, type: id.type }; if (id.bass != null) chord.bass = id.bass;
      } else chord = transposeChord(base, k);
      const word = k === 0 ? (i === 0 ? 'the shape' : 'back home') : (diatonic ? 'same shape, ' + Math.abs(k) + ' scale step' + (Math.abs(k) > 1 ? 's ' : ' ') + (k > 0 ? 'up' : 'down')
        : 'same shape, ' + Math.abs(k) + ' semitone' + (Math.abs(k) > 1 ? 's ' : ' ') + (k > 0 ? 'up' : 'down'));
      return { chord, notes, cm: (diatonic ? 'diatonic planing: ' : 'chromatic planing: ') + word, b: i === L - 1 ? 4 : 2 };
    });
  }

  function genMediants(L, mk, rng, minor, spice) {
    const moves = spice > 0.7 ? [3, 4, 8, 9, 6] : [3, 4, 8, 9];
    const words = { 3: 'up a minor third', 4: 'up a major third', 8: 'down a major third', 9: 'down a minor third', 6: 'to the tritone pole' };
    const n = L - 1;
    let path = null, guard = 0;
    (function dfs(seq, sum) {
      if (path || guard++ > 20000) return;
      if (seq.length === n) { if (sum % 12 === 0) path = seq.slice(); return; }
      const order = moves.slice().sort(() => rng() - 0.5);
      for (const m of order) {
        const s = (sum + m) % 12, left = n - seq.length - 1;
        if (s === 0 && left > 0) continue;
        if (seq.length && (seq[seq.length - 1] + m) % 12 === 0 && left > 0) continue;
        if (m === 6 && (seq.includes(6) || left === 0)) continue;
        seq.push(m); dfs(seq, s); seq.pop();
        if (path) return;
      }
    })([], 0);
    if (!path) path = new Array(n).fill(4); // major-third cycle fallback
    const tonicCol = minor ? 'i' : 'I';
    const out = [mk(0, tonicCol, null, 'home')];
    let deg = 0;
    path.forEach((m, i) => {
      deg = mod12(deg + m);
      const last = i === path.length - 1;
      const flip = rng() < 0.22;
      const col = last && deg === 0 ? (minor ? 'endm' : 'end') : ((minor ? !flip : flip) ? 'vi' : 'bVI');
      out.push(mk(deg, col, null, last && deg === 0 ? 'home, ' + words[m] : words[m]));
    });
    return out;
  }

  function genLadder(L, mk) {
    const names = ['super', 'ultra', 'hyper', 'mega', 'meta', 'giga', 'tera'];
    const rung = (idx) => {
      if (idx === 0) return mk(0, 'sus2', null, 'two fifths: 1 5 9');
      if (idx === 1) return mk(0, '69', null, 'four fifths: add the 13th and the 3rd');
      if (idx === 2) return mk(0, 'maj13', null, 'five fifths: the major seventh arrives');
      if (idx === 3) return mk(0, 'lydianstack', null, 'six fifths: lydian');
      return mk(7 * (idx - 3), 'lydianstack', 0, (names[idx - 4] || 'beyond') + ' lydian: the whole stack climbs another fifth over the pedal');
    };
    let idxs = [];
    if (L <= 4) idxs = [0, 1, 2, 3].slice(4 - L);
    else {
      const odd = L % 2 === 1, K = odd ? (L + 3) / 2 : (L + 2) / 2;
      for (let i = odd ? 1 : 0; i <= K; i++) idxs.push(i);
      for (let i = K - 1; i >= 3; i--) idxs.push(i);
    }
    return idxs.map((ix, i) => {
      const s = rung(ix);
      if (i > 0 && ix < idxs[i - 1]) s.cm = ix === 3 ? 'back down to plain lydian' : 'climbing back down a fifth';
      s.style = 'fifths'; s.fresh = true; s.top = Math.min(RANGE.upper[1], 65 + 2 * ix); s.topWeight = 1.2;
      return s;
    });
  }

  function genRandom(L, mk, rng, minor, spice, key) {
    const moves = [5, 7, 11, 2, 10, 1, 3, 4, 8, 9, 6];
    const weights = [4, 1.5, 2, 1.5, 1.5, 0.8, 1, 1, 1, 1, 0.2 + spice];
    const table = DIATONIC[minor ? 'minor' : 'major'];
    const degs = [0];
    for (let i = 1; i < L; i++) {
      const left = L - 1 - i;
      if (left === 0) degs.push(0);
      else if (left === 1 && L >= 3) degs.push(pickWeighted([7, 1, 5, 10], [4, 1 + 2 * spice, 1.5, 1 + spice], rng));
      else degs.push(mod12(degs[i - 1] + pickWeighted(moves, weights, rng)));
    }
    if (L < 3) degs[0] = L === 2 ? 7 : 0;
    // colour every root by what it does next: falling fifth = dominant or ii, falling semitone = tritone sub
    return degs.map((deg, i) => {
      const left = L - 1 - i;
      if (left === 0) return mk(0, minor ? 'endm' : 'end', null, 'home');
      const m = mod12(degs[i + 1] - deg), wild = rng() < 0.1 + 0.3 * spice;
      const nextMinor = table[degs[i + 1]] ? /^(ii|iii|vi|i|ivm|hdim)$/.test(table[degs[i + 1]]) : false;
      if (m === 5 && (!table[deg] || rng() < 0.5 || deg === 7)) return mk(deg, nextMinor ? 'Vmin' : 'Vmaj', null, left === 1 ? 'cadence' : 'dominant of the next chord');
      if (m === 11 && rng() < 0.7) return mk(deg, 'tt', null, 'tritone substitute, sliding down');
      if (m === 0) return mk(deg, 'Vsus', null, 'suspension');
      if (table[deg] && !wild) return mk(deg, table[deg], null, 'in the key');
      if (wild) { const c = randomChord({ root: key.tonic + deg, spice, rng }); return { chord: c, cm: 'wild card', b: 4 }; }
      return mk(deg, rng() < 0.6 ? 'bVI' : 'vi', null, 'borrowed colour');
    });
  }

  const COMMA = 1200 * Math.log2(81 / 80);
  function genMicro(L, mk, rng, minor) {
    const T = minor ? 'i' : 'I', IVc = minor ? 'ivm' : 'IV', V = minor ? 'Vmin' : 'Vsus';
    const withCents = (s, c, cm) => { s.chord.cents = Math.round(c * 10) / 10; if (cm) s.cm = cm; return s; };
    if (L >= 5 && rng() < 0.5) { // comma pump: I vi ii V in pure intervals sinks by 21.5 cents per lap
      const out = [];
      let drift = 0;
      for (let i = 0; i < L; i++) {
        const ph = i % 4;
        if (i === L - 1) { out.push(withCents(mk(0, minor ? 'endm' : 'end'), drift, 'home again — but ' + Math.abs(Math.round(drift)) + '¢ lower than we started: the comma pump')); break; }
        if (ph === 0) out.push(withCents(mk(0, T), drift, i ? 'the tonic has sunk a syntonic comma' : 'pure-tuned tonic'));
        else if (ph === 1) out.push(withCents(mk(minor ? 8 : 9, minor ? 'bVI' : 'vi'), drift, 'common tones held pure'));
        else if (ph === 2) { drift -= COMMA; out.push(withCents(mk(minor ? 5 : 2, minor ? 'ivm' : 'ii'), drift, 'tuning this fifth pure drags everything down 21.5¢')); }
        else out.push(withCents(mk(7, V), drift, 'dominant, a comma low'));
      }
      return out;
    }
    // quarter-tone lift: establish the key, slide between the cracks, arrive a quarter-tone higher
    const ramp = L >= 6 ? 2 : (L >= 3 ? 1 : 0);
    const arriveN = Math.min(4, Math.max(1, Math.floor((L - ramp) / 2)));
    const a = L - ramp - arriveN;
    const loop = [[0, T], [minor ? 8 : 9, minor ? 'bVI' : 'vi'], [minor ? 5 : 2, minor ? 'ivm' : 'ii'], [7, V], [0, T], [5, IVc], [minor ? 3 : 4, minor ? 'bVI' : 'iii'], [minor ? 10 : 9, minor ? 'tt' : 'vi']];
    const out = [];
    for (let i = 0; i < a; i++) out.push(withCents(mk(loop[i % 8][0], loop[i % 8][1]), 0, i === 0 ? 'home, in ordinary tuning' : 'in the key'));
    const rampChords = [[8, 'bVI'], [10, 'Vsus']];
    for (let i = 0; i < ramp; i++) {
      const c = 50 * (i + 1) / (ramp + 1);
      out.push(withCents(mk(rampChords[ramp === 1 ? 1 : i][0], rampChords[ramp === 1 ? 1 : i][1]), c, 'sliding up between the keys: +' + Math.round(c) + '¢'));
    }
    const tail = [[5, IVc], [minor ? 5 : 2, minor ? 'ivm' : 'ii'], [7, V], [0, minor ? 'endm' : 'end']].slice(4 - arriveN);
    tail.forEach((c, i) => out.push(withCents(mk(c[0], c[1]), 50, i === tail.length - 1 ? 'home — a quarter-tone above where we began' : 'the new key: half-sharp')));
    return out;
  }

  // turn chord specs into finished steps with voice-led voicings attached
  function finishProgression(specs, o) {
    let prev = null;
    return specs.map((sp) => {
      const chord = sp.chord;
      const st = sp.style || o.voicingStyle || 'auto';
      let notes = sp.notes || voice(chord, { voices: o.voices, style: st, prev: sp.fresh ? null : prev, rng: o.rng, top: sp.top, topFixed: sp.topFixed,
        topWeight: sp.topWeight, spice: o.spice, range: o.range, variety: 0.3 });
      prev = notes.slice();
      if (chord.cents) notes = notes.map((n) => n + chord.cents / 100);
      return { chord, symbol: chordSymbol(chord), roman: sp.r || roman(chord, o.key), beats: sp.b || 4, notes, comment: sp.cm || '' };
    });
  }

  const FN_TENSION = { root: 0, fifth: 0.1, third: 0.15, seventh: 0.35 };
  const REL_TENSION = { 2: 0.45, 9: 0.5, 5: 0.55, 6: 0.7, 8: 0.8, 1: 0.9, 3: 0.9, 10: 0.4, 11: 0.4, 4: 0.2, 7: 0.1, 0: 0 };
  const ROOT_MOVE = { 5: 0, 11: 0.4, 7: 1.3, 10: 1.0, 2: 1.2, 1: 1.2, 9: 1.3, 8: 1.4, 3: 1.5, 4: 1.5, 6: 2.2, 0: 3.5 };
  // The one-note game: `count` chords that all carry the same note on top.
  function reharmonizeNote(midi, o) {
    o = o || {};
    const rng = o.rng || mulberry32(7), spice = clamp(o.spice == null ? 0.6 : o.spice, 0, 1);
    const count = clamp(Math.round(o.count || 8), 1, 32), voices = clamp(Math.round(o.voices || 6), 2, 9);
    const note = Math.round(midi), pc = mod12(note), microCents = Math.round((midi - note) * 100);
    const key = o.key != null ? keyOf(o.key) : { tonic: mod12(pc - 7), mode: 'major' };
    const ks = keyScale(key);
    const cands = [];
    for (let rootPc = 0; rootPc < 12; rootPc++) {
      const rel = mod12(pc - rootPc);
      for (const t of TYPE_LIST) {
        if (t.alias || !t.pcs.includes(rel) || t.spice > spice + 0.25) continue;
        if (t.voicing === 'cluster' && spice < 0.8) continue;
        const role = t.roles[t.pcs.indexOf(rel)];
        const fnT = role === 'tension' ? REL_TENSION[rel] : FN_TENSION[role];
        const out = t.pcs.filter((p) => !ks.includes((rootPc + p) % 12)).length / t.pcs.length;
        if (rel === 0 && t.pcs.includes(11)) continue;          // the root on top of a major seventh chord grinds against the seventh
        cands.push({ root: rootPc, type: t.id, t, rel, tension: 0.5 * t.spice + 0.3 * fnT + 0.25 * out });
      }
    }
    if (!cands.length) return [];
    const fam = key.mode === 'minor' ? 'minor' : 'major';
    let finals = cands.filter((c) => c.root === key.tonic && c.t.family === fam);
    if (!finals.length) finals = cands.filter((c) => ks.includes(c.root) && c.t.pcs.every((p) => ks.includes((c.root + p) % 12)));
    if (!finals.length) finals = cands;
    const wantFinal = 0.1 + 0.3 * spice;
    const final = finals.slice().sort((a, b) => Math.abs(a.tension - wantFinal) - Math.abs(b.tension - wantFinal))[0];
    const lo = 0.05 + 0.1 * spice, hi = 0.25 + 0.55 * spice;
    const target = (i) => {
      if (count === 1) return lo;
      const x = i / (count - 1);
      const shape = x < 0.7 ? Math.pow(x / 0.7, 1.2) : 1 - Math.pow((x - 0.7) / 0.3, 0.8) * 0.9;
      return lo + (hi - lo) * shape;
    };
    const trans = (p, c) => {
      const m = mod12(c.root - p.root);
      let cost = ROOT_MOVE[m];
      if (m === 0) { if (p.type === c.type) return 99; if (p.t.family === 'suspended' && c.t.family === 'dominant') cost = 0.6; }
      else if (p.type === c.type) cost += 0.5;
      if (p.t.family === 'dominant' && (m === 5 || m === 11)) cost -= 0.6;
      if (p.t.family === 'dominant' && c.t.family === 'dominant' && m !== 5 && m !== 11) cost += 0.6;
      return cost;
    };
    const n = cands.length;
    let cost = new Float64Array(n);
    const back = [];
    for (let k = 0; k < n; k++) cost[k] = 6 * Math.abs(cands[k].tension - target(0)) + rng() * 0.8 - (cands[k].root === key.tonic ? 1 : 0) + (count === 1 && cands[k] !== final ? 1e6 : 0);
    for (let i = 1; i < count; i++) {
      const next = new Float64Array(n), bp = new Int32Array(n);
      for (let k = 0; k < n; k++) {
        const c = cands[k];
        let best = Infinity, bi = 0;
        for (let j = 0; j < n; j++) { const v = cost[j] + trans(cands[j], c); if (v < best) { best = v; bi = j; } }
        next[k] = best + 6 * Math.abs(c.tension - target(i)) + rng() * 0.8 + (i === count - 1 && c !== final ? 1e6 : 0);
        bp[k] = bi;
      }
      back.push(bp); cost = next;
    }
    let k = 0;
    for (let j = 1; j < n; j++) if (cost[j] < cost[k]) k = j;
    const seq = [cands[k]];
    for (let i = back.length - 1; i >= 0; i--) { k = back[i][k]; seq.unshift(cands[k]); }
    const name = pcName(pc);
    const specs = seq.map((c) => {
      const chord = { root: c.root, type: c.type };
      if (microCents) chord.cents = microCents;
      return { chord, top: note, topFixed: true, cm: name + ' is the ' + degreeOf(chord, pc) + ' of ' + chordSymbol({ root: c.root, type: c.type }), b: 4 };
    });
    return finishProgression(specs, { voices, voicingStyle: o.voicingStyle || 'auto', rng, spice, key, range: o.range });
  }

  function generateProgression(o) {
    o = o || {};
    const info = PROGRESSION_STYLES.find((s) => s.id === o.style) || PROGRESSION_STYLES.find((s) => s.id === 'random');
    const key = keyOf(o.key), minor = key.mode === 'minor';
    const L = clamp(Math.round(o.length || 8), 1, 32), spice = clamp(o.spice == null ? 0.5 : o.spice, 0, 1);
    const voices = clamp(Math.round(o.voices || 6), 1, 9), rng = o.rng || mulberry32(1);
    const tonicColour = {}; // the home chord keeps one colour through a progression
    const mk = (deg, col, bassDeg, cm, b) => {
      let type;
      if (col === 'I' || col === 'i') type = tonicColour[col] || (tonicColour[col] = colour(col, spice, rng));
      else type = colour(col, spice, rng);
      const chord = { root: mod12(key.tonic + deg), type };
      if (bassDeg != null && mod12(bassDeg) !== mod12(deg)) chord.bass = mod12(key.tonic + bassDeg);
      return { chord, cm: cm || '', b: b || 4 };
    };
    let vs = o.voicingStyle && o.voicingStyle !== 'auto' ? o.voicingStyle : null;
    let specs, steps = null;
    switch (info.id) {
      case 'gospel': specs = genGospel(L, mk, rng, minor); vs = vs || (voices >= 5 ? 'gospel' : 'auto'); break;
      case 'neo-soul': specs = genNeoSoul(L, mk, rng, minor); break;
      case 'collier': specs = genCollier(L, mk, rng, minor, spice); vs = vs || (voices >= 6 ? 'collier' : 'auto'); break;
      case 'negative': specs = genNegative(L, mk, rng, minor, spice, key); break;
      case 'coltrane': specs = genColtrane(L, mk, rng, minor, spice, key); break;
      case 'planing': specs = genPlaning(L, { key, rng, spice, voices, minor, voicingStyle: vs, range: o.range }); break;
      case 'mediants': specs = genMediants(L, mk, rng, minor, spice); break;
      case 'lydian-ladder': specs = genLadder(L, mk); if (vs) specs.forEach((s) => { s.style = vs; }); break;
      case 'microtonal': specs = genMicro(L, mk, rng, minor); break;
      case 'one-note': {
        // a top note high enough for the whole choir to fit underneath: fifth, root, third or ninth of the key
        const hiTop = (o.range || RANGE).upper[1], loTop = Math.min(hiTop - 5, 64 + voices);
        const cands = [], w = [];
        [[7, 3], [0, 2], [minor ? 3 : 4, 2], [2, 1]].forEach((d) => {
          for (let m = loTop; m <= hiTop; m++) if (mod12(m - key.tonic) === d[0]) { cands.push(m); w.push(d[1] * Math.exp(-Math.pow((m - (loTop + 2)) / 4, 2))); }
        });
        const top = o.top != null ? Math.round(o.top) : pickWeighted(cands, w, rng);
        steps = reharmonizeNote(top, { count: L, spice: Math.max(spice, 0.3), key, rng, voices, voicingStyle: vs || 'auto', range: o.range });
        break;
      }
      default: specs = genRandom(L, mk, rng, minor, spice, key);
    }
    if (!steps) steps = finishProgression(specs, { voices, voicingStyle: vs || 'auto', rng, spice, key, range: o.range });
    return { style: info.id, name: info.name, description: info.description, key, steps };
  }

  HC.Theory = {
    NOTE_NAMES, RANGE, CHORD_TYPES, STYLES, SCALES, COLORS, PROGRESSION_STYLES,
    pcName, midiName, mulberry32, chordSymbol, parseChord, parseNote, chordPcs, chordTones, roleOf, degreeOf,
    voice, checkVoicing, lowLimitOk, justOffsets, scalePcs, scaleName, chordScale, keyName, negativeHarmony, reflectPc,
    identify, roman, transposeChord, sameChord, colour, randomChord, generateProgression, reharmonizeNote
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = HC.Theory;
})(typeof self !== 'undefined' ? self : globalThis);
