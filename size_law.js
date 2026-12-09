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

// Measured net expectancy per CONTRACT, this book's settled ledger SINCE 2026-12-01,
// RE-DERIVED 2026-12-09 from 673 clean settled rows (682 minus 9 confirmed phantom duplicates,
// -$2.47, removed by the market|side|entry|qty identity rule in server.js bookClosedTrade).
// Maker fills report fee 0 on the exchange, so this is nearly gross.
//
//   lane                  n   win%   net/ct    NET $      t    recent-40      tier now
//   btc_1h_updown       125   65.6%  +0.130  +$20.68   +3.36  +0.091 t=1.40  PROVEN 1.00
//   eth_updown          126   58.7%  +0.043   +$5.57   +1.37  -0.047 t=-0.12  POSITIVE 0.60 (was 0.75)
//   xrp_1h_updown        24   58.3%  +0.027   +$0.63   +0.37  same            POSITIVE 0.60
//   all_no_markets       16   56.3%  +0.016   +$0.25   +0.12  same            EVIDENCE 0.35
//   xrp_updown          104   52.9%  +0.009   +$0.94   +0.19  +0.005 t=0.06   EVIDENCE 0.35
//   eth_1h_updown        61   47.5%  -0.027   -$1.64   -0.43  +0.015 t=0.19   EVIDENCE 0.35
//   btc_updown          115   52.2%  -0.029   -$3.33   -0.64  -0.041 t=-0.52  EVIDENCE 0.35
//   hyperliquid_updown   98   50.0%  -0.039   -$3.84   -0.85  -0.021 t=-0.27  EVIDENCE 0.35
//   certainty             3   66.7%  -0.173   -$0.52   -0.62  same            EVIDENCE 0.35
//   hyperliquid_1h_updown 1  100.0%  +0.320   +$0.32    0.00  n=1             EVIDENCE 0.35
//
// ONLY ONE TIER MOVED, AND IT MOVED DOWN. eth_updown's edge decayed from 6.6c to 4.3c per contract,
// which is BELOW the 5c STRONG bar, and its last 40 settled trades are NEGATIVE (-0.047 c/ct). It was
// being sized at 0.75 on a measurement that no longer exists, so it now earns 0.60 - roughly one
// contract less per order at current prices. That is the whole change; no lane was promoted.
//
// DELIBERATELY NOT CHANGED. btc_1h_updown is still PROVEN (t=3.36 over 125 trades) even though its
// recent-40 has softened to +0.091 t=1.40. Cutting it would be overfitting a still-positive,
// still-significant record, and this book's history is a graveyard of gates added on small samples.
// The three bottom lanes stay at evidence size; none of them is negative enough (|t| < 1) to claim a
// proven loss, and one contract is what buys the evidence that would settle it either way.
//
// all_no_markets and hyperliquid_1h_updown are now LISTED explicitly rather than falling through to
// the unknown-lane default. Both land on 0.35 either way, but an explicit row is auditable and stops
// a future reader mistaking silence for approval.
const LANE_NET = Object.freeze({
  btc_1h_updown: Object.freeze({ n: 125, net_cpt: 0.130, t: 3.36 }),
  eth_updown: Object.freeze({ n: 126, net_cpt: 0.043, t: 1.37 }),
  xrp_1h_updown: Object.freeze({ n: 24, net_cpt: 0.027, t: 0.37 }),
  all_no_markets: Object.freeze({ n: 16, net_cpt: 0.016, t: 0.12 }),
  xrp_updown: Object.freeze({ n: 104, net_cpt: 0.009, t: 0.19 }),
  eth_1h_updown: Object.freeze({ n: 61, net_cpt: -0.027, t: -0.43 }),
  btc_updown: Object.freeze({ n: 115, net_cpt: -0.029, t: -0.64 }),
  hyperliquid_updown: Object.freeze({ n: 98, net_cpt: -0.039, t: -0.85 }),
  certainty: Object.freeze({ n: 3, net_cpt: -0.173, t: -0.62 }),
  hyperliquid_1h_updown: Object.freeze({ n: 1, net_cpt: 0.320, t: 0 }),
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
  VERSION: '2026-12-09.1',
  LANE_NET, PROVEN_NET, PROVEN_T, UNKNOWN_N, STRONG_NET, STRONG_T, POSITIVE_NET, POSITIVE_N,
  W_PROVEN, W_STRONG, W_POSITIVE, W_UNPROVEN,
  laneWeightFor, feeHurdle, clearsFee, applyWeight,
};
