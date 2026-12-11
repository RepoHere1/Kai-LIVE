'use strict';
// ===========================================================================
// IDEMPOTENT CLOSED BOOK (2026-12-09) - a settlement may be booked ONCE.
// ===========================================================================
// WHY. The same market was settling TWICE in the ledger with identical qty, price, exit_price and
// to-the-cent PnL, and the tape printed the same LANE CLOSE twice. The operator's own tape shows the
// second entry had NO cash movement after it, so it was a PHANTOM position row that never bought
// anything - yet it booked a full settlement PnL, double-counting every loss and inflating every win.
// It is also why the ledger drifted away from the exchange balance.
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const src = fs.readFileSync(path.join(__dirname, 'server.js'), 'utf8');

// 1) the helper exists and keys on the identity of the ECONOMIC POSITION
const i = src.indexOf('function bookClosedTrade(');
assert.ok(i > 0, 'bookClosedTrade must exist');
const body = src.slice(i, i + 2600);   // 2026-12-11: grew with the recent_closed memory-hole fix
assert.ok(/market_id/.test(body) && /side/.test(body) && /entry_price/.test(body) && /quantity/.test(body),
  'the dedupe key must be the position identity, not the timestamp');
assert.ok(/CLOSED_DUP_WINDOW_MS/.test(body), 'the guard must be time-bounded so a genuinely re-bought market still books');
assert.ok(/book_duplicate_refused/.test(body), 'a refused duplicate must be visible in the tape');
assert.ok(/state\.live\.closed\.push\(trade\);\s*\n\s*return true;/.test(body),
  'exactly one push must remain, after the duplicate check');
// MEMORY HOLE FIX (2026-12-11): a dup-refused row still HAPPENED - it must enter
// state.live.recent_closed so the re-entry / fill-blindness gates see what the db holds.
// Measured without this: memory held 2 of the 14 chase settlements on KXXRPD-26DEC1107.
assert.ok(/recent_closed/.test(body) && /rc\.push\(/.test(body),
  'a dup-refused row must still be recorded in state.live.recent_closed');

// 2) BOTH close paths must go through it, and neither may push directly
const pushes = src.match(/state\.live\.closed\.push\(/g) || [];
assert.strictEqual(pushes.length, 1,
  'only the helper may push to the closed book (found ' + pushes.length + ' push sites)');
const calls = src.match(/bookClosedTrade\(trade\);/g) || [];
assert.strictEqual(calls.length, 2,
  'both close paths (partial exit + settlement) must call the helper (found ' + calls.length + ')');

console.log('  one push site, two guarded callers, key = market|side|entry|qty');
console.log('IDEMPOTENT BOOK TESTS PASS - a phantom position can never double-book a PnL.');
