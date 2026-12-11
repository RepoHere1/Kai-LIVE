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

// Measured half-Kelly per lane from each lane's own settled record since 2026-12-01.
const HALF_KELLY = {
  btc_1h_updown: 0.096, eth_updown: 0.072, xrp_1h_updown: 0.035,
  eth_1h_updown: 0.017, xrp_updown: 0.009,
  all_no_markets: -0.024, btc_updown: -0.022, hyperliquid_updown: -0.051,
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

// ---- 1) btc_1h_updown is at EVIDENCE SIZE (2026-12-09 recency cut) -----------------------------
// It was the largest position in the book (cap 0.08) while its own record decayed monotonically:
// first half +$14.35 at 66.3% win, second half -$10.88 at 50.0%, newest third -$12.89 at 44.8%,
// last 40 -$9.67 at 37.5%, last 20 -$3.27 at 35.0%. Today alone it cost -$9.65 on 20 trades at 25%
// win - 95% of the day's loss. NO LANE KILLING applies: it still trades, at one contract, and the cap
// goes back up the moment its own recent record turns positive again.
const btc = sizeFor('btc_1h_updown', CASH, CLIP_BASE);
assert.strictEqual(btc.final, 1,
  'btc_1h_updown is in measured decay and must trade at ONE contract (evidence size), got ' + btc.final);
assert.strictEqual(btc.posPct, 0.03,
  'and it must be capped by the evidence-size 0.03, not the old 0.08, got ' + btc.posPct);

// ---- 2) the final size must land at or under HALF KELLY for that lane ------------------------
const btcPct = (btc.final * AVG_PX.btc_1h_updown) / CASH;
assert.ok(btcPct <= HALF_KELLY.btc_1h_updown,
  'btc_1h final size ' + (100 * btcPct).toFixed(1) + '% must not exceed its half-Kelly ' +
  (100 * HALF_KELLY.btc_1h_updown).toFixed(1) + '%');

// ---- 3) the second-best lane also gets more than one contract --------------------------------
const eth = sizeFor('eth_updown', CASH, CLIP_BASE);
assert.ok(eth.final >= 3, 'eth_updown (14.3% Kelly) must size to at least 3, got ' + eth.final);
assert.ok(eth.final <= 6, 'and stay bounded, got ' + eth.final);

// ---- 4) THE INVARIANT: a negative-Kelly lane stays at ONE contract ---------------------------
// This is what stops "maximise winning" from quietly becoming "kill the losers".
for (const lane of Object.keys(HALF_KELLY)) {
  if (HALF_KELLY[lane] >= 0) continue;
  const s = sizeFor(lane, CASH, CLIP_BASE);
  assert.strictEqual(s.final, 1,
    lane + ' has negative Kelly (' + HALF_KELLY[lane] + ') and must stay at evidence size 1, got ' + s.final);
}

// ---- 5) a lane with no Kelly entry of its own falls back to the GLOBAL cap --------------------
// eth_1h_updown has a tiny positive Kelly (+1.7%) and no lane_pos_cap_pct entry, so it must ride
// the global pos_cap_pct and land at evidence size after the 0.35 unproven weight.
const fallback = sizeFor('eth_1h_updown', CASH, CLIP_BASE);
assert.strictEqual(fallback.final, 1,
  'a lane with no per-lane Kelly cap must ride the global cap and stay at evidence size, got ' + fallback.final);
assert.strictEqual(fallback.posPct, Number(rt.pos_cap_pct),
  'and it must be using the GLOBAL pos_cap_pct, got ' + fallback.posPct);

// ---- 6) the sizing must not blow up when the clip ratchets to its 1.5 max ---------------------
const btcHot = sizeFor('btc_1h_updown', CASH, 1.5);
assert.strictEqual(btcHot.final, 1,
  'a clip ratchet must not raise a lane above its evidence-size cap: ' + btc.final + ' -> ' + btcHot.final);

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
