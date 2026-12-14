/* choir.js — the sound of the nine-voice choir.
 *
 * A small sampler built on Web Audio. Every note is a looped slice of one
 * separated voice from the original recording, resampled to the pitch asked
 * for. Nine monophonic "singers" (voice 0 = bass … voice 8 = top line) each
 * own a channel: saturation for warmth, vowel formants, level, pan, meter.
 *
 * Also here: the stem player for the original performance, a look-ahead
 * sequencer for arrangements, a reverb, and an offline renderer.
 * Classic script: attaches to the global HC namespace.
 */
(function (root) {
  'use strict';
  const HC = root.HC = root.HC || {};

  const NV = 9;
  // Tiles are numbered row by row (0 = top left … 8 = bottom right).
  // TILE_VOICE[tile] = which voice (0 = lowest … 8 = highest) that tile sings.
  // Centre tile is labelled "melody" in the clip and bottom-centre "bass";
  // the seven "harmony" tiles are assigned by register (see the site notes).
  const TILE_VOICE = [7, 6, 5, 4, 8, 3, 2, 0, 1];
  const VOICE_TILE = []; TILE_VOICE.forEach((v, t) => { VOICE_TILE[v] = t; });
  const VOICE_PAN = VOICE_TILE.map((t) => ((t % 3) - 1) * 0.5 + (Math.floor(t / 3) - 1) * 0.07);
  const VOICE_NAMES = ['Bass', 'Low baritone', 'Baritone', 'Low tenor', 'Tenor', 'High tenor', 'Alto', 'High alto', 'Melody'];

  const SAMPLER_TRIM = 0.6;   // level of one sung note; nine at once should stay clear of the limiter
  const clamp = (x, lo, hi) => (x < lo ? lo : x > hi ? hi : x);
  const dbToGain = (db) => Math.pow(10, db / 20);

  // ------------------------------------------------------------- loading
  async function fetchBuffer(url, onProgress) {
    const res = await fetch(url);
    if (!res.ok) throw new Error('Could not load ' + url + ' (' + res.status + ')');
    const total = +res.headers.get('content-length') || 0;
    if (!res.body || !total || !onProgress) return res.arrayBuffer();
    const reader = res.body.getReader(); const chunks = []; let got = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value); got += value.length; onProgress(got / total);
    }
    const out = new Uint8Array(got); let p = 0;
    chunks.forEach((c) => { out.set(c, p); p += c.length; });
    return out.buffer;
  }

  // Decode at a reduced sample rate where the material has nothing up top:
  // nine one-minute stems at 48 kHz would cost about 100 MB of memory.
  function decodeAt(arrayBuffer, sampleRate, fallbackCtx) {
    const Off = root.OfflineAudioContext || root.webkitOfflineAudioContext;
    const viaFallback = () => new Promise((res, rej) => fallbackCtx.decodeAudioData(arrayBuffer.slice(0), res, rej));
    if (!Off) return viaFallback();
    let off;
    try { off = new Off(1, 2, sampleRate); } catch (e) { return viaFallback(); }
    return new Promise((res, rej) => {
      const copy = arrayBuffer.slice(0);
      try {
        const p = off.decodeAudioData(copy, res, () => viaFallback().then(res, rej));
        if (p && p.catch) p.catch(() => {});
      } catch (e) { viaFallback().then(res, rej); }
    });
  }

  // ------------------------------------------------------------- reverb
  function makeImpulse(ctx, seconds, seed) {
    const sr = ctx.sampleRate, n = Math.floor(seconds * sr);
    const buf = ctx.createBuffer(2, n, sr);
    let s = seed || 20240607;
    const rnd = () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296 * 2 - 1; };
    for (let ch = 0; ch < 2; ch++) {
      const d = buf.getChannelData(ch);
      let lp = 0;
      const pre = Math.floor((0.012 + ch * 0.003) * sr);
      for (let i = pre; i < n; i++) {
        const t = (i - pre) / sr;
        // a hall that darkens as it decays: one-pole low-pass whose cutoff falls with time
        const a = 0.55 * Math.exp(-t * 1.6) + 0.06;
        lp += a * (rnd() - lp);
        const env = Math.exp(-t * 6.91 / seconds) * (1 - Math.exp(-t * 90));
        d[i] = lp * env;
      }
      // a few early reflections
      [[0.019, 0.5], [0.031, -0.38], [0.047, 0.3], [0.071, -0.22]].forEach(([tt, g], k) => {
        const i = Math.floor((tt + ch * 0.004 * (k + 1)) * sr);
        if (i < n) d[i] += g * 0.5;
      });
      let e = 0; for (let i = 0; i < n; i++) e += d[i] * d[i];
      const norm = 1 / Math.sqrt(e + 1e-9);
      for (let i = 0; i < n; i++) d[i] *= norm;
    }
    return buf;
  }

  function makeShaperCurve() {
    // gentle asymmetric saturation: even and odd overtones from a near-pure tone
    const n = 2049, c = new Float32Array(n), k = 2.4, b = 0.22;
    const z = Math.tanh(k * b);
    for (let i = 0; i < n; i++) {
      const x = (i / (n - 1)) * 2 - 1;
      c[i] = (Math.tanh(k * (x + b)) - z) / k;
    }
    return c;
  }

  // ------------------------------------------------------------- the choir
  class Choir {
    constructor(ctx, opts) {
      opts = opts || {};
      this.ctx = ctx;
      this.offline = !!opts.offline;
      this.samples = [];
      this.a4 = 440;
      this.params = Object.assign({ vowel: 0.25, warmth: 0.45, reverb: 0.35, drift: 0.5, vibrato: 0, double: false, attack: 0.085, release: 0.22 }, opts.params || {});
      this._rng = Math.random;
      this._active = new Set();

      // master section
      this.master = ctx.createGain(); this.master.gain.value = 1;
      // a safety limiter that only works near full scale; outTrim cancels the 1.5 dB of
      // make-up gain the browser's compressor adds with these settings (measured)
      this.limiter = ctx.createDynamicsCompressor();
      this.limiter.threshold.value = -4; this.limiter.knee.value = 4; this.limiter.ratio.value = 12;
      this.limiter.attack.value = 0.003; this.limiter.release.value = 0.15;
      this.outTrim = ctx.createGain(); this.outTrim.gain.value = 0.841;
      this.master.connect(this.limiter); this.limiter.connect(this.outTrim); this.outTrim.connect(ctx.destination);

      this.choirBus = ctx.createGain(); this.choirBus.gain.value = 1; this.choirBus.connect(this.master);
      this.songBus = ctx.createGain(); this.songBus.gain.value = 1; this.songBus.connect(this.master);

      this.reverbSend = ctx.createGain(); this.reverbSend.gain.value = 1;
      this.convolver = ctx.createConvolver(); this.convolver.buffer = makeImpulse(ctx, 2.8);
      this.reverbReturn = ctx.createGain(); this.reverbReturn.gain.value = 0;
      this.reverbSend.connect(this.convolver); this.convolver.connect(this.reverbReturn); this.reverbReturn.connect(this.choirBus);

      const curve = makeShaperCurve();
      this.voices = [];
      for (let v = 0; v < NV; v++) {
        const ch = { index: v, volume: 1, muted: false, solo: false, note: null };
        ch.input = ctx.createGain();           // sampler notes arrive here (pre-saturation drive)
        ch.shaper = ctx.createWaveShaper(); ch.shaper.curve = curve; ch.shaper.oversample = '2x';
        ch.post = ctx.createGain();            // level compensation after the shaper
        ch.f1 = ctx.createBiquadFilter(); ch.f1.type = 'peaking';
        ch.f2 = ctx.createBiquadFilter(); ch.f2.type = 'peaking';
        ch.f3 = ctx.createBiquadFilter(); ch.f3.type = 'peaking';
        ch.lp = ctx.createBiquadFilter(); ch.lp.type = 'lowpass'; ch.lp.Q.value = 0.5;
        ch.stemIn = ctx.createGain();          // original stems arrive here (no colouring)
        ch.level = ctx.createGain();
        ch.pan = ctx.createStereoPanner ? ctx.createStereoPanner() : ctx.createGain();
        if (ch.pan.pan) ch.pan.pan.value = VOICE_PAN[v];
        ch.send = ctx.createGain(); ch.send.gain.value = 1;
        ch.input.connect(ch.shaper); ch.shaper.connect(ch.post); ch.post.connect(ch.f1); ch.f1.connect(ch.f2); ch.f2.connect(ch.f3); ch.f3.connect(ch.lp);
        ch.lp.connect(ch.level); ch.stemIn.connect(ch.level);
        ch.level.connect(ch.pan); ch.pan.connect(this.choirBus);
        ch.lp.connect(ch.send); ch.send.connect(this.reverbSend);
        if (!this.offline) {
          ch.meter = ctx.createAnalyser(); ch.meter.fftSize = 512; ch.meter.smoothingTimeConstant = 0;
          ch.level.connect(ch.meter); ch.meterBuf = new Float32Array(ch.meter.fftSize); ch.levelNow = 0;
        }
        this.voices.push(ch);
      }
      this.applyParams();
    }

    // ---- samples
    async load(base, onProgress) {
      const [man, wav] = await Promise.all([
        fetch(base + 'choir.json').then((r) => { if (!r.ok) throw new Error('Could not load the sample index'); return r.json(); }),
        fetchBuffer(base + 'choir.wav', onProgress)
      ]);
      const sprite = await decodeAt(wav, man.sampleRate, this.ctx);
      this.useSprite(man, sprite);
      return this;
    }
    useSprite(man, sprite) {
      const sr = sprite.sampleRate, data = sprite.getChannelData(0);
      this.samples = man.samples.map((m) => {
        const a = Math.round(m.start * sr), n = Math.round(m.dur * sr);
        const buf = this.ctx.createBuffer(1, n, sr);
        buf.getChannelData(0).set(data.subarray(a, a + n));
        return { id: m.id, midi: m.midi, voice: m.voice, buffer: buf, loopStart: m.loopStart, loopEnd: m.loopEnd };
      }).sort((x, y) => x.midi - y.midi);
    }
    shareSamplesFrom(other) { this.samples = other.samples; this.a4 = other.a4; }
    get ready() { return this.samples.length > 0; }

    _pickSample(midi, avoid) {
      const S = this.samples; let best = null, bd = 1e9;
      for (let i = 0; i < S.length; i++) { const d = Math.abs(S[i].midi - midi); if (d < bd) { bd = d; best = S[i]; } }
      const near = S.filter((s) => Math.abs(s.midi - midi) <= bd + 0.9 && !(avoid && avoid.has(s.id)));
      if (!near.length) return best;
      return near[Math.floor(this._rng() * near.length) % near.length];
    }

    // ---- global colour
    setParam(name, value) { this.params[name] = value; this.applyParams(); }
    applyParams() {
      const p = this.params, t = this.ctx.currentTime, tc = 0.05;
      this.voices.forEach((ch) => {
        this._setVowel(ch, clamp(p.vowel + (ch.vowelLift || 0), 0, 1), t, tc);
        if (!ch.note) this._setDrive(ch, 60, t);
      });
      const r = clamp(p.reverb, 0, 1);
      this.reverbReturn.gain.setTargetAtTime(r * r * 2.6, t, tc);
    }
    // 0 = closed "ooh", 1 = open "aah": three formant peaks open up and the top comes in
    _setVowel(ch, v, t, tc) {
      const p = this.params; tc = tc || 0.04;
      ch.f1.Q.value = 1.6; ch.f2.Q.value = 2.2; ch.f3.Q.value = 2.5;
      ch.f1.frequency.setTargetAtTime(330 + 420 * v, t, tc); ch.f1.gain.setTargetAtTime(2 + 7 * v, t, tc);
      ch.f2.frequency.setTargetAtTime(760 + 420 * v, t, tc); ch.f2.gain.setTargetAtTime(11 * v, t, tc);
      ch.f3.frequency.setTargetAtTime(2500 + 300 * v, t, tc); ch.f3.gain.setTargetAtTime(9 * v, t, tc);
      ch.lp.frequency.setTargetAtTime(1500 + 7000 * v * v + 1500 * p.warmth, t, tc);
      ch.vowelNow = v;
    }
    _driveFor(midi, vowel) {
      const p = this.params;
      // low notes are almost pure tones in the recording and vanish on small speakers:
      // push them harder into the saturation so they grow overtones
      const low = clamp((54 - midi) / 16, 0, 1);
      return 1 + p.warmth * (2.2 + 5.5 * low) + (vowel == null ? p.vowel : vowel) * 2.5;
    }
    _setDrive(ch, midi, t) {
      const d = this._driveFor(midi, ch.vowelNow);
      ch.input.gain.setTargetAtTime(d, t, 0.03);
      ch.post.gain.setTargetAtTime(SAMPLER_TRIM / Math.pow(d, 0.78), t, 0.03);
    }
    setTuning(a4) { this.a4 = a4; }

    // ---- mixer
    setVoiceMix(v, o) {
      const ch = this.voices[v]; Object.assign(ch, o); this._applyMix();
    }
    clearSolo() { this.voices.forEach((c) => { c.solo = false; }); this._applyMix(); }
    _applyMix() {
      const anySolo = this.voices.some((c) => c.solo), t = this.ctx.currentTime;
      this.voices.forEach((c) => {
        const g = (anySolo ? (c.solo ? 1 : 0) : (c.muted ? 0 : 1)) * c.volume;
        c.level.gain.setTargetAtTime(g, t, 0.02);
      });
    }
    // 0..1 loudness of each voice right now (for the tiles)
    readLevels() {
      return this.voices.map((ch) => {
        if (!ch.meter) return 0;
        ch.meter.getFloatTimeDomainData(ch.meterBuf);
        let e = 0; const b = ch.meterBuf;
        for (let i = 0; i < b.length; i++) e += b[i] * b[i];
        const rms = Math.sqrt(e / b.length);
        const lv = clamp((20 * Math.log10(rms + 1e-7) + 62) / 42, 0, 1);
        ch.levelNow = lv > ch.levelNow ? lv : ch.levelNow * 0.86 + lv * 0.14;
        return ch.levelNow;
      });
    }

    // ---- notes
    /* Start a note on one voice. Any note already sounding on that voice is released
     * (or, with glide, bent to the new pitch).  Returns the note record.
     *   o.time     context time (default now)      o.vel    0..1
     *   o.cents    fine tuning offset              o.attack seconds
     *   o.glideFrom / o.glideTime   slide in from another pitch
     *   o.legato   bend the sounding note instead of re-attacking */
    noteOn(v, midi, o) {
      o = o || {};
      const ctx = this.ctx, ch = this.voices[v], p = this.params;
      const t = Math.max(o.time == null ? ctx.currentTime : o.time, ctx.currentTime);
      const vel = clamp(o.vel == null ? 0.8 : o.vel, 0.02, 1);
      const target = midi + (o.cents || 0) / 100;
      const prev = ch.note;
      const lift = o.vowel === 'ah' ? 0.3 : 0;
      if (lift !== (ch.vowelLift || 0) || o.vowel) { ch.vowelLift = lift; this._setVowel(ch, clamp(p.vowel + lift, 0, 1), t); }
      if (prev && !prev.released && o.legato && Math.abs(prev.pitch - target) <= 7 && prev.end == null) {
        this._bend(prev, target, t, o.glideTime == null ? 0.09 : o.glideTime);
        prev.midi = midi; prev.pitch = target;
        prev.env.gain.setTargetAtTime(vel * prev.peakScale, t, 0.06);
        this._setDrive(ch, midi, t);
        return prev;
      }
      if (prev && !prev.released) this._release(prev, t, Math.min(p.release, 0.12));

      const avoid = new Set();
      this.voices.forEach((c) => { if (c.note && (!c.note.released || c.note.end > t)) c.note.sampleIds.forEach((id) => avoid.add(id)); });
      const note = { voice: v, midi, pitch: target, vel, t0: t, released: false, nodes: [], srcs: [], sampleIds: [], end: null };
      const layers = p.double ? 2 : 1;
      note.peakScale = layers === 2 ? 0.72 : 1;
      note.env = ctx.createGain(); note.env.gain.value = 0;
      note.env.connect(ch.input);
      const attack = o.attack == null ? p.attack * (0.85 + 0.4 * this._rng()) : o.attack;
      note.env.gain.setValueAtTime(0, t);
      note.env.gain.linearRampToValueAtTime(vel * note.peakScale, t + attack); note.attackEnd = t + attack;

      const startPitch = o.glideFrom != null ? o.glideFrom : target;
      for (let L = 0; L < layers; L++) {
        const smp = this._pickSample(target, avoid); avoid.add(smp.id); note.sampleIds.push(smp.id);
        const src = ctx.createBufferSource();
        src.buffer = smp.buffer; src.loop = true; src.loopStart = smp.loopStart; src.loopEnd = smp.loopEnd;
        const spread = layers === 2 ? (L ? 7 : -6) : 0;
        const human = (this._rng() * 2 - 1) * 5 * p.drift + spread;
        const base = Math.pow(2, (target - smp.midi) / 12) * (this.a4 / 440);
        src.playbackRate.value = base;
        src._base = base; src._smp = smp; src._human = human;
        const startCents = (startPitch - target) * 100 + human;
        if (src.detune) {
          src.detune.setValueAtTime(startCents, t);
          if (o.glideFrom != null) src.detune.linearRampToValueAtTime(human, t + (o.glideTime || 0.12));
        } else {
          src.playbackRate.setValueAtTime(base * Math.pow(2, startCents / 1200), t);
          if (o.glideFrom != null) src.playbackRate.linearRampToValueAtTime(base * Math.pow(2, human / 1200), t + (o.glideTime || 0.12));
        }
        // slow wander, so that two singers on a held chord never lock together
        if (src.detune && p.drift > 0) {
          const lfo = ctx.createOscillator(), lg = ctx.createGain();
          lfo.frequency.value = 0.23 + this._rng() * 0.5; lg.gain.value = (2 + 3 * this._rng()) * p.drift;
          lfo.connect(lg); lg.connect(src.detune); lfo.start(t); note.nodes.push(lfo, lg); note.srcs.push(lfo);
        }
        if (src.detune && p.vibrato > 0) {
          const vib = ctx.createOscillator(), vg = ctx.createGain();
          vib.frequency.value = 5.1 + this._rng() * 0.7; vg.gain.value = 0;
          vg.gain.setValueAtTime(0, t + 0.35); vg.gain.linearRampToValueAtTime(26 * p.vibrato, t + 1.0);
          vib.connect(vg); vg.connect(src.detune); vib.start(t); note.nodes.push(vib, vg); note.srcs.push(vib);
        }
        src.connect(note.env);
        const lead = Math.max(0, smp.loopStart - 0.06);
        src.start(t, this._rng() * lead);
        note.srcs.push(src); note.nodes.push(src); note.main = note.main || src;
        note.layers = (note.layers || []).concat([src]);
      }
      this._setDrive(ch, midi, t);
      ch.note = note; this._active.add(note);
      return note;
    }
    _bend(note, target, t, time) {
      (note.layers || []).forEach((src) => {
        // re-express the new pitch as detune relative to this layer's own base rate
        const total = (target - src._smp.midi) * 100 - 1200 * Math.log2(src._base / (this.a4 / 440)) + src._human;
        if (src.detune) {
          src.detune.cancelScheduledValues(t); src.detune.setTargetAtTime(total, t, Math.max(0.01, time / 3));
        } else {
          src.playbackRate.setTargetAtTime(src._base * Math.pow(2, total / 1200), t, Math.max(0.01, time / 3));
        }
      });
    }
    noteOff(v, time, release) {
      const ch = this.voices[v]; if (!ch.note || ch.note.released) return;
      this._release(ch.note, time == null ? this.ctx.currentTime : time, release == null ? this.params.release : release);
    }
    _release(note, t, release) {
      const ctx = this.ctx;
      t = Math.max(t, ctx.currentTime);
      note.released = true; note.end = t;
      const tc = Math.max(0.01, release / 3.2);
      // hold the scheduled attack up to t, then decay
      if (note.env.gain.cancelAndHoldAtTime) note.env.gain.cancelAndHoldAtTime(t);
      else t = Math.max(t, note.attackEnd + 0.005);   // no hold available: let the attack ramp finish first
      note.env.gain.setTargetAtTime(0, t, tc);
      const stopAt = t + release * 2.2 + 0.05;
      note.srcs.forEach((s) => { try { s.stop(stopAt); } catch (e) { /* already stopped */ } });
      if (!this.offline) {
        const ms = (stopAt - ctx.currentTime) * 1000 + 80;
        setTimeout(() => { note.nodes.forEach((n) => { try { n.disconnect(); } catch (e) { /* gone */ } }); try { note.env.disconnect(); } catch (e) { /* gone */ } this._active.delete(note); }, ms);
      }
      const ch = this.voices[note.voice]; if (ch.note === note) { /* keep the reference until replaced; marked released */ }
    }
    /* Schedule a complete note with a known end. Used by the sequencer and the offline renderer. */
    scheduleNote(v, midi, start, end, o) {
      const note = this.noteOn(v, midi, Object.assign({}, o, { time: start }));
      if (note.released) return note;
      const rel = (o && o.release) || this.params.release;
      note.plannedEnd = end;
      this._release(note, Math.max(end, start + 0.04), rel);
      return note;
    }
    allOff(release) {
      const t = this.ctx.currentTime;
      this._active.forEach((n) => {
        if (!n.released) this._release(n, t, release == null ? 0.12 : release);
        else {
          // already scheduled to end later: cut it short now
          try { n.env.gain.cancelScheduledValues(t); n.env.gain.setTargetAtTime(0, t, 0.03); } catch (e) { /* ok */ }
          n.srcs.forEach((s) => { try { s.stop(t + 0.25); } catch (e) { /* ok */ } });
        }
      });
    }

    /* Sing a whole chord: notes ascending, one per voice. voiceMap picks which singers. */
    playChord(notes, o) {
      o = o || {};
      const t = Math.max(o.time == null ? this.ctx.currentTime : o.time, this.ctx.currentTime);
      const map = o.voiceMap || voiceMapFor(notes.length);
      const used = new Set();
      notes.forEach((n, i) => {
        const v = map[i]; used.add(v);
        const midi = typeof n === 'number' ? n : n.midi;
        const cents = (typeof n === 'number' ? 0 : (n.cents || 0)) + (o.cents ? (o.cents[i] || 0) : 0);
        const stagger = (o.stagger == null ? 0.02 : o.stagger) * this._rng();
        this.noteOn(v, midi, { time: t + stagger, vel: (o.vel == null ? 0.8 : o.vel) * (i === 0 ? 1 : i === notes.length - 1 ? 0.95 : 0.82), cents, legato: !!o.legato, glideTime: o.glideTime });
      });
      for (let v = 0; v < NV; v++) if (!used.has(v)) this.noteOff(v, t, 0.15);
    }
  }

  // Which singers take part when fewer than nine notes are sung (always bass at the bottom, melody on top).
  function voiceMapFor(n) {
    const maps = {
      1: [8], 2: [0, 8], 3: [0, 4, 8], 4: [0, 3, 5, 8], 5: [0, 2, 4, 6, 8], 6: [0, 2, 3, 5, 6, 8],
      7: [0, 1, 3, 4, 5, 7, 8], 8: [0, 1, 2, 3, 5, 6, 7, 8], 9: [0, 1, 2, 3, 4, 5, 6, 7, 8]
    };
    return maps[clamp(n, 1, 9)];
  }

  // ------------------------------------------------------------- stems
  class StemPlayer {
    constructor(choir) { this.choir = choir; this.ctx = choir.ctx; this.buffers = []; this.sources = []; this.playing = false; this.offset = 0; this.t0 = 0; this.loop = true; this.duration = 0; this.sendLevel = 0.12; }
    async load(base, onProgress) {
      const done = new Array(NV).fill(0);
      const bufs = await Promise.all(Array.from({ length: NV }, (_, i) =>
        fetchBuffer(base + 'stem' + (i + 1) + '.mp3', (f) => { done[i] = f; if (onProgress) onProgress(done.reduce((a, b) => a + b, 0) / NV); })
          .then((ab) => decodeAt(ab, 22050, this.ctx))));
      this.buffers = bufs; this.duration = Math.min.apply(null, bufs.map((b) => b.duration));
      return this;
    }
    get ready() { return this.buffers.length === NV; }
    get position() {
      if (!this.playing) return this.offset;
      const p = this.offset + (this.ctx.currentTime - this.t0);
      return this.loop ? p % this.duration : Math.min(p, this.duration);
    }
    play(from) {
      if (!this.ready) return;
      this.stop(true);
      if (from != null) this.offset = clamp(from, 0, this.duration - 0.05);
      if (this.offset >= this.duration - 0.05) this.offset = 0;
      const t = this.ctx.currentTime + 0.06;
      this.sources = this.buffers.map((b, i) => {
        const s = this.ctx.createBufferSource(); s.buffer = b; s.loop = this.loop; s.loopStart = 0; s.loopEnd = this.duration;
        const g = this.ctx.createGain(); g.gain.value = 2.0;   // the clip is quiet; bring it up to the choir's level
        s.connect(g); g.connect(this.choir.voices[i].stemIn);
        s.start(t, this.offset); s._g = g;
        return s;
      });
      this.t0 = t; this.playing = true;
      if (!this.loop) this.sources[0].onended = () => { if (this.playing) { this.playing = false; this.offset = 0; if (this.onEnded) this.onEnded(); } };
    }
    stop(keep) {
      if (this.playing && !keep) this.offset = this.position;
      else if (this.playing) this.offset = this.position;
      this.sources.forEach((s) => { s.onended = null; try { s.stop(); } catch (e) { /* ok */ } try { s._g.disconnect(); } catch (e) { /* ok */ } });
      this.sources = []; this.playing = false;
    }
    seek(t) { const was = this.playing; this.stop(); this.offset = clamp(t, 0, this.duration - 0.05); if (was) this.play(); }
  }

  // ------------------------------------------------------------- sequencer
  /* Plays a list of {voice,start,end,midi,vel,cents?,glideFrom?,glideTime?} against the audio clock. */
  class Sequencer {
    constructor(choir) { this.choir = choir; this.ctx = choir.ctx; this.events = []; this.playing = false; this.timer = null; this.voiceMap = null; }
    setEvents(events, voiceCount) {
      this.events = events.slice().sort((a, b) => a.start - b.start);
      this.voiceMap = voiceMapFor(voiceCount || 9);
    }
    // songTime = offset + (ctx.currentTime - t0) * rate.  May be (re)started while that clock is
    // already running: notes that are over are skipped, notes in progress come in from "now".
    play(offset, t0, rate) {
      this.stop();
      this.offset = offset || 0; this.t0 = t0 == null ? this.ctx.currentTime + 0.05 : t0; this.rate = rate || 1;
      const cut = Math.max(this.offset, this.offset + (this.ctx.currentTime + 0.03 - this.t0) * this.rate);
      this.ptr = 0;
      this.playing = true;
      const tick = () => {
        if (!this.playing) return;
        // browsers slow timers right down in a background tab, so look further ahead there
        const ahead = (typeof document !== 'undefined' && document.hidden) ? 2.5 : 0.35;
        const horizon = this.offset + (this.ctx.currentTime - this.t0 + ahead) * this.rate;
        while (this.ptr < this.events.length && this.events[this.ptr].start < horizon) {
          const e = this.events[this.ptr++];
          const s = Math.max(e.start, cut), en = e.end;
          if (en - s < 0.05) continue;
          const at = this.t0 + (s - this.offset) / this.rate, end = this.t0 + (en - this.offset) / this.rate;
          const v = this.voiceMap[e.voice] == null ? e.voice : this.voiceMap[e.voice];
          const late = s > e.start + 0.01;
          this.choir.scheduleNote(v, e.midi, at, end, {
            vel: e.vel, cents: e.cents,
            glideFrom: late ? null : e.glideFrom, glideTime: e.glideTime ? e.glideTime / this.rate : undefined,
            attack: e.attack, release: e.release, vowel: e.vowel
          });
        }
        if (this.ptr >= this.events.length) { clearInterval(this.timer); this.timer = null; }
      };
      tick(); this.timer = setInterval(tick, 60);
    }
    stop() {
      if (this.timer) clearInterval(this.timer);
      this.timer = null;
      if (this.playing) this.choir.allOff(0.1);
      this.playing = false;
    }
  }

  // ------------------------------------------------------------- offline render
  /* Render song + choir to one stereo AudioBuffer.
   * o: { samplesFrom: Choir, events, voiceCount, song: AudioBuffer|null, songGain, choirGain, params, a4, duration, sampleRate } */
  async function renderOffline(o) {
    const Off = root.OfflineAudioContext || root.webkitOfflineAudioContext;
    const sr = o.sampleRate || 44100, len = Math.ceil((o.duration + 2.5) * sr);
    const ctx = new Off(2, len, sr);
    const choir = new Choir(ctx, { offline: true, params: o.params });
    choir.shareSamplesFrom(o.samplesFrom);
    choir.a4 = o.a4 || 440;
    let s = 12345; choir._rng = () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; };
    choir.choirBus.gain.value = o.choirGain == null ? 1 : o.choirGain;
    choir.songBus.gain.value = o.songGain == null ? 1 : o.songGain;
    if (o.mix) o.mix.forEach((m, v) => { Object.assign(choir.voices[v], m); });
    choir._applyMix();
    if (o.song) { const src = ctx.createBufferSource(); src.buffer = o.song; src.connect(choir.songBus); src.start(0); }
    const map = voiceMapFor(o.voiceCount || 9);
    o.events.slice().sort((a, b) => a.start - b.start).forEach((e) => {
      if (e.end - e.start < 0.03) return;
      choir.scheduleNote(map[e.voice] == null ? e.voice : map[e.voice], e.midi, e.start, e.end, { vel: e.vel, cents: e.cents, glideFrom: e.glideFrom, glideTime: e.glideTime, attack: e.attack, release: e.release, vowel: e.vowel });
    });
    return ctx.startRendering();
  }

  HC.Audio = { NV, TILE_VOICE, VOICE_TILE, VOICE_PAN, VOICE_NAMES, Choir, StemPlayer, Sequencer, renderOffline, voiceMapFor, fetchBuffer, decodeAt, dbToGain };
})(typeof self !== 'undefined' ? self : globalThis);
