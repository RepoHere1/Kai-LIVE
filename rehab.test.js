'use strict';
// REHAB v2 unit tests, upgraded to the HOSPITAL LAW (2026-12-08): retrofit, re-admission,
// discharge to full size, no hospices, no halves. There is no test here for a halt because there
// is no halt: the law says a losing lane is admitted and cured, never killed.
const assert = require('assert');
const mod = require('./rehab.js');

function mk(trades, records) {
  return mod.create({
    getTrades: () => trades,
    getRecords: () => records,
    log: () => {},
  });
}
const T0 = Date.parse('2026-11-01T00:00:00Z');
const iso = (ms) => new Date(ms).toISOString();

// A lane whose low-edge entries lose and whose high-edge entries win.
// Interleaved timestamps so both chronological halves contain both kinds.
function sickLane(n) {
  const out = [];
  for (let i = 0; i < n; i++) {
    const high = i % 2 === 1;
    out.push({ strategy: 'eth_updown', edge_at_entry: high ? 0.25 : 0.05, entry_price: 0.4,
      pnl: high ? 0.5 : -0.3, opened: iso(T0 + i * 1000), closed_at: iso(T0 + i * 1000 + 500) });
  }
  return out;
}

(() => {
  // 1) RETROFIT: a refuted lane with a replay-positive subset gets a new DNA on probation.
  const recs = {};
  const g = mk(sickLane(80), recs);
  const v = g.evaluate('eth_updown', 'refuted');
  assert.strictEqual(v.verdict, 'probation', 'retrofit must return probation: ' + JSON.stringify(v));
  assert.strictEqual(v.max_qty, 1);
  assert.strictEqual(v.allowed, true);
  assert.strictEqual(recs.eth_updown.gen, 1);
  // The losers sit at edge 0.05 and the winners at 0.25. The DNA bar must
  // exclude the losers and keep the winners. Ties on EV go to the loosest bar.
  const d = recs.eth_updown.dna;
  assert.ok(d.edge_bar > 0.05 && d.edge_bar <= 0.25, 'DNA bar must exclude losers, keep winners: ' + d.edge_bar);
  // Entry DNA enforcement at the booking chokepoint.
  assert.strictEqual(g.entryCheck('eth_updown', 0.05, 0.4).ok, false, 'loser-edge entry refused');
  assert.strictEqual(g.entryCheck('eth_updown', 0.25, 0.4).ok, true, 'winner-edge entry allowed');
  if (d.price_max < 1) {
    assert.strictEqual(g.entryCheck('eth_updown', 0.25, d.price_max + 0.01).ok, false, 'outside DNA price band refused');
  }
  console.log('  retrofit: ok');
})();

(() => {
  // 2) DEATH SPIRAL IS A RE-ADMISSION, NOT A HALT (LAW 2026-12-08). Four straight losses buy the
  //    lane a ward bed - one contract on ordinary gates - not a bullet.
  const recs = {};
  const trades = sickLane(80);
  const g = mk(trades, recs);
  g.evaluate('eth_updown', 'refuted');                // adopt gen 1
  const treated = Date.parse(recs.eth_updown.treated_at);
  for (let i = 0; i < 4; i++) {                       // four losers on the DNA, after treatment
    trades.push({ strategy: 'eth_updown', edge_at_entry: 0.5, entry_price: 0.4, pnl: -0.5,
      opened: iso(treated + 1000 + i * 1000), closed_at: iso(treated + 1500 + i * 1000) });
  }
  const v = g.evaluate('eth_updown', 'refuted');
  assert.strictEqual(v.allowed, true, 'death spiral must NOT kill the lane: ' + JSON.stringify(v));
  assert.strictEqual(v.max_qty, 1, 'the ward dose is one contract');
  assert.strictEqual(recs.eth_updown.status, 'probation', 'a death spiral leaves the lane in the ward');
  assert.notStrictEqual(recs.eth_updown.status, 'halted', 'no lane may ever be halted');
  // The spiral is RECORDED even though there is no size left to revoke - the operator must see it.
  assert.strictEqual(recs.eth_updown.spiral_n, 4, 'the spiral must be visible in the record');
  assert.strictEqual(recs.eth_updown.streak, 4);
  console.log('  death-spiral recorded, lane stays alive: ok');
})();

