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

// Measured net expectancy per CONTRACT, re-derived 2026-12-09 from ENGINE-AUTHORED settled rows only.
//
// WHY "ENGINE-AUTHORED": a row with no fair_at_entry, no edge_at_entry and no bid_at_entry is not a
// lane decision. It is an ADOPTED position - something the exchange reported that this engine placed
// no order for (traded by hand on kalshi.com, or left over from another process). 10 such rows since
// 2026-12-01 netted -$6.29 while the engine's own 708 rows made +$20.53. Two of them were YES @0.18
// at qty 21.01 ($3.78 on a $32 book = 11.6%, on a side this lane is FORBIDDEN to buy), adopted
// straight into the ledger. Counting those against btc_1h_updown's edge made the best lane look like
// a marginal one and nearly cost it its size tier. From 2026-12-09 every settled row carries a
// provenance label (trades.signal_source = 'live' | 'adopted') so this split is mechanical.
//
//   lane                  n   win%   net/ct   t     tier
//   btc_1h_updown       139   65.5%  +0.094  +3.05  STRONG 0.75  (0.094 is a hair under the 0.10 PROVEN line)
//   eth_updown          130   58.5%  +0.050  +1.49  STRONG 0.75
//   xrp_1h_updown        24   58.3%  +0.027  +0.37  POSITIVE 0.60
//   all_no_markets       24   54.2%  +0.017  +0.02  EVIDENCE 0.35
//   xrp_updown          104   52.9%  +0.009  +0.19  EVIDENCE 0.35
//   eth_1h_updown        66   47.0%  -0.022  -0.37  EVIDENCE 0.35
//   btc_updown          119   51.3%  -0.021  -0.48  EVIDENCE 0.35
//   hyperliquid_updown   98   50.0%  -0.039  -0.85  EVIDENCE 0.35
//   certainty             3   66.7%  -0.173  -0.62  EVIDENCE 0.35
//   hyperliquid_1h_updown 1  100.0%  +0.320    0.00  EVIDENCE 0.35  (one trade is not a record)
//
// WHAT MOVED AND WHY. btc_1h_updown measures +0.094, a shade under PROVEN_NET 0.10, so it lands on
// STRONG 0.75 rather than PROVEN 1.00 - and eth_updown rises 0.60 -> 0.75 because its own record
// clears 0.05 at t=1.49. That is a wash in total risk and it is what the rule says; I am not going to
// bend the threshold to keep one lane at full size. Note the t-stat, though: t=3.05 over 139 trades is
// the strongest signal on the book and the 0.094-vs-0.10 gap is well inside its own error bar. If the
// operator wants that lane at 1.00 the honest way is to lower PROVEN_NET to 0.08 in this file and say
// so, not to quietly round the measurement up.
//
// THE LOSING LANES CANNOT GO LOWER THAN THIS. btc_updown / eth_1h_updown / hyperliquid_updown sit at
// EVIDENCE 0.35, which is one contract - the exchange minimum. Their |t| are 0.48, 0.37 and 0.85, i.e.
// NOT PROVEN losses, and OPERATOR_LAWS 2026-12-08 forbids killing a lane. So the remaining bleed from
// them is the price of the evidence that would settle them either way, and it is bounded at ~3x$0.50
// a round. The lever that actually pays is volume on the earners, not another gate on these.
const LANE_NET = Object.freeze({
  btc_1h_updown: Object.freeze({ n: 139, net_cpt: 0.094, t: 3.05 }),
  eth_updown: Object.freeze({ n: 130, net_cpt: 0.050, t: 1.49 }),
  xrp_1h_updown: Object.freeze({ n: 24, net_cpt: 0.027, t: 0.37 }),
  all_no_markets: Object.freeze({ n: 24, net_cpt: 0.017, t: 0.02 }),
  xrp_updown: Object.freeze({ n: 104, net_cpt: 0.009, t: 0.19 }),
  eth_1h_updown: Object.freeze({ n: 66, net_cpt: -0.022, t: -0.37 }),
  btc_updown: Object.freeze({ n: 119, net_cpt: -0.021, t: -0.48 }),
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

// ---------------------------------------------------------------------------
// LIVE TIERS + RECENCY GOVERNOR (2026-12-11, gateadj live-lane-tiers-recency-2026-12-11).
// The LANE_NET table above is a frozen 12-09 snapshot; the live book needs tiers that move
// with the ledger and a recency brake that ends the manual whipsaw (btc_1h was sized UP to
// the ceiling on 7-day data while its freshest rows decayed 24h 64.7% -> 3h 16.7%, and was
// re-cut by hand hours later). The factory recomputes the tier table from the settled ledger
// every 60s (engine-authored rows only - adopted rows are not lane decisions) and measures
// a recency weight: a lane whose LAST 15 settled rows are net-underwater trades at HALF size
// until its own recent rows recover. Clamp only: shrinks, never adds, never returns zero
// (hospital law - a lane that cannot trade cannot produce the evidence that cures it).
// ---------------------------------------------------------------------------
function create(deps) {
  const getTrades = (deps && deps.getTrades) || (() => []);
  const REBUILD_MS = 60 * 1000;
  const RECENCY_N = 15;
  const W_RECENCY = 0.5;
  let cache = { at: 0, tiers: {}, recency: {} };

  const net = (t) => Number(t.pnl_net != null ? t.pnl_net : t.pnl);
  const isEngineAuthored = (t) => String(t.signal_source || '') === 'live' || t.fair_at_entry != null;

  function build() {
    const acc = {}, rec = {};
    const rows = (getTrades() || []).filter((t) => t && isEngineAuthored(t) && Number(t.quantity) > 0 && net(t) != null && Number.isFinite(net(t)));
    for (const t of rows) {
      const lane = String(t.strategy || '?');
      if (!acc[lane]) acc[lane] = { n: 0, sum: 0, sumSq: 0 };
      const x = net(t) / Number(t.quantity);
      acc[lane].n += 1; acc[lane].sum += x; acc[lane].sumSq += x * x;
    }
    const tiers = {};
    for (const k of Object.keys(acc)) {
      const a = acc[k];
      const mean = a.sum / a.n;
      const varr = a.n > 1 ? Math.max(0, (a.sumSq - a.n * mean * mean) / (a.n - 1)) : 0;
      const se = varr > 0 ? Math.sqrt(varr / a.n) : 0;
      tiers[k] = { n: a.n, net_cpt: Number(mean.toFixed(4)), t: se > 0 ? Number((mean / se).toFixed(3)) : 0 };
    }
    // recency: the LAST RECENCY_N rows per lane, chronological
    const byLane = {};
    for (const t of rows) {
      const lane = String(t.strategy || '?');
      (byLane[lane] = byLane[lane] || []).push(t);
    }
    const recency = {};
    for (const k of Object.keys(byLane)) {
      const last = byLane[k].slice(-RECENCY_N);
      if (last.length < Math.min(8, RECENCY_N)) { recency[k] = 1; continue; }   // thin window: no brake
      const sum = last.reduce((a, t) => a + net(t), 0);
      recency[k] = sum < 0 ? W_RECENCY : 1;
    }
    // BOOK-UNDERWATER THROTTLE (2026-12-11, gateadj book-underwater-throttle-2026-12-11).
    // The evening of 12-11 showed the failure mode: a rising-spot regime bleeds EVERY lane
    // together, and the per-lane recency window still contained older wins, so nothing braked.
    // The book's own last 30 settled rows are the fastest honest reading of "the book is
    // underwater right now" - the drawdown brake reacts at 25% of equity, this reacts in
    // minutes. Clamp only: multiplies down, never up, floor stays one contract.
    const last30 = rows.slice(-30);
    const bookRecency = (last30.length >= 20 && last30.reduce((a, t) => a + net(t), 0) < 0) ? 0.6 : 1;
    cache = { at: Date.now(), tiers, recency, bookRecency };
    return cache;
  }
  function table() {
    if (!cache.at || Date.now() - cache.at > REBUILD_MS) return build();
    return cache;
  }

  // same tier thresholds as the static law, applied to the LIVE table
  function laneWeightFor(strategy) {
    const tb = table();
    return laneWeightFor(strategy, tb.tiers);
  }
  function recencyWeightFor(strategy) {
    const r = table().recency[String(strategy || '')];
    return Number.isFinite(Number(r)) ? Math.min(1, Math.max(W_RECENCY, Number(r))) : 1;
  }
  function bookRecencyWeight() {
    const b = table().bookRecency;
    return Number.isFinite(Number(b)) ? Math.min(1, Math.max(0.6, Number(b))) : 1;
  }
  return { laneWeightFor, recencyWeightFor, bookRecencyWeight, table, build, RECENCY_N, W_RECENCY };
}

module.exports = {
  VERSION: '2026-12-11.1',
  LANE_NET, PROVEN_NET, PROVEN_T, UNKNOWN_N, STRONG_NET, STRONG_T, POSITIVE_NET, POSITIVE_N,
  W_PROVEN, W_STRONG, W_POSITIVE, W_UNPROVEN,
  laneWeightFor, feeHurdle, clearsFee, applyWeight, create,
};
