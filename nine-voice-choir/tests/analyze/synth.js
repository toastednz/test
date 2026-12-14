'use strict';
/*
 * Tiny deterministic synthesizer used to generate test material with known
 * beats, chords, key, tuning and melody.  No dependencies.
 *
 *   const { buildSong } = require('./synth');
 *   const song = buildSong({ sr: 44100, bpm: 100, progression: ['C:maj', 'A:min', 'F:maj', 'G:maj'], bars: 16 });
 *   song.pcm     Float32Array (mono)
 *   song.truth   { beats, downbeats, chords:[{start,end,root,quality}], melody:[{start,end,midi}] }
 */

const TWO_PI = Math.PI * 2;

const NOTE_PC = { C: 0, 'C#': 1, Db: 1, D: 2, 'D#': 3, Eb: 3, E: 4, F: 5, 'F#': 6, Gb: 6, G: 7, 'G#': 8, Ab: 8, A: 9, 'A#': 10, Bb: 10, B: 11 };

const QUALITY_PCS = {
  maj: [0, 4, 7],
  min: [0, 3, 7],
  dom7: [0, 4, 7, 10],
  maj7: [0, 4, 7, 11],
  min7: [0, 3, 7, 10],
  dim: [0, 3, 6],
  hdim: [0, 3, 6, 10],
  sus4: [0, 5, 7]
};

function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function mtof(m) { return 440 * Math.pow(2, (m - 69) / 12); }

function parseChord(sym) {
  const parts = String(sym).split(':');
  const root = NOTE_PC[parts[0]];
  if (root === undefined) throw new Error('bad chord root: ' + sym);
  const quality = parts[1] || 'maj';
  if (!QUALITY_PCS[quality]) throw new Error('bad chord quality: ' + sym);
  return { root, quality, pcs: QUALITY_PCS[quality].map((p) => (p + root) % 12) };
}

class Synth {
  constructor(sr, seconds, opts) {
    opts = opts || {};
    this.sr = sr;
    this.n = Math.max(0, Math.round(sr * seconds));
    this.buf = new Float32Array(this.n);
    this.ratio = Math.pow(2, (opts.detuneCents || 0) / 1200);
    this.rand = mulberry32(opts.seed || 12345);
  }

  /* One sinusoidal partial with attack / exponential decay / release envelope. */
  partial(freq, amp, t0, dur, env) {
    const sr = this.sr;
    freq *= this.ratio;
    if (!(freq > 0) || freq > 0.45 * sr || !(amp > 0)) return;
    env = env || {};
    const attack = Math.max(1, Math.round((env.attack === undefined ? 0.01 : env.attack) * sr));
    const release = Math.max(1, Math.round((env.release === undefined ? 0.03 : env.release) * sr));
    const decayTau = env.decay ? env.decay * sr : 0;
    const start = Math.round(t0 * sr);
    const len = Math.round(dur * sr);
    const end = Math.min(this.n, start + len);
    const w = TWO_PI * freq / sr;
    const cw = Math.cos(w), sw = Math.sin(w);
    const ph = env.phase === undefined ? this.rand() * TWO_PI : env.phase;
    let c = Math.cos(ph), s = Math.sin(ph);
    const buf = this.buf;
    const decayMul = decayTau > 0 ? Math.exp(-1 / decayTau) : 1;
    let dec = 1;
    for (let i = Math.max(0, start), k = Math.max(0, -start); i < end; i++, k++) {
      let e = 1;
      if (k < attack) e = k / attack;
      const rem = len - k;
      if (rem < release) e *= rem / release;
      buf[i] += amp * e * dec * s;
      const nc = c * cw - s * sw;
      s = s * cw + c * sw;
      c = nc;
      dec *= decayMul;
    }
  }