(() => {
  // 3) NO CURE FOUND = EVIDENCE PROBATION, never death. The lane keeps trading at 1 contract on its
  //    ORDINARY gates, so its record keeps growing and the next diagnosis has something to read.
  const losers = [];
  for (let i = 0; i < 60; i++) losers.push({ strategy: 'dead_lane', edge_at_entry: 0.1, entry_price: 0.5, pnl: -0.3,
    opened: iso(T0 + i * 1000), closed_at: iso(T0 + i * 1000 + 500) });
  const recs = {};
  const g = mk(losers, recs);
  const v = g.evaluate('dead_lane', 'refuted');
  assert.strictEqual(v.allowed, true, 'a lane with no cure must be ADMITTED, not killed: ' + JSON.stringify(v));
  assert.strictEqual(v.max_qty, 1);
  assert.strictEqual(recs.dead_lane.status, 'probation');
  assert.notStrictEqual(recs.dead_lane.status, 'halted');
  assert.notStrictEqual(recs.dead_lane.status, 'hospice', 'there is no hospice - only a ward');
  assert.ok(/evidence probation/.test(recs.dead_lane.release_reason), recs.dead_lane.release_reason);
  // The ward DNA is permissive BY CONSTRUCTION: it refuses nothing, the ordinary gates decide.
  assert.strictEqual(g.entryCheck('dead_lane', 0.05, 0.5).ok, true, 'the ward must not refuse ordinary entries');
  assert.strictEqual(g.entryCheck('dead_lane', 0.30, 0.95).ok, true, 'the ward is permissive at the top too');
  // LEGACY RESURRECTION: a stored halt/hospice is healed on read, never honoured.
  const old = { legacy: { status: 'hospice', attempts: 1 }, dead: { status: 'halted', gen: 2, failed_dnas: [] } };
  mk([], old).report();
  assert.strictEqual(old.legacy.status, 'probation', 'v1 hospice resurrected into the ward');
  assert.strictEqual(old.dead.status, 'probation', 'a stored halt is resurrected, not obeyed');
  assert.ok(/RESURRECTED/.test(old.dead.release_reason), old.dead.release_reason);
  console.log('  no-cure admission + legacy resurrection: ok');
})();

(() => {
  // 4) GENERATION CAP is not a death sentence: no further retrofits, but the lane stays in the ward
  //    on ordinary gates where cohort evidence alone can still discharge it.
  const recs = { eth_updown: { status: 'clean', gen: 5, failed_dnas: [] } };
  const g = mk(sickLane(80), recs);
  const v = g.evaluate('eth_updown', 'refuted');
  assert.strictEqual(v.allowed, true, 'the cap must not kill: ' + JSON.stringify(v));
  assert.strictEqual(v.max_qty, 1);
  assert.strictEqual(recs.eth_updown.status, 'probation');
  assert.ok(/cap/.test(recs.eth_updown.release_reason), recs.eth_updown.release_reason);
  console.log('  generation cap keeps the lane alive: ok');
})();

(() => {
  // 5) DISCHARGE - "RETURN THEM TO WIN BIG". A ward lane whose own cohort earns DISCHARGE_EV per
  //    contract over DISCHARGE_N trades gets FULL SIZE back: max_qty null, no ward ceiling.
  const recs = { champ: { status: 'graduated', gen: 1, failed_dnas: [],
    dna: { edge_bar: 0, price_min: 0, price_max: 1, side: null }, treated_at: iso(T0 - 5000) } };
  const trades = [];
  for (let i = 0; i < 24; i++) trades.push({ strategy: 'champ', edge_at_entry: 0.20, entry_price: 0.60, pnl: 0.5,
    opened: iso(T0 + i * 1000), closed_at: iso(T0 + i * 1000 + 500) });
  const g = mk(trades, recs);
  const v = g.evaluate('champ', 'refuted');
  assert.strictEqual(recs.champ.status, 'discharged', 'a proven cohort must be discharged: ' + JSON.stringify(v));
  assert.strictEqual(v.allowed, true);
  assert.strictEqual(v.verdict, 'proven');
  assert.strictEqual(v.max_qty, null, 'DISCHARGED lane must get full size back (null ceiling)');
  assert.ok(/DISCHARGED/.test(v.reason), v.reason);

  // ...and if a discharged lane turns bad, it loses its SIZE, never its life.
  for (let i = 0; i < 24; i++) trades.push({ strategy: 'champ', edge_at_entry: 0.20, entry_price: 0.60, pnl: -0.4,
    opened: iso(T0 + 100000 + i * 1000), closed_at: iso(T0 + 100000 + i * 1000 + 500) });
  const g2 = mk(trades, recs);
  const v2 = g2.evaluate('champ', 'refuted');
  assert.strictEqual(v2.allowed, true, 'size revocation must not kill the lane');
  assert.strictEqual(v2.max_qty, 1);
  assert.strictEqual(recs.champ.status, 'probation');
  assert.ok(/size revoked|re-admitted/.test(recs.champ.release_reason), recs.champ.release_reason);
  console.log('  discharge to full size + size revocation: ok');
})();

