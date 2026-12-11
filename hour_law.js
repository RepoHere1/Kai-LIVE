'use strict';
// ===========================================================================
// HOUR LAW - THE CLOCK IS NOT A GATE, IT IS A PRICE (2026-12-08)
// ===========================================================================
// OPERATOR LAW 2026-12-08: "there is no such thing as hour blocking, we cure it with smarter to
// overcome any hour issue." Nothing in this file may refuse a trade. It can only SHRINK it.
//
// WHY THE CLOCK HAD TO GO. On 662 settled rows since 2026-12-01 the four hours that were blocked
// (0, 4, 7, 20Z) out-earned the 572 that were allowed - +0.054 c/ct versus +0.029. 20Z was the best
// hour in the book (n=36, 69.4% win, +0.148 c/ct, t=1.99) and it was switched OFF. Only 04Z and 07Z
// really lost, 32 trades against the 58 profitable ones they got bundled with. A mask cannot tell a
// good hour from a bad one; it just cancels both.
//
// WHAT REPLACES IT. Every UTC hour is measured on its own settled rows, and each lane|hour pair too.
// The result is a WEIGHT, applied exactly like the lane governor in size_law.js: clamp only, floor of
// one contract, and NEVER zero. A toxic hour trades at 40% size; it still trades, still pays for the
// rows that will turn its record around, and gets its size back automatically when measurement says so.
//
// WHY THERE IS NO BOOST TIER. Multipliers with no ceiling once composed to ~13% of cash per position
// and produced an 8-contract loss that was the largest single print in the book. The hour governor is
// therefore ceiling-free only in the safe direction: it can shrink, it cannot add. A great hour keeps
// full size - it does not get more - and max_order_pct_of_cash still rules from above.
// ===========================================================================

const MIN_N = 25;        // settled trades an hour needs before it may shrink a single contract
const TOXIC_EV = -0.03;  // c/ct at/below this reads as a losing hour
const TOXIC_T = -1.2;    // ...and it must be at least this clearly negative
const WEAK_EV = -0.01;   // mildly negative: trim, do not gut
const W_WEAK = 0.70;
const W_TOXIC = 0.40;
const W_FULL = 1.00;
const REBUILD_MS = 60 * 1000;

const net = (t) => Number(t.pnl_net != null ? t.pnl_net : t.pnl);
const qtyOf = (t) => Number(t.quantity);
const ct = (t) => { const q = qtyOf(t); return q > 0 ? net(t) / q : NaN; };

// The hour a trade was DECIDED in - entry time, not settlement - because that is the thing a clock
// gate would have been acting on. Falls back to close time for rows with no open stamp.
function hourOf(t) {
  const s = String(t.opened || t.created_at || t.closed_at || '');
  const d = new Date(s);
  const h = d.getUTCHours();
  return Number.isFinite(h) ? h : null;
}

function blank() { return { n: 0, sum: 0, sumSq: 0, wins: 0, usd: 0 }; }
function push(c, t) {
  const x = ct(t);
  if (!Number.isFinite(x)) return;
  c.n += 1; c.sum += x; c.sumSq += x * x;
  if (x > 0) c.wins += 1;
  c.usd += net(t);
}
function stats(c) {
  if (!c || !c.n) return { n: 0, ev: 0, t: 0, wr: 0, usd: 0 };
  const mean = c.sum / c.n;
  const varr = c.n > 1 ? Math.max(0, (c.sumSq - c.n * mean * mean) / (c.n - 1)) : 0;
  const se = varr > 0 ? Math.sqrt(varr / c.n) : 0;
  return {
    n: c.n, ev: Number(mean.toFixed(4)), t: se > 0 ? Number((mean / se).toFixed(3)) : 0,
    wr: Number((100 * c.wins / c.n).toFixed(1)), usd: Number(c.usd.toFixed(2)),
  };
}

// The weight for one measured cell. This is the whole law in four lines: shrink, never block.
function weightForStats(st) {
  if (!st || st.n < MIN_N) return W_FULL;          // not enough evidence: full size, keep measuring
  if (!(st.t !== 0)) return W_FULL;                // degenerate (zero variance): never act on it
  if (st.ev <= TOXIC_EV && st.t <= TOXIC_T) return W_TOXIC;
  if (st.ev < WEAK_EV) return W_WEAK;
  return W_FULL;
}

