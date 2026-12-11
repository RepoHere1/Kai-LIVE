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
// UPDATED 2026-12-10: the GLOBAL DEAD ZONE 0.65-0.80 was REMOVED on 2026-12-09 ("the dead zone
// was blocking profitable trades") and the live ledger backs the removal: xrp_1h NO 0.70-0.80
// is 93-100% win (+$4.03 n=20) and it was the corridor that refused it. What still refuses
// money-losers inside the corridor is the per-lane DNA (skips, side bans), not a global wall.
assert.strictEqual(law.check('generic', 'NO', 0.62).ok, true, '0.62 NO is inside the corridor');
assert.strictEqual(law.check('generic', 'YES', 0.64).ok, true, '0.64 YES is inside the corridor');
assert.strictEqual(law.check('generic', 'YES', 0.68).ok, true, '0.68 YES is inside the corridor');
assert.strictEqual(law.check('generic', 'NO', 0.71).ok, true, '0.71 NO is inside the corridor');
assert.strictEqual(law.check('generic', 'NO', 0.85).ok, true, '0.85 NO is inside the corridor');
// certainty is inside the corridor too - its leak was SIZE, not price (qty cap asserted below)
assert.strictEqual(law.check('certainty', 'NO', 0.82).ok, true, 'certainty 0.82 is inside the corridor');
assert.strictEqual(law.check('certainty', 'YES', 0.95).ok, true, 'certainty 0.95 is inside the corridor');
// 0.50 is no longer a special number: 0.49 and 0.50 both pass
assert.strictEqual(law.check('generic', 'NO', 0.49).ok, true, '0.49 must pass');
assert.strictEqual(law.check('generic', 'NO', 0.50).ok, true, '0.50 is no longer a wall');
// the edges: the GLOBAL FLOOR is 0.30 now, not 0.15 (2026-12-08 - see the evidence block in
// edge_law.js). Below 0.30 this book is 0% and 21% win rate over 20 settled trades, so the released
// 0.15 corridor is superseded by measurement, exactly as the 0.50 wall was.
assert.strictEqual(law.check('generic', 'YES', 0.30).ok, true, '0.30 is the floor and it passes');
assert.strictEqual(law.check('generic', 'YES', 0.29).ok, false, '0.29 is below the global floor');
assert.strictEqual(law.check('generic', 'YES', 0.15).ok, false, '0.15 is no longer the floor');
assert.strictEqual(law.check('generic', 'YES', 0.14).ok, false, '0.14 is below the floor');
assert.strictEqual(law.check('generic', 'NO', 0.99).ok, true, '0.99 is the top of the corridor');
assert.strictEqual(law.check('generic', 'NO', 1.00).ok, false, '1.00 is out of the corridor');
// ...and the GLOBAL DEAD ZONE is GONE (removed 2026-12-09, proven on the ledger since: the
// 0.70+ NO winners it was blocking are exactly where xrp_1h makes its money).
assert.strictEqual(law.check('generic', 'NO', 0.65).ok, true, '0.65 opens no dead zone any more');
assert.strictEqual(law.check('generic', 'NO', 0.70).ok, true, '0.70 NO is inside the corridor');
assert.strictEqual(law.check('generic', 'NO', 0.79).ok, true, '0.79 NO is inside the corridor');
assert.strictEqual(law.check('generic', 'NO', 0.80).ok, true, '0.80 NO is inside the corridor');

// --- the floor (penny tickets) ---------------------------------------------
assert.strictEqual(law.check('generic', 'YES', 0.03).ok, false, '0.03 must be refused');
assert.strictEqual(law.check('generic', 'YES', 0.30).ok, true, '0.30 must pass');

