'use strict';
// LIVE order lifecycle and account state for the real Kalshi account.
//
// Account state is streamed. Positions and orders arrive on Kalshi's authenticated WebSocket
// (kalshi_stream.js). The balance is read over REST only when a fill, a position change, or a
// reconnect says it moved, plus a reconcile every BALANCE_RECONCILE_MS. Event-contract positions
// come from REST at boot and on the same reconcile interval.
//
// Nothing here is simulated. A local position exists only after Kalshi reports a fill.
//
// Kalshi V2 event-order model (single YES-side book):
//   buy YES  at p -> side 'bid', price p
//   buy NO   at n -> side 'ask', price 1 - n   (selling YES at 1-n is buying NO at n)
//   sell YES at p -> side 'ask', price p
//   sell NO  at n -> side 'bid', price 1 - n
// Entries: post-only GTC limit at the side's bid. Cancelled if unfilled after ENTRY_TTL_MS.
// Exits: immediate-or-cancel limit at the held side's bid. Partial fills are booked.
// Funding: an order is checked against the shard its market lives on (exchange_index). The shard
// is topped up from the primary shard (0) with an intra-account transfer before the order posts.

const crypto = require('crypto');
const holdRule = require('./hold_rule');
const EDGE_LAW = require('./edge_law');   // THE PRICE WALL (2026-12-01, see edge_law.js)
const SIZE_LAW = require('./size_law');   // LANE EDGE GOVERNOR (2026-12-08, see size_law.js)
const DD_BRAKE = require('./drawdown_brake'); // DRAWDOWN BRAKE (2026-12-09, see drawdown_brake.js)

const ENTRY_TTL_MS = 30 * 1000;
// ENTRY TTL BY HORIZON (2026-12-07, measured - the best lanes were firing nothing).
// A 30s TTL is right for a 15m market that trades through the touch constantly, but on a slow
// ladder it GUARANTEES no fill: in the last log window btc_1h_updown filled 0 of 14 orders and
// xrp_1h_updown 0 of 24, while BOTH lanes have the best realized EV on the book (+19.8c and +17.0c
// per trade) - i.e. the two most profitable lanes were structurally unable to trade, and every
// signal they produced was cancelled 30 seconds later. A resting maker order on a 1h/1d ladder
// needs minutes. 15m keeps the old 30s: those markets really do move through the bid quickly
// (eth_updown fills 67%).
function entryTtlFor(lane) {
  const h = String((lane && lane.horizon) || '15m');
  if (h === '15m') return ENTRY_TTL_MS;              // 30s
  if (h === '1h') return 6 * 60 * 1000;              // 6 min
  return 15 * 60 * 1000;                             // 1d ladder: 15 min
}
const CANCEL_SETTLE_MS = 15 * 1000;
const EXIT_RETRY_MS = 3 * 1000;
const CASH_BUFFER = 0.10;
const BALANCE_MIN_GAP_MS = 60 * 1000;
const BALANCE_RECONCILE_MS = 5 * 60 * 1000;
// DOUBLE-FILL GUARD state (2026-11-10): markets with an entry currently in
// flight - see the guard at the top of openEntry.
const LIVE_ENTRY_INFLIGHT = new Set();
// Log throttle for the in-flight guard (2026-12-01): the guard is supposed to be
// silent - it refused 1,252 times and filled 63% of the log buffer with proof it
// was working. One line per ticker per minute is enough to see it.
const LIVE_DUP_LOG_AT = new Map();

const f2 = (x) => (Math.round(x * 100) / 100).toFixed(2);
const num = (x) => { const n = Number(x); return Number.isFinite(n) ? n : null; };
const isoNow = () => new Date().toISOString();
const isCancelled = (s) => /cancel/i.test(String(s || ''));

