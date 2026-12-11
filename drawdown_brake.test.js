'use strict';
// ===========================================================================
// DRAWDOWN BRAKE TESTS (2026-12-09) - it must shrink risk, never block a lane.
// ===========================================================================
const assert = require('assert');
const B = require('./drawdown_brake.js');

// ---- 1) the brake curve ----------------------------------------------------------------------
// UPDATED 2026-12-10: the trigger was RAISED 10% -> 25% on operator order ("Max loss: 8.3% per
// order/trade/position ($5 at $60), brake at 25% ($15)"). 10-24% down is now normal wobble;
// TRIGGER and DEEP are both 0.25, so the operative brake is the DEEP CUT at 25%+ and CUT (0.5)
// is currently unreachable — recorded here so that fact is in the test, not a surprise.
assert.strictEqual(B.brakeFor(100, 100), 1, 'at the peak: full size');
assert.strictEqual(B.brakeFor(105, 100), 1, 'ABOVE the peak (new high): full size');
assert.strictEqual(B.brakeFor(95, 100), 1, '5% down is inside the normal wobble: full size');
assert.strictEqual(B.brakeFor(89, 100), 1, '11% down no longer brakes (trigger is 25% now)');
assert.strictEqual(B.brakeFor(90, 100), 1, 'exactly 10% down no longer brakes');
assert.strictEqual(B.brakeFor(80, 100), 1, '20% down is still inside the wobble band');
assert.strictEqual(B.brakeFor(74, 100), B.DEEP_CUT, '26% down goes to the deep cut');
assert.strictEqual(B.brakeFor(75, 100), B.DEEP_CUT, 'exactly 25% down goes deep');

// ---- 2) it can never BLOCK and never grow ----------------------------------------------------
for (const mult of [B.brakeFor(50, 100), B.brakeFor(1, 100), B.brakeFor(0.001, 100)]) {
  assert.ok(mult > 0, 'the brake must never return zero - a lane that cannot trade cannot be cured');
  assert.ok(mult <= 1, 'the brake is CLAMP ONLY, it can never raise the stake');
}
assert.strictEqual(B.applyBrake(10, B.CUT), 5, '10 contracts halved = 5');
assert.strictEqual(B.applyBrake(1, B.CUT), 1, 'one contract stays one contract - the evidence size');
assert.strictEqual(B.applyBrake(10, 1), 10, 'multiplier 1 is a no-op');
assert.strictEqual(B.applyBrake(10, 2), 10, 'a multiplier above 1 can never add size');
assert.strictEqual(B.applyBrake(10, -5), 10, 'garbage falls back to no-op, not to zero');
assert.strictEqual(B.applyBrake(10, NaN), 10, 'NaN falls back to no-op');
assert.strictEqual(B.applyBrake(3, B.DEEP_CUT), 1, 'the deep cut floors at one contract, never 0');

// ---- 3) garbage in must never brake or unbrake the book --------------------------------------
assert.strictEqual(B.brakeFor(NaN, 100), 1, 'an unreadable cash figure must not brake (engine already refuses to size it)');
assert.strictEqual(B.brakeFor(100, NaN), 1, 'an unknown peak must not brake - fail OPEN, never stuck small');
assert.strictEqual(B.brakeFor(100, 0), 1, 'a zero peak is not a drawdown');

// ---- 4) the peak never ratchets down ---------------------------------------------------------
assert.strictEqual(B.nextPeak(120, 100), 120, 'a new high becomes the peak');
assert.strictEqual(B.nextPeak(90, 100), 100, 'a dip does NOT lower the peak');
assert.strictEqual(B.nextPeak(100, 100), 100, 'flat holds the peak');
assert.strictEqual(B.nextPeak(NaN, 100), 100, 'an unreadable cash figure does not destroy the peak');
assert.strictEqual(B.nextPeak(50, 0), 50, 'the first reading seeds the peak');

// ---- 5) THE POINT: a loss cluster is survivable at braked size --------------------------------
// Simulate 6 straight losses from the peak, with and without the brake, on a $40 book staking 8%.
let eqNo = 40, eqBrake = 40;
const PEAK = 40, STAKE = 0.08;
for (let i = 0; i < 6; i++) {
  const betNo = eqNo * STAKE;
  const betBr = eqBrake * STAKE * B.brakeFor(eqBrake, PEAK);
  eqNo -= betNo;
  eqBrake -= betBr;
}
assert.ok(eqBrake > eqNo, 'the braked book must end higher after a loss cluster');
console.log('  6 straight losses from $40 staking 8%: no brake -> $' + eqNo.toFixed(2) +
  ', braked -> $' + eqBrake.toFixed(2) + ' (brake saves $' + (eqBrake - eqNo).toFixed(2) + ')');

// ---- 6) THE EXACT ENGINE BLOCK (live_engine.js) - seeding must not be a no-op ------------------
// This mirrors the sizing site verbatim. The first version read the peak WITHOUT seeding it, so on a
// fresh state the comparison `cash > peak` was false, no peak was ever written, and the brake would
// have stayed dormant for the life of the process. Lock the seeding in.
function engineSizingBlock(state, cash, qty) {
  if (!(Number(state.dd_peak) > 0) && Number(cash) > 0) state.dd_peak = Number(cash);   // SEED
  const ddPeak = Number(state.dd_peak) > 0 ? Number(state.dd_peak) : 0;
  const brakeMult = B.brakeFor(cash, ddPeak);
  if (Number(cash) > ddPeak) state.dd_peak = Number(cash);                              // ratchet UP only
  const final = B.applyBrake(qty, brakeMult);
  return { final, brakeMult, peak: state.dd_peak };
}
const freshening = {};
let r = engineSizingBlock(freshening, 40, 4);
assert.strictEqual(freshening.dd_peak, 40, 'the FIRST call must seed the peak from cash');
assert.strictEqual(r.final, 4, 'a fresh book is not braked');
r = engineSizingBlock(freshening, 50, 4);            // a new high
assert.strictEqual(freshening.dd_peak, 50, 'a new high becomes the peak');
assert.strictEqual(r.final, 4, 'at a high-water mark: full size');
r = engineSizingBlock(freshening, 37, 4);            // 26% below the 50 peak
assert.strictEqual(freshening.dd_peak, 50, 'a drawdown never lowers the peak');
assert.strictEqual(r.final, 1, '26% underwater: the deep cut floors a 4-contract order at 1');
r = engineSizingBlock(freshening, 44, 4);            // recovered to 12% below
assert.strictEqual(r.brakeMult, 1, 'recovery to 12% below no longer brakes (trigger is 25%)');
r = engineSizingBlock(freshening, 50, 4);            // fully recovered
assert.strictEqual(r.brakeMult, 1, 'back at the peak: the brake releases BY ITSELF');

console.log('DRAWDOWN BRAKE TESTS PASS - shrinks risk under water, never blocks a lane.');
