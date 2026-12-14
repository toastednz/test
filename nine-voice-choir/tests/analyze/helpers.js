'use strict';
/* Shared helpers for the analyze-worker tests: loading the module, scoring against ground truth, a tiny test runner. */

const path = require('path');

const WORKER_PATH = path.join(__dirname, '..', '..', 'site', 'js', 'analyze-worker.js');
const { analyze } = require(WORKER_PATH);

const PC_NAMES = ['C', 'Db', 'D', 'Eb', 'E', 'F', 'Gb', 'G', 'Ab', 'A', 'Bb', 'B'];
const QUALITIES = ['maj', 'min', 'dom7', 'maj7', 'min7', 'dim', 'hdim', 'sus4', 'N'];

function chordName(c) {
  if (c.root < 0) return 'N';
  return PC_NAMES[c.root] + ':' + c.quality + (c.bass !== undefined && c.bass !== c.root ? '/' + PC_NAMES[c.bass] : '');
}

function keyName(k) { return PC_NAMES[k.tonic] + ' ' + k.mode; }

/* 'maj' family = major third, 'min' family = minor third, otherwise the quality itself. */
function family(q) {
  if (q === 'maj' || q === 'dom7' || q === 'maj7') return 'maj';
  if (q === 'min' || q === 'min7') return 'min';
  if (q === 'dim' || q === 'hdim') return 'dim';
  return q;
}

function chordAt(chords, t) {
  for (let i = 0; i < chords.length; i++) if (t >= chords[i].start && t < chords[i].end) return chords[i];
  return null;
}

/*
 * Fraction of ground-truth chord time (sampled every 20 ms) where the estimate agrees.
 * mode: 'root' (root only), 'family' (root + major/minor third), 'exact' (root + quality).
 */
function chordAccuracy(truth, est, mode) {
  let total = 0, good = 0;
  for (const seg of truth) {
    for (let t = seg.start + 0.01; t < seg.end; t += 0.02) {
      total++;
      const c = chordAt(est, t);
      if (!c || c.root !== seg.root) continue;
      if (mode === 'root') good++;
      else if (mode === 'family') { if (family(c.quality) === family(seg.quality)) good++; }
      else if (c.quality === seg.quality) good++;
    }
  }
  return total ? good / total : 0;
}

/* Beat tracking F-measure with a +-70 ms window, plus mean signed offset of the matched beats. */
function beatScore(truthBeats, estBeats, tol) {
  tol = tol || 0.07;
  let hits = 0, offset = 0;
  const used = new Uint8Array(estBeats.length);
  for (const t of truthBeats) {
    let best = -1, bd = tol;
    for (let i = 0; i < estBeats.length; i++) {
      const d = Math.abs(estBeats[i] - t);
      if (!used[i] && d <= bd) { bd = d; best = i; }
    }
    if (best >= 0) { used[best] = 1; hits++; offset += estBeats[best] - t; }
  }
  // only count estimated beats inside the annotated span as potential false positives
  const lo = truthBeats[0] - tol, hi = truthBeats[truthBeats.length - 1] + tol;
  let inSpan = 0;
  for (const b of estBeats) if (b >= lo && b <= hi) inSpan++;
  const recall = truthBeats.length ? hits / truthBeats.length : 0;
  const precision = inSpan ? hits / inSpan : 0;
  const f = precision + recall > 0 ? 2 * precision * recall / (precision + recall) : 0;
  return { f, precision, recall, meanOffset: hits ? offset / hits : 0 };
}

/* Fraction of estimated downbeats that fall on a true bar line (+-70 ms). */
function downbeatAccuracy(truthDownbeats, result, tol) {
  tol = tol || 0.07;
  const lo = truthDownbeats[0] - tol, hi = truthDownbeats[truthDownbeats.length - 1] + tol;
  let n = 0, good = 0;
  for (const i of result.downbeats) {
    const t = result.beats[i];
    if (t < lo || t > hi) continue;
    n++;
    if (truthDownbeats.some((d) => Math.abs(d - t) <= tol)) good++;
  }
  return n ? good / n : 0;
}

/*
 * Melody: fraction of ground-truth note time (10 ms steps) covered by an estimated note of
 * the same pitch ('raw'), or of the same pitch class ('chroma').  `falseTime` is the fraction
 * of estimated note time that does not match any true note pitch.
 */
function melodyScore(truth, est) {
  const noteAt = (notes, t) => {
    for (let i = 0; i < notes.length; i++) if (t >= notes[i].start && t < notes[i].end) return notes[i];
    return null;
  };
  let total = 0, raw = 0, chroma = 0;
  for (const n of truth) {
    for (let t = n.start + 0.005; t < n.end; t += 0.01) {
      total++;
      const e = noteAt(est, t);
      if (!e) continue;
      if (e.midi === n.midi) raw++;
      if ((e.midi - n.midi) % 12 === 0) chroma++;
    }
  }
  let estTotal = 0, estBad = 0;
  for (const e of est) {
    for (let t = e.start + 0.005; t < e.end; t += 0.01) {
      estTotal++;
      const n = noteAt(truth, t);
      if (!n || n.midi !== e.midi) estBad++;
    }
  }
  return { raw: total ? raw / total : 0, chroma: total ? chroma / total : 0, falseTime: estTotal ? estBad / estTotal : 0 };
}

