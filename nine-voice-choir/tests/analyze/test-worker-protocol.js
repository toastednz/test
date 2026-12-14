'use strict';
/*
 * The script as a classic Web Worker: load it into a fake WorkerGlobalScope (Node `vm`)
 * and exercise the message protocol.  Also checks it stays inert / exportable under Node.
 * Run:  node tests/analyze/test-worker-protocol.js
 */
const fs = require('fs');
const vm = require('vm');
const { WORKER_PATH, analyze, test, check, run, assertWellFormed } = require('./helpers');
const { buildSong } = require('./synth');

const source = fs.readFileSync(WORKER_PATH, 'utf8');

function makeWorker() {
  class WorkerGlobalScope {}
  const posted = [];
  const self = new WorkerGlobalScope();
  self.postMessage = (msg, transfer) => { posted.push(structuredClone(msg)); };
  const sandbox = { WorkerGlobalScope, self, Float32Array, Float64Array, Int8Array, Uint8Array, Int16Array, Int32Array, Uint32Array, Math, Array, Number, Object, Error, String, Infinity, NaN, isFinite, console };
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox, { filename: 'analyze-worker.js' });
  return { self, posted, sandbox };
}

test('module shape under Node', () => {
  const mod = require(WORKER_PATH);
  check(Object.keys(mod).length === 1 && typeof mod.analyze === 'function', 'module.exports = { analyze }');
  check(typeof analyze === 'function', 'analyze is a function');
});

test('script is self-contained (no imports, no network, no DOM)', () => {
  const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  for (const banned of ['importScripts', 'require(', 'import ', 'fetch(', 'XMLHttpRequest', 'WebSocket', 'document.', 'window.', 'AudioContext', 'eval(']) {
    check(code.indexOf(banned) < 0, 'must not use ' + banned);
  }
});

test('worker installs onmessage and answers analyze requests with progress + result', () => {
  const w = makeWorker();
  check(typeof w.self.onmessage === 'function', 'onmessage installed inside a WorkerGlobalScope');
  const song = buildSong({ sr: 44100, bpm: 100, bars: 4, progression: ['C:maj', 'A:min', 'F:maj', 'G:maj'] });
  w.self.onmessage({ data: { type: 'analyze', id: 'job-7', pcm: song.pcm, sampleRate: song.sr, options: {} } });
  const progress = w.posted.filter((m) => m.type === 'progress');
  const results = w.posted.filter((m) => m.type === 'result');
  check(results.length === 1, 'exactly one result message');
  check(w.posted[w.posted.length - 1].type === 'result', 'result is the last message');
  check(w.posted.every((m) => m.id === 'job-7'), 'every message carries the request id');
  check(progress.length >= 3, 'several progress messages (' + progress.length + ')');
  check(progress.every((m) => typeof m.stage === 'string' && m.fraction >= 0 && m.fraction <= 1), 'progress payload');
  const r = results[0].result;
  assertWellFormed(r, 'worker result');
  check(Math.abs(r.tempo - 100) < 2, 'tempo via worker, got ' + r.tempo);
  check(r.key.tonic === 0 && r.key.mode === 'major', 'key via worker');
  console.log('        messages: ' + progress.length + ' progress (' + progress.map((m) => m.stage).join(', ') + ') + 1 result');
});

test('worker reports errors instead of throwing, ignores unknown messages', () => {
  const w = makeWorker();
  w.self.onmessage({ data: { type: 'something-else', id: 1 } });
  w.self.onmessage({ data: null });
  w.self.onmessage({});
  check(w.posted.length === 0, 'unknown messages are ignored');
  // a pcm object whose element access throws forces an internal failure
  const evil = new Proxy({ length: 100000 }, { get(t, k) { if (k === 'length') return 100000; throw new Error('boom'); } });
  w.self.onmessage({ data: { type: 'analyze', id: 9, pcm: evil, sampleRate: 44100 } });
  const last = w.posted[w.posted.length - 1];
  check(last && last.type === 'error' && last.id === 9, 'error message posted');
  check(w.posted.every((m) => m.type !== 'result'), 'no result after a failure');
  check(typeof last.message === 'string' && last.message.indexOf('boom') >= 0, 'error message text: ' + last.message);
  // garbage input that is merely useless still yields a result
  w.posted.length = 0;
  w.self.onmessage({ data: { type: 'analyze', id: 10, pcm: null, sampleRate: 'x' } });
  check(w.posted[w.posted.length - 1].type === 'result', 'null pcm gives an (empty) result');
});

test('no onmessage handler is installed outside a worker', () => {
  const sandbox = { self: {}, module: { exports: {} }, Float32Array, Float64Array, Uint8Array, Int8Array, Int16Array, Int32Array, Uint32Array, Math };
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox);
  check(sandbox.self.onmessage === undefined, 'no handler without WorkerGlobalScope');
  check(typeof sandbox.module.exports.analyze === 'function', 'exports analyze');
});

if (require.main === module) run('analyze-worker: worker protocol');
module.exports = { run: () => run('analyze-worker: worker protocol') };
