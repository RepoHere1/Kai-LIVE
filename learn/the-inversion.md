# THE INVERSION — where the money actually comes from (forensics on 3,299 settled trades)

Date: 2026-12-06. Source: `C:\Users\darri\GitRepos\Kai-Mirror\trading.db`, every settled row.

## The finding that changes everything

The paper book turned $350 into ~$11,000. Decomposing that profit by **entry price**:

| entry price | n | total pnl | avg per trade | win rate |
|---|---|---|---|---|
| 0.10 | 22 | **-$155.65** | -$7.08 | 9% |
| 0.20 | 103 | **+$1,762.89** | **+$17.12** | 40% |
| 0.30 | 198 | **+$2,744.04** | **+$13.86** | 46% |
| 0.40 | 648 | +$2,027.70 | +$3.13 | 48% |
| 0.50 | 1052 | +$1,526.27 | +$1.45 | 53% |
| 0.60 | 415 | +$698.11 | +$1.68 | 63% |
| 0.70 | 340 | +$345.69 | +$1.02 | 72% |
| 0.80 | 266 | +$117.80 | +$0.44 | 83% |
| **0.90** | **253** | **-$65.16** | **-$0.26** | **88%** |
| 1.00 | 2 | +$38.20 | +$19.10 | 100% |

**Every trade I placed today was in the 0.90+ bucket — the only losing row in the table.** The most
"certain" trades are the least profitable by construction: an 0.88 win rate at a 0.90 price is a
**negative** expectation. Meanwhile 0.20-0.30 entries won less than half the time and earned 50-70x
more per trade, because they pay 3:1 and 5:1 when right.

Strategy view agrees: `btc_1h_updown` +$3,121 · `xrp_updown` +$1,566 · `hyperliquid_updown` +$1,168 ·
`eth_1h_updown` +$1,130 — all **cheap-entry, high-frequency direction lanes**. NO side: +$8,220 across
2,624 trades (avg +$3.13) versus YES +$820.

## Why the compounding stalled

The mechanism that built $11,000 is **percentage sizing**: at 5% of an $11,000 balance the paper book
risks ~$550 per trade. LIVE was at `risk_pct_per_trade = 0.05` of **$14.80** — **$0.74 per trade**. A
percentage engine cannot compound from a base that small without a bigger fraction.

## The invention: stop buying certainty, harvest the band

1. **Band 0.15–0.80** (was 0.05–0.99). Exit the 0.90+ row that loses; skip the 0.10 lottery row that
   also loses. This alone moves the average trade from -$0.26 to +$1 to +$17 depending on entry.
2. **`risk_pct_per_trade` 0.05 → 0.20**, `max_order_dollars` 3 → 5. At $14.80 that is ~$2.96 a trade
   instead of $0.74 — the same *behaviour* as the paper book, scaled to this bankroll.
3. **Market-list TTL 45s → 120s.** Series lists are 50-token signed reads; the lanes were burning the
   whole budget on them (444,595 paced-out skips on `btc_updown` alone). Same tokens, 2.7x fewer
   refreshes, more entries.
4. **The lanes are the edge, not the price band.** A blind 0.30 purchase wins ~30% and is break-even.
   The lanes report `last_edge` 0.21–0.22; the 46% hit rate at 0.30 is *their* signal's doing. So the
   job is to keep them fed and let them act, not to buy cheap rungs by hand.

**Expected arithmetic** at a 0.30 entry, 46% hit rate, $2.96 stake: 9 contracts, a win pays +$6.30, a
loss costs -$2.70 → **EV ≈ +$1.44 per trade** versus **+$0.02** for the certainty trade. ~70x per
trade, and 15-minute cycles make it ~4x more often.

## What was measured and REJECTED

Raising the pacer (`KAI_KALSHI_TPS` 48 → 64, 16 t/s) produced **zero** extra entries (stayed at 64)
and re-broke LIVE's `/portfolio/balance` read with persistent 429s, fail-closing the book.
Kalshi's signed bucket (10 tokens, 1s reset) — not our pacer — is the ceiling. Reverted to 48.
Lesson: **throughput comes from entries per token, not tokens per second.**

Also caught: runtime-only `/api/config` changes are lost on restart (config.json reloads). Band and
sizing were re-applied to `config.json` so they survive boots.
