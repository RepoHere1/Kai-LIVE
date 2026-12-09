'use strict';
// ===========================================================================
// LOG ROTATION (2026-12-09) - crash.log must not grow forever.
// ===========================================================================
// WHY. crash.log carried the crash-witness, which appends an "ALIVE uptime=Ns" line every 30 seconds
// and NEVER rotated. Measured on this box: 4MB, ~2,880 lines/day, growing without bound. Two real
// costs, both felt:
//   * every diagnostic search had to scan 4MB - commands that grep the logs started timing out;
//   * genuine crash/EXIT/REFUSED records were buried under millions of heartbeats, so the log stopped
//     being a place you could find a cause in.
//
// ARCHIVE, DO NOT OVERWRITE. A plain "rename to .1 and discard the old .1" would throw away real crash
// records to make room for heartbeat noise. Rotation instead moves the file aside with a timestamp and
// prunes only the OLDEST archives, keeping `keep` of them. Nothing that matters is silently destroyed.
// ===========================================================================

const fs = require('fs');
const path = require('path');

const DEFAULTS = { maxBytes: 2 * 1024 * 1024, keep: 3, recheckMs: 60000 };
const cache = new Map();     // file -> { size, checkedAt }

function sizeOf(file) {
  try { return fs.statSync(file).size; } catch (e) { return 0; }
}

function archiveName(file, when) {
  const stamp = new Date(when).toISOString().replace(/[:.]/g, '-');
  return file + '.' + stamp + '.old';
}

// Delete only the OLDEST archives beyond `keep`. ISO timestamps sort chronologically as strings.
function prune(file, keep) {
  const dir = path.dirname(file);
  const prefix = path.basename(file) + '.';
  let olds;
  try { olds = fs.readdirSync(dir).filter(n => n.startsWith(prefix) && n.endsWith('.old')).sort(); }
  catch (e) { return 0; }
  let removed = 0;
  while (olds.length > Math.max(0, keep)) {
    const victim = olds.shift();
    try { fs.unlinkSync(path.join(dir, victim)); removed++; } catch (e) { }
  }
  return removed;
}

// Move the current file aside. Returns the archive path, or null if there was nothing to rotate.
function rotate(file, keep, when) {
  try {
    if (!fs.existsSync(file)) return null;
    const dest = archiveName(file, when || Date.now());
    if (fs.existsSync(dest)) return null;                     // same-millisecond double call: leave it alone
    fs.renameSync(file, dest);
    prune(file, keep == null ? DEFAULTS.keep : keep);
    const st = cache.get(file);
    if (st) { st.size = 0; st.checkedAt = Date.now(); }
    return dest;
  } catch (e) { return null; }
}

// The drop-in replacement for fs.appendFileSync(file, line + LF).
function appendLine(file, line, opts) {
  const o = Object.assign({}, DEFAULTS, opts || {});
  const text = String(line == null ? '' : line);
  const bytes = Buffer.byteLength(text) + 1;
  const now = Date.now();

  let st = cache.get(file);
  if (!st) { st = { size: sizeOf(file), checkedAt: now }; cache.set(file, st); }

  // Rotate when the write would cross the cap, or on the periodic re-stat (which also corrects drift
  // if the file was moved or truncated by something else).
  if (st.size + bytes > o.maxBytes || now - st.checkedAt > o.recheckMs) {
    st.size = sizeOf(file);
    st.checkedAt = now;
    if (st.size + bytes > o.maxBytes) { rotate(file, o.keep, now); st.size = 0; }
  }

  try { fs.appendFileSync(file, text + '\n'); st.size += bytes; } catch (e) { }
  return st.size;
}

// List what is on disk right now, for diagnostics.
function status(file) {
  const dir = path.dirname(file);
  const prefix = path.basename(file) + '.';
  let archives = [];
  try { archives = fs.readdirSync(dir).filter(n => n.startsWith(prefix) && n.endsWith('.old')).sort(); } catch (e) { }
  return { file: file, size: sizeOf(file), archives: archives, archiveCount: archives.length };
}

module.exports = { DEFAULTS, sizeOf, archiveName, prune, rotate, appendLine, status };
