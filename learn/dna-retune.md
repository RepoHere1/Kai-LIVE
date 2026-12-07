# DNA retune — why the volume gate moved, and the rule behind it

Date: 2026-12-06. Trigger: LIVE was skipping almost every tick (e.g. `"rehab DNA: edge 0.091 price 0.56
outside edge>=0.23 price[0,1]"`) while sitting on a 2,112-row expectancy table that says 0.40–0.65 NO
earns +4.2 to +8.8 ¢/contract.

## The finding

Each lane's entry gate is a rehab "DNA": `{edge_bar, price_min, price_max}`, chosen by a grid search
over that lane's own closed trades. The cohorts behind the live bars were:

| lane | cohort_n | old DNA |
|---|---|---|
| btc_updown | 3 | edge>=0.23, price 0–1 |
| xrp_updown | 1 | edge>=0.23, price 0–1 |
| eth_updown | 3 | edge>=0.20, price 0–1 |
| btc_1h_updown | 3 | edge>=0.20, price 0–1 |
| xrp_1h_updown | 10 | edge>=0.23, price 0–1 |
| eth_1h_updown | 0 | edge>=0.20, price 0.15–0.55 |
| hyperliquid_updown | 0 | edge>=0.20, price 0.15–0.55 |
| hyperliquid_1h_updown | 14 | edge>=0.20, price 0.15–0.55 |

A bar learned from **three** trades was vetoing entries in cells with **169–218** settled samples. That
is not caution, it is overfitting to noise — and the model the bar guards is itself demonstrably
overclaiming (vaccine: `eth|15m|YES|c:0.625 model 0.62 real 0.53, n=55`).

## The rule now in force

For any lane whose `cohort_n < 20`, the DNA is set to the measured positive zone:

```
edge_bar  0.10
price     0.40 .. 0.65      (the only band where the pooled record is positive)
```

Lanes at or above 20 samples keep their own measured DNA; `halted` lanes are never retuned.

**Why this is "more" AND "safe":** the lane gate is loosened on a measured *band*, while
`shadow_band` (enabled) still refuses negative *side* cells inside that band — `0.65 YES −4.14 ¢/ct
(n=467)`, `0.45 YES −5.00 ¢/ct`, `0.50 NO −0.33 ¢/ct`. Two independent gates: one on price zone from
pooled data, one on side expectancy from realised fills.

## Two ideas measured and rejected first (do not re-try these)

1. **Spare keys as read capacity.** KEY0 returned 200 while KEY3/4/5 all returned 429 in the same
   instant, `x-ratelimit-limit: 10` on every key → the signed bucket is **per-account**, so
   `KALSHI_KEY3/4/5` add nothing to read throughput.
2. **Maker entries to capture the spread.** Measured NO spread is exactly **1 ¢** on the 15-minute
   books (0.73/0.74, 0.57/0.58, 0.47/0.48) — ~1.8 % of stake. Real, but nowhere near the binding
   constraint, and resting orders risk not filling at all.

## Verification

Skip reasons moved from the DNA gate to the next real gate:
`"rehab DNA: edge 0.091 … outside edge>=0.23"` → `"trading-hours law: blocked UTC hour 0Z"` (correct:
0Z measures −10.03 ¢/ct). Volume will show at the hours the table favours (23Z, 5Z, 17Z, 21Z, 16Z, 12Z).

Note: `state.json` is gitignored, so the applied DNA lives in runtime state with a `retune_reason`
stamped per lane; this file is the durable policy if state is ever rebuilt.
