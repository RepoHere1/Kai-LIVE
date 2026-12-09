'use strict';
// SANDBOX RUN 5 - FLAT vs PER-LANE KELLY. The decisive test of the sizing change already shipped.
// Same book, same trades, same order. Only the stake ALLOCATION differs. If per-lane Kelly does not
// beat flat staking on final AND/OR drawdown, then the per-lane change is not earning its keep.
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
// Per-lane Kelly measured earlier from each lane's own settled record.
const LANE_K = {
  btc_1h_updown: 0.192, eth_updown: 0.143, xrp_1h_updown: 0.071,
  eth_1h_updown: 0.033, xrp_updown: 0.019,
  all_no_markets: -0.047, btc_updown: -0.044, hyperliquid_updown: -0.101, certainty: -0.05,
};
function simulate(rows, stakeFor) {
  let eq = 1, peak = 1, maxDD = 0;
  const byLane = {};
  for (const t of rows) {
    const q = num(t.quantity), p = num(t.pnl);
    if (!(q > 0)) continue;
    const lane = t.strategy || '?';
    const stake = stakeFor(lane, t);
    if (!(stake > 0)) continue;
    const r = (p / q) / px(t);
    const pnl = stake * r * eq;
    eq += pnl;
    if (eq > peak) peak = eq;
    maxDD = Math.max(maxDD, (peak - eq) / peak);
    byLane[lane] = (byLane[lane] || 0) + pnl;
  }
  return { eq, maxDD, byLane };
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
  console.log('=== FLAT vs PER-LANE KELLY (same trades, same order) ===');
  console.log('book: n=' + rows.length + '\n');
  console.log('scheme'.padEnd(38) + 'FINAL'.padStart(9) + 'MAXDRAW'.padStart(10) + '  per-lane $');

  const schemes = [
    ['FLAT 3% every lane (= policy before today)', () => 0.03],
    ['FLAT 5% every lane',                          () => 0.05],
    ['FLAT 6% every lane',                          () => 0.06],
    ['per-lane half-Kelly (K>0 only)',  (lane) => Math.max(0, (LANE_K[lane] || 0)) * 0.5],
    ['per-lane half-Kelly, min 3% floor', (lane) => Math.max(0.03, Math.max(0, (LANE_K[lane] || 0)) * 0.5)],
    ['per-lane QUARTER-Kelly, min 3% floor', (lane) => Math.max(0.03, Math.max(0, (LANE_K[lane] || 0)) * 0.25)],
    ['per-lane half-Kelly, min 1.8% floor', (lane) => Math.max(0.018, Math.max(0, (LANE_K[lane] || 0)) * 0.5)],
  ];
  for (const [name, fn] of schemes) {
    const s = simulate(rows, fn);
    const top = Object.keys(s.byLane).sort((a,b)=>s.byLane[b]-s.byLane[a]).slice(0,2)
      .map(l => l + ' $' + s.byLane[l].toFixed(2)).join(', ');
    console.log(name.padEnd(38) + ('$' + s.eq.toFixed(2)).padStart(9) + ((100*s.maxDD).toFixed(1)+'%').padStart(10) + '  ' + top);
  }
  console.log('\n  (a scheme is better only if it raises FINAL while LOWERING or holding MAXDRAW)');
  db.close();
});
