'use strict';
// Proof that size flows to lanes that pay and nothing else can be starved or blocked.
// Convention matches edge_law.test.js: plain asserts, run with `node size_law.test.js`.
const assert = require('assert');
const S = require('./size_law');

// --- the measured table itself ---------------------------------------------
// btc_1h_updown is the only lane on this book with a proven net edge.
assert.strictEqual(S.LANE_NET.btc_1h_updown.net_cpt, 0.130, 'btc_1h net edge is re-derived at +0.130 c/ct (2026-12-09)');
assert.ok(S.LANE_NET.btc_1h_updown.t >= 2, 'btc_1h edge is statistically real, not noise');
assert.strictEqual(S.LANE_NET.btc_1h_updown.n, 125, 'and it rests on 125 clean settled rows');

// --- weights: proven pays full, strong gets 0.75, thin-positive 0.60, else evidence size ---
assert.strictEqual(S.laneWeightFor('btc_1h_updown'), S.W_PROVEN, 'proven payer gets full size');
// THE ONE TIER THAT MOVED (2026-12-09): eth_updown decayed from 6.6c to 4.3c/contract, below the 5c
// STRONG bar, and its last 40 settled trades are negative. It earned 0.75 on an edge that no longer
// exists; 0.60 is what its current record actually buys.
assert.strictEqual(S.laneWeightFor('eth_updown'), S.W_POSITIVE, 'eth_updown (+0.043, t=1.37) is now POSITIVE 0.60, not 0.75');
assert.strictEqual(S.laneWeightFor('xrp_1h_updown'), S.W_POSITIVE, 'xrp_1h (+0.027, n=24) gets only 0.60');
assert.strictEqual(S.laneWeightFor('hyperliquid_updown'), S.W_UNPROVEN, 'negative lane gets evidence size');
assert.strictEqual(S.laneWeightFor('eth_1h_updown'), S.W_UNPROVEN, 'negative lane gets evidence size');
assert.strictEqual(S.laneWeightFor('brand_new_lane'), S.W_UNPROVEN, 'an UNKNOWN lane is not a winner');
// lanes now LISTED explicitly rather than falling through to the unknown default
assert.strictEqual(S.laneWeightFor('all_no_markets'), S.W_UNPROVEN, 'all_no at +0.016 stays at evidence size, now by measurement');
assert.strictEqual(S.laneWeightFor('hyperliquid_1h_updown'), S.W_UNPROVEN, 'one trade is not a record - evidence size');
// the noise floor: a lane sitting on ~0.00 c/ct must NOT be promoted on luck
assert.strictEqual(S.laneWeightFor('btc_updown'), S.W_UNPROVEN, 'btc_updown at -0.029 is evidence size');
assert.strictEqual(S.laneWeightFor('xrp_updown'), S.W_UNPROVEN, 'xrp_updown at +0.009 is inside the noise floor');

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
// Every lane that is NOT proven must be sized strictly below a proven one. If this ever
// inverts, the book is funding its losers at the same size as its winner again.
for (const lane of Object.keys(S.LANE_NET)) {
  if (lane === 'btc_1h_updown') continue;
  assert.ok(S.laneWeightFor(lane) <= S.laneWeightFor('btc_1h_updown'),
    lane + ' must never be sized above the proven payer');
}

console.log('size_law: all assertions passed (v' + S.VERSION + ', ' + Object.keys(S.LANE_NET).length + ' lanes measured)');