(() => {
  // 6) RECONCILE - the ward is judged on a CLOCK. A lane that stops producing candidates must still
  //    be able to earn its discharge; without reconcile() only an entry attempt would ever check.
  const recs = { idle_champ: { status: 'graduated', gen: 1, failed_dnas: [],
    dna: { edge_bar: 0, price_min: 0, price_max: 1, side: null }, treated_at: iso(T0 - 5000) } };
  const trades = [];
  for (let i = 0; i < 25; i++) trades.push({ strategy: 'idle_champ', edge_at_entry: 0.20, entry_price: 0.60, pnl: 0.5,
    opened: iso(T0 + i * 1000), closed_at: iso(T0 + i * 1000 + 500) });
  const g = mk(trades, recs);
  const out = g.reconcile();
  const me = out.filter((o) => o.lane === 'idle_champ')[0];
  assert.ok(me, 'reconcile must report the lane');
  assert.strictEqual(recs.idle_champ.status, 'discharged', 'a clock pass must discharge a proven cohort');
  assert.strictEqual(me.max_qty, null, 'and hand back full size');
  console.log('  reconcile discharges on the clock: ok');
})();

(() => {
  // 7) DISCHARGE ON THE LANE'S OWN RECORD (2026-12-09). A lane whose own settled window clears the
  //    STRONG bar (n>=20, >=4 c/ct, t>=1.2) is NOT in distress - holding it at one contract is the
  //    "killed slowly" the law forbids. This is the bug that clamped the book's engine lane
  //    (btc_1h_updown, +14.16 c/ct, t=3.28) to ONE contract.
  const recs = { engine: { status: 'graduated', gen: 1, failed_dnas: [],
    dna: { edge_bar: 0, price_min: 0, price_max: 1, side: null }, treated_at: iso(T0 - 5000) } };
  const trades = [];
  for (let i = 0; i < 40; i++) trades.push({ strategy: 'engine', edge_at_entry: 0.2, entry_price: 0.55,
    pnl: (i % 6 === 0) ? -0.55 : 0.45, opened: iso(T0 + i * 1000), closed_at: iso(T0 + i * 1000 + 500) });
  const g = mk(trades, recs);
  const v = g.reconcile().filter((o) => o.lane === 'engine')[0];
  assert.strictEqual(recs.engine.status, 'discharged', 'a strongly positive own record must be discharged');
  assert.strictEqual(v.max_qty, null, 'and must carry no ward ceiling');

  // ...but a BLEEDER can never clear it, however long its record.
  const bad = { status: 'graduated', gen: 1, failed_dnas: [],
    dna: { edge_bar: 0, price_min: 0, price_max: 1, side: null }, treated_at: iso(T0 - 5000) };
  const recs2 = { bleeder: bad };
  const losers = [];
  for (let i = 0; i < 40; i++) losers.push({ strategy: 'bleeder', edge_at_entry: 0.2, entry_price: 0.55,
    pnl: (i % 6 === 0) ? 0.45 : -0.55, opened: iso(T0 + i * 1000), closed_at: iso(T0 + i * 1000 + 500) });
  mk(losers, recs2).reconcile();
  assert.notStrictEqual(bad.status, 'discharged', 'a negative record must never be discharged');
  console.log('  own-record discharge frees the earner, never the bleeder: ok');
})();

console.log('REHAB V2 TESTS PASS - hospital law (2026-12-08): no lane is ever killed');
