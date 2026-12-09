'use strict';
// SANDBOX RUN 1 - the dial grid (temporary)
const H = require('./sandbox_harness.js');
const { db, num, idOf, px, walkForward, report } = H;
const K = 5;   // five walk-forward folds

db.all("SELECT * FROM trades WHERE quantity>0 AND pnl IS NOT NULL AND exit_timestamp>='2026-12-01'", (e, all) => {
  if (e) { console.error(e.message); process.exit(1); }
  // clean: drop confirmed phantom duplicates, then foreign/adopted rows
  const g = new Map();
  for (const t of all) { const k = idOf(t); if (!g.has(k)) g.set(k, []); g.get(k).push(t); }
  const dedup = [];
  for (const grp of g.values()) {
    if (grp.length>1 && grp.some(t=>t.fair_at_entry==null) && grp.some(t=>t.fair_at_entry!=null)) dedup.push(grp.find(t=>t.fair_at_entry!=null));
    else dedup.push(...grp);
  }
  const rows = dedup.filter(t => String(t.signal_source||'') !== 'adopted');
  const base = H.evaluate(rows, { keep: () => true });
  console.log('=== SANDBOX RUN 1: THE DIAL GRID ===');
  console.log('rows=' + rows.length + '  baseline n=' + base.n + ' net=$' + base.pnl + ' WR=' + base.wr + '% c/ct=' + base.cpt);
  console.log('folds=' + K + '  (delta$ = vs trading everything; betterOf = folds that beat baseline)\n');

  const results = [];
  const run = (name, strat) => results.push(report(name, walkForward(rows, strat, K)));

  // ---- A. global PRICE FLOOR ----------------------------------------------------------------
  console.log('--- A. price floor (currently 0.30) ---');
  for (const lo of [0.30, 0.35, 0.40, 0.45, 0.50, 0.55])
    run('drop px < ' + lo.toFixed(2), { keep: t => px(t) >= lo });

  // ---- B. global PRICE CAP ------------------------------------------------------------------
  console.log('\n--- B. price cap (currently 0.99; 0.65-0.80 already skipped) ---');
  for (const hi of [0.99, 0.85, 0.80, 0.75, 0.70, 0.65])
    run('drop px > ' + hi.toFixed(2), { keep: t => px(t) <= hi });

  // ---- C. EDGE FLOOR (currently ~0) --------------------------------------------------------
  console.log('\n--- C. claimed edge floor (currently ~0) ---');
  for (const e2 of [0.03, 0.05, 0.08, 0.10, 0.12, 0.15, 0.18])
    run('drop edge < ' + e2.toFixed(2), { keep: t => t.edge_at_entry == null || num(t.edge_at_entry) >= e2 });

  // ---- D. FAIR FLOOR (currently 0.50) -------------------------------------------------------
  console.log('\n--- D. claimed-fair floor (currently 0.50) ---');
  for (const f of [0.45, 0.50, 0.55, 0.60, 0.65])
    run('drop fair < ' + f.toFixed(2), { keep: t => t.fair_at_entry == null || num(t.fair_at_entry) >= f });

  // ---- E. FAIR CEILING ----------------------------------------------------------------------
  console.log('\n--- E. claimed-fair ceiling (none currently) ---');
  for (const f of [0.60, 0.65, 0.70, 0.75, 0.80, 0.85])
    run('drop fair > ' + f.toFixed(2), { keep: t => t.fair_at_entry == null || num(t.fair_at_entry) <= f });

  // ---- F. DISCOUNT: how far below fair must the price be? -----------------------------------
  console.log('\n--- F. minimum DISCOUNT (fair - price) ---');
  for (const d of [0.02, 0.04, 0.06, 0.08, 0.10, 0.12, 0.15])
    run('drop discount < ' + d.toFixed(2), { keep: t => t.fair_at_entry == null || (num(t.fair_at_entry) - px(t)) >= d });

  // ---- G. DISCOUNT RATIO (edge per dollar risked) -------------------------------------------
  console.log('\n--- G. minimum edge/price ratio ---');
  for (const r of [0.04, 0.08, 0.12, 0.16, 0.20, 0.25])
    run('drop edge/price < ' + r.toFixed(2), { keep: t => t.edge_at_entry == null || !(px(t)>0) || (num(t.edge_at_entry)/px(t)) >= r });

  // ---- H. LANE EXCLUSIONS (which whole lanes to stop funding) --------------------------------
  console.log('\n--- H. drop a lane entirely (law forbids KILLING, but this measures the cost) ---');
  for (const lane of [...new Set(rows.map(t => t.strategy||'?'))].sort())
    run('drop lane ' + lane, { keep: t => (t.strategy||'?') !== lane });

  console.log('\n=== ONLY THE ROBUST ONES (beat baseline in >= 4/5 folds AND positive delta) ===');
  const robust = results.filter(r => r.betterOf >= K-1 && r.delta > 0).sort((a,b)=>b.delta-a.delta);
  if (!robust.length) console.log('  NONE. No single dial survived walk-forward.');
  for (const r of robust) console.log('  ' + r.name.padEnd(46) + ('$' + (r.delta>=0?'+':'') + r.delta).padStart(10) + ('  ' + r.betterOf + '/' + r.k).padStart(8) + '  n=' + r.n);
  db.close();
});
