## 2026-12-06 14:37Z — SPEED PASS (operator: "speed up making the money")

**Evidence that speed must come from price, not just frequency.** Trade #4 bought at **0.96** instead
of 0.99 and won **+$0.08** on the same $2 — four times the profit of a 0.99 win. Paying 0.99 caps your
upside at 1c per contract by construction. So "faster" means *more +EV cycles*, not more 0.99s.

**What changed**

| lever | before | now | why |
|---|---|---|---|
| cycle length | hourly `KXBTCD` scanned first | **15-minute series first** (`KXBTC/ETH/XRP/HYPE/SOL/DOGE 15M`), hourly as fallback | 4x the settlements per hour |
| price band | >= 0.95 only | **>= 0.80**, but 0.80–0.95 allowed **only** with `ev_t3 >= +2c` | below 0.95 is where edge exists; the fallback stays strict |
| stake | $2 base | **$4 base**, capped by $5 constant and 25% of cash (binding: `stake=$3.7` today) | size follows equity, never a martingale |
| vol model | BTC sigma applied to every asset | **per-asset sigma** (60s cache) | ETH/XRP/HYPE run 1.2–1.5x BTC; using BTC's vol overstated their safety |

**Bug caught while doing it:** my own ladder tool priced an ETH strike against BTC spot (3150%
"cushion"), which exposed that the runner was sizing every asset on BTC's sigma. Wrong-direction error
— a cushion looks fatter than it is — so per-asset sigma went in before any size increase.

**Honest expectation.** Win sizes go from ~2c to ~4–8c per contract and cycles from 1/hour to ~4/hour,
so throughput rises roughly 15–25x. Losses rise the same way: at 0.96 a loss costs $2.88 instead of
$1.98. The mitigation is unchanged and non-negotiable: sigma floor by regime (3.0/4.5/none), learned
cushion floor after any loss, depth >= contracts, and the ladder capped at 25% of cash.
