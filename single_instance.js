'use strict';
// ===========================================================================
// SINGLE INSTANCE LAW (2026-12-09) - only ONE server may ever run at a time.
// ===========================================================================
// THE OPERATOR'S LAW, verbatim: "make sure the imperial LAW of only one server can ever be running at
// a time hardwired, make the winning server that feeds wins to my phone be the one that lives".
//
// WHY THIS IS IN server.js AND NOT ONLY IN THE POWERSHELL GUARD. The one-server rule already existed
// in ops/live-guard.ps1 and start-live.ps1 - but those only discipline the LAUNCHERS. A bare
// `node server.js`, a second checkout, a scheduled task, or an operator double-click all bypass them
// entirely. Two live engines on one account means TWO order placers, two writers on state.json and
// trading.db, and double-counted P&L. The guarantee has to live in the process that trades.
//
// THE RULE, and every branch of it:
//   * the incumbent is HEALTHY (PID alive and answering)      -> the newcomer REFUSES and exits.
//   * the incumbent is DEAD                                    -> the newcomer TAKES OVER.
//   * the incumbent is ALIVE but WEDGED (heartbeat stale, not
//     answering)                                               -> the newcomer TAKES OVER.
//   * the lock file is corrupt or unreadable                   -> the newcomer TAKES OVER.
//
// The incumbent is NEVER killed by this module. A newcomer refuses to start; it does not evict. That
// is what makes "the winning server is the one that lives" true by construction: whoever is up and
// serving keeps the account, and only a demonstrably dead or wedged process loses it. The port bind
// (EADDRINUSE) remains the last backstop underneath this, so even a bug here cannot produce two
// listeners on the same port.
// ===========================================================================

const fs = require('fs');
const net = require('net');

const HEARTBEAT_MS = 5000;     // how often the owner re-stamps the lock
const STALE_MS = 120000;       // a heartbeat older than this means the owner's loop is not running

// PID liveness without native modules. process.kill(pid, 0) sends no signal - it only probes.
function isPidAlive(pid) {
  const p = Number(pid);
  if (!Number.isInteger(p) || p <= 0) return false;
  if (p === process.pid) return true;
  try { process.kill(p, 0); return true; }
  catch (e) { return !!(e && e.code === 'EPERM'); }   // EPERM = it exists, just not ours
}

// Is something actually ANSWERING on the port? PID liveness alone cannot tell a serving server from a
// wedged one, and that difference decides whether we refuse or take over.
function tcpProbe(host, port, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    const s = net.connect({ host: host, port: port });
    const done = (v) => { if (!settled) { settled = true; try { s.destroy(); } catch (e) { } resolve(v); } };
    s.setTimeout(timeoutMs || 1500);
    s.on('connect', () => done(true));
    s.on('timeout', () => done(false));
    s.on('error', () => done(false));
  });
}

function readLock(lockPath) {
  try { const j = JSON.parse(fs.readFileSync(lockPath, 'utf8')); return (j && typeof j === 'object') ? j : null; }
  catch (e) { return null; }
}

function writeLock(lockPath, rec) {
  const tmp = lockPath + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(rec));
  fs.renameSync(tmp, lockPath);          // atomic: a reader never sees a half-written lock
}

// acquire() -> { ok:true, token, release(), heartbeat() } | { ok:false, reason, owner }
async function acquire(lockPath, opts) {
  const o = opts || {};
  const now = o.now || Date.now();
  const alive = o.isAlive || isPidAlive;
  const probe = o.probe || (() => Promise.resolve(false));
  const force = !!o.force;
  const token = o.token || (Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10));

  let existing = null;
  try { existing = readLock(lockPath); } catch (e) { existing = null; }
  let lockPresent = false;
  try { lockPresent = fs.existsSync(lockPath); } catch (e) { lockPresent = false; }
  const unreadable = lockPresent && !existing;

  // AN UNREADABLE LOCK IS NOT A FREE ACCOUNT (2026-12-09, found live). The first version treated a
  // corrupt lock as "stale, take over" - and a seed written with a UTF-8 BOM is corrupt to JSON.parse,
  // so a SECOND SERVER booted straight past the law and only the port stopped it. If a lock file
  // exists and something is ANSWERING for the book, the newcomer must refuse no matter what the file
  // says. Takeover on an unreadable lock is allowed ONLY when nothing is serving.
  if (unreadable && !force) {
    const serving = await probe();
    if (serving) return { ok: false, reason: 'unreadable_lock_but_serving', owner: null };
  }

  if (existing && !force) {
    const ownerPid = Number(existing.pid);
    const ownerAlive = ownerPid !== process.pid && alive(ownerPid);
    if (ownerAlive) {
      const hb = Number(existing.heartbeat || existing.started_at || 0);
      const fresh = hb > 0 && (now - hb) < STALE_MS;
      const serving = await probe();
      if (serving || fresh) {
        return { ok: false, reason: serving ? 'incumbent_serving' : 'incumbent_alive', owner: existing };
      }
      // Alive, but its loop has stopped AND nothing answers - it is wedged, not running.
    }
  }

  const rec = {
    pid: process.pid, token: token,
    started_at: o.started_at || now, heartbeat: now,
    cwd: process.cwd(), argv: process.argv.slice(1, 3).join(' '),
  };
  try { writeLock(lockPath, rec); }
  catch (e) { return { ok: false, reason: 'lock_unwritable', error: String(e && e.message || e) }; }

  let timer = null;
  const heartbeat = () => {
    try {
      const cur = readLock(lockPath);
      if (cur && cur.token !== token) return false;    // someone else owns it now - stop stamping
      writeLock(lockPath, Object.assign({}, rec, { heartbeat: Date.now() }));
      return true;
    } catch (e) { return false; }
  };
  if (o.heartbeat !== false) {
    timer = setInterval(heartbeat, o.heartbeatMs || HEARTBEAT_MS);
    if (timer.unref) timer.unref();                    // never hold the process open
  }

  const release = () => {
    if (timer) { clearInterval(timer); timer = null; }
    try {
      const cur = readLock(lockPath);
      if (cur && cur.token === token) fs.unlinkSync(lockPath);   // only ever remove OUR lock
    } catch (e) { }
  };
  return { ok: true, token: token, lock: rec, heartbeat: heartbeat, release: release };
}

// A one-line human explanation for the operator's console.
function explain(res) {
  if (!res || res.ok) return 'single instance acquired';
  const o = res.owner || {};
  const when = o.started_at ? ' (started ' + new Date(o.started_at).toISOString() + ')' : '';
  if (res.reason === 'incumbent_serving')
    return 'REFUSED: pid ' + o.pid + ' is already SERVING the book' + when + '. ONE SERVER ONLY - this process exits.';
  if (res.reason === 'incumbent_alive')
    return 'REFUSED: pid ' + o.pid + ' holds the lock and is still alive' + when + '. ONE SERVER ONLY - this process exits.';
  if (res.reason === 'unreadable_lock_but_serving')
    return 'REFUSED: the lock file is unreadable BUT something is already SERVING the book. ONE SERVER ONLY - this process exits. (Do not delete the lock while a server is up.)';
  return 'REFUSED to acquire the single-instance lock: ' + (res.reason || 'unknown');
}

module.exports = { VERSION: '2026-12-09.1', HEARTBEAT_MS, STALE_MS, isPidAlive, tcpProbe, readLock, acquire, explain };

