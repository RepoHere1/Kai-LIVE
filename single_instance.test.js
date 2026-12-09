'use strict';
// ===========================================================================
// SINGLE INSTANCE LAW TESTS (2026-12-09) - two servers must never both live.
// ===========================================================================
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const SI = require('./single_instance.js');

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'kai-single-'));
const LOCK = path.join(DIR, 'test.lock');
const clean = () => { try { fs.unlinkSync(LOCK); } catch (e) { } };

// ---- 1) first acquire wins, lock is written and readable --------------------------------------
(async () => {
  clean();
  const a = await SI.acquire(LOCK, { heartbeat: false, isAlive: () => false, probe: () => Promise.resolve(false) });
  assert.strictEqual(a.ok, true, 'a clear lock path must be acquirable');
  const rec = SI.readLock(LOCK);
  assert.strictEqual(rec.pid, process.pid, 'the lock records the owning pid');
  assert.ok(rec.token, 'the lock carries a token so release can prove ownership');
  assert.ok(rec.started_at > 0, 'the lock records when it started');

  // ---- 2) a SECOND server with a HEALTHY incumbent REFUSES --------------------------------------
  // The incumbent is a DIFFERENT pid (a real second server always is). Writing a foreign lock is what
  // makes this a true second-instance test rather than a re-entrant acquire by the same process.
  clean();
  fs.writeFileSync(LOCK, JSON.stringify({ pid: 4242, token: 'incumbent', started_at: Date.now() - 5000, heartbeat: Date.now() }));
  const b = await SI.acquire(LOCK, { heartbeat: false, isAlive: () => true, probe: () => Promise.resolve(true) });
  assert.strictEqual(b.ok, false, 'a healthy incumbent must refuse the newcomer');
  assert.strictEqual(b.reason, 'incumbent_serving', 'and the reason names it as serving');
  assert.strictEqual(SI.readLock(LOCK).pid, 4242, 'the refusal must NOT overwrite the incumbent lock');
  assert.ok(SI.explain(b).includes('SERVING'), 'the refusal message says SERVING');
  assert.ok(SI.explain(b).includes('ONE SERVER ONLY'), 'the refusal message states the law');

  // ---- 3) alive-but-NOT-serving but heartbeat FRESH still refuses -------------------------------
  clean();
  fs.writeFileSync(LOCK, JSON.stringify({ pid: 999999, token: 'x', started_at: Date.now(), heartbeat: Date.now() }));
  const c = await SI.acquire(LOCK, { heartbeat: false, isAlive: () => true, probe: () => Promise.resolve(false) });
  assert.strictEqual(c.ok, false, 'a fresh heartbeat must refuse even if the port does not answer yet (it is still booting)');
  assert.strictEqual(c.reason, 'incumbent_alive', 'reason is incumbent_alive');

  // ---- 4) DEAD incumbent -> the newcomer TAKES OVER (this is how the winner lives) --------------
  clean();
  fs.writeFileSync(LOCK, JSON.stringify({ pid: 4242, token: 'dead', started_at: Date.now() - 999999, heartbeat: Date.now() - 999999 }));
  const d = await SI.acquire(LOCK, { heartbeat: false, isAlive: () => false, probe: () => Promise.resolve(false) });
  assert.strictEqual(d.ok, true, 'a dead incumbent must NOT block the book forever');
  assert.strictEqual(SI.readLock(LOCK).pid, process.pid, 'the newcomer now owns the lock');

  // ---- 5) ALIVE but WEDGED (stale heartbeat, not answering) -> TAKES OVER -----------------------
  clean();
  fs.writeFileSync(LOCK, JSON.stringify({ pid: 5150, token: 'wedged', started_at: Date.now() - 999999, heartbeat: Date.now() - 999999 }));
  const e = await SI.acquire(LOCK, { heartbeat: false, isAlive: () => true, probe: () => Promise.resolve(false) });
  assert.strictEqual(e.ok, true, 'a wedged server must not hold the account forever');
  assert.strictEqual(SI.readLock(LOCK).pid, process.pid, 'the newcomer takes over a wedged lock');

  // ---- 6) CORRUPT lock file -> TAKES OVER (never brick the book on a bad file) ------------------
  clean();
  fs.writeFileSync(LOCK, 'not json at all{{{');
  const f = await SI.acquire(LOCK, { heartbeat: false, isAlive: () => true, probe: () => Promise.resolve(false) });
  assert.strictEqual(f.ok, true, 'a corrupt lock must not brick the book while NOTHING is serving');
  assert.strictEqual(SI.readLock(LOCK).pid, process.pid, 'the newcomer replaces a corrupt lock');

  // ---- 6b) CORRUPT lock file WHILE SOMETHING IS SERVING -> REFUSES -----------------------------
  // FOUND LIVE 2026-12-09: a lock seeded with a UTF-8 BOM is corrupt to JSON.parse, and the first
  // version then took over - a SECOND SERVER booted past the law with transmission=ON and only the
  // port stopped it. An unreadable lock is never proof the account is free.
  clean();
  fs.writeFileSync(LOCK, '\uFEFF{"pid":5312,"token":"bom-seed"}');   // the exact shape that slipped through
  const f2 = await SI.acquire(LOCK, { heartbeat: false, isAlive: () => true, probe: () => Promise.resolve(true) });
  assert.strictEqual(f2.ok, false, 'a corrupt lock must NOT hand over the account while a server is answering');
  assert.strictEqual(f2.reason, 'unreadable_lock_but_serving', 'and it must say exactly why');
  assert.ok(SI.explain(f2).includes('ONE SERVER ONLY'), 'the message states the law');

  // ---- 7) release() removes ONLY our own lock --------------------------------------------------
  clean();
  const g = await SI.acquire(LOCK, { heartbeat: false, isAlive: () => false, probe: () => Promise.resolve(false) });
  assert.ok(fs.existsSync(LOCK), 'the lock exists while we own it');
  g.release();
  assert.strictEqual(fs.existsSync(LOCK), false, 'release removes our lock so a restart is clean');

  // ---- 8) release() must NOT delete a lock that someone newer now owns -------------------------
  clean();
  const h = await SI.acquire(LOCK, { heartbeat: false, isAlive: () => false, probe: () => Promise.resolve(false) });
  fs.writeFileSync(LOCK, JSON.stringify({ pid: 7777, token: 'newer-owner', started_at: Date.now(), heartbeat: Date.now() }));
  h.release();
  assert.ok(fs.existsSync(LOCK), 'a stale release must never delete the CURRENT owner lock');
  assert.strictEqual(SI.readLock(LOCK).token, 'newer-owner', 'the newer owner still holds it');

  // ---- 9) force overrides (the documented operator escape hatch) --------------------------------
  clean();
  fs.writeFileSync(LOCK, JSON.stringify({ pid: 8888, token: 'incumbent', started_at: Date.now(), heartbeat: Date.now() }));
  const i = await SI.acquire(LOCK, { heartbeat: false, force: true, isAlive: () => true, probe: () => Promise.resolve(true) });
  assert.strictEqual(i.ok, true, 'force must override a healthy incumbent when the operator demands it');
  assert.strictEqual(SI.readLock(LOCK).pid, process.pid, 'force writes our lock');

  // ---- 10) isPidAlive: our own pid is alive, an absurd pid is not -------------------------------
  assert.strictEqual(SI.isPidAlive(process.pid), true, 'we are alive');
  assert.strictEqual(SI.isPidAlive(-1), false, 'a nonsense pid is not alive');
  assert.strictEqual(SI.isPidAlive(0), false, 'pid 0 is never us');

  clean();
  fs.rmdirSync(DIR);
  console.log('SINGLE INSTANCE LAW TESTS PASS - one server only, and the survivor is never evicted.');
})().catch((e) => { console.error('SINGLE INSTANCE TESTS FAILED:', e.message); process.exit(1); });