// --- the paying zone passes -------------------------------------------------
assert.strictEqual(law.check('btc_updown', 'NO', 0.35).ok, true, 'btc 0.35 must pass');
assert.strictEqual(law.check('xrp_updown', 'NO', 0.45).ok, true, 'xrp 0.45 must pass');
// eth_1h USED to be asserted at 0.35 as payable. On the live ledger since 2026-12-01 that zone is
// +3.4 c/ct over n=5 (thin, untouched) while 0.40-0.55 is -11.21 c/ct over n=38 (t=-1.33) - the lane's
// real bleed. 0.55+ is where it pays (+10.4 at 0.55-0.60, +33.3 at 0.65-0.70). Replay: +$4.26.
assert.strictEqual(law.check('eth_1h_updown', 'YES', 0.35).ok, true, 'eth_1h 0.35 stays open (thin, not proven bad)');
assert.strictEqual(law.check('eth_1h_updown', 'YES', 0.42).ok, false, 'eth_1h 0.42 is inside its measured bleed 0.40-0.55');
assert.strictEqual(law.check('eth_1h_updown', 'NO', 0.50).ok, false, 'eth_1h 0.50 is inside its measured bleed');
assert.strictEqual(law.check('eth_1h_updown', 'NO', 0.54).ok, false, 'eth_1h 0.54 is the top of the bleed');
assert.strictEqual(law.check('eth_1h_updown', 'NO', 0.56).ok, true, 'eth_1h 0.56 is where it pays (+10.4 c/ct)');
// hyperliquid_updown wins on CHEAP tickets and dies at 0.50-0.55: n=12, 33.3% win, -18.33 c/ct, t=-1.31
assert.strictEqual(law.check('hyperliquid_updown', 'NO', 0.52).ok, false, 'hyperliquid 0.52 is its worst cell');
assert.strictEqual(law.check('hyperliquid_updown', 'NO', 0.48).ok, true, 'hyperliquid 0.48 pays (+13.1 c/ct)');
assert.strictEqual(law.check('hyperliquid_updown', 'NO', 0.62).ok, true, 'hyperliquid 0.62 pays (+7.4 c/ct)');

// --- xrp_1h_updown: SIDE-SCOPED dead zone (2026-12-10) ----------------------
// The NO side's 0.35-0.60 middle is a 7-day dead zone on the LIVE ledger: 48 trades, ~7%
// win, -$25.42 (0.35-0.40: n=17 0.0%; 0.50-0.55: n=16 18.8%; 0.55-0.60: n=26 3.8%).
// The same prices stay OPEN to YES (YES 0.55: n=15, 100% win, +$6.45) and the lane's NO
// money is at 0.70+ (n=20, 93-100% win) — so this is skip_no, never a side ban.
// Pre-registered as gateadj experiment xrp1h-no-deadzone-2026-12-10.
assert.strictEqual(law.check('xrp_1h_updown', 'NO', 0.50).ok, false, 'xrp_1h NO 0.50 is its measured dead zone');
assert.strictEqual(law.check('xrp_1h_updown', 'NO', 0.37).ok, false, 'xrp_1h NO 0.37 is its measured dead zone');
assert.strictEqual(law.check('xrp_1h_updown', 'NO', 0.59).ok, false, 'xrp_1h NO 0.59 is the dead zone');
assert.strictEqual(law.check('xrp_1h_updown', 'NO', 0.62).ok, false, 'xrp_1h NO 0.62 is inside the extended dead zone (0-for-14 fresh, 2026-12-11)');
assert.strictEqual(law.check('xrp_1h_updown', 'NO', 0.66).ok, false, 'xrp_1h NO 0.66 is the breakeven-trap gap (needs 72%+, realizes 66.7%)');
assert.strictEqual(law.check('xrp_1h_updown', 'NO', 0.72).ok, true, 'xrp_1h NO 0.72 is above the wall (93-100% wr)');
assert.strictEqual(law.check('xrp_1h_updown', 'NO', 0.34).ok, true, 'xrp_1h NO 0.34 is below the dead zone');
assert.strictEqual(law.check('xrp_1h_updown', 'NO', 0.72).ok, true, 'xrp_1h NO 0.72 is where the lane pays (93-100% wr)');
assert.strictEqual(law.check('xrp_1h_updown', 'YES', 0.55).ok, true, 'xrp_1h YES 0.55 stays open (n=15, 100% wr)');
// YES dead zone (2026-12-11): YES 0.30-0.40 is 0/13, -$4.81 over 7 days. The dead zones are
// side-specific because the sides pay in opposite places: YES 0.55 is 15/15, NO 0.35 was 0/17.
assert.strictEqual(law.check('xrp_1h_updown', 'YES', 0.35).ok, false, 'xrp_1h YES 0.35 is its measured YES dead zone');
assert.strictEqual(law.check('xrp_1h_updown', 'YES', 0.31).ok, false, 'xrp_1h YES 0.31 is inside its YES dead zone');
assert.strictEqual(law.check('xrp_1h_updown', 'YES', 0.41).ok, true, 'xrp_1h YES 0.41 is above the YES dead zone');
assert.strictEqual(law.check('xrp_1h_updown', 'NO', 0.35).ok, false, 'xrp_1h NO 0.35 is in the NO dead zone');

