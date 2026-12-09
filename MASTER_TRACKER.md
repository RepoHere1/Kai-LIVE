## 2026-12-09 20:15Z — THE TRADING KEY IS DEAD. THIS BOOK COULD READ BUT COULD NOT PLACE AN ORDER.

Found while investigating the operator's report: *"my phone got a slew of win notif and tape here knows
nothing of it."*

**The measurement.** Every key on the account was probed with a signed `GET /portfolio/balance`
(read-only; nothing placed):

| key id | pem | result |
|---|---|---|
| `dc817127` (**the configured TRADING key**) | all six RSA files on disk | **HTTP 401 `details: "NOT_FOUND"`** |
| `KEY3 2869328b` | `D:\kalshi_new3.pem` | **HTTP 200** balance 3749 |
| `KEY4 64696ff2` | `D:\kalshi_new4.pem` | HTTP 429 (rate-limited = signature ACCEPTED) |
| `KEY5 0f925f65` | `D:\kalshi_new5.pem` | HTTP 429 (signature ACCEPTED) |

`dc817127` fails with **every** pem on disk — `kalshi_prod_key_2.pem`, `prod_key_1`, `live_key`,
`api_key`, `tap_key`, `demo_key`. It is not a file/id mismatch. **The key does not exist at Kalshi.**

**Why it hid.** The book boots with `USE_READ_KEY=1`, so its **reads** are signed by KEY3 (alive), and
every balance read succeeds. **Orders, however, always sign with the TRADING key** — so the book
looked healthy: fresh cash, fresh heartbeats, lane decisions, local `entry_fill:` ledger debits. It
was simply incapable of placing an order. That is exactly the observed shape: the tape goes quiet
while the phone keeps winning, because the winning was happening on the OTHER machine.

**Do not trust `entry_fill:` as proof of a fill.** The cash ledger books the debit when the engine
sends, not when Kalshi accepts.

**What was changed in `D:\master.env`** (backup `D:\master.env.bak-20261209`):
- `KALSHI_LIVE_KEY_SLOT` **disabled**. It was set to `4`, which rotates the TRADING key onto a spare;
  a duplicate boot had already shown this mints a broken trading key.
- `USE_READ_KEY=1` / `KALSHI_USE_READ_KEY=1` **restored**. Reads genuinely need KEY3; turning this off
  would point reads at the dead `dc817127` and fail-close the whole book.
- A UTF-8 BOM that a PowerShell `Set-Content -Encoding utf8` had added was stripped (it corrupts the
  first key name at parse time).

**RESOLVED — the dead key was only half of it. THE BOOK COULD NOT PLACE AN ORDER AT ALL, and two code
bugs were why.** The tape was quiet because this book never traded, while `balanceDirect()` kept
reading cash, so nothing looked wrong.

- **BUG 1 — the key slot rotated the WRONG ACCOUNT OBJECT.** `accounts.dry` and `accounts.live` are
  both initialised from the same env value, but the slot rotation replaced **only `accounts.live`**.
  `get()` calls `raw('dry', ...)`, and `readAcctFor()` returns `null` for any `acctName !== 'live'` —
  so every general signed call resolved to `accounts.dry`, still holding the old key. **Measured in
  ONE process with one key and one pem:** `balanceDirect()` (hardcodes `accounts.live`) → HTTP 200,
  `get('/portfolio/balance')` → HTTP 401. The slot is now applied to both.
- **BUG 2 — the spare-key builder accepted a bodyless PEM.** Same hollow-PEM flaw as `keyFromSlot`:
  `if (!pem)` is true for the bare 27-char header `-----BEGIN PRIVATE KEY-----`, so the
  `_PRIVATE_KEY_PATH` file was never read and every spare was registered with a pem that cannot sign.
  Now uses `isUsablePem()`.

**The fix that restored trading:** the operator's survivors are exactly the keys we hold pems for —
`KEY3 2869328b`, `KEY4 64696ff2`, `KEY5 0f925f65`, `New2 51bcf00e` (dry) and `5dd1a149` (demo). With
`KALSHI_LIVE_KEY_SLOT=3` and both code bugs fixed, read-only GETs return:
`balanceDirect() → OK balance 4249` and `get('/portfolio/balance') → OK balance=4249`. Both signed
paths authenticate. **The operator deliberately deleted `dc817127` after it was found dead.**

---


## 2026-12-06 07:22Z — every operator certainty trade now requires the agent's approval (operator: "I want you genius involved in each of the experimental LIVE trades")

The autonomous picker is gone. `C:\kai-rename\certainty-runner.js` now runs **agent-in-the-loop**:

- It never places on its own. When no position is open it builds `C:\kai-rename\pending-trade.json`
  (a dossier: vol regime, cash, stake available, every qualifying candidate, the recommended one with
  z-score, P(win) under normal *and* t3 tails, EV under both) and then **waits**.
- It trades only when `C:\kai-rename\approve.json` appears, written by the agent:
  `{action:"trade",dollars:N}` or `{action:"skip",reason:"..."}`, optionally overriding ticker/side.
  No file = no trade, so an unattended machine can never spend real money on a rule alone.
- The dossier is abandoned if the market falls inside the 8-minute floor, and rescannd.

**Learning from trade #1 changed the rule.** The 0.99 rung that won (+$0.02) reviewed at 4.67 sigma on
a CALM tape — and still scored only **+$0.0008 per $1** under fat tails. At 0.99 you are paid 1 cent to
risk 99: the EV is ~zero even when you are almost certainly right. So:

