# AWAKEN (LIVE book) — read this before touching anything

This folder is **real money**. The full awakening document lives in the other repo:
`Kai-Mirror\AWAKEN.md`. Read that one first; this file is what is specific to LIVE.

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
8. **A FENCED LANE IS NOT A BLEEDING LANE.** `all_no_markets` shows `-$35.92 (n=186)` in the union
   and it looks like the worst book in the system. It is not trading at all: every one of those
   186 trades is from 31 Oct-3 Nov, its hard ENTRY FLOOR LAW is 0.50 while its own price caps are
   0.49 (`max_no_price` / `max_yes_price`), so **no candidate can ever be eligible** — the fence
   doing exactly what it was built to do after a 1,408-row shadow ledger showed sub-0.50 bled
   -11.24 c/ct. The server now publishes `books.all_no.{last_trade_at,idle_days,fenced,fence}`
   and the tape prints `FENCED 31d` beside the number. Before you "fix" a loss, check its age:
   174 of those 186 exits were `stop_loss`/`take_profit`/`trail_stop`, i.e. the very paths the
   EXIT LAW has since deleted, so the figure measures code that no longer runs.
   To re-arm it, the operator consciously raises the caps to >= the 0.50 floor (pre-register the
   hypothesis first, per law 5) — never by lowering the floor.
   **RE-ARMED 2026-12-04 under pre-registration `allno-rearm`** (`node gateadj_run.js report`).
   There were TWO fences, and the second was arithmetic, not policy:
   (a) the caps (0.49) sat below the floor (0.50) — now both caps are 0.70;
   (b) `q2 = floor($0.50 budget / price)` is ZERO for any price above 50c, so lifting the caps
       alone re-armed the lane ON PAPER ONLY (`too_small=2` on the first scan). The row generator
       now emits the same ONE contract the engine's TINY-ACCOUNT MINIMUM would take.
   What remains is selectivity, not a fence: the lane scans ~1,200 markets and refuses almost all
   of them at `tau` (only 30s-1h contracts), `fair_bounds` (0.10-0.90) and the evidence band
   `min_fair 0.62 / max_fair 0.75` (fair .80+ won 50%, .55-.60 won 0/8, .62-.75 won 72.5%). Every
   refusal is now counted and published at `/api/no-lanes` → `scan`, so "no candidates" is a
   funnel you can read instead of a mystery. Judge it ONLY on trades settled after the re-arm.
9. **SOMEONE ELSE IS USING THIS ACCOUNT'S KEY (2026-12-05, unresolved - check this first).**
   With the LIVE server fully STOPPED and nothing on this machine touching Kalshi, key
   `dc817127...` still read `429, remaining=6, reset=0.4s` - a 10-token bucket that refills in
   0.4s cannot be at 6 after 90 idle seconds unless something remote is spending it. Our own
   process used only **0.7 signed calls/min** in the same period, so it was never us. The operator
   also received WIN notifications for trades this book has no record of, which is consistent with
   a second live instance trading the same account from another machine.
   Consequence: every 429, every cashless fail-closed stretch and every "balance stale" mystery on
   this book traces back to a budget we do not control. **Rotate `KALSHI_API_KEY_ID` before
   anything else** and move LIVE onto one of the spare keys (`KALSHI_KEY3/4/5`, Ed25519, already in
   `D:\master.env`, signing support added to `kalshi.js` on 2026-12-05). `accounts.live_reads` is
   wired and gated behind `USE_READ_KEY` in `kalshi.js`.
   Diagnostics: `GET /api/ops/signed?window_ms=600000` lists every signed call with its route and
   slot wait - our own usage is measured there, so it can always be compared against the 429s.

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
