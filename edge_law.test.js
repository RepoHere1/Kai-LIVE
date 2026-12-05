'use strict';
// Proof of the PRICE CORRIDOR AS IT NOW STANDS, plus every per-lane rule that still binds.
// Convention matches hold_rule.test.js: plain asserts, run with `node edge_law.test.js`.
//
// WHY THIS BLOCK CHANGED (2026-12-05). The corridor was RELEASED to 0.15-0.99 on operator
// instruction (AWAKEN-Kai-LIVE: "price corridor 0.15 - 0.99 (edge_law.js; was 0.15-0.49) -
// released on operator instruction, UNPROVEN"). The LAW was already released - CORE and every
// series lane read {min:0.15, max:0.99} - while this test still asserted the old 0.50 wall, so it
// failed on a correct law. The only thing wrong was the test.
//
// The old evidence is not deleted, it is just no longer the wall: at 0.60-0.70 the settled book
// lost $37.87 over 29 trades at a 44.8% win rate against a 67.7% breakeven, and above 50c the
// 1,444-trade table reads -$100.43 - which is why the release is marked UNPROVEN. That evidence
// survives as arithmetic (breakeven/paysAt below: 0.70 still needs 72.1% to break even) and as
// the per-lane DNA that continues to bind INSIDE the corridor (sides, dead zones, hours, qty).
const assert = require('assert');
const law = require('./edge_law');

// --- the corridor, both ends, on an UNKNOWN lane (CORE, not a lane's own DNA) ---------------
assert.strictEqual(law.check('generic', 'NO', 0.62).ok, true, '0.62 NO is inside the released corridor');
assert.strictEqual(law.check('generic', 'YES', 0.68).ok, true, '0.68 YES is inside the released corridor');
assert.strictEqual(law.check('generic', 'NO', 0.71).ok, true, '0.71 NO is inside the released corridor');
assert.strictEqual(law.check('generic', 'NO', 0.85).ok, true, '0.85 NO is inside the released corridor');
// certainty is inside the corridor too - its leak was SIZE, not price (qty cap asserted below)
assert.strictEqual(law.check('certainty', 'NO', 0.82).ok, true, 'certainty 0.82 is inside the corridor');
assert.strictEqual(law.check('certainty', 'YES', 0.95).ok, true, 'certainty 0.95 is inside the corridor');
// 0.50 is no longer a special number: 0.49 and 0.50 both pass
assert.strictEqual(law.check('generic', 'NO', 0.49).ok, true, '0.49 must pass');
assert.strictEqual(law.check('generic', 'NO', 0.50).ok, true, '0.50 is no longer a wall');
// the edges: 0.15 and 0.99 in, 0.14 and 1.00 out
assert.strictEqual(law.check('generic', 'YES', 0.15).ok, true, '0.15 is the floor and it passes');
assert.strictEqual(law.check('generic', 'YES', 0.14).ok, false, '0.14 is below the floor');
assert.strictEqual(law.check('generic', 'NO', 0.99).ok, true, '0.99 is the top of the corridor');
assert.strictEqual(law.check('generic', 'NO', 1.00).ok, false, '1.00 is out of the corridor');

// --- the floor (penny tickets) ---------------------------------------------
assert.strictEqual(law.check('generic', 'YES', 0.03).ok, false, '0.03 must be refused');
assert.strictEqual(law.check('generic', 'YES', 0.15).ok, true, '0.15 must pass');

// --- the paying zone passes -------------------------------------------------
assert.strictEqual(law.check('btc_updown', 'NO', 0.35).ok, true, 'btc 0.35 must pass');
assert.strictEqual(law.check('xrp_updown', 'NO', 0.45).ok, true, 'xrp 0.45 must pass');
assert.strictEqual(law.check('eth_1h_updown', 'YES', 0.35).ok, true, 'eth_1h 0.35 must pass');

