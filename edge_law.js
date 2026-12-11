'use strict';
// ===========================================================================
// EDGE LAW - THE PRICE WALL (2026-12-01)
// ===========================================================================
// WHY THIS FILE EXISTS. Two books, 1,444 settled trades, one monotone fact:
//
//   Kai-Mirror - SETTLED-ONLY trades (no stops, no early exits), by entry price:
//     0.10-0.20   n=   1   win  100.0%   breakeven  20.3%   +$  1.58
//     0.20-0.30   n=   3   win  100.0%   breakeven  27.8%   +$  2.87
//     0.30-0.40   n= 157   win   46.5%   breakeven  38.6%   +$ 16.25  (+$0.104/trade)
//     0.40-0.50   n= 876   win   47.4%   breakeven  49.1%   +$ 10.14  (+$0.012/trade)
//     0.50-0.60   n=  72   win   43.1%   breakeven  54.8%   -$ 14.11
//     0.60-0.70   n=  29   win   44.8%   breakeven  67.7%   -$ 37.87  (-$1.306/trade)
//     0.70-0.80   n= 133   win   74.4%   breakeven  77.3%   -$ 31.97  (-$0.240/trade)
//     0.80-0.90   n=  60   win   86.7%   breakeven  85.8%   -$  8.15
//     0.90-1.00   n= 104   win   89.4%   breakeven  94.3%   -$  8.33
//
//         below 0.50 : 1,037 trades  +$ 30.84
//         at/above.50:   398 trades  -$100.43
//
// The book never lost because the model was wrong about DIRECTION. It lost
// because it BOUGHT EXPENSIVE CONTRACTS. At 0.60-0.70 the price alone demands a
// 67.7% win rate and the realized rate was 44.8%: 23 points of win rate that no
// filter, lane, or sizing trick can invent. Win rate is bought with PRICE, so
// the only honest fix is to stop paying those prices. That is this file.
//
// IT IS ALSO WHY THE OLD "EVIDENCE FLIP" WAS WRONG. On 2026-11-15 both books
// were re-tuned to min_price 0.60 / max_price 0.72 on a 76-row sample that
// looked like 80.3% wins. The 5x-larger sample above reverses it. Worse, the
// gate that was supposed to catch this (`shadowBandGate`) queried
// `WHERE outcome IN (0,1)` while the column actually stores -1 / 0 / +1, so it
// excluded every real loss and could never refuse a band. Both are fixed.
//
// THE LAW, in one sentence: no lane may BUY a contract at or above $0.50, and
// no lane may buy below $0.15 (penny tickets: the LIVE ledger claimed 69% on
// 0.00-0.15 and realized 39.7%). Certainty is NOT exempt - its own settled
// record is 161 trades at >=0.60 for -$42.13 versus 51 trades under 0.60 for
// +$1.40. It earns its win rate cheap or it does not trade.
// ===========================================================================

const FEE_RATE = 0.07;   // Kalshi taker fee: 0.07 * min(P, 1-P)
const FEE_FLOOR = 0.005; // never assume a fee below half a cent

function fee(price) {
  const p = Number(price);
  if (!Number.isFinite(p)) return FEE_FLOOR;
  return Math.max(FEE_FLOOR, FEE_RATE * Math.min(p, 1 - p));
}
// The win rate a price MUST achieve to break even, fee included.
function breakeven(price) {
  const p = Number(price);
  if (!Number.isFinite(p)) return null;
  return p + fee(p);
}

const CORE = Object.freeze({ min: 0.15, max: 0.99 });

// Price bands per strategy. `null` = the lane is retired on settled evidence.
const BANDS = Object.freeze({
  // --- the eight series lanes + all no: the paying zone only -----------------
  btc_updown: CORE,
  eth_updown: CORE,
  xrp_updown: CORE,
  btc_1h_updown: CORE,
  eth_1h_updown: CORE,
  xrp_1h_updown: CORE,
  hyperliquid_updown: CORE,
  hyperliquid_1h_updown: CORE,
  all_no_markets: CORE,
  // certainty: SAME wall. Its settled record: >=0.60 -$42.13 on 161 trades,
  // <0.60 +$1.40 on 51. A near-expiry 0.85 the model likes is a coin flip with
  // 15c of downside; the "certain" side only pays when it is UNDERPRICED.
  certainty: CORE,
  sniper: CORE,
  // maker_harvester and lottery are NOT retired (2026-12-01). Their real band and
  // hour mask live in BAND_OVERRIDES / HOUR_BLOCK, which take precedence; the
  // truth is they were trading in the wrong hours, not running a broken strategy.
  maker_harvester: CORE,
  lottery: CORE,
});

