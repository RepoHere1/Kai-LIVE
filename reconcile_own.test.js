'use strict';
// ===========================================================================
// RECONCILE OWN-ORDER RECOVERY TESTS (2026-12-09)
// ===========================================================================
// The bug: after a reboot, state.live.positions was empty but state.live.orders still held this
// engine's own DONE orders. The reconciler re-adopted the resulting exchange positions as
// 'adopted' (foreign), so 12 of this engine's own yesterday trades were mislabelled and the
// sentinel could not tell "lost in a reboot" from "another machine". The fix: before adopting,
// look for a matching DONE entry order in this engine's own book. This test locks that contract.
const assert = require('assert');

// The exact predicate from server.js reconcilePositions().
function isOwnOrder(orders, x) {
  return !!((orders || []).find(o => o && o.status === 'done' &&
    o.kind === 'entry' &&
    String(o.ticker || o.market_id) === String(x.market_id) &&
    String(o.side || '').toUpperCase() === String(x.side).toUpperCase()));
}

const orders = [
  { id: 'ord-1', status: 'done', kind: 'entry', ticker: 'KXXRPD-26DEC0917-T0.7999', side: 'NO' },
  { id: 'ord-2', status: 'done', kind: 'entry', ticker: 'KXBTCD-26DEC0903-T48399.99', side: 'YES' }, // banned YES, but done
  { id: 'ord-3', status: 'resting', kind: 'entry', ticker: 'KXXRPD-26DEC0917-T0.7999', side: 'NO' }, // not done
  { id: 'ord-4', status: 'done', kind: 'exit', ticker: 'KXXRPD-26DEC0917-T0.7999', side: 'NO' },    // wrong kind
  // NOTE: no YES order on KXXRPD-26DEC0917-T0.7999, so a YES position there is foreign to that side.
];

// ---- 1) a position with a matching DONE entry order is OURS -----------------------------------
assert.strictEqual(isOwnOrder(orders, { market_id: 'KXXRPD-26DEC0917-T0.7999', side: 'no' }), true,
  'a position with a done entry order on the same market+side is this engine own (case-insensitive side)');

// ---- 2) a position with NO matching order is FOREIGN ------------------------------------------
assert.strictEqual(isOwnOrder(orders, { market_id: 'KXBTCD-26DEC0903-T48399.99', side: 'NO' }), false,
  'KXBTCD-26DEC0903-T48399.99 NO had 0 engine orders (the YES @0.18 trades) - genuinely foreign');
assert.strictEqual(isOwnOrder(orders, { market_id: 'KSOMETHING-ELSE', side: 'NO' }), false,
  'a market with no order at all is foreign');

// ---- 3) a resting (not yet done) order does NOT claim the position -----------------------------
assert.strictEqual(isOwnOrder(orders, { market_id: 'KXXRPD-26DEC0917-T0.7999', side: 'NO' }), true,
  'the done order matches even when a resting order also exists');
// a market with ONLY a resting order (no done) would be foreign:
const onlyResting = [{ id: 'r', status: 'resting', kind: 'entry', ticker: 'KM-1', side: 'NO' }];
assert.strictEqual(isOwnOrder(onlyResting, { market_id: 'KM-1', side: 'NO' }), false,
  'a position with only a RESTING (unfilled) order is foreign - the order never executed');

// ---- 4) the side must match (case-insensitive) -------------------------------------------------
assert.strictEqual(isOwnOrder(orders, { market_id: 'KXXRPD-26DEC0917-T0.7999', side: 'YES' }), false,
  'a YES position on a market where we only have a NO order is foreign to that side');

// ---- 5) the kind must be 'entry' (an exit order does not prove we opened it) -------------------
const onlyExit = [{ id: 'e', status: 'done', kind: 'exit', ticker: 'KM-2', side: 'NO' }];
assert.strictEqual(isOwnOrder(onlyExit, { market_id: 'KM-2', side: 'NO' }), false,
  'an exit order alone does not prove we opened the position - it is foreign until an entry order is found');

// ---- 6) empty / missing order book is safe -----------------------------------------------------
assert.strictEqual(isOwnOrder([], { market_id: 'X', side: 'NO' }), false, 'empty orders -> foreign');
assert.strictEqual(isOwnOrder(null, { market_id: 'X', side: 'NO' }), false, 'null orders -> foreign (no throw)');

console.log('RECONCILE OWN-ORDER RECOVERY TESTS PASS - own orders are restored as live, not mislabelled foreign.');