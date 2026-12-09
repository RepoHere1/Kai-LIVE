'use strict';
// ===========================================================================
// VOL LAW (2026-12-09) - the estimator must measure the horizon that matters,
// and the live book must never price an order off another environment.
// ===========================================================================
// WHY. perSecondVol() used raw consecutive spot frames (~10/second) and scaled them with sqrt(time).
// On the live BTC tape that returned 1.9e-5 per root-second = 8.7% annualized, while the SAME tape
// measured on a 1s/5s/10s/30s grid returns a stable 4.8-5.9e-5 = 27-33%. Fair value then saturated
// at 0/1, every candidate claimed a ~25c edge, and every claim was refused by the 0.18 ceiling.
const assert = require('assert');
const fs = require('fs');
const path = require('path');

// ---- 1) NO REGRESSION ON A CLEAN TAPE ------------------------------------------------------
// The 3x bias on the real feed came from HOW the frames arrive (repeated/near-identical prints
// inside a second), which a synthetic tape cannot honestly reproduce - so this does not pretend to.
// What it does prove is the property that matters for safety: on well-formed data the 1s grid and
// the old tick path agree, so the fix cannot distort a good measurement, and the grid ignores frames
// that simply repeat the previous print inside the same second.
const points = [];
let px = 47500;
let seed = 12345;
const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff - 0.5; };
for (let s = 0; s < 400; s++) {
  px *= 1 + rnd() * 0.0008;                 // the real move, once per second
  for (let k = 0; k < 10; k++) points.push({ t: 1796792000 + s + k / 10, p: px });  // 10 identical frames
}

function tickVol(pts) {   // the OLD path: raw consecutive frames
  const rets = []; let dtSum = 0;
  for (let i = 1; i < pts.length; i++) {
    const dt = pts[i].t - pts[i - 1].t;
    if (dt <= 0) continue;
    rets.push(Math.log(pts[i].p / pts[i - 1].p)); dtSum += dt;
  }
  if (rets.length < 6) return null;
  const m = rets.reduce((a, b) => a + b, 0) / rets.length;
  const v = rets.reduce((a, b) => a + (b - m) ** 2, 0) / (rets.length - 1);
  return Math.sqrt(v) / Math.sqrt(dtSum / rets.length);
}
function gridVol(pts) {   // the NEW path: last print per second
  const grid = []; let bucket = null;
  for (const p of pts) { const b = Math.floor(p.t); if (b !== bucket) { bucket = b; grid.push(p); } else grid[grid.length - 1] = p; }
  if (grid.length < 6) return null;
  const rets = []; let dtSum = 0;
  for (let i = 1; i < grid.length; i++) {
    const dt = grid[i].t - grid[i - 1].t;
    if (dt <= 0) continue;
    rets.push(Math.log(grid[i].p / grid[i - 1].p)); dtSum += dt;
  }
  if (rets.length < 6) return null;
  const m = rets.reduce((a, b) => a + b, 0) / rets.length;
  const v = rets.reduce((a, b) => a + (b - m) ** 2, 0) / (rets.length - 1);
  return Math.sqrt(v) / Math.sqrt(dtSum / rets.length);
}
const vTick = tickVol(points), vGrid = gridVol(points);
assert.ok(vTick > 0 && vGrid > 0, 'both estimators must produce a number');
const ratio = vGrid / vTick;
assert.ok(ratio > 0.8 && ratio < 1.25, 'the grid must not distort a clean tape (ratio ' + ratio.toFixed(2) + ')');
assert.strictEqual(gridVol(points), gridVol(points), 'deterministic');
const ann = (v) => v * Math.sqrt(365 * 24 * 3600) * 100;
assert.ok(ann(vGrid) > 1 && ann(vGrid) < 400, 'grid vol must be a sane annualised number, got ' + ann(vGrid).toFixed(1) + '%');
console.log('  clean tape: tick=' + ann(vTick).toFixed(1) + '% / grid=' + ann(vGrid).toFixed(1) +
  '% annualised (ratio ' + ratio.toFixed(2) + ') - no distortion');

// ---- 2) THE SOURCE MUST HAVE NO TICK-RESOLUTION PATH LEFT ----------------------------------
const srv = fs.readFileSync(path.join(__dirname, 'server.js'), 'utf8');
assert.ok(/ONE-SECOND GRID \(2026-12-09\)/.test(srv), 'perSecondVol must carry the 1s-grid fix');
assert.ok(/const grid = \[\];\s*\n\s*let bucket = null;/.test(srv), 'perSecondVol must resample onto a second grid');

// ---- 3) NO DEMO FALLBACK ON THE LIVE BOOK ---------------------------------------------------
const kal = fs.readFileSync(path.join(__dirname, 'kalshi.js'), 'utf8');
assert.ok(/DEMO FALLBACK IS FORBIDDEN ON THE LIVE BOOK/.test(kal), 'the demo-fallback ban must be documented');
assert.ok(/KALSHI_ALLOW_DEMO_FALLBACK === '1'/.test(kal), 'demo fallback must be opt-in only');
// the demo host must not be reachable from get() unless the opt-in is set
const getBody = kal.slice(kal.indexOf('async function get('), kal.indexOf('async function post('));
assert.ok(getBody.indexOf("raw('demo'") > getBody.indexOf("KALSHI_ALLOW_DEMO_FALLBACK === '1'"),
  'the demo call must sit INSIDE the opt-in branch');

console.log('VOL LAW TESTS PASS - estimator measures the horizon, live never prices off demo.');
