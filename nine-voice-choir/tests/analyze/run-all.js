'use strict';
/* Runs every analyze-worker test file.  Usage:  node tests/analyze/run-all.js */
const files = ['./test-dsp', './test-songs', './test-robustness', './test-worker-protocol', './test-performance'];
let failed = 0;
const t0 = Date.now();
for (const f of files) failed += require(f).run();
console.log('\n' + (failed ? failed + ' test(s) FAILED' : 'all tests passed') + ' in ' + ((Date.now() - t0) / 1000).toFixed(1) + ' s');
process.exitCode = failed ? 1 : 0;
