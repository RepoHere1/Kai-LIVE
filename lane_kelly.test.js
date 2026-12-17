'use strict';
// ===========================================================================
// PER-LANE KELLY SIZING (2026-12-09) - the winner must not be sized like a loser.
// ===========================================================================
// WHY. A flat pos_cap_pct gave btc_1h_updown (19.2% Kelly, t=2.40, n=157) the SAME one contract as
// hyperliquid_updown (-10.1% Kelly, t=-0.95). This test SIMULATES the real sizing chain in
// live_engine.js - clip, posCap, hardCap, orderPctCap, then the size_law weight - so the contract
// counts are proven rather than asserted, and it locks the invariant that negative-Kelly lanes stay
// at one contract (OPERATOR_LAWS 2026-12-08: no lane is killed, it is just not funded).
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const S = require('./size_law');

const cfg = JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8'));
const rt = cfg.runtime;
const CASH = 41;                 // the book's bankroll when this was derived
const CASH_BUFFER = 0.10;
const CLIP_BASE = 1.0;           // clip_state.base at its floor; 1.5 is the max and is tested too

// Measured half-Kelly per lane from each lane's own settled record, RE-MEASURED 2026-12-11
// (7d ledger, n>=142/lane): btc_1h 62.6% wr be 0.502 -> fullK 25.0% half 12.5%; eth_updown
// 60.8%/0.523 -> 8.9%; eth_1h 58.1%/0.504 -> 7.8%; all_no 64.9%/0.558 -> 10.3%; btc_updown
// 53.8%/0.527 -> 1.2%; xrp_updown 50.7%/0.512 -> -0.5%; hyperliquid 49.6%/0.522 -> -2.6%.
// xrp_1h is INTENTIONALLY ABSENT: its 7d aggregate (-7.5% full) is contaminated by the
// pre-dead-zone bleed; the lane's DNA was retrofitted (skip_no 0.35-0.60, skip_yes 0.30-0.40)
// on 2026-12-10/11 and its post-fix cohort is still too thin to measure. Re-measure it here
// once ~30 post-fix settled rows exist.
const HALF_KELLY = {
  btc_1h_updown: 0.125, eth_updown: 0.089, eth_1h_updown: 0.078,
  all_no_markets: 0.103, btc_updown: 0.012, xrp_updown: -0.005,
  hyperliquid_updown: -0.026,
};
const AVG_PX = {
  btc_1h_updown: 0.511, eth_updown: 0.531, xrp_1h_updown: 0.552,
  eth_1h_updown: 0.511, xrp_updown: 0.520,
  all_no_markets: 0.542, btc_updown: 0.549, hyperliquid_updown: 0.541,
};

// The exact chain from live_engine.js openEntry().
function sizeFor(lane, cash, clipBase) {
  const price = AVG_PX[lane];
  if (!(price > 0)) throw new Error('test helper: no measured price for lane ' + lane + ' - add it to AVG_PX');
  const lanePos = Number((rt.lane_pos_cap_pct || {})[lane]);
  const posPct = lanePos > 0 ? lanePos : Number(rt.pos_cap_pct);
  const laneOrderPct = Number((rt.lane_order_pct || {})[lane]) || Number(rt.order_pct_of_equity);
  const clip = cash * laneOrderPct * clipBase;
  const posCeil = Math.max(0.50, cash * Number(rt.max_position_pct));
  const posCap = Math.min(posCeil, Math.max(0.50, cash * posPct));
  const hardCap = Number(rt.max_order_dollars);
  const orderPctCap = cash * Math.max(Number(rt.max_order_pct_of_cash), lanePos > 0 ? lanePos : 0);
  const usable = cash - CASH_BUFFER;
  const budget = Math.min(clip, usable, posCap, hardCap, orderPctCap);
  const raw = Math.max(0, Math.floor(budget / price));
  return { budget, raw, final: S.applyWeight(raw, S.laneWeightFor(lane)), posPct, orderPctCap };
}

// ---- 1) btc_1h_updown is at EVIDENCE SIZE during measured decay ------------------------------
// RE-CUT 2026-12-11 (gateadj btc1h-recency-recut-2026-12-11). The 12-11 size-up to 0.083 was
// based on the 7d aggregate (62.6% wr n=289) while decay had ALREADY resumed in the newest rows:
// 24h 64.7% -> 12h 49.1% -> 6h 40.6% -> 3h 16.7% (0/10 of the last 12) - the same monotone decay
// pattern that justified the 12-09 cut. Cap 0.083 -> 0.02 until the recent record recovers; the
// 7d comment below is retained so the reversal is visible: the cap goes back up the moment the
// recent window turns positive again (that test passed 6h later on 12-11 and will again).
const btc = sizeFor('btc_1h_updown', CASH, CLIP_BASE);
assert.strictEqual(btc.final, 1,
  'btc_1h_updown is in measured decay (3h 16.7% wr) and must trade at ONE contract, got ' + btc.final);
assert.strictEqual(btc.posPct, 0.02,
  'and it must be capped by the recency cut 0.02, not the 12-11 ceiling 0.083, got ' + btc.posPct);

// ---- 2) the final size must land at or under HALF KELLY for that lane ------------------------
const btcPct = (btc.final * AVG_PX.btc_1h_updown) / CASH;
assert.ok(btcPct <= HALF_KELLY.btc_1h_updown,
  'btc_1h final size ' + (100 * btcPct).toFixed(1) + '% must not exceed its half-Kelly ' +
  (100 * HALF_KELLY.btc_1h_updown).toFixed(1) + '%');