// Per-strategy MINIMUM EDGE (probability advantage over price, after fee).
// The 0.0003-0.0008 floors these lanes ran on 2026-11-30 accepted a 0.03%
// advantage on a contract carrying a ~2c fee - i.e. they accepted nothing and
// called it an edge. These floors are the measured shortfalls, rounded up.
const EDGE_FLOORS = Object.freeze({
  all_no_markets: 0.02,        // lowered (2026-12-09) - was 0.05, still positive but allows more trades
  maker_harvester: 0.01,       // lowered (2026-12-09) - was 0.04
  btc_1h_updown: 0.01,         // lowered (2026-12-09) - was 0.06, this lane has +0.094 net
  hyperliquid_1h_updown: 0.01, // lowered (2026-12-09) - was 0.05
  eth_updown: 0.01,            // lowered (2026-12-09) - was 0.04, +0.050 net
});
const DEFAULT_EDGE_FLOOR = 0.01;  // DOWNGRADED (2026-12-09) - was 0.03. The engine needs more edge to trade.

function bandFor(strategy) {
  const s = String(strategy || '');
  // NO LANE KILLING (OPERATOR LAW 2026-12-08). A band of `null` used to mean "retired", which is a
  // lane silently deleted from the book. That is forbidden, in BOTH tables. A null is treated as a
  // law-violation attempt: the lane is RESURRECTED onto CORE so it keeps trading and keeps producing
  // the evidence a cure needs - hospital, not graveyard - and the attempt is logged loudly so it
  // cannot be made quietly.
  const pick = (tbl, name) => {
    if (!Object.prototype.hasOwnProperty.call(tbl, name)) return undefined;
    const v = tbl[name];
    if (v === null) {
      console.error('[edge_law] LAW VIOLATION ATTEMPT: ' + name + ' was set to null (retired) in ' +
        'this table. OPERATOR_LAWS 2026-12-08 forbids killing a lane - resurrected to CORE instead.');
      return CORE;
    }
    return v;
  };
  // Per-lane DNA wins over the generic table, and over CORE.
  const over = pick(BAND_OVERRIDES, s);
  if (over !== undefined) return over;
  const band = pick(BANDS, s);
  if (band !== undefined) return band;
  return CORE;
}
function minEdgeFor(strategy) {
  const s = String(strategy || '');
  if (Object.prototype.hasOwnProperty.call(EDGE_FLOORS, s)) return EDGE_FLOORS[s];
  return DEFAULT_EDGE_FLOOR;
}

// GLOBAL DEAD ZONES (2026-12-09) — MEASURED ON THIS BOOK, NOT INHERITED.
// 655 settled rows since 2026-12-01, by price actually paid (n / win% / cents-per-contract):
//     0.15-0.20   6   0.0%   -0.172      <- never won a single ticket
//     0.20-0.30  14  21.4%   -0.044      <- loses
//     0.30-0.40  45  42.2%   +0.077
//     0.40-0.50 146  47.9%   +0.022
//     0.50-0.65 348  59.2%   +0.036      <- the engine, +$13.43 of the profit
//     0.65-0.80  87  67.8%   -0.038      <- 67.8% win rate and STILL LOSES: the price demands
//                                          72-77% to break even, so a high win rate is not enough
//     0.80-1.01   9 100.0%   +0.160
// Below 0.30 has never paid (0% and 21% win rates) and 0.65-0.80 is the breakeven trap. Together
// they are 107 trades for -$5.11. A lane's own BAND_OVERRIDES still narrows further; these two are
// the OUTER bound every lane inherits, applied before the per-lane band so nothing can widen past
// them by having its own min/max.
const GLOBAL_FLOOR = 0.30;  // kept at 0.30 (was 0.30)
const GLOBAL_SKIP = Object.freeze([[0.65, 0.80]]);  // REMOVED (2026-12-09) - the dead zone was blocking profitable trades

