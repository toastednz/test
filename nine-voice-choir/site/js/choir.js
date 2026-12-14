/* choir.js — the sound of the nine-voice choir.
 *
 * A small sampler built on Web Audio. Every note is a looped slice of one
 * separated voice from the original recording, resampled to the pitch asked
 * for, with the recording's own air noise under it and the small human
 * movements measured from the clip: staggered entries, scoops, drift, slides.
 * Nine monophonic "singers" (voice 0 = bass … voice 8 = top line) each own a
 * channel: optional saturation and vowel formants, level, pan, meter.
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
  // the clip is one mono track: keep the nine close together, leaning only slightly towards their tiles
  const VOICE_PAN = VOICE_TILE.map((t) => ((t % 3) - 1) * 0.3 + (Math.floor(t / 3) - 1) * 0.05);
  const VOICE_NAMES = ['Bass', 'Low baritone', 'Baritone', 'Low tenor', 'Tenor', 'High tenor', 'Alto', 'High alto', 'Melody'];

  const SAMPLER_TRIM = 0.76;  // level of one sung note; nine at once should stay clear of the limiter
  const SAMPLE_RMS = 0.1122;  // every sample's held part is normalised to this (-19 dB)
  const clamp = (x, lo, hi) => (x < lo ? lo : x > hi ? hi : x);
  const dbToGain = (db) => Math.pow(10, db / 20);
  // roughly normal, never beyond 2.2 sigma
  const gauss = (rng) => clamp((rng() + rng() + rng() + rng() - 2) * 1.732, -2.2, 2.2);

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

  // gentle asymmetric saturation: even and odd overtones from a near-pure tone
  const SHAPE_K = 2.4, SHAPE_B = 0.22, SHAPE_Z = Math.tanh(SHAPE_K * SHAPE_B);
  const shape = (x) => (Math.tanh(SHAPE_K * (x + SHAPE_B)) - SHAPE_Z) / SHAPE_K;
  function makeShaperCurve() {
    const n = 4097, c = new Float32Array(n);
    for (let i = 0; i < n; i++) c[i] = shape((i / (n - 1)) * 2 - 1);
    return c;
  }
  // how much a sine of amplitude a comes out of the saturation (rms out / rms in), so that
  // turning Warmth up changes the colour and not the loudness
  const SHAPE_GAIN = (() => {
    const tab = [];
    for (let i = 0; i <= 60; i++) {
      const a = 0.002 * Math.pow(10, i / 15); let m = 0, e = 0; const N = 96, y = new Float64Array(N);
      for (let k = 0; k < N; k++) { y[k] = shape(a * Math.sin(2 * Math.PI * k / N)); m += y[k] / N; }
      for (let k = 0; k < N; k++) e += (y[k] - m) * (y[k] - m) / N;
      tab.push(Math.sqrt(e) / (a / Math.SQRT2));
    }
    return (a) => { const x = clamp(15 * Math.log10(Math.max(a, 0.002) / 0.002), 0, 59.999), i = Math.floor(x); return tab[i] + (tab[i + 1] - tab[i]) * (x - i); };
  })();

  // 0 -> 1 like a damped spring let go: 10% to 90% takes about half of the span
  const SLIDE = (() => { const n = 28, a = 6.5, c = new Float32Array(n), end = 1 - (1 + a) * Math.exp(-a); for (let i = 0; i < n; i++) { const x = i / (n - 1); c[i] = (1 - (1 + a * x) * Math.exp(-a * x)) / end; } return c; })();

  /* The slow, never-repeating wobble of a held voice: pitch and loudness of a real singer
   * wander a little all the time. One shared control signal (unit spread); every note reads
   * it from its own place at its own speed. Mostly below 1 Hz, some up to 3 Hz, a trace of flutter. */
  function makeWander(ctx) {
    const sr = 8000, ctl = 100, secs = 31, m = secs * ctl, X = ctl;
    let s = 987654321; const rnd = () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296 * 2 - 1; };
    const band = (lo, hi) => {
      const out = new Float32Array(m), a1 = 1 - Math.exp(-2 * Math.PI * hi / ctl), a2 = 1 - Math.exp(-2 * Math.PI * lo / ctl);
      let y1 = 0, y2 = 0, z = 0, e = 0;
      for (let i = -600; i < m; i++) { y1 += a1 * (rnd() - y1); y2 += a1 * (y1 - y2); z += a2 * (y2 - z); if (i >= 0) { out[i] = y2 - z; e += out[i] * out[i]; } }
      const g = 1 / Math.sqrt(e / m + 1e-12); for (let i = 0; i < m; i++) out[i] *= g;
      return out;
    };
    const slow = band(0.1, 0.8), mid = band(1.2, 3.2), fl = band(4.5, 7.5), c = new Float32Array(m);
    for (let i = 0; i < m; i++) c[i] = slow[i] + 0.42 * mid[i] + 0.3 * fl[i];
    for (let i = 0; i < X; i++) { const w = i / X; c[i] = c[i] * w + c[m - X + i] * (1 - w); }   // close the loop
    const L = m - X; let mean = 0, e = 0;
    for (let i = 0; i < L; i++) mean += c[i] / L;
    for (let i = 0; i < L; i++) { c[i] -= mean; e += c[i] * c[i] / L; }
    const g = 1 / Math.sqrt(e), up = sr / ctl, buf = ctx.createBuffer(1, L * up, sr), d = buf.getChannelData(0);
    for (let i = 0; i < L; i++) { const a = c[i] * g, b = c[(i + 1) % L] * g; for (let k = 0; k < up; k++) d[i * up + k] = a + (b - a) * k / up; }
    return buf;
  }

  // ------------------------------------------------------------- the choir
  /* What makes it sound sung and not played (params.feel scales all of it; the figures come
   * from the clip itself: its voices sit about 11 cents apart inside a chord, a held note
   * wanders about 9 cents and 1-2 dB, and chord changes are slides of 150-300 ms that the
   * nine takes do not make at quite the same moment):
   *   - every voice enters a few tens of milliseconds apart, scooping up to the note
   *   - every note lands a few cents off, and keeps drifting in pitch and loudness
   *   - moving to the next chord is a slide, with a small dip in level on bigger steps
   *   - a voice that has been singing for a while takes a breath at the next change
   * params.breath adds the recording's own air noise under each voice, at the level it has there. */
  class Choir {
    constructor(ctx, opts) {
      opts = opts || {};
      this.ctx = ctx;
      this.offline = !!opts.offline;
      this.samples = [];
      this.a4 = 440;
      this.params = Object.assign({ vowel: 0, warmth: 0, reverb: 0.1, feel: 1, breath: 1, vibrato: 0, double: false, attack: 0.12, release: 0.2 }, opts.params || {});
      this._rng = Math.random;
      this._active = new Set();
      this.wander = makeWander(ctx);
      this.air = null;        // { buffer, rms, rel }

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

      const curve = makeShaperCurve(), lean = [-2, 3, -1, 2, -3, 1, 2.5, -1.5, 0];
      this.voices = [];
      for (let v = 0; v < NV; v++) {
        const ch = { index: v, volume: 1, muted: false, solo: false, note: null, lean: lean[v] };
        ch.input = ctx.createGain();           // sampler notes arrive here (pre-saturation drive)
        ch.shaper = ctx.createWaveShaper(); ch.shaper.curve = curve; ch.shaper.oversample = '2x';
        ch.post = ctx.createGain();            // level compensation after the shaper
        ch.hp = ctx.createBiquadFilter(); ch.hp.type = 'highpass'; ch.hp.frequency.value = 28;   // the saturation leaves an offset behind
        ch.f1 = ctx.createBiquadFilter(); ch.f1.type = 'peaking';
        ch.f2 = ctx.createBiquadFilter(); ch.f2.type = 'peaking';
        ch.f3 = ctx.createBiquadFilter(); ch.f3.type = 'peaking';
        ch.lp = ctx.createBiquadFilter(); ch.lp.type = 'lowpass'; ch.lp.Q.value = 0.5;
        ch.airBus = ctx.createGain();          // the air under this voice (no colouring)
        ch.stemIn = ctx.createGain();          // original stems arrive here (no colouring)
        ch.level = ctx.createGain();
        ch.pan = ctx.createStereoPanner ? ctx.createStereoPanner() : ctx.createGain();
        if (ch.pan.pan) ch.pan.pan.value = VOICE_PAN[v];
        ch.send = ctx.createGain(); ch.send.gain.value = 1;
        ch.input.connect(ch.shaper); ch.shaper.connect(ch.post); ch.post.connect(ch.hp); ch.hp.connect(ch.f1); ch.f1.connect(ch.f2); ch.f2.connect(ch.f3); ch.f3.connect(ch.lp);
        ch.lp.connect(ch.level); ch.stemIn.connect(ch.level); ch.airBus.connect(ch.level);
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
      const man = await fetch(base + 'choir.json').then((r) => { if (!r.ok) throw new Error('Could not load the sample index'); return r.json(); });
      const [wav, airWav] = await Promise.all([
        fetchBuffer(base + 'choir.wav', onProgress),
        man.air ? fetchBuffer(base + man.air.file).catch(() => null) : null
      ]);
      const sprite = await decodeAt(wav, man.sampleRate, this.ctx);
      this.useSprite(man, sprite);
      if (airWav) {
        try { this.useAir(await new Promise((res, rej) => this.ctx.decodeAudioData(airWav, res, rej)), man.air); }
        catch (e) { /* no air: the choir still sings */ }
      }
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
    useAir(buffer, info) {
      this.air = { buffer, rms: info.rms || 0.1, rel: info.relToVoice || 0.08 };
      this._startAir();
    }
    // one looping air source per voice, each from its own place in the loop so the nine never line up
    _startAir() {
      if (!this.air) return;
      this.voices.forEach((ch, v) => {
        if (ch.airSrc) return;
        const src = this.ctx.createBufferSource(); src.buffer = this.air.buffer; src.loop = true;
        src.start(0, (this.air.buffer.duration * (v * 0.107 + 0.03)) % this.air.buffer.duration);
        ch.airSrc = src;
      });
    }
    shareSamplesFrom(other) { this.samples = other.samples; this.a4 = other.a4; if (other.air) { this.air = other.air; this._startAir(); } }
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
        ch.airBus.gain.setTargetAtTime(clamp(p.breath, 0, 3), t, tc);
      });
      const r = clamp(p.reverb, 0, 1);
      this.reverbReturn.gain.setTargetAtTime(r * r * 2.6, t, tc);
    }
    // 0 = the closed "ooh" exactly as recorded, 1 = open "aah": three formant peaks open up and the top comes in
    _setVowel(ch, v, t, tc) {
      const p = this.params; tc = tc || 0.04;
      ch.f1.Q.value = 1.6; ch.f2.Q.value = 2.2; ch.f3.Q.value = 2.5;
      ch.f1.frequency.setTargetAtTime(330 + 420 * v, t, tc); ch.f1.gain.setTargetAtTime(9 * v, t, tc);
      ch.f2.frequency.setTargetAtTime(760 + 420 * v, t, tc); ch.f2.gain.setTargetAtTime(11 * v, t, tc);
      ch.f3.frequency.setTargetAtTime(2500 + 300 * v, t, tc); ch.f3.gain.setTargetAtTime(9 * v, t, tc);
      // with no added warmth there is nothing to tame: leave the top open so the note passes untouched
      const open = clamp(1 - p.warmth * 6, 0, 1);
      ch.lp.frequency.setTargetAtTime(Math.min((1500 + 7000 * v * v + 1500 * p.warmth) * (1 + 5 * open), this.ctx.sampleRate * 0.45), t, tc);
      ch.vowelNow = v;
    }
    _driveFor(midi, vowel) {
      const p = this.params;
      // at zero the note stays in the straight part of the curve and comes out as it went in.
      // low notes are almost pure tones in the recording: Warmth pushes them harder so they grow overtones
      const low = clamp((54 - midi) / 16, 0, 1);
      return 0.05 + p.warmth * (4.2 + 5.5 * low) + (vowel == null ? p.vowel : vowel) * 2.5;
    }
    _setDrive(ch, midi, t) {
      const d = this._driveFor(midi, ch.vowelNow);
      ch.input.gain.setTargetAtTime(d, t, 0.03);
      ch.post.gain.setTargetAtTime(SAMPLER_TRIM / (d * SHAPE_GAIN(d * 0.12)), t, 0.03);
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
    _feel() { return clamp(this.params.feel == null ? 1 : this.params.feel, 0, 2); }
    // how far off the written pitch this note lands, in cents
    _tuneErr(ch) { const f = this._feel(); return f * (6.5 * gauss(this._rng) + ch.lean); }
    // when a voice comes in, relative to the written time
    _lag(nominal) {
      const f = this._feel(), now = this.ctx.currentTime;
      if (nominal - now < 0.07) return f * 0.055 * this._rng();        // asked for "now": can only be late
      return Math.max(now - nominal, f * 0.021 * gauss(this._rng));    // scheduled: early or late
    }
    /* Start a note on one voice. Any note already sounding on that voice is released
     * (or, with legato, slid to the new pitch).  Returns the note record.
     *   o.time     context time (default now)      o.vel    0..1
     *   o.cents    fine tuning offset              o.attack seconds
     *   o.glideFrom / o.glideTime   slide in from another pitch
     *   o.legato   slide the sounding note instead of re-attacking
     *   o.exact    no human timing or tuning on this note */
    noteOn(v, midi, o) {
      o = o || {};
      const ctx = this.ctx, ch = this.voices[v], p = this.params, feel = o.exact ? 0 : this._feel();
      const nominal = Math.max(o.time == null ? ctx.currentTime : o.time, ctx.currentTime);
      const vel = clamp(o.vel == null ? 0.8 : o.vel, 0.02, 1);
      const target = midi + (o.cents || 0) / 100;
      const prev = ch.note;
      const lift = o.vowel === 'ah' ? 0.3 : 0;
      if (lift !== (ch.vowelLift || 0) || o.vowel) { ch.vowelLift = lift; this._setVowel(ch, clamp(p.vowel + lift, 0, 1), nominal); }
      let t = nominal + (o.exact ? 0 : this._lag(nominal));
      if (prev && !prev.released && o.legato && Math.abs(prev.pitch - target) <= 5.5 && prev.end == null) {
        if (!(feel > 0 && nominal - prev.t0 > prev.breathAfter)) {
          this._bend(prev, target, nominal, o.glideTime, vel);
          prev.midi = midi; prev.pitch = target; prev.vel = vel;
          this._setDrive(ch, midi, nominal);
          return prev;
        }
        // out of air: let go, snatch a breath, come back in a touch late
        this._release(prev, nominal, 0.11);
        t = nominal + 0.13 + 0.09 * this._rng();
      } else if (prev && !prev.released) this._release(prev, t, Math.min(p.release, 0.12));

      const avoid = new Set();
      this.voices.forEach((c) => { if (c.note && (!c.note.released || c.note.end > t)) c.note.sampleIds.forEach((id) => avoid.add(id)); });
      const note = { voice: v, midi, pitch: target, vel, t0: t, released: false, nodes: [], srcs: [], sampleIds: [], end: null, breathAfter: 7 + 6 * this._rng() };
      const layers = p.double ? 2 : 1;
      note.peakScale = layers === 2 ? 0.72 : 1;
      const peak = vel * note.peakScale;
      note.env = ctx.createGain(); note.env.gain.value = 0;
      note.env.connect(ch.input);
      // the voice swells in: slow start, quick middle, soft landing
      const attack = o.attack == null ? p.attack * (0.75 + 0.6 * this._rng()) : o.attack;
      const g = note.env.gain;
      g.setValueAtTime(0, t);
      g.linearRampToValueAtTime(0.12 * peak, t + 0.24 * attack);
      g.linearRampToValueAtTime(0.82 * peak, t + 0.7 * attack);
      g.linearRampToValueAtTime(peak, t + attack); note.attackEnd = t + attack;
      // air: a breath just ahead of the tone, then the steady hiss the recording has under every voice
      if (ch.airSrc) {
        const air = ctx.createGain(); air.gain.value = 0;
        const steady = peak * (SAMPLE_RMS / this.air.rms) * this.air.rel * SAMPLER_TRIM, ta = Math.max(ctx.currentTime, t - 0.04);
        air.gain.setValueAtTime(0, ta);
        air.gain.linearRampToValueAtTime(steady * (1 + 0.9 * Math.min(1, feel)), ta + 0.07);
        air.gain.setTargetAtTime(steady, ta + 0.09, 0.16);
        ch.airSrc.connect(air); air.connect(ch.airBus);
        note.air = air; note.airFrom = ch.airSrc; note.airSteady = steady;
      }

      // where the pitch starts: sliding in from another note if asked, otherwise a small scoop from below
      let startCents = 0, rise = 0.12;
      if (o.glideFrom != null) { startCents = (o.glideFrom - target) * 100; rise = Math.max(0.05, (o.glideTime || 0.12) * 0.8); }
      else if (feel > 0 && this._rng() > 0.15) { const u = this._rng(); startCents = -feel * (10 + 50 * u * u); rise = 0.09 + 0.07 * this._rng(); }
      for (let L = 0; L < layers; L++) {
        const smp = this._pickSample(target, avoid); avoid.add(smp.id); note.sampleIds.push(smp.id);
        const src = ctx.createBufferSource();
        src.buffer = smp.buffer; src.loop = true; src.loopStart = smp.loopStart; src.loopEnd = smp.loopEnd;
        const spread = layers === 2 ? (L ? 7 : -6) : 0;
        const human = (o.exact ? 0 : this._tuneErr(ch)) + spread;
        const base = Math.pow(2, (target - smp.midi) / 12) * (this.a4 / 440);
        src.playbackRate.value = base;
        src._base = base; src._smp = smp; src._spread = spread; src._pitch0 = target;
        src._d0 = startCents + human;      // the detune the source itself holds; the steering below adds to it
        if (src.detune) {
          this._slide(src, src._d0, human, t, rise * 1.93);
        } else {
          src.playbackRate.setValueAtTime(base * Math.pow(2, src._d0 / 1200), t);
          src.playbackRate.setTargetAtTime(base * Math.pow(2, human / 1200), t, rise / 2.5);
        }
        // a held voice never stands still: pitch and loudness wander together, each note its own way
        const lvl = ctx.createGain(); lvl.gain.value = 1;
        if (src.detune && feel > 0) {
          const w = ctx.createBufferSource(), wp = ctx.createGain(), wl = ctx.createGain();
          w.buffer = this.wander; w.loop = true; w.playbackRate.value = 0.75 + 0.55 * this._rng();
          wp.gain.value = feel * (6.5 + 3.5 * this._rng()); wl.gain.value = feel * (0.11 + 0.08 * this._rng());
          w.connect(wp); wp.connect(src.detune); w.connect(wl); wl.connect(lvl.gain);
          w.start(t, this._rng() * (this.wander.duration - 0.1));
          note.nodes.push(w, wp, wl); note.srcs.push(w);
        }
        if (src.detune && p.vibrato > 0) {
          const vib = ctx.createOscillator(), vg = ctx.createGain();
          vib.frequency.value = 5.1 + this._rng() * 0.7; vg.gain.value = 0;
          vg.gain.setValueAtTime(0, t + 0.35); vg.gain.linearRampToValueAtTime(26 * p.vibrato, t + 1.0);
          vib.connect(vg); vg.connect(src.detune); vib.start(t); note.nodes.push(vib, vg); note.srcs.push(vib);
        }
        src.connect(lvl); lvl.connect(note.env); note.nodes.push(lvl);
        // come in at a different point of the take every time
        src.start(t, smp.loopStart + this._rng() * (smp.loopEnd - smp.loopStart) * 0.98);
        note.srcs.push(src); note.nodes.push(src); note.main = note.main || src;
        note.layers = (note.layers || []).concat([src]);
      }
      this._setDrive(ch, midi, t);
      ch.note = note; this._active.add(note);
      return note;
    }
    /* Move one layer's pitch from one detune to another the way a voice does: quick to set off,
     * slow to settle (the step response of a damped spring), never a straight line. */
    _slide(src, from, to, t, dur) {
      if (src._busyUntil != null && t < src._busyUntil + 0.003) t = src._busyUntil + 0.003;   // one move at a time
      if (Math.abs(to - from) < 0.5) { src.detune.setValueAtTime(to, t); src._at = to; src._busyUntil = t; return; }
      src.detune.setValueAtTime(from, t);
      src.detune.setValueCurveAtTime(SLIDE.map((y) => from + (to - from) * y), t + 0.001, Math.max(0.02, dur));
      src._at = to; src._busyUntil = t + 0.001 + Math.max(0.02, dur);
    }
    /* Slide a sounding note to a new pitch the way the singer does it in the clip: each voice
     * sets off at its own moment, bigger steps take longer, and the level dips a little on the way. */
    _bend(note, target, t, glideTime, vel) {
      const ch = this.voices[note.voice], feel = this._feel(), semis = Math.abs(target - note.pitch);
      const at = Math.max(this.ctx.currentTime, t + feel * (0.008 + 0.08 * this._rng()));
      const T = glideTime != null ? Math.max(0.04, glideTime) : clamp(0.1 + 0.036 * semis, 0.1, 0.3) * (0.8 + 0.5 * this._rng());
      (note.layers || []).forEach((src) => {
        const want = (target - src._pitch0) * 100 + this._tuneErr(ch) + src._spread;   // cents from the pitch this layer started at
        if (src.detune) {
          this._slide(src, src._at, want, at, T * 1.93);
        } else {
          src.playbackRate.setTargetAtTime(src._base * Math.pow(2, want / 1200), at, Math.max(0.01, T / 2.5));
        }
      });
      const peak = (vel == null ? note.vel : vel) * note.peakScale, g = note.env.gain;
      const dip = semis < 0.05 ? 0 : clamp(0.04 + 0.07 * semis, 0, 0.38);
      if (dip > 0) g.setTargetAtTime(peak * (1 - dip), at, Math.max(0.015, T / 3));
      g.setTargetAtTime(peak, at + (dip > 0 ? T * 0.7 : 0), dip > 0 ? Math.max(0.03, T / 2.2) : 0.06);
      if (note.air && vel != null) { note.airSteady = peak * (SAMPLE_RMS / this.air.rms) * this.air.rel * SAMPLER_TRIM; note.air.gain.setTargetAtTime(note.airSteady, at, 0.1); }
    }
    noteOff(v, time, release) {
      const ch = this.voices[v]; if (!ch.note || ch.note.released) return;
      this._release(ch.note, time == null ? this.ctx.currentTime : time, release == null ? this.params.release * (0.8 + 0.45 * this._rng()) : release);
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
      if (note.air) {
        if (note.air.gain.cancelAndHoldAtTime) note.air.gain.cancelAndHoldAtTime(t);
        note.air.gain.setTargetAtTime(0, Math.max(t, note.t0 + 0.1), tc * 1.4);
      }
      const stopAt = t + release * 2.2 + 0.05;
      note.srcs.forEach((s) => { try { s.stop(stopAt); } catch (e) { /* already stopped */ } });
      if (!this.offline) {
        const ms = (stopAt - ctx.currentTime) * 1000 + 120;
        setTimeout(() => {
          note.nodes.forEach((n) => { try { n.disconnect(); } catch (e) { /* gone */ } });
          try { note.env.disconnect(); } catch (e) { /* gone */ }
          if (note.air) { try { note.airFrom.disconnect(note.air); note.air.disconnect(); } catch (e) { /* gone */ } }
          this._active.delete(note);
        }, ms);
      }
    }
    /* Schedule a complete note with a known end. Used by the sequencer and the offline renderer. */
    scheduleNote(v, midi, start, end, o) {
      const note = this.noteOn(v, midi, Object.assign({}, o, { time: start }));
      if (note.released) return note;
      const rel = (o && o.release) || this.params.release;
      note.plannedEnd = end;
      this._release(note, Math.max(end, note.t0 + 0.04), rel);
      return note;
    }
    allOff(release) {
      const t = this.ctx.currentTime;
      this._active.forEach((n) => {
        if (!n.released) this._release(n, t, release == null ? 0.12 : release);
        else {
          // already scheduled to end later: cut it short now
          try { n.env.gain.cancelScheduledValues(t); n.env.gain.setTargetAtTime(0, t, 0.03); } catch (e) { /* ok */ }
          if (n.air) { try { n.air.gain.cancelScheduledValues(t); n.air.gain.setTargetAtTime(0, t, 0.04); } catch (e) { /* ok */ } }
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
        this.noteOn(v, midi, { time: t, vel: (o.vel == null ? 0.8 : o.vel) * (i === 0 ? 1 : i === notes.length - 1 ? 0.95 : 0.82), cents, legato: !!o.legato, glideTime: o.glideTime });
      });
      for (let v = 0; v < NV; v++) if (!used.has(v)) this.noteOff(v, t + this._feel() * 0.05 * this._rng());
    }
  }

  /* Turns a stream of timed notes into phrases. Where a voice's next note starts as its last one
   * ends (event.tie), the voice slides on instead of starting again; it lets go only when nothing follows.
   * Feed events in start order with add(); call settle(time) to release every phrase that ended before time. */
  class Phraser {
    constructor(choir) { this.choir = choir; this.open = new Array(NV).fill(null); }
    add(v, e, at, end, o) {
      const c = this.choir, cur = this.open[v], target = e.midi + (e.cents || 0) / 100;
      if (cur && e.tie && !cur.note.released && Math.abs(at - cur.end) < 0.08 && Math.abs(cur.note.pitch - target) <= 5.5 &&
          !(c._feel() > 0 && at - cur.note.t0 > cur.note.breathAfter)) {
        c._bend(cur.note, target, at, e.glideTime ? o.glideTime : null, clamp(e.vel == null ? 0.8 : e.vel, 0.02, 1));
        cur.note.midi = e.midi; cur.note.pitch = target; cur.end = end; cur.release = o.release;
        c._setDrive(c.voices[v], e.midi, at);
        return cur.note;
      }
      let late = 0;
      if (cur) { const breath = e.tie && Math.abs(at - cur.end) < 0.08; this._close(v, breath ? 0.1 : null); if (breath) late = 0.12 + 0.08 * c._rng(); }
      const note = c.noteOn(v, e.midi, Object.assign({}, o, { time: at + late }));
      this.open[v] = { note, end, release: o.release };
      return note;
    }
    _close(v, release) {
      const cur = this.open[v]; if (!cur) return;
      this.open[v] = null;
      if (!cur.note.released) this.choir._release(cur.note, Math.max(cur.end, cur.note.t0 + 0.04), release || cur.release || this.choir.params.release * (0.8 + 0.45 * this.choir._rng()));
    }
    settle(time) { for (let v = 0; v < NV; v++) if (this.open[v] && (time == null || this.open[v].end <= time)) this._close(v); }
    drop() { this.open.fill(null); }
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
      this.ptr = 0; this.phraser = new Phraser(this.choir);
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
          this.phraser.add(v, e, at, end, {
            vel: e.vel, cents: e.cents,
            glideFrom: late ? null : e.glideFrom, glideTime: e.glideTime ? e.glideTime / this.rate : undefined,
            attack: e.attack, release: e.release, vowel: e.vowel
          });
        }
        // a phrase whose end is inside the window and that nothing has followed is over
        this.phraser.settle(this.t0 + (horizon - 0.02 - this.offset) / this.rate);
        if (this.ptr >= this.events.length) { this.phraser.settle(); clearInterval(this.timer); this.timer = null; }
      };
      tick(); this.timer = setInterval(tick, 60);
    }
    stop() {
      if (this.timer) clearInterval(this.timer);
      this.timer = null;
      if (this.phraser) this.phraser.drop();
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
    const map = voiceMapFor(o.voiceCount || 9), phr = new Phraser(choir);
    o.events.slice().sort((a, b) => a.start - b.start).forEach((e) => {
      if (e.end - e.start < 0.03) return;
      phr.add(map[e.voice] == null ? e.voice : map[e.voice], e, e.start, e.end, { vel: e.vel, cents: e.cents, glideFrom: e.glideFrom, glideTime: e.glideTime, attack: e.attack, release: e.release, vowel: e.vowel, exact: e.exact });
    });
    phr.settle();
    return ctx.startRendering();
  }

  HC.Audio = { NV, TILE_VOICE, VOICE_TILE, VOICE_PAN, VOICE_NAMES, Choir, StemPlayer, Sequencer, Phraser, renderOffline, voiceMapFor, fetchBuffer, decodeAt, dbToGain };
})(typeof self !== 'undefined' ? self : globalThis);
