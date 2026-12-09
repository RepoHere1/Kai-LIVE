# AWAKEN (LIVE book) — read this before touching anything

This folder is **real money**. The full awakening document lives in the other repo:
`Kai-Mirror\AWAKEN.md`. Read that one first; this file is what is specific to LIVE.

## LAW 2026-12-08 — NO HOUR BLOCKING. THE CLOCK IS A PRICE, NOT A GATE.

**There is no such thing as hour blocking.** No UTC hour may be refused, masked or switched off, for
the whole book or for one lane. Operator, verbatim: *"also matter of LAW there is no such thing as
hour blocking, we cure it with smarter to overcome any hour issue."*

Why: on 662 settled rows the four blocked hours (0, 4, 7, 20Z) **out-earned** the allowed ones —
+0.054 c/ct vs +0.029. 20Z was the best hour in the book (n=36, 69.4%, t=1.99) and it was off.

The cure is `hour_law.js` — the HOUR EDGE GOVERNOR. Each hour (and each `lane|hour`) is measured on
its own settled rows; a toxic hour trades at **40% size**, a weak one 70%, everything else full. It is
**clamp only**: shrink, never block, never zero. A bad hour is survived at minimum cost and measured
continuously, then gets its size back automatically. See `/api/hours`.

Enforced: `edge_law.hourBlockedFor()` → always `false`; `server.hourBlockedUtc()` → always `null`
(its old hidden `[21,23]` default is gone); no hour veto remains in `live_engine`; `hour_law.test.js`
proves 23 lanes × 24 hours are none of them refusable.

## LAW 2026-12-08 — NO LANE KILLING. HOSPITAL, CURE, RETURN.

Before you tune anything here: **you may not kill a lane.** Not by retiring it, not by zeroing it,
not by turning it off because it "keeps losing". The operator's order, verbatim: *"make it a matter
of LAW that we dont kill lanes we code hospital them for the cure and return them to win big."*

A losing lane is **admitted** (1 contract, ordinary gates, no DNA invented), **diagnosed** (its own
settled rows mined for a DNA that is +EV in both halves out-of-sample) and **returned** (discharged
back to full size once its cohort earns `DISCHARGE_EV`/ct over `DISCHARGE_N` trades).

Why it is law and not taste: `btc_1h_updown` once read "no DNA replays +EV out-of-sample" on a
sample that was 93% `stop_loss` exits the EXIT LAW has since deleted — one signature from being cut
on evidence describing code that no longer runs. It is now the most profitable lane in the book
(+$16.36, 64.9% win, t=3.21). A retired lane cannot learn, cannot be measured, and cannot come back.

Enforced in code, not in prose: `edge_law.bandFor()` cannot return `null`; `rehab.release()` is the
only sentence and `halt()` is a shim that reroutes into the ward; `lane_law.test.js` sweeps 12
catastrophically losing lanes through the real gate and asserts **0 killed**. See `OPERATOR_LAWS.md`.

## This book, right now (2026-12-03 handoff)

```
branch      main            last commit 8399189
port        8788            start .\start-live.ps1
balance     $2.5551         2 open positions
settled     265 all-time    75 today
today      -7.35 c/ct  38.7% WR  t=-1.34  CI [-18.1, +3.4]  -> NOT significant
```

The paper book, same night: **+6.41 c/ct, n=1,097, t=4.50 — significant, $8,795.80.**
Both books run **line-identical brains** (295 lines each; 18 diff lines are comments). Whatever
separates them is inputs, timing or noise — **not the model and not the gates.**

## What is NOT in git — copy by hand or this book wakes up blind

- `D:\master.env` — all credentials. LIVE uses `KALSHI_LIVE_KEY_ID` / `KALSHI_LIVE_PRIVATE_KEY`
  (`dc817127…`). DRY uses its own key (`51bcf00e…`, Ed25519) from `KALSHI_DRY_KEY_ID`.
- `D:\kalshi_dry_key.pem` — the paper key; if missing, DRY falls back onto the live key and they
  fight over the account's token bucket again.