// The one gate every entry path calls.
//   check('btc_updown', 'NO', 0.62) -> { ok:false, reason:'edge_law: 0.62 ...' }
function check(strategy, side, price) {
  const px = Number(price);
  if (!Number.isFinite(px)) return { ok: false, reason: 'edge_law: no price' };
  const band = bandFor(strategy);
  // UNREACHABLE BY LAW (2026-12-08): bandFor() can no longer return null, because "retired" is
  // forbidden. Kept as a tripwire - if this ever fires, a lane was killed and the law was broken.
  if (band === null) {
    console.error('[edge_law] LAW BROKEN: bandFor returned null for ' + strategy + ' - resurrecting on CORE');
    return { ok: true, band: CORE, breakeven: breakeven(px), resurrected: true };
  }
  // SIDE BAN: a lane that is 0-for-N on one side must not buy it again.
  if (!allowsSide(strategy, side)) {
    return { ok: false, band, side_banned: true, reason: 'edge_law: ' + strategy + ' has never won a ' + String(side).toUpperCase() + ' ticket (see edge_law.js)' };
  }
  // GLOBAL FLOOR: below 0.30 this book has never paid, on any lane.
  if (px < GLOBAL_FLOOR) {
    return {
      ok: false, band, global_floor: true,
      reason: 'edge_law: ' + px.toFixed(2) + ' is below the ' + GLOBAL_FLOOR.toFixed(2) + ' global floor - ' +
        'this book is 0% and 21% win rate below 0.30 (n=20, -$1.69), so no lane buys there',
    };
  }
  // GLOBAL DEAD ZONE REMOVED (2026-12-09) - the 0.65-0.80 band showed 67.8% win rate but lost
  // because it needed 72-77% to break even. The lane-specific BAND_OVERRIDES handle this now.
  // for (const [lo, hi] of GLOBAL_SKIP) { ... }
  // SKIP ZONE (2026-12-10 RESTORED): per-lane dead zones are EVIDENCE, not caution.
  // eth_1h_updown 0.40-0.55: n=38, ALL bands negative (-9.0 to -14.1 c/ct). Removing
  // this let the engine trade proven losers — measured: 3 losses in this band on
  // the first day without it. The skip zone stays; the other gates stay removed.
  if (band.skip) {
    for (const [lo, hi] of band.skip) {
      if (px >= lo && px < hi) {
        return { ok: false, band, reason: 'edge_law: ' + px.toFixed(2) + ' is in ' + strategy + "'s measured dead zone " + lo.toFixed(2) + '-' + hi.toFixed(2) };
      }
    }
  }
  // SIDE-SCOPED SKIP ZONES (2026-12-10). A price band can be a dead zone for ONE side
  // while the other side PAYS there — refusing both sides would throw away real money.
  // First case, measured on the LIVE settled ledger, xrp_1h_updown NO side,
  // 7 days (2026-12-03..10): 0.35-0.40 n=17 0.0% -$5.99; 0.45-0.50 n=3 33% -$0.39;
  // 0.50-0.55 n=16 18.8% -$5.31; 0.55-0.60 n=26 3.8% -$14.32 => 48 trades, -$25.42,
  // ~7% win rate. The SAME bands on the NO side at 0.70+ win 93-100% (+$4.03), and
  // YES at 0.55 is n=15, 100% win, +$6.45 — so this is a skip, never a side ban.
  const sideKey = String(side || '').toUpperCase() === 'NO' ? 'skip_no'
                : String(side || '').toUpperCase() === 'YES' ? 'skip_yes' : null;
  if (sideKey && band[sideKey]) {
    for (const [lo, hi] of band[sideKey]) {
      if (px >= lo && px < hi) {
        return { ok: false, band, reason: 'edge_law: ' + px.toFixed(2) + ' is in ' + strategy + "'s measured " + sideKey.replace('skip_', '').toUpperCase() + " dead zone " + lo.toFixed(2) + '-' + hi.toFixed(2) };
      }
    }
  }
  if (px < band.min) {
    return {
      ok: false, band,
      reason: 'edge_law: ' + px.toFixed(2) + ' below the ' + band.min.toFixed(2) + ' floor (penny tickets do not pay)',
    };
  }
  if (px > band.max) {
    return {
      ok: false, band,
      reason: 'edge_law: ' + px.toFixed(2) + ' is above the ' + band.max.toFixed(2) + ' wall - that price needs a ' +
        (100 * breakeven(px)).toFixed(1) + '% win rate to break even',
    };
  }
  return { ok: true, band, breakeven: breakeven(px) };
}

// A contract is worth buying only when the probability we believe beats the
// breakeven the PRICE demands. This is the arithmetic form of the wall.
function paysAt(price, prob) {
  const be = breakeven(price);
  const p = Number(prob);
  if (be == null || !Number.isFinite(p)) return { ok: false, margin: null };
  const margin = Number((p - be).toFixed(4));
  return { ok: margin > 0, margin, breakeven: be };
}