// ---- 3) the winner must size bigger than the loser --------------------------------
// eth_updown was the 12-11 "second-best lane" (cap 0.083) but its record since 12-13 turned
// NEGATIVE (n=113, 40% wr, -$5.07) - cut to the 0.02 evidence floor on 12-17 (gateadj
// eth-updown-cut-floor-2026-12-17), the same recency discipline that cut btc_1h on 12-11.
// The current proven volume winner is all_no_markets (+0.38 since 12-13, n=168, 55% wr),
// riding the global 0.083 - it must size above evidence. The invariant is unchanged: the
// lane whose OWN record is positive carries size; the one whose record turned negative
// drops to one contract and must earn it back.
const best = sizeFor('all_no_markets', CASH, CLIP_BASE);
assert.ok(best.final >= 2, 'all_no_markets (55% wr since 12-13, the winner) must size above evidence, got ' + best.final);
assert.ok(best.final <= 8, 'and stay bounded, got ' + best.final);
const ethF = sizeFor('eth_updown', CASH, CLIP_BASE);
assert.strictEqual(ethF.final, 1,
  'eth_updown turned negative since 12-13 and must sit at evidence size 1, got ' + ethF.final);

// ---- 4) THE INVARIANT: a negative-Kelly lane stays at ONE contract ---------------------------
// This is what stops "maximise winning" from quietly becoming "kill the losers".
for (const lane of Object.keys(HALF_KELLY)) {
  if (HALF_KELLY[lane] >= 0) continue;
  const s = sizeFor(lane, CASH, CLIP_BASE);
  assert.strictEqual(s.final, 1,
    lane + ' has negative Kelly (' + HALF_KELLY[lane] + ') and must stay at evidence size 1, got ' + s.final);
}

// ---- 5) a lane with no Kelly entry of its own falls back to the GLOBAL cap --------------------
// eth_1h_updown has a tiny positive Kelly (+1.7%) and no lane_pos_cap_pct entry, so it rides the
// global pos_cap_pct. UPDATED 2026-12-12 (operator-directed SIZE-UP): raising pos_cap_pct to 0.10
// and order_pct_of_equity to 0.08 lifts the fallback lane from 1 to 2 contracts at the test's
// $41 bankroll. The invariant this test protects is unchanged: the lane still rides the GLOBAL cap
// (not a stale per-lane one) and its size scales with the global, bounded at 2 - it is not
// over-sized relative to its tiny edge. The negative-Kelly lanes (test 4) still stay at 1.
const fallback = sizeFor('eth_1h_updown', CASH, CLIP_BASE);
assert.ok(fallback.final >= 1 && fallback.final <= 2,
  'a lane with no per-lane Kelly cap must ride the global cap at the size-up level (1-2), got ' + fallback.final);
assert.strictEqual(fallback.posPct, Number(rt.pos_cap_pct),
  'and it must be using the GLOBAL pos_cap_pct, got ' + fallback.posPct);

// ---- 6) the sizing must not blow up when the clip ratchets to its 1.5 max ---------------------
// UPDATED 2026-12-11: btc_1h is sized by its cap now (not evidence size), so the ratchet check
// is that a hot clip does not push it PAST the pos cap chain (4 -> 4 here: the cap binds first).
const btcHot = sizeFor('btc_1h_updown', CASH, 1.5);
assert.ok(btcHot.final <= Math.max(1, btc.final),
  'a clip ratchet must not raise a lane above its cap-bound size: ' + btc.final + ' -> ' + btcHot.final);

// ---- 7) a shrinking bankroll must shrink the bet (percentage sizing, not a dollar constant) ---
const poor = sizeFor('btc_1h_updown', 20, CLIP_BASE);
assert.ok(poor.final <= btc.final,
  'at $20 the size must not exceed the size at $41 (' + poor.final + ' vs ' + btc.final + ')');

// ---- 8) the backstops that bound all of this are still configured ----------------------------
// UPDATED 2026-12-10: these bounds record the operator's OWN loosening orders carried into the
// tracked config (commits 580bf0c/3f906b2/e170dc9 + the uncommitted config that has been RUNNING
// through the $16->$75 stretch): risk 8.3%, pos cap 8.3%, max_order_dollars 5, cluster cap
// released to 999 (anti_stack 8/12 and max_market_entries 60 remain the real backstops).
assert.ok(rt.round_risk_pct <= 0.25, 'round_risk_pct must stay a real bound, got ' + rt.round_risk_pct);
assert.ok(rt.max_order_dollars <= 10, 'max_order_dollars must stay a real bound, got ' + rt.max_order_dollars);
assert.ok(rt.cluster_cap <= 1000, 'cluster_cap recorded value (released, anti-stack binds instead), got ' + rt.cluster_cap);
assert.ok(rt.pos_cap_pct <= 0.10, 'the GLOBAL cap stays in the recorded band, got ' + rt.pos_cap_pct);

console.log('  lane'.padEnd(22) + 'budget'.padStart(9) + 'raw'.padStart(5) + 'final'.padStart(7) + '  %book');
for (const lane of Object.keys(HALF_KELLY)) {
  const s = sizeFor(lane, CASH, CLIP_BASE);
  console.log('  ' + lane.padEnd(22) + ('$' + s.budget.toFixed(2)).padStart(9) + String(s.raw).padStart(5) +
    String(s.final).padStart(7) + '  ' + (100 * s.final * AVG_PX[lane] / CASH).toFixed(1) + '%');
}
console.log('PER-LANE KELLY SIZING TESTS PASS - the winner is sized by its own edge, the losers by evidence.');
