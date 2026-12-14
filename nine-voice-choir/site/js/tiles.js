/* tiles.js — the nine faces.
 *
 * One master video holds all nine takes in a 3 x 3 grid. Each tile is a canvas
 * that copies its own cell of the current frame. In "sync" mode every tile
 * redraws every frame (the original performance). In "react" mode a tile only
 * redraws while its voice is sounding, and holds its last frame when it rests.
 * Classic script: attaches to the global HC namespace.
 */
(function (root) {
  'use strict';
  const HC = root.HC = root.HC || {};
  const CELL_W = 186, CELL_H = 152;

  class Tiles {
    constructor(container, video, poster, o) {
      this.el = container; this.video = video; this.poster = poster; this.o = o || {};
      this.mode = 'sync'; this.tiles = []; this.levels = new Array(9).fill(0);
      const A = HC.Audio;
      for (let t = 0; t < 9; t++) {
        const v = A.TILE_VOICE[t];
        const b = document.createElement('button');
        b.type = 'button'; b.className = 'tile'; b.id = 'tile-' + t; b.dataset.voice = v;
        b.style.setProperty('--voice', 'var(--v' + v + ')');
        b.setAttribute('aria-pressed', 'false');
        const c = document.createElement('canvas'); c.width = CELL_W * 2; c.height = CELL_H * 2;
        const name = document.createElement('span'); name.className = 'tile-name'; name.textContent = A.VOICE_NAMES[v];
        const note = document.createElement('span'); note.className = 'tile-note'; note.textContent = '';
        const flag = document.createElement('span'); flag.className = 'tile-flag'; flag.textContent = '';
        b.append(c, name, note, flag);
        b.addEventListener('click', (ev) => { if (this.o.onTap) this.o.onTap(v, ev); });
        container.appendChild(b);
        const g = c.getContext('2d'); g.imageSmoothingQuality = 'high';
        this.tiles.push({ t, v, b, c, g, note, flag, last: -1, shown: false });
      }
      this.byVoice = []; this.tiles.forEach((x) => { this.byVoice[x.v] = x; });
      if (poster.complete && poster.naturalWidth) this.drawAll(poster); else poster.addEventListener('load', () => { if (!this._drawnVideo) this.drawAll(poster); });
    }
    _draw(tile, src) {
      const col = tile.t % 3, row = Math.floor(tile.t / 3);
      try { tile.g.drawImage(src, col * CELL_W, row * CELL_H, CELL_W, CELL_H, 0, 0, tile.c.width, tile.c.height); tile.shown = true; } catch (e) { /* frame not ready */ }
    }
    drawAll(src) { this.tiles.forEach((x) => this._draw(x, src || this.video)); }
    setMode(mode) { this.mode = mode; }
    setNote(v, text) { const x = this.byVoice[v]; if (x.note.textContent !== text) x.note.textContent = text; }
    setFlags(v, o) {
      const x = this.byVoice[v];
      x.b.classList.toggle('is-muted', !!o.muted); x.b.classList.toggle('is-solo', !!o.solo); x.b.classList.toggle('is-out', !!o.out);
      x.b.setAttribute('aria-pressed', o.solo ? 'true' : 'false');
      x.flag.textContent = o.solo ? 'solo' : o.muted ? 'muted' : o.out ? 'resting' : '';
    }
    /* Call once per animation frame with the current loudness of each voice (0..1). */
    frame(levels) {
      const ready = this.video.readyState >= 2;
      if (ready) this._drawnVideo = true;
      for (let v = 0; v < 9; v++) {
        const x = this.byVoice[v], lv = levels ? levels[v] : 0;
        const singing = lv > 0.12;
        if (ready && (this.mode === 'sync' || singing || !x.shown)) this._draw(x, this.video);
        const q = Math.round(lv * 20) / 20;
        if (q !== x.last) { x.last = q; x.b.style.setProperty('--level', q.toFixed(2)); x.b.classList.toggle('is-singing', singing); }
      }
    }
  }
  HC.Tiles = Tiles;
})(typeof self !== 'undefined' ? self : globalThis);