1. **Band stays strict** — candidates must be priced ≥ 0.95 ("most certain", the operator's criterion).
2. **Ranking inside the band is by fat-tail EV, not by price.** A 0.96 rung at ~5 sigma is worth
   ~40x a 0.99 rung at the same sigma; maximising probability alone only adds variance.
3. **Vol-regime gate** (new): 60-minute realised sigma vs the median of rolling 60-minute sigmas.
   `CALM` → require 3.0 sigma of cushion; `ELEVATED` (>1.35x) → 4.5 sigma; `VIOLENT` (>1.8x) → no
   trade at all, because then "certainty" is a stale quote, not a fact.
4. Depth must cover the contracts: measured today, **every 0.99 NO rung had depth 0** and an IOC buy
   there fills nothing.

Reviewed with `C:\kai-rename\review.js <ticker> <side>`, which prints the same numbers independently of
the runner — so the dossier and the review can be compared, and a disagreement is visible.

## 2026-12-06 06:26Z — LIVE IS TRADING THE $16 (verified at Kalshi, not just in our book)

Answering "did you find a way yet": **yes.** The balance anchor was the whole blocker - LIVE was
fail-closed (no cash → no size → no order). Last real fill before the fix was `03:45Z`; the book sat
silent for ~2.5 h while its anchor was lost.

**Exchange-side proof (signed GET /portfolio/positions, independent of our state):**
```
MARKET: KXHYPE15M-26DEC060115-15  qty +1  exposure $0.63
        KXETH15M-26DEC060115-15   qty -1  exposure $0.17   (short = NO)
EVENT : 6 positions, $0.80 cost      <- the all-no lane books event contracts here
```
Those are the 01:15 ET (06:15Z) cycle, opened AFTER the anchor landed at 06:10Z. Cash $15.0359,
equity $15.8359, `no_lanes_enabled: true`.

**A second, separate gate was lying.** `superbrain_go` read `gate.ready && shard0.balance >= 3` - it
asked "is SHARD 0 funded?" while the money sat on shard 2 (`0:$0.36, 2:$14.68`), so the all-no lane
stayed disarmed with $15 in the account. Fixed to judge TOTAL cash across shards (falling back to the
anchored cash when the shard map has not been read). After restart: `go=True shards=[0:0.36,1:0.00,
2:14.68,3:0.00]`. Pre-registered `live-shard-total-go-2026-12-05`. Same bug class as the per-shard
`usable` refusals ("insufficient live cash for shard 2 ($-0.10 usable)") already fixed in certainty.

**Probe lesson (again):** my first positions probe reported "0 non-zero" because it read
`position`/`quantity`, while this API returns `position_fp` / `market_exposure_dollars` - and event
contracts live under `event_positions`, not `market_positions`. Absence in the wrong field is not
absence. The corrected probe reports market + event sides separately.

**Real-money record so far** (all NO, 1 contract each, from the ledger): +0.71, +0.21, -0.66, -0.61,
-0.40, +0.25, +0.19, -0.45 ... 399 closed trades, 44.6% wr, today 11 trades / -$0.70.

## 2026-12-06 ~06:25Z — LIVE balance ANCHORED ($15.8359). Three stacked causes, all measured.

**Symptom.** `live_balance` empty forever → LIVE fail-closed, places nothing. Error string moved from
`429 remaining 0` to `balance read timed out after 110s`, then (after the single-attempt change) to
`429` again, then to silence (`attempts_last_hour: 1`, `error: null`, `next_attempt_in_ms: null`).

**Cause 1 — the 429 was a 1-second race, not a dead bucket.** Standalone signed probe: attempt 1 →
**429**, attempt 2 one second later → **200**, cash `$15.8359`. Headers: `x-ratelimit-limit: 10`,
`remaining: 0`, `reset: 1`. The account's signed bucket is TEN tokens with a ONE-SECOND reset, so a
lost race costs a second, not a cooloff — but `raw()` had "NO in-loop retry, ever" and tripped a
per-scope breaker instead. `noRetry429` was accepted by `raw()` and **never used**, so the balance
read could not opt out. Fixed: the balance read neither consults nor trips the breaker
(`if (!opts.noRetry429) RATE_BREAKER.open(...)`), and retries 429s at 1200 ms spacing.

**Cause 2 — our own pacer starved it.** `PACER` bucket cap = `240 * 0.25` = **60 tokens**; a filtered
`/markets` read costs **50**. Census: 47 public reads / **1990 tokens** in 3 min vs 7 signed reads /
70 tokens. Public traffic held the bucket near empty, so the 10-token balance read waited out
`MAX_WAIT_MS` and threw `paced out`. Fixed: `RESERVE` (default 20, `KAI_KALSHI_RESERVE_TOKENS`) that
public reads may not eat (clamped to cap so a 50-token read still fires on a full bucket), and a
`paced out` error is no longer retried as if it were a Kalshi 429 (that alone cost 4 x 45 s = 3 min
of a boot hanging on cash).

**Cause 3 — the fetch itself never settled.** With the guard removed, one read hung permanently:
`attempts_last_hour: 1`, no error, no cash, for the life of the process — because a stuck
`balInflight` makes `scheduleBalance()` return early forever (the exact hazard the 2026-11-04 comment
warned about, re-exposed by deleting the 110 s race). Contributing mechanism: `refreshAgent()` calls
`kalshiAgent.close()` whenever ANY other call fails, which can tear down an in-flight balance socket
without settling its promise. Fixed three ways: a **dedicated transport** (`kalshi.balanceDirect`,
own `https` socket, `agent:false`, `Connection: close`, own 30 s ceiling, own signing), a 135 s outer
race so the function can never be settled-never, and an inflight watchdog that abandons a wedged
promise after 90 s. First attempt at the dedicated transport failed **401
INCORRECT_API_KEY_SIGNATURE** — Kalshi signs the FULL path (`/trade-api/v2/portfolio/balance`), and
`raw()` builds it as `'/trade-api/v2' + route`; signing the bare route is rejected. After that fix:
`bal=[15.8359] err=[] src=[rest]` within 60 s of boot.

**Outage I caused (own it).** While hardening `ops/ps-killer.ps1` I keyed `$allowed` by the raw
`UInt32` Pid but looked it up with a string, so `ContainsKey` missed and the sweep **executed both
listeners** (DRY 3056, LIVE 736). Both books were down for ~1 minute until relaunched. Fixed by
keying every hashtable by string (`"$($_.Pid)"`) with the bug documented in place, plus a boot grace
(a portless process younger than 8 min is skipped when its book has no listener) and a blindness
guard (0 rows while ports are owned now logs a WARNING instead of looking like success). Re-tested:
no decoy → killed 0, books allowed (one as listener, one as booting); decoy → killed 1, books survived.

**Pre-registered:** `live-balance-once-2026-12-05` (LIVE, baseline n=213 / +3.98 c/ct),
`paper-unsigned-first-2026-12-05` (Mirror, baseline n=2555 / +5.86 c/ct, t=6.28).

**Still open:** `superbrain_go: false` on LIVE (anchored and fail-open on cash, but the go-gate is
shut); DRY corridor confirmation (0.15/0.99 vs current 0.05/0.60); 14 Mirror / 15 LIVE commits local.

# KAI-MIRROR / KAI-LIVE - MASTER TRACKER

**Last Updated:** 2026-10-29
**Purpose:** Single source of truth for what's built, what's working, and what's next. Use this to resume after any context loss.

---

## * REPOSITORY STRUCTURE

```
C:\Users\Device\GitReposMine\Kai-Mirror\          # DRY server (port 8787)
|-- server.js                       # Main DRY server (~2715 lines)
|-- brain_dry.js                    # DRY brain (ensemble + 12 signals)
|-- kalshi.js                       # Kalshi HTTP client
|-- kalshi_ws.js                    # Kalshi WebSocket client
|-- coinbase_ws.js                  # Coinbase WebSocket client (authenticated)
|-- kilo.js                         # Kilo AI Gateway client
|-- index.html                      # DRY dashboard
|-- all-no-markets.html             # ALL NO MARKETS page
|-- kai.ps1                         # DRY control script
|-- kai.cmd                         # DRY shortcut
|-- state.json                      # Persisted state (all lanes, books)
|-- Dockerfile                      # Railway deployment
|-- railway.json                    # Railway config
|-- .env                            # Credentials (live/demo keys, Coinbase, Kilo)
|-- package.json / node_modules

C:\Users\Device\GitReposMine\Kai-LIVE\            # LIVE server (port 8788)
|-- server.js                       # Main LIVE server (~2700 lines)
|-- brain_live.js                   # LIVE brain (different weights, 12 signals)
|-- kalshi.js                       # Kalshi HTTP client
|-- kalshi_ws.js                    # Kalshi WebSocket client
|-- coinbase_ws.js                  # Coinbase WebSocket client (authenticated)
|-- kilo.js                         # Kilo AI Gateway client
|-- live-home.html                  # LIVE dashboard
|-- all-no-markets.html             # ALL NO MARKETS page
|-- kai-live.ps1                    # LIVE control script
|-- kai.ps1                         # LIVE shortcut
|-- state.json                      # Persisted state
|-- Dockerfile                      # Railway deployment
|-- railway.json                    # Railway config
|-- .env                            # Credentials (live/demo keys, Coinbase, Kilo)
|-- package.json / node_modules
```

---

## [OK] WHAT'S BUILT & WORKING (HARD INFRASTRUCTURE)

### **Operator Law - Hard-Coded & Enforced**
| Location | Enforcement |
|----------|-------------|
| `server.js:1767-1768` (DRY) / `1829-1830` (LIVE) | Boot: `OPERATOR_LAW.assertNoSupervisor()` + `enforce('boot')` |
| `server.js:1342` (DRY) / `1402` (LIVE) | Toggle endpoint: only writer of `ls.running` |
| `server.js:573` (DRY) / `660` (LIVE) | Engine tick: mid-tick stop is absolute |
| Global `OPERATOR_LAW` object | Forbidden patterns: `supervisor`, `auto.start`, `auto.restart`, `keep.alive`, `watchdog`, `resurrect`, `reenable` |

**Result:** Button push = immediate absolute law. No supervisor, no auto-start, no auto-restart, no resurrection. Lane stays exactly as operator set it forever.

### **Single-Button Toggle (Both Dashboards)**
- Buttons: `<button id="btn-{name}" onclick="toggleStrategy('{name}')">Stop</button>`
- `paintNow()` paints intent instantly -> fetch -> server applies synchronously -> returns `{law: "OPERATOR_LAW_ENFORCED"}`
- On failure: reverts button, logs error to trade feed
- Verified: `curl` toggles return `running: true/false` + `law: "OPERATOR_LAW_ENFORCED"`

### **Bulk ON/OFF via Scripts**
```powershell
# DRY
.\kai.ps1 on    # starts all 9 lanes
.\kai.ps1 off   # stops all 9 lanes

# LIVE
.\kai-live.ps1 on
.\kai-live.ps1 off
```
Persists to `state.json` - survives server restart.

### **ALL NO MARKETS Engine (Both Servers)**
| Function | Purpose |
|----------|---------|
| `runAllNoEngine()` | Every 10s: scans `noBook()`, auto-enters top-K by edge (Kelly-sized, maker at bid) |
| `runAllNoExits()` | Every 5s: monitors open positions, exits on TP/SL/time-decay |
| `noBook()` | Returns NO-side recommendations with real BS fair value, edge, Kelly |
| `createAllNoEntry()` / `closeAllNoPosition()` | Entry/exit with balance tracking |
| `postAllNoOrder()` | LIVE mode: posts real Kalshi NO-side orders |

**Config (`ALL_NO_CONFIG`):**
```javascript
{
  scan_interval_ms: 10000,
  max_concurrent: 10,
  max_exposure_pct: 0.3,
  kelly_cap: 0.4,
  min_edge: 0.001,
  min_vol: 0.00005,
  max_gap: 0.015,
  maker_only: true,
  trail_pct: 0.5,
  max_hold_pct: 0.8,
  stop_loss_pct: 0.25,
  take_profit_mult: 2,
}
```

### **Lane Engine Upgrades (Both Servers)**
| Feature | Code Location |
|---------|---------------|
| Maker entry (use bid not ask) | `engineTick` line 628 (DRY) / 629 (LIVE) |
| Kelly sizing check | `engineTick` line 640-641 |
| Portfolio heat limit (30% max exposure) | `engineTick` line 636-638 |
| Regime filter (skip wide_spread, arbitrage) | `engineTick` line 622-624 |
| Max hold time (5 min default) | `engineTick` line 651-654 |
| Mid-tick operator stop guard | `engineTick` line 573 / 660 |
| **Trailing stops (50% profit lock)** | `engineTick` line 1156 (DRY) / 1026 (LIVE) |
| **Time-decay exit (80% tau)** | `engineTick` line 1149 (DRY) / 1019 (LIVE) |

### **Brain (Ensemble Signals) - 12 SIGNALS ACTIVE**
**Base 6 Signals (both `brain_dry.js` & `brain_live.js`):**
1. **Arbitrage** - risk-free when YES+NO < 1.0 (weight 1.0)
2. **Imbalance** - order book bid/ask size ratio (DRY 0.7 / LIVE 0.85)
3. **Volume** - volume spike momentum (DRY 0.6 / LIVE 0.75)
4. **Cross-Expiry** - per-minute cost across expirations (DRY 0.5 / LIVE 0.55)
5. **Whale** - follow large fills after 30s (DRY 0.3 / LIVE 0.55)
6. **Black-Scholes** - normal CDF fair value (DRY 0.15 / LIVE 0.2)

**Advanced 6 Signals (NEW - High Alpha):**
7. **Order Flow** - bid/ask size ratio + recent fill direction toxicity (DRY 0.65 / LIVE 0.85)
8. **Vol RP** - volatility risk premium: sell high-IV NO when realized < implied (DRY 0.55 / LIVE 0.7)
9. **Term Struct** - term structure arbitrage across expirations using BS fair (DRY 0.45 / LIVE 0.65)
10. **Funding Carry** - crypto carry: forward = spot * exp(r*tau) vs Kalshi price (DRY 0.5 / LIVE 0.6)
11. **Correlation Hedge** - portfolio heat: reduce size when BTC+ETH both signal same side (meta-signal)
12. **Settlement Alpha** - CF BRTI 60s TWAP vs Coinbase spot at settlement (DRY 0.7 / LIVE 0.8, final hour only)

**LIVE weights** emphasize real-time signals; de-emphasize slow/noisy ones.

### **Real BS Fair Value (Replaces 0.5 Prior)**
`noBook()` lines 1025-1030 (DRY) / 1080-1085 (LIVE):
```javascript
if (sp && Number.isFinite(sp.price) && q.strike != null && q.close_time) {
  const perSec = perSecondVol(lane.spot, 900);
  const tau = Math.max(0, (new Date(q.close_time).getTime() - Date.now()) / 1000);
  if (perSec && tau > 20) fair = 1 - normCdf(Math.log(sp.price / q.strike) / (perSec * Math.sqrt(tau)));
}
```

### **Kalshi WebSocket (Real-Time Data)**
- `kalshi_ws.js` in both folders - WebSocket client for markets/fills/orders
- Auto-reconnect, heartbeat, authentication
- Connected in `boot()` - subscribes to all lane series + fills + orders
- Updates `marketCache` with `source: 'ws'` for sub-second freshness

### **Coinbase WebSocket (Real-Time Spot) - NEW**
- `coinbase_ws.js` in both folders - HMAC-authenticated WebSocket client
- Channels: `ticker` for BTC-USD, ETH-USD, XRP-USD, HYPE-USD
- Connected in `boot()` - updates `spot` object in real-time
- Replaces 2s HTTP polling with sub-second spot prices

### **Runtime Config (Both Servers)**
```javascript
runtime: {
  clip: 5,
  min_edge: 0.001,
  max_price: 0.90,
  min_price: 0.05,
  take_profit: 0.90,
  stop_loss: 0.25,
  kelly_cap: 0.4,
  min_hold_sec: 30,
  entry_cooldown_sec: 60,
  max_hold_sec: 300,
  max_exposure_pct: 0.3,
  maker_only: true,
}
```

### **Dashboard Monitoring Panels (6 Panels) - NEW**
| Panel | Metrics | Endpoint |
|-------|---------|----------|
| Edge decay curve | edge at entry vs edge at exit per trade | `/api/monitoring` |
| Regime win rate | Win % by regime (arbitrage, high_vol, normal, etc.) | `/api/monitoring` |
| Signal attribution | Win % per signal source | `/api/monitoring` |
| Kelly efficiency | actual_return / kelly_return per trade | `/api/monitoring` |
| Execution quality | (fill - bid) / (ask - bid) - should be <= 0 for maker | `/api/monitoring` |
| ALL NO heatmap | Edge vs tau vs fair 3D surface | `/api/monitoring` |

### **Data Pipeline Upgrades - NEW**
| Upgrade | Implementation |
|---------|----------------|
| Options chain cache | `fetchOptionsChain(series)` - full chain per series (20 depths), 5s TTL |
| Settlement database | `state.settlement_db` - CF BRTI 60s TWAP proxy (Coinbase spot at settlement) |
| Fill quality tracker | `state.fill_quality_db` - tracks `(fill - bid) / (ask - bid)` at entry, maker <= 0 |

### **API Enhancements - NEW**
- **Rate limiting:** 120 req/min per IP (in-memory, skips health/static)
- **Webhooks:** CRUD at `/api/webhooks`, HMAC-signed payloads, fires on `trade_exit`

### **Railway Deployment Ready - NEW**
| Item | DRY (8787) | LIVE (8788) |
|------|-----------|-------------|
| Dockerfile | [OK] | [OK] |
| railway.json | [OK] | [OK] |
| Health check endpoint | [OK] `/api/health` | [OK] `/api/health` |
| Docker HEALTHCHECK | [OK] | [OK] |

### **Dashboard Buttons**
- All 9 lanes: `<button id="btn-{name}" onclick="toggleStrategy('{name}')">Stop</button>`
- `paintCards()` updates button text from snapshot (`Stop`/`Start`)
- Debug logging removed - clean production code

---

## * IMMEDIATE NEXT STEPS (NEW PRIORITIES)

### **1. Kalshi WebSocket Stabilization**
- Kalshi WS repeatedly disconnects (code 1006) - likely auth/permission issue
- Need to verify Kalshi WebSocket API permissions for market data channels

### **2. Performance Optimizations**
- DB indexing for trades/positions queries
- Connection pooling for Kalshi HTTP client
- Caching layer for frequently accessed endpoints

### **3. Testing & Validation**
- Unit tests for brain signals
- Integration tests for engine tick
- Backtesting framework for strategy validation

### **4. New Trading Strategies**
- Additional signal generators (funding rate arb, basis trading)
- Multi-venue arbitrage (Kalshi vs other prediction markets)
- Options Greeks-based signals

### **5. Operational Improvements**
- Structured logging (JSON) for observability
- Metrics export (Prometheus/Grafana)
- Alerting on critical failures

---

## * RESTART COMMANDS

```powershell
# DRY (port 8787)
cd C:\Users\Device\GitReposMine\Kai-Mirror
.\kai.ps1 start

# LIVE (port 8788)
cd C:\Users\Device\GitReposMine\Kai-LIVE
.\kai-live.ps1 start
```

**URLs:**
- DRY: `http://127.0.0.1:8787/`
- LIVE: `http://127.0.0.1:8788/`

---

## * HOW TO RESUME AFTER CONTEXT LOSS

1. **Read this file** - it's the single source of truth
2. **Check servers:** `curl http://127.0.0.1:8787/api/health` + `:8788/api/health`
3. **Verify buttons:** Open dashboard, click any "Stop" -> flips to "Start" instantly
4. **Check ALL NO:** `curl http://127.0.0.1:8787/api/no-lanes/book`
5. **Check monitoring:** `curl http://127.0.0.1:8787/api/monitoring`

---

## * KEY FILES FOR NEXT WORK

| Task | DRY File | LIVE File |
|------|----------|-----------|
| Kalshi WS fix | `kalshi_ws.js` + `server.js` boot() | same |
| Performance | `server.js`, `kalshi.js` | same |
| Testing | new `test/` folder | same |
| New strategies | `brain_dry.js` | `brain_live.js` |
| Observability | `server.js` logging | same |

---

**This file = your recovery point. Everything in [OK] is done. Everything in * is next. No guessing needed.**

---

## 2026-11-02 EXIT + ENTRY SETTINGS DECISION (evidence-based, LIVE only)

**Method:** all closed trades in `state.json` were re-scored against Kalshi's
PUBLISHED settlement result (public market endpoint, cached). "hold_pnl" = what
the trade would have paid held to settlement (fee adj). This separates ENTRY
quality from EXIT behavior.

**Exit changes (code - persisted in git):**
- TRAIL STOP OFF on every lane (`runtime.trail_stop=false`, default in
  `defaultState`, gate in `markLivePositions`). Evidence: 15 trail exits won
  86.7% at settlement; holding = +$29.82 more. Commit 63bea0b.
- HARD STOP-LOSS stays ON (operator decision). Aggregate hold-vs-realized on
  stopped trades was only about +$8 - near neutral, kept as loss cap.

**Entry band change (RUNTIME config via POST /api/config - lives in
`state.json`, NOT in git; re-apply if the state file is ever deleted):**
`runtime.all_no` = { min_entry_price: 0.45, max_no_price: 0.65,
max_yes_price: 0.65, brain_max_price: 0.65, max_concurrent: 4 } (other gates
unchanged: min_fair 0.58, min_edge 0.015, max_edge 0.18, spread .005-.08,
tau 40-2100, allow_yes true, brain_mode true).

Evidence (settled LIVE trades, side x entry price, win% vs breakeven):
- .30-.45 band: NO n=16 win 18.8% vs be 38.9 (-$41.55 hold) - THE BLEEDER.
  Pre-change caps (max_no/max_yes 0.42, min 0.15) pointed straight at it.
- .45-.55: NO n=25 win 64.0 vs be 50.9 (+14.69); YES n=3 win 66.7 (+3.33)
- .55-.65: NO n=19 win 73.7 vs be 57.9 (+25.17); YES n=6 win 66.7 (+8.60)
- .15-.30: only positive via lottery-settling outliers; banned by the floor.
Proven profitable band = 0.45-0.65 either side. Old posts at px 0.36/0.41
(cap 0.42) now rejected; first post-cap order went out at 0.56 cap 0.65.

**BUG FIXED IN CONFIG:** LIVE `all_no.max_concurrent` was missing ->
`count >= undefined` is false -> the concurrent-position gate NEVER FIRED on
LIVE. Now 4.

**DIVERGENCE POLICY:** DRY/Mirror (the lab) intentionally keeps loose gates
(no floor, caps 0.42). Do NOT sync this band into Mirror - it generates the
stats that let this call be re-verified.

**Monitoring gaps noticed (not fixed):** in live mode the all_no lane
heartbeat/last_skip are only written by the DRY code path (stale ages shown on
/api/strategies); lanes skip last_tick when they have no quotable market.---

## 2026-11-03 THE STALE-HYPE INCIDENT: FROZEN LANE LOOP - FULL AUTOPSY + FIXES

Symptom: /api/strategies heartbeats stuck for days on eth_1h/xrp_1h/HYPE lanes
while the server 'looked healthy'. Truth: the 2s lane tick ran exactly ONCE per
restart and never again. It was NEVER about Kalshi rotating HYPE ids -
series_kind v3 finds HYPE books fine (KXHYPE15M discovered, evaluating, real
skip reasons like 'probability floor (0.30 < 0.65)').

Root cause (a family of unbounded awaits in the tick's serial path):
  1. kalshi.js raw(): fetch() WITHOUT timeout - Node's fetch can wait forever
     on a stalled connection. One hung quote froze every lane behind it.
     -> AbortSignal.timeout(15s) (also in DRY).
  2. series_kind refreshCatalog: single SHARED in-flight catalog promise - one
     hung /series starved all 4 coin families. -> per-coin slot + 25s race
     deadline -> BOOT_DEFAULTS fallback (also in DRY).
  3. engineTick ran unguarded in a 2s interval body: any hung await blocked
     the loop forever. -> runTick wrapper: one tick in flight + 90s deadline.
  4. kilo.js chatOnce: LLM fetch un-timed. -> 20s AbortSignal (also in DRY).
  5. LIVE all_no scan cadence: state.runtime.all_no had NO scan_interval_ms ->
     setInterval(fn, undefined) fired ~every 1ms = request storm -> Kalshi 429s
     saturated the THROTTLE queue -> ticks starved. scan_interval_ms=10000 set
     via /api/config (RUNTIME - lives in state.json).
  6. live_engine balance: bal.at only stamped on SUCCESS -> refreshIfStale saw
     age=Infinity forever and ping-ponged the engine backoff at Kalshi's rate
     limit (~4x/min sustained). bal.at now stamps on every ATTEMPT.

Also in this package: TRAIL STOP EXTERMINATED (code deleted in LIVE+DRY -
trailArmed/trailStop/pos.hwm/trail_pct/runtime.trail_stop are gone; winners
ride to settlement; hard stop_loss + take_profit + time_decay remain), and
live-mode all_no heartbeat/last_tick written honestly.

EVIDENCE THE CURE WORKS (00:37Z): all 9 lanes ticking 2s-cadence with real
skip reasons; live_balance recovered; all_no scanning at 10s cadence; real
in-band orders placed (e.g. NO 0.58 cap 0.65). NOTE: DRY and LIVE share the
live Kalshi key's rate-limit pool - see recommendations.
---

## 2026-11-03 'LIVE LOVES TO FAIL' AUTOPSY (the exits, the deaths, the cash)

1) THE EXITS ATE THE EDGE. Fee-adjusted re-scoring of the SAME in-band entries
(0.44-0.66, 56 settled): win rate 67.9%, hold-to-settle EV +$48.06, realized
-$30.64. The -20% stop cut 69 band trades; 21 of them settled as WINNERS.
FIX (code, pushed): ALL NO positions now ride to settlement - take_profit
stays ~0.95, stop fires only at a -70% disaster floor (entry x 0.30),
time-decay only past 90% of life AND bid < 0.95x entry. Verified live: one
YES 0.62 -> mark 0.919 riding with no stop interference.

2) THE DEATHS WERE NOT SPONTANEOUS. 14 boots in the ring line up with the
session's intentional restarts; a taskkill /F death leaves NO handler output
and the old stderr is overwritten on relaunch (the silent-death mechanism).
FIX (code, both repos): crash.log witness - uncaughtException / unhandled
rejection / exit / SIGTERM / SIGINT stamped before death, plus a 30s
'ALIVE uptime=Ns' last-words heartbeat. Time of death = last ALIVE stamp.
Verified: crash.log ticking on both servers.