- **`state.json`** — positions, orders, runtime, cash anchor. Losing this loses what the book owns.
- **`trading.db`** — the settled ledger. `gateadj` and `autopsy` read it.
- `npm install` (no `node_modules` in git).

## LIVE-only laws and traps (all measured, all written into the code)

1. **Signed bucket = 10 tokens, one `/portfolio/balance` costs all 10** (`x-ratelimit-limit: 10`,
   `x-ratelimit-cost: 10`, reset ~1 s). `kalshi.raw()` serialises signed calls **2.6 s** apart.
   The limit is **per account**, so a second key alone does not fix it — the paper book had to
   stop refilling at 50 tokens/s.
2. **Sizing reads the shard map, not `cash`.** `usable = shardBalance(target) + movable −
   pending − 0.10`. With no REST read in-process the map is empty and an $11 account prints
   `$-0.10 usable` while every lane refuses. The bounded anchor (`cash_trust_stale_min`, 30 min)
   restores `bal.breakdown` alongside `cash` — this is what made LIVE trade at all.
3. **Per-lane `max_price` in `state.lane_configs` silently overrode `runtime.max_price`.**
   Removed from all nine lanes on 2026-12-03; one knob governs now.
4. **Real fees are booked by the exchange — never fabricate them here.** `fees.js` is DRY-only.
5. **EXIT LAW is armed**: `bookLiveExit`, `closeLivePosition`, `closeAllNoPosition` all call
   `EXIT_LAW.assertHold()`. Only settlements/voids pass. Do not add a stop or a take-profit.
6. **ORANGE MEANS A NEW REAL OPEN, AND NOTHING ELSE** (operator law, 2026-12-04). The tape's
   orange is `#FF7200` = (255,114,0) and it is **exclusive to a new opening on the real Kalshi
   account**. The trap: the no-VT fallback remaps a palette slot, and the previous code remapped
   slot 14 (`Yellow`) — which the DETECTIVE hourly line prints in — so that line was silently
   orange too. The remap now owns slot 1 (`DarkBlue`), which no line uses, and `LineOrange` has
   exactly one call site: a newly-seen position id from `/api/tape-snapshot` → `opens` (every
   open position the account holds, all strategies — lanes included, which the tape previously
   never announced at all). Never spend this colour on a signal, a shadow, or a status line.
7. **Read budget is ~17.6 tokens/s for the whole account, shared by both books.** Proved by the
   429 headers (`cost=50`, `reset=2.84`), not by `/account/limits`. A 50-token `/markets` read is
   the atomic unit, so a bucket cap under 50 can never issue one. Split 8 t/s + 8 t/s; when DRY
   took 15, LIVE's balance read 429'd and the cash anchor went 18 minutes stale, hiding $1.90.

## Current gate state — released on operator instruction, UNPROVEN

```
price corridor     0.15 - 0.99   (edge_law.js; was 0.15-0.49)
cluster_cap        6             (runtime; was a hard 2)
max_exposure_pct   0.99          (was 0.5)
max_order_dollars  1             (deliberate: one contract at this balance)
tiny_max_pct       0.30
all_no_live        true          (the lane is no longer dry-only)
rehab_dna_enforce  false         (probation lanes run on ordinary gates)
yes_min_edge       0             (removed; it rested on unstable evidence)
```

Restoring the old behaviour is a config edit, not a code change:
`max_price → 0.49`, `cluster_cap → 2`, `max_exposure_pct → 0.5`.

Above 50¢ the 1,444-trade table reads **−$100.43**, and the cluster cap existed because
correlated same-round entries settle together. Both were released anyway, on instruction.

## Judge it, don't argue with it

```powershell
node gateadj_run.js report          # experiments + the 14-hypothesis register
node gateadj_run.js eval --all      # needs 30 settled trades before a verdict
node gateadj_run.js autopsy         # per-trade molecule, identity closes on LIVE rows too
node gateadj.test.js ; node autopsy.test.js
```

`gateadj/experiments.json` here is **LIVE's own** ledger — do not copy DRY's experiments into it.
Claims carry across as hypotheses with verdicts stripped; a conclusion reached on the paper book
is not evidence on this one.
