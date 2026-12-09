'use strict';
// SANDBOX RUN 3 - fold detail on the winner, per-lane attribution, and the SIZING dimension.
const H = require('./sandbox_harness.js');
const { db, num, idOf, px, folds, evaluate } = H;
const K = 5;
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
db.all("SELECT * FROM trades WHERE quantity>0 AND pnl IS NOT NULL AND exit_timestamp>='2026-12-01'", (e, all) => {
  if (e) { console.error(e.message); process.exit(1); }
  const g = new Map();
  for (const t of all) { const k = idOf(t); if (!g.has(k)) g.set(k, []); g.get(k).push(t); }
  const dedup = [];
  for (const grp of g.values()) {
    if (grp.length>1 && grp.some(t=>t.fair_at_entry==null) && grp.some(t=>t.fair_at_entry!=null)) dedup.push(grp.find(t=>t.fair_at_entry!=null));
    else dedup.push(...grp);
  }
  const rows = dedup.filter(t => String(t.signal_source||'')!=='adopted' && pass(t));

  // ---- 1) FOLD DETAIL for edge >= 0.05 -------------------------------------------------------
  console.log('=== EDGE >= 0.05, FOLD BY FOLD ===');
  const f = folds(rows, K);
  console.log('fold'.padEnd(6) + 'base n'.padStart(8) + 'base$'.padStart(9) + '| keep n'.padStart(9) + 'keep$'.padStart(9) + 'delta$'.padStart(9) + '  verdict');
  for (let i = 0; i < K; i++) {
    const b = evaluate(f[i], { keep: () => true });
    const s = evaluate(f[i], { keep: t => t.edge_at_entry == null || num(t.edge_at_entry) >= 0.05 });
    const d = +(s.pnl - b.pnl).toFixed(2);
    console.log(('  ' + (i+1)).padEnd(6) + String(b.n).padStart(7) + ('$'+b.pnl).padStart(9) + '|' +
      String(s.n).padStart(8) + ('$'+s.pnl).padStart(9) + (('$'+(d>=0?'+':'')+d)).padStart(9) + '  ' + (d > 0 ? 'better' : 'WORSE'));
  }

  // ---- 2) WHO does edge < 0.05 remove? ------------------------------------------------------
  console.log('\n=== WHAT THE edge < 0.05 FILTER REMOVES, BY LANE ===');
  const cut = rows.filter(t => t.edge_at_entry != null && num(t.edge_at_entry) < 0.05);
  const byL = {};
  for (const t of cut) (byL[t.strategy] = byL[t.strategy] || []).push(t);
  for (const l of Object.keys(byL).sort()) {
    const a = byL[l], s = evaluate(a, { keep: () => true });
    console.log('  ' + l.padEnd(22) + 'n=' + String(s.n).padStart(3) + '  $' + String(s.pnl).padStart(7) + '  WR=' + s.wr + '%');
  }
  const cs = evaluate(cut, { keep: () => true });
  console.log('  TOTAL removed: n=' + cs.n + ' $' + cs.pnl + ' WR=' + cs.wr + '%  (removing these ADDS $' + (-cs.pnl).toFixed(2) + ')');

  // ---- 3) THE SIZING DIMENSION: does the filtered book deserve more size? ---------------------
  console.log('\n=== SIZING: what fraction maximizes the bottom line on the FILTERED book? ===');
  const keep = rows.filter(t => t.edge_at_entry == null || num(t.edge_at_entry) >= 0.05);
  const s = evaluate(keep, { keep: () => true });
  console.log('  filtered book: n=' + s.n + ' net=$' + s.pnl + ' WR=' + s.wr + '% c/ct=' + s.cpt);
  const avgPx = keep.reduce((a,t)=>a+px(t),0)/keep.length;
  const wr = keep.filter(t=>num(t.pnl)>0).length/keep.length;
  const kelly = (wr - avgPx) / (1 - avgPx);
  console.log('  avg price=$' + avgPx.toFixed(3) + '  WR=' + (100*wr).toFixed(1) + '%  KELLY=' + (100*kelly).toFixed(1) + '%');
  // growth of the ACCOUNT under fractional Kelly, compounding per trade sequence
  for (const frac of [0.25, 0.5, 0.75, 1.0, 1.5, 2.0]) {
    const fw = kelly * frac;
    let eq = 1.0;
    for (const t of keep) {
      const bet = fw;                                   // fraction of bankroll staked
      if (!(bet > 0)) continue;
      eq *= (1 + (num(t.pnl)/num(t.quantity)) * (bet*eq) / (px(t)*eq));
    }
    // simpler and exact: fraction-of-bankroll compounding
    let eq2 = 1.0;
    for (const t of keep) {
      const r = num(t.pnl) / num(t.quantity) / px(t);   // return on stake for this trade
      eq2 *= (1 + fw * r);
    }
    console.log('    ' + (frac+'x Kelly').padEnd(10) + 'stake=' + (100*fw).toFixed(1) + '% of bankroll  ->  $1 grows to $' + eq2.toFixed(3) + '  (' + ((eq2-1)*100).toFixed(1) + '%)');
  }
  db.close();
});
