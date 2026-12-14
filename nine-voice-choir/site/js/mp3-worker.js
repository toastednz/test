/* mp3-worker.js — encodes a rendered mix to MP3 off the main thread (lamejs, LGPL, see vendor/). */
/* global lamejs, importScripts */
importScripts('vendor/lame.min.js');
self.onmessage = function (ev) {
  const m = ev.data;
  if (!m || m.type !== 'encode') return;
  try {
    const left = m.left, right = m.right || m.left, n = left.length, ch = m.right ? 2 : 1;
    const enc = new lamejs.Mp3Encoder(ch, m.sampleRate, m.kbps || 160);
    const BLOCK = 1152 * 40, out = [];
    const toInt = (f, a, len) => { const o = new Int16Array(len); for (let i = 0; i < len; i++) { let x = f[a + i]; x = x > 1 ? 1 : x < -1 ? -1 : x; o[i] = x < 0 ? x * 32768 : x * 32767; } return o; };
    for (let a = 0; a < n; a += BLOCK) {
      const len = Math.min(BLOCK, n - a);
      const buf = ch === 2 ? enc.encodeBuffer(toInt(left, a, len), toInt(right, a, len)) : enc.encodeBuffer(toInt(left, a, len));
      if (buf.length) out.push(new Uint8Array(buf));
      if ((a / BLOCK) % 8 === 0) self.postMessage({ type: 'progress', fraction: a / n });
    }
    const end = enc.flush(); if (end.length) out.push(new Uint8Array(end));
    let total = 0; out.forEach((b) => { total += b.length; });
    const all = new Uint8Array(total); let p = 0; out.forEach((b) => { all.set(b, p); p += b.length; });
    self.postMessage({ type: 'done', data: all.buffer }, [all.buffer]);
  } catch (e) {
    self.postMessage({ type: 'error', message: String((e && e.message) || e) });
  }
};