  /* Additive tone: `harmonics` partials with 1/h^rolloff amplitudes and optional detuned unison voices. */
  tone(midi, t0, dur, opts) {
    opts = opts || {};
    const harmonics = opts.harmonics || 6;
    const rolloff = opts.rolloff === undefined ? 1 : opts.rolloff;
    const amp = opts.amp === undefined ? 0.1 : opts.amp;
    const detunes = opts.detune || [0];
    const f0 = mtof(midi);
    for (let d = 0; d < detunes.length; d++) {
      const f = f0 * Math.pow(2, detunes[d] / 1200);
      for (let h = 1; h <= harmonics; h++) {
        this.partial(f * h, amp / detunes.length / Math.pow(h, rolloff), t0, dur, opts);
      }
    }
  }

  noiseBurst(t0, dur, amp, highpass) {
    const sr = this.sr;
    const start = Math.round(t0 * sr), len = Math.round(dur * sr);
    const end = Math.min(this.n, start + len);
    let prev = 0;
    const tau = dur * sr / 4;
    for (let i = Math.max(0, start), k = Math.max(0, -start); i < end; i++, k++) {
      const x = this.rand() * 2 - 1;
      const y = highpass ? (x - prev) * 0.5 : x;
      prev = x;
      this.buf[i] += amp * y * Math.exp(-k / tau);
    }
  }

  kick(t0, amp) {
    const sr = this.sr;
    amp = amp === undefined ? 0.6 : amp;
    const start = Math.round(t0 * sr), len = Math.round(0.18 * sr);
    const end = Math.min(this.n, start + len);
    let phase = 0;
    for (let i = Math.max(0, start), k = Math.max(0, -start); i < end; i++, k++) {
      const t = k / sr;
      const f = 48 + 110 * Math.exp(-t / 0.025);
      phase += TWO_PI * f / sr;
      this.buf[i] += amp * Math.sin(phase) * Math.exp(-t / 0.06) * Math.min(1, k / 20);
    }
  }

  snare(t0, amp) {
    amp = amp === undefined ? 0.35 : amp;
    this.noiseBurst(t0, 0.12, amp, false);
    this.partial(190 / this.ratio, amp * 0.5, t0, 0.08, { attack: 0.001, release: 0.02, decay: 0.03 });
  }

  hat(t0, amp) {
    this.noiseBurst(t0, 0.04, amp === undefined ? 0.15 : amp, true);
  }
}

/* Spread chord pitch classes into a mid-register voicing (MIDI 55..66) plus the root an octave below. */
function voiceChord(chord) {
  const notes = [48 + chord.root];
  for (const pc of chord.pcs) {
    let m = 55 + ((pc - 55 % 12) + 12) % 12;
    notes.push(m);
  }
  return notes;
}

/*
 * spec:
 *   sr, bpm, beatsPerBar (4), bars (total), progression: ['C:maj', ...] one chord per bar
 *     (or per `chordBeats` beats), drums (true), bass (true), pad (true),
 *   melody: 'saw' | 'sine' | false, scale: [pcs] used for melody passing tones,
 *   detuneCents, leadIn (s of silence before bar 1), tail (s), seed, padAttack (s)
 */
