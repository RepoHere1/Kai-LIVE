'use strict';
// SANDBOX RUN 2 - only test ADDITIONS on top of the gates that are ALREADY live.
// Run 1 was contaminated: "drop px < 0.30" showed +$9.68 because the 0.30 floor is already live
// and those rows are historical. This run first removes every row the CURRENT config would refuse,
// so the baseline is the book as it will actually trade from here.
const H = require('./sandbox_harness.js');
const { db, num, idOf, px, walkForward, report } = H;
const K = 5;

const LANES_YES_BANNED = ['eth_updown','btc_1h_updown','hyperliquid_1h_updown','btc_updown','hyperliquid_updown'];

// The gates live in the config RIGHT NOW (mirrors edge_law.js + runtime).
function passesCurrentGates(t) {
  const p = px(t), side = String(t.side||'').toUpperCase(), lane = t.strategy||'?';
  if (p < 0.30) return false;                         // GLOBAL_FLOOR
  if (p >= 0.65 && p < 0.80) return false;            // GLOBAL_SKIP dead zone
  if (LANES_YES_BANNED.includes(lane) && side === 'YES') return false;  // NO_SIDES
  if (lane === 'eth_1h_updown' && p >= 0.40 && p < 0.55) return false;  // its measured bleed
  if (lane === 'hyperliquid_updown' && p >= 0.50 && p < 0.55) return false; // its worst cell
  if (t.fair_at_entry != null && num(t.fair_at_entry) < 0.50) return false; // min_fair_entry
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
  const rows = dedup.filter(t => String(t.signal_source||'') !== 'adopted' && passesCurrentGates(t));
  const base = H.evaluate(rows, { keep: () => true });
  console.log('=== SANDBOX RUN 2: ADDITIONS ON TOP OF LIVE GATES ===');
  console.log('all clean rows=' + dedup.length + '  PASSING current gates=' + rows.length);
  console.log('baseline (this IS the live book): n=' + base.n + ' net=$' + base.pnl + ' WR=' + base.wr + '% c/ct=' + base.cpt);
  console.log('folds=' + K + '\n');

  const results = [];
  const run = (name, strat) => results.push(report(name, walkForward(rows, strat, K)));

  console.log('--- EDGE FLOOR (live value ~0, so this is a real addition) ---');
  for (const v of [0.02, 0.03, 0.04, 0.05, 0.06, 0.08, 0.10])
    run('add: edge >= ' + v.toFixed(2), { keep: t => t.edge_at_entry == null || num(t.edge_at_entry) >= v });

  console.log('\n--- DISCOUNT FLOOR (fair - price) ---');
  for (const v of [0.01, 0.02, 0.03, 0.05, 0.07, 0.10])
    run('add: discount >= ' + v.toFixed(2), { keep: t => t.fair_at_entry == null || (num(t.fair_at_entry) - px(t)) >= v });

  console.log('\n--- EDGE/PRICE RATIO ---');
  for (const v of [0.02, 0.04, 0.06, 0.08, 0.10])
    run('add: edge/price >= ' + v.toFixed(2), { keep: t => t.edge_at_entry == null || !(px(t)>0) || (num(t.edge_at_entry)/px(t)) >= v });

  console.log('\n--- FAIR CEILING (none live) ---');
  for (const v of [0.70, 0.75, 0.80, 0.85, 0.90])
    run('add: fair <= ' + v.toFixed(2), { keep: t => t.fair_at_entry == null || num(t.fair_at_entry) <= v });

  console.log('\n--- PRICE CAP (0.80-0.99 is currently OPEN) ---');
  for (const v of [0.60, 0.62, 0.65, 0.85, 0.90, 0.95])
    run('add: px <= ' + v.toFixed(2), { keep: t => px(t) <= v });

  console.log('\n--- PRICE FLOOR EXTENSION (0.30-0.45 currently OPEN) ---');
  for (const v of [0.35, 0.40, 0.45, 0.50])
    run('add: px >= ' + v.toFixed(2), { keep: t => px(t) >= v });

  console.log('\n=== ROBUST ADDITIONS (>=4/5 folds AND positive) ===');
  const robust = results.filter(r => r.betterOf >= K-1 && r.delta > 0).sort((a,b)=>b.delta-a.delta);
  if (!robust.length) console.log('  NONE.');
  for (const r of robust) console.log('  ' + r.name.padEnd(40) + ('$'+(r.delta>=0?'+':'')+r.delta).padStart(10) + ('  '+r.betterOf+'/'+r.k).padStart(8) + '  n=' + r.n);
  console.log('\n=== EVERYTHING RANKED BY FOLD ROBUSTNESS THEN DELTA ===');
  for (const r of results.slice().sort((a,b)=> b.betterOf-a.betterOf || b.delta-a.delta).slice(0,12))
    console.log('  ' + r.name.padEnd(40) + ('$'+(r.delta>=0?'+':'')+r.delta).padStart(10) + ('  '+r.betterOf+'/'+r.k).padStart(8) + '  n=' + r.n);
  db.close();
});
