'use strict';
// ===========================================================================
// KELLY SIZING (2026-12-09) - the book must not bet more than its own edge.
// ===========================================================================
// THE MEASURED EDGE: 55.2% realized win rate, 53.0% breakeven (avg price 0.5301 + 0.05c actual
// fee - these are MAKER fills, so the 2.91c theoretical taker fee never applied). That is +2.2pp.
//
// KELLY for a binary bet: f* = (Q - P) / (1 - P)
//   = (0.5522 - 0.5301) / (1 - 0.5301) = 4.7% of bankroll per bet
// Standard practice with an ESTIMATED (not known) edge is HALF Kelly = 2.4%.
//
// The book was configured at pos_cap_pct 0.06 = 1.27x Kelly. That is the mechanism behind "running
// out of money with a positive edge": over-betting Kelly does not merely add variance, it REDUCES
// long-run growth, and past 2x Kelly ruin is certain. At 3 contracts a six-loss streak cost 27% of a
// $35 book; at 1 contract it costs 9%.
//
// This file is a TEST, not a runtime knob - pos_cap_pct lives in config.json. What it locks is the
// arithmetic: anyone changing the size must still be under Kelly for the edge this book has measured.
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const cfg = JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8'));
const rt = cfg.runtime || {};

// ---- the measured edge and the Kelly fraction ------------------------------------------------
const WR = 0.5522;          // realized win rate, engine-authored, since 2026-12-01
const PRICE = 0.5301;       // average entry price paid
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

// ---- ruin arithmetic: a 6-loss streak must not cost a quarter of a small book ----------------
// Contracts are INTEGERS and the cap is a dollar budget, so the real bet is floor(budget / price),
// not the budget itself. At $35 and 3% that is floor($1.05 / $0.5301) = 1 contract = $0.53.
const BOOK = 35;
const budget = BOOK * posCap;
const contracts = Math.max(0, Math.floor(budget / PRICE));
const perBet = contracts * PRICE;
const streak6 = perBet * 6;
assert.ok(streak6 / BOOK < 0.15,
  'a six-loss streak should cost under 15% of a $35 book, got ' + (100 * streak6 / BOOK).toFixed(0) + '% (' +
  contracts + ' contract(s) = $' + perBet.toFixed(2) + '/bet)');
// and the cap must at least buy one contract, or the lane cannot trade at all (exchange minimum)
assert.ok(contracts >= 1,
  'at $35 the configured cap must still buy ONE contract - got ' + contracts + ' from a $' + budget.toFixed(2) + ' budget');

console.log('  edge=' + EDGE_PP.toFixed(2) + 'pp  Kelly=' + (100 * KELLY).toFixed(1) + '%  configured=' +
  (100 * posCap).toFixed(1) + '%  (' + (posCap / KELLY).toFixed(2) + 'x Kelly)');
console.log('  $35 book -> ' + contracts + ' contract(s) = $' + perBet.toFixed(2) + '/bet, 6-loss streak = ' + (100 * streak6 / BOOK).toFixed(0) + '% of book');
console.log('KELLY SIZING TESTS PASS - the book bets under its measured edge, not over it.');
