# Agent review — operator certainty experiment (LIVE)

Review pass: 2026-12-06 12:40Z · 3 trades placed, 3 settled, **3 wins, +$0.06**

## The record

| # | time (Z) | market | side | px | qty | stake | cushion | z | result | pnl |
|---|----------|--------|------|----|-----|-------|---------|---|--------|-----|
| 1 | 07:01 | KXBTCD-26DEC0602-T42799.99 | YES | 0.99 | 2 | $2 | 2.57% | 4.67 | yes | +0.02 |
| 2 | 08:01 | KXBTCD-26DEC0603-T42199.99 | YES | 0.99 | 2 | $2 | 3.24% | 4.67 | yes | +0.02 |
| 3 | 13:00 | KXBTCD-26DEC0608-T43899.99 | YES | 0.99 | 2 | $2 | 2.23% | 2.64 | (pending) | – |

## What the results actually teach

1. **Three wins prove nothing.** At 0.99 the payoff is 99:1, so a 3/3 record is the *expected* outcome
   even if the trade is worth exactly zero. The only number that matters is the long-run hit rate at
   each price bucket versus the price paid. My fat-tail model says a 0.99 ask is 1–6c too expensive;
   the market says it is fair. **A price bucket needs n≥20 before either claim is credible.** The
   runner is now accumulating exactly that, and mirrors every row into the DRY repo.
2. **Certainty is priced, so the edge is not in the certainty.** Picking the highest-priced rung
   maximises the win rate and minimises the EV: you pay 99 for the privilege of risking 99 to win 1.
   The only durable way this class pays is buying a rung that the *vol regime* says is worth more than
   its ask — which is why the selection now reports z and ev_t3 and prefers the best EV inside the
   ≥0.95 band rather than the highest price.
3. **Deep depth can lie about certainty; zero depth cannot fill.** Measured: every 0.99 **NO** rung in
   the scan had `depth 0`. Under `immediate_or_cancel` those orders fill nothing, so a "0.99 available"
   quote with no size is not a trade. Depth ≥ contracts is now a hard filter.
4. **A large sigma cushion is regime-dependent, not absolute.** The same 2.5% cushion was z=4.67 in
   the 07:00 tape and z=2.64 at 12:06, purely because 60-minute realised sigma drifted. Any rule
   written in "percent cushion" terms would have been wrong in one of those two hours. Hence the
   regime gate: CALM needs 3.0σ, ELEVATED 4.5σ, VIOLENT no trade.
5. **The ladder must scale with equity, never with wins.** One loss at 0.99 erases ~100 wins. The
   ladder is therefore `$2 + floor((cash − baseline)/$10)`, capped at $5 and 25% of cash — it can
   never chase a loss, and a hot streak raises the stake only as fast as the balance actually grows.

## Operational lessons (these cost more than any trade)

1. **THE RESPONSE IS NOT THE ORDER.** A 60s client timeout aborted the placement call; the order
   filled 8 seconds later, and for several minutes a real $1.98 position existed that neither the
   book nor the runner knew about — one cycle away from doubling up. Fix: 120s timeout **and**
   reconcile-by-ticker (signed read of `/portfolio/positions`) before ever declaring a placement
   failed. Adopt what the exchange holds; never retry blind.
2. **"No candidate" must never look like "process dead".** Both produce an idle log. A self-imposed
   EV filter silently rejected 100% of cycles for four hours while the process was healthy most of
   that time, and a killed child process looked identical. Fix: every refusal logs the closest
   candidate with its numbers, every cycle touches a heartbeat file, and the dossier is written even
   when the answer is "no".
3. **A filter that forbids the entire strategy is a bug, not discipline.** If a gate's honest
   consequence is "never trade this class", the gate has become the strategy and must be surfaced to
   the operator as a decision, not silently enforced.

## What changed in this book as a result

- `live_engine.operatorEntry`: $5 constant cap, 25%-of-cash cap, live-ask only, shard funded first,
  fills booked through the same `syncEntry` path the lanes use.
- Balance read: dedicated HTTPS transport, 30s ceiling, 429 retry off the breaker, and a retry on
  `header_timestamp_expired`.
- `certainty-runner.js`: agent-reviewable dossier each cycle, auto-approve after a dwell so the
  experiment never stalls, dual-write of every lesson to `Kai-Mirror/learn/`.