function buildSong(spec) {
  const sr = spec.sr || 44100;
  const bpm = spec.bpm;
  const bpb = spec.beatsPerBar || 4;
  const beat = 60 / bpm;
  const chordBeats = spec.chordBeats || bpb;
  const totalBeats = spec.bars * bpb;
  const leadIn = spec.leadIn || 0;
  const tail = spec.tail === undefined ? 0.5 : spec.tail;
  const seconds = leadIn + totalBeats * beat + tail;
  const synth = new Synth(sr, seconds, { detuneCents: spec.detuneCents || 0, seed: spec.seed || 7 });
  const prog = spec.progression.map(parseChord);
  const truth = { beats: [], downbeats: [], chords: [], melody: [], bpm, duration: seconds };

  for (let b = 0; b < totalBeats; b++) {
    const t = leadIn + b * beat;
    truth.beats.push(t);
    if (b % bpb === 0) truth.downbeats.push(t);
  }

  const drums = spec.drums !== false;
  const bass = spec.bass !== false;
  const pad = spec.pad !== false;
  const melody = spec.melody === undefined ? 'saw' : spec.melody;
  const padAttack = spec.padAttack === undefined ? 0.02 : spec.padAttack;
  const rand = mulberry32((spec.seed || 7) * 7919 + 1);

  // --- harmony ---
  const nChords = Math.ceil(totalBeats / chordBeats);
  for (let c = 0; c < nChords; c++) {
    const chord = prog[c % prog.length];
    const t0 = leadIn + c * chordBeats * beat;
    const dur = Math.min(chordBeats, totalBeats - c * chordBeats) * beat;
    const last = truth.chords[truth.chords.length - 1];
    if (last && last.root === chord.root && last.quality === chord.quality) last.end = t0 + dur;
    else truth.chords.push({ start: t0, end: t0 + dur, root: chord.root, quality: chord.quality });
    if (pad) {
      for (const m of voiceChord(chord)) {
        synth.tone(m, t0, dur, { harmonics: 6, rolloff: 1.1, amp: spec.padAmp || 0.07, detune: [-4, 4], attack: padAttack, release: Math.min(0.08, dur / 4) });
      }
    }
    if (bass) {
      // root on beat 1 and 3 (or every beat for odd meters), an octave-ish below the pad
      const bm = 36 + ((chord.root - 36 % 12) + 12) % 12; // MIDI 36..47
      const hits = bpb === 4 ? [0, 2] : [0];
      for (let b = 0; b * 1 < chordBeats; b += bpb) {
        for (const h of hits) {
          if (b + h >= chordBeats) continue;
          const len = (bpb === 4 ? 2 : bpb) * beat * 0.92;
          synth.tone(bm, t0 + (b + h) * beat, len, { harmonics: 5, rolloff: 1.0, amp: spec.bassAmp || 0.16, attack: 0.005, release: 0.04, decay: 1.2 });
        }
      }
    }
  }

  // --- drums ---
  if (drums) {
    for (let b = 0; b < totalBeats; b++) {
      const t = leadIn + b * beat;
      const pos = b % bpb;
      if (bpb === 4) {
        if (pos === 0 || pos === 2) synth.kick(t, pos === 0 ? 0.6 : 0.5);
        if (pos === 1 || pos === 3) synth.snare(t, 0.3);
      } else {
        if (pos === 0) synth.kick(t, 0.6);
        else synth.snare(t, 0.2);
      }
      synth.hat(t, 0.12);
      synth.hat(t + beat / 2, 0.07);
    }
  }

  // --- melody: chord tones on strong beats, scale passing tones in between ---
  if (melody) {
    const scale = spec.scale || [0, 2, 4, 5, 7, 9, 11];
    const inScale = (m) => scale.indexOf(((m % 12) + 12) % 12) >= 0;
    let prev = 72;
    for (let c = 0; c < nChords; c++) {
      const chord = prog[c % prog.length];
      const t0 = leadIn + c * chordBeats * beat;
      const nb = Math.min(chordBeats, totalBeats - c * chordBeats);
      let b = 0;
      while (b < nb) {
        // rhythm: mostly quarter notes, some half notes and eighth-note pairs
        const r = rand();
        let len = r < 0.25 ? 2 : (r < 0.55 ? 0.5 : 1);
        if (b + len > nb) len = nb - b;
        const strong = Math.abs(b - Math.round(b)) < 1e-6 && (Math.round(b) % 2 === 0);
        // candidate pitches near the previous note
        let best = prev, bestCost = Infinity;
        for (let m = 67; m <= 84; m++) {
          const pc = m % 12;
          const isChordTone = chord.pcs.indexOf(pc) >= 0;
          if (strong ? !isChordTone : !(isChordTone || inScale(m))) continue;
          const cost = Math.abs(m - prev - (rand() * 8 - 4)) + (m === prev ? 2.5 : 0);
          if (cost < bestCost) { bestCost = cost; best = m; }
        }
        const ts = t0 + b * beat, te = ts + len * beat * 0.9;
        if (rand() > 0.12) {
          if (melody === 'sine') {
            synth.tone(best, ts, te - ts, { harmonics: 1, amp: spec.melodyAmp || 0.3, attack: 0.01, release: 0.03 });
          } else {
            synth.tone(best, ts, te - ts, { harmonics: 10, rolloff: 1.0, amp: spec.melodyAmp || 0.22, attack: 0.01, release: 0.03 });
          }
          truth.melody.push({ start: ts, end: te, midi: best });
          prev = best;
        }
        b += len;
      }
    }
  }

  // normalise to a sane peak (leave a little headroom)
  let peak = 0;
  for (let i = 0; i < synth.n; i++) { const a = Math.abs(synth.buf[i]); if (a > peak) peak = a; }
  if (peak > 0) {
    const g = (spec.peak || 0.8) / peak;
    for (let i = 0; i < synth.n; i++) synth.buf[i] *= g;
  }
  return { pcm: synth.buf, sr, truth };
}

