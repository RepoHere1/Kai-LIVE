'use strict';
// SANDBOX RUN 6 - SCALE THE SHIPPED SCHEME. What is actually live is not textbook Kelly: it is
// lane_pos_cap_pct { btc_1h 0.08, eth_updown 0.06, xrp_1h 0.055, else 0.03 } AFTER the size_law
// trust weight. This sweeps a global multiplier over that exact scheme to find where money and
// drawdown stop trading off well, and to check whether what shipped should be kept, cut, or raised.
const H = require('./sandbox_harness.js');
const { db, num, idOf, px } = H;
const YES_BANNED = ['eth_updown','btc_1h_updown','hyperliquid_1h_updown','btc_updown','hyperliquid_updown'];
function pass(t) {
  const p = px(t), s = String(t.side||'').toUpperCase(), l = t.strategy||'?';
  if (p < 0.30) return false;
  if (p >= 0.65 && p < 0.80) return false;
  if (YES_BANNED.includes(l) && s === 'YES') return false;
  if (l === 'eth_1h_updown' && p >= 0.40 && p < 0.55) return false;
  if (l === 'hyperliquid_updown' && p >= 0.50 && p < 0.55) return false;
  if (t.fair_at_entry != null && num(t.fair_at_entry) < 0.50) return false;
  return true;
}
// EXACTLY what is live: cap pct per lane, then the size_law trust weight.
const CAP = { btc_1h_updown: 0.08, eth_updown: 0.06, xrp_1h_updown: 0.055 };
const WT  = { btc_1h_updown: 0.75, eth_updown: 0.75, xrp_1h_updown: 0.60, eth_1h_updown: 0.35,
  xrp_updown: 0.35, all_no_markets: 0.35, btc_updown: 0.35, hyperliquid_updown: 0.35, certainty: 0.35 };
function liveStake(lane, mult) {
  const cap = CAP[lane] != null ? CAP[lane] : 0.03;
  const w = WT[lane] != null ? WT[lane] : 0.35;
  return cap * w * mult;
}
function simulate(rows, stakeFor) {
  let eq = 1, peak = 1, maxDD = 0, worstLoss = 0;
  for (const t of rows) {
    const q = num(t.quantity), p = num(t.pnl);
    if (!(q > 0)) continue;
    const stake = stakeFor(t.strategy || '?', t);
    if (!(stake > 0)) continue;
    const pnl = stake * ((p / q) / px(t)) * eq;
    eq += pnl; worstLoss = Math.min(worstLoss, pnl);
    if (eq > peak) peak = eq;
    maxDD = Math.max(maxDD, (peak - eq) / peak);
  }
  return { eq, maxDD, worstLoss };
}
db.all("SELECT * FROM trades WHERE quantity>0 AND pnl IS NOT NULL AND exit_timestamp>='2026-12-01' ORDER BY exit_timestamp", (e, all) => {
  if (e) { console.error(e.message); process.exit(1); }
  const g = new Map();
  for (const t of all) { const k = idOf(t); if (!g.has(k)) g.set(k, []); g.get(k).push(t); }
  const dedup = [];
  for (const grp of g.values()) {
    if (grp.length>1 && grp.some(t=>t.fair_at_entry==null) && grp.some(t=>t.fair_at_entry!=null)) dedup.push(grp.find(t=>t.fair_at_entry!=null));
    else dedup.push(...grp);
  }
  const rows = dedup.filter(t => String(t.signal_source||'')!=='adopted' && pass(t))
    .sort((a,b)=>String(a.exit_timestamp).localeCompare(String(b.exit_timestamp)));
  console.log('=== SCALING THE SHIPPED PER-LANE SCHEME (n=' + rows.length + ') ===');
  console.log('mult'.padEnd(8) + 'FINAL'.padStart(9) + 'MAXDRAW'.padStart(10) + 'worst bet'.padStart(11) + '  ret/DD   verdict');
  for (const mult of [0.25, 0.5, 0.75, 1.0, 1.25, 1.5, 2.0]) {
    const s = simulate(rows, (l) => liveStake(l, mult));
    const ratio = s.maxDD > 0 ? s.eq / s.maxDD : Infinity;
    const verdict = s.maxDD > 0.6 ? 'TOO HOT' : (s.maxDD > 0.45 ? 'hot' : (s.maxDD > 0.30 ? 'ok' : 'conservative'));
    console.log((mult+'x').padEnd(8) + ('$' + s.eq.toFixed(2)).padStart(9) + ((100*s.maxDD).toFixed(1)+'%').padStart(10) +
      ('$' + s.worstLoss.toFixed(3)).padStart(11) + ('  ' + ratio.toFixed(1)).padStart(8) + '  ' + verdict);
  }
  console.log('\n  1.0x = what is live right now.');
  console.log('  Look for the largest multiplier whose drawdown stays under ~45% of the book.');
  db.close();
});
