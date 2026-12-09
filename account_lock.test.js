'use strict';
// ===========================================================================
// ACCOUNT LOCK TESTS (2026-12-09) - one book per account, and foreign trades are VISIBLE.
// ===========================================================================
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const AL = require('./account_lock.js');

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'kai-acct-'));
const LEASE = path.join(DIR, 'account.lock');
const clean = () => { try { fs.unlinkSync(LEASE); } catch (e) { } };

// ---- 1) the SENTINEL: foreign trades must be named, not silently adopted ----------------------
// This is the actual complaint: the phone showed wins the tape knew nothing about. Adoption made them
// invisible. Foreign positions must be counted and named.
const ours = [
  { market_id: 'KXBTCD-X', side: 'NO', source: 'live' },       // ours, authored
  { market_id: 'KXETHD-Y', side: 'NO', source: 'adopted', host: 'reconcile' }, // taken from the exchange, NOT ours
];
const theirs = [
  { market_id: 'KXBTCD-X', side: 'NO', quantity: 2 },          // we placed it -> matched
  { market_id: 'KXETHD-Y', side: 'NO', quantity: 1 },          // adopted row, not authored -> FOREIGN
  { market_id: 'KXRP15M-Z', side: 'NO', quantity: 3 },         // not in this book at all -> FOREIGN
];
const res = AL.classifyForeign(ours, theirs);
assert.strictEqual(res.matchedCount, 1, 'our own authored position is matched, not flagged');
assert.strictEqual(res.foreignCount, 2, 'adopted + unknown positions are both FOREIGN');
assert.strictEqual(res.foreign.find(f => f.market_id === 'KXETHD-Y').why, 'adopted_row_not_authored', 'an adopted row is foreign because we did not author it');
assert.strictEqual(res.foreign.find(f => f.market_id === 'KXRP15M-Z').why, 'not_in_this_book', 'an unknown market is foreign');
const line = AL.sentinelLine(res, '2026-12-09T20:00:00Z');
assert.ok(line.includes('FOREIGN ACCOUNT ACTIVITY'), 'the alarm names the condition');
assert.ok(line.includes('2 open position'), 'it counts them');
assert.ok(line.includes('Revoke its Kalshi API key'), 'it states the only absolute remedy');
assert.strictEqual(AL.sentinelLine({ foreignCount: 0, foreign: [] }), null, 'a clean account is silent');

// ---- 2) a FOREIGN machine holding a fresh lease is refused -------------------------------------
(async () => {
  clean();
  fs.writeFileSync(LEASE, JSON.stringify({ machine_id: 'othermachine', token: 'x', started_at: Date.now(), heartbeat: Date.now(), book: 'kai-mirror' }));
  const a = await AL.acquire(LEASE, { heartbeat: false, machineId: 'thismachine', now: Date.now() });
  assert.strictEqual(a.ok, false, 'a foreign machine holding the account must refuse this one');
  assert.strictEqual(a.reason, 'foreign_machine_holds_account', 'and the reason names it');
  assert.ok(AL.explain(a).includes('ONE BOOK PER ACCOUNT'), 'the message states the law');
  assert.strictEqual(AL.readLease(LEASE).machine_id, 'othermachine', 'the refusal must not steal the lease');

  // ---- 3) a STALE foreign lease does NOT block the book forever ---------------------------------
  fs.writeFileSync(LEASE, JSON.stringify({ machine_id: 'othermachine', token: 'x', started_at: Date.now() - 9999999, heartbeat: Date.now() - 9999999 }));
  const b = await AL.acquire(LEASE, { heartbeat: false, machineId: 'thismachine', now: Date.now() });
  assert.strictEqual(b.ok, true, 'a dead foreign machine must not hold the account forever');
  assert.strictEqual(AL.readLease(LEASE).machine_id, 'thismachine', 'this machine now owns the lease');

  // ---- 4) our OWN machine re-acquiring is fine (restart) ----------------------------------------
  const c = await AL.acquire(LEASE, { heartbeat: false, machineId: 'thismachine', now: Date.now() });
  assert.strictEqual(c.ok, true, 'our own machine restarting re-acquires its own lease');

  // ---- 5) force overrides, for the operator ------------------------------------------------------
  fs.writeFileSync(LEASE, JSON.stringify({ machine_id: 'othermachine', token: 'x', started_at: Date.now(), heartbeat: Date.now() }));
  const d = await AL.acquire(LEASE, { heartbeat: false, force: true, machineId: 'thismachine', now: Date.now() });
  assert.strictEqual(d.ok, true, 'force takes the account when the operator demands it');

  // ---- 6) release removes only OUR lease ----------------------------------------------------------
  clean();
  const e = await AL.acquire(LEASE, { heartbeat: false, machineId: 'thismachine', now: Date.now() });
  assert.ok(fs.existsSync(LEASE), 'lease exists while held');
  e.release();
  assert.strictEqual(fs.existsSync(LEASE), false, 'release clears our own lease');

  // ---- 7) machine identity is stable and non-identifying -----------------------------------------
  const id1 = AL.machineId(DIR), id2 = AL.machineId(DIR);
  assert.strictEqual(id1, id2, 'machine id is stable across calls');
  assert.ok(/^[0-9a-f]{12}$/.test(id1), 'machine id is a hash, not a hostname or username');
  assert.ok(!id1.includes(os.hostname()), 'the raw hostname never appears in the id');

  clean();
  try { fs.rmdirSync(DIR); } catch (e) { }
  console.log('ACCOUNT LOCK TESTS PASS - one book per account, and foreign trades are named out loud.');
})().catch((e) => { console.error('ACCOUNT LOCK TESTS FAILED:', e.message); process.exit(1); });
