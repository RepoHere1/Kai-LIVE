'use strict';
// SANDBOX RUN 4 - SIZING SWEEP with realistic constraints and DRAWDOWN.
// Selection is settled: run 2 with strict fold-counting found NO robust filter. The remaining lever
// is how much to stake. This simulates the real chain per trade on the book as the current gates
// would trade it, compounding, and reports BOTH growth and worst drawdown - because a size that
// grows fastest but halves the account on the way is not a size anyone can hold.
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
// Per-lane trust weight, matching size_law's tiers.
const W = { btc_1h_updown:0.75, eth_updown:0.75, xrp_1h_updown:0.60, eth_1h_updown:0.35,
  xrp_updown:0.35, all_no_markets:0.35, btc_updown:0.35, hyperliquid_updown:0.35, certainty:0.35 };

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
  const avgPx = rows.reduce((a,t)=>a+px(t),0)/rows.length;
  const wr = rows.filter(t=>num(t.pnl)>0).length/rows.length;
  const kelly = (wr - avgPx)/(1-avgPx);
  console.log('=== SIZING SWEEP ===');
  console.log('book as the current gates trade it: n=' + rows.length + '  WR=' + (100*wr).toFixed(1) + '%  avgPx=$' + avgPx.toFixed(3));
  console.log('KELLY = (WR - px)/(1 - px) = ' + (100*kelly).toFixed(1) + '% of bankroll per bet\n');
  console.log('stake'.padEnd(12) + 'xKelly'.padStart(8) + 'FINAL'.padStart(10) + 'MAXDRAW'.padStart(10) + 'worstBet'.padStart(10) + '  note');

  const START = 1.0;
  for (const frac of [0.15, 0.25, 0.35, 0.5, 0.65, 0.8, 1.0, 1.25, 1.5, 2.0]) {
    const stake = kelly * frac;
    let eq = START, peak = START, maxDD = 0, worst = 0;
    for (const t of rows) {
      const q = num(t.quantity), p = num(t.pnl);
      if (!(q > 0)) continue;
      const w = W[t.strategy] != null ? W[t.strategy] : 0.35;
      const bet = stake * w;                       // per-lane stake as fraction of bankroll
      const r = (p / q) / px(t);                   // return on stake for this trade
      const pnl = bet * r * eq;
      worst = Math.min(worst, pnl);
      eq += pnl;
      if (eq > peak) peak = eq;
      const dd = (peak - eq) / peak;
      if (dd > maxDD) maxDD = dd;
    }
    const note = maxDD > 0.5 ? 'RUINOUS (halves the book)' : (maxDD > 0.25 ? 'severe drawdown' : (maxDD > 0.12 ? 'acceptable' : 'conservative'));
    console.log((((100*stake).toFixed(1)) + '%').padEnd(12) + (frac+'x').padStart(8) +
      ('$' + eq.toFixed(2)).padStart(10) + ((100*maxDD).toFixed(1) + '%').padStart(10) +
      ('$' + worst.toFixed(3)).padStart(10) + '  ' + note);
  }
  console.log('\nReference points: current live settings stake roughly 4-5% of the book per order on');
  console.log('dc_1h_updown, i.e. about 0.35-0.4x Kelly. 2x Kelly compounds to ruin in this data.');
  db.close();
});
