'use strict';
// ===========================================================================
// ONE POSITION PER MARKET (2026-12-09) - the adopt/fill race that double-booked P&L.
// ===========================================================================
// THE BUG. reconcilePositions() adopts any exchange position the engine does not track, on a 60s
// timer. It could fire BETWEEN Kalshi filling an order and syncEntry() creating the position: it
// adopted a row (fair_at_entry:null) and then syncEntry created a SECOND row keyed by order_id.
// Both settled, so the same economic position was booked TWICE.
//
// THE PROOF IT WAS ONE POSITION, NOT TWO TRADES: state.live.orders holds EXACTLY ONE order per
// ticker for every doubled settlement (KXETHD-26DEC0901-T1419.99, KXBTCD-26DEC0901-T47599.99,
// KXETH15M-26DEC090115-15, KXBTC15M-26DEC090130-30, KXHYPE15M-26DEC090030-30 ...), and the second
// ledger row always carried fair=null. One order, two closes, and the tape printing LANE CLOSE twice.
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const eng = fs.readFileSync(path.join(__dirname, 'live_engine.js'), 'utf8');
const srv = fs.readFileSync(path.join(__dirname, 'server.js'), 'utf8');

// ---- 1) the fill path must look for the SAME MARKET before creating a row by order_id ---------
const i = eng.indexOf('async function syncEntry(');
assert.ok(i > 0, 'syncEntry must exist');
const sync = eng.slice(i, i + 14000);   // the whole function, not a guess at its length
assert.ok(/sameMarket/.test(sync), 'LAW: the fill path must search for an existing position on the same market');
assert.ok(/String\(p\.market_id\) === String\(rec\.ticker\)/.test(sync), 'the match must be market-based');
assert.ok(/position_merged/.test(sync), 'a merge must be visible in the tape so the race is countable');
// ...and it must NOT create a second row when it found one
const createAt = sync.indexOf("id: 'pos-'");
const findAt = sync.indexOf('sameMarket');
assert.ok(findAt > 0 && createAt > findAt, 'the market search must happen BEFORE the row is created');

// ---- 2) an adopted row already carries the exchange quantity: never add to it -----------------
assert.ok(/pos\.source === 'adopted'/.test(sync), 'LAW: the adopted case must be handled separately');
assert.ok(/position_reconciled/.test(sync), 'the reconciled case must be visible in the tape');
// target the LATE branch (the one that guards the qty increment), not the earlier merge helper
const addAt = sync.indexOf('pos.qty = Number((pos.qty + deltaQty)');
assert.ok(addAt > 0, 'the qty increment must still exist for the normal path');
const adoptedAt = sync.lastIndexOf("pos.source === 'adopted'", addAt);
assert.ok(adoptedAt > 0, 'the adopted branch must sit immediately before the qty increment');
const adoptedBlock = sync.slice(adoptedAt, addAt);
assert.ok(/return;/.test(adoptedBlock), 'the adopted branch must return BEFORE qty is added');
assert.ok(adoptedBlock.length < 1600, 'the adopted branch must stay small and obvious (got ' + adoptedBlock.length + ' chars)');

// ---- 3) the reconciler must not adopt a market an entry is still working on -------------------
const r = srv.indexOf('async function reconcilePositions(');
assert.ok(r > 0, 'reconcilePositions must exist');
const recon = srv.slice(r, r + 4000);
assert.ok(/inFlight/.test(recon), 'LAW: the reconciler must know which markets have an entry in flight');
assert.ok(/if \(inFlight\.has\(String\(x\.market_id\)\)\) continue;/.test(recon),
  'an in-flight market must be skipped, not adopted');

console.log('  fill merges by market, adopted rows never add qty, reconciler skips in-flight entries');
console.log('ONE-POSITION-PER-MARKET TESTS PASS - one order can no longer become two settlements.');