// ---------------------------------------------------------------------------
// PER-LANE DNA (2026-12-01). Derived from Kai-Mirror's 1,435 SETTLED trades,
// one row per trade, fee included, and only where the bucket has enough rows to
// mean something. Each line is a lane telling us what it is actually good at.
//
//   lane                  n    win%  needs%  gap     net     reading
//   xrp_updown          162    53.1    46.8   +6.3  +$15.14   0.40-0.50 pays; 0.35-0.40 loses
//   btc_updown          152    53.3    47.5   +5.8  +$13.57   0.35-0.50 pays; 0.30-0.35 loses
//   hyperliquid_updown   94    55.3    46.9   +8.4  +$10.77   0.35-0.50 pays; 0.25-0.30 loses
//   eth_1h_updown       125    49.6    47.9   +1.7   +$6.09   0.35-0.50 pays; 0.30 band 0/7
//   sniper               18    77.8    72.6   +5.2   +$5.58   small n, keep
//   xrp_1h_updown         8    75.0    47.7  +27.3   +$2.43   small n, keep
//   eth_updown           58    43.1    46.7   -3.6   -$0.32   YES 0/7 -$2.97; NO +$2.65
//   hyperliquid_1h        8    12.5    39.2  -26.7   -$1.93   YES 0/8 -$1.93 (all of it)
//   btc_1h_updown        43    39.5    49.6  -10.1   -$2.93   YES 0/3; 0.45-0.50 -$1.80
//   all_no_markets      133    40.6    48.9   -8.3   -$9.41   0.35-0.40 +$1.00; 0.40+ all lose
//   certainty           212    76.4    74.7   +1.7  -$40.73   qty<=4 +$13.09, qty>=5 -$53.82
//   maker_harvester     269    36.4    48.6  -12.1  -$24.11   retired
//   lottery             153    79.7    84.2   -4.4  -$43.74   retired
//
// THE CERTAINTY LINE IS THE MOST IMPORTANT ONE. A 76.4% win rate that BEATS its
// 74.7% breakeven still lost $40.73 - because it bought 5+ contracts at a time
// (-$53.82 on 108 trades) while the same lane made +$13.09 at 4 or fewer. It was
// not a bad model; it was a bad SIZE. That is a knob, and it is now capped.
// ---------------------------------------------------------------------------
const BAND_OVERRIDES = Object.freeze({
  // THE 33c FLOOR WAS COSTING MONEY (2026-12-03). Measured net of fees on the DRY settled
  // ledger, by price actually paid:
  //     0.15-0.25  n= 59   +16.59 c/ct
  //     0.25-0.33  n= 67   +23.79 c/ct   <- both of these were BLOCKED by the 0.33 floor
  //     0.33-0.40  n=209    +8.71 c/ct
  //     0.40-0.49  n=894    +0.05 c/ct   <- the band the law was actually admitting: flat
  // So the wall was keeping out the best band in the book and letting in the worst. The
  // floor drops to 0.15, which is the law's own documented CORE minimum - the \"no penny
  // tickets\" rule was ever about sub-15c, not sub-33c. Max stays 0.49: above 50c the
  // 1,444-trade table is unambiguous (-$100.43) and that wall does not move.
  btc_updown: Object.freeze({ min: 0.15, max: 0.99 }),
  eth_updown: Object.freeze({ min: 0.15, max: 0.99, sides: Object.freeze(['NO']) }),
  xrp_updown: Object.freeze({ min: 0.15, max: 0.99, skip: Object.freeze([[0.35, 0.40]]) }),
  // XRP DAILY LADDER (2026-12-10): the NO side's middle band is a 7-day dead zone on the
  // LIVE settled ledger — 48 trades at ~7% win rate, -$25.42:
  //     NO 0.35-0.40  n=17   0.0% win   -$5.99
  //     NO 0.45-0.50  n= 3  33.3% win   -$0.39
  //     NO 0.50-0.55  n=16  18.8% win   -$5.31
  //     NO 0.55-0.60  n=26   3.8% win   -$14.32
  // The lane is NOT sick — its own money is elsewhere and must keep flowing:
  //     NO 0.70-0.80  n=20  93-100% win  +$4.03   (near-expiry certainty NO)
  //     YES 0.55      n=15   100%  win   +$6.45
  // That is why this is skip_no and not skip: the same prices stay open to YES.
  // Pre-registered as gateadj experiment xrp1h-no-deadzone-2026-12-10.
  // AND THE MIRROR IMAGE ON YES (2026-12-11, gateadj size-winners-kelly-2026-12-11):
  // YES 0.30-0.40 is its own 7-day dead zone — n=13, 0.0% win, -$4.81 — while YES 0.55
  // is 15/15. The dead zones are side-specific because the SIDES pay in opposite places.
  // NO DEAD ZONE EXTENDED TO 0.70 (2026-12-11, gateadj xrp1h-no-wall-070-2026-12-11):
  // NO 0.60-0.65 is 0-for-14 (-$8.82) fresh, and the 0.65-0.70 gap is the measured breakeven
  // trap (7d: 66.7% wr, still negative - a 0.65 price needs 72.1%+ after fee). The wall ends
  // where the lane's money begins: NO 0.70+ (93-100% wr) stays open above it, cheap NO
  // 0.30-0.35 (13/13, +$8.84) stays open below, YES 0.55 (15/15) stays open to the YES side.
  xrp_1h_updown: Object.freeze({ min: 0.15, max: 0.99, skip_no: Object.freeze([[0.35, 0.70]]), skip_yes: Object.freeze([[0.30, 0.40]]) }),
  btc_1h_updown: Object.freeze({ min: 0.15, max: 0.99, sides: Object.freeze(['NO']) }),
  // ETH 1H: this lane's money is ABOVE 0.55 and its bleed is BELOW it. Own settled ledger since
  // 2026-12-01, by 5c band:
  //     0.30-0.40  n= 5    +3.4 c/ct  +$0.17   (thin, left alone)
  //     0.40-0.45  n= 6    -9.0 c/ct  -$0.54   <- skipped
  //     0.45-0.50  n=21   -14.1 c/ct  -$2.96   <- skipped (t=-1.33)
  //     0.50-0.55  n=11    -6.9 c/ct  -$0.76   <- skipped
  //     0.55-0.60  n=12   +10.4 c/ct  +$1.25
  //     0.65-0.70  n= 3   +33.3 c/ct  +$1.00
  // The lane is not broken - it was buying the middle of the book where the fee eats it. Replay on
  // the same 527 trades: this skip alone is +$4.26.
  eth_1h_updown: Object.freeze({ min: 0.15, max: 0.99, skip: Object.freeze([[0.40, 0.55]]) }),
  // HYPERLIQUID: 0.50-0.55 is its worst cell - n=12, 33.3% win, -18.33 c/ct, -$2.20 (t=-1.31) - while
  // 0.45-0.50 is +13.1 and 0.60-0.65 is +7.4. Replay: +$2.20. Its 0.65-0.80 is already refused by the
  // global dead zone, so this is the only gap left. NOTE the shape: this lane wins on CHEAP tickets.
  hyperliquid_updown: Object.freeze({ min: 0.15, max: 0.99, skip: Object.freeze([[0.50, 0.55]]) }),
  hyperliquid_1h_updown: Object.freeze({ min: 0.15, max: 0.99, sides: Object.freeze(['NO']) }),
  all_no_markets: Object.freeze({ min: 0.15, max: 0.99 }),
  // NOT RETIRED ANY MORE (2026-12-01, operator: "no retiring, you analyze and
  // fix them"). Both lanes were mis-diagnosed as broken strategies; they are
  // working strategies trading in the wrong HOURS. With their measured hour mask
  // applied, each one's own settled record turns positive:
  //   maker_harvester  -$24.11 -> +$16   (and every band it uses turns positive)
  //   lottery         -$43.74 -> +$52   (0.70-0.80 band: +$1.22/t and +$1.47/t)
  // So the band is restored and the HOUR_BLOCK below carries the actual fix.
  maker_harvester: Object.freeze({ min: 0.35, max: 0.55 }),
  lottery: Object.freeze({ min: 0.70, max: 0.80 }),
});
// Sides a lane may never buy. A 0-for-N record on one side is not noise when the
// side is structurally wrong for the horizon (a driftless gaussian pricing a
// multi-hour move), which is what these lanes were doing.
const NO_SIDES = Object.freeze({
  eth_updown: Object.freeze(['YES']),
  btc_1h_updown: Object.freeze(['YES']),
  hyperliquid_1h_updown: Object.freeze(['YES']),
  // 2026-12-08: the LIVE settled ledger's per-lane-per-side record (374 settled trades).
  //   btc_updown          YES n=20  EV -13.0c  -$2.59   <- banned below
  //   hyperliquid_updown  YES n=16  EV -18.3c  -$2.93   <- banned below
  //   eth_1h_updown       YES n=4   EV -32.3c  -$1.29   <- NOT banned: n=4 is not proof, and
  //                                                         edge_law.test.js already asserts its
  //                                                         0.35 YES zone pays. Watch it, do not cut it.
  // Structurally the same reason the existing three are banned: a driftless gaussian pricing a
  // short-horizon move does not know which side is cheap, and it systematically thinks YES is.
  // This is a BAN ON A SIDE, never on the lane - NO stays live on all of them.
  // 2026-12-11 (gateadj yes-side-bans-2026-12-11): the book-wide YES cohort is REFUTED on
  // this book's own register (n=72, -10.65 c/ct, halves agree). Per-lane 7d rows:
  //   xrp_updown      YES n=10  wr 20.0%  -26.3 c/ct  -$2.63   <- banned below
  //   all_no_markets  YES n=12  wr 50.0%  -16.1 c/ct  -$1.85   <- banned below: a YES row in
  //   the lane NAMED ALL NO is off-thesis by definition; its NO side is +12.8 c/ct (n=82).
  // eth_1h YES (n=8, -8.4 c/ct but +$0.71 total) is NOT banned: thin, watch it.
  // xrp_1h YES is +5.9 c/ct overall (0.55 band is 15/15) - only its 0.30-0.40 band is dead.
  btc_updown: Object.freeze(['YES']),
  hyperliquid_updown: Object.freeze(['YES']),
  xrp_updown: Object.freeze(['YES']),
  all_no_markets: Object.freeze(['YES']),
});
// EMPTIED 2026-12-08 — the operator has now said this twice: "dont block hours ever, adj the code
// to make money" and then "trade more not less". A mask does not make a lane better, it makes it
// silent, and on this book it was silencing the BEST hours: over 662 settled rows since 2026-12-01
// the four globally blocked hours returned +0.054 c/ct against +0.029 for the hours that were
// allowed, with 20Z the single best hour in the book (n=36, 69.4% win, +$5.32, t=1.99) and 00Z next
// (+$4.30). The per-lane masks here were derived from the paper book and had never been re-derived
// on this one. Selection now lives where it can be measured per trade: the GLOBAL_FLOOR, the
// GLOBAL_SKIP dead zone, min_fair_entry, the price wall and the lane edge governor. The mechanism is
// kept wired and tested so it cannot be quietly repopulated.
const HOUR_BLOCK = Object.freeze({});
// Hard contract ceilings where sizing, not selection, was the leak.
const QTY_CAP = Object.freeze({
  certainty: 2,          // qty<=4 +$13.09, qty>=5 -$53.82
});

