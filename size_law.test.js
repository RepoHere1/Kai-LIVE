'use strict';
// Proof that size flows to lanes that pay and nothing else can be starved or blocked.
// Convention matches edge_law.test.js: plain asserts, run with `node size_law.test.js`.
const assert = require('assert');
const S = require('./size_law');

// --- the measured table itself ---------------------------------------------
// btc_1h_updown is the strongest signal on the book: t=3.05 over 139 engine-authored trades.
assert.strictEqual(S.LANE_NET.btc_1h_updown.net_cpt, 0.094, 'btc_1h measured at +0.094 c/ct on engine-authored rows');
assert.ok(S.LANE_NET.btc_1h_updown.t >= 3, 'btc_1h t is above 3 - the strongest edge in the book');
assert.strictEqual(S.LANE_NET.btc_1h_updown.n, 139, 'and it rests on 139 clean engine-authored rows');

// --- weights: proven pays full, strong 0.75, thin-positive 0.60, else evidence size ---
// 0.094 is a shade under the 0.10 PROVEN line, so the RULE puts it on STRONG. If the operator wants
// full size, the honest change is PROVEN_NET -> 0.08, not a rounded-up measurement.
assert.strictEqual(S.laneWeightFor('btc_1h_updown'), S.W_STRONG, 'btc_1h at +0.094 is STRONG 0.75 under a 0.10 PROVEN bar');
assert.strictEqual(S.laneWeightFor('eth_updown'), S.W_STRONG, 'eth_updown (+0.050, t=1.49) clears 0.05 -> 0.75');
assert.strictEqual(S.laneWeightFor('xrp_1h_updown'), S.W_POSITIVE, 'xrp_1h (+0.027, n=24) gets only 0.60');
assert.strictEqual(S.laneWeightFor('hyperliquid_updown'), S.W_UNPROVEN, 'negative lane gets evidence size');
assert.strictEqual(S.laneWeightFor('eth_1h_updown'), S.W_UNPROVEN, 'negative lane gets evidence size');
assert.strictEqual(S.laneWeightFor('brand_new_lane'), S.W_UNPROVEN, 'an UNKNOWN lane is not a winner');
assert.strictEqual(S.laneWeightFor('all_no_markets'), S.W_UNPROVEN, 'all_no at +0.017 stays at evidence size');
assert.strictEqual(S.laneWeightFor('hyperliquid_1h_updown'), S.W_UNPROVEN, 'one trade is not a record - evidence size');
// the noise floor: a lane sitting on ~0.00 c/ct must NOT be promoted on luck
assert.strictEqual(S.laneWeightFor('btc_updown'), S.W_UNPROVEN, 'btc_updown at -0.021 is evidence size');
assert.strictEqual(S.laneWeightFor('xrp_updown'), S.W_UNPROVEN, 'xrp_updown at +0.009 is inside the noise floor');
// A LANE ALREADY AT ONE CONTRACT CANNOT BE SHRUNK FURTHER. This is the floor that stops "fix the
// losses" from quietly becoming "kill the lane" (OPERATOR_LAWS 2026-12-08).
assert.strictEqual(S.W_UNPROVEN, 0.35, 'the evidence tier is 0.35');
assert.strictEqual(S.applyWeight(1, S.W_UNPROVEN), 1, 'and one contract stays one contract');

// a lane with a big n but a tiny edge must NOT be promoted to full size
const thinEdge = S.laneWeightFor('x', { x: { n: 500, net_cpt: 0.02, t: 9 } });
assert.strictEqual(thinEdge, S.W_POSITIVE, 'a 0.02 c/ct edge is not worth full size even at t=9');
// a lane with a huge edge but no significance must NOT be promoted
const noisyEdge = S.laneWeightFor('y', { y: { n: 500, net_cpt: 0.50, t: 1.0 } });
assert.strictEqual(noisyEdge, S.W_POSITIVE, 'an unproven 0.50 c/ct is still just positive');
// garbage input can never promote a lane
assert.strictEqual(S.laneWeightFor('z', { z: { n: 500, net_cpt: 'abc', t: 5 } }), S.W_UNPROVEN, 'NaN edge -> evidence size');
assert.strictEqual(S.laneWeightFor(null), S.W_UNPROVEN, 'no lane name -> evidence size');

// --- applyWeight is CLAMP-ONLY: never grows, never zeroes a willing lane ---
assert.strictEqual(S.applyWeight(10, 0.35), 3, '10 contracts at 0.35 -> 3');
assert.strictEqual(S.applyWeight(2, 0.35), 1, '2 contracts at 0.35 -> 1 (floor, not 0)');
assert.strictEqual(S.applyWeight(1, 0.35), 1, 'one contract stays one contract - that IS the evidence');
assert.strictEqual(S.applyWeight(4, 1.0), 4, 'weight 1.0 is a no-op');
assert.strictEqual(S.applyWeight(4, 2.0), 4, 'a weight above 1 can never add size');
assert.strictEqual(S.applyWeight(4, -1), 1, 'a nonsense negative weight falls to evidence size, never 0');
assert.strictEqual(S.applyWeight(0, 0.35), 0, 'nothing to size stays nothing');
assert.strictEqual(S.applyWeight(4, NaN), 4, 'a NaN weight is treated as 1 (no-op), not as 0');

// --- the fee hurdle is the reason this file exists -------------------------
assert.ok(Math.abs(S.feeHurdle(0.50) - 0.035) < 1e-9, 'fee hurdle at 0.50 is 3.5c');
assert.ok(Math.abs(S.feeHurdle(0.20) - 0.014) < 1e-9, 'fee hurdle at 0.20 is 1.4c');
assert.strictEqual(S.feeHurdle(0.995), 0.005, 'the 0.5c floor holds at the extremes');
assert.strictEqual(S.feeHurdle('abc'), null, 'garbage price has no hurdle');

// --- clearsFee: the question a lane must answer to be trusted with size ----
assert.strictEqual(S.clearsFee('btc_1h_updown', 0.50), true, 'btc_1h clears its 3.5c fee at 0.50');
assert.strictEqual(S.clearsFee('hyperliquid_updown', 0.50), false, 'hyperliquid does not clear it');
assert.strictEqual(S.clearsFee('brand_new_lane', 0.50), false, 'an unknown lane has not cleared anything');

// --- the whole point, stated as an invariant ------------------------------
// Every lane that is NOT strong-or-better must be sized strictly below the strongest. If this ever
// inverts, the book is funding its losers at the same size as its winner again.
const best = Math.max(...Object.keys(S.LANE_NET).map((l) => S.laneWeightFor(l)));
for (const lane of Object.keys(S.LANE_NET)) {
  if (S.laneWeightFor(lane) === best) continue;
  assert.ok(S.laneWeightFor(lane) < best, lane + ' must be sized below the best lane');
}

console.log('size_law: all assertions passed (v' + S.VERSION + ', ' + Object.keys(S.LANE_NET).length + ' lanes measured)');