/* Structural validation of a result object against the documented shape. Throws on violation. */
function assertWellFormed(r, label) {
  const fail = (msg) => { throw new Error((label ? label + ': ' : '') + msg); };
  const num = (v) => typeof v === 'number' && isFinite(v);
  if (!r || typeof r !== 'object') fail('result is not an object');
  if (!num(r.duration) || r.duration < 0) fail('bad duration');
  if (!num(r.sampleRate)) fail('bad sampleRate');
  if (!num(r.tempo) || r.tempo < 30 || r.tempo > 400) fail('bad tempo ' + r.tempo);
  if (!num(r.beatConfidence) || r.beatConfidence < 0 || r.beatConfidence > 1) fail('bad beatConfidence');
  if (!Array.isArray(r.beats)) fail('beats not an array');
  for (let i = 0; i < r.beats.length; i++) {
    if (!num(r.beats[i]) || r.beats[i] < 0 || r.beats[i] > r.duration + 1e-6) fail('beat out of range at ' + i + ': ' + r.beats[i]);
    if (i > 0 && !(r.beats[i] > r.beats[i - 1])) fail('beats not increasing at ' + i);
  }
  if (r.meter !== 3 && r.meter !== 4) fail('bad meter ' + r.meter);
  if (!Array.isArray(r.downbeats)) fail('downbeats not an array');
  for (let i = 0; i < r.downbeats.length; i++) {
    const d = r.downbeats[i];
    if (!Number.isInteger(d) || d < 0 || d >= r.beats.length) fail('bad downbeat index ' + d);
    if (i > 0 && d - r.downbeats[i - 1] !== r.meter) fail('downbeats not spaced by the meter');
  }
  if (!num(r.tuningCents) || r.tuningCents < -50 || r.tuningCents > 50) fail('bad tuningCents ' + r.tuningCents);
  if (!r.key || !Number.isInteger(r.key.tonic) || r.key.tonic < 0 || r.key.tonic > 11) fail('bad key tonic');
  if (r.key.mode !== 'major' && r.key.mode !== 'minor') fail('bad key mode');
  if (!num(r.key.confidence) || r.key.confidence < 0 || r.key.confidence > 1) fail('bad key confidence');
  if (!Array.isArray(r.chords)) fail('chords not an array');
  if (r.duration > 0) {
    if (!r.chords.length) fail('no chords');
    if (Math.abs(r.chords[0].start) > 1e-9) fail('chords do not start at 0');
    if (Math.abs(r.chords[r.chords.length - 1].end - r.duration) > 1e-6) fail('chords do not end at duration');
  }
  for (let i = 0; i < r.chords.length; i++) {
    const c = r.chords[i];
    if (!num(c.start) || !num(c.end) || !(c.end > c.start)) fail('bad chord times at ' + i);
    if (i > 0 && Math.abs(c.start - r.chords[i - 1].end) > 1e-6) fail('chords not contiguous at ' + i);
    if (QUALITIES.indexOf(c.quality) < 0) fail('bad chord quality ' + c.quality);
    if (c.quality === 'N') { if (c.root !== -1 || c.bass !== -1) fail('N chord must have root=-1,bass=-1'); }
    else {
      if (!Number.isInteger(c.root) || c.root < 0 || c.root > 11) fail('bad chord root');
      if (!Number.isInteger(c.bass) || c.bass < 0 || c.bass > 11) fail('bad chord bass');
    }
    if (!num(c.confidence) || c.confidence < 0 || c.confidence > 1) fail('bad chord confidence');
    if (i > 0) {
      const p = r.chords[i - 1];
      if (p.root === c.root && p.quality === c.quality && p.bass === c.bass) fail('identical consecutive chords not merged at ' + i);
    }
  }
  if (!Array.isArray(r.melody)) fail('melody not an array');
  for (let i = 0; i < r.melody.length; i++) {
    const m = r.melody[i];
    if (!num(m.start) || !num(m.end) || !(m.end > m.start) || m.start < 0 || m.end > r.duration + 1e-6) fail('bad melody note times at ' + i);
    if (!Number.isInteger(m.midi) || m.midi < 20 || m.midi > 110) fail('bad melody midi');
    if (!num(m.confidence) || m.confidence < 0 || m.confidence > 1) fail('bad melody confidence');
    if (i > 0 && m.start < r.melody[i - 1].end - 1e-6) fail('melody notes overlap at ' + i);
  }
  if (!Array.isArray(r.energy)) fail('energy not an array');
  let mx = 0;
  for (const e of r.energy) {
    if (!num(e.t) || !num(e.rms) || e.rms < 0 || e.rms > 1 + 1e-9) fail('bad energy entry');
    if (e.rms > mx) mx = e.rms;
  }
  if (r.energy.length && mx > 0 && Math.abs(mx - 1) > 1e-6) fail('energy not normalised to 1');
  if (!Array.isArray(r.sections)) fail('sections not an array');
  for (const s of r.sections) {
    if (!num(s.start) || !num(s.end) || !(s.end > s.start) || !num(s.level) || s.level < 0 || s.level > 1) fail('bad section');
  }
  // must survive structured clone / JSON without loss
  JSON.parse(JSON.stringify(r));
}

/* Minimal test runner: collects cases, prints PASS/FAIL, sets the exit code. */
const cases = [];
function test(name, fn) { cases.push({ name, fn }); }
function check(cond, msg) { if (!cond) throw new Error('assertion failed: ' + msg); }
function run(title) {
  let failed = 0;
  console.log('== ' + title);
  for (const c of cases.splice(0)) {
    const t0 = Date.now();
    try {
      c.fn();
      console.log('  PASS  ' + c.name + '  (' + (Date.now() - t0) + ' ms)');
    } catch (err) {
      failed++;
      console.log('  FAIL  ' + c.name + '\n        ' + (err && err.message ? err.message : err));
    }
  }
  if (failed) process.exitCode = 1;
  return failed;
}

function pct(x) { return (100 * x).toFixed(1) + '%'; }

module.exports = {
  analyze, WORKER_PATH, PC_NAMES, chordName, keyName, family, chordAccuracy, beatScore, downbeatAccuracy,
  melodyScore, assertWellFormed, test, check, run, pct
};
