/* arranger.js — writes sung harmony parts for an analysed song.
 * Takes beats / key / chords / melody / energy from the analysis worker and
 * returns note events for 3..9 voices in a jazz-gospel vocal-arranging style:
 * enriched and reharmonised chords, voice-led voicings, and a texture
 * (pads, rhythmic pushes, bell-tone pyramids, glissandi) that follows the song.
 * Classic script: attaches to HC.Arranger and to module.exports. Needs HC.Theory.
 */
(function (root) {
  'use strict';
  const HC = root.HC = root.HC || {};
  let T = HC.Theory;
  if (!T && typeof require === 'function') T = require('./theory.js');

  const mod12 = (n) => ((Math.round(n) % 12) + 12) % 12;
  const clamp = (x, lo, hi) => (x < lo ? lo : x > hi ? hi : x);
  const isNum = (x) => typeof x === 'number' && isFinite(x);
  const QUAL = { maj: 'maj', min: 'min', dom7: '7', maj7: 'maj7', min7: 'm7', dim: 'dim', hdim: 'm7b5', sus4: 'sus4' };
  const QUAL_ALIAS = { '7': 'dom7', m: 'min', m7: 'min7', M7: 'maj7', major: 'maj', minor: 'min', dom: 'dom7', sus: 'sus4', m7b5: 'hdim', dim7: 'dim', '': 'maj' };
  // pitch classes a detected quality guarantees (relative to the root)
  const QUAL_PCS = { maj: [0, 4, 7], min: [0, 3, 7], dom7: [0, 4, 7, 10], maj7: [0, 4, 7, 11], min7: [0, 3, 7, 10], dim: [0, 3, 6], hdim: [0, 3, 6, 10], sus4: [0, 5, 7] };
  const QUAL_CORE = { maj: [0, 4], min: [0, 3], dom7: [0, 4, 10], maj7: [0, 4, 11], min7: [0, 3, 10], dim: [0, 3, 6], hdim: [0, 3, 6, 10], sus4: [0, 5] };
  const MIN_LEN = 0.08, SILENCE = 0.05;

  // ------------------------------------------------------------ preparation
  function prepare(analysis) {
    const A = analysis && typeof analysis === 'object' ? analysis : {};
    const chords = (Array.isArray(A.chords) ? A.chords : []).map((c) => {
      if (!c || !isNum(c.start) || !isNum(c.end) || !(c.end > c.start) || !isNum(c.root)) return null;
      const q = QUAL[c.quality] ? c.quality : QUAL_ALIAS[c.quality];
      if (!q) return null;
      const rootPc = mod12(c.root);
      return { start: Math.max(0, c.start), end: c.end, root: rootPc, quality: q, bass: isNum(c.bass) && mod12(c.bass) !== rootPc ? mod12(c.bass) : null, conf: isNum(c.confidence) ? c.confidence : 0.6 };
    }).filter(Boolean).sort((a, b) => a.start - b.start);
    const melody = (Array.isArray(A.melody) ? A.melody : []).filter((m) => m && isNum(m.start) && isNum(m.end) && m.end > m.start && isNum(m.midi) && m.midi > 20 && m.midi < 110 && (!isNum(m.confidence) || m.confidence >= 0.3))
      .map((m) => ({ start: m.start, end: m.end, midi: m.midi })).sort((a, b) => a.start - b.start);
    const energy = (Array.isArray(A.energy) ? A.energy : []).filter((e) => e && isNum(e.t) && isNum(e.rms)).map((e) => ({ t: e.t, rms: Math.max(0, e.rms) })).sort((a, b) => a.t - b.t);
    let beats = (Array.isArray(A.beats) ? A.beats : []).filter((b) => isNum(b) && b >= 0).slice().sort((a, b) => a - b);
    beats = beats.filter((b, i) => i === 0 || b - beats[i - 1] > 0.05);
    let duration = isNum(A.duration) && A.duration > 0 ? A.duration : 0;
    const lastOf = (arr, f) => (arr.length ? f(arr[arr.length - 1]) : 0);
    if (!duration) duration = Math.max(lastOf(chords, (c) => c.end), lastOf(melody, (m) => m.end), lastOf(energy, (e) => e.t), lastOf(beats, (b) => b));
    chords.forEach((c) => { c.end = Math.min(c.end, duration); });

    let tempo = isNum(A.tempo) && A.tempo >= 30 && A.tempo <= 300 ? A.tempo : 0;
    let ibi;
    if (beats.length >= 2) {
      const d = []; for (let i = 1; i < beats.length; i++) d.push(beats[i] - beats[i - 1]);
      d.sort((a, b) => a - b); ibi = d[Math.floor(d.length / 2)];
      if (!tempo) tempo = clamp(60 / ibi, 30, 300);
    } else { if (!tempo) tempo = 100; ibi = 60 / tempo; beats = beats.length ? [beats[0]] : [0]; }
    ibi = clamp(ibi, 0.15, 2.5);
    let pre = 0;
    while (beats[0] - ibi >= -1e-6 && pre < 4000) { beats.unshift(beats[0] - ibi); pre++; }
    while (beats[beats.length - 1] < duration + ibi && beats.length < 20000) beats.push(beats[beats.length - 1] + ibi);
    const meter = isNum(A.meter) && A.meter >= 2 && A.meter <= 12 ? Math.round(A.meter) : 4;
    const nb = beats.length;
    let downs = (Array.isArray(A.downbeats) ? A.downbeats : []).filter((i) => isNum(i) && i >= 0).map((i) => Math.round(i) + pre).filter((i) => i < nb).sort((a, b) => a - b);
    if (!downs.length) downs = [pre];
    const isDown = new Array(nb).fill(false), inBar = new Array(nb).fill(0), barOf = new Array(nb).fill(0);
    downs.forEach((i) => { isDown[i] = true; });
    for (let i = downs[0] - meter; i >= 0; i -= meter) isDown[i] = true;
    for (let i = downs[downs.length - 1] + meter; i < nb; i += meter) isDown[i] = true;
    let bar = 0, pos = (((0 - downs[0]) % meter) + meter) % meter;
    for (let i = 0; i < nb; i++) {
      if (isDown[i]) { if (i > 0) bar++; pos = 0; } else if (i > 0) pos++;
      inBar[i] = pos; barOf[i] = bar;
    }
    // energy, normalised to the loud passages of this recording
    let ref = 0;
    if (energy.length) { const s = energy.map((e) => e.rms).sort((a, b) => a - b); ref = s[Math.min(s.length - 1, Math.floor(s.length * 0.95))]; }
    const energyAt = (t) => {
      if (!energy.length) return 0.6;
      if (ref <= 0) return 0;
      let lo = 0, hi = energy.length - 1;
      if (t <= energy[0].t) return Math.min(1, energy[0].rms / ref);
      if (t >= energy[hi].t) return Math.min(1, energy[hi].rms / ref);
      while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (energy[mid].t <= t) lo = mid; else hi = mid; }
      const f = (t - energy[lo].t) / Math.max(1e-9, energy[hi].t - energy[lo].t);
      return Math.min(1, (energy[lo].rms + (energy[hi].rms - energy[lo].rms) * f) / ref);
    };
    const energyMean = (t0, t1) => { let s = 0; for (let k = 0; k < 5; k++) s += energyAt(t0 + (t1 - t0) * (k + 0.5) / 5); return s / 5; };

    // key: trust the analysis, otherwise guess from the chords
    let key = null;
    if (A.key && isNum(A.key.tonic)) key = { tonic: mod12(A.key.tonic), mode: /min/i.test(String(A.key.mode || '')) ? 'minor' : 'major', confidence: isNum(A.key.confidence) ? A.key.confidence : 0.5 };
    else if (chords.length) {
      let best = null;
      for (let tonic = 0; tonic < 12; tonic++) for (const mode of ['major', 'minor']) {
        const sc = T.scalePcs(tonic, mode);
        let s = 0;
        chords.forEach((c) => {
          const w = c.end - c.start, pcs = QUAL_PCS[c.quality].map((p) => (c.root + p) % 12);
          s += w * pcs.filter((p) => sc.includes(p)).length / pcs.length;
          if (c.root === tonic && ((mode === 'major') === (c.quality === 'maj' || c.quality === 'maj7'))) s += 0.5 * w;
        });
        if (!best || s > best.s) best = { tonic, mode, s };
      }
      key = { tonic: best.tonic, mode: best.mode, confidence: 0.3 };
    }
    const tuning = isNum(A.tuningCents) ? clamp(A.tuningCents, -50, 50) / 100 : 0;
    const timeAt = (p) => {
      if (p <= 0) return beats[0] + p * ibi;
      if (p >= nb - 1) return beats[nb - 1] + (p - (nb - 1)) * ibi;
      const i = Math.floor(p);
      return beats[i] + (beats[i + 1] - beats[i]) * (p - i);
    };
    // sections: given boundaries, else eight-bar blocks
    let bounds = (Array.isArray(A.sections) ? A.sections : []).filter((s) => s && isNum(s.start) && isNum(s.end) && s.end > s.start).map((s) => s.start).sort((a, b) => a - b);
    if (!bounds.length) for (let i = 0; i < nb; i++) if (isDown[i] && barOf[i] % 8 === 0) bounds.push(beats[i]);
    if (!bounds.length || bounds[0] > 0.5) bounds.unshift(0);
    const sections = bounds.map((s, i) => {
      const e = i + 1 < bounds.length ? bounds[i + 1] : duration;
      return { start: s, end: e, level: energyMean(s, Math.max(s + 0.01, e)) };
    }).filter((s) => s.end > s.start);
    const sectionAt = (t) => { let k = 0; for (let i = 0; i < sections.length; i++) if (sections[i].start <= t + 1e-6) k = i; return k; };
    return { duration, tempo, ibi, beats, nb, meter, isDown, inBar, barOf, chords, melody, energy, energyAt, energyMean, key, tuning, timeAt, sections, sectionAt };
  }

  // one label per beat, then merged into segments with blips removed
  function segmentChords(P) {
    const { beats, nb, chords, duration } = P;
    const lab = [];
    let ci = 0;
    for (let i = 0; i < nb - 1; i++) {
      const t0 = beats[i], t1 = beats[i + 1];
      if (t0 >= duration - 1e-6) break;
      while (ci < chords.length && chords[ci].end <= t0) ci++;
      let best = null, bestOv = 0;
      for (let k = ci; k < chords.length && chords[k].start < t1; k++) {
        const ov = Math.min(t1, chords[k].end) - Math.max(t0, chords[k].start);
        if (ov > bestOv && chords[k].conf >= 0.2) { bestOv = ov; best = chords[k]; }
      }
      lab.push(best && bestOv >= 0.4 * (t1 - t0) ? best : null);
    }
    const same = (a, b) => (a === b) || (!!a && !!b && a.root === b.root && a.quality === b.quality && a.bass === b.bass);
    let runs = [];
    lab.forEach((c, i) => {
      const last = runs[runs.length - 1];
      if (last && same(last.det, c)) { last.b1 = i + 1; if (c) last.conf = Math.max(last.conf, c.conf); }
      else runs.push({ b0: i, b1: i + 1, det: c, conf: c ? c.conf : 0 });
    });
    // absorb one-beat blips and one-beat holes into what came before
    for (let pass = 0; pass < 2; pass++) {
      const out = [];
      runs.forEach((r, i) => {
        const prev = out[out.length - 1], next = runs[i + 1];
        const len = r.b1 - r.b0;
        const blip = r.det ? (len === 1 && prev && prev.det && (r.conf < 0.45 || (next && same(prev.det, next.det) && r.conf < 0.7)) && !P.isDown[r.b0])
          : (len === 1 && prev && prev.det);
        if (blip) prev.b1 = r.b1;
        else if (prev && same(prev.det, r.det)) { prev.b1 = r.b1; prev.conf = Math.max(prev.conf, r.conf); }
        else out.push(r);
      });
      runs = out;
    }
    return runs;
  }

  // ---------------------------------------------------------- harmonic plan
  function strongMelody(P, t0, t1) { // pitch classes the tune leans on between t0 and t1
    const acc = new Array(12).fill(0);
    for (const m of P.melody) {
      if (m.end <= t0) continue; if (m.start >= t1) break;
      acc[mod12(m.midi)] += Math.min(t1, m.end) - Math.max(t0, m.start);
    }
    const need = Math.min((t1 - t0) * 0.3, P.ibi * 2), out = [];
    for (let pc = 0; pc < 12; pc++) if (acc[pc] >= need && acc[pc] > 0.05) out.push(pc);
    return out;
  }
  // the harmonic job a detected chord does in the key (index into Theory.COLORS)
  function functionOf(det, key, next) {
    const q = det.quality;
    if (q === 'dim') return 'dim'; if (q === 'hdim') return 'hdim'; if (q === 'sus4') return 'Vsus';
    const deg = key ? mod12(det.root - key.tonic) : -1, minor = !!key && key.mode === 'minor';
    const m = next ? mod12(next.root - det.root) : -1;
    const nextMinor = !!next && (next.quality === 'min' || next.quality === 'min7' || next.quality === 'hdim');
    if (q === 'dom7') {
      if (m === 5) return nextMinor ? 'Vmin' : 'Vmaj';
      if (m === 11) return 'tt';
      if (deg === 7) return minor ? 'Vmin' : 'Vmaj';
      return 'tt';
    }
    if (q === 'maj' || q === 'maj7') {
      if (!key) return 'I';
      if (!minor) {
        if (deg === 0) return 'I'; if (deg === 5) return 'IV';
        if (deg === 7) return q === 'maj' ? 'V' : 'I';
        if (deg === 10 || deg === 8 || deg === 3 || deg === 1) return 'bVI';
        if (q === 'maj' && m === 5) return nextMinor ? 'Vmin' : 'Vmaj';
        return 'I';
      }
      if (deg === 8 || deg === 1) return 'bVI';
      if (deg === 7) return q === 'maj' ? 'Vmin' : 'I';
      if (deg === 10 && q === 'maj' && m === 5) return 'Vmaj';
      return 'I';
    }
    if (!key) return 'ii';
    if (!minor) return ({ 2: 'ii', 4: 'iii', 9: 'vi', 5: 'ivm', 0: 'i' })[deg] || 'ii';
    return ({ 0: 'i', 5: 'ii', 7: 'iii', 2: 'ii' })[deg] || 'ii';
  }
  function pickType(P, det, fn, spice, rng, mel, voices) {
    const base = QUAL[det.quality], core = QUAL_CORE[det.quality], basePcs = QUAL_PCS[det.quality];
    const ks = P.key ? T.scalePcs(P.key.tonic, P.key.mode) : null;
    const ok = (T.COLORS[fn] || []).filter((e) => {
      if (e[1] > spice + 0.05) return false;
      const t = T.CHORD_TYPES[e[0]];
      if (!core.every((p) => t.pcs.includes(p))) return false;
      if ((det.quality === 'maj7' && t.pcs.includes(10)) || (det.quality === 'min7' && t.pcs.includes(11))) return false;
      const added = t.pcs.filter((p) => !basePcs.includes(p)).map((p) => (det.root + p) % 12);
      if (spice < 0.6 && ks && !added.every((p) => ks.includes(p))) return false;
      if (added.some((a) => mel.some((m) => a === (m + 11) % 12))) return false;
      return true;
    });
    if (!ok.length) return base;
    let total = 0;
    const aim = Math.min(spice, Math.max.apply(null, ok.map((e) => e[1]))); // as rich as the tune allows
    const w = ok.map((e) => { // a big choir wants chords with enough different notes to go round
      const x = (Math.exp(-Math.pow((e[1] - aim) / 0.13, 2)) + 0.004) * (voices >= 7 && T.CHORD_TYPES[e[0]].pcs.length >= 5 ? 2 : 1);
      total += x; return x;
    });
    let r = rng() * total;
    for (let i = 0; i < ok.length; i++) { r -= w[i]; if (r < 0) return ok[i][0]; }
    return ok[ok.length - 1][0];
  }
  // may this (inserted) chord sound under the tune between t0 and t1?
  function melodyAllows(P, chord, t0, t1) {
    const mel = strongMelody(P, t0, t1);
    if (!mel.length) return true;
    const pcs = T.chordPcs(chord), scale = T.chordScale(chord, P.key || 0).pcs;
    return mel.every((m) => pcs.includes(m) || (scale.includes(m) && !pcs.includes((m + 11) % 12)));
  }

  function buildPlan(P, opt, rng, stats) {
    const runs = segmentChords(P), key = P.key, spice = opt.spice, tAt = P.timeAt;
    const minor = !!key && key.mode === 'minor';
    const entries = [];
    runs.forEach((r, i) => {
      const t0 = tAt(r.b0), t1 = Math.min(P.duration, tAt(r.b1));
      if (t1 - t0 < MIN_LEN) return;
      if (!r.det) { // nothing detected: rest in silence, otherwise hold a soft pad in the key
        if (!key || r.b1 - r.b0 < 2 || P.energyMean(t0, t1) < SILENCE * 2) return;
        const sure = key.confidence >= 0.3;
        const cyc = !sure ? [[0, 'sus2']] : minor ? [[0, 'madd9'], [8, 'add9'], [0, 'madd9'], [5, 'm7']] : [[0, 'add9'], [5, 'add9'], [9, 'm7'], [5, 'add9']];
        let b = r.b0, k = 0;
        while (b < r.b1) {
          let e = b + 1; while (e < r.b1 && !P.isDown[e]) e++;
          if (r.b1 - e < 2) e = r.b1;
          const c = cyc[k++ % cyc.length];
          if (P.energyMean(tAt(b), tAt(e)) >= SILENCE * 2) {
            entries.push({ b0: b, b1: e, chord: { root: mod12(key.tonic + c[0]), type: c[1] }, source: 'reharm', tag: 'fallback', det: null });
            stats.fallback++;
          }
          b = e;
        }
        return;
      }
      let next = null;
      for (let k = i + 1; k < runs.length && !next; k++) if (runs[k].det) next = runs[k].det;
      const fn = functionOf(r.det, key, next);
      const type = pickType(P, r.det, fn, spice, rng, strongMelody(P, t0, t1), opt.voices);
      const chord = { root: r.det.root, type };
      if (r.det.bass != null) chord.bass = r.det.bass;
      if (type !== QUAL[r.det.quality]) stats.enriched++;
      entries.push({ b0: r.b0, b1: r.b1, chord, source: 'detected', det: r.det, fn });
    });

    // final tonic: a 6/9 or lydian glow
    const last = entries[entries.length - 1];
    if (last && last.det && key && mod12(last.det.root - key.tonic) === 0) {
      const mel = strongMelody(P, tAt(last.b0), Math.min(P.duration, tAt(last.b1)));
      const fits = (id) => {
        const t = T.CHORD_TYPES[id], base = QUAL_PCS[last.det.quality];
        if (!QUAL_CORE[last.det.quality].every((p) => t.pcs.includes(p))) return false;
        const added = t.pcs.filter((p) => !base.includes(p)).map((p) => (last.det.root + p) % 12);
        return !added.some((a) => mel.some((m) => a === (m + 11) % 12));
      };
      const col = opt.style === 'collier';
      const wish = minor ? (spice >= 0.5 ? ['m69', 'm11', 'm9'] : spice >= 0.25 ? ['m9', 'madd9'] : [])
        : (spice >= 0.85 && opt.voices >= 7 && col ? ['lydianstack', 'maj13#11', '69'] : spice >= (col ? 0.45 : 0.6) ? ['maj13#11', 'maj9#11', '69'] : (spice >= 0.25 || col) ? ['69', 'add9'] : []);
      const pick = wish.find(fits);
      if (pick && pick !== last.chord.type) {
        last.chord.type = pick; last.tag = 'final';
        if (T.CHORD_TYPES[pick].pcs.includes(6)) { last.source = 'reharm'; stats.lydian++; }
      }
    }

    // substitutions and passing chords
    const out = [];
    const pIns = clamp((spice - 0.2) * 0.75, 0, 0.6);
    let lastTag = null, lastInsAt = -99;
    const part = (e, b0, b1, chord, source, tag) => ({ b0, b1, chord, source, tag, det: e.det, fn: e.fn });
    const strongBeat = (b) => P.isDown[b] || (P.meter % 2 === 0 && P.inBar[b] === P.meter / 2);
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      const n = entries[i + 1] && entries[i + 1].b0 === e.b1 ? entries[i + 1] : null;
      if (!e.det || e.tag === 'final') { out.push(e); continue; }
      let parts = [e];
      const len = e.b1 - e.b0, t = T.CHORD_TYPES[e.chord.type];
      const deg = key ? mod12(e.chord.root - key.tonic) : -1, nDeg = n && key ? mod12(n.chord.root - key.tonic) : -1;
      const nT = n ? T.CHORD_TYPES[n.chord.type] : null;
      const nMinor = !!nT && nT.pcs.includes(3) && !nT.pcs.includes(4);
      const isDom = t.family === 'dominant' && t.pcs.includes(10);
      const half = e.b0 + Math.max(1, Math.floor(len / 2));
      const tHalf = tAt(half), tEnd = tAt(e.b1), tStart = tAt(e.b0);
      // sus -> resolution on dominants
      if (isDom && len >= 2 && spice >= 0.25 && rng() < 0.2 + 0.4 * spice) {
        const sus = Object.assign({}, e.chord, { type: T.colour('Vsus', Math.min(spice, 0.7), rng) });
        if (!strongMelody(P, tStart, tHalf).includes((e.chord.root + 4) % 12) && melodyAllows(P, sus, tStart, tHalf)) {
          parts = [part(e, e.b0, half, sus, 'reharm', 'sus'), part(e, half, e.b1, e.chord, 'detected')];
          stats.sus++;
        }
      } else if (!minor && deg === 5 && t.family === 'major' && len >= 4 && nDeg === 0 && !nMinor && spice >= 0.5 && rng() < 0.25 + 0.5 * (spice - 0.5)) {
        // modal interchange: IV turns minor on its way home
        const iv = Object.assign({}, e.chord, { type: T.colour('ivm', spice, rng) });
        if (melodyAllows(P, iv, tHalf, tEnd)) { parts = [part(e, e.b0, half, e.chord, 'detected'), part(e, half, e.b1, iv, 'reharm', 'modal')]; stats.modal++; }
      } else if (!minor && deg === 7 && isDom && len >= 4 && nDeg === 0 && !nMinor && spice >= 0.7 && rng() < 0.25) {
        // negative harmony: the dominant's mirror image (iv6) over the song's own bass
        const neg = T.negativeHarmony({ root: e.chord.root, type: '7' }, key.tonic);
        neg.bass = e.chord.bass != null ? e.chord.bass : e.chord.root;
        if (melodyAllows(P, neg, tHalf, tEnd)) { parts = [part(e, e.b0, half, e.chord, 'detected'), part(e, half, e.b1, neg, 'reharm', 'negative')]; stats.negative++; }
      }
      // an approach chord on the last beat before the change
      const lastPart = parts[parts.length - 1];
      let inserted = false;
      const roomy = lastPart.b1 - lastPart.b0 >= (parts.length > 1 ? 3 : 2) && (i - lastInsAt > 1 || spice > 0.85);
      if (n && n.det && !T.sameChord(n.chord, e.chord) && roomy && strongBeat(n.b0) && spice >= 0.3 &&
          rng() < pIns * (P.isDown[n.b0] && P.barOf[n.b0] % 4 === 0 ? 1.35 : 1)) {
        const cands = [], er = e.chord.root, nr = n.chord.root;
        if (mod12(er - nr) !== 7) cands.push({ w: 1, tag: 'secdom', chord: { root: mod12(nr + 7), type: T.colour(nMinor ? 'Vmin' : 'Vmaj', spice, rng) } });
        if (mod12(nr - er) === 2) cands.push({ w: 1.5, tag: 'dim', chord: { root: mod12(er + 1), type: 'dim7' } });
        else if (mod12(nr - 1 - er) !== 0) cands.push({ w: 0.5, tag: 'dim', chord: { root: mod12(nr - 1), type: 'dim7' } });
        if (spice >= 0.55 && mod12(nr + 1 - er) !== 0) cands.push({ w: 0.8 + (mod12(er - nr) === 7 ? 1 : 0), tag: 'tritone', chord: { root: mod12(nr + 1), type: T.colour('tt', spice, rng) } });
        if (spice >= 0.55 && nT.family === 'major' && mod12(nr + 10 - er) !== 0) cands.push({ w: nDeg === 0 ? 1 : 0.3, tag: 'backdoor', chord: { root: mod12(nr + 10), type: T.colour('tt', spice, rng) } });
        const t0 = tAt(n.b0 - 1), t1 = tAt(n.b0);
        const okc = cands.filter((c) => melodyAllows(P, c.chord, t0, t1));
        if (okc.length) {
          let tot = 0; okc.forEach((c) => { if (c.tag === lastTag) c.w *= 0.3; tot += c.w; });
          let r = rng() * tot, pick = okc[0];
          for (const c of okc) { r -= c.w; if (r < 0) { pick = c; break; } }
          lastPart.b1 -= 1;
          parts.push({ b0: n.b0 - 1, b1: n.b0, chord: pick.chord, source: 'passing', tag: pick.tag, det: null });
          stats[pick.tag]++; inserted = true; lastTag = pick.tag; lastInsAt = i;
        }
      }
      // planing: the target voicing a semitone off, on the last half beat
      if (!inserted && parts.length === 1 && n && n.det && !T.sameChord(n.chord, e.chord) && spice >= 0.5 && strongBeat(n.b0) && lastPart.b1 - lastPart.b0 >= 1.5 &&
          rng() < 0.15 + 0.35 * (spice - 0.5) && !strongMelody(P, tAt(n.b0 - 0.5), tAt(n.b0)).length) {
        const dir = rng() < 0.5 ? 1 : -1;
        lastPart.b1 -= 0.5;
        parts.push({ b0: n.b0 - 0.5, b1: n.b0, chord: T.transposeChord(n.chord, dir), source: 'passing', tag: 'planing', plane: dir, det: null });
        stats.planing++;
      }
      parts.forEach((p) => out.push(p));
    }
    return out;
  }

  // which texture each chord gets, and how many singers carry it
  function assignTextures(P, plan, opt) {
    const N = opt.voices, tAt = P.timeAt, lastIdx = plan.length - 1;
    plan.forEach((e) => { e.t0 = tAt(e.b0); e.t1 = Math.min(P.duration, tAt(e.b1)); e.energy = P.energyMean(e.t0, e.t1); });
    const firsts = new Map();
    plan.forEach((e, idx) => {
      const k = P.sectionAt(e.t0 + 0.01);
      if (![...firsts.values()].includes(k) && e.t0 - P.sections[k].start < P.ibi * P.meter && e.b1 - e.b0 >= 2 && !e.plane) firsts.set(idx, k);
    });
    plan.forEach((e, idx) => {
      const sec = P.sections[P.sectionAt(e.t0 + 0.01)], k = firsts.has(idx) ? firsts.get(idx) : -1;
      let mode = opt.style;
      if (e.plane || e.b1 - e.b0 < 1) mode = 'stab';
      else if (opt.style === 'collier') {
        const rise = k > 0 && sec.level - P.sections[k - 1].level > 0.1;
        if (idx === lastIdx) mode = 'final';
        else if (k >= 0 && sec.level > 0.55 && (rise || k === 0)) mode = 'gliss';
        else if (k >= 0) mode = 'bells';
        else if (sec.level > 0.62 && e.energy > 0.5) mode = 'rhythmic';
        else mode = 'pad';
      }
      e.mode = mode;
      // quiet passages thin the choir out; the big moments use everybody
      const want = Math.round(N * (0.55 + 0.45 * opt.density + 0.45 * (sec.level - 0.5)));
      e.K = (mode === 'final' || mode === 'gliss') ? N : clamp(want, Math.min(N, 3), N);
    });
    plan.forEach((e, idx) => { if (e.mode === 'stab' && plan[idx + 1]) e.K = plan[idx + 1].K; }); // a planed chord borrows its target's voicing
  }

  // ---------------------------------------------------------------- voicing
  function voicePlan(P, plan, opt, rng) {
    const tAt = P.timeAt, R = T.RANGE;
    let prev = null, prevEnd = -1e9, followed = 0, withMelody = 0;
    const seat = (e) => { // spread the K sounding parts over the N singers, bass on voice 0, lead on the top voice
      const K = e.notes.length, Nall = opt.voices;
      e.v = new Array(Nall).fill(null);
      e.notes.forEach((p, j) => { e.v[K === 1 ? 0 : Math.round(j * (Nall - 1) / (K - 1))] = p; });
    };
    const voiceOne = (e) => {
      const t0 = e.t0, t1 = e.t1, N = e.K;
      if (t0 - prevEnd > P.ibi * P.meter * 2) prev = null;
      const tv = T.CHORD_TYPES[e.chord.type];
      let style = 'auto';
      if (!tv.voicing) style = opt.style === 'bells' ? 'spread' : opt.style === 'collier' ? (e.energy > 0.5 || e.tag === 'final' ? 'collier' : 'gospel') : opt.style === 'rhythmic' ? (N >= 5 ? 'gospel' : 'close') : 'auto';
      const o = { voices: N, style, prev, rng, spice: opt.spice, spread: clamp(0.35 + 0.4 * e.energy, 0, 1), variety: 0.3 };
      // the tune: sit a third or a sixth underneath it, never a semitone away
      let mel = null, bestOv = 0;
      const tw = Math.min(t1, t0 + 2 * P.ibi);
      for (const m of P.melody) {
        if (m.end <= t0) continue; if (m.start >= tw) break;
        const ov = Math.min(tw, m.end) - Math.max(t0, m.start);
        if (ov > bestOv) { bestOv = ov; mel = Math.round(m.midi); }
      }
      const minTop = 52 + 1.5 * N, prevTop = prev ? prev[prev.length - 1] : null;
      if (mel != null) withMelody++;
      if (mel != null && opt.followMelody) {
        const pcs = T.chordPcs(e.chord);
        const c = [3, 4, 8, 9].map((d) => mel - d).filter((p) => pcs.includes(mod12(p)) && p >= minTop && p <= R.upper[1]);
        if (c.length) {
          const sharp9 = tv.pcs.includes(3) && tv.pcs.includes(4);
          const rank = (p) => (prevTop != null ? Math.abs(p - prevTop) : (R.upper[1] - p) * 0.5) + (sharp9 && mod12(p - e.chord.root) === 4 ? 6 : 0) +
            (tv.pcs.includes(11) && mod12(p - e.chord.root) === 0 ? 6 : 0) + (p > R.comfortTop ? (p - R.comfortTop) : 0); // no root over a major seventh, no third over a sharp nine
          c.sort((a, b) => rank(a) - rank(b));
          o.top = c[0]; o.topWeight = 4.5; followed++;
        } else {
          for (let p = Math.min(mel - 3, R.upper[1]); p >= minTop; p--) if (pcs.includes(mod12(p))) { o.top = p; o.topWeight = 1.5; break; }
        }
        o.melody = mel;
      } else if (mel != null) o.melody = mel;
      if (o.top == null) { // no tune to follow: a slow arch for the top line, lifted by the song's energy
        const x = (P.barOf[Math.min(P.nb - 1, Math.max(0, Math.round(e.b0)))] % 8) / 8;
        o.top = Math.round(64 + N * 0.6 + 4 * (e.energy - 0.5) + 2.5 * Math.sin(Math.PI * x));
        o.topWeight = 0.45;
      }
      e.notes = T.voice(e.chord, o);
      seat(e);
      prev = e.notes; prevEnd = t1;
    };
    for (let i = 0; i < plan.length; i++) {
      const e = plan[i];
      if (e.notes) { prev = e.notes; prevEnd = e.t1; continue; }
      if (e.plane && plan[i + 1]) {
        const n = plan[i + 1];
        voiceOne(n);
        const fits = (d) => n.notes.every((p, k) => (k === 0 ? p + d >= R.bass[0] && p + d <= R.bass[1] : p + d >= R.upper[0] && p + d <= R.upper[1]));
        if (!fits(e.plane)) { e.plane = -e.plane; e.chord = T.transposeChord(n.chord, e.plane); }
        e.notes = fits(e.plane) ? n.notes.map((p) => p + e.plane) : n.notes.slice();
        if (!fits(e.plane)) { e.chord = n.chord; e.plane = 0; }
        seat(e);
        continue;
      }
      voiceOne(e);
    }
    return { followed, withMelody };
  }

  // ---------------------------------------------------------------- texture
  const PATTERNS = [ // eighth-note slots of a 4/4 bar: 2 = accent, 1 = hit, 0 = rest
    [2, 0, 0, 1, 0, 0, 1, 0],
    [2, 0, 0, 1, 0, 1, 0, 0],
    [2, 0, 1, 0, 0, 1, 0, 1],
    [2, 0, 0, 1, 0, 0, 1, 1],
    [2, 0, 1, 1, 0, 1, 0, 1],
    [2, 1, 0, 1, 0, 1, 1, 0]
  ];
  function render(P, plan, opt, rng, stats) {
    const N = opt.voices, tAt = P.timeAt, dens = opt.density, R = T.RANGE;
    const tl = []; for (let v = 0; v < N; v++) tl.push([]);
    const ks = P.key ? T.scalePcs(P.key.tonic, P.key.mode) : null;
    const breath = (i) => 0.03 + 0.0125 * ((i * 3) % 5);            // 30..80 ms, different for every voice
    const add = (i, start, end, note, e, x) => {
      if (end - start < 0.03) return null;
      const ev = { voice: i, start, end, note, chord: e.chord, vel: clamp((0.28 + 0.62 * P.energyAt(start)) * ((x && x.mul) || 1) * (i === 0 ? 1.06 : 1), 0.12, 1), vowel: (x && x.vowel) || (e.energy > 0.55 ? 'ah' : 'oo') };
      if (x && x.glideFrom != null) { ev.glideFrom = x.glideFrom; ev.glideTime = x.glideTime; ev.legato = !!x.legato; }
      tl[i].push(ev);
      return ev;
    };
    const sustain = (i, on, off, note, e, x) => { // long notes are re-breathed, each voice at its own moment
      const maxHold = 5.5 + (i % 3) * 0.9;
      let s = on, ev = null;
      while (off - s > maxHold + 1.5) { ev = add(i, s, s + maxHold - 0.06, note, e, s === on ? x : null); s += maxHold; }
      const lastEv = add(i, s, off, note, e, s === on ? x : null);
      if (lastEv) lastEv.tieable = true;
      return lastEv || ev;
    };
    const activeSet = (e) => { const out = []; for (let i = 0; i < N; i++) if (e.v[i] != null) out.push(i); return out; };
    // bass helpers
    const bassAlt = (e) => { // fifth or octave under the same chord
      if (e.chord.bass != null || N < 2) return null;
      const B = e.notes[0], t = T.CHORD_TYPES[e.chord.type];
      const f = t.pcs.includes(7) ? 7 : t.pcs.includes(6) ? 6 : t.pcs.includes(8) ? 8 : null;
      const c = f != null ? [B - (12 - f), B + f, B + 12, B - 12] : [B + 12, B - 12];
      return c.find((p) => p >= R.bass[0] && p <= R.bass[1] && p <= e.notes[1] - (p < 48 ? 7 : 3)) || null;
    };
    const approach = (e, n) => { // a walk-up / approach note into the next root
      if (!n || !n.notes || N < 2) return null;
      const B = e.notes[0], Tn = n.notes[0];
      if (B === Tn) return null;
      const dir = Tn > B ? -1 : 1, c = [];
      [2, 1].forEach((d) => {
        const p = Tn + dir * d, diat = !!ks && ks.includes(mod12(p));
        if (diat) c.unshift(p); else if (d === 1 && opt.spice >= 0.4) c.push(p);
      });
      return c.find((p) => p !== B && p >= R.bass[0] && p <= R.bass[1] && p <= e.notes[1] - 3) || null;
    };
    const contiguous = (ev, t) => !!ev && Math.abs(ev.end - t) < 0.12;

    function pad(e, n, o) {
      o = o || {};
      const off = o.holdTo || e.t1;
      const act = activeSet(e);
      let bassEnd = off;
      // bass: maybe leave the last beat for an approach note
      if (act.includes(0) && n && e.b1 - e.b0 >= 3 && dens >= 0.35 && rng() < (dens - 0.25) * 0.9 && !o.noWalk) {
        const ap = approach(e, n);
        if (ap != null) { bassEnd = tAt(e.b1 - 1); add(0, bassEnd, off - 0.03, ap, e, { mul: 0.95 }); stats.walkups++; }
      }
      act.forEach((i) => {
        const note = e.v[i], on = e.t0 + (o.stagger ? o.stagger(i) : 0);
        const end = (i === 0 ? bassEnd : off) - breath(i);
        const lastEv = tl[i][tl[i].length - 1];
        if (!o.noTie && contiguous(lastEv, e.t0) && lastEv.tieable && lastEv.note === note && end - lastEv.start < 6.5) { lastEv.end = end; return; }
        let x = o.x ? Object.assign({}, o.x) : null;
        if (!o.noTie && i > 0 && contiguous(lastEv, e.t0) && lastEv.tieable && Math.abs(lastEv.note - note) <= 2 && lastEv.note !== note && rng() < 0.4) {
          x = Object.assign(x || {}, { glideFrom: lastEv.note, glideTime: Math.min(0.14, (end - on) * 0.3), legato: true }); // portamento into the new note
          lastEv.end = on;
        }
        sustain(i, on, end, note, e, x);
      });
    }
    function bells(e, n, down, holdTo) { // voices enter one per subdivision, then ring on
      const act = activeSet(e), K = act.length, len = e.b1 - e.b0, off = holdTo || e.t1;
      let sub = 0.5;
      if (len < K * 0.5 + 1) sub = 0.25;
      if (len < K * 0.25 + 0.5) sub = Math.max(0.02, (len * 0.5) / K);
      const upper = act.filter((i) => i > 0);
      const seq = down ? upper.slice().reverse() : upper;
      act.forEach((i) => {
        const step = i === 0 ? 0 : (down ? seq.indexOf(i) : seq.indexOf(i) + (act.includes(0) ? 1 : 0));
        const on = tAt(e.b0 + step * sub);
        if (off - breath(i) - on >= MIN_LEN) sustain(i, on, off - breath(i), e.v[i], e, { mul: 1.1, vowel: step === 0 || e.energy > 0.55 ? 'ah' : 'oo' });
      });
      stats.bells++;
    }
    function gliss(e, n) { // big chord, upper voices swooping up into the downbeat
      const act = activeSet(e), lead = tAt(e.b0 - 0.5);
      act.forEach((i) => {
        if (i === 0 || e.b0 < 1) { sustain(i, e.t0, e.t1 - breath(i), e.v[i], e, { mul: 1.12 }); return; }
        const from = Math.max(R.upper[0], e.v[i] - (3 + (i % 3)));
        sustain(i, lead, e.t1 - breath(i), e.v[i], e, { mul: 1.12, glideFrom: from, glideTime: e.t0 - lead, vowel: 'ah' });
      });
      stats.gliss++;
    }
    const patternFor = (e) => {
      const k = P.sectionAt(e.t0), lvl = P.sections[k] ? P.sections[k].level : 0.5;
      return PATTERNS[clamp(Math.floor((dens * 0.75 + lvl * 0.45) * 5 + (k % 2) * 0.6), 0, PATTERNS.length - 1)];
    };
    function rhythmic(e, n) { // syncopated hits on the eighth-note grid, bass on the beat
      const pat = patternFor(e), act = activeSet(e), up = act.filter((i) => i > 0);
      const b0 = e.b0, b1 = e.b1, slots = [];
      const slotOn = (s) => { // is there a hit at beat position s?
        const bi = clamp(Math.floor(s + 1e-6), 0, P.nb - 1);
        const idx = Math.round((P.inBar[bi] + (s - bi)) * 2);
        return pat[idx % pat.length];
      };
      for (let s = Math.ceil(b0 * 2 - 1e-6) / 2; s < b1 - 1e-6; s += 0.5) { const h = slotOn(s); if (h || s === b0) slots.push({ s, acc: h === 2 || s === b0 }); }
      if (e._skipFirst && slots.length && slots[0].s === b0) slots.shift();
      slots.forEach((sl, k) => {
        const nextS = k + 1 < slots.length ? slots[k + 1].s : b1;
        let src = e, endS = Math.min(nextS, sl.s + (sl.acc ? 1.5 : 0.75));
        const isLast = k === slots.length - 1 && Math.abs(sl.s - (b1 - 0.5)) < 1e-6;
        if (isLast && n && n.notes && !n.plane && n.b0 === b1 && n.b1 - n.b0 >= 1 && !T.sameChord(n.chord, e.chord) && rng() < 0.75) {
          src = n; n._skipFirst = true; endS = b1 + 0.75; stats.pushes++;   // push: the next chord arrives an eighth early and hangs over the barline
        }
        const on = tAt(sl.s), end = Math.min(P.duration, tAt(endS)) - 0.04;
        const set = src === e ? up : activeSet(src).filter((i) => i > 0);
        set.forEach((i) => { if (end - on >= MIN_LEN) add(i, on, end, src.v[i], src, { mul: sl.acc ? 1.12 : 0.96, vowel: e.energy > 0.4 ? 'ah' : 'oo' }); });
      });
      if (!act.includes(0)) return;
      // bass: root on the downbeat, fifth or octave mid-bar, an approach note on the way out
      const hits = [];
      for (let b = Math.ceil(b0 - 1e-6); b < b1 - 1e-6; b++) {
        const pos = P.inBar[clamp(b, 0, P.nb - 1)], mid = P.meter % 2 === 0 && pos === P.meter / 2;
        const lastBeat = b + 1 >= b1 - 1e-6 && b > b0;
        let note = null;
        if (b === Math.ceil(b0 - 1e-6) || pos === 0) note = e.notes[0];
        else if (lastBeat && dens >= 0.4 && rng() < dens * 0.8) { note = approach(e, n); if (note != null) stats.walkups++; }
        if (note == null && mid && dens >= 0.2) note = dens >= 0.4 ? (bassAlt(e) || e.notes[0]) : e.notes[0];
        if (note == null && dens >= 0.7) note = e.notes[0];
        if (note != null) hits.push({ b, note });
      }
      if (b0 % 1 !== 0 && !hits.some((h) => h.b === b0)) hits.unshift({ b: b0, note: e.notes[0] });
      hits.forEach((h, k) => {
        const nb = k + 1 < hits.length ? hits[k + 1].b : b1;
        const on = tAt(h.b), end = Math.min(tAt(nb), tAt(h.b + 1.9)) - 0.04;
        add(0, on, Math.min(P.duration, end), h.note, e, { mul: 1.05, vowel: 'oo' });
      });
    }

    const lastIdx = plan.length - 1;
    let bellCount = 0;
    plan.forEach((e, idx) => {
      if (e.energy < SILENCE || e.t1 - e.t0 < MIN_LEN) return;       // the song is silent here: so are we
      const n = plan[idx + 1] && Math.abs(plan[idx + 1].t0 - e.t1) < 0.05 ? plan[idx + 1] : null;
      const holdTo = idx === lastIdx && P.duration - e.t1 < P.ibi * P.meter * 3 ? Math.max(e.t1, P.duration - 0.02) : null;
      if (holdTo) e.t1 = holdTo;
      if (e.mode === 'stab') pad(e, n, { noTie: true, noWalk: true });
      else if (e.mode === 'rhythmic') rhythmic(e, n);
      else if (e.mode === 'bells') bells(e, n, (bellCount++) % 2 === 1, holdTo);
      else if (e.mode === 'gliss') gliss(e, n);
      else if (e.mode === 'final') bells(e, null, false, holdTo);
      else pad(e, n, { holdTo });
    });

    // tidy every voice: no overlaps, a breath between notes, nothing shorter than 80 ms
    const events = [];
    tl.forEach((list, v) => {
      list.sort((a, b) => a.start - b.start);
      const kept = [];
      list.forEach((ev) => {
        ev.start = Math.max(0, ev.start); ev.end = Math.min(ev.end, P.duration);
        const prev = kept[kept.length - 1];
        if (prev) {
          const gap = ev.legato && prev.note === ev.glideFrom ? 0 : breath(v + kept.length);
          if (prev.end > ev.start - gap) prev.end = ev.start - gap;
          if (prev.end - prev.start < MIN_LEN) { kept.pop(); if (ev.legato) { delete ev.glideFrom; delete ev.glideTime; } }
        }
        if (ev.end - ev.start >= MIN_LEN) kept.push(ev);
      });
      kept.forEach((ev) => {
        const cents = opt.tuning === 'just' ? T.justOffsets(ev.chord, [ev.note])[0] : 0;
        const out = { voice: v, start: Math.round(ev.start * 1e4) / 1e4, end: Math.round(ev.end * 1e4) / 1e4, midi: Math.round((ev.note + cents / 100 + P.tuning) * 1e4) / 1e4, vel: Math.round(ev.vel * 1000) / 1000, vowel: ev.vowel };
        if (ev.glideFrom != null) { out.glideFrom = Math.round((ev.glideFrom + P.tuning) * 1e4) / 1e4; out.glideTime = Math.round(Math.min(ev.glideTime, ev.end - ev.start) * 1e4) / 1e4; }
        events.push(out);
      });
    });
    events.sort((a, b) => a.start - b.start || a.voice - b.voice);
    return events;
  }

  // ------------------------------------------------------------------ main
  function arrange(analysis, options) {
    const o = options && typeof options === 'object' ? options : {};
    const opt = {
      voices: clamp(Math.round(isNum(o.voices) ? o.voices : 6), 3, 9),
      spice: clamp(isNum(o.spice) ? o.spice : 0.5, 0, 1),
      style: ['pad', 'rhythmic', 'collier', 'bells'].includes(o.style) ? o.style : 'pad',
      density: clamp(isNum(o.density) ? o.density : 0.5, 0, 1),
      tuning: o.tuning === 'just' ? 'just' : 'equal',
      followMelody: o.followMelody !== false,
      seed: isNum(o.seed) ? o.seed : 1
    };
    const rng = T.mulberry32((Math.floor(opt.seed) >>> 0) + 0x51ed);
    const P = prepare(analysis);
    const stats = { enriched: 0, fallback: 0, sus: 0, modal: 0, negative: 0, secdom: 0, dim: 0, tritone: 0, backdoor: 0, planing: 0, lydian: 0, pushes: 0, bells: 0, gliss: 0, walkups: 0 };
    const plan = buildPlan(P, opt, rng, stats).filter((e) => P.timeAt(e.b0) < P.duration - MIN_LEN);
    assignTextures(P, plan, opt);
    const mel = voicePlan(P, plan, opt, rng);
    const events = render(P, plan, opt, rng, stats);
    const key = P.key || { tonic: 0, mode: 'major', confidence: 0 };
    const chords = plan.filter((e) => e.notes && e.t1 - e.t0 >= 0.02).map((e) => ({
      start: Math.round(e.t0 * 1e4) / 1e4, end: Math.round(e.t1 * 1e4) / 1e4, symbol: T.chordSymbol(e.chord), roman: P.key ? T.roman(e.chord, key) : '',
      notes: e.notes.slice(), source: e.source, tag: e.tag || null
    }));
    const count = (s) => chords.filter((c) => c.source === s).length;
    return {
      voices: opt.voices, events, chords,
      summary: {
        key: P.key ? T.keyName(key) : 'unknown', keyTonic: P.key ? key.tonic : null, keyMode: P.key ? key.mode : null,
        tempo: Math.round(P.tempo * 10) / 10, duration: P.duration, voices: opt.voices, style: opt.style, spice: opt.spice, density: opt.density,
        tuning: opt.tuning, tuningCents: Math.round(P.tuning * 100), followMelody: opt.followMelody, seed: opt.seed,
        chords: chords.length, events: events.length, detected: count('detected'), reharmonisations: count('reharm') + count('passing'),
        reharmonised: count('reharm'), passing: count('passing'), enriched: stats.enriched,
        melodyChords: mel.withMelody, melodyFollowed: opt.followMelody ? mel.followed : 0,
        finalChord: chords.length ? chords[chords.length - 1].symbol : null, tricks: stats
      }
    };
  }

  // a few plain sentences about what the arranger did, for the UI
  function describe(arr) {
    if (!arr || !arr.summary) return [];
    const s = arr.summary, k = s.tricks || {}, lines = [];
    lines.push((s.key === 'unknown' ? 'Key unknown' : s.key) + ', ' + Math.round(s.tempo) + ' BPM — ' + s.voices + ' voices, ' + s.style + ' texture, spice ' + Math.round(s.spice * 100) + '%.');
    if (!arr.events.length) { lines.push('Nothing to sing: no usable chords or key were found in the analysis.'); return lines; }
    lines.push(s.chords + ' chords: ' + s.detected + ' as the song has them' + (s.enriched ? ' (' + s.enriched + ' coloured with sevenths, ninths and beyond)' : '') +
      ', ' + s.reharmonised + ' reharmonised, ' + s.passing + ' passing.');
    const names = [['sus', 'sus → resolution'], ['secdom', 'secondary dominant'], ['dim', 'passing diminished'], ['tritone', 'tritone substitution'], ['backdoor', 'backdoor dominant'],
      ['modal', 'minor plagal (borrowed iv)'], ['negative', 'negative-harmony swap'], ['planing', 'chromatic planing'], ['lydian', 'lydian colour'], ['fallback', 'key pad where no chord was heard']];
    const used = names.filter((n) => k[n[0]] > 0).map((n) => n[1] + ' ×' + k[n[0]]);
    if (used.length) lines.push('Reharmonisation: ' + used.join(', ') + '.');
    const tex = [['bells', 'bell-tone pyramid', 'bell-tone pyramids'], ['gliss', 'glissando lift', 'glissando lifts'], ['pushes', 'syncopated push', 'syncopated pushes'], ['walkups', 'bass approach note', 'bass approach notes']]
      .filter((n) => k[n[0]] > 0).map((n) => k[n[0]] + ' ' + (k[n[0]] > 1 ? n[2] : n[1]));
    if (tex.length) lines.push('Texture: ' + tex.join(', ') + '.');
    if (s.followMelody && s.melodyChords) lines.push('The top voice shadows the melody a third or sixth below on ' + s.melodyFollowed + ' of ' + s.melodyChords + ' chords.');
    if (s.tuning === 'just') lines.push('Just intonation: every chord is tuned pure around its root.');
    if (s.tuningCents) lines.push('Whole choir shifted ' + (s.tuningCents > 0 ? '+' : '−') + Math.abs(s.tuningCents) + '¢ to match the recording.');
    if (s.finalChord) lines.push('Ends on ' + s.finalChord + '.');
    return lines;
  }

  HC.Arranger = { arrange, describe };
  if (typeof module !== 'undefined' && module.exports) module.exports = HC.Arranger;
})(typeof self !== 'undefined' ? self : globalThis);