// --- NOT retired any more: these two lanes lost to HOURS, not to strategy -----
// maker_harvester: -$24.11 overall, but +$16 once its losing hours are masked and
// every band it uses is positive there. lottery: -$43.74 -> +$52 the same way.
const mk = law.check('maker_harvester', 'NO', 0.45);
assert.strictEqual(mk.ok, true, 'maker_harvester may trade 0.45 again');
assert.strictEqual(law.check('maker_harvester', 'NO', 0.30).ok, false, 'maker_harvester floor 0.35');
// lottery's 0.70-0.80 band is inside the corridor now: the global dead zone that used to
// swallow it was removed on 2026-12-09, so the lane trades its own band again.
assert.strictEqual(law.check('lottery', 'NO', 0.75).ok, true, 'lottery 0.75 is inside its own 0.70-0.80 band');
assert.strictEqual(law.check('lottery', 'NO', 0.90).ok, false, 'lottery 0.90 no longer in its paying band');
// their hours are the fix, and they are lane-specific
// --- NO HOUR IS EVER BLOCKED (operator order 2026-12-08, twice) ---------------
// This block used to assert the opposite (lottery blocked at 05Z, harvester at 19Z, xrp at 05Z...).
// Those masks came from the PAPER book and had never been re-derived here; measured on this book the
// four globally blocked hours out-earned the allowed ones (+0.054 vs +0.029 c/ct) and 20Z was the
// best hour in the book. The mechanism stays wired so the masks cannot be quietly repopulated.
for (const lane of ['all_no_markets', 'xrp_updown', 'btc_updown', 'eth_1h_updown',
                    'hyperliquid_updown', 'maker_harvester', 'lottery', 'certainty', 'btc_1h_updown']) {
  for (let h = 0; h < 24; h++) {
    assert.strictEqual(law.hourBlockedFor(lane, h), false, lane + ' must not block ' + h + 'Z');
  }
}
assert.deepStrictEqual(Object.keys(law.HOUR_BLOCK), [], 'HOUR_BLOCK must stay empty');
assert.strictEqual(law.hourBlockedFor('xrp_updown', 'abc'), false, 'a garbage hour is not blocked');
// lane masks must not leak across lanes
assert.strictEqual(law.hourBlockedFor('btc_updown', 5), false, 'btc not blocked by lottery\'s mask');
assert.strictEqual(law.hourBlockedFor('lottery', 8), false, 'lottery not blocked by btc\'s mask');
// certainty carries no hour mask at all: HOUR_BLOCK has no entry for it, and the thing that
// protects the lane is the QTY CAP below, not an hour or a price wall.
assert.strictEqual(law.hourBlockedFor('certainty', 4), false, 'certainty not masked at 04Z');

// --- an unknown strategy inherits the corridor (no silent exemption) --------
assert.strictEqual(law.check('brand_new_lane', 'NO', 0.55).ok, true, 'unknown lanes inherit the corridor');
assert.strictEqual(law.check('brand_new_lane', 'NO', 0.70).ok, true, 'unknown lanes inherit the corridor at 0.70 (no global dead zone)');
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
assert.strictEqual(law.minEdgeFor('all_no_markets'), 0.02, 'all_no floor (lowered 2026-12-09)');
assert.strictEqual(law.minEdgeFor('btc_updown'), law.DEFAULT_EDGE_FLOOR, 'default floor');

