# OPERATOR_LAWS.md — ABSOLUTE. Not suggestions, not preferences. LAWS.
# Any AI (Cline, successor, or future agent) reading this file is BOUND by it.
# Changing or removing a law requires the operator's EXPRESS written say-so.

## LAW 2026-11-07 — NO FEE-ATTACHED EXITS. EVER. (operator express order)

`stop_loss`, `take_profit`, and `trail_stop` exits are FORBIDDEN on every
book (LIVE and dry/mirror). No AI may add, re-add, revive, or re-enable any
of them — in this repo or any future edit — without the operator's EXPRESS
written say-so recorded in this file first.

**The evidence that made this law** (LIVE book, 190 trades through 2026-11-07):

| exit type      | n   | wins | PnL      |
|----------------|-----|------|----------|
| take_profit+trail | 59 | 59   | +$149.17 |
| stop_loss      | 119 | 0    | -$175.36 |

Stop exits paid a second taker fee to sell noise at the worst moment and
converted bounded 15-minute positions into realized losses. Positions now
RIDE TO SETTLEMENT. The per-order size is the loss limit.

**Runtime enforcement:** `OPERATOR_LAW.assertNoFeeExit(reason)` (server.js)
throws on any exit reason outside: `settled`, `manual`, `hold_rule*`,
`flatten_feed_death`. The guard lives at the only real-money exit chokepoint
(`live_engine.js exitPosition`). Paper book mirrors the live law exactly.

## LAW 2026-11-07 — DATA-BUY DOCTRINE (operator express order)

The LIVE book is a DATA-COLLECTION instrument. Entries are intelligent small
buys that are non-painful to lose entirely: per-order cap $0.50 (OPERATOR
ORDER 2026-11-04, `effectiveClip()`), hold to settlement, total loss bounded
by entry cost. The product is EVIDENCE — settled facts that calibrate the
vaccine, graduate the certainty lane, and feed the super-detective. Wins are
the byproduct of knowing what not to do.

## LAW 2026-12-08 — NO HOUR BLOCKING. EVER. CURE IT WITH SMARTER. (operator express order)

**The clock is not a gate.** No hour of the UTC day may be refused, masked, "toxic-listed",
shadowed-instead, or disabled — for the whole book or for one lane. The operator's words: *"also
matter of LAW there is no such thing as hour blocking, we cure it with smarter to overcome any hour
issue."*

**Why.** Measured on 662 settled rows since 2026-12-01, the four globally blocked hours OUT-EARNED
the hours that were allowed:

| cohort | n | win% | c/ct | net |
|---|---|---|---|---|
| blocked (0, 4, 7, 20Z) | 90 | 54.4% | **+0.054** | +$5.15 |
| allowed | 572 | 56.6% | +0.029 | +$17.66 |

**20Z was the best hour in the whole book** (n=36, 69.4% win, +0.148 c/ct, t=1.99) and 00Z second
(n=22, +0.154) — both switched off. Only 04Z and 07Z genuinely lost, 32 trades bundled with 58
profitable ones. A calendar mask cannot see that; it was cancelling the winners with the losers and
calling it risk management.

**The cure is measurement, not prohibition.** Every hour is priced by
`hour_law.js` — the **HOUR EDGE GOVERNOR**:

- Each UTC hour (and each `lane|hour` pair) is measured on its own settled rows.
- A toxic hour earns **smaller size** (`W_TOXIC` = 0.40), a weak one `W_WEAK` = 0.70, everything else
  full weight. It is **CLAMP ONLY**: it shrinks, it never blocks, and it never returns zero — a lane
  at one contract is still trading and still buying the evidence that can promote the hour.
- Thresholds demand `MIN_N` settled trades and `TOXIC_T` before a single contract is withheld, so no
  hour is ever downsized on three lucky losses.
- A bad hour is therefore *survived at minimum cost and measured continuously*, and the moment its
  record turns it gets its size back with no one having to remember to switch it on again.

**What is forbidden:**
- `trading_hours.blocked_utc` with anything in it (and the code no longer carries a `[21,23]` default).
- `edge_law.HOUR_BLOCK` / any per-lane hour mask.
- `hour_blocked_refused` as a refusal reason. It may only ever be a log of a law violation.

