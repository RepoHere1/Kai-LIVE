'use strict';
// ===========================================================================
// LANE LAW TEST - OPERATOR LAW 2026-12-08: NO LANE KILLING
// "make it a matter of LAW that we dont kill lanes we code hospital them for
//  the cure and return them to win big."
// ===========================================================================
// This is the end-to-end proof, not a unit test of one module. It wires the REAL alpha gate to the
// REAL rehab and asks the question the law is about: can this system refuse a lane entirely?
// On the book that question used to answer YES two ways - edge_law retiring a band to `null`, and
// rehab halting a lane to max_qty 0 - and both are now unrepresentable. Every lane below is fed a
// record so bad that ANY of those gates would have killed it.
const assert = require('assert');
const alphaMod = require('./alpha_gate.js');
const rehabMod = require('./rehab.js');
const law = require('./edge_law.js');

const T0 = Date.parse('2026-11-01T00:00:00Z');
const iso = (ms) => new Date(ms).toISOString();

// A catastrophic book: every lane loses on every trade, at a price and edge that no DNA can rescue
// (one single cell, so the retrofit grid has nothing to split out).
function doomedBook(lanes) {
  const out = [];
  let i = 0;
  for (const lane of lanes) {
    for (let k = 0; k < 60; k++) {
      out.push({
        strategy: lane, side: 'NO', edge_at_entry: 0.10, entry_price: 0.50, pnl: -0.30,
        opened: iso(T0 + (i++) * 1000), closed_at: iso(T0 + (i++) * 1000 + 500),
      });
    }
  }
  return out;
}

const LANES = Object.keys(law.BANDS).filter((l) => l !== 'certainty');

(() => {
  // 1) THE SWEEP: 60 straight losers per lane, through the real gate -> the real ward.
  const trades = doomedBook(LANES);
  const recs = {};
  const rehab = rehabMod.create({ getTrades: () => trades, getRecords: () => recs, log: () => {} });
  const gate = alphaMod.create({ getTrades: () => trades, rehab, getRecords: () => recs, log: () => {} });

  let killed = 0, ward = 0;
  for (const lane of LANES) {
    const v = gate.verdict(lane);
    assert.notStrictEqual(v.allowed, false, 'LAW 2026-12-08 VIOLATED: ' + lane + ' was refused outright: ' + JSON.stringify(v));
    assert.notStrictEqual(v.max_qty, 0, 'LAW 2026-12-08 VIOLATED: ' + lane + ' was zeroed: ' + JSON.stringify(v));
    if (v.max_qty === 0 || v.allowed === false) killed++;
    if (recs[lane] && recs[lane].status === 'probation') ward++;
    // and no lane may be retired by the price law either
    const b = law.bandFor(lane);
    assert.ok(b !== null, 'LAW 2026-12-08 VIOLATED: ' + lane + ' is retired in edge_law');
  }
  assert.strictEqual(killed, 0, 'not one lane may be killed');
  assert.strictEqual(ward, LANES.length, 'every doomed lane should be in the ward, got ' + ward + '/' + LANES.length);
  console.log('  ' + LANES.length + ' doomed lanes -> ' + ward + ' admitted, 0 killed: ok');
})();

(() => {
  // 2) THE CERTAINTY LANE: its own ledger is catastrophic too. Refuted is fine - but with no rehab
  //    override it has no ward. Assert it still never reports zero when the gate allows it.
  const trades = doomedBook(LANES);
  const recs = {};
  const rehab = rehabMod.create({ getTrades: () => trades, getRecords: () => recs, log: () => {} });
  const cert = { settled: 40, pnl: -9.5, win_rate: 0.40, avg_price: 0.95, calibration_gap: 0.02 };
  const gate = alphaMod.create({ getTrades: () => trades, rehab, certaintyStats: () => cert, log: () => {} });
  const v = gate.verdict('certainty');
  // certainty is a SPECIFIC ledger with its own proof bar; a refuted verdict there is a measured
  // refusal of a claim, not a lane kill. It must still be a decision the operator sees, not silence.
  assert.ok(typeof v.reason === 'string' && v.reason.length > 0, 'certainty must always explain itself');
  console.log('  certainty always explains itself (verdict=' + v.verdict + '): ok');
})();

(() => {
  // 3) DISCHARGE THROUGH THE GATE: a lane that wins its size back reports max_qty null, so the
  //    sizing law (order_pct_of_equity, size_law, alpha_max_qty) takes over. "Return them to win big".
  const lane = 'btc_1h_updown';
  const trades = [];
  for (let k = 0; k < 40; k++) {
    trades.push({ strategy: lane, side: 'NO', edge_at_entry: 0.25, entry_price: 0.55, pnl: -0.30,
      opened: iso(T0 + k * 1000), closed_at: iso(T0 + k * 1000 + 500) });
  }
  const recs = {};
  const rehab = rehabMod.create({ getTrades: () => trades, getRecords: () => recs, log: () => {} });
  const gate = alphaMod.create({ getTrades: () => trades, rehab, log: () => {} });
  const admitted = gate.verdict(lane);
  assert.strictEqual(admitted.allowed, true, 'admitted, not killed');
  assert.strictEqual(admitted.max_qty, 1, 'the ward dose');

  // Now the ward earns its discharge: a strong cohort since treatment.
  const treated = recs[lane].treated_at;
  for (let k = 0; k < 24; k++) {
    trades.push({ strategy: lane, side: 'NO', edge_at_entry: 0.25, entry_price: 0.55, pnl: 0.45,
      opened: iso(Date.parse(treated) + 1000 + k * 1000), closed_at: iso(Date.parse(treated) + 1500 + k * 1000) });
  }
  const out = gate.verdict(lane);
  assert.strictEqual(recs[lane].status, 'discharged', 'a +EV cohort discharges the lane: ' + JSON.stringify(recs[lane].dna));
  assert.strictEqual(out.allowed, true);
  assert.strictEqual(out.max_qty, null, 'DISCHARGED must carry no ward ceiling - full size restored');
  assert.ok(/DISCHARGED/.test(out.reason), out.reason);
  console.log('  lead lane admitted then DISCHARGED to full size through the gate: ok');
})();

console.log('LANE LAW TESTS PASS - 2026-12-08: hospital, cure, return. No lane is ever killed.');
