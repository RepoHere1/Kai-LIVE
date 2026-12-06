# Operator certainty trades — what each result taught us

Written by `C:\kai-rename\certainty-runner.js` after every settlement. The runner READS this
file back: `min_cushion_pct_required` is a live input to the next pick.

## Current settings
- stake now: **$2** ($2 + floor((cash − baseline)/$10), capped $5 / 25% cash)
- baseline cash: $16.5159
- minimum cushion for the next pick: **1%**
- running P&L across these operator trades: **$0.14** (4 settled)

## Results
| # | at | market | side | px | qty | stake | cushion | left | result | pnl |
|---|----|--------|------|----|-----|-------|---------|------|--------|-----|
| 1 | 07:01:40 | KXBTCD-26DEC0602-T42799.99 | YES | 0.99 | 2 | $2 | 2.57% | 29m | yes | +0.02 |
| 2 | 08:01:44 | KXBTCD-26DEC0603-T42199.99 | YES | 0.99 | 2 | $2 | 3.24% | 58m | yes | +0.02 |
| 3 | 13:01:55 | KXBTCD-26DEC0608-T43899.99 | YES | 0.99 | 2 | $2 | 2.23% | 52m | yes | +0.02 |
| 4 | 14:02:03 | KXBTCD-26DEC0609-T44999.99 | YES | 0.96 | 2 | $2 | 2.15% | 22m | yes | +0.08 |

## Lesson from this trade
- **WON.** A 0.96 rung with 2.15% of cushion held. Profit was only $0.08 on $1.92 risked — the payoff is 24:1 against, so this class only pays if the true tail is thinner than the price implies.
- Selection rule in force: highest ask → real ask depth ≥ contracts → largest cushion from strike; depth-0 rungs are un-buyable under IOC and are skipped.