3) DRY NEVER TOUCHED THE LIVE KEY - audit: its 'live_balance' is dryCash().
(My earlier warning was wrong; corrected here.) The balance-429 loop was
LIVE's own (attempt-stamp fix, pushed). tape.ps1's DOWN line can fire on a
single failed health probe - crash.log is now the ground truth for death.

CASH: the tape's BAL/ACCT +- moves are settlements/fills of the ledger,
not mystery losses. Watch: capital now ties up until settlement (max 4
concurrent by design). Re-audit hold-vs-realized tonight to confirm the
bleed flipped; the 67.9% win number needs n>=100 in-band to be trusted.

---

## 2026-11-03 THE REAL REASON FOR THE LOSSES: THE MODEL WAS SELLING A FAKE EDGE

Calibration of claimed fair vs ACTUAL Kalshi settlement (LIVE trades):
  claimed fair 0.50-0.55  n=11  actual win 36.4%  (model 15 pts overconfident)
  claimed fair 0.55-0.60  n=8   actual win  0.0%  (pure fiction)
  claimed fair 0.60-0.65  n=13  actual win 69.2%  (honest)
  claimed fair 0.65-0.70  n=60  actual win 61.7%  (honest)
  claimed fair 0.70-0.80  n=38  actual win 71.1%  (honest)
