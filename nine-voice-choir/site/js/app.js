/* app.js — the page: stage, original takes, chord lab, song harmoniser. */
(function () {
  'use strict';
  const T = HC.Theory, A = HC.Audio, NV = 9;
  const $ = (id) => document.getElementById(id);
  const cssv = (n) => getComputedStyle(document.documentElement).getPropertyValue(n).trim();
  const VC = Array.from({ length: NV }, (_, i) => cssv('--v' + i));
  const COL = { ink: cssv('--ink'), ink2: cssv('--ink-2'), ink3: cssv('--ink-3'), line: cssv('--line'), paper: cssv('--paper'), dim: cssv('--dim'), hot: cssv('--hot') };
  const DISPLAY = '"Bricolage Grotesque", "Arial Narrow", Arial, sans-serif', BODY = '"Schibsted Grotesk", "Helvetica Neue", Arial, sans-serif';
  const clamp = (x, lo, hi) => (x < lo ? lo : x > hi ? hi : x);
  const fmt = (t) => { t = Math.max(0, t || 0); return Math.floor(t / 60) + ':' + String(Math.floor(t % 60)).padStart(2, '0'); };
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };

  // ------------------------------------------------------------ audio
  const AC = window.AudioContext || window.webkitAudioContext;
  let ctx;
  try { ctx = new AC({ latencyHint: 'interactive' }); } catch (e) { ctx = new AC(); }
  const choir = new A.Choir(ctx), stems = new A.StemPlayer(choir), seq = new A.Sequencer(choir);
  const unlock = () => (ctx.state === 'running' ? Promise.resolve() : ctx.resume().catch(() => {}));
  let rng = T.mulberry32((Date.now() ^ (Math.random() * 1e9)) >>> 0);

  const S = { view: 'original', pitches: new Array(NV).fill(null), inUse: new Set([0, 1, 2, 3, 4, 5, 6, 7, 8]), lastSound: 0, samplesReady: false, stemsReady: false, downloads: null };
  const video = $('gridVideo');
  const tiles = new HC.Tiles($('tiles'), video, $('poster'), { onTap: onTileTap });

  // ------------------------------------------------------------ loading
  const loads = { samples: 0, stems: 0 };
  function showLoading(err) {
    const o = $('oLoading');
    if (err) { o.textContent = 'Could not load the voices. Reload the page to try again.'; return; }
    if (S.samplesReady && S.stemsReady) { o.textContent = ''; return; }
    o.textContent = 'Loading the voices… ' + Math.round((loads.samples * 0.4 + loads.stems * 0.6) * 100) + '%';
  }
  choir.load('media/samples/', (f) => { loads.samples = f; showLoading(); })
    .then(() => { S.samplesReady = true; loads.samples = 1; showLoading(); }).catch((e) => { console.error(e); showLoading(e); });
  stems.load('media/stems/', (f) => { loads.stems = f; showLoading(); })
    .then(() => { S.stemsReady = true; loads.stems = 1; showLoading(); rollDirty = true; updateOriginalTime(); if (S.wantPlay && S.view === 'original') playOriginal(); S.wantPlay = false; }).catch((e) => { console.error(e); showLoading(e); });
  // saving files is a viewer capability: it may arrive late, or not at all (then the save buttons stay hidden)
  (function hookDownloads(tries) {
    if (window.claude && window.claude.use) {
      window.claude.use('downloads').then((d) => { S.downloads = d; refreshMix(); if (d && H.arr) $('hSave').hidden = false; }).catch(() => {});
    } else if (tries > 0) setTimeout(() => hookDownloads(tries - 1), 1500);
  })(8);

  // ------------------------------------------------------------ stage: now-singing + pitch strip
  let nowKey = '';
  function setNow(chord, sub, tag) {
    const k = chord + '|' + sub + '|' + tag;
    if (k === nowKey) return; nowKey = k;
    $('nowChord').textContent = chord; $('nowSub').textContent = sub; $('nowTag').textContent = tag;
  }
  const strip = $('strip'), sg = strip.getContext('2d');
  function fitCanvas(c) {
    const dpr = Math.min(2, window.devicePixelRatio || 1), w = Math.round(c.clientWidth * dpr), h = Math.round(c.clientHeight * dpr);
    if (w && h && (c.width !== w || c.height !== h)) { c.width = w; c.height = h; return true; }
    return false;
  }
  function rr(g, x, y, w, h, r) { r = Math.min(r, w / 2, h / 2); g.beginPath(); g.moveTo(x + r, y); g.arcTo(x + w, y, x + w, y + h, r); g.arcTo(x + w, y + h, x, y + h, r); g.arcTo(x, y + h, x, y, r); g.arcTo(x, y, x + w, y, r); g.closePath(); }
  function drawStrip(levels) {
    const W = strip.width, Hh = strip.height, lo = 32.5, hi = 79.5, kw = W / (hi - lo), x = (m) => (m - lo) * kw;
    sg.clearRect(0, 0, W, Hh);
    for (let m = 33; m < 80; m++) {
      const black = [1, 3, 6, 8, 10].includes(m % 12);
      sg.fillStyle = black ? '#191420' : '#2b2438';
      sg.fillRect(x(m - 0.5) + 1, 0, kw - 2, Hh);
      if (m % 12 === 0) { sg.fillStyle = COL.dim; sg.font = '600 ' + Math.round(Hh * 0.2) + 'px ' + BODY; sg.textAlign = 'center'; sg.fillText('C' + (m / 12 - 1), x(m), Hh - 5); }
    }
    for (let v = 0; v < NV; v++) {
      const p = S.pitches[v]; if (p == null) continue;
      const lv = levels[v], h = Hh * (0.3 + 0.55 * lv);
      sg.globalAlpha = 0.3 + 0.7 * lv; sg.fillStyle = VC[v];
      rr(sg, x(p) - kw * 0.38, Hh * 0.72 - h, kw * 0.76, h, 5); sg.fill();
    }
    sg.globalAlpha = 1;
  }

  // ------------------------------------------------------------ mixer / solo
  const mixRows = [];
  function buildMixer() {
    const box = $('mixer');
    for (let v = NV - 1; v >= 0; v--) {
      const row = el('div', 'mix'); row.style.setProperty('--voice', 'var(--v' + v + ')');
      const s = el('button', null, 'S'), m = el('button', null, 'M'), vol = el('input');
      s.type = m.type = 'button'; s.id = 'mixS' + v; m.id = 'mixM' + v; s.title = 'Solo ' + A.VOICE_NAMES[v]; m.title = 'Mute ' + A.VOICE_NAMES[v];
      vol.type = 'range'; vol.min = 0; vol.max = 1.6; vol.step = 0.01; vol.value = 1; vol.id = 'mixV' + v; vol.setAttribute('aria-label', A.VOICE_NAMES[v] + ' volume');
      s.addEventListener('click', (e) => toggleSolo(v, e.shiftKey));
      m.addEventListener('click', () => { choir.setVoiceMix(v, { muted: !choir.voices[v].muted }); refreshMix(); });
      vol.addEventListener('input', () => choir.setVoiceMix(v, { volume: +vol.value }));
      row.append(el('i'), el('b', null, A.VOICE_NAMES[v]), s, m, vol); box.appendChild(row);
      mixRows[v] = { s, m, vol };
    }
  }
  function toggleSolo(v, add) {
    const was = choir.voices[v].solo;
    if (!add) choir.voices.forEach((c) => { c.solo = false; });
    choir.setVoiceMix(v, { solo: !was });
    refreshMix();
  }
  function soloList() { return choir.voices.filter((c) => c.solo).map((c) => c.index); }
  function refreshMix() {
    const solos = soloList();
    for (let v = 0; v < NV; v++) {
      const c = choir.voices[v];
      tiles.setFlags(v, { muted: c.muted || (solos.length && !c.solo), solo: c.solo, out: !S.inUse.has(v) });
      if (mixRows[v]) { mixRows[v].s.setAttribute('aria-pressed', c.solo ? 'true' : 'false'); mixRows[v].m.setAttribute('aria-pressed', c.muted ? 'true' : 'false'); }
    }
    $('oUnsolo').hidden = !solos.length && !choir.voices.some((c) => c.muted);
    $('oSave').hidden = !(S.downloads && solos.length === 1);
    if (solos.length === 1) $('oSave').textContent = 'Save the ' + A.VOICE_NAMES[solos[0]].toLowerCase() + ' part as video';
    rollDirty = true;
  }
  function onTileTap(v, ev) {
    unlock();
    toggleSolo(v, ev.shiftKey);
    if (S.view === 'original' && S.stemsReady && !stems.playing) playOriginal();
  }
  $('oUnsolo').addEventListener('click', () => { choir.voices.forEach((c) => { c.solo = false; c.muted = false; }); choir._applyMix(); refreshMix(); });
  $('oSave').addEventListener('click', async () => {
    const solos = soloList(); if (solos.length !== 1 || !S.downloads) return;
    const v = solos[0], name = 'voice-' + (v + 1) + '-' + (v === 0 ? 'bass' : v === 8 ? 'melody' : 'harmony') + '.mp4';
    const b = $('oSave'); b.disabled = true;
    try {
      const res = await fetch('media/parts/' + name); if (!res.ok) throw new Error('missing');
      await S.downloads.save({ filename: 'choir-of-one-' + name, data: await res.blob() });
    } catch (e) { if (!e || e.code !== 'declined') console.warn('save failed', e); }
    b.disabled = false;
  });

  // ------------------------------------------------------------ view: the original
  let score = null, rollDirty = true, rollStatic = null, segIdx = 0;
  const roll = $('roll');
  fetch('media/score.json').then((r) => r.json()).then((j) => {
    let lastOff = j.tuningCents / 100;
    score = j.segments.map((s) => {
      // the pitch drifts slowly during the take, so each chord is read against its own tuning,
      // followed from the chord before it (never jumping to the neighbouring semitone)
      let cs = 0, sn = 0;
      s.notes.forEach((n) => { if (n != null) { cs += Math.cos(2 * Math.PI * n); sn += Math.sin(2 * Math.PI * n); } });
      let off = Math.atan2(sn, cs) / (2 * Math.PI);
      off += Math.round(lastOff - off); lastOff = off;
      const ints = s.notes.map((n) => (n == null ? null : Math.round(n - off)));
      const present = ints.filter((n) => n != null), pcs = Array.from(new Set(present.map((n) => ((n % 12) + 12) % 12)));
      let symbol = '';
      let chord = null;
      try { const id = T.identify(pcs, present.length ? ((present[0] % 12) + 12) % 12 : undefined); if (id) { symbol = id.symbol; if (id.chord) chord = id.chord; else if (id.root != null && id.type) chord = { root: id.root, type: id.type }; } } catch (e) { /* unnamed */ }
      return { t0: s.t0, t1: s.t1, notes: s.notes, ints, symbol, chord, cents: Math.round(off * 100), names: ints.map((n) => (n == null ? '' : T.midiName(n))) };
    });
    rollDirty = true;
  }).catch((e) => console.error(e));

  function drawRollStatic() {
    const W = roll.width, Hh = roll.height;
    const c = rollStatic && rollStatic.width === W && rollStatic.height === Hh ? rollStatic : document.createElement('canvas');
    c.width = W; c.height = Hh; rollStatic = c;
    const g = c.getContext('2d'); g.clearRect(0, 0, W, Hh);
    if (!score) return;
    const dur = stems.duration || 56.9, top = Hh * 0.2, bot = Hh * 0.1, lo = 35.5, hi = 71.5;
    const x = (t) => t / dur * W, y = (m) => top + (1 - (m - lo) / (hi - lo)) * (Hh - top - bot);
    const solos = soloList();
    g.font = '500 ' + Math.round(Hh * 0.034) + 'px ' + BODY; g.textBaseline = 'middle';
    [36, 48, 60].forEach((m) => { g.strokeStyle = COL.ink3; g.lineWidth = 1; g.beginPath(); g.moveTo(0, y(m)); g.lineTo(W, y(m)); g.stroke(); g.fillStyle = COL.dim; g.textAlign = 'left'; g.fillText('C' + (m / 12 - 1), 6, y(m) - Hh * 0.028); });
    for (let t = 10; t < dur; t += 10) { g.fillStyle = COL.dim; g.textAlign = 'center'; g.fillText(fmt(t), x(t), Hh - bot * 0.45); }
    const lw = Math.max(3, Hh * 0.017), rowEnd = [-1e9, -1e9]; let labelStart = 0;
    score.forEach((s) => {
      const xa = x(s.t0), xb = x(s.t1);
      g.strokeStyle = COL.line; g.lineWidth = 1; g.beginPath(); g.moveTo(xa, top * 0.92); g.lineTo(xa, Hh - bot); g.stroke();
      if (s.symbol) {
        // names sit on two staggered rows so that short chords can keep theirs
        const size = Math.round(Hh * 0.05); g.font = '800 ' + size + 'px ' + DISPLAY;
        const w = g.measureText(s.symbol).width;
        for (let r = 0; r < 2; r++) {
          const row = (r + labelStart) % 2;
          if (xa + 5 + w > W - 3) break;
          if (xa + 5 >= rowEnd[row] + size * 0.5) { g.fillStyle = COL.paper; g.textAlign = 'left'; g.fillText(s.symbol, xa + 5, top * (row ? 0.74 : 0.34)); rowEnd[row] = xa + 5 + w; labelStart = (row + 1) % 2; break; }
        }
      }
      s.notes.forEach((n, v) => {
        if (n == null) return;
        const c2 = choir.voices[v], off = (solos.length && !c2.solo) || c2.muted;
        g.globalAlpha = off ? 0.16 : 1; g.strokeStyle = VC[v]; g.lineWidth = lw; g.lineCap = 'round';
        g.beginPath(); g.moveTo(xa + lw * 0.9, y(n)); g.lineTo(Math.max(xa + lw, xb - lw * 0.9), y(n)); g.stroke();
      });
      g.globalAlpha = 1;
    });
  }
  function drawRoll() {
    if (fitCanvas(roll)) rollDirty = true;
    if (rollDirty) { drawRollStatic(); rollDirty = false; }
    const g = roll.getContext('2d'); g.clearRect(0, 0, roll.width, roll.height);
    if (rollStatic) g.drawImage(rollStatic, 0, 0);
    const dur = stems.duration || 56.9, px = stems.position / dur * roll.width;
    g.fillStyle = COL.hot; g.fillRect(px - 1.5, 0, 3, roll.height);
  }
  function seekFromPointer(canvas, ev, fn) {
    const r = canvas.getBoundingClientRect();
    fn(clamp((ev.clientX - r.left) / r.width, 0, 1), clamp((ev.clientY - r.top) / r.height, 0, 1));
  }
  function dragSeek(canvas, fn) {
    let down = false;
    canvas.addEventListener('pointerdown', (e) => { down = true; try { canvas.setPointerCapture(e.pointerId); } catch (x) { /* fine */ } seekFromPointer(canvas, e, fn); });
    canvas.addEventListener('pointermove', (e) => { if (down) seekFromPointer(canvas, e, fn); });
    const up = () => { down = false; }; canvas.addEventListener('pointerup', up); canvas.addEventListener('pointercancel', up);
  }
  dragSeek(roll, (fx) => { if (!S.stemsReady) return; stems.seek(fx * stems.duration); updateOriginalTime(); });

  function playOriginal() {
    if (!S.stemsReady) { S.wantPlay = true; unlock(); return; }
    unlock().then(() => { stems.loop = $('oLoop').getAttribute('aria-pressed') === 'true'; stems.play(); updateOriginalButtons(); });
  }
  function pauseOriginal() { stems.stop(); updateOriginalButtons(); }
  function updateOriginalButtons() { $('oPlay').textContent = stems.playing ? 'Pause' : 'Play the nine parts'; }
  function updateOriginalTime() { $('oTime').textContent = fmt(stems.position) + ' / ' + fmt(stems.duration || 56.9); }
  stems.onEnded = () => { updateOriginalButtons(); };
  $('oPlay').addEventListener('click', () => (stems.playing ? pauseOriginal() : playOriginal()));
  $('oLoop').addEventListener('click', () => {
    const on = $('oLoop').getAttribute('aria-pressed') !== 'true'; $('oLoop').setAttribute('aria-pressed', on ? 'true' : 'false');
    stems.loop = on; if (stems.playing) { const p = stems.position; stems.play(p); }
  });
  function frameOriginal(levels) {
    const pos = stems.position;
    if (score) {
      if (!(score[segIdx] && pos >= score[segIdx].t0 && pos < score[segIdx].t1)) { segIdx = score.findIndex((s) => pos >= s.t0 && pos < s.t1); }
      const s = score[segIdx];
      if (s) {
        for (let v = 0; v < NV; v++) { S.pitches[v] = s.notes[v]; tiles.setNote(v, levels[v] > 0.12 ? s.names[v] : ''); }
        setNow(s.symbol || '…', s.names.filter(Boolean).join('  '), 'the original · ' + fmt(pos));
      } else { for (let v = 0; v < NV; v++) { S.pitches[v] = null; tiles.setNote(v, ''); } }
    }
    if (stems.playing) updateOriginalTime();
    drawRoll();
  }

  // ------------------------------------------------------------ view: chord lab
  const lab = { chord: { root: 3, type: 'm11' }, notes: [], cents: null, voices: 9, voicing: 'auto', tuning: 'equal', spice: 0.6, sounding: false, octave: 60, prog: null, style: 'collier', tempo: 66, loop: false, timers: [], step: -1, lastSymbol: '', playing: false };
  const FAMILIES = [['major', 'Major'], ['minor', 'Minor'], ['dominant', 'Dominant'], ['suspended', 'Suspended'], ['diminished', 'Diminished'], ['other', 'Other']];
  const rootChips = [], typeChips = {};
  function buildLab() {
    for (let pc = 0; pc < 12; pc++) {
      const b = el('button', 'chip root', T.NOTE_NAMES[pc]); b.type = 'button'; b.id = 'root' + pc;
      b.addEventListener('click', () => labSing({ root: pc, type: lab.chord.type })); $('cRoots').appendChild(b); rootChips.push(b);
    }
    const types = Object.keys(T.CHORD_TYPES).map((k) => T.CHORD_TYPES[k]).filter((t) => !t.alias);
    FAMILIES.forEach(([fam, label]) => {
      const list = types.filter((t) => t.family === fam); if (!list.length) return;
      const row = el('div', 'fam'), chips = el('div', 'chips'); row.append(el('span', null, label), chips);
      list.forEach((t) => {
        const b = el('button', 'chip', t.symbol || 'major'); b.type = 'button'; b.title = t.name; b.id = 'type-' + t.id.replace(/[^a-z0-9]/gi, '_');
        b.addEventListener('click', () => labSing({ root: lab.chord.root, type: t.id })); chips.appendChild(b); typeChips[t.id] = b;
      });
      $('cTypes').appendChild(row);
    });
    const names = { auto: 'Automatic', close: 'Close harmony', drop2: 'Drop 2', spread: 'Wide spread', quartal: 'Stacked fourths', cluster: 'Cluster', gospel: 'Gospel', collier: 'Collier stack' };
    ['auto'].concat(T.STYLES.filter((s) => s !== 'auto')).forEach((s) => { const o = el('option', null, names[s] || s); o.value = s; $('cVoicing').appendChild(o); });
    for (let n = 3; n <= 9; n++) { const o = el('option', null, n + ' of him'); o.value = n; if (n === 9) o.selected = true; $('cVoices').appendChild(o); }
    $('cVoicing').addEventListener('change', () => { lab.voicing = $('cVoicing').value; labSing(lab.chord, { fresh: true }); });
    $('cVoices').addEventListener('change', () => { lab.voices = +$('cVoices').value; labSing(lab.chord, { fresh: true }); });
    $('cTuning').addEventListener('change', () => { lab.tuning = $('cTuning').value; labSing(lab.chord, { notes: lab.notes.length ? lab.notes : null }); });
    $('cSpice').addEventListener('input', () => { lab.spice = +$('cSpice').value; $('oSpice').textContent = Math.round(lab.spice * 100); });
    $('cSing').addEventListener('click', () => labSing(lab.chord, { notes: lab.notes.length === lab.voices ? lab.notes : null }));
    $('cRandom').addEventListener('click', () => labSing(T.randomChord({ spice: lab.spice, rng }), {}));
    $('cRevoice').addEventListener('click', () => {
      const styles = T.STYLES.filter((s) => s !== 'auto' && s !== lab._lastStyle); const st = styles[Math.floor(rng() * styles.length) % styles.length];
      lab._lastStyle = st; labSing(lab.chord, { fresh: true, style: st, note: (names[st] || st).toLowerCase() + ' voicing' });
    });
    $('cStop').addEventListener('click', hush);

    T.PROGRESSION_STYLES.forEach((s) => {
      const b = el('button', 'chip', s.name); b.type = 'button'; b.id = 'gstyle-' + s.id; b.setAttribute('aria-pressed', s.id === lab.style ? 'true' : 'false');
      b.addEventListener('click', () => { lab.style = s.id; Array.from($('gStyles').children).forEach((c) => c.setAttribute('aria-pressed', c === b ? 'true' : 'false')); $('gStyleHint').textContent = s.description; makeProg(); });
      $('gStyles').appendChild(b);
      if (s.id === lab.style) $('gStyleHint').textContent = s.description;
    });
    const any = el('option', null, 'Random key'); any.value = 'any'; $('gKey').appendChild(any);
    ['major', 'minor'].forEach((mode) => { for (let pc = 0; pc < 12; pc++) { const o = el('option', null, T.NOTE_NAMES[pc] + ' ' + mode); o.value = pc + ':' + mode; $('gKey').appendChild(o); } });
    $('gTempo').addEventListener('input', () => { lab.tempo = +$('gTempo').value; $('oTempo').textContent = lab.tempo; });
    $('gMake').addEventListener('click', makeProg);
    $('gClip').addEventListener('click', clipProg);
    $('gPlay').addEventListener('click', () => { if (lab.prog) playProg(0); else makeProg(); });
    $('gLoop').addEventListener('click', () => { lab.loop = !lab.loop; $('gLoop').setAttribute('aria-pressed', lab.loop ? 'true' : 'false'); });
    for (let m = 60; m <= 74; m++) {
      const b = el('button', 'chip root', T.midiName(m)); b.type = 'button'; b.id = 'note' + m; b.style.minWidth = '48px';
      b.addEventListener('click', () => oneNote(m)); $('nNotes').appendChild(b);
    }
    showLabSelection();
  }
  function showLabSelection() {
    rootChips.forEach((b, pc) => b.setAttribute('aria-pressed', pc === lab.chord.root ? 'true' : 'false'));
    Object.keys(typeChips).forEach((id) => typeChips[id].setAttribute('aria-pressed', id === lab.chord.type ? 'true' : 'false'));
  }
  function labVoice(chord, o) {
    const prev = (o.fresh || lab.notes.length !== lab.voices) ? null : lab.notes;
    return T.voice(chord, { voices: lab.voices, style: o.style || lab.voicing, prev: prev || undefined, spice: lab.spice, rng });
  }
  /* Sing one chord now (or at o.time). o.notes fixes the voicing; otherwise it is voice-led from the last one. */
  function labSing(chord, o) {
    o = o || {};
    if (!S.samplesReady) { setNow(T.chordSymbol(chord), 'Still loading the voices. Try again in a moment.', 'chord lab'); return; }
    if (!o.fromProg) stopProg();
    unlock();
    let notes = o.notes || labVoice(chord, o);
    if (!notes || !notes.length) return;
    const cents = o.cents || (lab.tuning === 'just' ? T.justOffsets(chord, notes) : null);
    choir.setTuning(440);
    choir.playChord(notes, { cents, legato: lab.sounding, time: o.time, vel: 0.8 });
    lab.sounding = true;
    const show = () => {
      lab.chord = { root: chord.root, type: chord.type }; if (chord.bass != null) lab.chord.bass = chord.bass;
      lab.notes = notes; lab.cents = cents;
      const map = A.voiceMapFor(notes.length); S.inUse = new Set(map);
      for (let v = 0; v < NV; v++) { S.pitches[v] = null; tiles.setNote(v, ''); }
      notes.forEach((n, i) => { S.pitches[map[i]] = n + (cents ? (cents[i] || 0) / 100 : 0); tiles.setNote(map[i], T.midiName(Math.round(n))); });
      const sym = o.symbol || T.chordSymbol(chord), type = T.CHORD_TYPES[chord.type];
      lab.lastSymbol = sym;
      const bits = [o.comment || (type ? type.name : ''), o.note, notes.map((n) => T.midiName(Math.round(n))).join('  ')].filter(Boolean);
      setNow(sym, bits.join(' · '), o.tag || (lab.tuning === 'just' ? 'just intonation' : 'chord lab'));
      showLabSelection(); refreshMix(); markStep(o.index == null ? -1 : o.index);
    };
    if (o.time != null) lab.timers.push(setTimeout(show, Math.max(0, (o.time - ctx.currentTime) * 1000))); else show();
  }
  function hush() { stopProg(); choir.allOff(0.5); lab.sounding = false; }
  function stopProg() { lab.timers.forEach(clearTimeout); lab.timers = []; lab.playing = false; }
  function markStep(i) { lab.step = i; Array.from($('gSteps').children).forEach((c, k) => c.classList.toggle('is-on', k === i)); }
  function makeProg() {
    if (!S.samplesReady) return;
    const kv = $('gKey').value;
    const key = kv === 'any' ? { tonic: Math.floor(rng() * 12) % 12, mode: rng() < 0.3 ? 'minor' : 'major' } : { tonic: +kv.split(':')[0], mode: kv.split(':')[1] };
    let prog;
    try {
      prog = T.generateProgression({ style: lab.style, key, length: +$('gLen').value, spice: lab.spice, voices: lab.voices, voicingStyle: lab.voicing, rng });
    } catch (e) { console.error(e); return; }
    showProg(prog, prog.name + ' in ' + T.keyName(prog.key || key));
    playProg(0);
  }
  function showProg(prog, title) {
    lab.prog = prog;
    $('gTitle').textContent = title;
    const box = $('gSteps'); box.textContent = '';
    prog.steps.forEach((s, i) => {
      const b = el('button', 'step'); b.type = 'button'; b.id = 'step' + i;
      b.append(el('b', null, s.symbol), el('span', 'rn', s.roman || ''), el('small', null, s.comment || ''));
      b.addEventListener('click', () => { stopProg(); labSing(s.chord, { notes: s.notes, cents: s.cents, symbol: s.symbol, comment: s.comment, tag: s.roman, index: i }); });
      box.appendChild(b);
    });
  }
  /* The clip's own opening, note for note and at his pitch, sung by the sampler: the quickest
   * way to hear how close the rebuilt voices come to the recording in the first tab. */
  function clipProg() {
    if (!S.samplesReady || !score) return;
    const steps = [];
    score.slice(0, 12).forEach((s) => {
      if (s.ints.some((n) => n == null)) return;
      steps.push({ chord: s.chord || { root: ((s.ints[0] % 12) + 12) % 12, type: 'm11' }, symbol: s.symbol || '…', roman: '', seconds: s.t1 - s.t0,
        notes: s.ints.slice(), cents: s.notes.map((n, i) => Math.round((n - s.ints[i]) * 100)), comment: s.t1 - s.t0 < 1 ? 'passing chord' : 'as he sings it' });
    });
    showProg({ name: 'The clip\'s own chords', steps }, 'The clip\'s own chords, at his pitch and pace');
    playProg(0);
  }
  function playProg(from) {
    if (!lab.prog) return;
    stopProg(); unlock();
    const steps = lab.prog.steps, spb = 60 / lab.tempo; let at = ctx.currentTime + 0.15;
    lab.playing = true;
    for (let i = from || 0; i < steps.length; i++) {
      const s = steps[i], when = at;
      lab.timers.push(setTimeout(() => labSing(s.chord, { notes: s.notes, cents: s.cents, symbol: s.symbol, comment: s.comment, tag: s.roman || 'progression', time: when, fromProg: true, index: i }), Math.max(0, (when - ctx.currentTime - 0.12) * 1000)));
      at += s.seconds != null ? s.seconds : (s.beats || 4) * spb;
    }
    lab.timers.push(setTimeout(() => {
      if (lab.loop) playProg(0);
      else { choir.allOff(1.4); lab.sounding = false; lab.playing = false; markStep(-1); }
    }, Math.max(0, (at - ctx.currentTime - (lab.loop ? 0.15 : 0)) * 1000)));
  }
  function oneNote(midi) {
    if (!S.samplesReady) return;
    stopProg();
    let list = [];
    try { list = T.reharmonizeNote(midi, { count: 6, voices: lab.voices, spice: lab.spice, rng }) || []; } catch (e) { console.error(e); }
    if (!list.length) return;
    const fresh = list.filter((s) => s.symbol !== lab.lastSymbol);
    const pick = (fresh.length ? fresh : list)[Math.floor(rng() * (fresh.length || list.length)) % (fresh.length || list.length)];
    labSing(pick.chord, { notes: pick.notes, cents: pick.cents, symbol: pick.symbol, comment: pick.comment, tag: T.midiName(midi) + ' on top' });
  }
  const KEYMAP = { a: 0, w: 1, s: 2, e: 3, d: 4, f: 5, t: 6, g: 7, y: 8, h: 9, u: 10, j: 11, k: 12, o: 13, l: 14 };

  // ------------------------------------------------------------ view: harmonise a song
  const H = { autoGain: 1, balToken: 0, buffer: null, name: '', analysis: null, arr: null, playing: false, offset: 0, t0: 0, src: null, hasVideo: false, url: null, worker: null, jobId: 0, byVoice: [], ptr: [], dirty: true, page: -1, stat: null,
    opts: { voices: 9, style: 'collier', spice: 0.65, density: 0.5, tuning: 'equal', follow: true, seed: 1 } };
  const hLine = $('hLine'), userVideo = $('userVideo');
  const QUAL = { maj: '', min: 'm', dom7: '7', maj7: 'maj7', min7: 'm7', dim: 'dim', hdim: 'm7♭5', sus4: 'sus4', N: '' };
  const hMsg = (text, err) => { const m = $('hMsg'); m.textContent = text; m.classList.toggle('err', !!err); };
  const hBar = (f) => { const b = $('hBar'); b.hidden = f == null; if (f != null) b.firstElementChild.style.width = Math.round(clamp(f, 0, 1) * 100) + '%'; };
  const STAGE_WORDS = { decode: 'Reading the audio', resample: 'Reading the audio', onsets: 'Finding the beat', beats: 'Finding the beat', spectrum: 'Listening for the notes', chords: 'Working out the chords', melody: 'Following the tune', done: 'Writing the parts' };

  function buildHarmonize() {
    [6, 9].forEach((n) => { const b = el('button', 'chip', n + ' of him'); b.type = 'button'; b.id = 'hv' + n; b.dataset.n = n; b.addEventListener('click', () => { H.opts.voices = n; syncHChips(); rearrange(); }); $('hVoices').appendChild(b); });
    [['collier', 'Collier'], ['pad', 'Slow pads'], ['rhythmic', 'Rhythmic'], ['bells', 'Bells']].forEach(([id, name]) => { const b = el('button', 'chip', name); b.type = 'button'; b.id = 'hs-' + id; b.dataset.s = id; b.addEventListener('click', () => { H.opts.style = id; syncHChips(); rearrange(); }); $('hStyle').appendChild(b); });
    syncHChips();
    $('hSpice').addEventListener('input', () => { H.opts.spice = +$('hSpice').value; $('oHSpice').textContent = Math.round(H.opts.spice * 100); rearrangeSoon(); });
    $('hDensity').addEventListener('input', () => { H.opts.density = +$('hDensity').value; $('oHDensity').textContent = Math.round(H.opts.density * 100); rearrangeSoon(); });
    $('hSongVol').addEventListener('input', () => { $('oHSong').textContent = Math.round(+$('hSongVol').value * 100); applyHVolumes(); });
    $('hChoirVol').addEventListener('input', () => { $('oHChoir').textContent = Math.round(+$('hChoirVol').value * 100); applyHVolumes(); });
    $('hTuning').addEventListener('change', () => { H.opts.tuning = $('hTuning').value; rearrange(); });
    $('hFollow').addEventListener('click', () => { H.opts.follow = !H.opts.follow; $('hFollow').setAttribute('aria-pressed', H.opts.follow ? 'true' : 'false'); rearrange(); });
    $('hReroll').addEventListener('click', () => { H.opts.seed = (H.opts.seed * 7919 + 13) % 100003; rearrange(); });
    $('hPick').addEventListener('click', () => $('hFile').click());
    $('hFile').addEventListener('change', () => { const f = $('hFile').files[0]; if (f) loadFile(f); $('hFile').value = ''; });
    $('hDemo').addEventListener('click', loadDemo);
    const drop = $('hDrop');
    ['dragenter', 'dragover'].forEach((n) => drop.addEventListener(n, (e) => { e.preventDefault(); drop.classList.add('is-over'); }));
    ['dragleave', 'drop'].forEach((n) => drop.addEventListener(n, (e) => { e.preventDefault(); drop.classList.remove('is-over'); }));
    drop.addEventListener('drop', (e) => { const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0]; if (f) loadFile(f); });
    ['dragover', 'drop'].forEach((n) => window.addEventListener(n, (e) => { e.preventDefault(); if (n === 'drop' && S.view !== 'harmonize') { const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0]; if (f) { setView('harmonize'); loadFile(f); } } }));
    $('hPlay').addEventListener('click', () => (H.playing ? hPause() : hPlay()));
    $('hSave').addEventListener('click', saveMix);
    dragSeek(hLine, (fx, fy) => {
      if (!H.buffer) return;
      const dur = H.buffer.duration, w = hWindow();
      hSeek(fy < 0.2 ? fx * dur : w.a + fx * (w.b - w.a));
    });
  }
  function syncHChips() {
    Array.from($('hVoices').children).forEach((b) => b.setAttribute('aria-pressed', +b.dataset.n === H.opts.voices ? 'true' : 'false'));
    Array.from($('hStyle').children).forEach((b) => b.setAttribute('aria-pressed', b.dataset.s === H.opts.style ? 'true' : 'false'));
  }
  const SONG_HEADROOM = 0.85;
  function applyHVolumes() {
    const t = ctx.currentTime, inH = S.view === 'harmonize';
    choir.songBus.gain.setTargetAtTime(+$('hSongVol').value * SONG_HEADROOM, t, 0.03);
    choir.choirBus.gain.setTargetAtTime(inH ? +$('hChoirVol').value * (H.autoGain || 1) : 1, t, 0.05);
  }
  /* Songs arrive at very different loudness. Sing the busiest 40 seconds silently, measure the choir
   * against the recording there, and set the choir so it sits a little under the song. */
  async function autoBalance() {
    if (!H.buffer || !H.arr || !H.arr.events.length) return;
    const token = ++H.balToken, buf = H.buffer, dur = buf.duration, span = Math.min(40, dur);
    let a = 0;
    if (dur > span && H.analysis.energy && H.analysis.energy.length) {
      const en = H.analysis.energy; let best = -1;
      for (let s0 = 0; s0 + span <= dur; s0 += 5) { let e = 0, n = 0; en.forEach((p) => { if (p.t >= s0 && p.t < s0 + span) { e += p.rms * p.rms; n++; } }); const m = n ? e / n : 0; if (m > best) { best = m; a = s0; } }
    }
    const b = a + span;
    const events = H.arr.events.filter((e) => e.end > a + 0.05 && e.start < b - 0.05).map((e) => Object.assign({}, e, { start: Math.max(e.start, a) - a, end: Math.min(e.end, b) - a, glideFrom: e.start < a ? null : e.glideFrom }));
    if (!events.length) return;
    let rendered;
    try { rendered = await A.renderOffline({ samplesFrom: choir, events, voiceCount: H.arr.voices || H.opts.voices, song: null, params: Object.assign({}, choir.params), duration: span, sampleRate: 22050 }); }
    catch (e) { console.warn('balance skipped', e); return; }
    if (token !== H.balToken) return;
    const power = (bf, t0, t1) => { let e = 0, n = 0; for (let c = 0; c < bf.numberOfChannels; c++) { const d = bf.getChannelData(c), i1 = Math.min(d.length, Math.floor(t1 * bf.sampleRate)); for (let i = Math.floor(t0 * bf.sampleRate); i < i1; i += 2) { e += d[i] * d[i]; n++; } } return n ? e / n : 0; };
    const pc = power(rendered, 0, span), ps = power(buf, a, b) * SONG_HEADROOM * SONG_HEADROOM;
    if (pc > 1e-9 && ps > 1e-9) { H.autoGain = clamp(Math.sqrt(ps / pc) * 0.7, 0.05, 2.5); applyHVolumes(); }   // 0.7: the choir sits 3 dB under the song
  }
  function decode(ab) { return new Promise((res, rej) => { const p = ctx.decodeAudioData(ab, res, rej); if (p && p.catch) p.catch(rej); }); }

  async function loadFile(file) {
    hPause(); unlock();
    hMsg('Reading ' + file.name + '…'); hBar(0.03);
    if (file.size > 400 * 1024 * 1024) { hMsg('That file is over 400 MB, which is too much to hold in the browser. Try a shorter clip or an audio-only export.', true); hBar(null); return; }
    let buffer;
    try { buffer = await decode(await file.arrayBuffer()); }
    catch (e) { hMsg('This browser could not read the sound in that file. An MP3, WAV or MP4 usually works.', true); hBar(null); return; }
    const isVideo = /^video\//.test(file.type) || /\.(mp4|mov|m4v|webm|mkv)$/i.test(file.name);
    useBuffer(buffer, file.name, isVideo ? file : null);
  }
  async function loadDemo() {
    hPause(); unlock(); hMsg('Playing a plain piano tune into it…'); hBar(0.03);
    try { useBuffer(await makeDemoSong(), 'Plain piano tune (Amazing Grace)', null); } catch (e) { console.error(e); hMsg('Could not build the demo tune in this browser.', true); hBar(null); }
  }
  function useBuffer(buffer, name, videoFile) {
    H.autoGain = 1; H.balToken++;
    H.buffer = buffer; H.name = name; H.analysis = null; H.arr = null; H.offset = 0; H.dirty = true;
    if (H.url) { URL.revokeObjectURL(H.url); H.url = null; }
    H.hasVideo = !!videoFile;
    if (videoFile) { H.url = URL.createObjectURL(videoFile); userVideo.src = H.url; userVideo.hidden = false; userVideo.onerror = () => { userVideo.hidden = true; H.hasVideo = false; }; }
    else { userVideo.removeAttribute('src'); userVideo.hidden = true; try { userVideo.load(); } catch (e) { /* fine */ } }
    $('hWork').hidden = true;
    // mono mix for the analyser
    const n = buffer.length, mono = new Float32Array(n), chs = buffer.numberOfChannels;
    for (let c = 0; c < chs; c++) { const d = buffer.getChannelData(c); for (let i = 0; i < n; i++) mono[i] += d[i]; }
    if (chs > 1) for (let i = 0; i < n; i++) mono[i] /= chs;
    if (H.worker) H.worker.terminate();
    const id = ++H.jobId; let w;
    try { w = new Worker('js/analyze-worker.js'); } catch (e) { hMsg('This browser would not start the analyser.', true); hBar(null); return; }
    H.worker = w;
    w.onmessage = (ev) => {
      const m = ev.data; if (!m || m.id !== id) return;
      if (m.type === 'progress') { hMsg((STAGE_WORDS[m.stage] || 'Listening') + '…'); hBar(0.08 + 0.9 * (m.fraction || 0)); }
      else if (m.type === 'result') { w.terminate(); H.worker = null; onAnalysis(m.result); }
      else if (m.type === 'error') { w.terminate(); H.worker = null; hMsg('The analyser gave up on this file: ' + m.message, true); hBar(null); }
    };
    w.onerror = (e) => { hMsg('The analyser stopped unexpectedly.', true); hBar(null); console.error(e); };
    w.postMessage({ type: 'analyze', id, pcm: mono, sampleRate: buffer.sampleRate, options: {} }, [mono.buffer]);
  }
  function onAnalysis(an) {
    H.analysis = an; hBar(null);
    hMsg('Ready: ' + H.name + '. Drop another file to replace it.');
    $('hWork').hidden = false;
    rearrange();
    if (S.downloads) $('hSave').hidden = false;
    updateHTime();
    try { $('hWork').scrollIntoView({ behavior: 'smooth', block: 'nearest' }); } catch (e) { /* fine */ }
  }
  let rearrangeTimer = null;
  function rearrangeSoon() { clearTimeout(rearrangeTimer); rearrangeTimer = setTimeout(rearrange, 160); }
  function rearrange() {
    if (!H.analysis) return;
    const o = H.opts; let arr;
    try { arr = HC.Arranger.arrange(H.analysis, { voices: o.voices, spice: o.spice, style: o.style, density: o.density, tuning: o.tuning, followMelody: o.follow, seed: o.seed }); }
    catch (e) { console.error(e); hMsg('Could not write parts for this song: ' + e.message, true); return; }
    // in the sustained styles a voice slides on to its next note, as he does; the rhythmic ones re-strike
    const tie = o.style === 'pad' || o.style === 'collier'; arr.events.forEach((e) => { e.tie = tie; });
    H.arr = arr;
    const n = arr.voices || o.voices, map = A.voiceMapFor(n);
    seq.setEvents(arr.events, n);
    H.byVoice = Array.from({ length: NV }, () => []);
    arr.events.forEach((e) => { const v = map[e.voice] == null ? e.voice : map[e.voice]; if (H.byVoice[v]) H.byVoice[v].push(e); });
    H.byVoice.forEach((l) => l.sort((a, b) => a.start - b.start)); H.ptr = new Array(NV).fill(0);
    let lo = 127, hi = 0; arr.events.forEach((e) => { if (e.midi < lo) lo = e.midi; if (e.midi > hi) hi = e.midi; });
    H.range = arr.events.length ? [lo - 2, hi + 2] : [40, 76];
    if (S.view === 'harmonize') { S.inUse = new Set(map); refreshMix(); }
    choir.setTuning(440);   // the arranger already writes its notes at the recording's own pitch
    const an = H.analysis, facts = $('hFacts'); facts.textContent = '';
    [['Key', T.pcName(an.key.tonic) + ' ' + an.key.mode], ['Tempo', Math.round(an.tempo) + ' bpm'], ['Tuning', (an.tuningCents >= 0 ? '+' : '−') + Math.abs(Math.round(an.tuningCents)) + ' cents'],
      ['Chords heard', String(an.chords.filter((c) => c.quality !== 'N').length)], ['Notes sung', String(arr.events.length)], ['Length', fmt(H.buffer.duration)]].forEach(([k, v]) => {
      const f = el('div', 'fact'); f.append(el('span', null, k), el('b', null, v)); facts.appendChild(f);
    });
    let text = ''; try { text = HC.Arranger.describe ? HC.Arranger.describe(arr) : (arr.summary || ''); } catch (e) { text = arr.summary || ''; }
    $('hSummary').textContent = Array.isArray(text) ? text.join(' ') : (typeof text === 'string' ? text : '');
    H.dirty = true;
    if (H.playing) seq.play(H.offset, H.t0);
    H.balancing = autoBalance();
  }
  function hPosition() { return H.playing ? Math.min(H.buffer.duration, H.offset + (ctx.currentTime - H.t0)) : H.offset; }
  function hPlay() {
    if (!H.buffer || !H.arr) return;
    unlock().then(() => {
      if (H.playing) return;
      if (H.offset >= H.buffer.duration - 0.2) H.offset = 0;
      applyHVolumes();
      const t0 = ctx.currentTime + 0.12, src = ctx.createBufferSource();
      src.buffer = H.buffer; src.connect(choir.songBus); src.start(t0, H.offset);
      src.onended = () => { if (H.src === src && H.playing && hPosition() >= H.buffer.duration - 0.15) { hPause(); H.offset = 0; updateHTime(); } };
      H.src = src; H.t0 = t0; H.playing = true; H.ptr = new Array(NV).fill(0);
      seq.play(H.offset, t0);
      if (H.hasVideo) { try { userVideo.currentTime = H.offset; userVideo.play().catch(() => {}); } catch (e) { /* fine */ } }
      $('hPlay').textContent = 'Pause';
    });
  }
  function hPause() {
    if (!H.playing) return;
    H.offset = hPosition(); H.playing = false;
    if (H.src) { H.src.onended = null; try { H.src.stop(); } catch (e) { /* fine */ } try { H.src.disconnect(); } catch (e) { /* fine */ } H.src = null; }
    seq.stop(); if (H.hasVideo) userVideo.pause();
    $('hPlay').textContent = 'Play with the choir';
  }
  function hSeek(t) {
    if (!H.buffer) return;
    const was = H.playing; hPause(); H.offset = clamp(t, 0, H.buffer.duration - 0.05); H.ptr = new Array(NV).fill(0);
    if (H.hasVideo) { try { userVideo.currentTime = H.offset; } catch (e) { /* fine */ } }
    updateHTime(); if (was) hPlay();
  }
  function updateHTime() { if (H.buffer) $('hTime').textContent = fmt(hPosition()) + ' / ' + fmt(H.buffer.duration); }
  function hWindow() {
    const dur = H.buffer.duration, span = dur <= 32 ? dur : 20, page = Math.min(Math.floor(hPosition() / span), Math.max(0, Math.ceil(dur / span) - 1));
    return { a: page * span, b: page * span + span, page, span };
  }
  function drawHStatic(w) {
    const W = hLine.width, Hh = hLine.height;
    const c = H.stat && H.stat.width === W && H.stat.height === Hh ? H.stat : document.createElement('canvas');
    c.width = W; c.height = Hh; H.stat = c;
    const g = c.getContext('2d'); g.clearRect(0, 0, W, Hh);
    const an = H.analysis, arr = H.arr, dur = H.buffer.duration; if (!an || !arr) return;
    const ovH = Hh * 0.16, rowH = Hh * 0.075, y1 = ovH + Hh * 0.035, y2 = y1 + rowH + 4, rollTop = y2 + rowH + Hh * 0.03, rollBot = Hh - Hh * 0.06;
    g.textBaseline = 'middle';
    // overview: loudness of the whole song
    let peak = 1e-6; an.energy.forEach((e) => { if (e.rms > peak) peak = e.rms; });
    g.fillStyle = '#4a3f61';
    const cols = Math.floor(W / 3), per = new Float32Array(cols);
    an.energy.forEach((e) => { const k = Math.min(cols - 1, Math.floor(e.t / dur * cols)); if (e.rms > per[k]) per[k] = e.rms; });
    for (let k = 0; k < cols; k++) { const h = Math.max(1, Math.sqrt(per[k] / peak) * ovH * 0.9); g.fillRect(k * 3, (ovH - h) / 2, 2, h); }
    // the stretch shown below
    g.fillStyle = 'rgba(255,197,61,.14)'; g.fillRect(w.a / dur * W, 0, (Math.min(w.b, dur) - w.a) / dur * W, ovH);
    g.strokeStyle = COL.hot; g.lineWidth = 1.5; g.strokeRect(w.a / dur * W + 0.75, 0.75, (Math.min(w.b, dur) - w.a) / dur * W - 1.5, ovH - 1.5);
    const x = (t) => (t - w.a) / w.span * W;
    // bar lines
    if (an.beats && an.downbeats) {
      g.strokeStyle = '#2f2740'; g.lineWidth = 1;
      an.downbeats.forEach((bi) => { const t = an.beats[bi]; if (t == null || t < w.a || t > w.b) return; g.beginPath(); g.moveTo(x(t), y1); g.lineTo(x(t), rollBot); g.stroke(); });
    }
    const label = (text, xa, xb, yy, hh, fill, ink, font) => {
      if (xb - xa < 3) return;
      g.fillStyle = fill; rr(g, xa + 1, yy, Math.max(2, xb - xa - 2), hh, 5); g.fill();
      if (!text) return;
      g.font = font; let tw = g.measureText(text).width;
      if (tw > xb - xa - 8) return;
      g.fillStyle = ink; g.textAlign = 'left'; g.fillText(text, xa + 6, yy + hh / 2 + 1);
    };
    const f1 = '600 ' + Math.round(rowH * 0.56) + 'px ' + BODY, f2 = '800 ' + Math.round(rowH * 0.66) + 'px ' + DISPLAY;
    an.chords.forEach((ch) => {
      if (ch.end <= w.a || ch.start >= w.b) return;
      const name = ch.quality === 'N' ? '' : T.pcName(ch.root) + (QUAL[ch.quality] == null ? '' : QUAL[ch.quality]) + (ch.bass != null && ch.bass !== ch.root ? '/' + T.pcName(ch.bass) : '');
      label(name, Math.max(0, x(ch.start)), Math.min(W, x(ch.end)), y1, rowH, COL.ink3, COL.dim, f1);
    });
    (arr.chords || []).forEach((ch) => {
      if (ch.end <= w.a || ch.start >= w.b) return;
      label(ch.symbol || '', Math.max(0, x(ch.start)), Math.min(W, x(ch.end)), y2, rowH, COL.paper, COL.ink, f2);
    });
    // every singer's line
    const lo = H.range[0], hi = H.range[1], y = (m) => rollBot - (m - lo) / (hi - lo) * (rollBot - rollTop);
    const lw = clamp((rollBot - rollTop) / (hi - lo) * 0.78, 2.5, 9);
    (an.melody || []).forEach((m) => {
      if (m.end <= w.a || m.start >= w.b) return;
      let mm = m.midi; while (mm > hi) mm -= 12; while (mm < lo) mm += 12;
      g.strokeStyle = 'rgba(245,239,230,.3)'; g.lineWidth = 1.5; g.setLineDash([3, 3]); g.beginPath(); g.moveTo(x(m.start), y(mm)); g.lineTo(x(m.end), y(mm)); g.stroke(); g.setLineDash([]);
    });
    for (let v = 0; v < NV; v++) {
      g.strokeStyle = VC[v]; g.lineWidth = lw; g.lineCap = 'round';
      (H.byVoice[v] || []).forEach((e) => {
        if (e.end <= w.a || e.start >= w.b) return;
        const p = e.midi + (e.cents || 0) / 100, xa = x(e.start) + lw * 0.6, xb = Math.max(xa + 0.5, x(e.end) - lw * 0.6);
        g.beginPath();
        if (e.glideFrom != null) { g.moveTo(xa, y(e.glideFrom)); g.lineTo(Math.min(xb, xa + x(e.start + (e.glideTime || 0.12)) - x(e.start)), y(p)); } else g.moveTo(xa, y(p));
        g.lineTo(xb, y(p)); g.stroke();
      });
    }
    g.fillStyle = COL.dim; g.font = '500 ' + Math.round(Hh * 0.03) + 'px ' + BODY; g.textAlign = 'left';
    const stepT = w.span > 40 ? 10 : 5;
    for (let t = Math.ceil(w.a / stepT) * stepT; t < w.b && t <= dur; t += stepT) g.fillText(fmt(t), x(t) + 3, Hh - Hh * 0.028);
  }
  function drawH() {
    if (!H.buffer || !H.arr) return;
    if (fitCanvas(hLine)) H.dirty = true;
    const w = hWindow();
    if (H.dirty || w.page !== H.page) { drawHStatic(w); H.dirty = false; H.page = w.page; }
    const g = hLine.getContext('2d'), W = hLine.width, Hh = hLine.height, pos = hPosition(), dur = H.buffer.duration;
    g.clearRect(0, 0, W, Hh); if (H.stat) g.drawImage(H.stat, 0, 0);
    g.fillStyle = COL.hot; g.fillRect(pos / dur * W - 1, 0, 2, Hh * 0.16);
    g.fillRect((pos - w.a) / w.span * W - 1.5, Hh * 0.18, 3, Hh * 0.78);
  }
  function frameHarmonize(levels) {
    if (!H.buffer || !H.arr) { for (let v = 0; v < NV; v++) { S.pitches[v] = null; tiles.setNote(v, ''); } return; }
    const pos = hPosition();
    for (let v = 0; v < NV; v++) {
      const list = H.byVoice[v] || []; let i = H.ptr[v] || 0;
      if (i > 0 && list[i - 1] && list[i - 1].start > pos) i = 0;
      while (i < list.length && list[i].end <= pos) i++;
      H.ptr[v] = i;
      const e = list[i] && list[i].start <= pos ? list[i] : null;
      S.pitches[v] = e ? e.midi + (e.cents || 0) / 100 : null;
      tiles.setNote(v, e && levels[v] > 0.1 ? T.midiName(Math.round(e.midi - (H.analysis.tuningCents || 0) / 100)) : '');
    }
    const ch = (H.arr.chords || []).find((c) => pos >= c.start && pos < c.end);
    if (ch) setNow(ch.symbol || '…', [ch.roman, ch.source].filter(Boolean).join(' · '), 'with your song · ' + fmt(pos));
    else setNow('…', H.name, 'with your song · ' + fmt(pos));
    if (H.playing) {
      updateHTime();
      if (H.hasVideo && !userVideo.seeking && Math.abs(userVideo.currentTime - pos) > 0.2) { try { userVideo.currentTime = pos; } catch (e) { /* fine */ } }
    }
    drawH();
  }

  // a plain public-domain tune, played by a simple synthetic piano, so the harmoniser can be tried without a file
  function makeDemoSong() {
    const Off = window.OfflineAudioContext || window.webkitOfflineAudioContext;
    const sr = 44100, bpm = 84, beat = 60 / bpm, lead = 0.4;
    const mel = [[62, 1], [67, 2], [71, 0.5], [67, 0.5], [71, 2], [69, 1], [67, 2], [64, 1], [62, 2], [62, 1], [67, 2], [71, 0.5], [67, 0.5], [71, 2], [69, 1], [74, 3], [74, 2], [71, 1],
      [74, 2], [71, 0.5], [67, 0.5], [71, 2], [69, 1], [67, 2], [64, 1], [62, 2], [62, 1], [67, 2], [71, 0.5], [67, 0.5], [71, 2], [69, 1], [67, 3], [67, 3]];
    const bars = [[43, 59, 62, 67], [43, 59, 62, 67], [48, 60, 64, 67], [43, 59, 62, 67], [43, 59, 62, 67], [52, 59, 64, 67], [50, 57, 62, 66], [50, 57, 62, 66],
      [43, 59, 62, 67], [43, 59, 62, 67], [48, 60, 64, 67], [43, 59, 62, 67], [52, 59, 64, 67], [50, 57, 62, 66], [43, 59, 62, 67], [43, 59, 62, 67]];
    const total = lead + (1 + bars.length * 3) * beat + 2.5;
    const oc = new Off(2, Math.ceil(total * sr), sr);
    const out = oc.createGain(); out.gain.value = 0.9; out.connect(oc.destination);
    const lp = oc.createBiquadFilter(); lp.type = 'lowpass'; lp.frequency.value = 3200; lp.connect(out);
    const hz = (m) => 440 * Math.pow(2, (m - 69) / 12);
    const tone = (m, t, d, level, bright) => {
      const g = oc.createGain(); g.gain.setValueAtTime(0, t); g.gain.linearRampToValueAtTime(level, t + 0.008);
      g.gain.exponentialRampToValueAtTime(level * 0.32, t + Math.min(d, 0.9)); g.gain.setValueAtTime(level * 0.32, t + d); g.gain.linearRampToValueAtTime(0, t + d + 0.12); g.connect(lp);
      [[1, 'triangle', 1], [2, 'sine', bright], [3, 'sine', bright * 0.4]].forEach(([mul, type, amp]) => {
        const o = oc.createOscillator(), og = oc.createGain(); o.type = type; o.frequency.value = hz(m) * mul; og.gain.value = amp; o.connect(og); og.connect(g); o.start(t); o.stop(t + d + 0.2);
      });
    };
    let t = lead;
    mel.forEach(([m, b]) => { tone(m, t, b * beat * 0.96, 0.2, 0.35); t += b * beat; });
    bars.forEach((notes, i) => {
      const tb = lead + (1 + i * 3) * beat;
      tone(notes[0] - 12, tb, 3 * beat * 0.98, 0.16, 0.5);
      notes.forEach((m, k) => { tone(m, tb, 3 * beat * 0.98, k ? 0.055 : 0.08, 0.25); });
      notes.slice(1).forEach((m) => { tone(m, tb + beat, beat * 0.9, 0.03, 0.2); tone(m, tb + 2 * beat, beat * 0.9, 0.03, 0.2); });
    });
    return oc.startRendering();
  }

  // MP3 encoder (lamejs, LGPL), fetched from the CDN only when a mix is saved
  let lameLoading = null;
  function loadLame() {
    if (window.lamejs && window.lamejs.Mp3Encoder) return Promise.resolve();
    if (!lameLoading) {
      lameLoading = new Promise((res, rej) => {
        const sc = document.createElement('script'); sc.src = 'https://cdn.jsdelivr.net/npm/lamejs@1.2.1/lame.min.js';
        sc.onload = () => (window.lamejs && window.lamejs.Mp3Encoder ? res() : rej(new Error('the MP3 encoder did not start')));
        sc.onerror = () => { lameLoading = null; rej(new Error('the MP3 encoder could not be loaded')); };
        document.head.appendChild(sc);
      });
    }
    return lameLoading;
  }
  async function encodeMp3(L, R, sampleRate, kbps, onProgress) {
    await loadLame();
    const enc = new window.lamejs.Mp3Encoder(R ? 2 : 1, sampleRate, kbps), BLOCK = 1152 * 24, out = [], n = L.length;
    const port = new MessageChannel(), pause = () => new Promise((r) => { port.port1.onmessage = r; port.port2.postMessage(0); });   // a yield that background tabs do not throttle
    const toInt = (f, a, len) => { const o = new Int16Array(len); for (let i = 0; i < len; i++) { let x = f[a + i]; x = x > 1 ? 1 : x < -1 ? -1 : x; o[i] = x < 0 ? x * 32768 : x * 32767; } return o; };
    for (let a = 0, k = 0; a < n; a += BLOCK, k++) {
      const len = Math.min(BLOCK, n - a);
      const buf = R ? enc.encodeBuffer(toInt(L, a, len), toInt(R, a, len)) : enc.encodeBuffer(toInt(L, a, len));
      if (buf.length) out.push(new Uint8Array(buf));
      if (k % 4 === 0) { if (onProgress) onProgress(a / n); await pause(); }
    }
    const end = enc.flush(); if (end.length) out.push(new Uint8Array(end));
    return new Blob(out);
  }

  // render song + choir to one file and hand it to the viewer
  async function saveMix() {
    if (!S.downloads || !H.buffer || !H.arr) return;
    try { await H.balancing; } catch (e) { /* balance is a nicety */ }   // save with the balance the listener will hear
    const b = $('hSave'), msg = $('hSaveMsg'); b.disabled = true; msg.classList.remove('err');
    try {
      msg.textContent = 'Singing the whole song through…';
      const mix = await A.renderOffline({ samplesFrom: choir, events: H.arr.events, voiceCount: H.arr.voices || H.opts.voices, song: H.buffer, songGain: +$('hSongVol').value * SONG_HEADROOM, choirGain: +$('hChoirVol').value * (H.autoGain || 1),
        params: Object.assign({}, choir.params), a4: choir.a4, duration: H.buffer.duration, sampleRate: 44100,
        mix: choir.voices.map((c) => ({ volume: c.volume, muted: c.muted, solo: c.solo })) });
      msg.textContent = 'Packing it as MP3…';
      const blob = await encodeMp3(mix.getChannelData(0), mix.numberOfChannels > 1 ? mix.getChannelData(1) : null, mix.sampleRate, 192, (f) => { msg.textContent = 'Packing it as MP3… ' + Math.round(f * 100) + '%'; });
      const base = (H.name || 'song').replace(/\.[a-z0-9]+$/i, '').replace(/[^\w\- ]+/g, '').trim().slice(0, 60) || 'song';
      await S.downloads.save({ filename: base + ' with choir of one.mp3', data: blob });
      msg.textContent = 'Saved.';
    } catch (e) {
      if (e && e.code === 'declined') msg.textContent = '';
      else { console.error(e); msg.textContent = 'Could not save the mix' + (e && e.code === 'host_unavailable' ? ': open this page in a browser on a computer to save files.' : '.'); msg.classList.add('err'); }
    }
    b.disabled = false;
  }

  // ------------------------------------------------------------ views
  function stopAll() {
    if (stems.playing) pauseOriginal();
    hPause(); stopProg(); choir.allOff(0.15); lab.sounding = false;
  }
  function setView(name) {
    if (!['original', 'chords', 'harmonize'].includes(name)) name = 'original';
    if (name === S.view && document.getElementById('view-' + name).hidden === false && setView.done) return;
    setView.done = true;
    stopAll();
    S.view = name;
    ['original', 'chords', 'harmonize'].forEach((v) => { $('view-' + v).hidden = v !== name; $('tab-' + v).setAttribute('aria-selected', v === name ? 'true' : 'false'); });
    tiles.setMode(name === 'original' ? 'sync' : 'react');
    choir.voices.forEach((c) => { c.solo = false; }); choir._applyMix();
    for (let v = 0; v < NV; v++) { S.pitches[v] = null; tiles.setNote(v, ''); }
    if (name === 'original') { S.inUse = new Set([0, 1, 2, 3, 4, 5, 6, 7, 8]); rollDirty = true; }
    else if (name === 'chords') { S.inUse = new Set(A.voiceMapFor(lab.voices)); choir.setTuning(440); setNow(T.chordSymbol(lab.chord), 'Pick a root and a colour, or press Surprise me.', 'chord lab'); }
    else { S.inUse = new Set(A.voiceMapFor(H.arr ? (H.arr.voices || H.opts.voices) : H.opts.voices)); choir.setTuning(440); setNow('…', H.buffer ? H.name : 'Drop a song to begin.', 'with your song'); H.dirty = true; }
    applyHVolumes(); refreshMix();
    try { if (location.hash.replace('#', '') !== name) location.hash = name; } catch (e) { /* the hash is a nicety */ }
  }
  Array.from(document.querySelectorAll('.tabs button')).forEach((b) => b.addEventListener('click', () => { unlock(); setView(b.dataset.view); }));
  window.addEventListener('hashchange', () => setView(location.hash.replace('#', '')));

  // ------------------------------------------------------------ sound knobs
  const vowelWord = (v) => (v < 0.02 ? 'as sung' : v < 0.2 ? 'ooh' : v < 0.45 ? 'oh' : v < 0.72 ? 'ah' : 'aah');
  [['pFeel', 'feel', 'oFeel'], ['pBreath', 'breath', 'oBreath'], ['pVowel', 'vowel', 'oVowel', vowelWord], ['pWarmth', 'warmth', 'oWarmth'], ['pReverb', 'reverb', 'oReverb'], ['pVibrato', 'vibrato', 'oVibrato']].forEach(([id, param, out, word]) => {
    $(id).addEventListener('input', () => { const v = +$(id).value; choir.setParam(param, v); $(out).textContent = word ? word(v) : Math.round(v * 100); });
  });
  $('pVolume').addEventListener('input', () => { const v = +$('pVolume').value; choir.master.gain.setTargetAtTime(v, ctx.currentTime, 0.03); $('oVolume').textContent = Math.round(v * 100); });
  $('pDouble').addEventListener('click', () => { const on = !choir.params.double; choir.setParam('double', on); $('pDouble').setAttribute('aria-pressed', on ? 'true' : 'false'); });

  // ------------------------------------------------------------ keys
  document.addEventListener('keydown', (e) => {
    if (e.repeat || e.metaKey || e.ctrlKey || e.altKey) return;
    const tag = (e.target.tagName || '').toLowerCase();
    if (tag === 'select' || tag === 'textarea' || (tag === 'input' && e.target.type !== 'range')) return;
    if (e.code === 'Space') {
      if (tag === 'button') return;
      e.preventDefault();
      if (S.view === 'original') (stems.playing ? pauseOriginal() : playOriginal());
      else if (S.view === 'harmonize') (H.playing ? hPause() : hPlay());
      else if (lab.sounding) hush(); else labSing(lab.chord, {});
      return;
    }
    if (S.view !== 'chords') return;
    const k = (e.key || '').toLowerCase();
    if (k === 'z') lab.octave = Math.max(48, lab.octave - 12);
    else if (k === 'x') lab.octave = Math.min(72, lab.octave + 12);
    else if (k in KEYMAP) oneNote(lab.octave + KEYMAP[k]);
  });

  // ------------------------------------------------------------ frame loop
  function syncVideo(levels) {
    if (video.readyState < 1) return;
    if (S.view === 'original') {
      const pos = stems.position;
      if (stems.playing) {
        if (video.paused) video.play().catch(() => {});
        if (!video.seeking && Math.abs(video.currentTime - pos) > 0.18) video.currentTime = pos;
      } else {
        if (!video.paused) video.pause();
        if (!video.seeking && Math.abs(video.currentTime - pos) > 0.06) video.currentTime = Math.min(pos, (video.duration || 56.9) - 0.05);
      }
    } else {
      const any = levels.some((l) => l > 0.12), now = performance.now();
      if (any) {
        S.lastSound = now;
        if (video.paused) video.play().catch(() => {});
        if (video.currentTime > 54 || video.currentTime < 0.5) video.currentTime = 0.8;
      } else if (!video.paused && now - S.lastSound > 500) video.pause();
    }
  }
  function frame() {
    const levels = choir.readLevels();
    syncVideo(levels);
    tiles.frame(levels);
    if (S.view === 'original') frameOriginal(levels);
    else if (S.view === 'harmonize') frameHarmonize(levels);
    fitCanvas(strip); drawStrip(levels);
    requestAnimationFrame(frame);
  }

  // ------------------------------------------------------------ boot
  buildMixer(); buildLab(); buildHarmonize();
  setView(location.hash.replace('#', '') || 'original');
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(() => { rollDirty = true; H.dirty = true; });
  window.addEventListener('resize', () => { rollDirty = true; H.dirty = true; });
  requestAnimationFrame(frame);
  HC.app = { S, H, lab, choir, stems, seq, setView };
})();
