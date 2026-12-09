'use strict';
// ===========================================================================
// HOUR LAW TEST - OPERATOR LAW 2026-12-08: NO HOUR BLOCKING, EVER.
// "there is no such thing as hour blocking, we cure it with smarter to overcome any hour issue."
// ===========================================================================
// Two things are proven here, and they are different:
//   (1) NO HOUR CAN BE REFUSED - not by edge_law's per-lane masks, not by the book-wide list, not by
//       the entry path. A mask that is set anyway is ignored and logged, never obeyed.
//   (2) EVERY HOUR KEEPS ITS EVIDENCE SIZE - the hour governor may shrink an order to 40%, but never
//       to zero, so a bad hour is still measured instead of being closed and forgotten.
const assert = require('assert');
const law = require('./edge_law.js');
const H = require('./hour_law.js');

const T0 = Date.parse('2026-12-02T00:00:00Z');
const iso = (ms) => new Date(ms).toISOString();
// A settled row in a chosen UTC hour. `cpt` is the AVERAGE cents per contract; the individual rows
// alternate around it because a book of identical outcomes has zero variance, which the governors
// correctly refuse to act on (t=0). Real settlements always vary.
const row = (lane, hour, cpt, i) => {
  const jitter = (i % 5 === 0) ? +1 : -1;
  const one = cpt + jitter * Math.abs(cpt) * 0.6;
  return {
    strategy: lane, side: 'NO', quantity: 4, entry_price: 0.5, cost_basis: 2,
    pnl_net: one * 4, opened: iso(T0 + hour * 3600e3 + i * 60e3), closed_at: iso(T0 + hour * 3600e3 + 600e3 + i * 60e3),
  };
};

(() => {
  // 1) NO PER-LANE MASK IS HONOURED. Every lane, every hour of the day, edge_law must say "allowed".
  const lanes = Object.keys(law.BANDS).concat(Object.keys(law.BAND_OVERRIDES));
  for (const lane of lanes) {
    for (let h = 0; h < 24; h++) {
      assert.strictEqual(law.hourBlockedFor(lane, h), false,
        'LAW 2026-12-08 VIOLATED: ' + lane + ' blocked at ' + h + 'Z');
    }
  }
  // ...and an UNKNOWN lane cannot invent a mask either.
  assert.strictEqual(law.hourBlockedFor('a_lane_never_heard_of', 21), false);
  assert.deepStrictEqual(Object.keys(law.HOUR_BLOCK), [], 'HOUR_BLOCK must be empty');
  console.log('  ' + lanes.length + ' lanes x 24 hours: no hour can be refused');
})();

(() => {
  // 2) THE HOUR GOVERNOR SHRINKS, NEVER BLOCKS. Feed it one clearly toxic hour and one clearly good
  //    hour, both with plenty of evidence, and check the weights.
  const trades = [];
  for (let i = 0; i < 40; i++) {
    trades.push(row('btc_1h_updown', 4, -0.30, i));   // 04Z: a real bleeder on this book
    trades.push(row('btc_1h_updown', 20, +0.25, i));  // 20Z: the best hour in the book
  }
  const gov = H.create({ getTrades: () => trades, since: '2026-12-01' });
  const toxic = gov.weightFor('btc_1h_updown', 4);
  const good = gov.weightFor('btc_1h_updown', 20);
  const unknown = gov.weightFor('btc_1h_updown', 11);  // no rows at all in 11Z

  assert.strictEqual(toxic, H.W_TOXIC, 'a proven toxic hour must be shrunk, got ' + toxic);
  assert.strictEqual(good, H.W_FULL, 'a proven good hour keeps full size, got ' + good);
  assert.strictEqual(unknown, H.W_FULL, 'an unmeasured hour must keep full size, got ' + unknown);
  console.log('  weights: 04Z=' + toxic + '  20Z=' + good + '  unmeasured 11Z=' + unknown);
})();

(() => {
  // 3) A WEIGHT OF ZERO IS UNREPRESENTABLE. Not one hour of the 24 may price below the ward floor,
  //    and applyWeight may never return 0 for a lane that was willing to trade.
  const sizeLaw = require('./size_law.js');
  const trades = [];
  for (let h = 0; h < 24; h++) for (let i = 0; i < 40; i++) trades.push(row('xrp_updown', h, -0.50, i));
  const gov = H.create({ getTrades: () => trades, since: '2026-12-01' });
  for (let h = 0; h < 24; h++) {
    const w = gov.weightFor('xrp_updown', h);
    assert.ok(w > 0, 'LAW 2026-12-08 VIOLATED: hour ' + h + ' priced at ' + w);
    assert.ok(w <= 1, 'the hour governor is CLAMP ONLY, hour ' + h + ' got ' + w);
    assert.ok(sizeLaw.applyWeight(10, w) >= 1, 'hour ' + h + ' must still buy one contract');
  }
  console.log('  all 24 hours priced in (0,1] and every one still buys a contract');
})();

(() => {
  // 4) THE REPORT CANNOT REPORT A BLOCK. /api/hours is what the operator reads; it must show 24
  //    hours, every one tradeable, none flagged as blocked.
  const trades = [];
  for (let i = 0; i < 40; i++) trades.push(row('eth_updown', 7, -0.40, i));
  const rep = H.create({ getTrades: () => trades, since: '2026-12-01' }).report();
  assert.strictEqual(rep.hours.length, 24, 'the report must carry all 24 hours');
  for (const h of rep.hours) {
    assert.strictEqual(h.blocked, false, 'LAW 2026-12-08 VIOLATED: report marks ' + h.hour + 'Z blocked');
    assert.ok(h.weight > 0, 'reported weight must be > 0');
  }
  assert.ok(/NO HOUR BLOCKING/.test(rep.law), rep.law);
  console.log('  report: 24 hours, none blocked, worst=' + rep.worst.hour + 'Z @ ' + rep.worst.weight);
})();

(() => {
  // 5) THE OLD LIE - the config default that shut 21Z and 23Z off whenever trading_hours was absent.
  //    server.hourBlockedUtc() lives inside server.js (which boots a process), so the law is asserted
  //    where it is enforceable: the engine's hour gate is now a logging tripwire, and the source must
  //    not contain the old refusal path or the [21,23] default.
  const fs = require('fs');
  const src = fs.readFileSync(require('path').join(__dirname, 'server.js'), 'utf8');
  assert.ok(!/blocked_utc[^\n]*\[21, 23\]/.test(src), 'the [21,23] hour-block DEFAULT must not exist');
  assert.ok(/function hourBlockedUtc\(\)[\s\S]{0,600}?return null;/.test(src),
    'hourBlockedUtc() must return null unconditionally');
  const eng = fs.readFileSync(require('path').join(__dirname, 'live_engine.js'), 'utf8');
  assert.ok(!/ls\.last_skip = 'trading-hours law/.test(eng), 'the trading-hours refusal must be gone');
  assert.ok(!/ls\.last_skip = 'lane hour law/.test(eng), 'the lane hour refusal must be gone');
  console.log('  no hour refusal path remains in server.js or live_engine.js');
})();

console.log('HOUR LAW TESTS PASS - 2026-12-08: the clock is a price, not a gate.');