The cheap entries on the tape (in=0.39 fair=0.55) live in the zone where the
gaussian digital model is demonstrably wrong. min_fair 0.58 let them through.

P&L BY PRICE PAID (settled trades, LIVE's real fee 1.15c/contract, held to settle):
  p<.40    n=19  win 21.1% vs 31.5% breakeven -> -$25.69   <- ALL OF THE LOSS
  .40-.50  n=16  win 50.0% vs 46.3%            ->  +$5.19
  .50-.60  n=39  win 71.8% vs 55.4%            -> +$43.99
  .60-.70  n=5   win 80.0% vs 61.1%            ->  +$5.66
LIVE lifetime -$29.46; the sub-40c population alone was -$25.69 of it.
Everything bought above 45c has been positive.

GATE CHOSEN BY COUNTERFACTUAL (hold-to-settle, real fees, LIVE history):
  NOW  .45/.65 fair>=.58 edge<=.18  n=70  win 67.1%  +$47.78
  G    .50/.70 fair>=.62 edge<=.30  n=85  win 70.6%  +$61.28   <- APPLIED
Applied via POST /api/config (RUNTIME - lives in state.json, not git):
  min_entry_price 0.50, max_no_price 0.70, max_yes_price 0.70,
  min_fair 0.62, max_edge 0.30, brain_max_price 0.70

WHY DRY LOOKED PROFITABLE WHILE LIVE LOST - two structural lies in the lab:
  1) FEES. DRY booked 1.75% of exit proceeds only (avg 0.60c/contract). LIVE
     actually pays 1.15c/contract; Kalshi's rule is 0.07*p*(1-p) per contract
     on BOTH legs. FIXED in Kai-Mirror (entry + exit legs, real formula).
  2) FILL REALISM. The paper book credits every resting bid as filled. Real
     post-only bids fill mostly on adverse moves - which is why LIVE's cheap
     entries won 21% while DRY's won 51% in the SAME band. NOT modelled yet;
     it is the next honesty fix for the lab.

