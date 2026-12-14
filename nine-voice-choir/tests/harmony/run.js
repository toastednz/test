/* Runs every harmony test file: node tests/harmony/run.js   (add --examples to print the listening material too) */
'use strict';
const { spawnSync } = require('child_process');
const path = require('path');
let failed = false;
for (const f of ['theory.test.js', 'progressions.test.js', 'arranger.test.js']) {
  const r = spawnSync(process.execPath, [path.join(__dirname, f)], { stdio: 'inherit' });
  if (r.status !== 0) failed = true;
}
if (process.argv.includes('--examples')) spawnSync(process.execPath, [path.join(__dirname, 'examples.js')], { stdio: 'inherit' });
console.log(failed ? '\nSOME HARMONY TESTS FAILED' : '\nall harmony tests passed');
process.exit(failed ? 1 : 0);