**Runtime enforcement:** `edge_law.hourBlockedFor()` returns `false` unconditionally;
`server.hourBlockedUtc()` returns `null` unconditionally; `live_engine` has no hour veto left in the
entry path; `hour_law.test.js` proves no hour is blocked and every hour is priced above zero.

## LAW 2026-12-08 — NO LANE KILLING. HOSPITAL, CURE, RETURN. (operator express order)

**A lane is never retired, disabled, switched off, or abandoned by an AI. EVER.** Not by
`bandFor()` returning `null`, not by `rehab.halt()`, not by a config edit, not by "it keeps losing".
The operator's words, which are the whole law: *"make it a matter of LAW that we dont kill lanes we
code hospital them for the cure and return them to win big."*

**The only legal treatments of a losing lane:**

1. **ADMIT IT.** A lane whose settled record turns negative is admitted to the hospital. Admission
   means **evidence probation: one contract, ordinary gates, no DNA invented.** It keeps trading,
   because a lane that is forbidden to trade can never produce the evidence that cures it.
2. **DIAGNOSE IT.** The hospital mines that lane's OWN settled rows for a price/edge window that is
   positive in both halves, out-of-sample. A DNA is a *prescription*, not a punishment.
3. **RETURN IT.** When its cohort proves out, the lane leaves the ward and gets its size back —
   full weight in `size_law`, the learner boost, the alpha qty ceiling. **"Return them to win big"
   is part of the law**: a lane parked at one contract forever is a lane that was killed slowly.

**What is forbidden:**

- `retired`, `disabled`, `killed`, `hospice` as a terminal state. (There is no hospice. There is a
  ward with a discharge date.)
- An agent toggling a lane off for any reason. `ls.running` belongs to the OPERATOR's button
  (2026-10-27 law) and to no one else.
- Leaving a lane `halted` with no re-diagnosis path. `rehab.evaluate()` must always be able to bring
  it back, and a no-DNA diagnosis must RELEASE it to probation rather than park it.
- Deleting a lane's history to make a number look better. The losses ARE the diagnosis.

**Why this is a law and not a preference.** Measured on this book: `btc_1h_updown` was at one point
reported "no DNA replays +EV out-of-sample" on a sample that was 93% `stop_loss` exits the EXIT LAW
has since deleted — the lane was one signature away from being cut on evidence describing code that
no longer runs. It is now the most profitable lane in the book (+$16.36 net, 64.9% win, t=3.21).
A retired lane cannot learn, cannot be measured, and cannot come back.

**Runtime enforcement:** `edge_law.bandFor()` can never return `null`; `edge_law.test.js` asserts
every known lane is alive at a real band. `rehab.release()` is the no-DNA path, and
`rehab.test.js` asserts a lane with no +EV DNA is RELEASED to probation, never halted.

## LAW 2026-12-09 — SIZE TO THE MEASURED EDGE, AND BRAKE THE DRAWDOWN

Found by a sandbox campaign: **5 walk-forward folds, 521 settled rows, sequential compounding.** In
this book every in-sample "improvement" from earlier sessions had flipped sign out of sample, so the
sandbox was built to refuse a result unless it survives EVERY fold.

**Two things were tested and one thing was proven.**

**REFUTED — there is no selection filter left to add.** Every price floor, price cap, edge floor,
discount floor, fair floor and fair ceiling was re-run on top of the gates that are already live, with
strict fold counting. The answer was *no robust filter*. The one that looked best (`edge >= 0.05`,
"4/5 folds") was **one fold carrying the whole result** — folds 3 and 4 were no-ops and fold 5 alone
supplied the +$5.05. Counting a no-op fold as a win is how a real bug hid inside a fake result; the
harness now counts only strictly positive deltas. **Do not re-add an edge floor without a filter that
is positive in every fold.** The current gates already select well: the book as they trade it runs
59.0% win against a 12% Kelly, i.e. roughly **+5 c/ct**.

**PROVEN — stake each lane by its own edge, and brake when the book is underwater.**

1. **PER-LANE KELLY.** Flat staking is wrong in both directions: it starves the winner and over-bets
   the losers. Identical trades, identical order, only the allocation changed:
   `flat 3%` → $4.36 final; `per-lane half-Kelly` → **$21.62 final**. The winner is sized by its own
   measured edge; every negative-Kelly lane stays at evidence size.
