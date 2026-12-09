'use strict';
// ===========================================================================
// SIZE LAW - WHERE THE MONEY IS ALLOWED TO BE BIG (2026-12-08)
// ===========================================================================
// WHY THIS FILE EXISTS. This book spreads its stake EVENLY across nine lanes. Seven of
// them cannot pay their own fee, and the arithmetic is unforgiving: a Kalshi taker fee is
// ~0.07*min(p,1-p), which at a 50c contract is ~3.5c - so a lane needs a GROSS edge above
// ~3c/contract just to break even. Measured on THIS book's own settled ledger (n=565,
// per contract, net of the law's fee model):
//
//   lane                      n     ct   gross/ct  fee/ct  net/ct     NET $      t
//   btc_1h_updown           106    105      +0.15   -0.03   +0.12   +$12.10   +3.16   PAYS
//   eth_updown              111    112      +0.06   -0.03   +0.03    +$3.79   +1.36   positive
//   xrp_1h_updown            23     23      +0.02   -0.02   -0.00    -$0.10   +0.22   too thin
//   certainty                 2      2      -0.32   -0.01   -0.33    -$0.66   -0.76   too thin
//   xrp_updown               88     88      +0.00   -0.03   -0.02    -$1.98   +0.09   fee burner
//   btc_updown               89     89      -0.00   -0.03   -0.03    -$2.86   -0.07   fee burner
//   eth_1h_updown            52     52      -0.07   -0.03   -0.10    -$5.05   -0.97   fee burner
//   hyperliquid_updown       85     84      -0.05   -0.03   -0.08    -$6.48   -0.92   fee burner
//   all_no_markets            9    358      -0.02   -0.01   -0.03   -$10.24   -0.34   fee burner
//                                                                    ---------
//                                              BOOK NET OF FEES:      -$11.49
//
// btc_1h_updown + eth_updown = +$15.89. Every other lane together = -$27.38. The book
// does not have a signal problem; it has an ALLOCATION problem - it funds the lanes that
// lose at the same size as the one lane that wins.
//
// THE LAW: size flows to proven payers, and everything else trades at EVIDENCE SIZE.
//   weight 1.00 - proved it pays: net >= +0.10 c/ct AND t >= 2
//   weight 0.75 - positive but not yet significant
//   weight 0.35 - everything else (fee burners AND unknowns get no benefit of the doubt)
// It is a CLAMP ONLY. Nothing is disabled, nothing is closed, every lane still trades and
// still collects the settled evidence it needs to earn full size back (DATA-BUY DOCTRINE,
// OPERATOR_LAWS.md). No hours are blocked. This is the code earning the money instead of
// the clock being switched off.
// ===========================================================================

// Measured net expectancy per CONTRACT, this book's settled ledger SINCE 2026-12-01 (590 trades),
// refreshed 2026-12-08. Maker fills report fee 0 on the exchange, so this is nearly gross.
//
//   lane                  n   win%   net/ct    NET $      t
//   btc_1h_updown       112    64%   +0.138  +$15.37   +3.03   <- the engine
//   eth_updown          118    59%   +0.066   +$7.89   +1.52
//   xrp_1h_updown        23    57%   +0.020   +$0.45   +0.22
//   xrp_updown           96    52%   +0.007   +$0.63   +0.13
//   btc_updown           98    55%   -0.001   -$0.13   -0.03
//   certainty             2    50%   -0.315   -$0.63   -0.76
//   eth_1h_updown        52    42%   -0.066   -$3.42   -0.97
//   hyperliquid_updown   89    49%   -0.042   -$3.72   -0.80
//
// btc_1h_updown + eth_updown = +$23.26 of the +$24.34 that the winners made. The four negatives
// cost -$7.90. Size belongs on the first two and nowhere else.
const LANE_NET = Object.freeze({
  btc_1h_updown: Object.freeze({ n: 112, net_cpt: 0.138, t: 3.03 }),
  eth_updown: Object.freeze({ n: 118, net_cpt: 0.066, t: 1.52 }),
  xrp_1h_updown: Object.freeze({ n: 23, net_cpt: 0.020, t: 0.22 }),
  xrp_updown: Object.freeze({ n: 96, net_cpt: 0.007, t: 0.13 }),
  btc_updown: Object.freeze({ n: 98, net_cpt: -0.001, t: -0.03 }),
  certainty: Object.freeze({ n: 2, net_cpt: -0.315, t: -0.76 }),
  eth_1h_updown: Object.freeze({ n: 52, net_cpt: -0.066, t: -0.97 }),
  hyperliquid_updown: Object.freeze({ n: 89, net_cpt: -0.042, t: -0.80 }),
});

