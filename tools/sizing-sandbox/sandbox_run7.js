'use strict';
// SANDBOX RUN 7 - DRAWDOWN BRAKE. Kelly sizing is optimal only if the edge estimate is right; the
// real risk is a cluster of losses while staked large. A brake cuts the stake when the book is
// underwater and restores it when it recovers. This tests whether that genuinely improves the money
// / drawdown tradeoff or just feels safer. Baseline is the shipped scheme at 1x with no brake.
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
const CAP = { btc_1h_updown: 0.08, eth_updown: 0.06, xrp_1h_updown: 0.055 };
const WT  = { btc_1h_updown: 0.75, eth_updown: 0.75, xrp_1h_updown: 0.60 };
function base(lane) { return (CAP[lane] != null ? CAP[lane] : 0.03) * (WT[lane] != null ? WT[lane] : 0.35); }

function sim(rows, brake) {
  let eq = 1, peak = 1, maxDD = 0, worst = 0, brakes = 0;
  for (const t of rows) {
    const q = num(t.quantity), p = num(t.pnl);
    if (!(q > 0)) continue;
    const lane = t.strategy || '?';
    const dd = (peak - eq) / peak;
    const mult = brake ? brake(dd) : 1;
    if (mult < 1) brakes++;
    const stake = base(lane) * mult;
    if (stake <= 0) continue;
    const pnl = stake * ((p / q) / px(t)) * eq;
    eq += pnl; worst = Math.min(worst, pnl);
    if (eq > peak) peak = eq;
    maxDD = Math.max(maxDD, (peak - eq) / peak);
  }
  return { eq, maxDD, worst, brakes };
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
  console.log('=== DRAWDOWN BRAKE (n=' + rows.length + ') ===');
  console.log('brake'.padEnd(34) + 'FINAL'.padStart(9) + 'MAXDRAW'.padStart(10) + 'ret/DD'.padStart(9) + 'braked'.padStart(8));
  const none = sim(rows, null);
  console.log('no brake (live)'.padEnd(34) + ('$'+none.eq.toFixed(2)).padStart(9) + ((100*none.maxDD).toFixed(1)+'%').padStart(10) + (' '+(none.eq/none.maxDD).toFixed(1)).padStart(8) + String(0).padStart(8));
  for (const trig of [0.10, 0.15, 0.20, 0.25, 0.30]) {
    for (const cut of [0.5, 0.25]) {
      const s = sim(rows, (dd) => dd >= trig ? cut : 1);
      console.log(('  cut to ' + (cut*100) + '% at ' + (trig*100) + '% drawdown').padEnd(34) +
        ('$' + s.eq.toFixed(2)).padStart(9) + ((100*s.maxDD).toFixed(1)+'%').padStart(10) +
        (' ' + (s.eq/s.maxDD).toFixed(1)).padStart(8) + String(s.brakes).padStart(8));
    }
  }
  // graded brake: scale down progressively
  for (const [name, fn] of [
    ['graded: x1 above 10%, x0.5 above 20%', (dd) => dd >= 0.20 ? 0.5 : (dd >= 0.10 ? 1 : 1)],
    ['graded: x0.5 above 15%, x0.25 above 30%', (dd) => dd >= 0.30 ? 0.25 : (dd >= 0.15 ? 0.5 : 1)],
    ['graded: x0.75 above 12%, x0.5 above 25%', (dd) => dd >= 0.25 ? 0.5 : (dd >= 0.12 ? 0.75 : 1)],
  ]) {
    const s = sim(rows, fn);
    console.log(name.padEnd(34) + ('$'+s.eq.toFixed(2)).padStart(9) + ((100*s.maxDD).toFixed(1)+'%').padStart(10) + (' '+(s.eq/s.maxDD).toFixed(1)).padStart(8) + String(s.brakes).padStart(8));
  }
  console.log('\n  A brake EARNS its place only if it cuts MAXDRAW materially without giving up much FINAL.');
  db.close();
});
