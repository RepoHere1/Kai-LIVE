# Operator certainty trades — what each result taught us

Written by `C:\kai-rename\certainty-runner.js` after every settlement. The runner READS this
file back: `min_cushion_pct_required` is a live input to the next pick.

## Current settings
- stake now: **$4** ($2 + floor((cash − baseline)/$10), capped $5 / 25% cash)
- baseline cash: $16.5159
- minimum cushion for the next pick: **1%**
- running P&L across these operator trades: **$0.5901** (11 settled)

## Results
| # | at | market | side | px | qty | stake | cushion | left | result | pnl |
|---|----|--------|------|----|-----|-------|---------|------|--------|-----|
| 1 | 07:01:40 | KXBTCD-26DEC0602-T42799.99 | YES | 0.99 | 2 | $2 | 2.57% | 29m | yes | +0.02 |
| 2 | 08:01:44 | KXBTCD-26DEC0603-T42199.99 | YES | 0.99 | 2 | $2 | 3.24% | 58m | yes | +0.02 |
| 3 | 13:01:55 | KXBTCD-26DEC0608-T43899.99 | YES | 0.99 | 2 | $2 | 2.23% | 52m | yes | +0.02 |
| 4 | 14:02:03 | KXBTCD-26DEC0609-T44999.99 | YES | 0.96 | 2 | $2 | 2.15% | 22m | yes | +0.08 |
| 5 | 15:01:57 | KXBTCD-26DEC0610-T44299.99 | YES | 0.99 | 2 | $2 | 3.74% | 54m | yes | +0.02 |
| 6 | 16:01:59 | KXXRPD-26DEC0611-T0.7599 | YES | 0.99 | 0.01 | $4 | 2.49% | 36m | yes | +0.0001 |
| 7 | 19:01:46 | KXBTCD-26DEC0614-T45299.99 | YES | 0.99 | 4 | $4 | 2.65% | 57m | yes | +0.04 |
| 8 | 22:01:13 | KXBTCD-26DEC0617-T43499.99 | YES | 0.99 | 4 | $4 | 6.00% | 173m | yes | +0.04 |
| 9 | 23:01:07 | KXBTCD-26DEC0618-T45499.99 | YES | 0.91 | 3 | $3.13 | 1.68% | 59m | yes | +0.27 |
| 10 | 01:02:00 | KXBTCD-26DEC0620-T45299.99 | YES | 0.99 | 4 | $4 | 2.53% | 53m | yes | +0.04 |
| 11 | 02:01:35 | KXBTCD-26DEC0621-T44999.99 | YES | 0.99 | 4 | $4 | 2.86% | 41m | yes | +0.04 |

## Lesson from this trade
- **WON.** A 0.99 rung with 2.86% of cushion held. Profit was only $0.04 on $3.96 risked — the payoff is 99:1 against, so this class only pays if the true tail is thinner than the price implies.
- Selection rule in force: highest ask → real ask depth ≥ contracts → largest cushion from strike; depth-0 rungs are un-buyable under IOC and are skipped.
