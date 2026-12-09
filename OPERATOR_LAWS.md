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

## Pre-existing standing laws (unchanged)

- **Operator button law (2026-10-27):** lane button push is immediate,
  absolute, forever. No supervisor/auto-restart/watchdog may contravene.
  See `OPERATOR_LAW` in server.js.
- **Evidence law (TRANSFORMATION.md):** trading rights are EARNED from
  settled-outcome verdicts. Settled evidence is NEVER deleted (the 190 losing
  live trades ARE the midbook-REFUTED verdict).
- **Git is manual (2026-11-07):** no auto-push tasks. Pushes are an operator-
  supervised ritual, both repos together.
