'use strict';
// ===========================================================================
// ACCOUNT LOCK (2026-12-09) - ONE BOOK PER KALSHI ACCOUNT, ACROSS MACHINES.
// ===========================================================================
// The operator's ruling: "THIS machine (Kai-LIVE, port 8788) owns the account; shut the other one
// down, and add an account-level lock so a second machine can never trade the account again."
//
// THE HONEST LIMIT, STATED UP FRONT. single_instance.js guarantees one server per MACHINE. This file
// extends that to one book per ACCOUNT - but software on machine A can never stop machine B. Three
// mechanisms, in order of strength:
//
//   1. THE ONLY ABSOLUTE LOCK IS KALSHI-SIDE. Revoke the other machine's API key in the Kalshi
//      dashboard; then it physically cannot sign an order. Everything below is detection and
//      coordination around that fact, NOT a substitute for it.
//   2. THE LEASE (account.lock) is real enforcement WHEN the two machines share a filesystem - point
//      KAI_ACCOUNT_LOCK at a network path. With no shared path it degrades to local-only.
//   3. THE SENTINEL works with NO cooperation at all: it compares the exchange's own record of what
//      the account holds against this book's authorship. Anything we did not place is FOREIGN, and
//      it is ALARMED rather than silently adopted. This turns "my phone got wins the tape knows
//      nothing about" into a named, timestamped alarm.
//
// Evidence this responds to, written in kalshi.js BEFORE the operator reported the symptom:
// "it also competes with ANOTHER MACHINE still using the same key ... WIN notices for trades neither
//  book placed."
// ===========================================================================

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const HEARTBEAT_MS = 10000;
const STALE_MS = 180000;          // 3 min: generous, because a hung loop must not read as "free"

// A stable identity for THIS machine. Persisted so it survives restarts; hashed so no hostname or
// username ever lands in a log or a lease file.
function machineId(seedDir) {
  const file = path.join(seedDir || os.tmpdir(), 'kai-machine-id');
  try {
    const existing = fs.readFileSync(file, 'utf8').trim();
    if (existing) return existing;
  } catch (e) { }
  const raw = [os.hostname(), os.userInfo().username, os.platform(), os.arch()].join('|');
  const id = crypto.createHash('sha256').update(raw).digest('hex').slice(0, 12);
  try { fs.writeFileSync(file, id); } catch (e) { }
  return id;
}


// ---------------------------------------------------------------------------
// THE LEASE - one book per account when the machines can see each other's files.
// ---------------------------------------------------------------------------
function readLease(leasePath) {
  try { const j = JSON.parse(fs.readFileSync(leasePath, 'utf8')); return (j && typeof j === 'object') ? j : null; }
  catch (e) { return null; }
}
function writeLease(leasePath, rec) {
  const tmp = leasePath + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(rec));
  fs.renameSync(tmp, leasePath);          // atomic: a reader never sees a half-written lease
}

// acquire() -> { ok:true, release(), heartbeat(), holder } | { ok:false, reason, holder }
async function acquire(leasePath, opts) {
  const o = opts || {};
  const now = o.now || Date.now();
  const me = o.machineId || machineId(o.seedDir);
  const token = o.token || (Date.now().toString(36) + '-' + crypto.randomBytes(4).toString('hex'));
  const isFresh = (rec) => {
    const hb = Number((rec && (rec.heartbeat || rec.started_at)) || 0);
    return hb > 0 && (now - hb) < (o.staleMs || STALE_MS);
  };

  const existing = readLease(leasePath);
  if (existing && existing.machine_id !== me && isFresh(existing) && !o.force) {
    return { ok: false, reason: 'foreign_machine_holds_account', holder: existing };
  }

  try { fs.mkdirSync(path.dirname(leasePath), { recursive: true }); } catch (e) { }
  const rec = {
    machine_id: me, pid: process.pid, token: token,
    started_at: o.started_at || now, heartbeat: now, book: o.book || 'kai-live',
  };
  try { writeLease(leasePath, rec); }
  catch (e) { return { ok: false, reason: 'lease_unwritable', error: String(e && e.message || e) }; }

  let timer = null;
  const heartbeat = () => {
    try {
      const cur = readLease(leasePath);
      if (cur && cur.token !== token) return false;   // someone else owns it now - stop stamping
      writeLease(leasePath, Object.assign({}, rec, { heartbeat: Date.now() }));
      return true;
    } catch (e) { return false; }
  };
  if (o.heartbeat !== false) {
    timer = setInterval(heartbeat, o.heartbeatMs || HEARTBEAT_MS);
    if (timer.unref) timer.unref();                   // never hold the process open
  }
  const release = () => {
    if (timer) { clearInterval(timer); timer = null; }
    try {
      const cur = readLease(leasePath);
      if (cur && cur.token === token) fs.unlinkSync(leasePath);   // only ever remove OUR lease
    } catch (e) { }
  };
  return { ok: true, token: token, machineId: me, holder: rec, heartbeat: heartbeat, release: release };
}

function explain(res) {
  if (!res || res.ok) return 'account lease acquired';
  if (res.reason === 'foreign_machine_holds_account') {
    const h = res.holder || {};
    return 'REFUSED: another MACHINE (id ' + String(h.machine_id || '?') + ', book ' + String(h.book || '?') +
      ') holds the account lease. ONE BOOK PER ACCOUNT - this process exits. Revoke that machine\'s Kalshi API key to end it permanently.';
  }
  return 'REFUSED to acquire the account lease: ' + (res.reason || 'unknown');
}

// ---------------------------------------------------------------------------
// THE SENTINEL - foreign activity detection. Needs NO cooperation from the other machine.
// ---------------------------------------------------------------------------
// A position is OURS only if this book has a row for it that WE authored. A row we merely ADOPTED
// (source 'adopted') is by definition something we did not place - so it counts as FOREIGN, which is
// the whole point: adoption was silent, and silence is what made the phone notifications mysterious.
function classifyForeign(ours, theirs) {
  const mine = new Map();
  for (const p of (ours || [])) {
    const k = String(p.market_id) + '|' + String(p.side).toUpperCase();
    const authored = p.source !== 'adopted' && p.host !== 'reconcile';
    const cur = mine.get(k);
    if (!cur || (authored && !cur.authored)) mine.set(k, { authored: authored, row: p });
  }
  const foreign = [], matched = [];
  for (const x of (theirs || [])) {
    const k = String(x.market_id) + '|' + String(x.side).toUpperCase();
    const m = mine.get(k);
    if (m && m.authored) matched.push(x);
    else foreign.push(Object.assign({}, x, { why: m ? 'adopted_row_not_authored' : 'not_in_this_book' }));
  }
  return { foreign: foreign, matched: matched, foreignCount: foreign.length, matchedCount: matched.length };
}

// A single human line for the tape/log when foreign trading is seen.
function sentinelLine(res, when) {
  if (!res || !res.foreignCount) return null;
  const names = res.foreign.map(f => f.market_id + ' ' + String(f.side || '').toUpperCase()).slice(0, 3);
  return 'FOREIGN ACCOUNT ACTIVITY' + (when ? ' at ' + when : '') + ': ' + res.foreignCount +
    ' open position(s) this book did not place -> ' + names.join(', ') +
    (res.foreignCount > 3 ? ' (+' + (res.foreignCount - 3) + ' more)' : '') +
    '. Another machine is trading this account. Revoke its Kalshi API key.';
}

module.exports = {
  VERSION: '2026-12-09.1', HEARTBEAT_MS, STALE_MS,
  machineId, readLease, acquire, explain, classifyForeign, sentinelLine,
};