2. **DRAWDOWN BRAKE.** Kelly is growth-optimal only while the edge estimate holds. The real danger is
   a loss cluster arriving while staked large — and this book has lived one (47% peak-to-trough,
   exactly the $41 → $32 the operator watched). The brake halves the stake 10% below the high-water
   mark and quarters it at 25%, restoring automatically on recovery.

**The test that makes the brake a brake.** It had to beat a plain size cut on BOTH axes, not merely
feel safer:

| scheme | final | max drawdown |
|---|---|---|
| no brake (per-lane Kelly as shipped) | $9.05 | 47.1% |
| flat 0.75× size, no brake | $5.59 | 37.6% |
| **brake at 10% drawdown** | **$8.36** | **31.7%** |

It gives up 7.6% of the money to remove 15.4 points of drawdown, and it beats a flat deleverage on
both axes — which is the only reason it is worth having.

**The law, and its limits:**

- Sizing follows the **measured** edge per lane. Raise a lane only when its OWN record rises. The
  Kelly numbers are evidence, not a target.
- The brake is **CLAMP ONLY**: it shrinks an order, never adds one, and **never returns zero**. A lane
  at one contract is still trading and still buying the evidence that can restore its size. This is
  the NO LANE KILLING law (2026-12-08) applied to sizing — the brake must never become a soft kill
  switch. `drawdown_brake.test.js` asserts the multiplier can never be zero for any input.
- A garbage or unreadable reading is a **no-op, not a brake**. The first version of `applyBrake()`
  let a `-5` multiplier fall through to the one-contract floor; the test caught it. An unreadable
  reading must fail OPEN.
- Full Kelly is **not** the target. The sandbox showed 2× Kelly compounds to ruin (−24%, 91.6%
  drawdown), and 1× Kelly still carried a 67.9% drawdown. Per-lane half-Kelly plus the brake is the
  setting that survived.

**Runtime enforcement:** `drawdown_brake.js`, wired into `live_engine.js` after the hour governor and
before the audit log; `dd_peak` ratchets up only. `drawdown_brake.test.js` asserts the curve, the
one-contract floor, the garbage-in no-op, and that a 6-loss cluster from $40 ends higher with the
brake on. `lane_kelly.test.js` asserts the per-lane sizing chain.

## LAW 2026-12-09 — ONE SERVER ONLY, AND THE SURVIVOR IS THE WINNER

The operator's words, which are the whole law: *"make sure the imperial LAW of only one server can
ever be running at a time hardwired, make the winning server that feeds wins to my phone be the one
that lives."*

**Why it had to move into `server.js`.** The one-server rule already existed in `ops/live-guard.ps1`
and `start-live.ps1` — but those only discipline the **launchers**. A bare `node server.js`, a second
checkout, a scheduled task, or an operator double-click all bypass them completely. Two live engines
on one account means **two order placers**, two writers on `state.json` and `trading.db`, and
double-counted P&L. The guarantee has to live in the process that trades.

**The rule, and every branch of it** (`single_instance.js`, acquired before `boot()`):

| state of the incumbent | what the newcomer does |
|---|---|
| alive **and answering** | **REFUSES** and exits (code 2) |
| alive, heartbeat fresh, not answering yet (still booting) | **REFUSES** |
| **dead** | **TAKES OVER** |
| alive but **wedged** (heartbeat stale, nothing answering) | **TAKES OVER** |
| lock file unreadable **but something is serving** | **REFUSES** |
| lock file unreadable and nothing is serving | **TAKES OVER** |

**The incumbent is never killed by this module.** A newcomer refuses to start; it does not evict.
That is what makes "the winning server is the one that lives" true *by construction*: whoever is up
and serving keeps the account, and only a demonstrably dead or wedged process loses it. The port bind
(`EADDRINUSE`) is the second lock underneath, now explicit rather than an accident of the top-level
`uncaughtException` handler.

**Proven, not assumed.** A second `node server.js` was started against the live book and refused:

```
[single-instance] REFUSED: pid 5312 is already SERVING the book. ONE SERVER ONLY - this process exits.
```

Only the original pid remained, and the incumbent stayed healthy throughout.