STATUS: LIVE gate live (floor .50 caps .70 fair .62), 0 open positions,
crash.log witnessing on both servers (it recorded DRY's 04:09 restart).
n=85 is still small - this gate is evidence-backed, not a promise.
---

## 2026-11-03 SIZE GOVERNOR (operator decision: keep trading, cut size)

Applied to LIVE only; DRY keeps its own paper sizing.
  clip_state.base = 1.50, clip_state.max = 1.50   (ceiling == base)
  runtime.clip = 1.50, runtime.max_position_pct = 0.30
  all_no.max_concurrent = 2, all_no.max_exposure_pct = 0.6
Code defaults in server.js + live_engine.js changed from { base: 3, max: 25 }
to { base: 1.5, max: 1.5 } so a wiped state.json cannot silently restore the
auto-growing clip.
WHY THE CEILING MATTERS: noteClipOutcome() adds +1 to base every 3 wins up to
max (was 25). Setting only runtime.clip would have been climbed straight back
up by the first winning streak - the governor caps the grower itself.

OPS INCIDENTS DURING THIS CHANGE (all mine, all fixed):
  1) I put a // comment INSIDE a parenthesised expression, swallowing the
     closing ');' - LIVE refused to boot (SyntaxError). Reverted to the last
     good commit, re-applied as a pure value swap, node --check clean on both
     files, LIVE booted (boot_count 19, visible in crash.log).
     LESSON: comments never go on a line whose tail is required syntax.
  2) Scheduled task \KaiWatchdog (temp\opencode\watchdog.ps1 -> kctl.ps1)
     resurrected LIVE 43s after I stopped it; that stale process then saved
     state.json from its own memory and CLOBBERED my governor edit. Disabled
     the task, stopped LIVE cleanly, wrote state, started via kctl, proved
     the values survived saves, re-armed the task. Verified the watchdog only
     restarts the PROCESS - it never writes ls.running, so lane toggles still
     obey OPERATOR_LAW.
  3) kai.pid pointed at a dead pid while the real server ran under a
     different pid, so 'kctl stop live' could not stop the running server
     (that is what caused my 04:40 EADDRINUSE death). pidfile realigned.

STATE: 9/9 lanes running, 0 open positions, 0 resting orders. Gate = price
.50-.70 either side, fair>=.62, edge<=.30. Exits = TP .95 / disaster floor
.30x entry / decay at 90% life. No trail stop anywhere.
## Addendum 2026-11-03 late: fill_sim is LIVE in the lab, with corrections

- /api/fill-realism reports intents, filled, unfilled, fill_rate, adverse_pct,
  avg_wait_ms; counters persist in state.fill_realism. Logs: sim_intent,
  sim_fill (with adverse flag and the print that hit us), sim_unfilled (reason).
- Crossing direction is side-aware because Kalshi prints in YES cents: a YES bid
  fills on a print <= our level; a NO bid fills on a print >= 1 - our level.
  (My first version had this backwards and produced a fake 0% fill rate.)
- A volume baseline is taken on the intent's FIRST observed quote, so a fill can
  never be proved by volume that already existed when the intent was created.
- First measurement under the corrected rule: 6 intents, 1 fill, and that fill
  was ADVERSE (100%) - the bid was hit because the market had moved through us.
- Confidence ceiling: LIVE enforces fair 0.62-0.75; DRY leaves the ceiling OFF so
  the lab keeps logging the loud-claim zone that calibration proved is fiction.
- Lab totals are still not evidence: fills are now honest, but queue position is
  still approximated (we assume we were next in line at our level).
## 2026-11-03 CRASH/BOOT ROOT CAUSE FIX (found, fixed, and TESTED - not theory)

What actually killed the servers (the "SERVER DOWN / boots 23 / lanes 0 on" tape):
  1. watchdog.ps1 probed /api/health with a 3 SECOND timeout. A merely SLOW
     server read as DOWN -> kctl restart -> taskkill /F = SIGKILL. SIGKILL runs
     no handler, so there was NO crash.log entry, and it could tear state.json.
  2. save() used a raw writeFileSync, so a kill mid-write left a corrupt file.
  3. loadState() swallowed the parse error and returned defaultState(), so the
     next boot silently ran on DEFAULT risk: 9 lanes -> 0, and the price floor,
     fair floor, clip and exposure cap were all gone. That is "lanes 0 on".
  The watchdog was not saving the machine, it was disarming it.