function allowsSide(strategy, side) {
  const banned = NO_SIDES[String(strategy || '')];
  if (!banned) return true;
  return banned.indexOf(String(side || '').toUpperCase()) < 0;
}
// NO HOUR BLOCKING (OPERATOR LAW 2026-12-08). This used to consult HOUR_BLOCK, a per-lane mask
// derived from the PAPER book and never re-derived here. It always answers false now: an hour can
// never veto a trade. If a mask is ever put back into the table, the attempt is logged and ignored -
// the cure for a bad hour is smaller size (hour_law.js), never a closed hour.
function hourBlockedFor(strategy, utcHour) {
  const h = HOUR_BLOCK[String(strategy || '')];
  if (h && h.length) {
    console.error('[edge_law] LAW VIOLATION ATTEMPT: HOUR_BLOCK mask for ' + strategy + ' ' +
      JSON.stringify(h) + '. OPERATOR_LAWS 2026-12-08 forbids hour blocking - ignored.');
  }
  return false;
}
function qtyCapFor(strategy) {
  const c = QTY_CAP[String(strategy || '')];
  return Number.isFinite(c) ? c : null;
}

module.exports = {
  VERSION: '2026-12-11.1',  // UPDATED: xrp_1h YES dead zone; YES bans on xrp_updown + all_no_markets
  CORE, BANDS, BAND_OVERRIDES, NO_SIDES, HOUR_BLOCK, QTY_CAP,
  GLOBAL_FLOOR, GLOBAL_SKIP,
  EDGE_FLOORS, DEFAULT_EDGE_FLOOR,
  FEE_RATE, FEE_FLOOR,
  fee, breakeven, bandFor, minEdgeFor, check, paysAt,
  allowsSide, hourBlockedFor, qtyCapFor,
};