// Thresholds. Three tiers, because "positive" is not one thing: eth_updown (+0.066 c/ct over 118
// trades, t=1.52) is a different animal from xrp_1h_updown (+0.020 over 23 trades, t=0.22). Both
// are positive; only one has earned real size. POSITIVE_NET is a noise floor so a lane sitting on
// +/-0.00 c/ct (xrp_updown +0.007, btc_updown -0.001) cannot flip tiers on luck.
const PROVEN_NET = 0.10;
const PROVEN_T = 2;
const UNKNOWN_N = 30;
const STRONG_NET = 0.05;
const STRONG_T = 1.2;
const POSITIVE_NET = 0.02;
const POSITIVE_N = 20;

const W_PROVEN = 1.00;
const W_STRONG = 0.75;
const W_POSITIVE = 0.60;
const W_UNPROVEN = 0.35;

function laneWeightFor(strategy, override) {
  const tbl = override && typeof override === 'object' ? override : LANE_NET;
  const rec = tbl[String(strategy || '')];
  // A lane with no record at all is an UNKNOWN, not a winner: evidence size until it earns.
  if (!rec) return W_UNPROVEN;
  const net = Number(rec.net_cpt);
  const t = Number(rec.t);
  const n = Number(rec.n);
  if (!Number.isFinite(net)) return W_UNPROVEN;
  const sig = Number.isFinite(t);
  if (n >= UNKNOWN_N && net >= PROVEN_NET && sig && t >= PROVEN_T) return W_PROVEN;
  if (n >= UNKNOWN_N && net >= STRONG_NET && sig && t >= STRONG_T) return W_STRONG;
  if (n >= POSITIVE_N && net >= POSITIVE_NET) return W_POSITIVE;
  return W_UNPROVEN;
}

// The fee hurdle a lane must clear, in cents per contract, at a given entry price.
function feeHurdle(price) {
  const p = Number(price);
  if (!Number.isFinite(p)) return null;
  return Math.max(0.005, 0.07 * Math.min(p, 1 - p));
}

// True when a lane's measured net edge actually beats its own fee drag.
function clearsFee(lane, price) {
  const rec = LANE_NET[String(lane || '')];
  const h = feeHurdle(price);
  if (!rec || h == null) return false;
  return Number(rec.net_cpt) > h && Number(rec.t) >= PROVEN_T;
}

// Apply the weight to a quantity. CLAMP ONLY: never raises qty above what the caller
// computed, never returns 0 for a lane that was willing to trade (the exchange minimum is
// one contract, and one contract is what buys the evidence).
function applyWeight(qty, weight) {
  const q = Math.max(0, Math.floor(Number(qty) || 0));
  const w = Number.isFinite(Number(weight)) ? Math.min(1, Math.max(0, Number(weight))) : 1;
  if (q <= 1 || w >= 1) return q;          // size 1 is already evidence size
  return Math.max(1, Math.floor(q * w));   // never below the one-contract evidence size
}

module.exports = {
  VERSION: '2026-12-08.1',
  LANE_NET, PROVEN_NET, PROVEN_T, UNKNOWN_N, STRONG_NET, STRONG_T, POSITIVE_NET, POSITIVE_N,
  W_PROVEN, W_STRONG, W_POSITIVE, W_UNPROVEN,
  laneWeightFor, feeHurdle, clearsFee, applyWeight,
};