// --- per-lane DNA: sides, dead zones, hours, qty caps ----------------------
// eth_updown is 0-for-7 on YES (-$2.97) and +$2.65 on NO: YES is banned.
assert.strictEqual(law.check('eth_updown', 'YES', 0.40).ok, false, 'eth_updown YES banned');
assert.strictEqual(law.check('eth_updown', 'NO', 0.40).ok, true, 'eth_updown NO allowed');
// 2026-12-11 side bans (gateadj yes-side-bans-2026-12-11): the register's book-wide YES
// refute, applied per lane where the YES rows actually bleed.
assert.strictEqual(law.check('xrp_updown', 'YES', 0.50).ok, false, 'xrp_updown YES banned (n=10, 20% wr)');
assert.strictEqual(law.check('xrp_updown', 'NO', 0.50).ok, true, 'xrp_updown NO stays open (+1.5 c/ct)');
assert.strictEqual(law.check('all_no_markets', 'YES', 0.50).ok, false, 'all_no YES banned - the lane is NAMED ALL NO');
assert.strictEqual(law.check('all_no_markets', 'NO', 0.50).ok, true, 'all_no NO stays open (+12.8 c/ct)');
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
// btc_updown's floor: the 0.30-0.35 sub-band was released, but the GLOBAL FLOOR (0.30) now holds
// every lane, and this book is 21.4% win rate in 0.20-0.30 and 0% in 0.15-0.20.
assert.strictEqual(law.check('btc_updown', 'NO', 0.31).ok, true, 'btc 0.31 is inside the corridor');
assert.strictEqual(law.check('btc_updown', 'NO', 0.30).ok, true, 'btc 0.30 is the global floor and passes');
assert.strictEqual(law.check('btc_updown', 'NO', 0.25).ok, false, 'btc 0.25 is below the global floor');
assert.strictEqual(law.check('btc_updown', 'NO', 0.14).ok, false, 'btc 0.14 is below the global floor');
assert.strictEqual(law.check('btc_updown', 'NO', 0.35).ok, true, 'btc 0.35 allowed');
// all_no: its old 0.45 wall went with the release, but the global floor applies to it too
assert.strictEqual(law.check('all_no_markets', 'NO', 0.44).ok, true, 'all_no 0.44 allowed');
assert.strictEqual(law.check('all_no_markets', 'NO', 0.46).ok, true, 'all_no 0.46 allowed now');
assert.strictEqual(law.check('all_no_markets', 'NO', 0.29).ok, false, 'all_no 0.29 is below the global floor');
assert.strictEqual(law.check('all_no_markets', 'NO', 0.10).ok, false, 'all_no 0.10 is below the global floor');

// --- NO LANE KILLING (OPERATOR LAW 2026-12-08) ----------------------------------------------
// "make it a matter of LAW that we dont kill lanes we code hospital them for the cure and return
// them to win big." A retired lane is a lane with a band of `null`: it can never trade, so it can
// never be measured, so it can never be healed. This block makes that state unrepresentable.
const ALL_LANES = Object.keys(law.BANDS).concat(Object.keys(law.BAND_OVERRIDES));
assert.ok(ALL_LANES.length >= 13, 'the lane roster is expected to be intact (got ' + ALL_LANES.length + ')');
for (const lane of ALL_LANES) {
  const b = law.bandFor(lane);
  assert.ok(b !== null && b !== undefined, 'LAW 2026-12-08: ' + lane + ' must never be retired');
  assert.ok(Number.isFinite(b.min) && Number.isFinite(b.max),
    'LAW 2026-12-08: ' + lane + ' must carry a real band, got ' + JSON.stringify(b));
  // and the hole a retired lane fell through must be closed too
  const c = law.check(lane, 'NO', 0.80);
  assert.strictEqual(c.retired, undefined, 'LAW 2026-12-08: ' + lane + ' must never report retired');
  assert.ok(typeof c.ok === 'boolean', lane + ' always returns a decision');
}
// An UNKNOWN lane is treated as alive on CORE, not discarded.
assert.ok(law.bandFor('a_lane_that_was_never_heard_of') !== null, 'unknown lanes get CORE, never null');


// (formerly: xrp blocked at 05Z, eth_1h allowed at 05Z, ...). No lane carries a mask now; the
// exhaustive loop further up already proves it for every lane and every hour of the day.

// --- certainty sizing: the leak was SIZE, not selection -------------------
assert.strictEqual(law.qtyCapFor('certainty'), 2, 'certainty capped at 2 contracts');
assert.strictEqual(law.qtyCapFor('btc_updown'), null, 'other lanes uncapped by the law');

// --- an unknown lane still inherits the corridor, both ends ----------------
assert.strictEqual(law.check('some_new_lane', 'NO', 0.40).ok, true, 'unknown lane may trade 0.40');
assert.strictEqual(law.check('some_new_lane', 'NO', 0.60).ok, true, 'unknown lane gets the released corridor');
assert.strictEqual(law.check('some_new_lane', 'NO', 1.00).ok, false, 'unknown lane is still bounded above');

console.log('edge_law: all assertions passed (v' + law.VERSION + ')');