The permanent fix (both repos, every point verified by test):
  * state.json is written ATOMICALLY (temp -> fsync -> rename); a rolling
    state.backup.json keeps the last known good copy.
  * loadState(): primary -> backup -> FAIL CLOSED. If neither parses, the server
    boots with safe_mode=true, every lane off, and NO trading (LIVE order
    placement is hard-blocked in kalshi.js placeOrderV2), and it says so in
    /api/health (safe_mode, state_source) and in crash.log (BOOT ...).
  * config.json (NEW, version controlled) holds the operator risk gates and is
    overlaid on state at every boot, so a torn or deleted state file can never
    loosen the gates. Edit config.json, commit, restart.
  * POST /api/shutdown flushes state atomically and exits cleanly. kctl.ps1 now
    stops servers GRACEFULLY first and force-kills only as a fallback; it also
    rotates server.log/server.err, because a log still held by a dying process
    silently killed the new child with an empty error log.
  * watchdog.ps1 v2: a TCP REFUSED means down; a LISTENING but slow server is
    alive and is NEVER killed; two consecutive refusals before acting; 5 min
    cooldown; graceful stop. It never touches lane flags.
  * crash.log: every line now carries its PID, the exit handler records the
    STACK that ended the process, and the witness is registered at the very top
    of the module so an early boot failure cannot escape unrecorded.

---

## 2026-12-04 — THIS BOOK WOKE UP FAIL-CLOSED ON THE NEW PC, AND THAT IS THE CORRECT ANSWER

New machine (`darri`). Repo at **`C:\Users\darri\GitRepos\Kai-LIVE`**, `main` @ `e11c763`.
Node **v26.14.0**, `git` freshly installed (2.56.1), `npm install` OK (`sqlite3@6.0.1` napi prebuild).

**What came across:** `state.json` (386 closed, **1 open**), `trading.db` (384 trades,
`integrity_check ok`), and credentials via `KAI_MASTER_ENV=C:\Keys\master.env` — because this box
has **no `D:` drive** (`D:` is a card-reader slot; `subst` refuses the letter), and `kalshi.js`
defaults to `D:\master.env`.

**What did NOT come across: the live RSA private key.** `master.env` holds `KALSHI_API_KEY_ID`
(`dc817127…`) plus `KALSHI_PRIVATE_KEY_PATH`, and that path pointed at
`C:\Users\Device\kalshi_prod_key_2.pem` on the old machine. That file is not on the stick. The stick's
only private key is the ed25519 **paper** key, and a scan of every history file on it found no other
parseable key. So on boot:

```
(Invoke-RestMethod http://127.0.0.1:8788/api/health).ok             -> True
(Invoke-RestMethod http://127.0.0.1:8788/api/health).live_balance   -> ''      (blank)
(Invoke-RestMethod http://127.0.0.1:8788/api/health).balance_error  -> 'no credentials for live'
```

**That is the fail-closed state working exactly as designed — the book will not size an order it
cannot anchor to a real balance.** It is holding one real position
(`KXETHD-26DEC0517-T1499.99`, NO ×1 @0.49, lane `eth_1h_updown`, closes 2026-12-05T22:00Z) and it
still knows it owns it: `/api/tape-snapshot` → `opens` returns that position with its lane tag. All
ten lanes report `running:true`; they simply have nothing to spend.

---

## 2026-12-04 (later that night) — state.json COULD BE SPLICED BY ITS OWN GRACEFUL SHUTDOWN

Same code as the mirror, so same wound, so same fix. Both writers of `state.json` used
`state.json.tmp.<pid>`; at `/api/shutdown` the synchronous flush and an in-flight debounced
`writeStateAsync()` collided on that one path and the rename landed two generations of the state
interleaved mid-file. **The mirror caught it** (unparseable at byte 2,621,460, common prefix
1,684,834, length delta +3,490, zero errors logged by either writer); this book's file validated
clean, but only because its two saves did not happen to overlap.

Fix: the sync flush writes `state.json.tmp.<pid>.sync`. `node --check` clean, and both books were
subjected to repeated graceful stops afterwards with `state.json` re-parsed after each one.


---

## 2026-12-04 (later still) — CORRECTION: THIS BOOK WAS NEVER MISSING ITS KEY

The entry above says the live RSA key "did not come across" and that the book must fail closed until
someone recovers or rotates a key. **Wrong.** `kalshi_prod_key_2.pem` (RSA 2048, fp
`6e1e0ee13a85ef58`) was at the **root of the handoff stick** the entire time, along with five other
PEMs. My `Get-ChildItem 'F:\' -Recurse -Include '*.pem'` skipped the root of the drive — the form
needs `'F:\*'` or `-Filter` — so I reported "no RSA key on the media" from a scan that had a hole in
it. The operator was right; the tooling was quietly narrower than the claim.

**Wired (no servers started):** `C:\Keys\kalshi_prod_key_2.pem`, `KALSHI_PRIVATE_KEY_PATH` repointed,
and `KALSHI_LIVE_PRIVATE_KEY` written inline into all three `master.env` copies so the credential
travels on the stick.

**Proved with a signed read, not a boot:**
```
GET /trade-api/v2/portfolio/balance   (RSA-PSS/SHA-256 over ts+GET+path)
HTTP 200   balance = 1825 cents = $18.2551
           portfolio_value = 306 cents = $3.0680
           breakdown: shard 0 = $0.3600, shard 2 = $17.8951
```


---

## 2026-12-05 — SPARE KEYS ON THE READ PATH (the 3 new Kalshi APIs, per handoff AWAKEN-LIVE §9)

Operator instruction was narrow and explicit: add the three new Kalshi APIs to LIVE and use them the
way the handoff says to fix this book's rate limits — **and do nothing else from the handoff**.

**What was added.** The handoff `master.env` carries three spare **Ed25519** keys on the same
account — `KALSHI_KEY3/4/5` (`kalshi_new3/4/5.pem`, ids `2869328b…` / `64696ff2…` / `0f925f65…`) —
plus `USE_READ_KEY` and `KALSHI_READ_KEY`. All three were proved against `/portfolio/balance`
before wiring (`HTTP 200`, cash `$16.81` each).

**What changed in the code (`kalshi.js`, `server.js`):**

1. **Ed25519 signing.** `sign()` was RSA-PSS only; an Ed25519 key handed sha256+padding throws. It now
   dispatches on the account's key type: RSA keeps the measured RSA-PSS/SHA-256 scheme untouched,
   Ed25519 signs with `crypto.sign(null, msg, key)` (no digest, no padding). The scheme switch is the
   whole reason the spares could not have worked before.
2. **`accounts.live_reads`.** Built from the spare key named by `KALSHI_READ_KEY` (default 3), same
   base URL and shard map as `live`. It exists **only** when `USE_READ_KEY` is truthy — with the gate
   off, behaviour is byte-for-byte the old behaviour.
3. **`raw()` routes signed READS to it.** A `GET /portfolio/{balance|positions|orders…}` on account
   `live` is signed by `live_reads`; every POST/DELETE (place, cancel) still signs with the TRADING
   key. A read key can only ever be handed GETs. Per-call opt-out: `{ noReadKey: true }`.
   The 429 breaker is scoped per resolved account, so a read throttle can no longer open the trading
   scope (and vice versa).
4. **`GET /api/ops/signed?window_ms=…`** — the diagnostic the doc points at. Ring buffer of the last
   300 signed calls: account, key prefix, route, status, slot wait, remaining/reset headers, plus
   `per_minute`, `by_account`, `spare_keys_loaded`, `read_key_active`.

**Measured after a LIVE-only restart (DRY untouched at boots 417, $10,148.32):**

```
health      ok=true boots=384 balance=16.8159 balance_error=''
ops/signed  read_key_active=True key=3 (id 2869328b...) spares=3,4,5
after POST /api/ops/sync-cash {force:true}:
            signed calls=2  by_account={"live_reads":2}
            live_reads 2869328b GET /portfolio/balance    429  slot 0ms
            live_reads 2869328b GET /portfolio/positions  200  slot 7827ms
```


---

## 2026-12-05 (follow-up) — THE PRICE CORRIDOR RELEASE IS NOW PROVEN BY A GREEN TEST

The entry above ended with "`edge_law.test.js` fails … noted, not fixed". **Operator instruction
2026-12-05: "released to 0.15-0.99 … do that YES."** So it is fixed, and the fix was in the TEST,
not the law: `edge_law.js` already carried the release (`CORE = {min:0.15, max:0.99}`, every series
lane `0.15-0.99`), and the test still asserted the old 0.50 wall — a stale test failing a correct law.

The test now proves the corridor as it actually stands, and keeps every piece of the evidence that
the release does NOT repeal:

- corridor: `0.62 / 0.68 / 0.71 / 0.85 / 0.99` all pass; `0.14` and `1.00` refused; `0.49` and `0.50`
  both pass (0.50 is no longer a special number);
- the arithmetic survives as `breakeven`/`paysAt` — a 0.70 price still needs **72.1%** to break even,
  which is exactly why the release is marked UNPROVEN in AWAKEN §"Current gate state";
- per-lane DNA still binds INSIDE the corridor: `eth_updown`/`btc_1h`/`hyperliquid_1h` YES bans
  (asserted at a high price too), `xrp_updown`'s 0.35-0.40 dead zone, `maker_harvester` 0.35-0.55,
  `lottery` 0.70-0.80, every lane hour mask, every edge floor, and `certainty`'s qty cap of 2.

`edge_law.test.js` → `edge_law: all assertions passed (v2026-12-01.2)`. Full LIVE suite: **9/9 green,
0 failures** (it was 8/9 before). The running book needed no restart — it was already on the released
corridor; only the proof changed.

---

## 2026-12-05 — WHAT WAS ACTUALLY BLOCKING THIS BOOK FROM TRADING, AND THE CERTAINTY ALLOCATION

**The blocker was `usable`, not the gates.** The funnel said it plainly:

```
btc_1h_updown  insufficient live cash for shard 2 ($-0.10 usable, 1 contract = $0.48)
```

on an account holding **$11.36**. `live_engine.js` computed

```js
usable = shardBalance(target) + shardBalance(0) - pendingExposure() - CASH_BUFFER
```

— only the target shard plus shard 0. Collateral on shard 1/3 was invisible, and a target shard
carrying a lot of pending exposure went NEGATIVE while the money sat one shard away. Every lane then
refused with "insufficient live cash for shard N" and the book looked dead.

`usable` is now `totalCashAcrossShards() - pendingExposure() - CASH_BUFFER`, where the total sums the
REST shard map and falls back to the cash anchor when no read has landed in-process (the normal state


---

## 2026-12-05 (operator) — LIBERATE THE $16: LIVE gets 4x the read budget and a stake that can compound

Operator: *"adj the live book to trade the $16 like it's money to use because it is, liberate LIVE to
make money starting with this very $16."*

**Token favouritism (in the launcher, measured):** `KAI_KALSHI_TPS 32 -> 48` = **12 t/s** for this
book, while `start-dry.ps1` was cut `32 -> 12` = **3 t/s**. LIVE is first in the queue 4:1.
`/api/health` → `pacer.effective_tps = 12`.

**Stake liberation (config.json, pre-registered `live-liberate-16-2026-12-05`, baseline n=213,
+3.98 c/ct, t=1.23):**

```
max_order_dollars        1 -> 3          (6.1% -> ~18% of a $16.5 book)
certainty.order_pct   0.025 -> 0.10      ($0.41 -> $1.65 per certainty order)
certainty.max_order_pct 0.05 -> 0.20     ($0.83 -> $3.31 ceiling)
```

Why: at `max_order_dollars = 1` a winning one-contract trade pays ~$0.55 and the certainty lane's 2.5%
sizing ($0.41) was BELOW its own `min_order_dollars` floor of $1.05 - the book was structurally unable
to size a bet that matters. Every gate, the price corridor, the side bans, the EXIT LAW and the
certainty qty cap are untouched.

**RISK, stated plainly:** one $3 loss is **18% of the account**, and the measured max drawdown at $1
sizing ($19.76) already exceeded the whole balance. This book is being asked to compound from $16, so
size has to be material - but it must be judged on rows settled after 2026-12-06T04:37:55Z, not on
intent. If it cannot get a balance read, it stays fail-closed and places nothing (correct behaviour).

**Blocker still outside our control:** with 0.2 signed calls/min from this book, the account's
10-token signed bucket still read `remaining 0` and the balance read 429'd four times in a row. The
other machine on this key is still spending it (§9). The favouritism protects our share; it cannot
create budget someone else is consuming. Until that machine is off, LIVE's ability to trade is
hostage to it, stake size notwithstanding.

---

## 2026-12-05 (bug hunt) — TWO REAL BUGS WERE STOPPING TRADING, AND NEITHER WAS A GATE

Operator: "recheck live code to see if anything else is preventing trading, meaning bugs etc not
programmed gates." Found two. Both fixed, both measured.

### BUG 1 — this client had NO read-token pacer, so `start-live.ps1`'s pacing knobs were inert

`start-live.ps1` has set `KAI_KALSHI_TPS=32` / `KAI_KALSHI_BUCKET=240` since 2026-12-04. Nothing in
`kalshi.js` read them: the only throttle was `signedSlot()` (signed calls, 2.6s), so **every public
read left unpaced**. Lanes plus the section polls emitted clumps of 50-token `/markets` reads; the
per-IP budget answered with 429s (measured: 6 concurrent reads = 5x200 + 1x429) and anything larger
**hung** rather than 429ing. Each hung read burned the 15s abort and three retries, so lanes reported
`dry: network: The operation was aborted due to timeout | demo: ...` with `open_markets: 0` — the book
was blind while a fresh process fetched the same URL in 378ms.

Proof it was ours and not the network: a fresh process using this book's *exact* agent config
(`connect 6s / keepAlive 4s / pipelining 0 / headers 12s / body 15s`) did 8 concurrent reads in
329-533ms, then 429s - never a hang. And `PACER.reqs` grew in single digits over minutes, i.e. most
reads never reached the wire at all.

**Fix:** ported the DRY book's `PACER` (token bucket, zero-burst cold start, per-host buckets, honest
`paced out` failure) and made `raw()` **pay for every request before sending it**
(`PACER.take(bScope, endpointCost(method, route))`; a filtered `/markets` = 50 tokens, everything
else 10). Exposed at `GET /api/health` → `pacer`. Measured after restart: `effective_tps 8`,
`reqs 37`, `spent 1210`, `overruns 0-5`, and — the point — **`live_balance 16.5359 source:rest
err:null`**, spot feeds fresh (`BTC 111ms`, `stale_frames 0`), orders placing and an
`entry_fill:KXXRP15M-…` booked.

### BUG 2 — post-only orders were being sent ACROSS the spread: 47 rejections in one day

Funnel: `live_order_rejected=77`, of which **47** were
`HTTP 400 POST /portfolio/events/orders {"code":"invalid_order","details":"post only cross"}`. Every
non-taker order is submitted `post_only: true`, and nothing checked whether the price would take
liquidity — so each one cost a 10-token signed call to be told no.

A NO buy at `px` is a YES sell at `(1-px)`: it rests only while `(1-px) > yes_bid`, i.e. `px < no_ask`.
A YES buy rests only while `px < yes_ask`. One rule for both sides — stay inside the spread.
**Fix:** a pre-send guard that skips the order with its own event (`live_maker_would_cross`) instead
of transmitting a doomed one. No price, gate or sizing changed. Measured: **0 rejections in the 20
minutes after**, with orders still being placed and filled.

### What is still true (not a bug, a fact)

Reads still 429 in bursts because the account's read budget is shared by three clients: this book,
DRY, and the **other machine** (the handoff's §9). The pacer now guarantees our fair share and makes
the queue visible; it cannot manufacture budget. Evidence to watch: `pacer.waits` climbing with
`overruns` rising means the account - not the gates - is the binding constraint.

Also worth knowing: `series_kind.marketsFor()` caches `[]` on a failed read and reports
`no coherent open market`, which is how a *network* failure was masquerading as a *market* condition.
Not changed here; the pacer removes the cause.

while another machine hammers the same key). `fundShard(target, cost)` then moves the collateral, as it
always did — sizing simply no longer refuses before it gets the chance. `live_entry_balance_self_aware`
now records `total_shard_cash` beside `usable`.

**Certainty now honours its own config.** `runtime.certainty.{order_pct,max_order_pct}` have existed
since 2026-11-27 but THIS engine never read them: the extremes family was sized by the generic clip and
then flattened by the absolute cap, so the strongest lane stayed rationed exactly as DRY was before its
fix. `certaintyOrderCap()` is ported (percent of live bankroll, `min_order_dollars` floor, `max_order_pct`
ceiling) and applies to certainty/sniper/lottery only. Every existing guard still binds and can only
shrink it: usable cash, the position cap, `max_order_dollars`.