// --- NOT retired any more: these two lanes lost to HOURS, not to strategy -----
// maker_harvester: -$24.11 overall, but +$16 once its losing hours are masked and
// every band it uses is positive there. lottery: -$43.74 -> +$52 the same way.
const mk = law.check('maker_harvester', 'NO', 0.45);
assert.strictEqual(mk.ok, true, 'maker_harvester may trade 0.45 again');
assert.strictEqual(law.check('maker_harvester', 'NO', 0.30).ok, false, 'maker_harvester floor 0.35');
assert.strictEqual(law.check('lottery', 'NO', 0.75).ok, true, 'lottery may trade 0.75 again');
assert.strictEqual(law.check('lottery', 'NO', 0.90).ok, false, 'lottery 0.90 no longer in its paying band');
// their hours are the fix, and they are lane-specific
assert.strictEqual(law.hourBlockedFor('lottery', 5), true, 'lottery blocked at 05Z (-$31.52 n=8)');
assert.strictEqual(law.hourBlockedFor('lottery', 20), false, 'lottery allowed at 20Z (+$13.97)');
assert.strictEqual(law.hourBlockedFor('maker_harvester', 19), true, 'harvester blocked at 19Z (-$8.26)');
assert.strictEqual(law.hourBlockedFor('maker_harvester', 4), false, 'harvester allowed at 04Z (+$4.13)');
// lane masks must not leak across lanes
assert.strictEqual(law.hourBlockedFor('btc_updown', 5), false, 'btc not blocked by lottery\'s mask');
assert.strictEqual(law.hourBlockedFor('lottery', 8), false, 'lottery not blocked by btc\'s mask');
// certainty carries no hour mask at all: HOUR_BLOCK has no entry for it, and the thing that
// protects the lane is the QTY CAP below, not an hour or a price wall.
assert.strictEqual(law.hourBlockedFor('certainty', 4), false, 'certainty not masked at 04Z');

// --- an unknown strategy inherits the corridor (no silent exemption) --------
assert.strictEqual(law.check('brand_new_lane', 'NO', 0.70).ok, true, 'unknown lanes get the released corridor');
assert.strictEqual(law.check('brand_new_lane', 'NO', 0.40).ok, true, 'unknown lanes can trade cheap');
assert.strictEqual(law.check('brand_new_lane', 'NO', 1.00).ok, false, 'unknown lanes are still bounded above');

// --- breakeven math --------------------------------------------------------
// fee is 0.07 * min(p, 1-p): at 0.40 that is 0.028, so breakeven is 0.428
assert.ok(Math.abs(law.breakeven(0.40) - 0.428) < 1e-9, 'breakeven(0.40)');
// fee at 0.70 is 0.07 * 0.30 = 0.021, so a 0.70 price must win 72.1%
assert.ok(Math.abs(law.breakeven(0.70) - 0.721) < 1e-9, 'breakeven(0.70)');
assert.strictEqual(law.breakeven('garbage'), null, 'breakeven of garbage is null');

// --- paysAt: the arithmetic form of the wall -------------------------------
// a claimed 55% at a 0.70 price still loses money (needs 71.5%)
assert.strictEqual(law.paysAt(0.70, 0.55).ok, false, '55% at 0.70 does not pay');
// a claimed 55% at a 0.40 price pays
assert.strictEqual(law.paysAt(0.40, 0.55).ok, true, '55% at 0.40 pays');

// --- edge floors -----------------------------------------------------------
assert.strictEqual(law.minEdgeFor('all_no_markets'), 0.05, 'all_no floor');
assert.strictEqual(law.minEdgeFor('btc_updown'), law.DEFAULT_EDGE_FLOOR, 'default floor');

