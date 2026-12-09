'use strict';
// ===========================================================================
// LOG ROTATION TESTS (2026-12-09) - bound the file without losing a crash record.
// ===========================================================================
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const LR = require('./log_rotate.js');

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'kai-log-'));
const F = path.join(DIR, 'crash.log');
const clean = () => { for (const n of fs.readdirSync(DIR)) { try { fs.unlinkSync(path.join(DIR, n)); } catch (e) { } } };

// ---- 1) small appends never rotate --------------------------------------------------------------
clean();
for (let i = 0; i < 50; i++) LR.appendLine(F, 'ALIVE uptime=' + i + 's', { maxBytes: 100000, keep: 3 });
assert.ok(fs.existsSync(F), 'the log exists');
assert.strictEqual(LR.status(F).archiveCount, 0, '50 small lines must not rotate anything');
assert.strictEqual(fs.readFileSync(F, 'utf8').split('\n').filter(Boolean).length, 50, 'every line was written');

// ---- 2) crossing the cap ARCHIVES, it does not truncate -----------------------------------------
clean();
for (let i = 0; i < 200; i++) LR.appendLine(F, 'X'.repeat(100), { maxBytes: 5000, keep: 3 });
assert.ok(LR.status(F).archiveCount >= 1, 'crossing the cap produced at least one archive');
const totalAfter = fs.readdirSync(DIR).reduce((a, n) => a + fs.statSync(path.join(DIR, n)).size, 0);
assert.ok(totalAfter > 5000, 'archived bytes still exist on disk - rotation is not truncation');
assert.ok(LR.status(F).size <= 5000, 'the live file is back under the cap');

// ---- 3) THE POINT: a crash record survives rotation --------------------------------------------
clean();
LR.appendLine(F, 'EXIT code=1 via at Object.<anonymous> - THE RECORD THAT MATTERS', {});
for (let i = 0; i < 500; i++) LR.appendLine(F, 'ALIVE uptime=' + i + 's', { maxBytes: 3000, keep: 3 });
const blobs = fs.readdirSync(DIR).map(n => { try { return fs.readFileSync(path.join(DIR, n), 'utf8'); } catch (e) { return ''; } }).join('\n');
assert.ok(blobs.includes('THE RECORD THAT MATTERS'), 'the crash record must still be findable after many rotations');

// ---- 4) archives are bounded by `keep` ----------------------------------------------------------
clean();
for (let i = 0; i < 2000; i++) LR.appendLine(F, 'Y'.repeat(200), { maxBytes: 2000, keep: 3 });
assert.ok(LR.status(F).archiveCount <= 3, 'keep=3 caps the number of archives, got ' + LR.status(F).archiveCount);
clean();
for (let i = 0; i < 2000; i++) LR.appendLine(F, 'Y'.repeat(200), { maxBytes: 2000, keep: 1 });
assert.ok(LR.status(F).archiveCount <= 1, 'keep=1 caps it at one archive');

// ---- 5) default cap is 2MB ----------------------------------------------------------------------
assert.strictEqual(LR.DEFAULTS.maxBytes, 2 * 1024 * 1024, 'the default cap is 2MB');
assert.ok(LR.DEFAULTS.keep >= 1, 'at least one archive is kept by default');

// ---- 6) rotate() is safe to call when there is nothing to rotate --------------------------------
clean();
assert.strictEqual(LR.rotate(F, 3), null, 'rotating a missing file returns null, not a throw');
assert.strictEqual(LR.prune(F, 3), 0, 'pruning a clean dir returns 0, not a throw');

// ---- 7) a garbage line must not break the writer -------------------------------------------------
clean();
assert.doesNotThrow(() => LR.appendLine(F, null, {}), 'null line is written as a blank line');
assert.doesNotThrow(() => LR.appendLine(F, undefined, {}), 'undefined line is handled');
assert.doesNotThrow(() => LR.appendLine(F, { toString: () => 'obj' }, {}), 'an object line is stringified');
assert.ok(fs.readFileSync(F, 'utf8').length > 0, 'something was written');

clean();
try { fs.rmdirSync(DIR); } catch (e) { }
console.log('LOG ROTATION TESTS PASS - bounded file, archived not truncated, crash records survive.');
