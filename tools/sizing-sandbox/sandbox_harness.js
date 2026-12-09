'use strict';
// ===========================================================================
// SANDBOX BACKTEST HARNESS (temporary - not shipped)
// ===========================================================================
// The unit is a SETTLED ROW. A strategy is a filter + a size multiplier. Every candidate is judged
// on WALK-FORWARD folds, because in this session every in-sample winner so far has flipped sign
// out of sample (bucket calibration, price-band selection, edge floors).
const path = require('path');
const sqlite3 = require('sqlite3');
// The book lives at the repo root; this harness sits in tools/sizing-sandbox/.
const db = new sqlite3.Database(path.join(__dirname, '..', '..', 'trading.db'), sqlite3.OPEN_READONLY);
const num = x => { const v = Number(x); return Number.isFinite(v) ? v : 0; };
const idOf = t => [String(t.market_id||''),String(t.side||'').toUpperCase(),num(t.entry_price).toFixed(4),num(t.quantity).toFixed(2),String(t.exit_timestamp||'').slice(0,19)].join('|');
const px = t => { const c=num(t.cost_basis),q=num(t.quantity); return q>0?c/q:num(t.entry_price); };

// ---- fold machinery -------------------------------------------------------
// FOLDS chronological blocks. A candidate must survive EVERY fold, not the average.
function folds(rows, k) {
  const s = rows.slice().sort((a,b)=>String(a.exit_timestamp).localeCompare(String(b.exit_timestamp)));
  const out = [];
  for (let i = 0; i < k; i++) {
    const a = Math.floor(s.length * i / k), b = Math.floor(s.length * (i+1) / k);
    out.push(s.slice(a, b));
  }
  return out;
}

// ---- evaluate a strategy --------------------------------------------------
// weight(row) returns a SIZE MULTIPLIER vs what was actually traded (1 = unchanged).
function evaluate(base, strat) {
  let pnl = 0, n = 0, wins = 0, contracts = 0;
  for (const t of base) {
    if (!strat.keep(t)) continue;
    const q = num(t.quantity), p = num(t.pnl);
    if (!(q > 0)) continue;
    const w = strat.weight ? strat.weight(t) : 1;
    const newQ = Math.max(strat.minQty || 0, Math.round(q * w));
    if (newQ <= 0) continue;                     // filter-by-size: a zero size is a skip
    pnl += (p / q) * newQ;
    contracts += newQ;
    n++;
    if (p > 0) wins++;
  }
  return { n, pnl: +pnl.toFixed(2), wr: n ? +(100*wins/n).toFixed(1) : 0, cpt: contracts ? +(pnl/contracts).toFixed(4) : 0, contracts };
}

// ---- walk-forward verdict -------------------------------------------------
// STRICT COUNTING (2026-12-09 fix). The first version counted `delta >= 0` as "better", so a fold
// with ZERO change scored as a win - which is how "edge >= 0.05" reported 4/5 when two of those
// folds were no-ops and the entire +$5.05 came from a single fold. A no-op fold is evidence the
// filter did nothing there, not evidence it helped. Only delta > 0 counts as better.
function walkForward(all, strat, k) {
  const base0 = evaluate(all, { keep: () => true });
  const f = folds(all, k);
  const per = f.map(x => evaluate(x, strat));
  const basePer = f.map(x => evaluate(x, { keep: () => true }));
  const tot = evaluate(all, strat);
  let better = 0;
  for (let i = 0; i < k; i++) if (per[i].pnl > basePer[i].pnl + 1e-9) better++;
  return { total: tot, base: base0, folds: per, baseFolds: basePer, betterOf: better, k };
}

function report(name, wf) {
  const t = wf.total, b = wf.base;
  const tag = wf.betterOf === wf.k ? 'ROBUST' : (wf.betterOf >= wf.k - 1 ? 'mostly' : 'fragile');
  console.log(
    '  ' + name.padEnd(46) +
    ('n=' + t.n).padStart(8) +
    ('$' + (t.pnl - b.pnl >= 0 ? '+' : '') + (t.pnl - b.pnl).toFixed(2)).padStart(10) +
    (' ' + t.wr + '%').padStart(8) +
    (' ' + wf.betterOf + '/' + wf.k).padStart(7) +
    '  ' + tag
  );
  return { name, delta: +(t.pnl - b.pnl).toFixed(2), tag, betterOf: wf.betterOf, k: wf.k, n: t.n, wr: t.wr, pnl: t.pnl };
}

module.exports = { db, num, idOf, px, folds, evaluate, walkForward, report };