**Escape hatch:** `KAI_FORCE_SINGLE=1` for the operator. `crash.log` records every
`SINGLE_INSTANCE_ACQUIRED` / `SINGLE_INSTANCE_REFUSED` with the pid.

**A bug this found on the way, which matters more than the law.** Testing the guard exposed that a
duplicate boot **rotates the Kalshi signing key**, and that `KALSHI_LIVE_KEY_SLOT=4` in `master.env`
pointed at `KALSHI_KEY4_ID`, which returns **HTTP 401 `authentication_error` on every signed call** —
including `/portfolio/balance`. This book is **fail-closed on cash**, so the next restart would have
silently stopped trading entirely. It was found only because the limit is now enforced *before*
`boot()`. Two fixes:

1. `master.env` reverted to the working key (`KALSHI_API_KEY_ID = dc817127…`), backed up first.
2. `kalshi.js` → `isUsablePem()`: `keyFromSlot()` only tested `if (!pem)`, and master.env carried
   `KALSHI_KEY3/4/5_PRIVATE_KEY` as **exactly 27 characters** — the bare header
   `-----BEGIN PRIVATE KEY-----` with no body, which is truthy and therefore passed. It now requires a
   real key body, so a placeholder can never rotate the money book onto an unusable key. The existing
   comment already claimed "a typo must not leave the money book unable to sign at all"; this is the
   check that makes that claim true.

**Runtime enforcement:** `single_instance.js` + `single_instance.test.js` (11 assertions covering
every branch above, including "a stale release must never delete the current owner's lock").

### ONE BOOK PER ACCOUNT — the cross-machine half (operator ruling 2026-12-09)

The operator ruled: **this machine (Kai-LIVE, port 8788) owns the account**, the other machine is to be
shut down, and a second machine must never trade the account again.

**The honest limit, stated plainly: software on machine A can never stop machine B.** Three mechanisms,
in order of strength (`account_lock.js`):

1. **THE ONLY ABSOLUTE LOCK IS KALSHI-SIDE.** Revoke the other machine's API key in the Kalshi
   dashboard. It then physically cannot sign an order. Everything else here is detection and
   coordination around that fact — **not** a substitute for it.
2. **THE LEASE** (`account.lock`) is real enforcement when the machines share a filesystem — point
   `KAI_ACCOUNT_LOCK` at a network path. This machine's `D:\` is **local**, not shared, so with the
   default path it is local-only. A fresh foreign lease refuses this book; a **stale** foreign lease
   (3 min) does not hold the account forever.
3. **THE SENTINEL** works with **no cooperation at all**, and is what actually answers the operator's
   complaint. It compares the exchange's own record of what the account holds against this book's
   **authorship**. A position this book merely *adopted* is by definition one we did **not** place, so
   it counts as FOREIGN. Adoption used to be a quiet log line — which is exactly why
   *"my phone got a slew of win notif and the tape here knows nothing of it"* was mysterious. It now
   fires a named alarm, with the remedy, in `crash.log` and as `foreign_account_activity`.

**Evidence this responds to, already written in the repo before the operator reported the symptom** —
`kalshi.js`:

> "it also competes with **ANOTHER MACHINE still using the same key** … **WIN notices for trades
> neither book placed**"

**Order of enforcement at boot** (each before `boot()`, so a refused instance does no work):
`single_instance` (this machine) → `account_lock` (this account) → port bind → `boot()`.

**Runtime enforcement:** `account_lock.js` + `account_lock.test.js` (a foreign fresh lease refuses; a
stale foreign lease does not block forever; our own restart re-acquires; force overrides; release
removes only our lease; a machine id is a stable hash, never a hostname).

## Pre-existing standing laws (unchanged)

- **Operator button law (2026-10-27):** lane button push is immediate,
  absolute, forever. No supervisor/auto-restart/watchdog may contravene.
  See `OPERATOR_LAW` in server.js.
- **Evidence law (TRANSFORMATION.md):** trading rights are EARNED from
  settled-outcome verdicts. Settled evidence is NEVER deleted (the 190 losing
  live trades ARE the midbook-REFUTED verdict).
- **Git is manual (2026-11-07):** no auto-push tasks. Pushes are an operator-
  supervised ritual, both repos together.
