# Kai-LIVE — the real-money book

Kalshi crypto (BTC/ETH/XRP/HYPE 15m + 1h up/down) live trading engine.
Node.js, zero build step, one process, one port: **8788**.

## Operator law (read first)

`OPERATOR_LAWS.md` is binding, not advisory:

1. **NO fee-attached exits, ever.** `stop_loss` / `take_profit` / `trail_stop`
   are forbidden — enforced at runtime by `OPERATOR_LAW.assertNoFeeExit()`
   placed at the single real-money exit chokepoint (`live_engine.exitPosition`).
   Positions ride to settlement. Size is the loss limit.
2. **Data-buy doctrine.** Per-order cap $0.50 (`effectiveClip`), ride to
   settlement, evidence is the product.
3. **NO LANE KILLING — hospital, cure, return** (2026-12-08). A lane is never
   retired, disabled or halted. A losing lane is *admitted* to evidence
   probation (1 contract, ordinary gates), its own settled rows are mined for a
   DNA that is +EV out-of-sample, and when its cohort earns `DISCHARGE_EV`/ct
   over `DISCHARGE_N` trades it is *discharged back to full size*. Enforced by
   `edge_law.bandFor()` (can never return `null`), `rehab.release()` (no halt
   path exists), and `lane_law.test.js` (12 doomed lanes, 0 killed).
4. **NO HOUR BLOCKING — the clock is a price, not a gate** (2026-12-08). No UTC
   hour may be refused, masked or disabled, book-wide or per lane. Each hour is
   measured on its own settled rows and a toxic one trades at 40% size
   (`hour_law.js`, `W_TOXIC`) — never at zero contracts. Enforced by
   `edge_law.hourBlockedFor()` returning `false` unconditionally,
   `server.hourBlockedUtc()` returning `null` unconditionally, and
   `hour_law.test.js` (23 lanes × 24 hours, none refusable).

Removal or change of any of these requires the operator's express written order.

## Architecture (what each file is FOR)

| File | Purpose |
|---|---|
| `server.js` | HTTP API + dashboard + lane orchestration + boot wiring |
| `live_engine.js` | Real-money order path (entries, settlement exits, law chokepoint) |
| `kalshi.js` | Signed Kalshi REST client, cache + rate/429-aware |
| `kalshi_ws.js` | Kalshi market websocket feed |
| `kalshi_stream.js` | Kalshi account/order stream |
| `coinbase_ws.js` | Coinbase spot websocket (fair value / settlement truth) |
| `perp_feed.js` | Perp basis feed |
| `quote_stream.js` | Quote aggregation for scanners |
| `series_kind.js` | Series taxonomy (15m vs 1h etc.) |
| `certainty.js` | Certainty lane: WS-verdict favorite harvesting |
| `conviction.js` | Conviction press sizing from settled-trade evidence |
| `calibration.js` | The vaccine: model calibration vs outcomes |
| `data_facts.js` | Settled-trade fact store (detective input) |
| `alpha_gate.js` | Promotion gate: nothing runs live without dry evidence |
| `hold_rule.js` | Hold-window rules (allowed exit reasons) |
| `brain_live.js` + `kilo.js` | LLM advisor + its client (recommendations only) |
| `detective.js` | Always-on edge miner (own db + Kalshi/Polymarket/Manifold), walk-forward verified, NEVER trades |
| `live-home.html`, `chart.umd.min.js`, `static/` | Dashboard (10 lane cards incl. certainty) |
| `ops/kctl.ps1`, `ops/watchdog.ps1` | Canonical process control + watchdog |
| `tools/` | Operational probes + `fetch-shards.js` (shard account bootstrap) |

## Running

```powershell
# canonical control
powershell -File ops/kctl.ps1 live restart
# root operator handle (process control via kctl + lane on/off; kai.ps1 is a
# shortcut that forwards to kai-live.ps1)
.\kai-live.ps1              # status: server + all lanes
.\kai-live.ps1 on | off     # all lanes on/off (or one: .\kai-live.ps1 on btc_updown)
# dashboard
http://127.0.0.1:8788/
# live tape (DETECTIVE line included)
powershell -File tape.ps1
```

## API highlights

`/api/health` · `/api/strategies` (10 lanes) · `/api/certainty` ·
`/api/detective` (edge-miner findings) · `/api/ops/sync-cash` ·
`/api/no-lanes/book`

## Tests