/* Tone with vibrato / pitch glide (per-sample phase accumulation; slower than Synth.tone). */
function vibratoTone(synth, midi, t0, dur, opts) {
  opts = opts || {};
  const sr = synth.sr;
  const harmonics = opts.harmonics || 10;
  const amp = opts.amp === undefined ? 0.2 : opts.amp;
  const rate = opts.rate || 5.5, depth = (opts.depthCents === undefined ? 35 : opts.depthCents) / 1200;
  const glideFrom = opts.glideFrom === undefined ? midi : opts.glideFrom;
  const glideTime = opts.glideTime || 0.06;
  const start = Math.round(t0 * sr), len = Math.round(dur * sr), end = Math.min(synth.n, start + len);
  const attack = Math.max(1, Math.round(0.015 * sr)), release = Math.max(1, Math.round(0.04 * sr));
  // crude vowel-like spectral envelope: two formant bumps
  const f1 = opts.formant1 || 700, f2 = opts.formant2 || 1800;
  const hAmp = new Float64Array(harmonics + 1);
  const f0 = mtof(midi) * synth.ratio;
  for (let h = 1; h <= harmonics; h++) {
    const f = f0 * h;
    const bump = Math.exp(-0.5 * Math.pow((f - f1) / 350, 2)) + 0.6 * Math.exp(-0.5 * Math.pow((f - f2) / 500, 2));
    hAmp[h] = f < 0.45 * sr ? (0.35 + bump) / h : 0;
  }
  let phase = synth.rand() * TWO_PI;
  const vibPhase = synth.rand() * TWO_PI;
  for (let i = Math.max(0, start), k = Math.max(0, -start); i < end; i++, k++) {
    const t = k / sr;
    const g = t < glideTime ? glideFrom + (midi - glideFrom) * (t / glideTime) : midi;
    const vibOn = Math.min(1, t / 0.25);           // vibrato fades in
    const m = g + 12 * depth * vibOn * Math.sin(TWO_PI * rate * t + vibPhase);
    phase += TWO_PI * mtof(m) * synth.ratio / sr;
    let e = 1;
    if (k < attack) e = k / attack;
    if (len - k < release) e *= (len - k) / release;
    let v = 0;
    for (let h = 1; h <= harmonics; h++) v += hAmp[h] * Math.sin(h * phase);
    synth.buf[i] += amp * e * v;
  }
}

/*
 * A busier, more band-like arrangement for stress tests: drum kit with 16th hats and
 * syncopated kicks, moving bass line, decaying piano-style chord stabs in rotating inversions,
 * a quiet pad, a vibrato lead, noise floor, a short echo, optional tempo drift and clipping.
 *
 * spec: sr, bpm, bars, progression (one chord per `chordBeats` beats, default 4), scale,
 *       drift (fractional tempo wobble, e.g. 0.02), swing (0..0.33), noise, clip, lead (true),
 *       detuneCents, leadIn, tail, seed
 */
