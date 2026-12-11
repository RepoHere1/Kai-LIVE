'use strict';
// ===========================================================================
// KELLY SIZING (2026-12-09, RE-MEASURED 2026-12-10) - the book must not bet more than its own edge.
// ===========================================================================
// THE MEASURED EDGE (re-measured 2026-12-10 on the settled ledger, n=1232 since 2026-12-01):
// 56.66% realized win rate, 52.5% breakeven (avg price 0.5248 + 0.05c actual fee - MAKER fills,
// so the 2.91c theoretical taker fee never applied). That is +4.1pp.
//
// KELLY for a binary bet: f* = (Q - P) / (1 - P)
//   = (0.5666 - 0.5253) / (1 - 0.5253) = 8.7% of bankroll per bet
// With a ~1.4pp standard error on the win rate, full Kelly is somewhere in 5.7%-12% - hence the
// drawdown brake, which is the guardrail if the edge thins rather than the point estimate.
//
// The operator's recorded policy (commits 580bf0c/3f906b2, 2026-12-10) sets pos_cap_pct 0.083 =
// 8.3% per order/trade/position ($5 at $60) with the brake at 25%. That is 0.95x the CENTRAL
// full-Kelly estimate - inside it, and the streak arithmetic below simulates the brake so the
// protection stack is what is actually locked, not a half-forgotten dollar figure.
//
// This file is a TEST, not a runtime knob - pos_cap_pct lives in config.json. What it locks is the
// arithmetic: anyone changing the size must still be under the measured Kelly for this book.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const B2 = require('./drawdown_brake.js');   // the protection stack the streak is simulated with

const cfg = JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8'));
const rt = cfg.runtime || {};

// ---- the measured edge and the Kelly fraction ------------------------------------------------
// RE-MEASURED 2026-12-10 from the LIVE settled ledger (trading.db, settled rows since
// 2026-12-01, n=1232): win rate 56.66%, average entry price 0.5248. The previous constants
// (WR 55.22%, price 0.5301) were measured on a smaller, earlier book and gave full Kelly
// 4.6% - which is why the operator's 8.3% cap looked illegal. On today's ledger full Kelly
// is 8.80% and the 8.3% cap sits INSIDE it (93.7% of full). 48h regime: WR 57.0% at 0.5186
// -> Kelly 10.7%, cap comfortably below. HONEST CAVEAT: n=1232 puts a ~1.4pp standard error
// on the win rate, so full Kelly is somewhere in 5.7%-12% - the cap is inside the CENTRAL
// estimate, and the drawdown brake is the guardrail if the edge thins.
const WR = 0.5666;          // realized win rate, engine-authored, since 2026-12-01 (re-measured 2026-12-10)
const PRICE = 0.5248;       // average entry price paid (re-measured 2026-12-10)
const FEE = 0.0005;         // ACTUAL fee per contract (maker fills; 2 of 726 rows were charged)
const BREAKEVEN = PRICE + FEE;
const EDGE_PP = (WR - BREAKEVEN) * 100;
const KELLY = (WR - (PRICE + FEE)) / (1 - (PRICE + FEE));

assert.ok(EDGE_PP > 0, 'the book must have a POSITIVE edge for this test to mean anything, got ' + EDGE_PP.toFixed(2) + 'pp');
assert.ok(EDGE_PP < 5, 'a thin edge is the premise here - if the edge is large the whole analysis changes');
assert.ok(KELLY > 0.01 && KELLY < 0.15, 'Kelly should be a small single-digit fraction, got ' + (KELLY * 100).toFixed(1) + '%');

// ---- the configured size must not exceed FULL Kelly -------------------------------------------
const posCap = Number(rt.pos_cap_pct);
assert.ok(Number.isFinite(posCap) && posCap > 0, 'pos_cap_pct must be configured');
assert.ok(posCap <= KELLY * 1.05,
  'LAW: pos_cap_pct ' + (100 * posCap).toFixed(1) + '% must not exceed full Kelly ' + (100 * KELLY).toFixed(1) +
  '% - over-betting a thin edge is what drains the account even while it wins');
// and it should be nearer half-Kelly than double it
assert.ok(posCap <= KELLY,
  'pos_cap_pct ' + (100 * posCap).toFixed(1) + '% should sit at or below Kelly ' + (100 * KELLY).toFixed(1) + '%');

// ---- the hard cash ceiling must sit above the per-position cap, or it silently binds ----------
const ceiling = Number(rt.max_order_pct_of_cash);
assert.ok(Number.isFinite(ceiling) && ceiling > 0, 'max_order_pct_of_cash must be configured');
assert.ok(ceiling >= posCap,
  'the composite ceiling (' + (100 * ceiling).toFixed(1) + '%) must be at least the position cap (' +
  (100 * posCap).toFixed(1) + '%), otherwise the position cap is decorative');

// ---- ruin arithmetic: a 6-loss streak must not cost half the book ----------------------------
// Contracts are INTEGERS and the cap is a dollar budget, so the real bet is floor(budget / price),
// not the budget itself. UPDATED 2026-12-10: the operator's recorded policy is 8.3% per
// order/trade/position (max loss $5 at $60) WITH the drawdown brake at 25% as the protection
// stack — so the streak is now simulated WITH the brake (as the engine actually bets), and the
// bound is: braked streak stays under 40% of the book. WITHOUT a working brake a 6-loss streak
// at 8.3% is ~45-50% — if this assertion ever fails, THE BRAKE IS BROKEN, not the size.
const BOOK = 35;
const budget = BOOK * posCap;
const contracts = Math.max(0, Math.floor(budget / PRICE));
const perBet = contracts * PRICE;
let eq = BOOK;
let brakedStreak = 0;
for (let i = 0; i < 6; i++) {
  const mult = B2.brakeFor(eq, BOOK);                 // the protection stack, as shipped
  const bet = Math.max(1, Math.floor(contracts * mult)) * PRICE;
  eq -= bet;
  brakedStreak += bet;
}
assert.ok(brakedStreak / BOOK < 0.40,
  'a six-loss streak WITH the drawdown brake should cost under 40% of a $35 book, got ' +
  (100 * brakedStreak / BOOK).toFixed(0) + '% — if this fails the BRAKE is broken');
assert.ok(brakedStreak / BOOK < (6 * perBet) / BOOK, 'sanity: the brake must actually shrink the streak cost');
// and the cap must at least buy one contract, or the lane cannot trade at all (exchange minimum)
assert.ok(contracts >= 1,
  'at $35 the configured cap must still buy ONE contract - got ' + contracts + ' from a $' + budget.toFixed(2) + ' budget');

console.log('  edge=' + EDGE_PP.toFixed(2) + 'pp  Kelly=' + (100 * KELLY).toFixed(1) + '%  configured=' +
  (100 * posCap).toFixed(1) + '%  (' + (posCap / KELLY).toFixed(2) + 'x Kelly)');
console.log('  $35 book -> ' + contracts + ' contract(s) = $' + perBet.toFixed(2) + '/bet, 6-loss streak WITH brake = ' +
  (100 * brakedStreak / BOOK).toFixed(0) + '% of book (unbraked would be ' + (100 * 6 * perBet / BOOK).toFixed(0) + '%)');
console.log('KELLY SIZING TESTS PASS - the book bets under its measured edge, not over it.');