```bash
node hold_rule.test.js        # hold-window rules
node ledger.test.js           # ledger arithmetic
node alpha_gate.test.js       # promotion gate
node drawdown_brake.test.js   # sizing brake: shrinks risk, never blocks a lane
node lane_kelly.test.js       # per-lane Kelly sizing chain
node single_instance.test.js  # ONE SERVER ONLY: every refuse/take-over branch
node account_lock.test.js     # ONE BOOK PER ACCOUNT: lease + foreign-trade sentinel
node log_rotate.test.js       # crash.log rotation: archives, never truncates
```

## crash.log rotation (2026-12-09)

`crash.log` carries the crash-witness, which appends an `ALIVE` line every 30s. Nothing ever rotated it,
so it reached **4MB** (~2,880 lines/day, unbounded) — every diagnostic search had to scan 4MB (commands
grepping the logs began timing out) and real `EXIT`/`REFUSED` records were buried under millions of
heartbeats.

All writers now go through `log_rotate.appendLine()`: it **archives** the file to a timestamped
`crash.log.<ISO>.old` and prunes only the **oldest** archives (`keep: 3`), so genuine crash records are
never overwritten to make room for heartbeat noise. Cap: 2MB. Inspect current state with
`node -e "console.log(require('./log_rotate').status('crash.log'))"`.

## Sizing law (2026-12-09) — per-lane Kelly + drawdown brake

Size follows each lane's **measured** edge, and the stake is braked while the book is underwater.

- `lane_pos_cap_pct` in config sets a **per-lane** Kelly cap (`btc_1h_updown` 0.08, `eth_updown`
  0.06, `xrp_1h_updown` 0.055, global 0.03 fallback). A flat cap starves the winner and over-bets
  the losers; identical trades with only the allocation changed gave `flat 3%` → $4.36 vs
  `per-lane half-Kelly` → **$21.62**.
- `drawdown_brake.js` halves the stake 10% below the equity high-water mark and quarters it at 25%,
  releasing automatically on recovery. **Clamp only** — it can shrink an order, never add one, and
  never returns zero, so no lane is ever soft-killed. `state.dd_peak` ratchets up only.
- It earns its place by beating a plain deleverage on **both** axes: no brake $9.05/47.1% drawdown,
  flat 0.75× $5.59/37.6%, brake-at-10% **$8.36/31.7%**.
- Full Kelly is *not* the target — 2× Kelly compounds to ruin (−24%, 91.6% drawdown).

## Selection is already tight (2026-12-09, refuted)

A 5-fold walk-forward sandbox over 521 settled rows (`tools/sizing-sandbox/`) found **no robust
selection filter left to add**: every price floor/cap, edge floor, discount floor and fair
floor/ceiling failed to beat the current gates in all folds. The best-looking candidate
(`edge >= 0.05`) was a single fold carrying the result — the other folds were no-ops. The gates as
they stand run 59.0% win ≈ **+5 c/ct**. Re-run the sandbox before adding any new filter.

## Transmission gate (operator order 2026-11-08)

Live order transmission to Kalshi is **OFF** (`state.transmission_enabled`,
default false, fail-closed). Everything else runs perfectly: lanes scan, size,
decide; settlement, ledger, WS and cash ops all live. Chokepoints:

- `kalshi.js placeOrderV2/cancelOrderV2` throw `KAI_TRANSMISSION_OFF` before any HTTP.
- `live_engine openEntry` converts every would-be order into a **shadow**
  (full context: fair, sigma, tau, strike, spot) settled against the real result.
- Flip: `POST /api/ops/transmission {"enabled":true,"confirm":"TRANSMISSION"}`.
- Regression: `node test-transmission-gate.js` (4/4).

## SHADOW 2.0 + trading-hours law (2026-11-08)

- **Fast settle** (30s tick): when a shadow's window closes (ts+tau), Coinbase
  spot truth settles it (`close >= strike => YES`, the detective's own-db rule).
  Kalshi's later finalize cross-checks; conflicts log `shadow_settle_conflict`.
- **Zombie sweep**: pendings closed >2h and unpriceable get `outcome=-1`
  (abandoned sentinel — excluded from stats and the boot backfill).
- **Scoreboard** `GET /api/shadow`: expectancy (cents/contract) per hour, lane,
  price-band and side from settled rows — the promotion dossier.
- **Hours law**: 21Z/23Z entries refused (detective: toxic cells), still
  shadowed. Config `state.runtime.trading_hours.blocked_utc` (empty = off).
- Cash-unavailable no longer stops evidence: with transmission off, lanes
  still reach the gate and shadow (429-storm lesson, applied).

## Hygiene law (2026-11-07)

Session debris (one-off fix scripts, probe droppings, snapshot dumps) is
never committed — `.gitignore` enforces the patterns. Git history keeps
everything removed in the 2026-11-07 purge if archaeology is ever needed.
The 190 losing trades and 136 calibration rows are DATA LAW: never delete.