**Also fixed here:** `ops/watchdog.ps1` counted a 2-5 minute boot as two "port refused" strikes and
restarted the book mid-boot (measured twice at 14:49/14:53). `Test-Starting` now recognises a booting
`server.js` for this book by its own heap cap and grants a 6-minute grace instead of a strike.

**Evidence after restart:** boots 385, cash $16.8159 anchored from REST, 10/10 lanes running, and the
funnel contains NO cash refusals — only real gates (`no edge 0.0084 < 0.02`, `spot feed stale`,
`entry price 0.1 below floor`). Watchdog: `mirror=up live=up strikes=(0/0)`.


**Honest limit:** one 429 still appeared on the spare (`remaining 0, reset 1`), because Kalshi's
signed limiter is enforced on the ACCOUNT, not purely the key (§1 still stands). What the spare
buys is separation: the trading key's 10 tokens are now reserved for orders and are no longer spent
by balance/positions polling, and the reads do not sit behind the same queue as the key another
machine is hammering. If it needs more than that, the next lever is `KALSHI_READ_KEY` (4 or 5 are
already loaded) and the other machine going away — not a bigger refill (law §7).

`node --check` clean on both files; exit_law, gateadj, autopsy, learn, rehab, ledger, hold_rule all
pass unchanged.

So this book's cash anchor is obtainable at any time — `$18.2551` cash, `$3.0680` in positions, on
`KALSHI_API_KEY_ID dc817127…`. What it still is NOT: proven profitable. §12.5 stands — lifetime union
PnL was negative, and nothing here changes that.

**Operational warning that fell out of the proof:** the same key 429'd 4 times in a row while nothing
local was running, because the OLD PC is still trading this account. One key = one 10-token signed
bucket (~1 balance read/second). Never run the books on two hosts against one key.

**For THIS book it is worse than an inconvenience:** `state.json` is the only record of what the
account holds. A spliced file means the next boot cannot read positions, and the book would size new
orders while the exchange still holds the old ones — the exact failure §1/§0 forbids. After any
restart of the real-money book, re-parse `state.json` and compare `/api/tape-snapshot` → `opens`
against the exchange before trusting it.


**To make this book trade again, one of two things, in this order of preference:**
1. recover `kalshi_prod_key_2.pem` from the old PC and place it at `C:\Keys\kalshi_prod_key_2.pem`;
2. or rotate the Kalshi API key (`dc817127…`), write the new PEM to that path, and re-anchor with
   `POST /api/ops/sync-cash {force:true}` — a *read*, 10 signed tokens, it cannot move money.

Do not write a number into `state.json` to "help". `cash_ledger.error` says
`no credentials for live`, retries are backed off (`next_attempt_in_ms` ~5 min, 1 attempt/hour), and
the public-host rate breaker settles itself (`trips:0, open:false` after boot).

  * ops/watchdog.ps1 and ops/kctl.ps1 are now in git (they used to live only
    in Temp, where a cleanup would have silently removed the fix).

TESTED by deliberately corrupting state.json: it recovered from the backup with
all 9 lanes and all gates intact (source=backup); with BOTH copies destroyed it
came up in safe_mode with trading blocked (source=none) instead of trading on
defaults - and it stayed up for inspection rather than vanishing.

## 2026-11-03 DATA FACTS LAYER (verdict before action + evidence ledger)

THE LIE IT KILLS: a quote payload is a mash of fields fetched at different
moments - a STATIC REST market record plus a live book that arrives separately
over the WebSocket - and the model then adds a probability on top. When those
pieces disagreed, nothing told the machine, so it traded anyway. Worse, the
stream layer silently fell back to the static REST snapshot whenever the live
tick was older than FRESH_MS: that is how stale prices reached the engine.

THE PERMANENT FIX (both repos):
  * data_facts.js verifies EVERY observation before the machine may act on it,
    and REFUSES it if it fails:
      CONSISTENT  yes_bid + no_ask <= 1+tick and no_bid + yes_ask <= 1+tick.
                  A violation proves the payload mixes two different snapshots.
      PRICED      every price inside the exchange band. Dead ladder strikes
                  (0 / 0.01) are refused, not treated as a 0 price.
      PRINTED     a last print AND a volume must both exist, with the SOURCE
                  recorded: a print off the live tape beats a REST snapshot.
      SPREAD      the touch is neither zero-width nor absurdly wide.
      SKEW        the YES-implied mid and the NO-implied mid must agree.
      FRESH       measured against the LIVE tick, not against the static
                  market record: no live tick for 15s, or an unchanged REST
                  book for over 2 minutes, is stale and refused.
  * quote_stream.js now overlays the LATEST known book even when the tick is
    old (the REST record is static, so the newest tick is strictly better
    information) and stamps live_tick_at / live_print / live_volume onto the
    quote. The real trade-tape print now also reaches q.last, so the fill
    simulator proves fills against tape prints rather than a REST snapshot.
  * The verdict is made AT THE MOMENT OF THE DECISION, on exactly the prices
    that would be traded: the scanner re-applies the live book and re-verifies
    before it considers a market. A verdict computed at fetch time and used
    30s later is not a verdict, it is a rumour.
  * Every observation is written to facts.db with its source, timestamp and
    verdict, so any decision can be replayed later: "what did the machine
    actually know when it clicked?".
  * New endpoints: /api/data-health (verdict counts, refusal reasons, live
    coverage) and /api/facts?minutes=N (the ledger itself).
  * The market-implied probability (the mid of the REAL touch) is exported as
    implied_yes - the only probability that is a fact rather than a model
    output, and the anchor the machine must be measured against.

MEASURED AFTER THE CHANGE: the good facts are all `kalshi:ws` with ages of
0.4-1.6 SECONDS (real live books: BTC 0.72/0.73, ETH 0.66/0.67, XRP
0.60/0.61, HYPE 0.36/0.37 with real volume), while dead ladders, zero-width
books and stale books are refused by name. The engine did not stop trading:
DRY maker intents kept advancing, which is the proof that the gate refuses
BAD data without refusing the good stuff.

## 2026-11-03 WATCHDOG/KCTL v4 - the recovery loop was BLIND

The v2/v3 watchdog looked responsible but could not do its one job. Its
liveness test opened an async TCP connect and treated "the wait handle did
not signal within 2s" as ALIVE. On Windows a REFUSED loopback connect does NOT
signal that handle either (the fault only becomes visible when you call
EndConnect), so a dead server was reported as "slow but alive" - forever.
Verified on this machine: with DRY hard-killed, the v3 watchdog logged
"mirror=up" every minute for ten minutes. The same bug lived in kctl, so
every stop fell through to the FORCE path - it even reported "graceful
shutdown did not respond" when the graceful shutdown had worked. Force-kill
is what tore state files and disarmed the machine.

v4:
  * DEAD means an explicit ConnectionRefused (SocketErrorCode). A timeout, a
    slow answer or any unknown error means ALIVE - a slow server is NEVER
    killed. That keeps the "do not kill healthy servers" promise without
    blinding the watchdog.
  * HEARTBEAT every pass, so "it did nothing" can never be confused with "it
    never ran".
  * kctl starts the server DETACHED via Win32_Process.Create, so the new
    server cannot die with the shell that launched it, and kai.pid records the
    real NODE pid.

PROOF (controlled failure test, this machine, 2026-11-03):
  02:08:51  DRY hard-killed (SIGKILL: no shutdown, no crash.log exit line)
  02:15:57  watchdog v4: mirror CONNECTION REFUSED (strike 1/2)
  02:17:00  watchdog v4: mirror CONNECTION REFUSED (strike 2/2)
  02:17:02  watchdog v4: confirmed down - issuing GRACEFUL restart
  02:17:28  watchdog v4: mirror restart issued
  DRY back: boots=28, safe_mode=False, source=primary, ALL 9 LANES RUNNING and
  every risk gate intact (floor 0.50, caps 0.70, fair floor 0.62, edge 0.30,
  clip 3) - a hard death no longer disarms the machine.
