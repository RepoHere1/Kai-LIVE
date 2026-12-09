'use strict';
// ===========================================================================
// DUPLICATE-ENTRY GUARD (2026-12-09) - one economic position per market, always.
// ===========================================================================
// WHY. This book posts post-only maker orders that rest unfilled. A new position is pushed with
// qty:0 and only reaches qty>0 when a fill lands, and the in-flight marker is only a 30-SECOND timer.
// So while an order rested, there was no position row and no marker - and the lane entered the SAME
// market again 20-60s later. Measured on the live tape: identical 1-contract entries on one ticker,
// the second always carrying fair:0.5/edge:0, and the same LANE CLOSE printed TWICE because two
// position rows settled together. It inflated exposure, double-counted the loss and consumed the
// cluster cap, which is what kept the proven lane from trading.
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const src = fs.readFileSync(path.join(__dirname, 'live_engine.js'), 'utf8');
const i = src.indexOf('const _held =');
assert.ok(i > 0, 'the held-position guard must exist');
const guard = src.slice(i, i + 2200);

// 1) the resting-order check must exist and must be part of the refusal condition
assert.ok(/_resting/.test(guard), 'LAW: a resting entry order must be checked');
assert.ok(/kind !== 'entry'/.test(guard), 'the check must be limited to entry orders');
assert.ok(/'resting'/.test(guard) && /'pending'/.test(guard) && /'cancelling'/.test(guard),
  'all live order states must block a duplicate');
assert.ok(/_held \|\| _resting/.test(guard),
  'LAW: the refusal must fire on EITHER a held position OR a resting order');
// 2) and it must still return before any await, so the race window cannot reopen
const refusal = guard.slice(guard.indexOf('if (_held || _resting)'));
assert.ok(/return null;/.test(refusal.slice(0, 400)),
  'the refusal must return synchronously, before any await');

// 3) the reason must name which of the two fired, so the tape can tell them apart
assert.ok(/phase: _resting \? 'order-resting' : 'already-held'/.test(guard),
  'the log must distinguish a resting order from a held position');

console.log('  guard checks BOTH held positions and resting entry orders, synchronously');
console.log('DUPLICATE-ENTRY GUARD TESTS PASS - one economic position per market.');