function create(deps) {
  const getTrades = (deps && deps.getTrades) || (() => []);
  const since = (deps && deps.since) || '2026-12-01';
  // ROLLING WINDOW (2026-12-11, gateadj hour-law-rolling-window-2026-12-11). A fixed `since`
  // dilutes a regime shift over weeks - the operator asked for a governor that is "constantly
  // aware" so a losing hour is caught while it is happening, not found out too late. With
  // windowDays set, rows older than the window do not vote, so an hour that turned toxic days
  // ago shows its true colors within a day of book time. Shrink-only; thresholds unchanged.
  const windowDays = (deps && deps.windowDays) || null;
  let cache = { at: 0, hours: {}, laneHours: {} };

  function build() {
    // the window start is recomputed per rebuild so the 60s cache never goes stale
    const windowStart = windowDays ? new Date(Date.now() - windowDays * 86400e3).toISOString().slice(0, 10) : null;
    const hours = {}, laneHours = {};
    for (const t of (getTrades() || [])) {
      if (!(qtyOf(t) > 0)) continue;
      if (t.pnl == null && t.pnl_net == null) continue;
      const stamp = String(t.opened || t.created_at || t.closed_at || '');
      if (since && stamp && stamp < since) continue;
      if (windowStart && stamp && stamp.slice(0, 10) < windowStart) continue;
      const h = hourOf(t);
      if (h == null) continue;
      if (!hours[h]) hours[h] = blank();
      push(hours[h], t);
      const lk = String(t.strategy || '?') + '|' + h;
      if (!laneHours[lk]) laneHours[lk] = blank();
      push(laneHours[lk], t);
    }
    const outH = {}, outL = {};
    for (const k of Object.keys(hours)) outH[k] = stats(hours[k]);
    for (const k of Object.keys(laneHours)) outL[k] = stats(laneHours[k]);
    cache = { at: Date.now(), hours: outH, laneHours: outL };
    return cache;
  }
  function table() {
    if (!cache.at || Date.now() - cache.at > REBUILD_MS) return build();
    return cache;
  }

  // lane|hour is the sharper measurement, but only when it has its own evidence; otherwise the
  // hour's whole-book record speaks for it.
  function weightFor(lane, utcHour) {
    const h = Number(utcHour);
    if (!Number.isFinite(h)) return W_FULL;
    const tb = table();
    const laneSt = tb.laneHours[String(lane || '?') + '|' + h];
    if (laneSt && laneSt.n >= MIN_N) return weightForStats(laneSt);
    return weightForStats(tb.hours[String(h)]);
  }
  function statsFor(utcHour) { return table().hours[String(Number(utcHour))] || null; }

  function report() {
    const tb = table();
    const hours = [];
    for (let h = 0; h < 24; h++) {
      const st = tb.hours[String(h)] || { n: 0, ev: 0, t: 0, wr: 0, usd: 0 };
      hours.push(Object.assign({ hour: h, weight: weightForStats(st), blocked: false }, st));
    }
    const worst = hours.slice().sort((a, b) => a.ev - b.ev)[0];
    const best = hours.slice().sort((a, b) => b.ev - a.ev)[0];
    return {
      at: new Date().toISOString(),
      law: 'NO HOUR BLOCKING (2026-12-08): the clock is a PRICE, not a gate. Every hour trades; a toxic '
        + 'hour is shrunk to weight ' + W_TOXIC + ' and keeps trading at a one-contract minimum. Nothing here '
        + 'can refuse an entry, and nothing can return a weight of zero.',
      since, min_n: MIN_N, toxic_ev: TOXIC_EV, toxic_t: TOXIC_T,
      weights: { full: W_FULL, weak: W_WEAK, toxic: W_TOXIC },
      hours,
      best: best ? { hour: best.hour, ev: best.ev, n: best.n, t: best.t, weight: best.weight } : null,
      worst: worst ? { hour: worst.hour, ev: worst.ev, n: worst.n, t: worst.t, weight: worst.weight } : null,
      lane_hours: tb.laneHours,
    };
  }

  return { weightFor, statsFor, table, build, report };
}

module.exports = {
  VERSION: '2026-12-11.1',
  MIN_N, TOXIC_EV, TOXIC_T, WEAK_EV, W_WEAK, W_TOXIC, W_FULL,
  hourOf, weightForStats, create,
};