function buildBand(spec) {
  const sr = spec.sr || 44100;
  const bpb = 4;
  const chordBeats = spec.chordBeats || 4;
  const totalBeats = spec.bars * bpb;
  const leadIn = spec.leadIn || 0;
  const tail = spec.tail === undefined ? 1 : spec.tail;
  const drift = spec.drift || 0;
  const swing = spec.swing || 0;
  const rand = mulberry32((spec.seed || 3) * 2654435761 + 17);
  // beat times with a slow tempo wobble
  const beatTimes = new Float64Array(totalBeats + 2);
  let t = leadIn;
  for (let b = 0; b < beatTimes.length; b++) {
    beatTimes[b] = t;
    const bpm = spec.bpm * (1 + drift * Math.sin(TWO_PI * b / 37) + 0.5 * drift * Math.sin(TWO_PI * b / 11 + 1));
    t += 60 / bpm;
  }
  const tAt = (pos) => {                            // position in beats (may be fractional)
    const i = Math.max(0, Math.min(beatTimes.length - 2, Math.floor(pos)));
    let f = pos - i;
    if (swing > 0) {                                // delay the off-beat eighth
      const e = f * 2, ei = Math.floor(e + 1e-9), ef = e - ei;
      if (ei === 1) f = 0.5 + swing + ef * (0.5 - swing);
      else f = ef * (0.5 + swing);
    }
    return beatTimes[i] + f * (beatTimes[i + 1] - beatTimes[i]);
  };
  const seconds = beatTimes[totalBeats] + tail;
  const synth = new Synth(sr, seconds, { detuneCents: spec.detuneCents || 0, seed: spec.seed || 3 });
  const prog = spec.progression.map(parseChord);
  const scale = spec.scale || [0, 2, 4, 5, 7, 9, 11];
  const truth = { beats: [], downbeats: [], chords: [], melody: [], bpm: spec.bpm, duration: seconds };
  for (let b = 0; b < totalBeats; b++) {
    truth.beats.push(beatTimes[b]);
    if (b % bpb === 0) truth.downbeats.push(beatTimes[b]);
  }

  const nChords = Math.ceil(totalBeats / chordBeats);
  let prevLead = 70;
  for (let c = 0; c < nChords; c++) {
    const chord = prog[c % prog.length];
    const nextChord = prog[(c + 1) % prog.length];
    const b0 = c * chordBeats;
    const nb = Math.min(chordBeats, totalBeats - b0);
    const t0 = tAt(b0), t1 = tAt(b0 + nb);
    const last = truth.chords[truth.chords.length - 1];
    if (last && last.root === chord.root && last.quality === chord.quality) last.end = t1;
    else truth.chords.push({ start: t0, end: t1, root: chord.root, quality: chord.quality });

    // quiet pad
    for (const m of voiceChord(chord)) {
      synth.tone(m + 12, t0, t1 - t0, { harmonics: 4, rolloff: 1.3, amp: 0.02, detune: [-5, 5], attack: 0.08, release: 0.1 });
    }
    // piano-style stabs, rotating inversion, syncopated rhythm
    const stabPos = [0, 1.5, 2.5, 3.5].filter((p) => p < nb);
    const inv = c % chord.pcs.length;
    for (const p of stabPos) {
      if (p > 0 && rand() < 0.2) continue;
      const ts = tAt(b0 + p);
      const notes = [];
      for (let k = 0; k < chord.pcs.length; k++) {
        const pc = chord.pcs[(k + inv) % chord.pcs.length];
        let m = 52 + ((pc - 52 % 12) + 12) % 12;       // MIDI 52..63
        if (k > 0 && m < notes[k - 1]) m += 12;
        notes.push(m);
      }
      for (const m of notes) {
        synth.tone(m, ts, Math.min(0.9, t1 - ts), { harmonics: 7, rolloff: 1.4, amp: 0.075 * (p === 0 ? 1 : 0.8), attack: 0.004, release: 0.05, decay: 0.45 });
      }
    }
    // bass: root, fifth / octave, approach note into the next chord
    const root = 36 + ((chord.root - 36 % 12) + 12) % 12;
    const fifth = root + ((chord.pcs.indexOf((chord.root + 7) % 12) >= 0) ? 7 : 6);
    const nextRoot = 36 + ((nextChord.root - 36 % 12) + 12) % 12;
    const line = [[0, root, 1.4], [1.5, root, 0.45], [2, rand() < 0.5 ? fifth : root + 12, 1.0], [3, root, 0.45], [3.5, nextRoot + (rand() < 0.5 ? -1 : 2), 0.45]];
    for (const [p, m, len] of line) {
      if (p >= nb) continue;
      const ts = tAt(b0 + p), te = Math.min(t1, tAt(b0 + p + len));
      synth.tone(m, ts, (te - ts) * 0.95, { harmonics: 6, rolloff: 1.0, amp: 0.17, attack: 0.004, release: 0.03, decay: 0.9 });
    }
    // drums
    for (let b = 0; b < nb; b++) {
      const pos = (b0 + b) % bpb;
      if (pos === 0) synth.kick(tAt(b0 + b), 0.62);
      if (pos === 2) synth.kick(tAt(b0 + b), 0.5);
      if (pos === 1 && rand() < 0.5) synth.kick(tAt(b0 + b + 0.5), 0.4);
      if (pos === 3 && rand() < 0.3) synth.kick(tAt(b0 + b + 0.75), 0.35);
      if (pos === 1 || pos === 3) synth.snare(tAt(b0 + b), 0.33);
      for (let q = 0; q < 4; q++) {
        if (q % 2 === 1 && rand() < 0.35) continue;
        synth.hat(tAt(b0 + b + q / 4), q === 0 ? 0.11 : (q === 2 ? 0.08 : 0.04));
      }
    }
    // lead with vibrato and small glides; rests between phrases
    if (spec.lead !== false) {
      let b = 0;
      const resting = (c % 4) === 3 && rand() < 0.6;
      while (b < nb && !resting) {
        const r = rand();
        let len = r < 0.3 ? 1.5 : (r < 0.6 ? 0.5 : 1);
        if (b + len > nb) len = nb - b;
        const strong = Math.abs(b - Math.round(b)) < 1e-6 && Math.round(b) % 2 === 0;
        let best = prevLead, bestCost = Infinity;
        for (let m = 64; m <= 81; m++) {
          const pc = m % 12;
          const isChordTone = chord.pcs.indexOf(pc) >= 0;
          if (strong ? !isChordTone : !(isChordTone || scale.indexOf(pc) >= 0)) continue;
          const cost = Math.abs(m - prevLead - (rand() * 6 - 3)) + (m === prevLead ? 2 : 0);
          if (cost < bestCost) { bestCost = cost; best = m; }
        }
        if (rand() > 0.15) {
          const ts = tAt(b0 + b), te = ts + (tAt(b0 + b + len) - ts) * 0.92;
          vibratoTone(synth, best, ts, te - ts, { amp: spec.leadAmp || 0.3, glideFrom: prevLead + (best - prevLead) * 0.7, depthCents: spec.vibratoCents === undefined ? 35 : spec.vibratoCents });
          truth.melody.push({ start: ts, end: te, midi: best });
          prevLead = best;
        }
        b += len;
      }
    }
  }

  const buf = synth.buf;
  // short echo (adds a little wash, like room reverb)
  const d1 = Math.round(0.031 * sr), d2 = Math.round(0.127 * sr);
  for (let i = d2; i < buf.length; i++) buf[i] += 0.18 * buf[i - d1] + 0.12 * buf[i - d2];
  // noise floor
  const noise = spec.noise === undefined ? 0.003 : spec.noise;
  if (noise > 0) for (let i = 0; i < buf.length; i++) buf[i] += noise * (synth.rand() * 2 - 1);
  let peak = 0;
  for (let i = 0; i < buf.length; i++) { const a = Math.abs(buf[i]); if (a > peak) peak = a; }
  const g = (spec.peak || 0.9) / (peak || 1);
  for (let i = 0; i < buf.length; i++) buf[i] *= g;
  if (spec.clip) {                                   // hard clip the loudest peaks
    const lim = spec.clip;
    for (let i = 0; i < buf.length; i++) buf[i] = Math.max(-lim, Math.min(lim, buf[i]));
  }
  return { pcm: buf, sr, truth };
}

module.exports = { Synth, buildSong, buildBand, vibratoTone, parseChord, mtof, mulberry32, QUALITY_PCS, NOTE_PC };