// --- per-lane DNA: sides, dead zones, hours, qty caps ----------------------
// eth_updown is 0-for-7 on YES (-$2.97) and +$2.65 on NO: YES is banned.
assert.strictEqual(law.check('eth_updown', 'YES', 0.40).ok, false, 'eth_updown YES banned');
assert.strictEqual(law.check('eth_updown', 'NO', 0.40).ok, true, 'eth_updown NO allowed');
// btc_1h 0-for-3 YES; hyperliquid_1h 0-for-8 YES (its entire loss)
assert.strictEqual(law.allowsSide('btc_1h_updown', 'YES'), false, 'btc_1h YES banned');
assert.strictEqual(law.allowsSide('hyperliquid_1h_updown', 'YES'), false, 'hl_1h YES banned');
assert.strictEqual(law.allowsSide('btc_1h_updown', 'NO'), true, 'btc_1h NO allowed');
// btc_1h's old 0.45 wall went with the release; its SIDE BAN is what protects it now.
// (The evidence that built the old wall - 0.45-0.50 lost -$1.80 n=33 - is why this lane, unlike
// the coincident lanes, still carries NO_SIDES plus its own edge floor.)
assert.strictEqual(law.check('btc_1h_updown', 'NO', 0.47).ok, true, 'btc_1h 0.47 is inside the corridor now');
assert.strictEqual(law.check('btc_1h_updown', 'NO', 0.44).ok, true, 'btc_1h 0.44 allowed');
// xrp's measured dead zone is 0.35-0.40 (34% win, -$0.78 n=29): it survives INSIDE the corridor
assert.strictEqual(law.check('xrp_updown', 'NO', 0.37).ok, false, 'xrp 0.37 in dead zone');
assert.strictEqual(law.check('xrp_updown', 'NO', 0.35).ok, false, 'xrp 0.35 is the dead zone edge');
assert.strictEqual(law.check('xrp_updown', 'NO', 0.42).ok, true, 'xrp 0.42 allowed');
assert.strictEqual(law.check('xrp_updown', 'NO', 0.40).ok, true, 'xrp 0.40 exits the dead zone');
assert.strictEqual(law.check('xrp_updown', 'NO', 0.34).ok, true, 'xrp 0.34 allowed');
// btc_updown's 0.30-0.35 floor (that band won 30%) went too - the corridor floor is 0.15 now
assert.strictEqual(law.check('btc_updown', 'NO', 0.31).ok, true, 'btc 0.31 is inside the corridor now');
assert.strictEqual(law.check('btc_updown', 'NO', 0.25).ok, true, 'btc 0.25 allowed');
assert.strictEqual(law.check('btc_updown', 'NO', 0.14).ok, false, 'btc still floored at 0.15');
assert.strictEqual(law.check('btc_updown', 'NO', 0.35).ok, true, 'btc 0.35 allowed');
// all_no: its old 0.45 wall went with the release as well
assert.strictEqual(law.check('all_no_markets', 'NO', 0.44).ok, true, 'all_no 0.44 allowed');
assert.strictEqual(law.check('all_no_markets', 'NO', 0.46).ok, true, 'all_no 0.46 allowed now');
assert.strictEqual(law.check('all_no_markets', 'NO', 0.29).ok, true, 'all_no 0.29 allowed now');
assert.strictEqual(law.check('all_no_markets', 'NO', 0.10).ok, false, 'all_no still floored at 0.15');

// --- lane-scoped hours: 05Z is +$1.41 for eth_1h but -$3.05 for xrp --------
assert.strictEqual(law.hourBlockedFor('xrp_updown', 5), true, 'xrp blocked at 05Z');
assert.strictEqual(law.hourBlockedFor('eth_1h_updown', 5), false, 'eth_1h allowed at 05Z');
assert.strictEqual(law.hourBlockedFor('certainty', 18), false, 'certainty allowed at 18Z (+$4.68)');
assert.strictEqual(law.hourBlockedFor('btc_updown', 4), false, 'no lane-wide block for btc');

// --- certainty sizing: the leak was SIZE, not selection -------------------
assert.strictEqual(law.qtyCapFor('certainty'), 2, 'certainty capped at 2 contracts');
assert.strictEqual(law.qtyCapFor('btc_updown'), null, 'other lanes uncapped by the law');

// --- an unknown lane still inherits the corridor, both ends ----------------
assert.strictEqual(law.check('some_new_lane', 'NO', 0.40).ok, true, 'unknown lane may trade 0.40');
assert.strictEqual(law.check('some_new_lane', 'NO', 0.60).ok, true, 'unknown lane gets the released corridor');
assert.strictEqual(law.check('some_new_lane', 'NO', 1.00).ok, false, 'unknown lane is still bounded above');

console.log('edge_law: all assertions passed (v' + law.VERSION + ')');