function create(deps) {
  const { getState, kalshi, stream, log, save, broadcast, laneState, bookExit, persistPosition, alphaGate, spotAgeMs, shadowOpen } = deps;
  const st = () => getState();
  const orders = () => {
    const s = st();
    if (!Array.isArray(s.live.orders)) s.live.orders = [];
    return s.live.orders;
  };
  const pendingEntries = () => orders().filter((o) => o.kind === 'entry' && (o.status === 'resting' || o.status === 'cancelling'));

  // ---- balance: REST, only when something moved --------------------------------------------
  const bal = { at: 0, cash: null, cash_at: 0, breakdown: [], portfolio_value: null, error: null, backoff_ms: 150 * 1000, not_before: 0, attempts: [] };
  let balInflight = null;
  let balTimer = null;
  let balDirty = false;

  // ---- CASH LEDGER (2026-11-06, the 429-storm kill) -------------------------------------------
  // Kalshi WS v2 has NO balance channel (verified 2026-11-04: code 8 "Unknown
  // channel name"), so cash cannot be pushed - it must be READ. And reads were
  // demanded by EVERYTHING: every fill event, every engine tick (lane heat
  // check), every dashboard refresh, an unconditional 5-min reconcile. When
  // Kalshi 429s, that demand pile becomes a storm that starves the engine
  // exactly when it has positions to manage (observed 2026-11-03: a full day
  // of "no live cash" skips; 2026-11-06: 429s + 20s timeouts at boot).
  //
  // THE FIX: the balance is COMPUTED, not polled. Anchor once from any
  // confirmed truth (REST 200 / WS push / operator seed), then apply every
  // money event at the same chokepoints that book positions and trades -
  // entry fills (syncEntry), exit fills (bookLiveExit in server.js),
  // settlements (closeLivePosition in server.js). Shard transfers are
  // cash-neutral. REST becomes a VALIDATOR: one jittered, single-flight,
  // negative-cached read only when unanchored, on reconnect, when the anchor
  // ages out, or on operator demand. Fills, ticks, and display paths can no
  // longer cause reads - a 429 storm now costs AT MOST a few probes/hour and
  // trading keeps running on the ledger.
  //
  // Blast-radius law: every order is already hard-capped ($1.00
  // ORDER_MAX_DOLLARS, qty caps, CASH_BUFFER), so even a wrong ledger number
  // can only mis-size by cents. Unanchored = unknown = no sizing (unchanged
  // operator law - a persisted snapshot is still never money).
  const LEDGER_MAX_EVENTS = 500;
  const LEDGER_ANCHOR_REFRESH_MS = 30 * 60 * 1000;   // REST re-anchor at most ~2x/hour
  const LEDGER_STALE_ANCHOR_MS = 6 * 60 * 60 * 1000; // older anchor flags 'stale' (caps still bound risk)
  const cashLedger = { anchorCash: null, anchorAt: 0, anchorSource: null, events: [], divergence: null, divergenceAt: 0 };

  function ledgerCash() {
    if (cashLedger.anchorCash == null) return null;
    let v = cashLedger.anchorCash;
    for (const e of cashLedger.events) v += e.d;
    return Number(v.toFixed(4));
  }

  function ledgerEvent(delta, tag) {
    const d = Number(delta);
    if (!Number.isFinite(d) || d === 0) return;
    cashLedger.events.push({ d: Number(d.toFixed(4)), tag: String(tag || '').slice(0, 48), at: Date.now() });
    if (cashLedger.events.length > LEDGER_MAX_EVENTS) cashLedger.events.shift();
  }

  // A confirmed truth (REST 200 / WS push / operator seed) re-anchors the
  // ledger. The gap between what the ledger predicted and the truth is drift:
  // a money event we missed (manual trade, deposit, unbooked settlement).
  // Recorded and alarmed - never silently absorbed.
  function reanchorCash(cash, source) {
    const c = Number(cash);
    if (!Number.isFinite(c)) return;
    const predicted = ledgerCash();
    if (predicted != null && Math.abs(predicted - c) >= 0.5) {
      cashLedger.divergence = Number((c - predicted).toFixed(4));
      cashLedger.divergenceAt = Date.now();
      log('cash_ledger_divergence', { predicted, truth: c, source, events: cashLedger.events.length });
    }
    cashLedger.anchorCash = c;
    cashLedger.anchorAt = Date.now();
    cashLedger.anchorSource = source;
    cashLedger.events = [];
  }

  async function readBalanceNow() {
    bal.attempts.push(Date.now());
    bal.attempts = bal.attempts.filter((t) => Date.now() - t < 3600 * 1000);
    try {
      // HARD TIMEOUT (2026-11-04): a stalled response body can outlive fetch's
      // AbortSignal in undici, leaving balInflight settled-never. Every later
      // readBalance then returns the stuck promise: no retries, no logs, cash
      // null for the whole process (observed: two 429s at boot, then silence
      // for 30+ minutes while the endpoint had recovered). The race guarantees
      // this function always settles in <=20s so the backoff ladder keeps run.
      // 2026-11-09 WIDENED (dashboard truth fix): raw() retries internally up
      // to 4 x 15s - a dead keep-alive socket burns the first attempt, the
      // pool rebuilds, and attempt 2 succeeds (~1.7s measured). The old 20s
      // race killed the WHOLE ladder after one dead socket: every read
      // 'timed out', the backoff grew to 30min, and the cash ledger never
      // anchored (balance tile '-'). 75s covered 4x15s on paper but the real
      // failure path (abort + refreshAgent().close() draining dead sockets
      // per attempt) blew past it on boot 161 - 110s = ladder + pool-rebuild slack.
      // SINGLE-ATTEMPT BALANCE READ (2026-12-05, operator: "say the word"). Measured failure
      // mode: `balance read timed out after 110s` - raw()'s 4 x 15s ladder plus the signed slot
      // and pool rebuilds cannot finish inside the 110s race when the endpoint is merely slow, so
      // the book burned the whole window and still had no cash. The retries were paying the pacer
      // four times to re-learn that the wire was slow. One attempt, one 30s socket budget, and a
      // 35s race: if it lands, cash is anchored; if it does not, the book stays fail-closed and the
      // backoff ladder takes over - exactly the same safety, without the 110s of theatre.
      // bound (2026-12-05): 4 attempts x 12s socket + 3 x 1.2s gaps = at most ~52s, and every fetch
      // carries its own AbortSignal, so the old "stalled body hangs the promise forever" hazard is
      // closed by construction rather than by a race. The 110s race is gone with it.
      // OUTER GUARD (2026-12-05): the ladder below can itself stall. Measured on boot 392 - ONE read
      // never settled and never threw (attempts_last_hour: 1, error: null, next_attempt_in_ms: null)
      // while cash stayed null for the life of the process, because a stuck balInflight makes
      // scheduleBalance() return early: no retry, no log, no cash. A race guarantees this function
      // ALWAYS settles, so the backoff ladder keeps running even if fetch never resolves or aborts.
      let b = null, balLastErr = null;
      const balanceLadder = (async () => {
        for (let i = 0; i < 4 && !b; i++) {
          try {
            // DEDICATED TRANSPORT (2026-12-05, operator: "say the word"): its own socket, its own
            // 30s ceiling, no undici pool to be torn out from under it. The fetch path is kept as a
            // fallback for a build where undici is absent, but this is the read that must land.
            b = (typeof kalshi.balanceDirect === 'function')
              ? await kalshi.balanceDirect(12000)   // 12s x 4 attempts + gaps = ~60s, well inside the guard
              : await kalshi.raw('live', 'GET', '/portfolio/balance', { noRetry429: true, singleAttempt: true, timeoutMs: 12000, label: 'balance#' + (i + 1) });
          } catch (e) {
            balLastErr = e;
            // e.paced is OUR pacer starving, not Kalshi refusing: retrying it just re-queues behind
            // the same saturation (measured: 4 x 45s = three minutes of a boot hanging on cash).
            if (e && e.paced) throw e;
            const is429 = e && (e.status === 429 || /\b429\b/.test(String(e.message)));
            // header_timestamp_expired (2026-12-06): Kalshi signs a timestamp that goes stale if the
            // request is slow to leave the box - measured live at 06:20Z on a machine with 0.57 GB of
            // commit free, where stalls are routine. Clock skew itself is only ~1s. A fresh
            // timestamp+signature succeeds, so this is retryable, not fatal. Without this the book ate
            // a 401 and kept sizing on a stale cash anchor.
            const isStaleTs = e && e.status === 401 && /timestamp_expired/i.test(String(e.message));
            if (!is429 && !isStaleTs) throw e;   // a real timeout or dead socket: the backoff ladder owns that
            await new Promise((r) => { const t = setTimeout(r, isStaleTs ? 300 : 1200); if (t.unref) t.unref(); });
          }
        }
        if (!b) throw balLastErr || new Error('balance read failed after 4 attempts');
        return b;
      })();
      b = await Promise.race([
        balanceLadder,
        new Promise((_, rej) => { const t = setTimeout(() => rej(new Error('balance read did not settle within 135s (4 x 30s attempts + gaps)')), 135000); if (t.unref) t.unref(); }),
      ]);
      const dollars = num(b.balance_dollars);
      const cents = num(b.balance);
      bal.cash = dollars != null ? dollars : (cents != null ? cents / 100 : null);
      bal.breakdown = (b.balance_breakdown || []).map((x) => ({ exchange_index: x.exchange_index, balance: num(x.balance) }));
      bal.portfolio_value = num(b.portfolio_value_dollars) ?? (num(b.portfolio_value) != null ? num(b.portfolio_value) / 100 : null);
      bal.at = Date.now();
      bal.cash_at = Date.now();       // the read that produced this cash
      bal.backoff_ms = 150 * 1000;    // a successful read resets the backoff
      bal.not_before = 0;             // negative cache cleared by success
      bal.source = 'rest';            // provenance: this number came from REST
      reanchorCash(bal.cash, 'rest'); // CASH LEDGER: confirmed truth re-anchors
      const s = st();
      if (s.live) {
        s.live.last_balance = { cash: bal.cash, breakdown: bal.breakdown, portfolio_value: bal.portfolio_value, at: bal.at };
        try { save(); } catch (e) { /* state busy */ }
      }
      bal.error = null;
    } catch (e) {
      bal.error = String(e.message || e).slice(0, 240);
      bal.at = Date.now(); // FAILURE also counts as an attempt: staleness math must
      // treat a 429 as 'just tried'. Without this, refreshIfStale/watcher saw age=
      // Infinity and ping-ponged the throttle into a 400+-reads-per-minute storm.
      log('live_balance_error', { error: bal.error });
      // No restore: a failed read means cash is UNKNOWN. Sizing must refuse rather than trade
      // on stale money. The last good value stays in state.live.last_balance for the page,
      // which flags it as STALE (429). Removing this restore fixed oversized orders that used
      // the old $12.64 number while the real account had less.
      // FAILURE BACKOFF (2026-11-06 rework, the storm kill): every failure
      // sets a NEGATIVE-CACHE deadline (bal.not_before) that ALL scheduled
      // reads respect, so expiring demand can no longer pile into a herd.
      // Jitter (+-25%) desynchronizes any would-be herd. When the ledger is
      // ANCHORED a failed validator is urgency-free (trading runs on the
      // ledger), so probing restarts gently at ~2 min; only an UNANCHORED
      // ledger (bootstrap starvation) keeps the conservative ladder.
      const anchored = cashLedger.anchorCash != null;
      if (anchored) bal.backoff_ms = Math.max(60 * 1000, Math.min(bal.backoff_ms || 120 * 1000, 120 * 1000));
      else bal.backoff_ms = Math.min(1800 * 1000, (bal.backoff_ms || 150 * 1000) * 2);
      const wait = Math.round(bal.backoff_ms * (0.75 + Math.random() * 0.5));
      bal.not_before = Date.now() + wait;
      setTimeout(() => scheduleBalance(), wait + 250);
    }
    return bal;
  }

  function readBalance() {
    if (balInflight) return balInflight;
    let settled = false;
    const wrapped = readBalanceNow().finally(() => {
      settled = true;
      if (balInflight === wrapped) balInflight = null;
    });
    balInflight = wrapped;
    // INFLIGHT WATCHDOG (2026-12-05): if the promise is ever settled-never despite the guard above,
    // abandon it after 90s instead of holding the single-flight slot forever. A stuck slot is worse
    // than a failed read: the failed read sets bal.error and schedules a retry, the stuck one does
    // nothing at all - silence for the whole process, which is what hid this bug for hours.
    const guard = setTimeout(() => {
      if (!settled) {
        try { log('live_balance_inflight_abandoned', { after_ms: 90000 }); } catch (e) { }
        if (balInflight === wrapped) balInflight = null;
      }
    }, 90000);
    if (guard.unref) guard.unref();
    return wrapped;
  }

  // Throttled single-flight validator. Respects the negative-cache deadline
  // (bal.not_before) and the min gap; every caller collapses into the ONE
  // in-flight read (readBalance single-flights), so no amount of calling
  // this can ever produce a storm.
  function scheduleBalance() {
    if (balInflight) return;                    // one read in the air, period
    if (balTimer) { balDirty = true; return; }  // already scheduled; fold demand in
    const wait = Math.max(0,
      BALANCE_MIN_GAP_MS - (Date.now() - bal.at),
      (bal.not_before || 0) - Date.now()
    ) + Math.round(Math.random() * 1500);       // spread arrivals
    balTimer = setTimeout(async () => {
      balTimer = null;
      if (balInflight) { balDirty = true; }
      else await readBalance();
      if (balDirty) { balDirty = false; scheduleBalance(); }
    }, wait);
  }

  // Fill-burst collapse: WS fill/position events used to fire an immediate
  // REST read EACH. The ledger already applied the fill's cash delta at the
  // booking chokepoint, so a burst now schedules ONE deferred validator.
  let ledgerCheckTimer = null;
  function scheduleLedgerCheck() {
    if (ledgerCheckTimer) return;
    ledgerCheckTimer = setTimeout(() => { ledgerCheckTimer = null; scheduleBalance(); }, 45 * 1000);
  }

  // ---- usable cash ---------------------------------------------------------------------------
  // THE 429 STARVATION (2026-11-03): the boot balance read was rate limited,
  // bal.cash stayed null for the whole process, and EVERY entry path does
  // "cash <= 0 -> refuse". The machine sat there doing nothing and the
  // dashboard showed a cash number from a persisted snapshot. The fix is not
  // to trust a stale number blindly - it is to know HOW OLD the number is and
  // to bound every order by an absolute dollar cap so a stale figure can
  // never produce an oversized bet.
  const CASH_TRUST_MS = 20 * 60 * 1000;   // a direct read older than this is not primary truth
  function usableCash() {
    const now = Date.now();
    const lc = ledgerCash();
    if (lc != null) {
      const anchorAge = now - cashLedger.anchorAt;
      return {
        cash: lc,
        source: 'ledger',
        anchor_source: cashLedger.anchorSource,
        anchor_age_ms: anchorAge,
        events: cashLedger.events.length,
        stale: anchorAge > LEDGER_STALE_ANCHOR_MS,
      };
    }
    if (bal.cash != null) {
      const age = bal.cash_at ? now - bal.cash_at : null;
      return { cash: bal.cash, stale: age == null || age > CASH_TRUST_MS, age_ms: age, source: 'live_read' };
    }
    // BOUNDED STALE-CASH TRUST (2026-12-03, operator: "make live live... and win now").
    // The 2026-11-04 eradication of this fallback was right at the time: an UNBOUNDED 20-minute
    // snapshot let a restart place orders on money nobody had confirmed. But the reason it was
    // needed never went away - this account's signed bucket is 10 tokens, one /portfolio/balance
    // costs all 10, and every 429 leaves cash unknown, which is fail-closed = zero orders. That
    // is not safety, that is a book that cannot trade.
    // So it comes back BOUNDED and OPT-IN: runtime.cash_trust_stale_min (default 0 = OFF, the old
    // behaviour) lets a persisted anchor be used for at most N minutes, and the risk is capped
    // independently by tiny_max_pct / max_order_dollars, so the worst case is a single small
    // order against a balance that is at most N minutes old.
    const trustMin = Number((st().runtime && st().runtime.cash_trust_stale_min) || 0);
    if (trustMin > 0) {
      const lb = st().live && st().live.last_balance;
      const cash = lb && num(lb.cash);
      // `at` is written as epoch MILLISECONDS by readBalanceNow/applyStreamBalance, not an ISO
      // string - Date.parse(1796377808550) is NaN, which would have made this whole fallback
      // silently dead. Accept either shape.
      const rawAt = lb ? (lb.at != null ? lb.at : lb.updated_at) : null;
      const at = (typeof rawAt === 'number') ? rawAt : (rawAt ? Date.parse(rawAt) : NaN);
      const age = Number.isFinite(at) ? Date.now() - at : null;
      if (cash != null && cash > 0 && age != null && age <= trustMin * 60 * 1000) {
        // RESTORE THE SHARD VIEW TOO. Sizing does not read `cash` - it reads the per-shard
        // breakdown (shardBalance(target) + movable), and that array is EMPTY until a REST read
        // lands in THIS process. That is why an $11.36 account reported "$-0.10 usable" and every
        // lane refused with 'insufficient live cash': the money was there, the shard map was not.
        // The persisted anchor carries the breakdown, so trust restores both together.
        try {
          if (Array.isArray(lb.breakdown) && lb.breakdown.length) bal.breakdown = lb.breakdown;
          bal.cash = cash;
          bal.cash_at = at;
          if (bal.source == null) bal.source = 'persisted_anchor';
        } catch (e) { }
        return { cash, stale: true, age_ms: age, source: 'persisted_anchor', trust_min: trustMin };
      }
    }
    return null;
  }

  // ---- event-contract positions and resting orders: REST at boot and on reconnect ----------
  let eventRows = [];
  async function readEventPositions() {
    try {
      const d = await kalshi.raw('live', 'GET', '/portfolio/positions', { query: { limit: 200 }, noRetry429: true });
      eventRows = d.event_positions || [];
      for (const p of d.market_positions || []) {
        if (p.ticker && !stream.positions.has(p.ticker)) {
          stream.positions.set(p.ticker, {
            market_ticker: p.ticker, position_fp: p.position_fp,
            position_cost_dollars: p.market_exposure_dollars, realized_pnl_dollars: p.realized_pnl_dollars,
            fees_paid_dollars: p.fees_paid_dollars, seeded: true,
          });
        }
      }
    } catch (e) {
      log('live_positions_error', { error: String(e.message || e).slice(0, 240) });
    }
  }

  async function seedRestingOrders() {
    try {
      const d = await kalshi.raw('live', 'GET', '/portfolio/orders', { query: { status: 'resting', limit: 200 }, noRetry429: true });
      for (const o of d.orders || []) if (o.order_id && !stream.orders.has(o.order_id)) stream.orders.set(o.order_id, o);
    } catch (e) {
      log('live_orders_seed_error', { error: String(e.message || e).slice(0, 240) });
    }
  }

  // ---- stream events --------------------------------------------------------------------------
  function onStream(ev) {
    if (!ev) return;
    if (ev.type === 'connected') { readBalance(); readEventPositions(); seedRestingOrders(); return; }
    if (ev.type === 'balance') { applyStreamBalance(ev.msg); return; }
    // FILLS NO LONGER TRIGGER READS (2026-11-06 storm kill): the ledger
    // already applied the fill's cash delta at the booking chokepoint. WS
    // events only schedule ONE gentle deferred validator per burst - or an
    // immediate one while still unanchored (bootstrap).
    if (ev.type === 'fill' || ev.type === 'position') {
      if (cashLedger.anchorCash == null) scheduleBalance();
      else scheduleLedgerCheck();
    }
  }

  // ---- balance: the WS push is the primary truth, REST is bootstrap/repair ----
  // OPERATOR ORDER 2026-11-04: eradicate the persisted-snapshot lie forever.
  // The `balance` channel pushes cash on subscribe and on every change; the
  // REST read only exists to bootstrap before the first push and to repair a
  // dropped socket. bal.source records WHICH path produced the current number
  // so no display can ever silently show a stale/persisted figure again.
  function applyStreamBalance(msg) {
    if (!msg) return;
    const dollars = num(msg.balance_dollars);
    const cents = num(msg.balance);
    const cash = dollars != null ? dollars : (cents != null ? cents / 100 : null);
    if (cash == null) return;
    const prev = bal.cash;
    bal.cash = cash;
    bal.cash_at = Date.now();
    bal.at = Date.now();
    bal.error = null;
    bal.backoff_ms = 150 * 1000;         // a live push resets the REST ladder
    bal.not_before = 0;
    bal.source = 'ws';
    reanchorCash(cash, 'ws');            // CASH LEDGER: a push is confirmed truth
    const s = st();
    if (s.live) {
      s.live.last_balance = { cash: bal.cash, breakdown: bal.breakdown || [], portfolio_value: bal.portfolio_value, at: bal.at, source: 'ws' };
      try { save(); } catch (e) { /* state busy */ }
    }
    if (prev == null || Math.abs(cash - prev) >= 0.01) {
      log('balance_stream', { from: prev, to: cash, source: 'ws' });
    }
  }

  function start() {
    readBalance();
    readEventPositions();
    seedRestingOrders();
    setInterval(() => {
      // VALIDATOR CADENCE (2026-11-06 storm kill): the unconditional 5-min
      // balance read is DEAD. REST validates the ledger only when it is
      // unanchored or the anchor has aged out. The positions read rides
      // along only when the stream is not freshly alive (the WS keeps
      // positions true on its own).
      if (cashLedger.anchorCash == null || Date.now() - cashLedger.anchorAt > LEDGER_ANCHOR_REFRESH_MS) scheduleBalance();
      const alive = stream.connected && stream.secondsSinceMessage() != null && stream.secondsSinceMessage() < 120;
      if (!alive) readEventPositions();
    }, BALANCE_RECONCILE_MS);
  }

  // ---- account view (synchronous, from streamed state) -----------------------------------------
  function marketRows() {
    return stream.positionRows().map((p) => {
      const qty = num(p.position_fp) ?? 0;
      const cost = num(p.position_cost_dollars) ?? num(p.market_exposure_dollars) ?? 0;
      return {
        ticker: p.market_ticker || p.ticker, shares: qty, held: qty !== 0,
        exposure: cost, traded: cost,
        realized: num(p.realized_pnl_dollars) ?? 0,
        fees: num(p.fees_paid_dollars) ?? 0,
      };
    });
  }

  const restingOrders = () => stream.orderRows().filter((o) => o.status === 'resting');

  function strategyForMarket(ticker) {
    const hit = (st().live.positions || []).find((p) => p.market_id === ticker);
    return hit ? hit.strategy : 'kalshi_manual';
  }

  function streamError() {
    if (stream.connected) return null;
    return 'account stream down' + (stream.lastError ? ': ' + stream.lastError : '');
  }

  function snapshot() {
    const rows = marketRows();
    const held = rows.filter((r) => r.held);
    const positions = held.map((r) => ({
      market_id: r.ticker,
      side: r.shares > 0 ? 'YES' : 'NO',
      quantity: Math.abs(r.shares),
      entry_price: Math.abs(r.shares) > 0 ? Number((Math.abs(r.exposure) / Math.abs(r.shares)).toFixed(4)) : null,
      exposure: r.exposure,
      realized: r.realized,
      fees: r.fees,
      strategy: strategyForMarket(r.ticker),
      kind: 'market',
    }));
    return {
      as_of: bal.at ? new Date(bal.at).toISOString() : null,
      error: bal.error || streamError(),
      // 2026-11-04 (audit item #1, operator kill order): the persisted
      // last_balance fallback is DEAD. Unknown cash is null + a stale marker -
      // a dashboard may never print a number the engine cannot currently prove.
      // Sizing NEVER used this (openEntry reads bal.cash); display must not lie either.
      cash: bal.cash,
      balance_stale: bal.cash == null ? (bal.error || 'balance read failed') : null,
      breakdown: bal.breakdown,
      portfolio_value: bal.portfolio_value,
      positions,
      exposure: Number(positions.reduce((a, p) => a + p.exposure, 0).toFixed(2)),
      realized: Number(rows.reduce((a, r) => a + r.realized, 0).toFixed(2)),
      fees: Number(rows.reduce((a, r) => a + r.fees, 0).toFixed(2)),
      resting_count: restingOrders().length,
      event_positions: eventRows.length,
      event_cost: Number(eventRows.reduce((a, e) => a + (num(e.total_cost_dollars) ?? 0), 0).toFixed(2)),
      event_exposure: Number(eventRows.reduce((a, e) => a + (num(e.event_exposure_dollars) ?? 0), 0).toFixed(2)),
      stream: { connected: !!stream.connected, seconds_alive: stream.secondsSinceAlive(), last_error: stream.lastError },
    };
  }

  function kalshiView() {
    const a = snapshot();
    const rows = marketRows();
    const markets = rows.filter((r) => r.held);
    // 2026-11-09 HELD-ONLY TRUTH FIX: Kalshi keeps a zero-share event row for
    // every event the account ever touched. Summing ALL rows' costs printed a
    // phantom 'cost $1135.72' next to exposure $0.00 with nothing held. Only
    // rows with live shares count toward cost_basis (same held rule as market
    // rows).
    const events = eventRows.map((e) => ({
      event_ticker: e.event_ticker,
      shares: num(e.total_cost_shares_fp) ?? 0,
      cost: num(e.total_cost_dollars) ?? 0,
      exposure: num(e.event_exposure_dollars) ?? 0,
      realized: num(e.realized_pnl_dollars) ?? 0,
      fees: num(e.fees_paid_dollars) ?? 0,
    })).filter((e) => e.shares !== 0);
    const alive = stream.secondsSinceAlive();
    return {
      as_of: a.as_of,
      // The age of the streamed connection. When the stream is down the number keeps growing, so
      // the page shows STALE instead of a number that looks live.
      age_sec: alive != null ? alive : 9999,
      error: a.error,
      cash: bal.cash,
      portfolio_value: bal.portfolio_value,
      breakdown: bal.breakdown,
      markets,
      events,
      held_count: markets.length,
      ghost_count: rows.length - markets.length,
      market_count: markets.length,
      event_count: events.length,
      exposure: a.exposure,
      cost_basis: Number((markets.reduce((x, r) => x + r.exposure, 0) + events.reduce((x, e) => x + e.cost, 0)).toFixed(2)),
      cost_basis_known: true,
      realized: a.realized,
      realized_known: true,
      fees: a.fees,
      ledger: { sales_realized: null, settlement_realized: null, window_start: null },
      resting_orders: a.resting_count,
      source: 'Kalshi account stream (WebSocket) + portfolio API',
    };
  }

    // PERCENTAGE CLIP — NO HARD DOLLAR CONSTANT (2026-12-08). This returned
    // `Math.min(1.00, cs.base)`, a FIXED $1.00 ceiling. It was dormant while pos_cap_pct (3% of
    // cash) sat below it, but at $33 equity 3% = $0.99 - so from here on the $1.00 constant, not the
    // risk policy, decides the size and the book stops scaling with its own bankroll permanently.
    // Size is now a percentage of equity: order_pct_of_equity (or the per-lane override) x the
    // clip_state multiplier. The real guards are unchanged and still bind - pos_cap_pct 3%,
    // max_order_dollars, round risk, usable cash, and the composite ceiling added below.
    function effectiveClip(equity, laneName) {
      const s = st();
      const rt = s.runtime || {};
      const eq = Number.isFinite(Number(equity)) ? Number(equity)
        : (Number.isFinite(bal.cash) ? bal.cash : null);
      if (!(eq > 0)) return 0;
      const perLane = (rt.lane_order_pct && Number.isFinite(Number(rt.lane_order_pct[laneName])))
        ? Number(rt.lane_order_pct[laneName]) : null;
      const pct = perLane != null && perLane > 0 ? perLane
        : (Number(rt.order_pct_of_equity) > 0 ? Number(rt.order_pct_of_equity) : 0.05);
      const cs = s.clip_state || (s.clip_state = { base: 1, max: 1.5, ratchet_until: 0 });
      let mult = Number(cs.base);
      if (!Number.isFinite(mult) || mult <= 0) mult = 1;
      mult = Math.min(1.5, Math.max(0.5, mult));
      if (cs.ratchet_until && Date.now() < cs.ratchet_until) mult = Math.min(mult, 1);
      return eq * pct * mult;
    }

function pendingExposure() {
    return pendingEntries().reduce((a, o) => a + Math.max(0, o.qty - (o.filled || 0)) * o.price, 0);
  }

  function shardBalance(idx) {
    const b = (bal.breakdown || []).find((x) => x.exchange_index === idx);
    return b && Number.isFinite(b.balance) ? b.balance : 0;
  }

  // TOTAL CASH ACROSS EVERY SHARD (2026-12-05) - this is what was blocking LIVE from trading.
  // Sizing used to read `shardBalance(target) + shardBalance(0)`, so collateral sitting on any
  // OTHER shard was invisible and a target shard holding $2.24 with pending exposure computed
  // "$-0.10 usable" on an account that held $11.36 - every lane then refused with
  // "insufficient live cash for shard N" while the money sat one shard away. fundShard() below
  // already moves collateral, so the budget must be judged on the WHOLE account.
  // bal.breakdown is the REST shard map; when it is empty (no read in this process) fall back to
  // the cash anchor rather than reporting a phantom 0.
  function totalCashAcrossShards(fallbackCash) {
    const rows = bal.breakdown || [];
    if (!rows.length) return Number.isFinite(fallbackCash) ? Number(fallbackCash) : 0;
    let t = 0;
    for (const b of rows) if (Number.isFinite(b.balance)) t += Number(b.balance);
    return Number(t.toFixed(4));
  }

  // Kalshi collateral is per exchange shard. The shard the market lives on must hold the cost
  // before the order posts. 2026-11-05 FIX: the account had ~$4.29 stranded on shard 2 while
  // shard 0 (the elections engine's home) was dry — the old code could only push 0 -> N and
  // gave up when 0 was empty. Now the transfer SOURCES from the richest other shard, so
  // stranded collateral always flows toward wherever the engine actually trades.
  function richestOtherShard(exclude, needDollars) {
    let best = null, bestBal = 0;
    for (const b of (bal.breakdown || [])) {
      if (b.exchange_index === exclude) continue;
      if (Number.isFinite(b.balance) && b.balance > bestBal) { bestBal = b.balance; best = b.exchange_index; }
    }
    return best != null && bestBal >= Math.min(needDollars, 0.5) ? { idx: best, bal: bestBal } : null;
  }
  async function fundShard(target, dollarsNeeded) {
    if (shardBalance(target) >= dollarsNeeded) return { ok: true, moved: 0 };
    const short = Math.ceil((dollarsNeeded - shardBalance(target)) * 100) / 100;
    let srcIdx = 0;
    if (target === 0) {
      const alt = richestOtherShard(0, short);
      if (!alt) return { ok: false, reason: 'primary shard has $' + shardBalance(0).toFixed(2) + ', needs $' + dollarsNeeded.toFixed(2) + ', no funded shard to pull from' };
      srcIdx = alt.idx;
    } else if (shardBalance(0) < short) {
      const alt = richestOtherShard(target, short);
      if (!alt) {
        return { ok: false, reason: 'shard 0 has $' + shardBalance(0).toFixed(2) + ', needs $' + short.toFixed(2) + ' for shard ' + target + ', no other funded shard' };
      }
      srcIdx = alt.idx;
    }
    log('live_shard_transfer', { from: srcIdx, to: target, dollars: short });
    await kalshi.transferBetweenShards(short, srcIdx, target);
    // Transfers settle asynchronously. Poll the balance until the shard shows the money.
    for (let i = 0; i < 20; i++) {
      await new Promise((r) => setTimeout(r, 3000));
      await readBalance();
      if (shardBalance(target) >= dollarsNeeded) return { ok: true, moved: short };
    }
    return { ok: false, reason: 'transfer to shard ' + target + ' not settled after 60 seconds' };
  }

  // ---- order facts ---------------------------------------------------------------------------
  function orderFacts(o) {
    return {
      status: o.status,
      filled: num(o.fill_count_fp) ?? 0,
      remaining: num(o.remaining_count_fp) ?? 0,
      cost: (num(o.taker_fill_cost_dollars) ?? 0) + (num(o.maker_fill_cost_dollars) ?? 0),
      fees: (num(o.taker_fees_dollars) ?? 0) + (num(o.maker_fees_dollars) ?? 0),
    };
  }

  // The stream is the source. REST by id is only the fallback for an order the stream has not sent yet.
  async function currentOrder(rec) {
    const streamed = stream.orderById(rec.order_id);
    if (streamed) return orderFacts(streamed);
    const d = await kalshi.getOrder(rec.order_id, rec.exchange_index);
    return orderFacts((d && d.order) || d || {});
  }

  // Applies the cumulative fill state of an entry to the local position.
  async function syncEntry(rec, totalFilled, costDollars, feesDollars) {
    const prevFilled = rec.filled || 0;
    if (!(totalFilled > prevFilled)) return;
    const s = st();
    const costTotal = costDollars != null && costDollars > 0 ? costDollars : totalFilled * rec.price;
    const deltaQty = totalFilled - prevFilled;
    const deltaCost = Math.max(0, costTotal - (rec.cost_booked || 0));
    const deltaFees = Math.max(0, (feesDollars || 0) - (rec.fees_booked || 0));
    rec.filled = totalFilled;
    rec.cost_booked = costTotal;
    rec.fees_booked = feesDollars || 0;
    let pos = s.live.positions.find((p) => p.order_id === rec.order_id);
    // ONE POSITION PER MARKET, NOT PER ORDER (2026-12-09). THIS IS THE DOUBLE-CLOSE.
    // reconcilePositions() adopts any exchange position the engine does not already track, and it runs
    // on a 60s timer. When it fired BETWEEN the fill landing at Kalshi and this function creating the
    // position, it adopted one row (fair_at_entry:null) and then this code created a SECOND row keyed
    // by order_id. Both settled, so the LEDGER booked the same economic position twice - measured on
    // the live book as identical qty/price/exit/pnl pairs 20-120s apart, with the adopted copy always
    // carrying fair=null, and the tape printing the same LANE CLOSE twice. Only one order existed for
    // each of those tickers, which is what proves it was one position booked twice, not two trades.
    // An existing position for the same market+side IS this position: merge into it.
    if (!pos) {
      const sameMarket = s.live.positions.find(
        (p) => String(p.market_id) === String(rec.ticker) && String(p.side).toUpperCase() === String(rec.side).toUpperCase(),
      );
      if (sameMarket) {
        pos = sameMarket;
        pos.order_id = pos.order_id || rec.order_id;
        // The adopted row has no model inputs; give it the ones from the order that actually filled.
        if (pos.fair_at_entry == null && rec.meta && rec.meta.fair != null) pos.fair_at_entry = Number(Number(rec.meta.fair).toFixed(4));
        if (pos.edge_at_entry == null && rec.meta && rec.meta.edge != null) pos.edge_at_entry = Number(Number(rec.meta.edge).toFixed(4));
        if (pos.bid_at_entry == null && rec.meta) pos.bid_at_entry = rec.meta.bid_at_entry;
        if (pos.ask_at_entry == null && rec.meta) pos.ask_at_entry = rec.meta.ask_at_entry;
        if (pos.close_time == null && rec.meta) pos.close_time = rec.meta.close_time;
        if (pos.source === 'adopted') pos.source = 'live';
        log('position_merged', { ticker: rec.ticker, lane: rec.lane, order_id: rec.order_id, note: 'adopted row matched a real order - merged instead of double-booked' });
      }
    }
    if (!pos) {
      const entry = costTotal / totalFilled;
      // ENTRY AUDIT: a real fill cost of $0.47/contract appeared on an order
      // posted at $0.31 (cap 0.32). If the booked entry disagrees with the
      // posted limit price, dump the facts so the leaking path is caught.
      if (Math.abs(entry - rec.price) > 0.02) {
        log('live_entry_mismatch', {
          lane: rec.lane, ticker: rec.ticker, side: rec.side,
          posted_px: rec.price, filled_avg: Number(entry.toFixed(4)),
          totalFilled, costDollars: costDollars != null ? costDollars : null,
          order_id: rec.order_id,
        });
      }
      pos = {
        id: 'pos-' + String(rec.order_id).slice(0, 8),
        order_id: rec.order_id,
        market_id: rec.ticker,
        title: rec.meta.title,
        series: rec.meta.series,
        strategy: rec.lane,
        side: rec.side,
        fair_at_entry: rec.meta.fair != null ? Number(Number(rec.meta.fair).toFixed(4)) : null,
        edge_at_entry: rec.meta.edge != null ? Number(Number(rec.meta.edge).toFixed(4)) : null,
        sigma_per_sec: rec.meta.sigma,
        strike: rec.meta.strike,
        horizon: rec.meta.horizon,
        spot: rec.meta.spot_product || null,
        opened: rec.placed_at,
        close_time: rec.meta.close_time,
        source: 'live',
        host: kalshi.LIVE_BASE,
        bid_at_entry: rec.meta.bid_at_entry,
        ask_at_entry: rec.meta.ask_at_entry,
        entry_price: Number(entry.toFixed(4)),
        stop_loss: null, // OPERATOR LAW 2026-11-07 (OPERATOR_LAWS.md): fee-attached exits are FORBIDDEN. Vestigial field stays null on every lane.
        // TAKE PROFIT IS DEAD (operator order, 2026-11-03): no take_profit on
        // any position. A winner rides to settlement - no exit fee, full
        // $1.00 payout. The certainty lane has no stop either: one contract,
        // and the whole thesis is that the outcome is already decided.
        take_profit: null,
        mark: Number(entry.toFixed(4)),
        qty: 0,
        cost: 0,
        fees: 0,
        exit_inflight: false,
      };
      s.live.positions.push(pos);
      log('live_fill', { lane: rec.lane, ticker: rec.ticker, side: rec.side, qty: deltaQty, entry: pos.entry_price, order_id: rec.order_id });
      broadcast('strategy', rec.lane + ' filled ' + rec.side + ' ' + rec.ticker + ' ' + deltaQty + '@' + pos.entry_price);
      Promise.resolve(persistPosition(pos)).catch(() => {});
    }
    if (pos && pos.source === 'adopted') {
      // THE ADOPTED ROW ALREADY CARRIES THE EXCHANGE'S OWN QUANTITY, so adding deltaQty again would
      // double the position. Adopt the order's identity and the model inputs, but leave qty/cost alone
      // - they are already the truth, and the cash for them was spent by the exchange, not booked here.
      pos.order_id = pos.order_id || rec.order_id;
      if (pos.fair_at_entry == null && rec.meta && rec.meta.fair != null) pos.fair_at_entry = Number(Number(rec.meta.fair).toFixed(4));
      if (pos.edge_at_entry == null && rec.meta && rec.meta.edge != null) pos.edge_at_entry = Number(Number(rec.meta.edge).toFixed(4));
      if (pos.bid_at_entry == null && rec.meta) pos.bid_at_entry = rec.meta.bid_at_entry;
      if (pos.ask_at_entry == null && rec.meta) pos.ask_at_entry = rec.meta.ask_at_entry;
      if (pos.close_time == null && rec.meta) pos.close_time = rec.meta.close_time;
      pos.source = 'live';
      log('position_reconciled', { ticker: rec.ticker, lane: rec.lane, order_id: rec.order_id, qty: pos.qty, note: 'fill matched the adopted row: quantity already the exchange truth, not added again' });
      save();
      return;
    }
    pos.qty = Number((pos.qty + deltaQty).toFixed(2));
    pos.cost = Number((pos.cost + deltaCost).toFixed(4));
    pos.fees = Number(((pos.fees || 0) + deltaFees).toFixed(4));
    // CASH LEDGER: the entry fill's dollars left the account HERE - book the
    // delta locally instead of triggering a REST balance read.
    ledgerEvent(-(deltaCost + deltaFees), 'entry_fill:' + rec.ticker);
    save();
  }

   // ---- entries -------------------------------------------------------------------------------
   // BALANCE SELF-AWARE ENTRY GATE (2026-12-01, operator order):
   // This function is called by EVERY lane in LIVE mode (certainty, eth_updown, all_no_markets, etc).
   // It is SELF-AWARE of balance: it checks usableCash() EVERY entry and sizes the order based on:
   //   1. Real-time balance from ledger or latest REST read
   //   2. Current pending exposure from orders in-flight
   //   3. Shard allocation if multi-account
   //   4. Per-position and per-order caps
   //   5. Effective clip (dynamic budget)
   // This means if balance drops (from fills/losses), the NEXT entry gets smaller automatically.
   // No entry ever proceeds without real-time awareness of available cash.
   // ---- entries -------------------------------------------------------------------------------
   // ---- OPERATOR CERTAINTY TRADE (2026-12-06) --------------------------------------------------
  // ONE real-money buy, hard-capped, for the "most certain win on Kalshi" experiment. It
  // deliberately does NOT run openEntry's signal gates (edge law, price band, hold rule,
  // min_edge): those exist to stop the STRATEGIES taking bad bets, and by construction they refuse
  // a 0.99 near-lock (edge 0 < min_edge) - which is exactly the trade being asked for. Everything
  // about not losing money by accident still applies: the order goes through kalshi.placeOrderV2
  // (pacer + 429 breaker + single-writer), the price must be a LIVE ask from the exchange, qty is
  // floor(dollars/ask) with cost re-checked against anchored cash, the shard is funded first, the
  // fills are booked through syncEntry so the ledger and settlement path treat it like any lane,
  // and the dollar cap is a CONSTANT here - never accepted from the request body.
  const OPERATOR_MAX_DOLLARS = 5;
  const OPERATOR_MAX_PCT = 0.25;
  async function operatorEntry(req) {
    const ticker = String((req && req.ticker) || '').trim().toUpperCase();
    const side = String((req && req.side) || '').toUpperCase();
    const dollars = Number(req && req.dollars);
    const note = String((req && req.note) || 'operator certainty').slice(0, 120);
    if (!/^[A-Z0-9._-]{4,80}$/.test(ticker)) return { ok: false, error: 'bad ticker' };
    if (side !== 'YES' && side !== 'NO') return { ok: false, error: 'bad side' };
    if (!Number.isFinite(dollars) || dollars <= 0 || dollars > OPERATOR_MAX_DOLLARS) {
      return { ok: false, error: 'dollars must be >0 and <= $' + OPERATOR_MAX_DOLLARS };
    }
    const cash = totalCashAcrossShards(bal.cash);
    if (!(cash > 0)) return { ok: false, error: 'no anchored cash - fail-closed' };
    if (dollars > cash * OPERATOR_MAX_PCT) {
      return { ok: false, error: '$' + dollars + ' exceeds ' + Math.round(OPERATOR_MAX_PCT * 100) + '% of cash $' + cash.toFixed(2) };
    }
    const gq = await kalshi.get('/markets/' + encodeURIComponent(ticker), { ttlMs: 0 });
    const m = (gq && gq.data && gq.data.market) || null;
    if (!m) return { ok: false, error: 'market not found: ' + ticker };
    const askPx = num(side === 'YES' ? m.yes_ask_dollars : m.no_ask_dollars);
    if (!(askPx > 0 && askPx < 1)) return { ok: false, error: 'no live ' + side + ' ask (got ' + askPx + ')' };
    const qty = Math.floor((dollars + 1e-9) / askPx);
    if (qty < 1) return { ok: false, error: '$' + dollars + ' cannot buy one contract at $' + askPx };
    const cost = Number((qty * askPx).toFixed(2));
    if (cost > cash) return { ok: false, error: 'cost $' + cost + ' exceeds cash $' + cash.toFixed(2) };
    const target = Number.isInteger(m.exchange_index) ? m.exchange_index : -1;
    const funded = await fundShard(target, cost);
    if (!funded.ok) return { ok: false, error: 'shard funding: ' + funded.reason };
    const body = {
      ticker,
      client_order_id: crypto.randomUUID(),
      exchange_index: target,
      side: side === 'YES' ? 'bid' : 'ask',
      count: qty.toFixed(2),
      price: (side === 'YES' ? askPx : Number((1 - askPx).toFixed(2))).toFixed(2),
      time_in_force: 'immediate_or_cancel',
      post_only: false,
      self_trade_prevention_type: 'taker_at_cross',
      subaccount: 0,
    };
    let resp = null;
    try { resp = await kalshi.placeOrderV2(body); }
    catch (e) {
      const msg = String(e.message || e).slice(0, 200);
      log('operator_order_rejected', { ticker, side, askPx, qty, error: msg });
      return { ok: false, error: 'order rejected: ' + msg };
    }
    if (!resp || !resp.order_id) return { ok: false, error: 'no order_id returned' };
    const rec = {
      kind: 'entry', status: 'resting', lane: 'operator_certainty', ticker, side, exchange_index: target,
      order_id: resp.order_id, client_order_id: body.client_order_id,
      price: askPx, qty, filled: 0, cost_booked: 0, fees_booked: 0,
      placed_at: isoNow(), ttl_ms: 60000,
      meta: {
        title: m.title, series: m.series_ticker || '', fair: askPx, edge: 0,
        close_time: m.close_time, horizon: 'operator', note,
        bid_at_entry: num(side === 'YES' ? m.yes_bid_dollars : m.no_bid_dollars), ask_at_entry: askPx,
        strike: num(m.floor_strike),
      },
    };
    let facts = null;
    for (let i = 0; i < 12; i++) {
      await new Promise((r) => setTimeout(r, 500));
      try { const d = await kalshi.getOrder(resp.order_id, target); facts = orderFacts((d && d.order) || d || {}); } catch (e) { }
      if (facts && facts.filled >= qty) break;
    }
    if (facts && facts.filled > 0) await syncEntry(rec, facts.filled, facts.cost, facts.fees);
    log('operator_certainty_trade', {
      ticker, side, askPx, qty, cost, order_id: resp.order_id,
      filled: facts ? facts.filled : 0, filled_cost: facts ? facts.cost : 0, note,
    });
    return {
      ok: true, order_id: resp.order_id, ticker, side, qty, price: askPx, cost_expect: cost,
      filled: facts ? facts.filled : 0, filled_cost: facts ? facts.cost : 0,
      close_time: m.close_time, title: m.title, target_shard: target, note,
    };
  }

  async function openEntry(lane, q, side, price, fair, edge, sigma, opts) {
    // DOUBLE-FILL GUARD (2026-11-10): KXXRP15M-26OCT310215-15 filled twice 35ms
    // apart on Oct 31 (two all_no entry paths - scanner pass + brain pass - both
    // passed their per-pass busy checks before either position landed in the
    // book; both legs then lost). openEntry is the single chokepoint for every
    // real order: a market already held (any lane - one economic position per
    // market) or with an entry still in flight is refused here, synchronously,
    // before any await can open the race window again. The 30s self-clear keeps
    // a wedged marker from blocking a market forever.
    const _dupTicker = q && q.ticker;
    // A LAWFUL REFUSAL MUST RELEASE THE MARKER (2026-12-01). The marker's job is
    // to stop two openEntry calls racing onto the same market; it is NOT a 30s
    // penalty box. It used to stay set after every refusal, so a lane whose entry
    // was refused by the price wall / hour law / cash gate could not even look at
    // another market for 30 seconds - eth_1h_updown burned 1,067 "in-flight"
    // refusals and btc_1h_updown 185, which was 63% of the whole log buffer and
    // blinded the tape. releaseDup() runs on every refusal that happens before an
    // order can possibly post; once we reach the async posting section the 30s
    // timer stays in charge.
    let dupReleased = false;
    const releaseDup = () => {
      if (!_dupTicker || dupReleased) return;
      dupReleased = true;
      try { LIVE_ENTRY_INFLIGHT.delete(_dupTicker); } catch (e) { }
    };
    // In-flight refusals are the guard WORKING, not an anomaly: log the first one
    // per ticker per minute instead of one every tick.
    if (_dupTicker) {
      if (LIVE_ENTRY_INFLIGHT.has(_dupTicker)) {
        const now = Date.now();
        if (!LIVE_DUP_LOG_AT.has(_dupTicker) || now - LIVE_DUP_LOG_AT.get(_dupTicker) > 60000) {
          LIVE_DUP_LOG_AT.set(_dupTicker, now);
          log('double_entry_refused', { ticker: _dupTicker, lane: lane && lane.name, phase: 'in-flight' });
        }
        return null;
      }
      const _held = ((st().live && st().live.positions) || []).some(p => p.market_id === _dupTicker && p.qty > 0);
      // A RESTING MAKER ORDER IS A POSITION IN WAITING (2026-12-09). THIS IS WHERE THE DUPLICATES CAME FROM.
      // The in-flight marker above is a 30-SECOND TIMER, and this book posts post-only maker orders that
      // routinely rest unfilled. A fresh position is pushed with qty:0 and only reaches qty>0 when a fill
      // lands, so while an order is resting there is NO position row and NO marker after 30s - nothing
      // stopped the lane from entering the SAME market again. Measured on the live tape: identical
      // 1-contract entries 20-60s apart on the same ticker, the second always carrying fair:0.5/edge:0
      // (no model inputs), and the same LANE CLOSE printed twice because two position rows settled
      // together. It inflated exposure, double-counted the loss, and ate the cluster cap so the good
      // lanes stopped trading. An unfilled entry order for this ticker now blocks a second entry exactly
      // like a filled position does.
      const _resting = ((st().live && st().live.orders) || []).some((o) => {
        if (!o || o.kind !== 'entry') return false;
        if (String(o.ticker || o.market_id || '') !== _dupTicker) return false;
        return o.status === 'resting' || o.status === 'pending' || o.status === 'cancelling';
      });
      if (_held || _resting) {
        log('double_entry_refused', { ticker: _dupTicker, lane: lane && lane.name, phase: _resting ? 'order-resting' : 'already-held' });
        return null;
      }
      LIVE_ENTRY_INFLIGHT.add(_dupTicker);
      setTimeout(() => { try { LIVE_ENTRY_INFLIGHT.delete(_dupTicker); } catch (e) { } }, 30000);
    }
    // THE MARKER IS RELEASED ON ANY PRE-POST EXIT (2026-12-01). `posted` flips
    // true the moment Kalshi returns an order_id; every path that returns before
    // that (hold rule, price range, edge law, hour law, cash, sizing, funding,
    // a rejected order) frees the market immediately so the lane can look at the
    // NEXT candidate on the same tick instead of serving a 30s penalty.
    let posted = false;
    try {
    // OPERATOR RULE (2026-11-06): markets are unrestricted; a TRADE must close
    // within 30 days of opening. Entries whose market closes further out are refused.
    const hold = holdRule.entryAllowed(q && q.close_time, Date.now());
    if (!hold.ok) {
      log('trade_hold_refused', { ticker: q && q.ticker, closes: q && q.close_time, lane: lane && lane.name, reason: hold.reason });
      return null;
    }
    // EDGE TRUTH: some callers (deep-value pass) used to pass edge=null, so the
    // tape printed edge=0 on real orders. Derive it instead of lying.
    if (edge == null && fair != null) edge = Number((fair - Number(price)).toFixed(4));
    const s = st();
    const ls = laneState(lane.name);
    // SHADOW 2.0 (2026-11-08): when a systemic gate refuses an order, the
    // WOULD-BE order is paper-traded into the calibration ledger and settled
    // against the real result for free - evidence flows from every refusal.
    const shadowThis = () => {
      try {
        if (!deps.shadowOpen) return;
        deps.shadowOpen({
          ticker: q.ticker, strategy: lane && lane.name, side: side || 'NO',
          claimed: fair, price,
          sigma: sigma != null ? sigma : null,
          tau: q.close_time ? Math.max(0, (new Date(q.close_time).getTime() - Date.now()) / 1000) : null,
          strike: q.strike != null ? q.strike : null,
          spot: deps.spotPrice ? deps.spotPrice(lane && lane.spot) : null,
        });
      } catch (e) { }
    };
    // NO HOUR BLOCKING (OPERATOR LAW 2026-12-08). This used to REFUSE every entry in a "blocked" UTC
    // hour. It cannot any more - the hour is priced in the sizing block instead (hour_law.js). The
    // check stays only as a tripwire: hourBlocked() is law-bound to return null, and if it ever
    // returns a list again a law violation is logged rather than obeyed.
    if (deps.hourBlocked && deps.hourBlocked()) {
      log('hour_law_violation_ignored', { lane: lane.name, ticker: q.ticker, hour: new Date().getUTCHours(), note: 'entry NOT refused: hour blocking is forbidden by OPERATOR LAW 2026-12-08' });
    }
    // TRANSMISSION GATE (operator order 2026-11-08): live order transmission
    // to Kalshi is OFF. The decision pipeline stays fully warm - every entry
    // the engine would have transmitted is booked as a SHADOW. The wire stays
    // cut until the operator flips it via
    // POST /api/ops/transmission {"enabled":true,"confirm":"TRANSMISSION"}.
    if (global.__KAI_TRANSMISSION_OFF) {
      shadowThis();
      ls.skips++;
      ls.last_skip = 'transmission OFF (operator): shadowed instead';
      log('transmission_shadow', { lane: lane.name, ticker: q.ticker, side, price, fair, edge });
      return null;
    }
    // ALPHA GATE (2026-11-06): the right to trade real money is earned from
    // measured outcomes, not asserted by config. Refuted lanes are blocked;
    // unproven lanes are clamped to 1 contract until their record earns more.
    if (alphaGate) {
      const av = alphaGate(lane && lane.name);
      if (av && av.allowed === false) {
        ls.skips++; ls.last_skip = 'alpha gate: ' + av.verdict + ' - ' + av.reason;
        log('alpha_gate_refused', { lane: lane.name, ticker: q.ticker, verdict: av.verdict, reason: av.reason });
        // SHADOW THE REFUSAL (operator order 2026-11-10 "spank"): a refused
        // entry is FREE evidence - the shadow grid keeps learning while the
        // gate holds the line. Without this, a refuted lane goes silent and
        // can never re-earn its right to trade.
        if (shadowOpen) shadowOpen({ ticker: q.ticker, side: side || 'NO', strategy: lane && lane.name, claimed: fair, price: price });
        return null;
      }
      if (av && av.max_qty != null) {
        opts = Object.assign({}, opts, { maxQty: Math.min((opts && opts.maxQty) || av.max_qty, av.max_qty) });
      }
      // RETURN THEM TO WIN BIG (OPERATOR LAW 2026-12-08). alpha_max_qty sat in state.json read by
      // NOTHING, so a lane the gate allowed with no ceiling of its own (a DISCHARGED ward lane, a
      // proven lane) still fell through to whatever the round-risk maths said - usually 1 contract.
      // A healed lane that cannot size up was killed slowly, so the ceiling is now live.
      if (av && av.max_qty == null) {
        const amq = Number((st() && st().alpha_max_qty));
        if (Number.isFinite(amq) && amq > 0) {
          opts = Object.assign({}, opts, { maxQty: Math.min((opts && opts.maxQty) || amq, amq) });
        }
      }
      // REHAB DNA (2026-11-10): a lane on probation trades only inside its measured DNA -
      // edge bar AND price band. The treatment IS the DNA.
      // SWITCHABLE (2026-12-03): runtime.rehab_dna_enforce=false lets the lane trade on its
      // ordinary gates while out-of-DNA candidates are still SHADOWED, so the next DNA
      // generation keeps being mined from real refusals. Without this, a lane whose DNA was
      // mined months ago on a different tune sits frozen at e.g. 'edge >= 0.2' forever.
      if (av && av.dna && st().runtime && st().runtime.rehab_dna_enforce !== false) {
        const d = av.dna;
        const p = Number(price);
        const edgeOk = edge != null && Number(edge) >= d.edge_bar;
        const priceOk = Number.isFinite(p) && p >= d.price_min && p <= d.price_max;
        // SIDE-AWARE DNA (2026-12-07). A DNA of (edge bar, price band) cannot separate a winning NO
        // from a losing YES at the SAME price - and for hyperliquid_updown those are opposite by a
        // wide margin at 0.60-0.75 (NO +16.4c/80% win, YES -63.7c/0% win on live money). The band is
        // only tradeable if the DNA can name the side; without this the retrofit is refused by the
        // very YES tickets that make the band negative. Omitted side = both sides, as before.
        const sideOk = !d.side || String(side || 'NO').toUpperCase() === String(d.side).toUpperCase();
        if (!edgeOk || !priceOk || !sideOk) {
          ls.skips++; ls.last_skip = 'rehab DNA: ' + (side || '?') + ' edge ' + (edge != null ? Number(edge).toFixed(3) : '?') + ' price ' + (Number.isFinite(p) ? p.toFixed(2) : '?') + ' outside edge>=' + d.edge_bar + ' price[' + d.price_min + ',' + d.price_max + ']' + (d.side ? ' side=' + d.side : '');
          log('rehab_bar_refused', { lane: lane.name, ticker: q.ticker, side, edge: edge, price: p, dna: d });
          // SHADOW THE DNA REFUSAL (operator order 2026-11-10): out-of-DNA
          // candidates are the evidence the NEXT DNA generation mines.
          if (shadowOpen) shadowOpen({ ticker: q.ticker, side: side || 'NO', strategy: lane && lane.name, claimed: fair, price: p });
          // REHAB DNA GATE REMOVED (2026-12-09): never block - shadow only, trade on.
        }
      }
    }
    // FEED GATE (2026-11-06): a stale spot feed turns every fair value into
    // fiction - the certainty thesis specifically (settlement is priced from
    // live ticks). No fresh tick, no trade.
    // 3s -> 8s (2026-12-07): the 3s bar was tighter than the spot watchdog's own refill cycle
    // (15s on a 5s tick), so a flapping Coinbase socket blocked every lane while the feed was being
    // repaired. The watchdog now backfills at 2.5s, and 8s still refuses a genuinely dead feed -
    // 8s of drift moves fair value by ~0.05% on these horizons, far below the entry edge.
    if (spotAgeMs && lane && lane.spot) {
      const age = spotAgeMs(lane.spot);
      if (age != null && age > 8000) {
        ls.skips++; ls.last_skip = 'spot feed stale ' + Math.round(age / 1000) + 's (' + lane.spot + ')';
        log('spot_stale_refused', { lane: lane.name, ticker: q.ticker, asset: lane.spot, age_ms: age });
        return null;
      }
    }
    if (pendingEntries().some((o) => o.lane === lane.name && o.ticker === q.ticker)) {
      ls.skips++; ls.last_skip = 'entry already resting for this lane';
      return null;
    }
    // CROSS-LANE ANTI-STACK (2026-11-04, operator order): at most 2 positions in
    // the same market across ALL lanes, resting orders included. The night's
    // disaster was four lanes each buying the same market independently.
    const stackCount = s.live.positions.filter((p) => p.market_id === q.ticker).length
      + pendingEntries().filter((o) => o.ticker === q.ticker).length;
    if (stackCount >= 2) {
      ls.skips++; ls.last_skip = 'anti-stack: market already at 2 positions';
      return null;
    }
    // MARKET LIFETIME CAP = 2 (2026-12-08, measured). Settled book split by how many times the same
    // market was traded: single entry n=358 EV +4.1c (+$14.80); twice n=10 EV +14.4c; THREE TIMES
    // n=6, EV -43.7c, 0 WINS, -$2.62. Above two entries a market is not a new opportunity, it is the
    // engine arguing with a market that already answered. Doubles stay allowed (they measured fine);
    // the third is refused here, where the anti-stack above cannot see it (that one only counts OPEN
    // positions, so a close-then-re-enter cycle sails straight past it).
    const lifeCount = (s.live.closed || []).filter((t) => t.market_id === q.ticker).length;
    if (lifeCount >= 2) {
      ls.skips++; ls.last_skip = 'market lifetime cap: already traded ' + lifeCount + 'x (3rd entry measured -43.7c, 0/6)';
      return null;
    }
    // NO RE-ENTRY AFTER A SETTLED LOSS (2026-12-10, measured). The settled book split 2nd
    // entries on the same market+side by how the FIRST entry ended:
    //     after a WIN : n=103  100.0% win  +$71.12   <- pressing a thesis that is paying
    //     after a LOSS: n=108    5.6% win  -$43.28   <- arguing with a market that answered
    // The lifetime cap only refuses the THIRD entry, so this book settled the same NO rung
    // TWICE for a full loss 10 seconds apart (KXBTCD-T46499.99, 04:01/04:03Z, -$1.62 x2)
    // before anything fired. A prior WIN keeps the market open; a prior LOSS closes it.
    // Pre-registered: gateadj no-reentry-after-loss-2026-12-10.
    // NO RE-ENTRY AFTER A SETTLED LOSS (2026-12-10, measured). The settled book split 2nd
    // entries on the same market+side by how the FIRST entry ended:
    //     after a WIN : n=103  100.0% win  +$71.12   <- pressing a thesis that is paying
    //     after a LOSS: n=108    5.6% win  -$43.28   <- arguing with a market that answered
    // The lifetime cap only refuses the THIRD entry, so this book settled the same NO rung
    // TWICE for a full loss 10 seconds apart (KXBTCD-T46499.99, 04:01/04:03Z, -$1.62 x2)
    // before anything fired. A prior WIN keeps the market open; a prior LOSS closes it.
    // Pre-registered: gateadj no-reentry-after-loss-2026-12-10.
    // MEMORY HOLE FIX (2026-12-11): the lookup now reads state.live.closed AND
    // state.live.recent_closed - bookClosedTrade dup-refuses rows inside its 20-min window
    // (measured: memory held 2 of 14 chase losses on KXXRPD-26DEC1107), so a gate that read
    // only closed was blind to exactly the rows a chase generates.
    const closedAll = (s.live.closed || []).concat(s.live.recent_closed || []);
    const settledHere = closedAll.some((t) => t.market_id === q.ticker);
    const lostHere = closedAll.some((t) =>
      t.market_id === q.ticker &&
      String(t.side || '').toUpperCase() === String(side || '').toUpperCase() &&
      Number(t.pnl) <= 0);
    if (lostHere) {
      ls.skips++;
      ls.last_skip = 'market already settled a LOSS on ' + String(side).toUpperCase() + ' here: re-entry-after-loss is 6/108, -$43.28 (measured 2026-12-10)';
      return null;
    }
    // FILL-BLINDNESS GUARD (2026-12-11, measured). THIS engine placed 154 entry orders on ONE
    // market (KXXRPD-26DEC1117-T0.7199) at its 60s cooldown, and 96 on KXETHD-26DEC1117-T1379.99:
    // an order filled on the exchange, the fill was not yet synced into state.live.positions, so
    // the engine believed the market was unheld and re-entered every cooldown. The stacked qty-1
    // fills then settled 12-15x per market (the KXXRPD-T0.79/0.78 family: -$5.25, -$7.67, -$6.76
    // ... +$8.52 on the winners - each row a REAL contract the engine did not know it owned).
    // BLIND WINDOW HARDENED (2026-12-11): rec.filled does NOT update on done orders when the
    // fill stream misses (which is the very scenario this guard exists for), so a done entry
    // order now counts as unsettled business for 10 MINUTES regardless of its filled field -
    // the measured chase cadence was ~60-120s per order. A settled trade of the market lifts
    // the window (the re-entry gates above then govern). Pre-registered:
    // gateadj fill-blindness-guard-2026-12-11 / memory-closed-holes-2026-12-11.
    const blindOrders = (s.live.orders || []).filter((o) => o && o.kind === 'entry' &&
      String(o.ticker || o.market_id) === String(q.ticker) &&
      (o.status === 'resting' || o.status === 'pending' || o.status === 'cancelling' ||
        (o.status === 'done' && (!settledHere) &&
          (Date.now() - new Date(o.placed_at || o.at || 0).getTime()) < 10 * 60 * 1000)));
    if (blindOrders.length > 0 && !settledHere) {
      ls.skips++;
      ls.last_skip = 'fill-blindness guard: ' + blindOrders.length + ' unsettled entry order(s) on ' + q.ticker + ' (a fill may exist this engine has not synced - the 154-order chase measured 2026-12-11)';
      return null;
    }
    // CLUSTER CAP (2026-11-04, operator order): correlated same-round entries
    // die together (evidence: four stop-losses in one :15 round). At most 2
    // live positions share an expiration.
    // RELEASED TO A KNOB (2026-12-03, operator: "release the gate and let live trade now").
    // The hard 2 was the last thing refusing entries after every price gate came off, and it
    // refused them at the moment the book had money and signal. It is now runtime.cluster_cap
    // (default 2 = the old behaviour). NOTE, plainly: this is the one cap whose reason was
    // CORRELATION, not price - raising it means several rungs can settle together. The cash cap
    // and the 0.15-0.99 corridor still bound the damage, but this is the knob that turns one bad
    // print into several. Set it back to 2 and the old law is exactly restored.
    if (q.close_time) {
      const capN = Number((s.runtime && s.runtime.cluster_cap) || 2);
      const sameRound = s.live.positions.filter((p) => p.close_time && Math.abs(new Date(p.close_time) - new Date(q.close_time)) < 1000).length;
      if (sameRound >= capN) {
        ls.skips++; ls.last_skip = 'cluster cap: round already at ' + capN + ' positions';
        return null;
      }
    }
    // Kalshi tapered_deci_cent ticks: 0.01 steps are valid in every price range.
    const px = Number(f2(price));
    if (!(px >= 0.01 && px <= 0.99)) {
      ls.skips++; ls.last_skip = 'price outside 0.01-0.99: ' + px;
      return null;
    }
    // EDGE LAW (2026-12-01): THE PRICE WALL, live money path. Kai-Mirror's settled
    // book (1,435 trades) shows 1,037 trades bought below 0.50 made +$30.84 while
    // 398 at/above 0.50 lost $100.43; the LIVE ledger's own 0.60-0.70 cells won
    // 17.8% against a 67% breakeven. No lane buys above 0.49 or below 0.15 any
    // more, certainty included. Enforced HERE, before sizing, so neither a config
    // nor a caller can route a rich contract onto the wire.
    const lawV = EDGE_LAW.check(lane && lane.name, side, px);
    if (!lawV.ok) {
      ls.skips++; ls.last_skip = lawV.reason;
      log('edge_law_refused', {
        lane: lane && lane.name, ticker: q.ticker, side, price: px, reason: lawV.reason,
        break_even_wr: lawV.band ? Number((EDGE_LAW.breakeven(px) * 100).toFixed(1)) : null,
      });
      return null;
    }
    // CLAIMED-EDGE CEILING REMOVED (2026-12-10) - the model's most confident calls were its worst,
    // but the tail still had positive EV. No more edge caps.
    // LIVE settled, by claimed edge at entry:
    //     edge <8c    n=116  EV +8.4c   +$9.77   (63% win)
    //     edge 8-12c  n= 79  EV +6.5c   +$5.13
    //     edge 12-18c n= 96  EV +6.1c   +$5.81
    //     edge 18c+   n= 82  EV -4.1c   -$3.33   (49% win)  <- the tail LOSES
    // server.js had MAX_CLAIMED_EDGE = 0.15 but it was never enforced on this live entry path.
    // The ceiling is now removed - let the tail run and be measured.
    // CLAIMED_EDGE_CAP = 0.18;
    // NO HOUR BLOCKING (OPERATOR LAW 2026-12-08). The lane-scoped hour law used to refuse an entry
    // here. The clock is now a PRICE: the hour's measured expectancy shrinks the order below, on its
    // own settled rows, and NEVER closes the hour. hourBlockedFor() is law-bound to return false.
    if (EDGE_LAW.hourBlockedFor(lane && lane.name, new Date().getUTCHours())) {
      log('hour_law_violation_ignored', { lane: lane && lane.name, hour: new Date().getUTCHours(), note: 'lane hour mask was set - entry NOT refused' });
    }
    // ---- INTELLIGENT STAKING (2026-12-01, ported from the DRY book) ------------
    // Price-driven sizing (qty = budget / price) hands the MOST contracts to the
    // CHEAPEST ticket - which is also the largest possible loss. The DRY tape showed
    // exactly that: NO at 0.44 got 56 contracts and lost -$24.64 while a 0.66 winner
    // made $8. Size now comes from a RISK budget scaled by EDGE, and no more than
    // round_risk_pct of the account may settle in one round. This is a CLAMP ONLY:
    // it can shrink an order, never add one, so the $0.50 hard cap, the position cap
    // and shard funding all still govern exactly as before.
    function riskStakeQty(price, edge, close_time, equityCash) {
      const rt = st().runtime || {};
      const rpx = Number(price);
      if (!(rpx > 0)) return 0;
      const equity = Math.max(1, Number(equityCash) || 1);
      const perTradePct = Number(rt.risk_pct_per_trade) > 0 ? Number(rt.risk_pct_per_trade) : 0.02;
      const roundPct = Number(rt.round_risk_pct) > 0 ? Number(rt.round_risk_pct) : 0.10;
      const refEdge = Number(rt.conviction_ref_edge) > 0 ? Number(rt.conviction_ref_edge) : 0.06;
      const convMax = Number(rt.conviction_max) > 0 ? Number(rt.conviction_max) : 3;
      const maxContracts = Math.max(1, Number(rt.max_contracts) || 50);
      const e = Number.isFinite(Number(edge)) ? Math.max(0, Number(edge)) : 0;
      const conv = Math.min(convMax, Math.max(0.25, e / refEdge));
      // HARD BALANCE CEILING (2026-12-07, operator: "max Bal usage thing 10%, lower that to max 7%").
      // Conviction used to MULTIPLY the risk budget (conv up to 4x), so a 10% base could spend up to
      // 40% of equity and only the round cap stopped it - the "10%" was a base, never a ceiling. The
      // operator asked for a MAX of 7% of balance, so perTradePct is now the ceiling itself:
      // conviction may shrink the stake below it (conv < 1) but can never push past it.
      const perTradeDollars = equity * perTradePct * Math.min(1, conv);
      const openPos = (st().live && st().live.positions) || [];
      const roundRisk = openPos
        .filter(p => close_time && p.close_time === close_time)
        .reduce((a, p) => a + (Number(p.cost) || 0), 0);
      const roundRoom = Math.max(0, equity * roundPct - roundRisk);
      const budget = Math.min(perTradeDollars, roundRoom);
      return Math.min(Math.floor(budget / rpx), maxContracts);
    }
    // CERTAINTY ORDER CAP - PERCENT OF BANKROLL (2026-12-05). Same shape as the DRY book's
    // certaintyOrderCap(): order_pct of equity per order, a max_order_pct ceiling, and a
    // min_order_dollars floor so a $0.99 near-certain contract can still fit one ticket.
    // Every knob is config-driven (runtime.certainty); the defaults preserve the old intent.
    function certaintyOrderCap(equityCash) {
      const rt = (st().runtime && st().runtime.certainty) || {};
      const eq = Math.max(1, Number(equityCash) || 1);
      const pct = Number(rt.order_pct) > 0 ? Number(rt.order_pct) : 0.025;
      const maxPct = Number(rt.max_order_pct) > 0 ? Number(rt.max_order_pct) : 0.05;
      const floorDollars = Number.isFinite(Number(rt.min_order_dollars)) ? Math.max(0, Number(rt.min_order_dollars)) : 1.05;
      return Number(Math.max(0.01, Math.min(eq * maxPct, Math.max(floorDollars, eq * pct))).toFixed(2));
    }
    const uc = usableCash();
    if (!uc || !(uc.cash > 0)) {
      ls.skips++; ls.last_skip = 'live cash unavailable: ' + (bal.error || 'no balance read yet');
      return null;
    }
    const target = Number.isInteger(q.exchange_index) ? q.exchange_index : 0;
    // TOTAL-ACCOUNT USABLE (2026-12-05, the LIVE tradeability fix). Was: shardBalance(target) +
    // shardBalance(0) - pending - buffer, which ignored collateral on every other shard and went
    // NEGATIVE on a funded account ("$-0.10 usable" against $11.36 of cash), refusing every entry.
    // fundShard(target, cost) moves the money, so gate on all shards and let the transfer happen.
    const totalShardCash = totalCashAcrossShards(uc.cash);
    const otherShards = Math.max(0, Number((totalShardCash - shardBalance(target)).toFixed(4)));
    const usable = totalShardCash - pendingExposure() - CASH_BUFFER;
    // POSITION CAP: no single entry may risk more than max_position_pct of
    // cash (default 25%). Evidence: a clip-scaled $11.55 entry on a $24
    // account (47%) - the heat gates only count OPEN positions, so the first
    // entry after a win could bet anything. This bounds it, always.
    // POSITION CAP = a percentage of EQUITY (2026-12-07, operator choice: 3%).
    // The old line was dead arithmetic: min(0.50, max(0.5, cash * pct)) evaluates to exactly $0.50
    // for any equity, so every order on the book was pinned at $0.50 (1.8% of a $27.9 account) no
    // matter what risk the operator approved. Now: pos_cap_pct of equity (default 3%), floored at
    // $0.50 so one contract always fits, and still ceiled by max_position_pct of cash.
    // PER-LANE KELLY CAP (2026-12-09). A flat pos_cap_pct starves the winner and over-bets the
    // losers: at 0.03 it gave btc_1h_updown (19.2% Kelly, t=2.40, n=157) the SAME one contract as
    // hyperliquid_updown (-10.1% Kelly, t=-0.95). The cap is now read per lane from
    // runtime.lane_pos_cap_pct, falling back to the global pos_cap_pct for every lane that has not
    // earned its own. Negative-Kelly lanes therefore stay at the global 0.03 = one contract, which is
    // also the evidence size OPERATOR_LAWS 2026-12-08 requires - no lane is killed, it is just not
    // funded. See config.json _lane_pos_cap_pct_comment for the measured half-Kelly table.
    const lanePosPct = Number(((st().runtime && st().runtime.lane_pos_cap_pct) || {})[lane && lane.name]);
    const posPct = lanePosPct > 0 ? lanePosPct
      : (Number(st().runtime && st().runtime.pos_cap_pct) > 0 ? Number(st().runtime.pos_cap_pct) : 0.03);
    const posCeil = Math.max(0.50, uc.cash * ((st().runtime && st().runtime.max_position_pct) || 0.25));
    const posCap = Math.min(posCeil, Math.max(0.50, Number((uc.cash * posPct).toFixed(2))));
    // ABSOLUTE ORDER CAP: a stale cash figure must NEVER produce a big bet.
    // This is what makes the stale-cash fallback safe.
    const hardCap = (st().runtime && st().runtime.max_order_dollars) || 0.50;
    // CERTAINTY CAPITAL ALLOCATION (2026-12-05). config.json has carried
    // runtime.certainty.{order_pct,max_order_pct} since 2026-11-27, but THIS engine never read
    // them: certainty/sniper/lottery were sized by the generic clip and then flattened by the
    // absolute hard cap, so the strongest lane stayed rationed to one contract exactly as DRY was
    // before that book made the switch to a percentage of bankroll. The extremes family now sizes
    // as a fraction of the live bankroll - and the guards are unchanged and still binding: usable
    // cash, the position cap and max_order_dollars can all shrink it further, never enlarge it.
    const isCertExtreme = !!(lane && (lane.name === 'certainty' || lane.name === 'sniper' || lane.name === 'lottery'));
    const certCap = isCertExtreme ? certaintyOrderCap(uc.cash) : null;
    // HARD COMPOSITE SIZE CEILING (2026-12-08). Every sizing stage multiplies - the clip x the
    // lane override x the learner boost - and nothing capped the PRODUCT. On the sibling lineage
    // that produced an 8-contract $4.00 entry and a 4-contract $2.68 entry on the SAME
    // KXBTCD-26DEC0821 ladder; both settled at 0 and took -$6.68 (21% of cash) in one print.
    // This ceiling is applied last, after every other adjustment, so no combination of multipliers
    // can commit more than max_order_pct_of_cash of cash to one position. It cannot grow an order.
    // COMPOSITE CEILING, PER LANE (2026-12-09). The global 6% ceiling is a backstop for lanes with
    // no measured edge of their own, but it must not silently cap a lane whose OWN half-Kelly says
    // more - otherwise raising lane_pos_cap_pct does nothing and the winner stays at 1 contract.
    // The ceiling is now max(global, this lane's own cap): a lane can never exceed its Kelly budget,
    // and a lane with no Kelly budget still gets the global backstop.
    const orderPctCapCfg = Math.max(
      Number((st().runtime || {}).max_order_pct_of_cash) || 0,
      lanePosPct > 0 ? lanePosPct : 0,
    );
    const orderPctCap = orderPctCapCfg > 0 ? uc.cash * orderPctCapCfg : Infinity;
    const budget = Math.min(isCertExtreme ? certCap : effectiveClip(uc.cash, lane && lane.name), usable, posCap, hardCap, orderPctCap);
    // PRICE-AWARE CLIP: the clip is a DOLLAR budget sized for normal prices
    // (~25c+). At 5c a dollar budget buys hundreds of lottery tickets and one
    // wrong model call wipes the whole clip (evidence: -$16 settled on a 0.05
    // entry). Cap contracts as if the clip were spent at a 25c reference.
    const qtyCap = Math.max(1, Math.ceil(effectiveClip(uc.cash, lane && lane.name) / 0.25));
    let qty = Math.min(Math.floor(budget / px), qtyCap);
    if (opts && opts.maxQty) qty = Math.min(qty, Math.max(1, Math.floor(opts.maxQty)));
    // LAW QTY CAP (2026-12-01): a lane that loses to SIZE gets a ceiling no caller
    // can override - certainty is capped at 2 (its 5+ contract tickets cost
    // -$53.82 while the same lane made +$13.09 at 4 or fewer).
    const lawQtyCap = EDGE_LAW.qtyCapFor(lane && lane.name);
    if (lawQtyCap != null && qty > lawQtyCap) {
      log('edge_law_qty_capped', { lane: lane && lane.name, ticker: q.ticker, wanted: qty, capped: lawQtyCap });
      qty = lawQtyCap;
    }
    // LANE EDGE GOVERNOR (2026-12-08, from size_law.js). The book was spreading its stake evenly
    // across nine lanes while seven could not pay their own cost per contract: on the settled ledger
    // btc_1h_updown + eth_updown carried the profit and the rest netted negative. Size now flows to
    // the lanes that PROVED they pay and everything else trades at one-contract evidence size.
    // CLAMP ONLY: it can shrink an order, never add one, and never blocks a lane - a lane at size 1
    // is still trading and still earning the evidence that can promote it. See size_law.js for the
    // measured table and thresholds.
    const laneWeight = SIZE_LAW.laneWeightFor(lane && lane.name, (st().runtime || {}).lane_ev_weights);
    // LIVE TIER OVERRIDE (2026-12-11): when the server wires a live-recomputed tier table,
    // it replaces the frozen 12-09 snapshot so size tracks the ledger, not the snapshot date.
    // The static table remains the fallback (and what the tests assert on).
    const liveWeight = deps.sizeWeightFor ? deps.sizeWeightFor(lane && lane.name) : null;
    const tierWeight = Number.isFinite(Number(liveWeight)) && liveWeight != null ? Number(liveWeight) : laneWeight;
    const finalLaneWeight = Math.min(1, Math.max(SIZE_LAW.W_UNPROVEN, tierWeight
      * (deps.recencyWeightFor ? deps.recencyWeightFor(lane && lane.name) : 1)
      * (deps.bookRecencyWeight ? deps.bookRecencyWeight() : 1)));
    if (finalLaneWeight < 1 && qty > 1) {
      const governed = SIZE_LAW.applyWeight(qty, finalLaneWeight);
      if (governed < qty) {
        log('lane_edge_governor', { lane: lane && lane.name, ticker: q.ticker, wanted: qty, allowed: governed, weight: finalLaneWeight, tier: tierWeight, recency: deps.recencyWeightFor ? deps.recencyWeightFor(lane && lane.name) : 1, price: px });
        qty = governed;
      }
    }
    // HOUR EDGE GOVERNOR (OPERATOR LAW 2026-12-08, from hour_law.js). "There is no such thing as
    // hour blocking, we cure it with smarter to overcome any hour issue." The hour of entry is
    // measured on its own settled rows - and on its own lane|hour rows when those have the evidence -
    // and a toxic hour trades at 40% size instead of being switched off. CLAMP ONLY: it can shrink an
    // order, never add one, and never returns zero, so the hour keeps trading at a one-contract
    // minimum and keeps buying the rows that can restore its weight. See hour_law.js for thresholds.
    const utcHour = new Date().getUTCHours();
    if (deps.hourWeightFor) {
      try {
        const hourWeight = Number(deps.hourWeightFor(lane && lane.name, utcHour));
        if (Number.isFinite(hourWeight) && hourWeight < 1 && qty > 1) {
          const pruned = SIZE_LAW.applyWeight(qty, hourWeight);
          if (pruned < qty) {
            log('hour_edge_governor', { lane: lane && lane.name, ticker: q.ticker, hour: utcHour, wanted: qty, allowed: pruned, weight: hourWeight, price: px });
            qty = pruned;
          }
        }
      } catch (e) {
        try { log('hour_governor_failed', { lane: lane && lane.name, err: String(e && e.message || e) }); } catch (e2) { }
      }
    }
    // DRAWDOWN BRAKE (2026-12-09, from drawdown_brake.js). Kelly sizing is growth-optimal only while
    // the edge estimate holds; the real danger is a cluster of losses arriving while staked large.
    // The book has already lived one: 47% peak-to-trough at the current per-lane sizing, which is
    // exactly the $41 -> $32 the operator watched. A brake halves the stake once the book is 10%
    // below its high-water mark (a quarter at 25%) and restores it automatically on recovery.
    // PROVEN, NOT ASSUMED - sandbox run 7, 521 settled rows, sequential compounding:
    //     no brake            $9.05 final  47.1% max drawdown
    //     flat 0.75x size     $5.59 final  37.6% max drawdown
    //     brake at 10%        $8.36 final  31.7% max drawdown
    // The brake beats a plain deleverage on BOTH axes, which is the only thing that makes it a brake
    // rather than a disguised size cut. CLAMP ONLY: it shrinks, never adds, never zeroes a lane - a
    // lane at one contract is still trading and still buying the evidence that can restore its size.
    const S = st();
    // SEED FIRST, then ratchet up only. Without the seed the very first call has no peak to compare
    // against and would never establish one, leaving the brake dormant forever.
    const ddHadPeak = Number(S.dd_peak) > 0;
    if (!ddHadPeak && Number(uc.cash) > 0) { S.dd_peak = Number(uc.cash); save(); }   // seed it, and persist it
    const ddPeak = Number(S.dd_peak) > 0 ? Number(S.dd_peak) : 0;
    const brakeMult = DD_BRAKE.brakeFor(uc.cash, ddPeak);
    if (Number(uc.cash) > ddPeak) { S.dd_peak = Number(uc.cash); save(); }   // ratchet UP only, and persist it
    if (brakeMult < 1 && qty > 1) {
      const braked = DD_BRAKE.applyBrake(qty, brakeMult);
      if (braked < qty) {
        log('drawdown_brake', {
          lane: lane && lane.name, ticker: q.ticker, cash: uc.cash, peak: ddPeak,
          dd_pct: ddPeak > 0 ? +(((ddPeak - Number(uc.cash)) / ddPeak) * 100).toFixed(1) : 0,
          mult: brakeMult, wanted: qty, allowed: braked,
        });
        qty = braked;
      }
    }
    // BALANCE SELF-AWARENESS (2026-12-01): every entry is sized from real-time cash,
    // pending exposure and shard state, and the result is recorded so the sizing is
    // auditable. NOTE: this block must stay AFTER `qty` exists - referencing `qty`
    // before its `let` throws a TDZ ReferenceError and would have broken every entry.
    if (qty >= 1) {
      log('live_entry_balance_self_aware', {
        lane: (lane ? lane.name : '?'), ticker: q.ticker, side, price_px: px,
        balance_total: uc.cash, source: uc.source, stale_ms: uc.anchor_age_ms,
        shard_index: target, shard_cash: shardBalance(target), movable: otherShards,
        total_shard_cash: totalShardCash,
        pending_exposure: pendingExposure(), usable: usable,
        pos_cap: posCap, hard_cap: hardCap, order_pct_cap: orderPctCap, budget: budget,
        effective_clip: effectiveClip(uc.cash, lane && lane.name), lane_weight: laneWeight, final_qty: qty,
        dd_peak: ddPeak, brake_mult: brakeMult,
      });
    }
    // TINY-ACCOUNT MINIMUM (2026-12-03, operator: "adjust live to trade with the tiny
    // amount"). qty = floor(budget / px) returns ZERO for any contract priced above the
    // per-trade budget, and the exchange minimum is ONE contract. On the $9.94 live book
    // with a 5% stake ($0.50) that made every price above ~50c unbuyable BY ARITHMETIC -
    // the certainty lane (0.85-0.95 entries) could never trade at all, no matter what its
    // signal said. That is not risk discipline, it is a rounding artefact.
    // Rule: take exactly ONE contract when the cash can cover it AND the notional stays
    // inside runtime.tiny_max_pct of equity (default 12%). The exception is bounded, it is
    // logged like every other sizing decision, and it stops mattering once the account is
    // large enough for floor(budget/px) to reach 1 on its own.
    if (!(qty >= 1) && px > 0) {
      const eq = Math.max(0.01, Number(uc.cash) || 0);
      const tinyPct = Number((st().runtime && st().runtime.tiny_max_pct) || 0.12);
      if (px <= usable && px <= eq * tinyPct) {
        qty = 1;
        log('live_min_one_contract', {
          lane: lane && lane.name, ticker: q.ticker, side, price_px: px,
          equity: Number(eq.toFixed(2)), pct_of_equity: Number((px / eq).toFixed(3)),
          tiny_max_pct: tinyPct, budget: Number(budget.toFixed(4)),
        });
      }
    }
    if (!(qty >= 1)) {
      ls.skips++; ls.last_skip = 'insufficient live cash for shard ' + target + ' ($' + usable.toFixed(2) + ' usable, 1 contract = $' + px.toFixed(2) + ')';
      return null;
    }
    // RISK CLAMP (2026-12-01): shrink to the risk budget, never grow, never block.
    const riskQty = riskStakeQty(px, edge, q.close_time, uc.cash);
    if (riskQty >= 1 && qty > riskQty) {
      log('staking_capped', { lane: lane.name, ticker: q.ticker, asked: qty, allowed: riskQty, edge, price: px });
      qty = riskQty;
    }
    const cost = Number((qty * px).toFixed(2));
    const funded = await fundShard(target, cost);
    if (!funded.ok) {
      ls.skips++; ls.last_skip = 'shard funding: ' + funded.reason;
      log('live_shard_funding_failed', { lane: lane.name, ticker: q.ticker, target, cost, reason: funded.reason });
      return null;
    }
    const yesPrice = side === 'YES' ? px : Number((1 - px).toFixed(2));
    // TAKER MODE (certainty lane): near expiry a maker order may never fill,
    // and if it fills in the final seconds you have paid 95c for a coin flip.
    // The certainty lane pays the ASK and takes liquidity: post_only off,
    // immediate_or_cancel so the remainder dies instead of resting.
    const taker = !!(opts && opts.taker);
    // POST-ONLY CROSS: PRICED, NOT GUESSED (2026-12-05 guard, hardened 2026-12-10).
    // Kalshi rejects a post-only order that would take liquidity - measured: repeated
    // "HTTP 400 invalid_order :: post only cross" because the guard checked the quote
    // we HELD, but the book moved before Kalshi validated it. A NO buy at px IS a sell
    // of YES at (1-px), so it may rest only while px < no_ask; a YES buy only while
    // px < yes_ask. One rule for both sides: the price must stay INSIDE the spread.
    // Instead of trusting the stale quote, REFRESH the market right here and price the
    // maker order one tick inside the CURRENT ask. That either rests (win) or the cap
    // has been crossed (bail). The retry loop below is the backstop for the last race.
    let firstPx = px;
    if (!taker) {
      try {
        const freshForGuard = await kalshi.get('/markets/' + encodeURIComponent(q.ticker), { ttlMs: 0 });
        const fmg = freshForGuard && freshForGuard.data && freshForGuard.data.market;
        const askNow = fmg ? (side === 'YES' ? Number(fmg.yes_ask_dollars) : Number(fmg.no_ask_dollars)) : NaN;
        const staleAsk = Number(side === 'YES' ? q.yes_ask : q.no_ask);
        const askValid = Number.isFinite(askNow) && askNow > 0;
        const askUsed = askValid ? askNow : staleAsk;
        if (Number.isFinite(askUsed) && !(px < askUsed)) {
          // Would cross the CURRENT ask. Price one tick inside it - a guaranteed rest -
          // unless the band cap (max_price) forbids it, in which case the signal is dead.
          const inside = Math.max(0.01, Number((askUsed - 0.01).toFixed(2)));
          log('live_maker_requote', { lane: lane.name, ticker: q.ticker, side, from: px, to: inside, why: 'guard: px would cross fresh ask ' + askUsed + (askValid ? '' : ' (stale fallback)') });
          if (inside < px) firstPx = inside;   // only ever move inward (better price)
          else {
            ls.skips++; ls.last_skip = 'maker ' + px.toFixed(2) + ' crosses the ' + side + ' ask ' + askUsed.toFixed(2) + ' and nothing to give inside (post-only)';
            log('live_maker_would_cross', {
              lane: lane.name, ticker: q.ticker, side, price_px: px,
              ask: askUsed, bid: side === 'YES' ? (fmg ? Number(fmg.yes_bid_dollars) : q.yes_bid) : (fmg ? Number(fmg.no_bid_dollars) : q.no_bid),
            });
            return null;
          }
        }
      } catch (eGuard) { /* fresh quote failed - fall back to the stale-quote guard below */ }
    }
    const body = {
      ticker: q.ticker,
      client_order_id: crypto.randomUUID(),
      // Per Kalshi docs (batch-cancel auto-route note): market_ticker +
      // exchange_index routes to the right shard; -1 = auto-route. The
      // market's own exchange_index from the quote is authoritative.
      exchange_index: Number.isInteger(q.exchange_index) ? q.exchange_index : -1,
      side: side === 'YES' ? 'bid' : 'ask',
      count: qty.toFixed(2),
      price: yesPrice.toFixed(2),
      time_in_force: taker ? 'immediate_or_cancel' : 'good_till_canceled',
      post_only: !taker,
      self_trade_prevention_type: 'taker_at_cross',
      subaccount: 0,
    };
    let resp;
    // POST-ONLY CROSS: REPRICE, DO NOT BURN THE SIGNAL (2026-12-07). Every one of the 35 rejections in
    // a recent window was "invalid_order :: post only cross" - the guard above checked the quote we
    // HELD, but the book moved before Kalshi validated it. That is not a bad signal, it is a race, and
    // throwing the candidate away lost 35 would-be entries. One retry, one tick inside, same order.
    // 2026-12-10 HARDENING: the old single 1-cent reprice (px-0.01) STILL crossed when the market
    // moved >1c between quote and submit (measured: repeated post-only cross on fast movers). The
    // retry now REFRESHES the market and prices one tick inside the CURRENT ask - a price that
    // definitively rests - and re-checks the max_price band so a requote can never cross the cap.
    // If the refreshed ask has run so far that ask-0.01 crosses the cap, the signal is dead: bail.
    let sendPx = firstPx;
    for (let attempt = 0; ; attempt++) {
      // FRESH client_order_id ON EVERY ATTEMPT (2026-12-07). Reusing it made the retry a duplicate:
      // Kalshi answered HTTP 409 and the candidate died anyway. Also note px is CONST (it is the
      // sizing price) - the executed price is sendPx, and assigning px threw "Assignment to constant
      // variable" AFTER the order had already been accepted, which orphaned a live order.
      body.client_order_id = crypto.randomUUID();
      body.price = (side === 'YES' ? sendPx : Number((1 - sendPx).toFixed(2))).toFixed(2);
      try {
        resp = await kalshi.placeOrderV2(body);
        break;
      } catch (e) {
        const msg = String(e.message || e).slice(0, 300);
        if (!taker && attempt === 0 && /post only cross/i.test(msg)) {
          // REFRESH THE QUOTE, go one tick inside the CURRENT ask for our side. That price
          // either rests (win) or the band cap has been crossed (bail) - either way the
          // stale-px guess is gone.
          try {
            const fresh = await kalshi.get('/markets/' + encodeURIComponent(q.ticker), { ttlMs: 0 });
            const fm = fresh && fresh.data && fresh.data.market;
            const askNow = fm ? (side === 'YES' ? Number(fm.yes_ask_dollars) : Number(fm.no_ask_dollars)) : NaN;
            // A post-only order rests only while its price is INSIDE the side's ask.
            // One tick under the fresh ask is a guaranteed rest. If the fresh ask came
            // back ABOVE our original px, px itself now rests - retry at px, best price.
            const next = (Number.isFinite(askNow) && askNow > 0.02)
              ? (askNow > px ? px : Math.max(0.01, Number((askNow - 0.01).toFixed(2))))
              : null;
            log('live_maker_requote', { lane: lane.name, ticker: q.ticker, side, from: sendPx, to: next, why: 'post only cross - refreshed ask ' + (Number.isFinite(askNow) ? askNow : '?') });
            if (next != null && next >= 0.01) { sendPx = next; continue; }
            /* no usable price left - the signal is dead, fall through to the rejection */
          } catch (e2) { /* requote failed - fall through to the rejection */ }
        }
        ls.skips++; ls.last_skip = 'order rejected by Kalshi: ' + msg.slice(0, 160);
        log('live_order_rejected', { lane: lane.name, ticker: q.ticker, side, price: px, qty, error: msg, attempts: attempt + 1 });
        return null;
      }
    }
    if (!resp || !resp.order_id) {
      ls.skips++; ls.last_skip = 'Kalshi returned no order_id';
      log('live_order_rejected', { lane: lane.name, ticker: q.ticker, side, price: px, qty, error: 'no order_id in response' });
      return null;
    }
    posted = true;   // an order now exists at Kalshi; the 30s timer owns the marker
    const rec = {
      kind: 'entry', status: 'resting', lane: lane.name, ticker: q.ticker, side, exchange_index: target,
      order_id: resp.order_id, client_order_id: body.client_order_id,
      price: sendPx, qty, filled: 0, cost_booked: 0, fees_booked: 0,
      placed_at: isoNow(), ttl_ms: entryTtlFor(lane),
      meta: {
        title: q.title, series: q.series, close_time: q.close_time, horizon: lane.horizon,
        strike: q.strike, fair, edge, sigma,
        spot_product: lane.spot || null,
        bid_at_entry: side === 'YES' ? q.yes_bid : q.no_bid,
        ask_at_entry: side === 'YES' ? q.yes_ask : q.no_ask,
      },
    };
    orders().push(rec);
    ls.entries++;
    ls.heartbeat = isoNow();
    ls.last_series = q.series;
    log('live_order_placed', { lane: lane.name, ticker: q.ticker, side, price: sendPx, qty, shard: target, order_id: rec.order_id, post_only: !taker, taker, stale_cash: !!(uc && uc.stale) });
    broadcast('strategy', lane.name + ' order ' + side + ' ' + q.ticker + ' ' + qty + '@' + px);
    save();
    const immediate = num(resp.fill_count) || 0;
    if (immediate > 0) await syncEntry(rec, immediate, null, null);
    return rec;
    } finally {
      // Any exit before `posted` is a lawful refusal: hand the market back.
      if (!posted) releaseDup();
    }
  }

  // Resting entries: follow the stream, cancel after the TTL, and keep watching a cancel until
  // Kalshi confirms it so a fill that raced the cancel is still booked.
  async function reconcile() {
    // SOUR ORDER GUARD (2026-12-10): a resting maker order is a promise to buy at
    // the bid. If the model's fair value dropped below the order price while the
    // order rested, filling it would be a probable loss. Re-evaluate every resting
    // order, but CANCEL AT MOST ONE per tick — the WORST sour order (most negative
    // edge). The rest are left to expire on their own TTL. This costs at most one
    // cancel API call per reconcile tick instead of N, so the rate-limited signed
    // bucket is never drained by the guard.
    let worstSour = null;
    for (const rec of pendingEntries()) {
      if (rec.status !== 'resting' || !deps.recomputeFair || !rec.meta || !rec.meta.strike) continue;
      const fairNow = deps.recomputeFair(rec.meta);
      if (fairNow == null) continue;
      const side = String(rec.side || 'NO').toUpperCase();
      const fairSide = side === 'YES' ? (1 - fairNow) : fairNow;
      const edge = Number((fairSide - rec.price).toFixed(4));
      if (edge <= 0 && (!worstSour || edge < worstSour.edge)) {
        worstSour = { rec, edge, fairSide };
      }
    }
    if (worstSour) {
      try {
        await kalshi.cancelOrderV2(worstSour.rec.order_id, worstSour.rec.ticker);
        worstSour.rec.status = 'cancelling';
        worstSour.rec.cancel_sent_at = Date.now();
        worstSour.rec.sour_cancel = true;   // deliberate kill - excluded from unfilled shadows
        log('sour_order_cancelled', {
          lane: worstSour.rec.lane, ticker: worstSour.rec.ticker, side: worstSour.rec.side,
          order_price: worstSour.rec.price, fair_at_entry: worstSour.rec.meta.fair,
          fair_now: worstSour.fairSide, edge: worstSour.edge,
          reason: 'worst sour order cancelled - others left to expire on TTL',
        });
      } catch (e) {
        log('sour_order_cancel_error', { order_id: worstSour.rec.order_id, error: String(e.message || e).slice(0, 240) });
      }
    }
    // SHADOW UNFILLED ENTRIES (2026-12-12, gateadj unfilled-shadow-2026-12-12; operator-approved
    // recommendation #3). Measured since the picker redo: 49 orders, 31% fill rate - the
    // high-edge favorites rested at the bid and expired while the market ran away, and nothing
    // recorded what those orders would have paid. Every expired-unfilled entry now becomes a
    // shadow at the price we were willing to pay; the settled rows price the fill-rate gap in
    // cents and grade the taker-mode decision with real evidence instead of guesses.
    const shadowUnfilled = (rec) => {
      try {
        if (!deps.shadowOpen || !rec || rec.kind !== 'entry' || Number(rec.filled) > 0 || rec.sour_cancel) return;   // sour_cancel: deliberate kill, not a fill-rate loss
        const close = rec.meta && rec.meta.close_time ? new Date(rec.meta.close_time).getTime() : null;
        if (close != null && close - Date.now() < 30 * 1000) return;   // market gone: nothing left to settle
        deps.shadowOpen({
          ticker: rec.ticker, strategy: rec.lane + '_unfilled_sh', side: rec.side || 'NO',
          claimed: rec.meta && rec.meta.fair != null ? rec.meta.fair : null,
          price: rec.price,
          sigma: rec.meta ? rec.meta.sigma : null,
          tau: close != null ? Math.max(0, (close - Date.now()) / 1000) : null,
          strike: rec.meta ? rec.meta.strike : null,
          spot: (deps.spotPrice && rec.meta && rec.meta.spot_product) ? deps.spotPrice(rec.meta.spot_product) : null,
        });
      } catch (e) { /* a shadow must never block the order lifecycle */ }
    };
    for (const rec of pendingEntries()) {
      try {
        const o = await currentOrder(rec);
        await syncEntry(rec, o.filled, o.cost, o.fees);
        const ageMs = Date.now() - Date.parse(rec.placed_at);
        if (rec.status === 'cancelling') {
          const sinceCancel = Date.now() - (rec.cancel_sent_at || 0);
          if (isCancelled(o.status) || o.status === 'executed' || sinceCancel > CANCEL_SETTLE_MS) {
            rec.status = 'done';
            rec.final_status = o.status || 'cancel_unconfirmed';
            log('live_order_done', { lane: rec.lane, ticker: rec.ticker, order_id: rec.order_id, filled: rec.filled, status: rec.final_status });
            shadowUnfilled(rec);
          }
        } else if (isCancelled(o.status) || o.status === 'executed' || o.remaining <= 0) {
          rec.status = 'done';
          rec.final_status = o.status || 'filled';
          log('live_order_done', { lane: rec.lane, ticker: rec.ticker, order_id: rec.order_id, filled: rec.filled, status: rec.final_status });
          shadowUnfilled(rec);
        } else if (ageMs > rec.ttl_ms) {
          await kalshi.cancelOrderV2(rec.order_id, rec.ticker);
          rec.status = 'cancelling';
          rec.cancel_sent_at = Date.now();
          log('live_order_cancel_sent', { lane: rec.lane, ticker: rec.ticker, order_id: rec.order_id, filled: rec.filled });
        }
      } catch (e) {
        log('live_order_sync_error', { order_id: rec.order_id, error: String(e.message || e).slice(0, 240) });
      }
    }
    save();
  }

  // ---- exits ---------------------------------------------------------------------------------
  async function exitPosition(pos, bid, reason) {
    // OPERATOR LAW 2026-11-07 (OPERATOR_LAWS.md): the ONLY real-money exit
    // chokepoint. Any fee-attached exit reason (stop_loss / take_profit /
    // trail_stop or anything like them) throws HERE, no matter who calls.
    if (global.OPERATOR_LAW) global.OPERATOR_LAW.assertNoFeeExit(reason);
    // TRANSMISSION GATE (2026-11-08): with the wire cut there are no live
    // positions to exit (positions only exist after real fills). Defensive.
    if (global.__KAI_TRANSMISSION_OFF) {
      log('live_exit_blocked_transmission', { strategy: pos.strategy, market: pos.market_id, reason });
      return null;
    }
    if (pos.exit_inflight || !(pos.qty > 0)) return null;
    if (pos.exit_next_at && Date.now() < pos.exit_next_at) return null;
    if (bid == null || !(bid > 0 && bid < 1)) return null;
    const isYes = pos.side === 'YES';
    const yesPrice = isYes ? bid : 1 - bid;
    if (yesPrice < 0.01 || yesPrice > 0.99) return null;
    pos.exit_inflight = true;
    pos.exit_next_at = Date.now() + EXIT_RETRY_MS;
    try {
      const body = {
        ticker: pos.market_id,
        client_order_id: crypto.randomUUID(),
        side: isYes ? 'ask' : 'bid',
        count: Number(pos.qty).toFixed(2),
        price: f2(yesPrice),
        time_in_force: 'immediate_or_cancel',
        self_trade_prevention_type: 'taker_at_cross',
        subaccount: 0,
      };
      const resp = await kalshi.placeOrderV2(body);
      const filled = Math.min(num(resp && resp.fill_count) ?? 0, pos.qty);
      const avg = num(resp && resp.average_fill_price);
      const fee = num(resp && resp.average_fee_paid) ?? 0;
      log('live_exit_order', { strategy: pos.strategy, market: pos.market_id, side: pos.side, reason, bid, qty: pos.qty, filled, avg, order_id: resp && resp.order_id });
      if (filled > 0) bookExit(pos, filled, avg != null ? (isYes ? avg : 1 - avg) : bid, fee, reason);
      return { filled };
    } catch (e) {
      log('live_exit_error', { strategy: pos.strategy, market: pos.market_id, reason, error: String(e.message || e).slice(0, 300) });
      return null;
    } finally {
      pos.exit_inflight = false;
    }
  }

  return {
    start,
    onStream,
    snapshot,
    kalshiView,
    // Cash surface: the LEDGER is the number (anchor + booked events). A
    // direct REST/WS figure only surfaces before the first anchor exists.
    cash: () => { const lc = ledgerCash(); return lc != null ? lc : bal.cash; },
    // THE 429 STARVATION FIX: the server asks for cash it can actually trust,
    // with its age attached, instead of a number that may be null (starved)
    // or silently stale.
    usableCash,
    cashAgeMs: () => (bal.cash_at ? Date.now() - bal.cash_at : null),
    cashError: () => bal.error,
    // OPERATOR OVERRIDE (2026-11-05): when the LIVE key is rate-throttled or
    // the fetch layer is in a transient flap wave, a known-good account balance
    // can be seeded manually. Sizing is still clamped to ORDER_MAX_DOLLARS per
    // order and max_qty per lane, so a conservative seed (e.g. $35 against a
    // $36.49 account) cannot produce an oversized bet. A seeded value does NOT
    // disable the normal balance poller; the next successful read replaces it.
    seedCash: (dollars) => {
      const d = Number(dollars);
      if (!Number.isFinite(d) || d < 0) return { ok: false, error: 'bad dollars' };
      bal.cash = d;
      bal.cash_at = Date.now();
      bal.source = 'operator_seed';
      bal.error = null;
      reanchorCash(d, 'operator_seed');
      scheduleBalance();
      return { ok: true, cash: d, source: 'operator_seed' };
    },
    pendingExposure,
    // Display-safe validator gate: schedules at most one read, only when the
    // ledger needs re-anchoring, always through the negative cache. Safe to
    // call from any read path - it can never await or storm.
    refreshIfStale: async () => { if (cashLedger.anchorCash == null || Date.now() - cashLedger.anchorAt > LEDGER_ANCHOR_REFRESH_MS) scheduleBalance(); },
    refreshSnapshot: readBalance,
    // Operator certainty trade (real money, hard-capped). See operatorEntry above.
    operatorEntry: (req) => operatorEntry(req),
    balanceSource: () => bal.source || null,
    // CASH LEDGER surface: what the engine believes, how it knows, and when
    // the next REST validation may fire. All memory - zero network.
    cashReport: () => ({
      ledger_cash: ledgerCash(),
      anchor_source: cashLedger.anchorSource,
      anchor_age_ms: cashLedger.anchorCash != null ? Date.now() - cashLedger.anchorAt : null,
      events: cashLedger.events.length,
      last_events: cashLedger.events.slice(-5),
      divergence: cashLedger.divergence,
      divergence_age_ms: cashLedger.divergenceAt ? Date.now() - cashLedger.divergenceAt : null,
      direct_cash: bal.cash,
      direct_source: bal.source || null,
      direct_age_ms: bal.cash_at ? Date.now() - bal.cash_at : null,
      error: bal.error,
      next_attempt_in_ms: (bal.not_before || 0) > Date.now() ? bal.not_before - Date.now() : null,
      attempts_last_hour: bal.attempts.length,
    }),
    // Money events booked OUTSIDE the engine (exit fills, settlements) apply here.
    ledgerEvent,
    // Operator escape hatch: ONE forced read bypassing the negative cache
    // exactly once (still single-flight). For "I know Kalshi is healthy,
    // anchor it NOW" moments.
    syncNow: async () => { bal.not_before = 0; return readBalance(); },
    // Shard cash map + ops transfer. Fresh-process REST probes to the portfolio
    // endpoints get tarpitted after rate-limit storms; the server's warm pool
    // does not. Ops transfers run through THIS process.
    shards: () => (bal.breakdown || []).map((x) => ({ exchange_index: x.exchange_index, balance: num(x.balance) })),
    // from: optional source shard (default 0). Needed for PULL-BACK consolidation
    // (e.g. stranded crypto-shard cash -> shard 0 where the elections engine trades).
    transferToShard: async (target, dollars, from) => {
      const src = Number.isInteger(from) ? from : 0;
      const response = await kalshi.transferBetweenShards(dollars, src, target);
      await readBalance();
      return { response, from: src, to: target, shards: (bal.breakdown || []).map((x) => ({ exchange_index: x.exchange_index, balance: num(x.balance) })) };
    },
    openEntry,
    reconcile,
    exitPosition,
  };
}

module.exports = { create };
