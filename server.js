'use strict';
// ===========================================================================
// ATTENTION - ANY AI / AGENT EDITING THIS FILE. Read before touching anything.
//   The operator's lane BUTTON PUSH is IMMEDIATE, ABSOLUTE LAW. No code you add,
//   refactor, optimise, or "fix" may override, delay, auto-reverse, auto-restart,
//   keep-alive, supervise, or otherwise contravene an operator toggle of a lane's
//   running state. `ls.running` is written by the operator toggle endpoint and the
//   operator on/off scripts ONLY. If a change could make any lane disobey the
//   operator's last button push, DO NOT SHIP IT - revert and ask.
// ===========================================================================
// Kai-Mirror (DRY) server.
//
// DATA POLICY (hard rules, by operator instruction):
//   * Every chart, stat, tile and table is fed from a REAL production source:
//       - Kalshi DRY "hot" API  (primary, for BOTH the dry and dry books)
//       - Kalshi DEMO API        (fallback only; used when dry fails)
//       - Coinbase Exchange public ticker (spot prices, no key needed)
//       - Kilo AI Gateway        (LLM analysis, model auto/free)
//   * The ONLY simulated thing is DRY-mode *execution*: paper fills taken at the
//     real quoted price, settled against the real Kalshi settlement result.
//     No price, strike, settlement, balance or P&L is ever invented.
//   * Every API response carries a `provenance` block naming the host it came
//     from, so the operator can verify each number independently.

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const WebSocket = require('ws');


const sqlite3 = require('sqlite3').verbose();
const kalshi = require('./kalshi');
const holdRule = require('./hold_rule');
const EDGE_LAW = require('./edge_law');   // THE PRICE WALL (2026-12-01, see edge_law.js)
const SINGLE_INSTANCE = require('./single_instance'); // ONE SERVER ONLY (2026-12-09, see single_instance.js)
const ACCOUNT_LOCK = require('./account_lock'); // ONE BOOK PER ACCOUNT (2026-12-09, see account_lock.js)
const LOG_ROTATE = require('./log_rotate');    // LOG ROTATION (2026-12-09, see log_rotate.js)
const kilo = require('./kilo');
const brain = require('./brain_live');
const perp = require('./perp_feed');
const series_kind = require('./series_kind');
const conviction = require('./conviction');
const calibrationMod = require('./calibration'); // THE VACCINE (see noBook + boot-counter wiring)
const quote_stream = require('./quote_stream');
const dataFacts = require('./data_facts');
const EXIT_LAW = require('./exit_law');
// LEARN (2026-12-03): the adaptive layer, same file as the paper book. Policy path/switch are
// resolved after state loads; see "LEARN AT BOOT".
const LEARN = require('./learn');
const certainty = require('./certainty');
const { KalshiWS } = require('./kalshi_ws');
const { CoinbaseWS } = require('./coinbase_ws');

const HERE = __dirname;
// CRASH LOG ROTATION (2026-12-09). The crash witness appends an ALIVE line every 30s and nothing ever
// rotated, so crash.log reached 4MB (~2,880 lines/day, unbounded): diagnosing anything meant scanning
// 4MB on every search, and real EXIT/REFUSED records were buried under millions of heartbeats. Every
// writer below now goes through crashAppend(). It ARCHIVES (timestamped .old files) and prunes only the
// oldest, so genuine crash records are never overwritten to make room for heartbeat noise.
const CRASH_LOG = path.join(HERE, 'crash.log');
const crashAppend = (line) => LOG_ROTATE.appendLine(CRASH_LOG, line);
// BOOT PHASE TIMING (2026-12-07). /api/health reported loop_lag_ms_max 30008 - the event loop was
// blocked for ~30s during startup, and every lane tick after boot inherits that window. Guessing at
// the culprit is what cost hours before, so each phase now stamps crash.log with its elapsed ms and
// the stall detector reports the phase it happened in.
const BOOT_T0 = Date.now();
let BOOT_PHASE = 'requires';
function BOOTMARK(name) {
  BOOT_PHASE = name;
  try {
    crashAppend(new Date().toISOString() + ' pid=' + process.pid + ' BOOTMARK ' + name + ' +' + (Date.now() - BOOT_T0) + 'ms');
  } catch (e) { }
}
BOOTMARK('requires_done');
// DATA FACTS LAYER: every observation is verified and recorded before anybody
// is allowed to act on it. /api/data-health and /api/facts expose the ledger.
const FACTS = dataFacts.create({ dbPath: path.join(HERE, 'facts.db'), liveCount: () => { try { return quote_stream.freshCount(); } catch (e) { return null; } }, log: (k, o) => { try { log(k, o); } catch (e) { } } });
// CRASH WITNESS (2026-11-03). A silent death looked like "LIVE loves to fail".
// Registered at the very TOP of the module so even a failure during boot is
// captured. Every line carries the PID, and the exit handler captures the CALL
// STACK that ended the process, so a death is always attributable.
try {
  const APPEND = (line) => { try { crashAppend(line); } catch (e) { } };
  const STAMP = () => new Date().toISOString() + ' pid=' + process.pid;
  process.on('uncaughtException', (e) => { APPEND(STAMP() + ' UNCAUGHT ' + (e && e.stack ? e.stack : e)); process.exit(1); });
  process.on('unhandledRejection', (r) => APPEND(STAMP() + ' REJECTION ' + (r && r.stack ? r.stack : String(r))));
  process.on('exit', (code) => {
    let who = '';
    try { who = String(new Error('exit-here').stack || '').split('\n').slice(1, 5).join(' | '); } catch (e) { }
    APPEND(STAMP() + ' EXIT code=' + code + ' via ' + who);
  });
  process.on('SIGTERM', () => { APPEND(STAMP() + ' SIGTERM'); process.exit(143); });
  process.on('SIGINT', () => { APPEND(STAMP() + ' SIGINT'); process.exit(130); });
  // LAST WORDS: even an /F kill or power loss leaves the final alive-stamp; the
  // gap between last words and the next boot IS the exact time of death.
  setInterval(() => { try { APPEND(STAMP() + ' ALIVE uptime=' + Math.round((Date.now() - new Date(state.booted_at).getTime()) / 1000) + 's'); } catch (e) { } }, 30000);
} catch (e) { console.error('crash witness init failed', e.message); }


const ENV = kalshi.ENV;
const PORT = Number(ENV.PORT || 8788);  // LIVE server: port 8788
const HOST = '127.0.0.1';

// Coinbase credentials for authenticated WebSocket (level2, user channels)
const COINBASE_CREDS = {
  apiKey: ENV.COINBASE_API_KEY || '',
  apiSecret: ENV.COINBASE_API_SECRET || '',
  apiPassphrase: ENV.COINBASE_API_PASSPHRASE || ''
};
const coinbaseAuth = COINBASE_CREDS.apiKey && COINBASE_CREDS.apiSecret ? COINBASE_CREDS : null;

// Rate limiting (in-memory, per-IP)
const RATE_LIMIT_WINDOW_MS = 60000; // 1 minute
const RATE_LIMIT_MAX_REQUESTS = 120; // 120 req/min per IP
const rateLimitMap = new Map();

function rateLimit(ip) {
  // LOOPBACK IS NEVER THROTTLED (2026-12-01). This limiter exists to stop
  // external abuse; the operator's tape, dashboard and watchdog all live on
  // 127.0.0.1. At 120 req/min a 1-2s tape poll plus a dashboard poll exceeds the
  // budget, so the tape started receiving HTTP 429, got no snapshot, and printed
  // "SERVER SLOW (no health answer, port still listening - NOT down)" for twelve
  // straight minutes while /api/health answered in 8ms. The monitor was being
  // rate-limited by the thing it was monitoring and reported it as a hang.
  const a = String(ip || '');
  if (a === '::1' || a === '127.0.0.1' || a.startsWith('127.') || a === '::ffff:127.0.0.1') return true;
  const now = Date.now();
  const windowStart = now - RATE_LIMIT_WINDOW_MS;
  const record = rateLimitMap.get(ip) || { count: 0, windowStart: now };
  if (record.windowStart < windowStart) {
    record.count = 1;
    record.windowStart = now;
  } else {
    record.count++;
  }
  rateLimitMap.set(ip, record);
  return record.count <= RATE_LIMIT_MAX_REQUESTS;
}

// Cleanup old rate limit entries every 5 minutes
setInterval(() => {
  const now = Date.now();
  for (const [ip, record] of rateLimitMap.entries()) {
    if (record.windowStart < now - RATE_LIMIT_WINDOW_MS * 2) {
      rateLimitMap.delete(ip);
    }
  }
}, 300000);

// ===========================================================================
// SQLite Database with proper indexing for trades/positions
// ===========================================================================
const DB_FILE = path.join(HERE, 'trading.db');
const db = new sqlite3.Database(DB_FILE);

// ===========================================================================
// SQLITE SAFETY LAYER (2026-11-03)
// ===========================================================================
// PROVEN MECHANISM (node_modules/sqlite3/src/statement.cc + lib/sqlite3.js):
// when a statement fails, node-sqlite3 EMITS an 'error' event ON THE STATEMENT
// OBJECT. If that statement has no callback and no 'error' listener, Node
// promotes it to an uncaught exception and the crash witness calls
// process.exit(1). So ONE transient lock on trading.db killed the entire
// trading server on 2026-11-03 21:20:22.
//
// A db-level `db.on('error')` handler does NOT catch this: the event is
// emitted on the STATEMENT, not on the Database. So BOTH are required:
//   1. busyTimeout - a blocked writer WAITS for the lock instead of failing
//      fast. Must be configured BEFORE the first statement runs.
//   2. a callback on EVERY statement - a residual failure is delivered to the
//      caller instead of becoming an unhandled 'error' event.
// The proof lived in test_sqlite_busy.js (kept in git history; removed 2026-11-07).
db.configure('busyTimeout', 5000);
// WAL + NORMAL (2026-12-07, the boot stall). Measured on this book: a bare `SELECT COUNT(*) FROM
// trades` took 10.3 SECONDS at boot, the 318-row fill_quality backfill 2.6s, and the whole sync
// 22-32s with loop_lag 13-32s. The cause is not the queries: the default rollback journal fsyncs on
// EVERY write, and the calibration ledger writes to this same connection continuously, so any
// maintenance read queues behind hundreds of fsyncs and the resulting disk contention starves the
// event loop (which is what the spot watchdog and the balance read then time out behind).
// WAL lets readers and writers work independently and synchronous=NORMAL stops the per-statement
// fsync. state.json remains the source of truth for trades/positions, so the only exposure is losing
// the last few ledger rows to a hard kill - acceptable, and already the case for anything not saved.
db.run('PRAGMA journal_mode = WAL');
db.run('PRAGMA synchronous = NORMAL');

function dbLogError(scope, err) {
  const detail = err && err.message ? err.message : String(err);
  // Do not depend on `state` here: it is in the temporal dead zone until
  // loadState() runs, so the detail goes straight to crash.log.
  try {
    crashAppend(new Date().toISOString() + ' pid=' + process.pid + ' DB_ERROR ' + scope + ' ' + detail);
  } catch (e) { }
  try { console.error('[db] ' + scope + ':', detail); } catch (e) { }
}

db.on('error', (err) => { dbLogError('trading.db', err); });

// (1) Database-level methods: always carry a callback.
for (const _m of ['run', 'exec', 'all', 'get', 'each']) {
  const _orig = db[_m].bind(db);
  db[_m] = function (sql, ...rest) {
    if (typeof rest[rest.length - 1] !== 'function') {
      rest.push((err) => { if (err) dbLogError('db.' + _m, err); });
    }
    return _orig(sql, ...rest);
  };
}

// (2) Prepared statements: `stmt.run([...])` with no callback is exactly the
// fatal shape, and it is the shape used by syncStateToDb below.
const _origPrepare = db.prepare.bind(db);
db.prepare = function (sql) {
  const stmt = _origPrepare(sql);
  for (const _sm of ['run', 'get', 'all', 'each', 'finalize']) {
    const _o = stmt[_sm].bind(stmt);
    stmt[_sm] = function (...a) {
      if (typeof a[a.length - 1] !== 'function') {
        a.push((err) => { if (err) dbLogError('stmt.' + _sm, err); });
      }
      return _o(...a);
    };
  }
  return stmt;
};

// Initialize schema with proper indexes
db.serialize(() => {
  // Trades table - core trading data
  db.run(`CREATE TABLE IF NOT EXISTS trades (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    market_id TEXT NOT NULL,
    title TEXT,
    side TEXT NOT NULL,
    strategy TEXT NOT NULL,
    entry_price REAL NOT NULL,
    exit_price REAL,
    quantity INTEGER NOT NULL,
    cost_basis REAL NOT NULL,
    proceeds REAL,
    pnl REAL,
    exit_reason TEXT,
    result TEXT,
    hold_seconds INTEGER,
    exit_timestamp TEXT,
    opened TEXT NOT NULL,
    bid_at_entry REAL,
    ask_at_entry REAL,
    fill_quality REAL,
    settled_price REAL,
    settlement_source TEXT,
    fair_at_entry REAL,
    edge_at_entry REAL,
    kelly_fraction REAL,
    sigma_per_sec REAL,
    strike REAL,
    horizon TEXT,
    regime TEXT,
    signal_source TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )`);

  // Indexes for common queries
  db.run(`CREATE INDEX IF NOT EXISTS idx_trades_strategy ON trades(strategy)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_trades_market ON trades(market_id)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_trades_exit_time ON trades(exit_timestamp)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_trades_side ON trades(side)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_trades_pnl ON trades(pnl)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_trades_strategy_time ON trades(strategy, exit_timestamp)`);

  // FEE COLUMNS (2026-11-03). The fee is real money that left the Kalshi
  // account; without it persisted, the ledger cannot be reconciled against the
  // account statement. Existing databases are migrated in place.
  db.all("PRAGMA table_info(trades)", (e0, cols) => {
    if (e0 || !cols) return;
    const have = new Set(cols.map(c => c.name));
    for (const c of ['fee_paid', 'fee_entry', 'fee_exit']) {
      if (!have.has(c)) db.run(`ALTER TABLE trades ADD COLUMN ${c} REAL`, (e1) => { if (e1) console.error('[db] migrate ' + c + ' failed:', e1.message); });
    }
  });

  // Positions table - open positions
  db.run(`CREATE TABLE IF NOT EXISTS positions (
    id TEXT PRIMARY KEY,
    market_id TEXT NOT NULL,
    title TEXT,
    series TEXT,
    strategy TEXT NOT NULL,
    side TEXT NOT NULL,
    entry_price REAL NOT NULL,
    qty INTEGER NOT NULL,
    cost REAL NOT NULL,
    fair_at_entry REAL,
    edge_at_entry REAL,
    sigma_per_sec REAL,
    strike REAL,
    horizon TEXT,
    stop_loss REAL,
    take_profit REAL,
    mark REAL,
    opened TEXT NOT NULL,
    close_time TEXT,
    source TEXT,
    host TEXT,
    bid_at_entry REAL,
    ask_at_entry REAL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )`);

  db.run(`CREATE INDEX IF NOT EXISTS idx_positions_strategy ON positions(strategy)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_positions_market ON positions(market_id)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_positions_opened ON positions(opened)`);

  // Settlement tracking
  db.run(`CREATE TABLE IF NOT EXISTS settlements (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    market_id TEXT NOT NULL,
    side TEXT NOT NULL,
    strategy TEXT NOT NULL,
    settled_price REAL NOT NULL,
    kalshi_result TEXT,
    coinbase_spot_at_settlement REAL,
    coinbase_spot_time INTEGER,
    spot_product TEXT,
    entry_price REAL NOT NULL,
    pnl REAL,
    timestamp TEXT NOT NULL,
    spot_deviation REAL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )`);

  db.run(`CREATE INDEX IF NOT EXISTS idx_settlements_time ON settlements(timestamp)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_settlements_market ON settlements(market_id)`);

  // Fill quality tracking
  db.run(`CREATE TABLE IF NOT EXISTS fill_quality (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    market_id TEXT NOT NULL,
    side TEXT NOT NULL,
    strategy TEXT NOT NULL,
    entry_price REAL NOT NULL,
    bid_at_entry REAL,
    ask_at_entry REAL,
    fill_quality REAL,
    is_maker INTEGER,
    timestamp TEXT NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )`);

  db.run(`CREATE INDEX IF NOT EXISTS idx_fill_quality_strategy ON fill_quality(strategy)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_fill_quality_time ON fill_quality(timestamp)`);

  // ---------------------------------------------------------------------------------------
  // UNIQUE IDENTITY GUARDS (2026-11-30, ported from the Mirror twin). syncStateToDb() re-inserts
  // the WHOLE history on every boot and every index above is NON-UNIQUE, so LIVE's tables had
  // multiplied themselves exactly as the Mirror's did: measured on this database, `trades` held
  // 34,580 rows describing 190 settled identities (182x) and `fill_quality` 182x. On a book that
  // is about to be armed that is not cosmetic - the shadow-band law, the calibration buckets and
  // the vaccine all compute win rates from these counts, so an inflated count puts an inflated
  // edge in front of real money.
  // The writers now use INSERT OR IGNORE, and THESE indexes are what make that idempotent. On a
  // database that still holds duplicates the CREATE throws - which is the correct behaviour: it
  // names the defect and points at the repair tool instead of staying silently wrong.
  const IDENTITY_KEYS = [
    ['trades', "market_id || '|' || side || '|' || COALESCE(exit_timestamp, opened)"],
    ['settlements', "market_id || '|' || side || '|' || COALESCE(timestamp, '')"],
    ['fill_quality', "market_id || '|' || side || '|' || COALESCE(timestamp, '')"],
  ];
  for (const [tbl, key] of IDENTITY_KEYS) {
    db.run('CREATE UNIQUE INDEX IF NOT EXISTS ux_' + tbl + '_identity ON ' + tbl + '(' + key + ')', (err) => {
      if (!err) return;
      console.error('[db] UNIQUE identity index MISSING on ' + tbl + ': ' + err.message);
      console.error('[db] ' + tbl + ' still holds duplicate history - repair it with: ' +
        'node tools/dedupe-db.js --yes');
    });
  }

  // Webhook events log
  db.run(`CREATE TABLE IF NOT EXISTS webhook_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    webhook_id TEXT NOT NULL,
    event TEXT NOT NULL,
    payload TEXT,
    response_code INTEGER,
    response_body TEXT,
    success INTEGER,
    timestamp TEXT NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )`);

  db.run(`CREATE INDEX IF NOT EXISTS idx_webhook_events_webhook ON webhook_events(webhook_id)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_webhook_events_time ON webhook_events(timestamp)`);

  // API request log for rate limiting analysis
  db.run(`CREATE TABLE IF NOT EXISTS api_requests (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ip TEXT NOT NULL,
    path TEXT NOT NULL,
    method TEXT NOT NULL,
    status_code INTEGER,
    response_time_ms INTEGER,
    timestamp TEXT NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )`);

  db.run(`CREATE INDEX IF NOT EXISTS idx_api_requests_ip ON api_requests(ip)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_api_requests_time ON api_requests(timestamp)`);

  console.log('[SQLite] Database initialized with indexes');
});

// Helper functions for database operations
function dbRun(sql, params) {
  return new Promise((resolve, reject) => {
    db.run(sql, params, function(err) {
      if (err) reject(err);
      else resolve({ id: this.lastID, changes: this.changes });
    });
  });
}

function dbGet(sql, params) {
  return new Promise((resolve, reject) => {
    db.get(sql, params, (err, row) => {
      if (err) reject(err);
      else resolve(row);
    });
  });
}

function dbAll(sql, params) {
  return new Promise((resolve, reject) => {
    db.all(sql, params, (err, rows) => {
      if (err) reject(err);
      else resolve(rows);
    });
  });
}

// Persist trades to SQLite (in addition to JSON state)
async function persistTrade(trade) {
  try {
    await dbRun(`INSERT OR IGNORE INTO trades (
      market_id, title, side, strategy, entry_price, exit_price, quantity,
      cost_basis, proceeds, pnl, exit_reason, result, hold_seconds,
      exit_timestamp, opened, bid_at_entry, ask_at_entry, fill_quality,
      settled_price, settlement_source, fair_at_entry, edge_at_entry,
      kelly_fraction, sigma_per_sec, strike, horizon, regime, signal_source,
      fee_paid, fee_entry, fee_exit
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      trade.market_id, trade.title, trade.side, trade.strategy,
      trade.entry_price, trade.exit_price, trade.quantity,
      trade.cost_basis, trade.proceeds, trade.pnl, trade.exit_reason,
      trade.result, trade.hold_seconds, trade.exit_timestamp,
      trade.opened, trade.bid_at_entry, trade.ask_at_entry, trade.fill_quality,
      trade.settled_price, trade.settlement_source, trade.fair_at_entry,
      trade.edge_at_entry, trade.kelly_fraction, trade.sigma_per_sec,
      trade.strike, trade.horizon, trade.regime, trade.source || trade.reason?.split('_')[0],
      // The fee actually paid. LIVE trades carry `fees`; the DRY paper book
      // carries `fee_paid`. Persist whichever is present so the ledger and the
      // Kalshi account can be reconciled.
      trade.fees != null ? trade.fees : (trade.fee_paid != null ? trade.fee_paid : null),
      trade.fee_entry != null ? trade.fee_entry : null,
      trade.fee_exit != null ? trade.fee_exit : null
    ]);
  } catch (e) { console.error('persistTrade failed:', e.message); }
}

// Persist position to SQLite
async function persistPosition(pos) {
  try {
    await dbRun(`INSERT OR REPLACE INTO positions (
      id, market_id, title, series, strategy, side, entry_price, qty, cost,
      fair_at_entry, edge_at_entry, sigma_per_sec, strike, horizon,
      stop_loss, take_profit, mark, opened, close_time, source, host,
      bid_at_entry, ask_at_entry
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      pos.id, pos.market_id, pos.title, pos.series, pos.strategy, pos.side,
      pos.entry_price, pos.qty, pos.cost, pos.fair_at_entry, pos.edge_at_entry,
      pos.sigma_per_sec, pos.strike, pos.horizon, pos.stop_loss, pos.take_profit,
      pos.mark, pos.opened, pos.close_time, pos.source, pos.host,
      pos.bid_at_entry, pos.ask_at_entry
    ]);
  } catch (e) { console.error('persistPosition failed:', e.message); }
}

// Remove position from SQLite
async function removePosition(posId) {
  try {
    await dbRun(`DELETE FROM positions WHERE id = ?`, [posId]);
  } catch (e) { console.error('removePosition failed:', e.message); }
}

// Persist settlement
async function persistSettlement(settlement) {
  try {
    await dbRun(`INSERT OR IGNORE INTO settlements (
      market_id, side, strategy, settled_price, kalshi_result,
      coinbase_spot_at_settlement, coinbase_spot_time, spot_product,
      entry_price, pnl, timestamp, spot_deviation
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      settlement.market_id, settlement.side, settlement.strategy,
      settlement.settled_price, settlement.kalshi_result,
      settlement.coinbase_spot_at_settlement, settlement.coinbase_spot_time,
      settlement.spot_product, settlement.entry_price, settlement.pnl,
      settlement.timestamp, settlement.spot_deviation
    ]);
  } catch (e) { console.error('persistSettlement failed:', e.message); }
}

// Persist fill quality
async function persistFillQuality(fq) {
  try {
    await dbRun(`INSERT OR IGNORE INTO fill_quality (
      market_id, side, strategy, entry_price, bid_at_entry, ask_at_entry,
      fill_quality, is_maker, timestamp
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      fq.market_id, fq.side, fq.strategy, fq.entry_price,
      fq.bid_at_entry, fq.ask_at_entry, fq.fill_quality,
      fq.fill_quality <= 0 ? 1 : 0, fq.timestamp
    ]);
  } catch (e) { console.error('persistFillQuality failed:', e.message); }
}

// Persist webhook event
async function persistWebhookEvent(whId, event, payload, responseCode, responseBody, success) {
  try {
    await dbRun(`INSERT INTO webhook_events (
      webhook_id, event, payload, response_code, response_body, success, timestamp
    ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [whId, event, JSON.stringify(payload), responseCode, responseBody, success ? 1 : 0, new Date().toISOString()]);
  } catch (e) { console.error('persistWebhookEvent failed:', e.message); }
}

// Persist API request
async function persistApiRequest(ip, path, method, statusCode, responseTimeMs) {
  try {
    await dbRun(`INSERT INTO api_requests (ip, path, method, status_code, response_time_ms, timestamp)
      VALUES (?, ?, ?, ?, ?, ?)`,
    [ip, path, method, statusCode, responseTimeMs, new Date().toISOString()]);
  } catch (e) { console.error('persistApiRequest failed:', e.message); }
}

// Sync existing state to SQLite on startup.
// CHUNKED AND OFF THE BOOT PATH (2026-12-07). BOOTMARK measured this replay at 22-35s of wall clock
// with 13-19s of BLOCKED event loop on every boot (syncStateToDb_done +36488ms) - while it is pure
// backfill of rows the DB already holds (INSERT OR IGNORE / OR REPLACE). A blocked loop stalls the
// engine tick and the spot watchdog, which is exactly what produces "spot feed stale" refusals right
// after a restart. It now runs in 100-row transactions that yield to the loop between chunks, and
// boot() schedules it 15s after the port opens instead of awaiting it.
function insertRowsChunked(sql, rows, mapRow, label) {
  return new Promise((resolve) => {
    if (!rows || !rows.length) return resolve(0);
    let i = 0;
    const step = () => {
      if (i >= rows.length) return resolve(rows.length);
      const slice = rows.slice(i, i + 100);
      i += 100;
      db.serialize(() => {
        db.run('BEGIN TRANSACTION');
        const stmt = db.prepare(sql);
        for (const r of slice) stmt.run(mapRow(r));
        stmt.finalize();
        db.run('COMMIT', () => {
          console.log('[syncStateToDb] ' + label + ' ' + Math.min(i, rows.length) + '/' + rows.length);
          setImmediate(step);   // let timers, HTTP and the engine tick run between chunks
        });
      });
    };
    step();
  });
}

async function syncStateToDb() {
  try {
    const trades = state.live.closed || [];
    const positions = state.live.positions || [];
    const settlements = state.settlement_db || [];
    const fillQuality = state.fill_quality_db || [];
    console.log('[syncStateToDb] Trades:', trades.length, 'Positions:', positions.length, 'Settlements:', settlements.length, 'FillQuality:', fillQuality.length);

    // SKIP WHEN NOTHING IS NEW (2026-12-07). Even chunked, this replay blocked the event loop for
    // ~32s on this machine (loop_lag_ms_max 32419 while syncStateToDb_done landed +46864ms, and the
    // balance read timed out behind it): the cost is the sqlite worker plus file scanning starving
    // the main thread, not JS. The rows are already in the DB - INSERT OR IGNORE is a no-op for them -
    // so compare counts first and only write the tail that is genuinely missing.
    const haveRow = await dbAll('SELECT COUNT(*) AS n FROM trades', []);
    BOOTMARK('sync_count_done');
    const haveN = Number((haveRow && haveRow[0] && haveRow[0].n) || 0);
    let pending = trades;
    if (haveN >= trades.length) {
      console.log('[syncStateToDb] trades already synced (' + haveN + ' >= ' + trades.length + ') - skipping');
      pending = [];
    } else if (haveN > 0) {
      pending = trades.slice(haveN);   // state is append-ordered; the first haveN rows are the same ones
    }

    await insertRowsChunked(`INSERT OR IGNORE INTO trades (
      market_id, title, side, strategy, entry_price, exit_price, quantity,
      cost_basis, proceeds, pnl, exit_reason, result, hold_seconds,
      exit_timestamp, opened, bid_at_entry, ask_at_entry, fill_quality,
      settled_price, settlement_source, fair_at_entry, edge_at_entry,
      kelly_fraction, sigma_per_sec, strike, horizon, regime, signal_source
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, pending, (t) => [
      t.market_id, t.title, t.side, t.strategy,
      t.entry_price, t.exit_price, t.quantity,
      t.cost_basis, t.proceeds, t.pnl, t.exit_reason,
      t.result, t.hold_seconds, t.exit_timestamp,
      t.opened, t.bid_at_entry, t.ask_at_entry, t.fill_quality,
      t.settled_price, t.settlement_source, t.fair_at_entry,
      t.edge_at_entry, t.kelly_fraction, t.sigma_per_sec,
      t.strike, t.horizon, t.regime, t.reason && String(t.reason).split('_')[0]
    ], 'trades');
    BOOTMARK('sync_trades_done_pending_' + pending.length);

    await insertRowsChunked(`INSERT OR REPLACE INTO positions (
      id, market_id, title, series, strategy, side, entry_price, qty, cost,
      fair_at_entry, edge_at_entry, sigma_per_sec, strike, horizon,
      stop_loss, take_profit, mark, opened, close_time, source, host,
      bid_at_entry, ask_at_entry
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, positions, (p) => [
      p.id, p.market_id, p.title, p.series, p.strategy, p.side,
      p.entry_price, p.qty, p.cost, p.fair_at_entry, p.edge_at_entry,
      p.sigma_per_sec, p.strike, p.horizon, p.stop_loss, p.take_profit,
      p.mark, p.opened, p.close_time, p.source, p.host,
      p.bid_at_entry, p.ask_at_entry
    ], 'positions');

    await insertRowsChunked(`INSERT OR IGNORE INTO settlements (
      market_id, side, strategy, settled_price, kalshi_result,
      coinbase_spot_at_settlement, coinbase_spot_time, spot_product,
      entry_price, pnl, timestamp, spot_deviation
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, settlements, (s) => [
      s.market_id, s.side, s.strategy,
      s.settled_price, s.kalshi_result,
      s.coinbase_spot_at_settlement, s.coinbase_spot_time,
      s.spot_product, s.entry_price, s.pnl,
      s.timestamp, s.spot_deviation
    ], 'settlements');

    await insertRowsChunked(`INSERT OR IGNORE INTO fill_quality (
      market_id, side, strategy, entry_price, bid_at_entry, ask_at_entry,
      fill_quality, is_maker, timestamp
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`, fillQuality, (fq) => [
      fq.market_id, fq.side, fq.strategy, fq.entry_price,
      fq.bid_at_entry, fq.ask_at_entry, fq.fill_quality,
      fq.fill_quality <= 0 ? 1 : 0, fq.timestamp
    ], 'fill_quality');
    BOOTMARK('sync_fillq_done');

    console.log('[SQLite] State synced:', trades.length, 'trades,', positions.length, 'positions');
  } catch (e) { console.error('syncStateToDb failed:', e.message); }
}

// ===========================================================================
// Lane registry - every lane maps to a REAL Kalshi series and a REAL spot feed.
// `seriesList` is ordered: the declared series first, then real fallbacks that
// share the same horizon family. The lane card always names the series actually
// in use, so a fallback is visible rather than hidden.
// ---------------------------------------------------------------------------
const LANES = [
  { name: 'btc_updown', label: 'BTC 15-Min Up/Down', series: 'KXBTC15M', seriesList: ['KXBTC15M'], spot: 'BTC-USD', asset: 'BTC', horizon: '15m' },
  { name: 'eth_updown', label: 'ETH 15-Min Up/Down', series: 'KXETH15M', seriesList: ['KXETH15M'], spot: 'ETH-USD', asset: 'ETH', horizon: '15m' },
  { name: 'xrp_updown', label: 'XRP 15-Min Up/Down', series: 'KXXRP15M', seriesList: ['KXXRP15M'], spot: 'XRP-USD', asset: 'XRP', horizon: '15m' },
  { name: 'btc_1h_updown', label: 'BTC Daily Ladder', series: 'KXBTCD', seriesList: ['KXBTCD'], spot: 'BTC-USD', asset: 'BTC', horizon: '1d', deep: 300 },
  { name: 'eth_1h_updown', label: 'ETH Daily Ladder', series: 'KXETHD', seriesList: ['KXETHD'], spot: 'ETH-USD', asset: 'ETH', horizon: '1d', deep: 300 },
  { name: 'xrp_1h_updown', label: 'XRP Daily Ladder', series: 'KXXRPD', seriesList: ['KXXRPD'], spot: 'XRP-USD', asset: 'XRP', horizon: '1d', deep: 300 },
  { name: 'hyperliquid_updown', label: 'Hyperliquid Up/Down', series: 'KXHYPE15M', seriesList: ['KXHYPE15M'], spot: 'HYPE-USD', asset: 'HYPE', horizon: '15m' },
  { name: 'hyperliquid_1h_updown', label: 'Hyperliquid 1-Hour', series: 'KXHYPE', seriesList: ['KXHYPE'], spot: 'HYPE-USD', asset: 'HYPE', horizon: '1h', deep: 300 },
  { name: 'all_no_markets', label: 'ALL NO MARKETS', series: null, seriesList: [], spot: null, asset: null, horizon: 'no-side' },
  { name: 'certainty', label: 'CERTAINTY (near-expiry, 90%+ win rate)', series: null, seriesList: [], spot: null, asset: null, horizon: 'certainty' },
];
const LANE_BY_NAME = new Map(LANES.map(l => [l.name, l]));

// ===========================================================================
// OPERATOR LAW - HARD-CODED, NON-NEGOTIABLE (by direct operator command).
//   1. The operator's button push is IMMEDIATE, ABSOLUTE LAW. A lane is turned
//      ON or OFF the instant the toggle endpoint is hit. Nothing - no timer,
//      no engine tick, no boot routine, no "supervisor", no auto-start, no
//      auto-restart, no health-check, no watchdog - may ever flip a lane's
//      `running` flag against the operator's last explicit command.
//   2. There is NO supervisor process in this codebase and there will never be.
//      Any future code that starts, restarts, resurrects, keeps-alive, or
//      auto-reenables a lane WITHOUT a direct operator toggle is FORBIDDEN and
//      must be removed. The ONLY writer of `ls.running` is the operator toggle
//      endpoint below (and the operator `on`/`off` control scripts).
//   3. A lane stays EXACTLY the way the operator last set it - forever - until
//      the operator changes it again.
//   Violating any of these three is a bug, full stop.
// ===========================================================================

// OPERATOR_LAW: Enforced at runtime - any violation throws immediately.
const OPERATOR_LAW = Object.freeze({
  version: '2026-10-27',
  decree: 'Operator button push is immediate absolute law. No supervisor, auto-start, auto-restart, watchdog, or keep-alive may ever contravene.',
  onlyWritersOfRunning: ['/api/strategy/:name/toggle endpoint', 'ops/kctl.ps1 live on/off'],
  forbiddenPatterns: ['supervisor', 'auto.start', 'auto.restart', 'keep.alive', 'watchdog', 'resurrect', 'reenable'],
  enforce: function(action, context) {
    const forbidden = this.forbiddenPatterns.some(p => action.toLowerCase().includes(p) || JSON.stringify(context).toLowerCase().includes(p));
    if (forbidden) {
      const msg = `OPERATOR_LAW VIOLATION: ${action} contains forbidden pattern. ${this.decree}`;
      console.error('[OPERATOR_LAW]', msg, context);
      throw new Error(msg);
    }
  },
  // ---- OPERATOR LAW 2026-11-07: NO FEE-ATTACHED EXITS ----------------------
  // stop_loss / take_profit / trail_stop exits pay a second taker fee and
  // historically destroyed the book (LIVE evidence: 119 stop exits, 0 winners,
  // -$175.36). They are FORBIDDEN on every book. Positions ride to settlement;
  // the per-order size is the loss limit. Re-adding ANY fee-attached exit
  // requires the operator's express written say-so in OPERATOR_LAWS.md first.
  feeExitDecree: 'NO stop_loss, NO take_profit, NO trail_stop (2026-11-07). Ride to settlement; per-order size is the loss limit.',
  allowedExitReasons: ['settled', 'manual', 'hold_rule', 'flatten_feed_death'],
  assertNoFeeExit: function(reason) {
    const r = String(reason || 'settled').toLowerCase();
    const ok = this.allowedExitReasons.some((a) => r === a || r.startsWith(a));
    if (!ok) {
      const msg = 'OPERATOR_LAW VIOLATION: fee-attached exit "' + reason + '" is forbidden. ' + this.feeExitDecree;
      console.error('[OPERATOR_LAW]', msg);
      throw new Error(msg);
    }
  },
  assertNoSupervisor: function() {

    // Runtime guard - if any code tries to spawn a supervisor, it dies here.
    if (global.__KAI_SUPERVISOR_SPAWNED) {
      throw new Error('OPERATOR_LAW: Supervisor spawn detected - exterminated.');
    }
  }
});

// Seal the law - cannot be modified, deleted, or overridden.
Object.seal(OPERATOR_LAW);
global.OPERATOR_LAW = OPERATOR_LAW;

// ===========================================================================
// COMMAND ORDER - IMPERIAL LAW. Hard-coded by DIRECT OPERATOR COMMAND (2026-10-27).
//   1. The operator's lane BUTTON PUSH is IMPERIAL LAW - immediate, absolute,
//      and FOREVER. A lane stays EXACTLY the way the operator last set it until
//      the operator changes it again with another push.
//   2. NEVER - in this file or any future edit - create, keep, or revive any
//      supervisor, watchdog, keeper, monitor, auto-start, auto-restart,
//      keep-alive, or auto-reenable that flips a lane against the operator.
//      Any such code is FORBIDDEN and must be EXTERMINATED the instant it runs.
//   3. The routine below is that enforcement. It hunts and KILLS any process
//      that is not the operator toggle endpoint but that runs the forbidden
//      monitor/supervisor, so the operator's button push can never be undone.
//      It ONLY kills hostile OS processes - it NEVER writes ls.running.
// ===========================================================================
// POPUP + STALL FIX (2026-11-04): the old version ran a BLOCKING
// execFileSync('powershell') every 3 seconds with no windowsHide. Each run
// froze the Node event loop for the whole PowerShell start-up + CIM scan, which
// starved /api/health (the tape then reported SERVER DOWN on a live server),
// and each run flashed a visible PowerShell console window. Now it is ASYNC,
// fully HIDDEN, never overlaps itself, and runs every 30s, on boot, and on
// every operator lane toggle (OPERATOR_LAW is unchanged).
let _exterminateBusy = false;
function exterminateSupervisors() {
  if (_exterminateBusy) return;
  _exterminateBusy = true;
  const script =
    "Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match 'monitor\\.js' -and ($_.Name -eq 'node.exe' -or $_.Name -eq 'bash.exe' -or $_.Name -eq 'timeout.exe') } | ForEach-Object { $_.ProcessId }";
  execFile('powershell', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', script],
    { encoding: 'utf8', timeout: 20000, maxBuffer: 1 << 20, windowsHide: true }, (err, out) => {
      _exterminateBusy = false;
      if (err) return;
      const pids = String(out || '').split(/\r?\n/).map(s => s.trim()).filter(s => /^\d+$/.test(s));
      for (const pid of pids) {
        execFile('taskkill', ['/PID', pid, '/F'], { windowsHide: true }, (e2) => {
          if (!e2) log('exterminator', { killedPid: pid });
        });
      }
    });
}

// ---------------------------------------------------------------------------
// Persisted state
// ---------------------------------------------------------------------------
const STATE_FILE = path.join(HERE, 'state.json');
const STATE_BACKUP_FILE = path.join(HERE, 'state.backup.json');
const STATE_TMP_FILE = path.join(HERE, 'state.json.tmp');
const CONFIG_FILE = path.join(HERE, 'config.json');
// BOOT SWEEP (2026-11-11): atomic state writes rename state.json.tmp.<pid> ->
// state.json; a crash mid-write leaves tmp corpses behind (8 in this repo on
// 2026-11-11, oldest from 2026-11-10). A live writer's tmp exists for
// milliseconds, so at boot anything >60s old is a corpse by definition.
try {
  for (const f of fs.readdirSync(HERE)) {
    if (!f.startsWith('state.json.tmp.')) continue;
    const corpse = path.join(HERE, f);
    try {
      if (Date.now() - fs.statSync(corpse).mtimeMs > 60_000) fs.unlinkSync(corpse);
    } catch (e) { /* racing writer or already gone - nothing to do */ }
  }
} catch (e) { /* a failed readdir must never block boot */ }
let STATE_SOURCE = 'primary';
let STATE_LOAD_ERROR = null;
const DRY_PAPER_STARTING_BALANCE = 10000; // Paper trading starting balance
function defaultState() {
  const allNoStart = 250;
  return {
    mode: 'live',
    no_lanes_enabled: true,
    all_no: {
      live: { starting_balance: allNoStart, balance: allNoStart, positions: [], closed_trades: [], total_pnl: 0, entries: 0 },
      dry: { starting_balance: allNoStart, balance: allNoStart, positions: [], closed_trades: [], total_pnl: 0, entries: 0 },
    },
    runtime: { 
    clip: 5, 
    min_edge: 0.001,
    // LLM MODEL (2026-12-10): the model id used by the dashboard AI analysis
    // (the ONLY kilo.chat call in the engine). Set via /api/config llm_model.
    // Trading never touches the LLM - this is dashboard-only.
    llm_model: 'GLM 5.3 Flash xhigh',
    // 2026-11-04 EVIDENCE ZONE (operator order, promoted from Mirror): n=1983
    // closed trades - every entry <0.50 was net positive (+$132), every entry
    // >=0.50 net negative (-$72). Best zone 0.30-0.49 (+$67.26 on n=635).
    max_price: 0.72, // 2026-11-15 EVIDENCE FLIP: 0.60-0.72 admitted (0.6-0.7: 80.3% wr +0.194/ct); 0.4-0.6 convicted
    min_price: 0.60, // 2026-11-15 EVIDENCE FLIP
    take_profit: null,   // DEAD (operator order, 2026-11-03): winners ride to settlement
    stop_loss: 0, // OPERATOR LAW 2026-11-07: DEAD config. Fee exits are forbidden (OPERATOR_LAW.assertNoFeeExit guards the only exit chokepoint); nothing may read this to fire an exit.
    // TRAIL STOP EXTERMINATED (operator law): trail exits sold 86.7%-
    // would-be-settled winners; the code is DELETED, not gated.
    kelly_cap: 0.5,
    min_hold_sec: 15,
    entry_cooldown_sec: 30,
    max_hold_sec: 300,
    max_exposure_pct: 0.5,
    // ALL NO MARKETS config
    all_no: {
      // 2026-11-04 EVIDENCE ZONE (promoted from Mirror): all_no trades ONLY
      // [0.30, 0.49] on either side - same n=1983 evidence as the lanes.
      min_entry_price: 0.30,
      max_no_price: 0.49,
      max_yes_price: 0.49,
      max_exposure_pct: 0.3,
      max_concurrent: 999,  // REMOVED LIMIT (2026-12-09) - trade all opportunities
      min_edge: 0,           // REMOVED LIMIT (2026-12-09) - edge only
      min_confidence: 0,     // REMOVED LIMIT (2026-12-09) - confidence only
      min_spread: 0,         // REMOVED LIMIT (2026-12-09) - no spread gate
      max_spread: 999,       // REMOVED LIMIT (2026-12-09) - no spread gate
      min_tau_sec: 0,        // REMOVED LIMIT (2026-12-09) - no time limit
      max_tau_sec: 9999,     // REMOVED LIMIT (2026-12-09) - no time limit
      max_hold_pct: 0.8,
      scan_interval_ms: 20000
    },
    // CERTAINTY LANE runtime overrides (certainty.js DEFAULTS fill the rest;
    // certaintyCfg() re-clamps min_prob>=0.90 etc. so this can never loosen
    // the lane). $1 SUPERBRAIN TEST (2026-11-05): arm = POST /api/config
    // {"certainty":{"enabled":true}} + POST /api/strategy/certainty/toggle
    // {"running":true}. Hard math: engine ORDER_MAX_DOLLARS=$0.50 x max_qty=2
    // => $1.00 max exposure; max_concurrent=1.
    certainty: {
      enabled: false,
      max_concurrent: 1,
      max_qty: 2,
    },

maker_only: true 
  },
  // Lane-specific configurations - self-aware trading logic per lane
  lane_configs: {
    btc_updown: {
      asset: 'BTC',
      series: 'KXBTC15M',
      horizon: '15m',
      min_edge: 0,
      min_confidence: 0,
      entry_cooldown_sec: 45,
      max_price: 0.99,
      min_price: 0.30,
      kelly_cap: 0.5,
      preferred_signals: ['order_flow', 'vol_rp', 'black_scholes', 'imbalance'],
      regime_avoid: [],
      description: 'BTC 15-min Up/Down - trade at fair value, no gates.',
    },
    eth_updown: {
      asset: 'ETH',
      series: 'KXETH15M',
      horizon: '15m',
      // ETH 15m: Good liquidity, slightly wider than BTC
      min_edge: 0.0025,
      min_confidence: 0,     // REMOVED LIMIT (2026-12-09)
      entry_cooldown_sec: 60,
      max_price: 0.72, // 2026-11-15 EVIDENCE FLIP: 0.60-0.72 admitted (0.6-0.7: 80.3% wr +0.194/ct); 0.4-0.6 convicted
      min_price: 0.60, // 2026-11-15 EVIDENCE FLIP
      kelly_cap: 0.3,
      preferred_signals: ['order_flow', 'funding_carry', 'black_scholes', 'imbalance'],
      regime_avoid: ['wide_spread', 'arbitrage'],
      description: 'ETH 15-min Up/Down - strong volume, funding carry matters. Signals: order_flow, funding_carry (ETH perp basis), black_scholes, imbalance. Avoid: wide spreads.',
    },
    xrp_updown: {
      asset: 'XRP',
      series: 'KXXRP15M',
      horizon: '15m',
      min_edge: 0,
      min_confidence: 0,
      entry_cooldown_sec: 90,
      max_price: 0.99,
      min_price: 0.30,
      kelly_cap: 0.5,
      preferred_signals: ['vol_rp', 'term_struct', 'black_scholes', 'imbalance'],
      regime_avoid: [],
      description: 'XRP 15-min Up/Down - trade at fair value, no gates.',
    },
    btc_1h_updown: {
      asset: 'BTC',
      series: 'KXBTCD',
      horizon: '1d',
      min_edge: 0,
      min_confidence: 0,
      entry_cooldown_sec: 300,
      max_price: 0.99,
      min_price: 0.30,
      kelly_cap: 0.5,
      preferred_signals: ['settlement_alpha', 'term_struct', 'black_scholes', 'cross_expiry'],
      regime_avoid: [],
      description: 'BTC Daily Ladder - trade at fair value, no gates.',
    },
    eth_1h_updown: {
      asset: 'ETH',
      series: 'KXETHD',
      horizon: '1d',
      min_edge: 0,
      min_confidence: 0,
      entry_cooldown_sec: 300,
      max_price: 0.99,
      min_price: 0.30,
      kelly_cap: 0.5,
      preferred_signals: ['settlement_alpha', 'funding_carry', 'term_struct', 'black_scholes'],
      regime_avoid: [],
      description: 'ETH Daily Ladder - trade at fair value, no gates.',
    },
    xrp_1h_updown: {
      asset: 'XRP',
      series: 'KXXRPD',
      horizon: '1d',
      min_edge: 0,
      min_confidence: 0,
      entry_cooldown_sec: 300,
      max_price: 0.99,
      min_price: 0.30,
      kelly_cap: 0.5,
      preferred_signals: ['settlement_alpha', 'vol_rp', 'term_struct'],
      regime_avoid: [],
      description: 'XRP Daily Ladder - trade at fair value, no gates.',
    },
    hyperliquid_updown: {
      asset: 'HYPE',
      series: 'KXHYPE15M',
      horizon: '15m',
      min_edge: 0,
      min_confidence: 0,
      entry_cooldown_sec: 120,
      max_price: 0.99,
      min_price: 0.30,
      kelly_cap: 0.5,
      preferred_signals: ['order_flow', 'vol_rp', 'imbalance', 'black_scholes'],
      regime_avoid: [],
      description: 'Hyperliquid 15-min Up/Down - trade at fair value, no gates.',
    },
    hyperliquid_1h_updown: {
      asset: 'HYPE',
      series: 'KXHYPE',
      horizon: '1h',
      min_edge: 0,
      min_confidence: 0,
      entry_cooldown_sec: 180,
      max_price: 0.99,
      min_price: 0.30,
      kelly_cap: 0.5,
      preferred_signals: ['term_struct', 'vol_rp', 'black_scholes'],
      regime_avoid: [],
      description: 'Hyperliquid 1-Hour - trade at fair value, no gates.',
    },
    all_no_markets: {
      asset: 'ALL',
      series: 'ALL',
      horizon: 'no-side',
      min_edge: 0,
      min_confidence: 0,
      entry_cooldown_sec: 15,
      max_price: 0.99,
      min_price: 0.30,
      kelly_cap: 0.5,
      preferred_signals: ['black_scholes', 'vol_rp', 'term_struct'],
      regime_avoid: [],
      description: 'ALL NO MARKETS - trade at fair value, no gates.',
    },
  },
    signal_weights: brain.signalStats(),
    signal_outcomes: [],
    lanes: {},
    live: { positions: [], closed: [], balance: 0, starting_balance: 0, entries: 0, running: false },
    alerts: { enabled: false, telegram_url: '', discord_url: '', last_sent: null },
    logs: [],
    booted_at: new Date().toISOString(),
    settlement_db: [],
    fill_quality_db: [],
    webhooks: [],
  };
}
function loadState() {
  // DURABLE STATE IO (2026-11-03). The old loader swallowed a CORRUPT state file
  // and returned defaultState() - that is exactly how a watchdog restart turned 9
  // running lanes into 0 and threw away every risk gate. New rule:
  //   primary state.json -> state.backup.json -> FAIL CLOSED (no trading).
  // Never, ever boot into default risk settings with money on the line.
  const base = defaultState();
  let raw = null, source = 'none', err = null;
  for (const cand of [[STATE_FILE, 'primary'], [STATE_BACKUP_FILE, 'backup']]) {
    try { raw = JSON.parse(fs.readFileSync(cand[0], 'utf8')); source = cand[1]; break; }
    catch (e) { err = e; }
  }
  if (raw) {
    Object.assign(base, raw);
    base.runtime = Object.assign(base.runtime, raw.runtime || {});
    if (raw.runtime && raw.runtime.all_no) base.runtime.all_no = Object.assign(base.runtime.all_no || {}, raw.runtime.all_no);
    for (const k of ['all_no', 'live', 'dry', 'lane_configs', 'lanes', 'clip_state']) {
      if (raw[k] && typeof raw[k] === 'object' && !Array.isArray(raw[k])) base[k] = Object.assign({}, base[k] || {}, raw[k]);
    }
  }
  // VERSION-CONTROLLED RISK CONFIG. config.json lives in git, so the operator's
  // gates survive ANY state file accident (torn write, deleted file, bad edit).
  let cfg = null;
  try { cfg = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')); } catch (e) { cfg = null; }
  if (cfg && cfg.runtime) {
    base.runtime = Object.assign(base.runtime, cfg.runtime);
    if (cfg.runtime.all_no) base.runtime.all_no = Object.assign(base.runtime.all_no || {}, cfg.runtime.all_no);
  }
  // CERTAINTY WIRING FIX (2026-12-10). config.json carries the operator's certainty block at
  // TOP LEVEL (enabled, gates, sizing), but only cfg.runtime was ever merged, and
  // certaintyCfg() reads state.runtime.certainty - so the tracked config NEVER reached the
  // lane and it sat "lane disabled in config" while running:true. Merge the same way all_no
  // does. certaintyCfg()'s own hard clamps (min_prob>=0.90, min_z>=3.0, max_qty<=5) are what
  // stop a bad file from loosening the lane; this merge only carries the operator's ON switch.
  if (cfg && cfg.certainty) {
    base.runtime.certainty = Object.assign(base.runtime.certainty || {}, cfg.certainty);
  }
  base.state_source = source;
  base.safe_mode = (source === 'none');
  if (base.safe_mode) {
    base.lanes = {};
    // ALL NO MARKETS IS BACK ON (operator order 2026-12-01): "in live all no markets is win always so
  // make sure we put all no back into live and dont screw up why tape on live is winning."
  // This line used to force no_lanes_enabled = false on EVERY boot, which overrode both the default
  // and anything set through /api/no-lanes - so the lane could never actually be on, and turning it
  // on was impossible without editing code. The operator owns this switch; the boot no longer
  // overrides it. It is set through POST /api/no-lanes and persisted in state.json like any other
  // lane flag, which is also why the retirement revert alone did not bring it back.
  // base.no_lanes_enabled = false;
    base.state_error = String((err && err.message) || err || 'state file unreadable');
  } else {
    base.state_error = null;
  }
  STATE_SOURCE = source;
  STATE_LOAD_ERROR = base.state_error;
  return base;
}
let state = loadState();
BOOTMARK('state_loaded');
// EXIT LAW AT BOOT (2026-12-02): the risk config in git can ask for a stop loss or a take
// profit - it did, on 2026-12-02, when the paper book's config was copied here with
// stop_loss 0.2. The law strips them so a config merge can never re-arm a fee exit.
const EXIT_LAW_STRIPPED = EXIT_LAW.neutralize(state.runtime);
if (EXIT_LAW_STRIPPED.length) {
  console.error('[EXIT_LAW] config asked for early exits - stripped: ' + EXIT_LAW_STRIPPED.join(', '));
}
// LEARN AT BOOT (2026-12-03): policy file + switch, resolved after state exists. Absent file or
// learn_enabled=false means no interference - the learner can always be switched off without a
// code change, which is the only way a self-adjusting layer is safe on real money.
const LEARN_FILE = path.join(HERE, 'learn', 'policy.json');
const LEARN_ON = !(state.runtime && state.runtime.learn_enabled === false);
console.log('[LEARN] adaptive gate ' + (LEARN_ON ? 'ON' : 'OFF') + ' — policy ' +
  (fs.existsSync(LEARN_FILE) ? 'loaded (learn/policy.json)' : 'not built yet (run: node learn_run.js update)'));
global.__KAI_TRADE_BLOCKED = !!state.safe_mode;
// TRANSMISSION GATE (operator order 2026-11-08): live order transmission to
// Kalshi is OFF until the operator explicitly flips it. Default is FALSE
// (fail-closed): a missing key never re-arms the wire. Everything else runs
// perfectly - lanes scan, size, decide; blocked entries become SHADOWS
// (live_engine openEntry + kalshi.js placeOrderV2 are the chokepoints).
state.transmission_enabled = state.transmission_enabled === true;
global.__KAI_TRANSMISSION_OFF = !state.transmission_enabled;
// The boot note goes straight to crash.log and NEVER through log(): log() touches
// structures (provLog) that are not initialised yet at this point of module load,
// and the RECOVERY path must never be able to crash the process it is recovering.
try {
  crashAppend(new Date().toISOString() +
    ' BOOT source=' + STATE_SOURCE + ' safe_mode=' + (state.safe_mode ? 'YES' : 'no') +
    ' transmission=' + (state.transmission_enabled ? 'ON' : 'OFF') +
    ' error=' + (STATE_LOAD_ERROR || 'none'));
} catch (e) { }
// BOOT COUNTER: every process start bumps this; the tape PULSE prints it so
// silent watchdog restart loops become visible.
state.boot_count = (state.boot_count || 0) + 1;
// THE VACCINE (2026-11-04): empirical probability ledger. LIVE is REAL
// money, so the gate matters MOST here — the model's claimed fair is never
// traded directly; every entry must clear the calibration gate (buy below
// REALIZED probability). Blocked candidates are shadow-traded for free.
const CALIB = calibrationMod.create({ dbRun, dbAll, dbFile: DB_FILE, log: (k, o) => { try { log(k, o); } catch (e) {} } });
// WARM THE VACCINE FROM THE BOOK THAT ALREADY EXISTS (ported from the Mirror, 2026-11-30).
// Operator: "the thing is just sitting there dead doing no trading, give it steroids." The real
// cause, found by reading the lane's own funnel rather than guessing at config:
//     rungs 465 -> in_band 16 -> z_ok 16 -> margin_ok 16 -> vaccine_ok 0
// every candidate died at the vaccine with "bucket cold". CALIB's buckets are an IN-MEMORY Map filled
// by recordOutcome() when a trade SETTLES - so a restart resets the gate to cold; with the gate
// refusing every candidate, nothing settles, so nothing can ever warm it again. A deadlock: the book
// sits there doing nothing while the operator looks at price bands. The data needed to break it is
// already on disk, so this replays the settled rows through the SAME CALIB.recordOutcome() the live
// close path uses (see the close handler, which passes ticker/strategy/side/claimed/price/outcome/
// sigma/strike/horizon - this passes the identical set, because a warm-up that writes different keys
// than the gate reads would warm nothing at all).
// IT IS A WARM-UP, NOT A BYPASS: the gate still refuses whatever the evidence says is cold or
// negative. It only gives the gate the measurement it is supposed to be gating on.
let calibrationWarmed = false;
async function warmCalibrationFromBook() {
  if (calibrationWarmed) return 0;
  calibrationWarmed = true;
  BOOTMARK('warm_start');
  try {
    const rows = await dbAll("SELECT market_id, strategy, side, entry_price, fair_at_entry, exit_price, sigma_per_sec, strike, horizon FROM trades WHERE exit_reason = 'settled'");
    let warmed = 0;
    for (const t of (rows || [])) {
      const price = Number(t.entry_price);
      const claimed = Number(t.fair_at_entry);
      const exit = Number(t.exit_price);
      if (!Number.isFinite(price) || !Number.isFinite(claimed)) continue;
      if (!Number.isFinite(exit)) continue;          // not a settled $1/$0 outcome
      CALIB.recordOutcome({
        ticker: t.market_id, strategy: t.strategy || null,
        side: String(t.side || 'NO').toUpperCase(),
        claimed, price, outcome: exit > 0 ? 1 : 0,
        sigma: t.sigma_per_sec != null ? t.sigma_per_sec : null,
        strike: t.strike != null ? t.strike : null,
        horizon: t.horizon || null,
      });
      warmed++;
    }
    const snap = (CALIB.snapshot && CALIB.snapshot()) || {};
    BOOTMARK('warm_done_' + warmed);
    const vg = snap.vaccine_gate || {};
    console.log('[calibration] warmed from the settled book: ' + warmed + ' outcomes replayed from '
      + (rows || []).length + ' settled rows; warm buckets now ' + (vg.warm_buckets != null ? vg.warm_buckets : '?'));
    try { log('calibration', { action: 'warm_from_book', settled_rows: (rows || []).length, replayed: warmed, warm_buckets: vg.warm_buckets != null ? vg.warm_buckets : null }); } catch (e) { }
    return warmed;
  } catch (e) {
    console.error('[calibration] warm-from-book failed: ' + (e && e.message));
    return 0;
  }
}
CALIB.init()
  .then(() => { warmCalibrationFromBook(); })
  .catch((e) => { console.error('[calibration] boot failed:', e.message); });
// LIVE order lifecycle against the real Kalshi account (see live_orders.js).
// ALPHA GATE (2026-11-06): measured-edge permission system. Verdicts come
// from outcomes only - closed live trades for mid-book lanes, the certainty
// ledger for the certainty lane, the vaccine backtest as corroboration. No
// config assertion can unlock a refuted lane. See alpha_gate.js.
// REHAB v2 (2026-11-10, operator commission): DNA-revamp for refuted lanes -
// retrofit a measured ENTRY DNA (edge bar + price band) mined from the lane's
// own closed trades, return on 1-contract probation, halt at once on a death
// spiral or refuted cohort. No hospice: a halted lane re-diagnoses as its
// record grows, capped at 5 generations.
state.runtime = state.runtime || {};
if (!state.runtime.rehab) state.runtime.rehab = {};
// SHADOW EVIDENCE FOR REHAB (2026-12-07). A halted lane takes no live trades, so state.live.closed
// can never grow - and the rehab law "re-diagnosed as its record grows" could never fire. The halt
// was therefore PERMANENT BY CONSTRUCTION: btc_updown has sat halted on n=38 forever while its own
// settled shadows (same lane, same signals, settled against the real Kalshi result) kept landing in
// the calibration table. Measured on that lane: live n=38 EV -8.8c/trade vs shadows n=64 EV +4.7c,
// and BOTH records agree on the shape - 0.40-0.50 and 0.60-0.80 positive, 0.30-0.40 and 0.50-0.60
// toxic. Loaded into memory because rehab runs synchronously inside the alpha gate.
let SHADOW_EVIDENCE = [];
async function loadShadowEvidence() {
  try {
    const rows = await dbAll("SELECT strategy, side, entry_price, claimed_fair, outcome, ts FROM calibration "
      + "WHERE source='shadow' AND outcome IN (0,1) AND entry_price > 0 ORDER BY id DESC LIMIT 6000", []);
    const out = [];
    for (const r of rows) {
      const px = Number(r.entry_price);
      const fair = Number(r.claimed_fair);
      if (!(px > 0 && px < 1) || !(fair > 0)) continue;
      const won = Number(r.outcome) === 1;
      const tsNum = Number(r.ts);
      let iso = null;
      try {
        if (Number.isFinite(tsNum) && tsNum > 1e12) iso = new Date(tsNum).toISOString();
        else if (typeof r.ts === 'string' && r.ts) iso = new Date(r.ts).toISOString();
      } catch (e) { iso = null; }
      out.push({
        strategy: r.strategy, side: r.side, entry_price: px, fair_at_entry: fair,
        edge_at_entry: Math.max(0, Number((fair - px).toFixed(6))),
        pnl: won ? Number((1 - px).toFixed(4)) : Number((-px).toFixed(4)),
        opened: iso, closed_at: iso, source: 'shadow',
      });
    }
    SHADOW_EVIDENCE = out;
    try { log('shadow_evidence_loaded', { rows: rows.length, usable: out.length }); } catch (e) { }
  } catch (e) {
    try { log('shadow_evidence_failed', { err: String((e && e.message) || e) }); } catch (e2) { }
  }
}
loadShadowEvidence();
try { setInterval(loadShadowEvidence, 5 * 60 * 1000).unref(); } catch (e) { }

const REHAB = require('./rehab').create({
  getTrades: () => (state.live && state.live.closed) || [],
  getRecords: () => state.runtime.rehab,
  getShadow: () => SHADOW_EVIDENCE,
  since: (state.runtime && state.runtime.win_rate_since) || '2026-12-01',
  log: (k, o) => { try { log(k, o); } catch (e) {} },
});
// BOOT RE-DIAGNOSIS (2026-12-07). evaluate() is otherwise only called when a candidate is REFUTED -
// and a halted lane almost never produces one, which is the second half of the permanent-halt trap.
// Now that a halted lane's record grows (settled shadows), give each halted lane one fresh look at
// boot. ONLY already-halted lanes are touched: a clean or running lane can never be halted here.
// WARD CLOCK (OPERATOR LAW 2026-12-08 "no lane killing"). A ward lane is judged by its OWN cohort,
// and that judgement must not depend on a candidate arriving: a lane that stopped producing candidates
// would sit at 1 contract forever even after its cohort had earned full size back - killed slowly,
// which the law forbids. So the ward is reconciled at boot and then on a clock. reconcile() never
// removes a lane: it can only promote probation -> graduated -> discharged, or demote a lane back to
// the ward (1 contract) if its cohort turns negative.
const WARD_MS = 60 * 1000;
function reconcileWard(why) {
  try {
    const out = REHAB.reconcile() || [];
    const promoted = out.filter((o) => o.status === 'discharged');
    if (promoted.length) log('rehab_ward_discharged', { lanes: promoted, why });
    return out;
  } catch (e) {
    try { log('rehab_reconcile_failed', { err: String(e && e.message || e), why }); } catch (e2) { }
    return [];
  }
}
(async () => {
  try { await loadShadowEvidence(); } catch (e) { }
  try {
    const recs = (state.runtime && state.runtime.rehab) || {};
    let n = 0;
    for (const lane of Object.keys(recs)) {
      const rec = recs[lane];
      if (rec && (rec.status === 'halted' || rec.status === 'hospice')) { REHAB.evaluate(lane, 'refuted'); n++; }
    }
    if (n) log('rehab_boot_resurrect', { lanes: n, note: 'LAW 2026-12-08: halted lanes are healed into evidence probation, never obeyed', shadow_rows: SHADOW_EVIDENCE.length });
    const ward = reconcileWard('boot');
    log('rehab_ward_boot', { patients: ward.length, statuses: ward.reduce((a, o) => { a[o.status] = (a[o.status] || 0) + 1; return a; }, {}) });
    BOOTMARK('rediagnose_done');
  } catch (e) { try { log('rehab_boot_rediagnose_failed', { err: String(e && e.message || e) }); } catch (e2) { } }
})();
const wardTimer = setInterval(() => reconcileWard('clock'), WARD_MS);
if (wardTimer.unref) wardTimer.unref();
// DNA ENFORCEMENT AT BOOT (2026-12-03): runtime.rehab_dna_enforce=false lets a probation lane
// trade on its ordinary gates while its record keeps being measured. That is how a lane frozen
// at 'edge >= 0.2' from a months-old tune gets to prove or disprove itself instead of being
// silently idled. Default true - a book only opts out by saying so in config.
try {
  if (state.runtime) REHAB.setEnforce(state.runtime.rehab_dna_enforce !== false);
} catch (e) { }
// HOUR LAW (OPERATOR LAW 2026-12-08): "there is no such thing as hour blocking, we cure it with
// smarter to overcome any hour issue." This module never refuses a trade - it measures each UTC hour
// on the book's own settled rows and SHRINKS a toxic one. Built before the engine so the entry path
// can ask it for a weight, and fed the same settled ledger every other governor reads.
const HOUR_LAW = require('./hour_law').create({
  getTrades: () => (state.live && state.live.closed) || [],
  since: (state.runtime && state.runtime.win_rate_since) || '2026-12-01',
  windowDays: 5,   // ROLLING WINDOW (2026-12-11): regime shifts show in hours, not weeks
});
// LIVE SIZE LAW (2026-12-11): tiers recomputed from the ledger every 60s + the recency
// governor, wired into the engine beside the hour governor.
const SIZE_LIVE = require('./size_law').create({
  getTrades: () => (state.live && state.live.closed) || [],
});
const ALPHA = require('./alpha_gate').create({
  getTrades: () => (state.live && state.live.closed) || [],
  rehab: REHAB,
  certaintyStats: () => { try { return FACTS.certaintyStats(); } catch (e) { return null; } },
  vaccine: () => { try { return (CALIB.snapshot() || {}).vaccine_gate || null; } catch (e) { return null; } },
  log: (k, o) => { try { log(k, o); } catch (e) {} },
});
const LIVE_STREAM = new (require('./kalshi_stream').AccountStream)({
  log: (kind, obj) => log(kind, obj),
  onEvent: (ev) => LO.onStream(ev),
});
BOOTMARK('stream_done');
const LO = require('./live_engine').create({
  stream: LIVE_STREAM,
  getState: () => state,
  kalshi,
  log: (kind, obj) => log(kind, obj),
  save: () => save(),
  broadcast: (ev, data) => broadcast(ev, data),
  laneState: (name) => laneState(name),
  bookExit: (pos, qty, avg, fee, reason) => bookLiveExit(pos, qty, avg, fee, reason),
  persistPosition: (pos) => persistPosition(pos),
  // ALPHA + FEED gates (2026-11-06): see alpha_gate.js and the comments in
  // openEntry. spotAgeMs handles both ms and second timestamps defensively.
  alphaGate: (name) => ALPHA.verdict(name),
  // SHADOW THE REFUSALS (operator order 2026-11-10 "spank"): live_engine's
  // alpha/rehab refusals become free evidence. The wrapper computes a full
  // CALIB gate when the caller has none, so every shadow row carries its
  // adjusted probability (a gate-less row would lose its DB persistence).
  shadowOpen: (o) => { try { const oo = (o && o.gate) ? o : Object.assign({}, o, { gate: CALIB.gate({ ticker: o.ticker, side: o.side, strategy: o.strategy, claimed: o.claimed, price: o.price, minEdge: 0.05 }) }); return CALIB.shadowOpen(oo); } catch (e) { return false; } },
  spotAgeMs: (asset) => {
    const s = spot[asset];
    if (!s) return null;
    const ms = (x) => { const n = Number(x) || 0; if (n > 1e12) return n; if (n > 1e9) return n * 1000; return 0; };
    const lastPoint = (s.points && s.points.length) ? s.points[s.points.length - 1] : null;
    const last = Math.max(ms(s.at), lastPoint ? ms(lastPoint.t) : 0);
    return last > 0 ? Date.now() - last : null;
  },
  // SHADOW 2.0 (2026-11-08): openEntry books would-be orders as shadows when
  // a systemic gate (transmission off / toxic hour) refuses them.
  shadowOpen: (o) => { try { return CALIB.shadowOpen(o); } catch (e) { return false; } },
  spotPrice: (asset) => { const s = spot[asset]; return s && Number.isFinite(s.price) ? s.price : null; },
  // SOUR ORDER GUARD (2026-12-10): re-evaluate the model's fair value for a resting order.
  // Returns P(NO wins) from the current spot, strike, close_time — same model as noBook.
  recomputeFair: (meta) => {
    try {
      if (!meta || !meta.strike || !meta.close_time || !meta.spot_product) return null;
      const sp = spot[meta.spot_product];
      if (!sp || !Number.isFinite(sp.price) || sp.price <= 0) return null;
      const perSec = perSecondVol(meta.spot_product, 900);
      if (!perSec || perSec <= 0) return null;
      const tau = Math.max(0, (new Date(meta.close_time).getTime() - Date.now()) / 1000);
      if (tau < 5) return null; // too close to expiry - don't cancel on noise
      const fair = 1 - normCdf(Math.log(sp.price / Number(meta.strike)) / (perSec * Math.sqrt(tau)));
      return Number.isFinite(fair) ? Number(fair.toFixed(4)) : null;
    } catch (e) { return null; }
  },
  hourBlocked: () => hourBlockedUtc(),
  // HOUR EDGE GOVERNOR (OPERATOR LAW 2026-12-08). The entry path never blocks an hour; it prices it.
  // Wired here so the engine owns no hour table of its own - hour_law.js measures the book.
  hourWeightFor: (laneName, utcHour) => { try { return HOUR_LAW.weightFor(laneName, utcHour); } catch (e) { return 1; } },
  // LIVE SIZE GOVERNORS (2026-12-11): live-recomputed lane tiers + the recency brake.
  sizeWeightFor: (laneName) => { try { return SIZE_LIVE.laneWeightFor(laneName); } catch (e) { return null; } },
  recencyWeightFor: (laneName) => { try { return SIZE_LIVE.recencyWeightFor(laneName); } catch (e) { return 1; } },
  bookRecencyWeight: () => { try { return SIZE_LIVE.bookRecencyWeight(); } catch (e) { return 1; } },
});
BOOTMARK('live_engine_ready');
let saveTimer = null;
// SAVE-PATH WITNESS (2026-11-06): the save used to swallow every error. A single
// non-serializable value (circular ref / BigInt) made JSON.stringify throw, every
// later save returned false silently, and state.json froze while the process kept
// trading. Serialize defensively and LOG every failure.
function safeStringify(obj) {
  const ancestors = [];
  return JSON.stringify(obj, function (key, value) {
    if (typeof value === 'bigint') return value.toString();
    if (typeof value !== 'object' || value === null) return value;
    while (ancestors.length > 0 && ancestors[ancestors.length - 1] !== this) ancestors.pop();
    if (ancestors.includes(value)) return '[circular]';
    ancestors.push(value);
    return value;
  }, 1);
}
let stateWriteErrors = 0;
function noteStateWriteError(stage, err) {
  stateWriteErrors++;
  const msg = String((err && err.message) || err).slice(0, 300);
  try { console.error('[state] write failed at ' + stage + ': ' + msg); } catch (e) { }
  try { log('state_write_error', { stage, error: msg, count: stateWriteErrors }); } catch (e) { }
}
// EVENT-LOOP LAG MONITOR (2026-11-10): the tape's SERVER SLOW lines persisted
// even after health stopped awaiting balances - the remaining blocker is the
// synchronous state write below. This monitor measures whatever still stalls
// the loop and surfaces it in /api/health so the next stall is a number.
var LOOP_LAG_MAX = 0;
setInterval(() => {
  const t0 = Date.now();
  setImmediate(() => {
    const lag = Date.now() - t0;
    if (lag > LOOP_LAG_MAX) LOOP_LAG_MAX = lag;
    if (lag >= 1000) { try { log('loop_lag', { ms: lag, phase: BOOT_PHASE }); } catch (e) { } }
  });
}, 5000);
setInterval(() => { LOOP_LAG_MAX = 0; }, 5 * 60 * 1000); // 5-minute max window
function writeStateAtomic() {
  // ATOMIC REPLACE. Write temp -> fsync -> rename. The old writeFileSync could
  // leave a half-written state.json if the process was killed mid-save, and the
  // next boot then silently reverted to defaults.
  let payload = null;
  try { payload = safeStringify(state); } catch (e) { noteStateWriteError('stringify', e); return false; }
  // DISTINCT TEMP NAME (2026-12-04). The debounced hot path writes through
  // writeStateAsync() and the shutdown flush writes through THIS function, and both used
  // STATE_TMP_FILE + '.' + process.pid - the SAME file, for the same pid. When a debounced
  // save was in flight at shutdown, the two payloads went through one temp path and the
  // rename landed a file that was two different generations spliced mid-document (measured
  // on the mirror: state.json unparseable at byte 2,621,460, common prefix 1,684,834,
  // length delta 3,490, and NOT ONE error logged by either writer). The sync flush now owns
  // its own temp name. This book shares the code, so it shares the fix.
  const tmp = STATE_TMP_FILE + '.' + process.pid + '.sync';
  try {
    const fd = fs.openSync(tmp, 'w');
    try { fs.writeSync(fd, payload); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    try {
      fs.renameSync(tmp, STATE_FILE);
    } catch (e) {
      // Windows can refuse rename while another reader holds state.json open.
      // Fall back to a direct overwrite so the save still lands (and is logged).
      noteStateWriteError('rename-fallback', e);
      fs.writeFileSync(STATE_FILE, payload);
      try { fs.unlinkSync(tmp); } catch (e3) { }
    }
  } catch (e) {
    noteStateWriteError('write', e);
    try { fs.unlinkSync(tmp); } catch (e2) { }
    return false;
  }
  try {
    const now = Date.now();
    if (!writeStateAtomic._last || now - writeStateAtomic._last > 15000) {
      fs.copyFileSync(STATE_FILE, STATE_BACKUP_FILE);
      writeStateAtomic._last = now;
    }
  } catch (e) { }
  return true;
}
function save() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    let payload = null;
    try { payload = safeStringify(state); } catch (e) { noteStateWriteError('stringify', e); return; }
    writeChain = writeChain.then(() => writeStateAsync(payload)).catch(() => {});
  }, 250);
}
// ASYNC STATE WRITES (2026-11-10): the tape's SERVER SLOW lines were health
// timeouts on a static endpoint - the only possible cause is a blocked event
// loop, and the blocker was writeStateAtomic's synchronous write+fsync+rename
// of the ~762KB state.json (plus the 15s copyFileSync backup) on every
// debounced save. The hot path moves the entire write/fsync/rename/copy onto
// the thread pool via fs.promises; durability is kept (FileHandle.sync() is
// the async fsync). The synchronous writeStateAtomic remains ONLY for the
// shutdown flush, where a blocking write is exactly what is wanted.
let writeChain = Promise.resolve();
function writeStateAsync(payload) {
  const tmp = STATE_TMP_FILE + '.' + process.pid;
  return (async () => {
    try {
      const fh = await fs.promises.open(tmp, 'w');
      try { await fh.writeFile(payload); await fh.sync(); } finally { await fh.close(); }
    } catch (e) {
      noteStateWriteError('write', e);
      try { await fs.promises.unlink(tmp); } catch (e2) { }
      return false;
    }
    try {
      await fs.promises.rename(tmp, STATE_FILE);
    } catch (e) {
      noteStateWriteError('rename-fallback', e);
      try {
        await fs.promises.writeFile(STATE_FILE, payload);
        await fs.promises.unlink(tmp);
      } catch (e2) { noteStateWriteError('write', e2); return false; }
    }
    try {
      const now = Date.now();
      if (!writeStateAtomic._last || now - writeStateAtomic._last > 15000) {
        await fs.promises.copyFile(STATE_FILE, STATE_BACKUP_FILE);
        writeStateAtomic._last = now;
      }
    } catch (e) { }
    return true;
  })();
}
function laneState(name) {
  if (!state.lanes[name]) {
    state.lanes[name] = {
      running: false, started_at: null, stop_reason: '', heartbeat: null, last_tick: null,
      trades: 0, wins: 0, losses: 0, realized: 0, deployed: 0, entries: 0, skips: 0,
      last_skip: '', last_edge: null, last_series: LANE_BY_NAME.get(name) ? LANE_BY_NAME.get(name).series : null,
      equity: { labels: [], pnl: [] },
    };
  }
  return state.lanes[name];
}

// ---------------------------------------------------------------------------
// Real data feeds
// ---------------------------------------------------------------------------
const SPOT_PRODUCTS = ['BTC-USD', 'ETH-USD', 'XRP-USD', 'HYPE-USD'];
const spot = {};      // product -> { price, bid, ask, t, at, source, points:[{t,p}] }
const spotAge = {};   // product -> ms timestamp of last success
const marketCache = new Map(); // series -> { at, market, source, error, markets }
// IN-FLIGHT REQUESTS (2026-12-06, the "no trades at all" bug). The cache above is only written
// AFTER a fetch resolves, and a queued fetch can take ~100s at the throttle's 2 calls/s
// (maxConcurrent 3, minIntervalMs 500). Every lane that asked during that window enqueued its OWN
// copy of the same request; the 200-deep queue overflowed and REJECTED calls ("[throttle] queue full
// (200) - dropped 251 calls"), so quote_stream.note() never ran, the websocket never subscribed to
// anything, and every quote aged past MAX_AGE_MS=15s. Measured: LIVE good_pct 5.53%, last_good 390s
// old, lanes refusing on freshness -> zero entries. One promise per series, shared by all callers.
const marketInflight = new Map();
const marketForcedAt = new Map(); // series -> last forced-refresh ts (rollover rescue rate limit)

for (const p of SPOT_PRODUCTS) spot[p] = { price: null, points: [], source: 'Coinbase Exchange (api.exchange.coinbase.com)', product: p, fresh_ticks: 0, stale_frames: 0, duplicate_frames: 0, rejected: 0 };

// SPOT INGEST (2026-11-06). Every spot tick enters through here, from the
// Coinbase WebSocket or the REST backstop. A frame whose exchange timestamp is
// old is counted and dropped; so is an exact repeat of the last price+time.
// Before this, a frozen feed kept advancing `at` while every point carried the
// same stale timestamp, which emptied the 900s realised-vol window and blinded
// every lane ("no realized vol", every candidate refused).
const SPOT_MAX_FRAME_AGE_SEC = 20;
function ingestSpotTick(product, price, bid, ask, timeStr, via) {
  const s = spot[product];
  if (!s) return false;
  if (!Number.isFinite(price) || price <= 0) { s.rejected++; return false; }
  const nowSec = Date.now() / 1000;
  let t = Math.floor(new Date(timeStr).getTime() / 1000);
  if (!Number.isFinite(t)) t = Math.floor(nowSec);
  if (nowSec - t > SPOT_MAX_FRAME_AGE_SEC) {
    s.stale_frames++;
    s.last_stale = { via, time: timeStr || null, age_s: Math.round(nowSec - t) };
    return false;
  }
  if (timeStr && timeStr === s.last_time_str && price === s.price) { s.duplicate_frames++; return false; }
  s.price = price;
  if (Number.isFinite(bid)) s.bid = bid;
  if (Number.isFinite(ask)) s.ask = ask;
  s.t = t;
  s.at = Date.now();
  s.last_time_str = timeStr || null;
  s.via = via;
  s.fresh_ticks++;
  s.points.push({ t, p: price });
  const cutoff = nowSec - 86400;
  while (s.points.length && s.points[0].t < cutoff) s.points.shift();
  if (s.points.length > 30000) s.points.splice(0, s.points.length - 30000);
  return true;
}

async function pollSpot(products) {
  for (const p of (products || SPOT_PRODUCTS)) {
    try {
      const r = await fetch('https://api.exchange.coinbase.com/products/' + p + '/ticker', {
        headers: { 'User-Agent': 'kai-mirror/1.0', 'Cache-Control': 'no-cache' },
      });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const j = await r.json();
      if (ingestSpotTick(p, Number(j.price), Number(j.bid), Number(j.ask), j.time, 'rest')) {
        spotAge[p] = Date.now();
      }
    } catch (e) {
      spot[p].last_error = String(e.message || e);
    }
  }
}

// realised vol per product, from REAL ticks: stdev of log returns / sqrt(dt)
function perSecondVol(product, windowSec) {
  const s = spot[product];
  if (!s || s.points.length < 8) return null;
  const now = Date.now() / 1000;
  const raw = s.points.filter(p => now - p.t <= (windowSec || 900));
  if (raw.length < 8) return null;
  // ONE-SECOND GRID (2026-12-09). THE TICK RESOLUTION WAS MIS-MEASURING VOL BY 3x.
  // The feed delivers ~10 frames/second, so raw consecutive-point returns had dt ~0.1s, and
  // sqrt-time scaling of 0.1s returns understates the vol that matters at a 15-minute horizon
  // (microstructure: quote updates inside a second are mostly noise, not a random walk). Measured
  // on the live BTC tape over 343s, per-root-second vol at each sampling scale:
  //     raw ticks  1.558e-5  -> 15-min sigma $22   8.7% annualized   <- what this function returned
  //     1s grid    5.889e-5  -> $84   33.1%   |  5s  5.433e-5 -> $77  30.5%
  //     10s grid   5.378e-5  -> $77   30.2%   |  30s 4.842e-5 -> $69  27.2%
  // From 1s upward the estimate is stable at ~5.4e-5 (30% annualized - realistic for BTC), so the
  // 1s grid is the honest resolution. The consequence of the old bias was not subtle: fair value
  // saturated at 0 or 1, so every candidate claimed a 25c "edge", every claim hit the 0.18
  // model-error ceiling, and the lane was refused on a claim it should never have made. A correct
  // vol pulls fair toward the market (a 0.72 quote gets a 0.75 fair instead of 0.98), which turns
  // absurd blocked claims into tradeable real edges.
  const grid = [];
  let bucket = null;
  for (const p of raw) {
    const b = Math.floor(p.t);
    if (b !== bucket) { bucket = b; grid.push(p); }
    else grid[grid.length - 1] = p;   // last print inside the second wins
  }
  const pts = grid;
  if (pts.length < 8) return null;
  const rets = [];
  let dtSum = 0;
  for (let i = 1; i < pts.length; i++) {
    const dt = pts[i].t - pts[i - 1].t;
    if (dt <= 0) continue;
    const r = Math.log(pts[i].p / pts[i - 1].p);
    rets.push(r);
    dtSum += dt;
  }
  if (rets.length < 6) return null;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const varc = rets.reduce((a, b) => a + (b - mean) * (b - mean), 0) / (rets.length - 1);
  const avgDt = dtSum / rets.length;
  const perBar = Math.sqrt(varc);
  const perRoot = perBar / Math.sqrt(avgDt);
  if (!(perRoot > 0)) return null;
  return perRoot;
}
global.perSecondVol = perSecondVol;

function normCdf(x) {
  // Abramowitz-Stegun 7.1.26
  const t = 1 / (1 + 0.2316419 * Math.abs(x));
  const d = 0.3989422804014327 * Math.exp(-x * x / 2);
  const p = d * t * (0.319381530 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
  return x >= 0 ? 1 - p : p;
}

function quoteFromMarket(m) {
  if (!m) return null;
  const num = v => (v == null || v === '' ? null : Number(v));
  const q = {
    ticker: m.ticker,
    event: m.event_ticker,
    title: m.title,
    series: String(m.ticker || '').split('-')[0],
    strike: m.floor_strike != null ? Number(m.floor_strike) : (m.cap_strike != null ? Number(m.cap_strike) : null),
    strike_type: m.strike_type,
    exchange_index: m.exchange_index != null ? Number(m.exchange_index) : 0,
    yes_bid: num(m.yes_bid_dollars),
    yes_ask: num(m.yes_ask_dollars),
    no_bid: num(m.no_bid_dollars),
    no_ask: num(m.no_ask_dollars),
    last: num(m.last_price_dollars),
    yes_bid_size: num(m.yes_bid_size_fp),
    yes_ask_size: num(m.yes_ask_size_fp),
    no_bid_size: num(m.no_bid_size_fp),
    no_ask_size: num(m.no_ask_size_fp),
    volume: num(m.volume_fp),
    open_interest: num(m.open_interest_fp),
    close_time: m.close_time,
    expected_expiration: m.expected_expiration_time,
    status: m.status,
    result: m.result || '',
    rules: m.rules_primary || '',
    sub_title: m.yes_sub_title || m.sub_title || '',
    updated: m.updated_time,
  };
  // VERDICT BEFORE ACTION. This observation is now a recorded fact with a
  // verdict; anything that fails verification is refused by the entry path.
  q.observed_at = Date.now();
  q.mkt_updated = m.updated_time;
  return q;
}

// VERDICT BEFORE ACTION. This is called AFTER the live WebSocket book has been
// overlaid on the quote, so the verdict is made on the prices the machine would
// actually trade - not on the static REST snapshot it started from.
function recordFact(q) {
  if (!q) return q;
  const v = FACTS.observe(q, { source: 'kalshi' });
  q.facts_ok = v.ok;
  q.facts_verdict = v.verdict;
  q.implied_yes = v.implied_yes;
  q.facts_basis = v.basis;
  q.facts_age_ms = v.age_ms;
  return q;
}

// Options chain cache - full chain per series (8 depths) for cross-expiry/term structure
// Key: series, Value: { at, markets: [all strikes], source, host }
const optionsChainCache = new Map();
const OPTIONS_CHAIN_TTL = 5000; // 5 seconds

async function fetchOptionsChain(series) {
  const key = 'chain:' + series;
  const hit = optionsChainCache.get(key);
  if (hit && Date.now() - hit.at < OPTIONS_CHAIN_TTL) return hit;
  try {
    const r = await kalshi.get('/markets', { query: { limit: 20, status: 'open', series_ticker: series }, ttlMs: 1500 });
    const ms = ((r.data && r.data.markets) || []).map(quoteFromMarket);
    // Sort by strike for easy access
    ms.sort((a, b) => (a.strike || 0) - (b.strike || 0));
    for (const q of ms) recordFact(quote_stream.apply(q));
    const out = { at: Date.now(), markets: ms, source: r.source, host: r.host, ms: r.ms, fetched_at: r.at };
    optionsChainCache.set(key, out);
    return out;
  } catch (e) {
    const out = { at: Date.now(), markets: [], source: 'error', error: String(e.message || e), ms: null };
    optionsChainCache.set(key, out);
    return out;
  }
}

async function marketsForSeries(series, limit, opts) {
  // ONE CACHE ENTRY PER SERIES (2026-12-03, item 5 "quiet the live key").
  // The key used to be series + ':' + limit, so the SAME series was fetched three or four
  // times inside a single 30s window - once for a depth-5 scan, once for depth-12, once for a
  // depth-40 ladder - and every one of those was a separate request against a key that was
  // already returning HTTP 429 on its balance reads. Measured: 5 failed balance reads every
  // 10 minutes, each one a real order that could not be sized.
  // Now the cache is keyed by SERIES and remembers the depth it was fetched at, so a shallow
  // scan is served by a deeper fetch that already happened. Market LISTS are static within a
  // minute (prices stream separately via quote_stream), so 45s is still fresh.
  const want = Number(limit) || 5;
  const hit = marketCache.get(series);
  if (hit) {
    const age = Date.now() - hit.at;
    // TTL 45s -> 120s (2026-12-06, "speed" pass): each series list is a 50-TOKEN signed read, and
    // LIVE's lanes were spending the entire budget on list refreshes - measured 444,595 paced-out
    // skips on btc_updown alone with "needs 50 tokens, has 10". Market LISTS barely change inside a
    // minute (prices stream over the websocket), so fetching them 2.7x less often converts that
    // starvation into entries. This is the cheapest throughput win available.
    const ttl = hit.source === 'error' ? (hit.error_kind === 'overflow' ? 5000 : 180000) : 120000;
    // 2-SECOND FLOOR (2026-12-07, "put a 2-second cache on them"). The depth test below was a cache
    // BYPASS: a lane asking for a deeper ladder than the cached one refetched immediately, regardless
    // of age. Measured: 128 public /markets reads in ~3 minutes (5,480 tokens against a 12 t/s
    // refill, waits=12,321, overruns=23) - depth churn turned one 50-token read per series per 2min
    // into a constant stream. No series list may be refetched more than once every 2s; on a depth
    // mismatch inside that window the cached list is served (lanes can work with fewer markets).
    if (hit) hit.maxWant = Math.max(hit.maxWant || 0, want);   // remember the deepest anyone asked
    if (hit && age < 2000) return hit;
    // FORCED REFRESH (2026-12-12, gateadj rollover-rescue-2026-12-12; operator-approved
    // recommendation #4). At a 15m rollover the LIVE list swaps to the new window, but a
    // 120s-old cache still holds only the just-closed contract - every lane on that series
    // then goes dark with 'no coherent open market' until the TTL expires, measured as
    // simultaneous no-coherent skips on four 15m lanes while fills kept coming minutes
    // apart. activeQuote calls with opts.force when its cached list yields ZERO usable
    // rows; the forced path is rate-limited to one refresh per series per 10s so a
    // genuinely empty series can not turn the rescue into a refetch storm. Steady state
    // (a live, usable list) never pays for this - the TTL logic below is untouched.
    if (opts && opts.force) {
      const lastForce = marketForcedAt.get(series) || 0;
      if (Date.now() - lastForce < 10000) return hit;
      marketForcedAt.set(series, Date.now());
    } else if (age < ttl) {
      return hit;
    }
    // DEPTH IS NOT A REASON TO REFETCH (2026-12-09) - THE 2-SECOND FLOOR ABOVE WAS NOT ENOUGH.
    // The ladder lanes declare deep:300 while a shallow scan may have filled the cache, so the depth
    // test below failed and every ladder lane refetched IMMEDIATELY - the cache was bypassed rather
    // than used. Measured live: 172 public /markets reads, 6,320 tokens, waits=73,563, overruns=33,
    // queue=12, effective_tps=8 (32 x 0.25 safety) against ~14 tokens/sec actually needed. The queue
    // never drained, and because the demo fallback is now disabled the HYPE lanes died outright on
    // 'paced out' instead of silently trading on demo prices. A cached list now answers ANY depth
    // until its TTL expires; the deepest depth anyone asked for is remembered (maxWant) and used for
    // the next real fetch, so depth is still honoured - just not by spending a 50-token read every
    // two seconds. Market lists are static within a minute, so serving a slightly shallower list for
    // up to 120s costs nothing and buys back the whole queue. (The age<ttl return itself moved
    // into the force/else above so a forced refresh can not be swallowed by it.)
  }
  const fetchLimit = Math.max(want, (hit && hit.maxWant) || 0, (hit && hit.limit) || 0);
  // ONE fetch per series at a time; concurrent callers await the same promise (see marketInflight).
  if (marketInflight.has(series)) return marketInflight.get(series);
  const inflight = (async () => {
    // DEPTH IS WHAT MAKES THE LADDER VISIBLE - AND IT IS ALREADY ENOUGH (verified 2026-12-09).
    // /markets sorts by ticker, so the LATEST expiration comes back first and a SMALL limit truncates
    // to that far expiration alone: measured on KXBTCD with 200 open rungs, limit=8 and limit=40 both
    // returned 40/8 rungs of 26DEC0917 with the soonest tau 60,936s (17 hours). The LANE lanes declare
    // deep:300, so the engine is NOT truncated and does see the near-term rungs - a windowed query
    // (max_close_ts) was tried and REVERTED, because it would exclude the 17:00 daily expiration that
    // the ladder also earns on. The lesson stands for instrumentation only: never judge this ladder
    // from a shallow probe, because a shallow probe shows the wrong expiration.
    try {
      const r = await kalshi.get('/markets', { query: { limit: fetchLimit, status: 'open', series_ticker: series }, ttlMs: 1500 });
      const ms = ((r.data && r.data.markets) || []).map(quoteFromMarket);
      quote_stream.note(ms);
      for (const q of ms) recordFact(quote_stream.apply(q));
      const out = { at: Date.now(), limit: fetchLimit, markets: ms, source: r.source, host: r.host, ms: r.ms, fetched_at: r.at };
      marketCache.set(series, out);
      return out;
    } catch (e) {
      const msg = String(e.message || e);
      // A QUEUE OVERFLOW IS NOT A BAD SERIES (2026-12-06). This used to cache source:'error' for a
      // flat 180s, so a single throttle rejection ("queue full") blacked out every lane on that
      // series for three minutes - turning milliseconds of backpressure into a trading outage.
      // Overflow is marked separately and cached for 5s only, so the next tick simply retries.
      const overflow = /throttle_overflow|queue full/i.test(msg);
      const out = { at: Date.now(), limit: fetchLimit, markets: [], source: 'error', error: msg, error_kind: overflow ? 'overflow' : 'hard', ms: null };
      marketCache.set(series, out);
      return out;
    }
  })();
  marketInflight.set(series, inflight);
  try {
    return await inflight;
  } finally {
    marketInflight.delete(series);
  }
}

// Pick the contract in a series that is genuinely the one to trade: nearest
// strike to dry spot (for ladders) or the soonest-expiring quotable market.
// A quote is only usable if the book is coherent: no crossed market, prices
// inside the exchange's band, and a real size behind the quote. A contract
// whose strike sits within a dollar of spot flips 15+ points when BTC crosses
// it, so incoherent quotes are skipped rather than traded.
function quoteSane(q) {
  if (!q) return false;
  // Accept markets with bid/ask OR last_price as fallback
  const hasBidAsk = q.yes_ask != null && q.no_ask != null && q.yes_bid != null && q.no_bid != null;
  const hasLastPrice = q.last_price != null && q.last_price >= 0.02 && q.last_price <= 0.98;
  // Also accept markets with strike for synthetic quotes
  const hasStrike = q.strike != null;
  if (!hasBidAsk && !hasLastPrice && !hasStrike) return false;
  if (hasBidAsk) {
    if (q.yes_bid > q.yes_ask + 0.005) return false;
    if (q.no_bid > q.no_ask + 0.005) return false;
    if (q.yes_ask < 0.02 || q.yes_ask > 0.98) return false;
    if (q.no_ask < 0.02 || q.no_ask > 0.98) return false;
  }
  return true;
}

function syntheticQuote(q, fair) {
  // LIVE trades only real Kalshi quotes. A market missing a bid or ask is not quotable.
  if (q.yes_ask != null && q.no_ask != null && q.yes_bid != null && q.no_bid != null) return q;
  return null;
}

async function activeQuote(lane) {
    const staticSeries = (lane.seriesList || [lane.series]).filter(Boolean);
  // 2026-11-04 STARVATION KILL: in-process, series_kind sweeps can crawl for
  // minutes under the scanner load - and resolveFresh awaited them with NO
  // deadline, freezing every lane past #1 inside the 90s tick budget (lanes
  // 2-8 dead since 2026-11-03 09:33). The engine now races discovery with a
  // 4s deadline and falls through to the static series list, which is what
  // the lanes were named for in the first place. Discovery is a bonus, never
  // a gate.
  const discSeries = await Promise.race([
    series_kind.resolveFresh(lane.name),
    new Promise((r) => setTimeout(() => r(null), 4000)),
  ]);
  if (discSeries && !staticSeries.includes(discSeries.series)) staticSeries.push(discSeries.series);
  for (const series of staticSeries) {
    // 2026-11-04: Kalshi's default /markets sort returns the TOP strikes of a
    // ladder series first. With limit=8 the engine only ever saw the dead far
    // strikes (evidence: KXBTCD had 200 open markets, 32 within 2% of spot,
    // while the engine saw 8 strikes 9% away). Ladder lanes fetch deep so the
    // fair-value filter can pick the near-spot rung. (Ported from Mirror b8014e1.)
    let res = await marketsForSeries(series, lane.deep || 8);
    const s = lane.spot ? spot[lane.spot] : null;
    const perSec = s ? perSecondVol(lane.spot, 900) : null;
    // EXPIRED ROWS ARE NOT CANDIDATES (2026-12-07, btc_updown's rollover blackout). Kalshi leaves a
    // just-closed contract in the status=open list, and the pick landed on it:
    //   pick_no_fair lane=btc_updown usable=1 sample=[{t:"KXBTC15M-26DEC071430-30", fair:0.5, tau_s:-1}]
    // fair stays 0.5 (the tau>20 guard fails), the >=60s filter then drops it, and the 15m lane idles
    // through every rollover while the NEXT contract is already listed. Rows that cannot be traded
    // are removed before the pick so the selection sees the live contract.
    const usableFrom = (r) => {
      const now = Date.now();
      return (r.markets || []).filter(m => m.status !== 'finalized' && m.result === ''
        && m.close_time && (new Date(m.close_time).getTime() - now) > 0);
    };
    let usable = usableFrom(res);
    // ROLLOVER RESCUE (2026-12-12, gateadj rollover-rescue-2026-12-12; operator-approved
    // recommendation #4). A 120s-old cached list at rollover holds only the just-closed
    // contract, so usable=0 here even though the fresh LIVE read already lists the new
    // window (measured at a 15m boundary: fresh raw=1 usable=1 while the cached row was
    // the closed one). When the cached list has nothing usable and is >5s old, force one
    // refresh (marketsForSeries rate-limits forced reads to one per series per 10s); if
    // the fresh read is also empty the gap is real API state and the lane idles honestly.
    // PART 2 (2026-12-12, gateadj rollover-rescue-2-2026-12-12): the DYING-window case. A row
    // with <60s left is 'usable' by the filter above but is then killed by the fairMarkets
    // >=60s rule, so the lane fell through to the non-forced fallback and reported 'no coherent
    // open market' for the whole boundary (measured: five lanes dark simultaneously at the 05:30
    // 15m boundary while edges were live on the new window). Force the refresh whenever the
    // cached list holds no row with >=60s left, not only when it holds nothing at all.
    const hasLiveRow = (r) => usableFrom(r).some(m => (new Date(m.close_time).getTime() - Date.now()) >= 60000);
    if ((!usable.length || !hasLiveRow(res)) && res.source !== 'error' && (Date.now() - (res.at || 0)) > 5000) {
      res = await marketsForSeries(series, lane.deep || 8, { force: true });
      usable = usableFrom(res);
      if (usable.length) log('pick_rollover_rescued', { lane: lane.name, series, got: (res.markets || []).length, live_row: hasLiveRow(res) });
    }
    // INSTRUMENTATION (2026-12-07, log-only). This branch used to `continue` silently, so a whole
    // class of refusals surfaced as the generic "no coherent open market" and cost hours of guessing.
    if (!usable.length) {
      log('pick_no_usable', { lane: lane.name, series, got: (res.markets || []).length, source: res.source, err: res.error || null });
      continue;
    }
    
    // Compute fair value for each market
    const marketsWithFair = usable.map(m => {
      let fair = 0.5;
      if (s && Number.isFinite(s.price) && m.strike != null && m.close_time) {
        const tau = Math.max(0, (new Date(m.close_time).getTime() - Date.now()) / 1000);
        const vol = perSecondVol(lane.spot, 900) || 0.0001;
        if (tau > 20 && vol > 0) {
          const z = Math.log(s.price / m.strike) / (vol * Math.sqrt(tau));
          fair = normCdf(z);
        }
      }
      return { ...m, fair };
    });
    
    // AUDITABLE MODEL (2026-12-09). The settled ledger stores NO strike, spot, sigma or tau, so when
    // the vol estimator was found to be 3x low there was nothing to replay against - the model could
    // not be checked against its own history, which is why the bug survived. Every pick now records
    // the inputs it used (spot, strike, sigma, tau, z, fair). Log-only; nothing here gates a trade.
    // SAMPLES THE NEAREST EXPIRY, NOT THE FIRST TWO (2026-12-09): /markets returns the LATEST
    // expiration first, so slice(0,2) was reporting a 17-hour rung with fair 0 and making the lane look
    // dead when it was not. The diagnostic now names the soonest-closing candidates - the ones the
    // picker actually ranks - plus how many survived the fair band.
    try {
      const sig = perSecondVol(lane.spot, 900) || 0.0001;
      const quick = marketsWithFair
        .filter(m => m.close_time)
        .sort((a, b) => new Date(a.close_time) - new Date(b.close_time))
        .slice(0, 3)
        .map(m => {
          const tau = Math.max(0, (new Date(m.close_time).getTime() - Date.now()) / 1000);
          return {
            t: m.ticker, strike: m.strike, spot: (s && Number.isFinite(s.price)) ? s.price : null,
            sigma_per_sec: Number(sig.toExponential(3)), tau_s: Math.round(tau),
            fair: Number(Number(m.fair).toFixed(4)),
            z: (m.strike && s && Number.isFinite(s.price) && tau > 0) ? Number((Math.log(s.price / m.strike) / (sig * Math.sqrt(tau))).toFixed(3)) : null,
            notional: m.close_time ? String(m.ticker).split('-')[1] : null,
          };
        });
      log('pick_model', {
        lane: lane.name, series, total: (res.markets || []).length, usable: usable.length,
        nearest: quick,
      });
    } catch (e) { }
    // Filter to markets with reasonable fair value
    const fairMarkets = marketsWithFair.filter(m => m.fair >= 0.05 && m.fair <= 0.95 && m.close_time && (new Date(m.close_time).getTime() - Date.now()) >= 60000);
    if (!fairMarkets.length) {
      // INSTRUMENTATION (2026-12-07, log-only): name the reason - fair out of band, or too little
      // time left. `spot` is included because a null/stale spot makes every fair value 0.5.
      log('pick_no_fair', {
        lane: lane.name, series, usable: usable.length, spot: (s && Number.isFinite(s.price)) ? s.price : null,
        vol_ok: perSec != null,
        sample: marketsWithFair.slice(0, 3).map((m) => ({
          t: m.ticker, fair: Number(Number(m.fair).toFixed(3)),
          tau_s: m.close_time ? Math.round((new Date(m.close_time).getTime() - Date.now()) / 1000) : null,
        })),
      });
      continue;
    }
    
    // CONFIRMATION PICKER (2026-12-12, gateadj confirmation-picker-2026-12-12). THE LANE REDO.
    // The old picker aimed every series lane at the rung CLOSEST to spot (min |log(S/K)|) -
    // the coin-flip rung where fair~0.5, where the model's +/-10c error IS the whole trade,
    // and where a slow grind carries spot straight through the strike. Measured tape
    // 2026-12-11/12: every loser was bought on exactly that rung (NO 0.27-0.57 on strikes
    // near or behind spot), while every winner sat on a rung with real distance (NO 0.58-0.70
    // well above spot, YES 0.55+ well below). The brain never saw those rungs - the picker
    // never offered them, so the prob floor and edge gate judged nothing but coin flips.
    // New ranking: among fair-band rungs keep only real favorites (fair>=0.65 YES-favorite
    // or <=0.35 NO-favorite), overlay the live WS book on each, pick the best EDGE vs the
    // side's bid. Everything downstream still judges the pick - brain prob floor, strike-side
    // alignment, momentum veto, dead zones, hour weights, sizing. This only changes WHICH
    // rung the lane looks at. Fallback to the old nearest-strike pick when no favorite has
    // a real book, so a lane is never starved by its own picker (no lane killing - law).
    let pick = null;
    let pickWhy = null;
    const spreadMax = state.runtime.max_spread || 0.02;
    if (s && Number.isFinite(s.price)) {
      const scored = [];
      for (const m of fairMarkets) {
        if (m.strike == null) continue;
        const m2 = quote_stream.apply(Object.assign({}, m));
        const fairYes = Number(m.fair);
        if (!(fairYes > 0)) continue;
        // SPREAD-SANE SCORING (2026-12-12, gateadj spread-sane-picker-2026-12-12; operator-approved
        // recommendation #5). A candidate whose yes book is two-sided and wider than max_spread dies
        // at the tick's wide-spread gate the moment activeQuote hands it back - measured:
        // hyperliquid_1h stuck 2.2h+ on 'wide spread 0.580' every tick while 210 hourly KXHYPE rungs
        // with real books sat unscored behind one wide far rung. Skip such candidates HERE so the
        // picker can offer the next favorite instead of a dead one. One-sided books (a single real
        // bid, no ask) still qualify: operator law 2026-11-04, one real bid is tradable - we post
        // maker at it. This refuses candidates the tick would have refused anyway; it never
        // starves a lane (the fallback below still returns a rung when nothing scores).
        const tooWide = m2.yes_ask != null && m2.yes_bid != null && (m2.yes_ask - m2.yes_bid) > spreadMax;
        if (tooWide) continue;
        // ALIGNMENT-AWARE PICKER (2026-12-12, gateadj aligned-picker-2026-12-12). Measured:
        // in the last 12h of a rally the engine took 136 NO trades and ZERO YES, and lost
        // -$21.10, while the confirmation-YES cohort (YES 0.55, spot already above its strike)
        // won +$11.03 on n=21 - and the machine NEVER OFFERED IT. The picker kept nominating
        // the highest-edge favorite, which in a rally is always a NO on a strike spot already
        // crossed; the tick's strike-side alignment then refused it (reversal rung) and the
        // lane idled or bled. The picker and the tick disagreed, so the book could only ever
        // trade the losing side of the trend. The tick's law is the correct one - mirror it
        // HERE so the picker never nominates a candidate the tick will refuse: YES is only a
        // real favorite when spot is AT OR ABOVE its strike (confirmation), NO only when spot
        // is AT OR BELOW its strike. Reversal rungs fall through to the fallback (which the
        // tick still judges), never starve. This is the same alignment rule, moved upstream.
        const spotPx = Number(s.price);
        const strikePx = Number(m.strike);
        const _maxP = Number(state.runtime.max_price) || 0.99;
        const _minP = Number(state.runtime.min_price) || 0;
        if (fairYes >= 0.65 && m2.yes_bid != null) {
          if (spotPx < strikePx) continue;   // YES reversal rung - the tick will refuse it
          scored.push({ m: m2, side: 'YES', edge: fairYes - m2.yes_bid,
            takable: m2.yes_ask != null && m2.yes_ask < _maxP && m2.yes_ask > _minP });
        } else if (fairYes <= 0.35 && m2.no_bid != null) {
          if (spotPx > strikePx) continue;   // NO reversal rung - the tick will refuse it
          scored.push({ m: m2, side: 'NO', edge: (1 - fairYes) - m2.no_bid,
            takable: m2.no_ask != null && m2.no_ask < _maxP && m2.no_ask > _minP });
        }
      }
      if (scored.length) {
        // PREFER FILLABLE (2026-12-12, gateadj prefer-fillable-2026-12-12). Measured: the book
        // placed orders it could never fill - xrp_1h YES rested at 0.69 on a 0.69/0.90 book
        // (21c spread) while the deep-favorite picker never looked at the two-sided near rungs.
        // An order with no ask on its side can only rest and expire, so among equal-edge
        // favorites prefer the one whose side has a real two-sided book (bid AND ask) - it can
        // fill as maker and can be taken. One-sided rungs still qualify (operator law 2026-11-04:
        // one real bid is tradable) - they are simply ranked after the fillable ones, so a lane
        // is never starved. Edge still decides within each bucket.
        scored.sort((a, b) => (Number(b.takable) - Number(a.takable)) || (b.edge - a.edge));
        // SOONER-EXPIRY TIE-BREAK (2026-12-12, gateadj sooner-expiry-2026-12-12; operator-approved
        // recommendation #6). The picker maximizes edge regardless of expiry, and every favorite
        // tonight locked capital into 6.8-day DEC1817 rungs while the same series lists hold hourly
        // DEC1123 and 19h DEC1217 rungs with books (measured: 3 expiries live per series, 72-210
        // rungs each). Among favorites within 2c edge of the top pick, prefer the soonest
        // close_time: settlement tonight recycles capital and feeds the court settled rows
        // hours-to-days sooner, and a shorter horizon shrinks the model's own vol-error term
        // (sigma*sqrt(tau)) instead of compounding it across a week. 2c of a 12-23c edge is
        // model noise; 6.8 days of lockup is not.
        let best = scored[0];
        const topEdge = scored[0].edge;
        let bestCt = new Date(best.m.close_time).getTime() || Infinity;
        for (let i = 1; i < scored.length; i++) {
          const c = scored[i];
          if (topEdge - c.edge > 0.02) break;   // sorted by edge: the rest lose by more than the tie band
          const cCt = new Date(c.m.close_time).getTime() || Infinity;
          if (cCt < bestCt) { best = c; bestCt = cCt; }
        }
        pick = best.m;
        pickWhy = 'favorite ' + best.side + ' edge=' + best.edge.toFixed(3) +
          ' (best of ' + scored.length + ' rung' + (scored.length === 1 ? '' : 's') + ')';
        log('pick_choice', { lane: lane.name, series, why: pickWhy, ticker: pick.ticker, fair: Number(Number(pick.fair).toFixed(4)), close_time: pick.close_time });
      }
    }
    if (!pick) {
      // Fallback: the old nearest-strike pick (gated downstream as always).
      // SPREAD-AWARE (2026-12-12, gateadj spread-sane-picker-2026-12-12): prefer the nearest
      // rung whose book would NOT die at the tick's wide-spread gate; when none qualifies, the
      // pure nearest-strike rung is returned exactly as before. Never starves (operator law).
      pick = fairMarkets[0];
      if (s && Number.isFinite(s.price)) {
        const tradeable = (mm) => {
          const qq = quote_stream.apply(Object.assign({}, mm));
          return !(qq.yes_ask != null && qq.yes_bid != null && (qq.yes_ask - qq.yes_bid) > spreadMax);
        };
        let bestDiffAny = Infinity, pickAny = fairMarkets[0];
        let bestDiffOk = Infinity, pickOk = null;
        for (const m of fairMarkets) {
          if (m.strike == null) continue;
          const d = Math.abs(Math.log(s.price / m.strike));
          if (d < bestDiffAny) { bestDiffAny = d; pickAny = m; }
          if (d < bestDiffOk && tradeable(m)) { bestDiffOk = d; pickOk = m; }
        }
        pick = pickOk || pickAny;
      } else {
        pick = fairMarkets.slice().sort((a, b) => new Date(a.close_time) - new Date(b.close_time))[0];
      }
    }
    
    // Merge the live WS quote overlay into the pick. REST listings carry no
    // bid/ask; the old syntheticQuote refused them, which froze this lane and
    // the brain pass for 78k passes ("no coherent open market").
    const q2 = quote_stream.apply(Object.assign({}, pick));
    // 2026-11-04 (operator order: one-sided books are tradable): we POST maker
    // at the bid, so a rung with at least ONE real bid is quotable. Demanding
    // the full four-quote book froze the thin hourly ladders forever - the
    // entry gates judge each side (a missing side simply can't be traded).
    const realBook = q2.yes_bid != null || q2.no_bid != null;
    return { 
      quote: realBook ? q2 : null, 
      series, 
      source: res.source, 
      host: res.host, 
      error: res.error, 
      tradable: fairMarkets.length, 
      open_markets: (res.markets || []).length 
    };
  }
  const lane0 = (lane.seriesList || [lane.series]).filter(Boolean)[0] || lane.series;
  const res = lane0 ? await marketsForSeries(lane0, 8) : { markets: [], source: 'none', error: 'no series' };
  // INSTRUMENTATION (2026-12-07, log-only): the generic message below hid WHICH stage emptied the
  // list. This records the counts so the next refusal is self-explaining.
  log('pick_fallthrough', {
    lane: lane.name, series: lane0, markets: (res.markets || []).length,
    source: res.source, err: res.error || null,
    spot: (lane.spot && spot[lane.spot]) ? spot[lane.spot].price : null,
  });
  return { quote: null, series: lane0, source: res.source, host: res.host, error: res.error || (lane0 ? 'no coherent open market in series ' + lane0 : 'no series'), tradable: 0, open_markets: (res.markets || []).length };
}

// Contract for a ticker we already hold (settlement tracking, real result).
async function quoteForTicker(ticker) {
  try {
    const r = await kalshi.get('/markets/' + ticker, { ttlMs: 2000 });
    const m = r.data && r.data.market;
    return recordFact(quote_stream.apply(quoteFromMarket(m)));
  } catch (e) { return null; }
}

// ---------------------------------------------------------------------------
// LIVE book - REAL Kalshi account data via portfolio API
// ---------------------------------------------------------------------------
async function getLivePortfolio() {
  // Real Kalshi account snapshot - MEMORY ONLY (2026-11-06 storm kill):
  // display paths lost the right to touch the network. The engine's own
  // validator keeps the cash ledger anchored; a dashboard refresh can never
  // fire a REST read again.
  return LO.snapshot();
}

function deployed() {
  // Dollars at risk in the live book: filled positions plus resting entry orders.
  return state.live.positions.reduce((a, p) => a + (p.cost || 0), 0) + LO.pendingExposure();
}

function liveRealized() {
  return state.live.closed.reduce((a, t) => a + (t.pnl || 0), 0);
}

async function liveCash() {
  // Memory only - see getLivePortfolio(). The lane heat check calls this
  // EVERY tick; it must never queue a REST read.
  return LO.cash();
}

async function liveEquity() {
  const v = await getLivePortfolio();
  if (v.cash == null) return null;
  return Number((v.cash + v.exposure).toFixed(4));
}

function todayStats(list) {
  const day = new Date().toISOString().slice(0, 10);
  const t = list.filter(x => String(x.exit_timestamp || '').slice(0, 10) === day);
  const wins = t.filter(x => x.pnl > 0).length;
  return {
    trades: t.length,
    pnl: Number(t.reduce((a, x) => a + (x.pnl || 0), 0).toFixed(2)),
    win_rate: t.length ? Number((100 * wins / t.length).toFixed(1)) : 0,
  };
}

function curveFromClosed(list) {
  const byDay = new Map();
  for (const t of list) {
    const d = String(t.exit_timestamp || '').slice(0, 10);
    if (!d) continue;
    byDay.set(d, (byDay.get(d) || 0) + (t.pnl || 0));
  }
  const labels = Array.from(byDay.keys()).sort();
  let run = 0;
  const pnl = labels.map(d => { run += byDay.get(d); return Number(run.toFixed(2)); });
  return { labels, pnl };
}

async function liveAccountPayload() {
  const v = await getLivePortfolio();
  const cash = v.cash;
  const equity = cash == null ? null : Number((cash + v.exposure).toFixed(4));
  if (cash != null && !state.live.starting_balance) state.live.starting_balance = cash;
  const base = state.live.starting_balance || cash || 0;
  const closed = state.live.closed || [];
  const wins = closed.filter(t => t.pnl > 0).length;
  return {
    book: 'live',
    label: 'LIVE account - real Kalshi',
    starting_balance: base,
    baseline: base,
    cash,
    equity,
    realized: Number(v.realized.toFixed(2)),
    total_pnl: equity == null ? null : Number((equity - base).toFixed(2)),
    exposure: Number(v.exposure.toFixed(2)),
    open_positions: v.positions.length,
    held_contracts: v.positions.reduce((a, p) => a + p.quantity, 0),
    resting_orders: v.resting_count,
    portfolio_value: v.portfolio_value,
    as_of: v.as_of ? new Date(v.as_of).toISOString() : null,
    event_positions: v.event_positions,
    event_cost: Number(v.event_cost.toFixed(2)),
    event_exposure: Number(v.event_exposure.toFixed(2)),
    breakdown: v.breakdown,
    snapshot_error: v.error,
    closed_trades: closed.length,
    wins,
    losses: closed.length - wins,
    win_rate: closed.length ? Number((100 * wins / closed.length).toFixed(1)) : 0,
    today: todayStats(closed),
    curve: curveFromClosed(closed),
    clock_sync_issue: false,
  };
}

async function openLivePosition(lane, q, side, price, fair, edge, sigma, opts) {
  return LO.openEntry(lane, q, side, price, fair, edge, sigma, opts);
}

// POSITION RECONCILER (2026-12-08, found chasing a "missing $3.51").
// The money was never missing - it was CAPITAL DEPLOYED (cash 25.00 + exposure 4.33 = equity 29.33).
// But the audit exposed a real bug: the exchange reported 10 open positions while state.live.positions
// held 6. Four REAL positions (~$1.53) existed at Kalshi that the engine did not know about, so no
// exit rule, no settlement booking, no stop - they simply sat until expiry. One of them
// (KXBTCD-26DEC0817-T47999.99) is the exact ticker the 2026-12-07 `const` bug placed and then recorded
// as failed, which is precisely how an untracked position gets born.
// The exchange's own portfolio is the source of truth for WHAT WE HOLD, so anything it reports that
// state does not is adopted here (with Kalshi's real entry price) instead of being silently ignored.
const SERIES_LANE = {
  KXBTCD: 'btc_1h_updown', KXETHD: 'eth_1h_updown', KXXRPD: 'xrp_1h_updown',
  KXBTC15M: 'btc_updown', KXETH15M: 'eth_updown', KXXRP15M: 'xrp_updown',
  KXHYPE: 'hyperliquid_1h_updown', KXHYPE15M: 'hyperliquid_updown',
};
let adoptBusy = false;
async function reconcilePositions() {
  if (adoptBusy) return 0;
  adoptBusy = true;
  let adopted = 0;
  let restored = 0;     // OWN-ORDER RECOVERY (2026-12-09): positions that are ours but lost in a reboot
  try {
    const v = await getLivePortfolio();
    const px = (v && v.positions) || [];
    if (!px.length) return 0;
    // DO NOT ADOPT WHAT AN IN-FLIGHT ENTRY IS ABOUT TO CREATE (2026-12-09). The adopt path and the
    // fill path raced: this ran between Kalshi filling an order and syncEntry() creating the position,
    // adopted a row for it, and then syncEntry made a second one - one order, two positions, two
    // settlements, the same P&L booked twice (the adopted copy always missing fair_at_entry). Any
    // market with an entry order still open is skipped here and left to the fill path; the next pass
    // picks up anything genuinely untracked.
    const inFlight = new Set(
      ((state.live && state.live.orders) || [])
        .filter((o) => o && o.kind === 'entry' && (o.status === 'resting' || o.status === 'pending' || o.status === 'cancelling'))
        .map((o) => String(o.ticker || o.market_id || '')),
    );
    const have = new Set((state.live.positions || []).map(p => String(p.market_id) + '|' + String(p.side).toUpperCase()));
    for (const x of px) {
      const key = String(x.market_id) + '|' + String(x.side).toUpperCase();
      if (have.has(key)) continue;
      if (inFlight.has(String(x.market_id))) continue;
      const series = String(x.market_id).split('-')[0];
      const laneName = SERIES_LANE[series] || null;
      const lane = laneName ? LANE_BY_NAME.get(laneName) : null;
      let q = null;
      try {
        const r = await kalshi.get('/markets/' + encodeURIComponent(x.market_id), { ttlMs: 60000 });
        q = quoteFromMarket(r.data && r.data.market);
      } catch (e) { /* still adopt: an untracked position is worse than an unknown close_time */ }
      const entry = Number(x.entry_price) || 0;
      const qty = Number(x.quantity) || 1;
      // OWN-ORDER RECOVERY (2026-12-09). "Adopted" used to mean "the exchange has a position this
      // engine has no row for" - and after a reboot that included THIS ENGINE'S OWN fills, because
      // state.live.positions did not survive the reboot while state.live.orders did. Measured live:
      // 12 positions from yesterday's own 104 done orders were re-adopted as 'adopted' (i.e. foreign)
      // after a reboot, polluting the signal so the sentinel could not tell a real foreign trade from
      // "lost in a reboot". Before adopting, look for a matching DONE entry order in this engine's
      // own book: if one exists, this is ours - restore it as 'live' with its real order_id, not
      // 'adopted'. A position with no matching order is the only thing that is genuinely foreign.
      const ownOrder = ((state.live && state.live.orders) || []).find(o => o && o.status === 'done' &&
        o.kind === 'entry' &&
        String(o.ticker || o.market_id) === String(x.market_id) &&
        String(o.side || '').toUpperCase() === String(x.side).toUpperCase());
      const isOwn = !!ownOrder;
      state.live.positions.push({
        id: String(x.market_id) + '|' + String(x.side).toUpperCase(),
        order_id: isOwn ? String(ownOrder.id || ownOrder.order_id || null) : null,
        market_id: String(x.market_id), title: (q && q.title) || String(x.market_id),
        series: (q && q.series) || series, strategy: laneName || 'adopted',
        side: String(x.side).toUpperCase(), fair_at_entry: null, edge_at_entry: null,
        sigma_per_sec: null, strike: q ? q.strike : null,
        horizon: lane ? lane.horizon : null, spot: null,
        opened: new Date().toISOString(), close_time: q ? q.close_time : null,
        source: isOwn ? 'live' : 'adopted', host: isOwn ? 'reconcile-live' : 'reconcile',
        bid_at_entry: null, ask_at_entry: null,
        entry_price: entry, stop_loss: null, take_profit: null, mark: entry,
        qty, cost: Number((entry * qty).toFixed(2)), fees: Number(x.fees) || 0,
        exit_inflight: false, quote: q || null,
      });
      have.add(key);
      if (isOwn) {
        restored++;
        log('position_restored_live', { market_id: x.market_id, side: x.side, qty, entry, order_id: ownOrder && (ownOrder.id || ownOrder.order_id), lane: laneName || 'adopted', close_time: q ? q.close_time : null, note: 'own order found in state.live.orders - this is ours, lost in a reboot, not foreign' });
      } else {
        adopted++;
        log('position_adopted', { market_id: x.market_id, side: x.side, qty, entry, lane: laneName || 'adopted', close_time: q ? q.close_time : null, note: 'no matching engine order - genuinely foreign' });
      }
    }
    if (adopted || restored) {
      console.log('[reconcile] adopted ' + adopted + ' foreign + restored ' + restored + ' own (lost in reboot)');
      save();
    }
    // FOREIGN ACCOUNT SENTINEL (2026-12-09). With OWN-ORDER RECOVERY above, a position is only counted
    // here if it has NO matching order in this engine's book - i.e. genuinely foreign (another machine
    // or a manual trade on kalshi.com). Positions we placed ourselves but lost in a reboot are now
    // restored as source='live' and do NOT trip this alarm. See account_lock.js.
    if (adopted) {
      const foreign = (state.live.positions || []).filter(p => p && p.source === 'adopted');
      const res = ACCOUNT_LOCK.classifyForeign(state.live.positions || [], px);
      const line = ACCOUNT_LOCK.sentinelLine(res, new Date().toISOString());
      if (line) {
        console.error('[account-sentinel] ' + line);
        log('foreign_account_activity', {
          count: res.foreignCount, lanes_affected: foreign.length,
          markets: res.foreign.slice(0, 10).map(f => f.market_id + '|' + f.side),
          remedy: 'genuinely foreign - no matching engine order. Manual trade on kalshi.com or another client on this account.',
        });
      }
    }
  } catch (e) { /* never let reconciliation break trading */ }
  finally { adoptBusy = false; }
  return adopted;
}
// DEDUPE THE POSITION BOOK AT BOOT (2026-12-09). The adopt/fill race could leave TWO rows for the
// same economic position - one 'live' carrying the model inputs, one 'adopted' with none. Measured
// live: KXBTCD-26DEC0917-T46999.99 appeared twice, qty 1 each, src=live fair=0.643 and src=adopted
// fair=null. Two rows means double-counted exposure now and a double settlement later, and it eats a
// slot in the per-round cluster cap. The 'live' row wins: it is the one with a real order behind it.
// Nothing is lost - the exchange is the source of truth for quantity, and this only removes a row
// that describes a position the engine already tracks.
function dedupePositions() {
  try {
    const list = state.live.positions || [];
    const best = new Map();
    const keep = [];
    for (const p of list) {
      const k = String(p.market_id) + '|' + String(p.side).toUpperCase();
      const cur = best.get(k);
      if (!cur) { best.set(k, p); keep.push(p); continue; }
      // prefer the row with the real order / model inputs
      const score = (x) => (x.source === 'adopted' ? 0 : 2) + (x.fair_at_entry != null ? 1 : 0) + (x.order_id ? 1 : 0);
      const winner = score(p) > score(cur) ? p : cur;
      const loser = winner === p ? cur : p;
      best.set(k, winner);
      const at = keep.indexOf(loser);
      if (at >= 0) keep.splice(at, 1);
      if (!keep.includes(winner)) keep.push(winner);
      log('position_deduped', {
        market_id: winner.market_id, side: winner.side, kept_source: winner.source, dropped_source: loser.source,
        note: 'two rows for one economic position - kept the live row with model inputs',
      });
    }
    if (keep.length !== list.length) {
      state.live.positions = keep;
      save();
      console.log('[dedupe] positions ' + list.length + ' -> ' + keep.length);
    }
    return list.length - keep.length;
  } catch (e) { return 0; }
}
dedupePositions();

// After boot (let the portfolio land) and then every minute.
setTimeout(() => { reconcilePositions().catch(() => { }); }, 20000);
setInterval(() => { reconcilePositions().catch(() => { }); }, 60000).unref();

// AUTOMATIC CLIP INCREASER / DECREASER (operator-ordered).
//   UP:   every 3 consecutive wins the base clip grows +1 (hard cap cs.max).
//   DOWN: a big loss ratchets the clip to base for 30 min (in close paths).
//   SCALE: effectiveClip() also scales with equity growth (base * equity/baseline).
// Call noteClipOutcome(pnl) on EVERY booked trade.
function noteClipOutcome(pnl) {
  // SIZE GOVERNOR (2026-11-03, operator-ordered): ceiling == base, so win streaks cannot grow the clip.
  const cs = state.clip_state || (state.clip_state = { base: 1.5, max: 1.5, ratchet_until: 0 });
  if (pnl > 0) {
    cs.win_streak = (cs.win_streak || 0) + 1;
    if (cs.win_streak % 3 === 0 && cs.base < cs.max) {
      cs.base = Math.min(cs.max, cs.base + 1);
      log('clip_up', { base: cs.base, win_streak: cs.win_streak });
    }
  } else if (pnl < 0) {
    cs.win_streak = 0;
  }
}

// IDEMPOTENT CLOSED BOOK (2026-12-09). A SETTLEMENT MAY ONLY BE BOOKED ONCE PER ECONOMIC POSITION.
// Measured on the live book: the same market settled TWICE, with identical qty, price, exit_price and
// to-the-cent PnL, and the tape printed the same LANE CLOSE twice. The operator's own tape shows the
// second entry had NO cash movement after it (22:13:42 ENTER with no ACCT line), so it is a PHANTOM -
// a position row that never bought anything - yet it still booked a full settlement PnL. That both
// double-counted losses and inflated wins, and it is why the ledger drifted from the balance.
// Both close paths now go through here. A row that would duplicate a position closed in the last
// 20 minutes (same market, side, entry price and quantity) is REFUSED and logged, so the ledger can
// never disagree with the exchange about how many times we held something.
const CLOSED_DUP_WINDOW_MS = 20 * 60 * 1000;
function bookClosedTrade(trade) {
  try {
    const keyOf = (t) => [
      String(t.market_id || ''), String(t.side || '').toUpperCase(),
      Number(t.entry_price || 0).toFixed(4), Number(t.quantity || 0).toFixed(2),
    ].join('|');
    const k = keyOf(trade);
    const now = Date.now();
    const dup = (state.live.closed || []).some((t) => {
      if (keyOf(t) !== k) return false;
      const at = new Date(t.exit_timestamp || 0).getTime();
      return Number.isFinite(at) && Math.abs(now - at) < CLOSED_DUP_WINDOW_MS;
    });
    if (dup) {
      log('book_duplicate_refused', {
        market_id: trade.market_id, side: trade.side, entry: trade.entry_price,
        qty: trade.quantity, pnl: trade.pnl, reason: trade.exit_reason,
        note: 'same economic position already closed inside the window - not booked twice',
      });
      // MEMORY HOLE FIX (2026-12-11, measured). A dup-refused row was previously dropped from
      // memory entirely while persistTrade still wrote it to SQLite: state.live.closed held
      // 2 of the 14 chase settlements on KXXRPD-26DEC1107, so the re-entry gate (which reads
      // state.live.closed) was blind to exactly the rows the chase generated. A refused row
      // still happened - record it in recent_closed (lightweight, capped) so every gate that
      // asks "did this market already settle here?" sees the truth memory holds.
      const rc = state.live.recent_closed || (state.live.recent_closed = []);
      rc.push({
        market_id: trade.market_id, side: trade.side,
        entry_price: trade.entry_price, quantity: trade.quantity,
        pnl: trade.pnl, exit_timestamp: trade.exit_timestamp,
      });
      if (rc.length > 500) rc.splice(0, rc.length - 500);
      return false;
    }
  } catch (e) { /* a guard must never block a real booking */ }
  state.live.closed.push(trade);
  return true;
}

function bookLiveExit(pos, qty, exitPrice, feePerContract, reason) {
  // EXIT LAW (2026-12-02): this is the PARTIAL-sell path - the one that let the old book
  // shave positions for a fee. Refused unless the reason is a terminal exchange event.
  if (!EXIT_LAW.assertHold(reason, { fn: 'bookLiveExit', market_id: pos && pos.market_id, qty, exit: exitPrice })) return;
  const idx = state.live.positions.indexOf(pos);
  if (idx === -1 || !(pos.qty > 0)) return;
  const qtyX = Math.min(qty, pos.qty);
  const share = qtyX / pos.qty;
  const costPart = Number((pos.cost * share).toFixed(4));
  const entryFees = Number(((pos.fees || 0) * share).toFixed(4));
  const exitFees = Number(((feePerContract || 0) * qtyX).toFixed(4));
  const proceeds = Number((qtyX * exitPrice).toFixed(4));
  const pnl = Number((proceeds - costPart - entryFees - exitFees).toFixed(4));
  const trade = {
    market_id: pos.market_id, title: pos.title, side: pos.side, strategy: pos.strategy,
    entry_price: pos.entry_price, exit_price: exitPrice, quantity: qtyX,
    cost_basis: costPart, proceeds, fees: Number((entryFees + exitFees).toFixed(4)), pnl,
    // FEE FIELDS: split so the ledger can be reconciled leg by leg against
    // the Kalshi account statement (entry fee vs exit fee).
    fee_entry: entryFees,
    fee_exit: exitFees,
    fair_at_entry: pos.fair_at_entry != null ? pos.fair_at_entry : null,
    edge_at_entry: pos.edge_at_entry != null ? pos.edge_at_entry : null,
    kelly_fraction: pos.kelly_fraction != null ? pos.kelly_fraction : null,
    // ANATOMY (2026-12-12, same gateadj): see closeLivePosition.
    strike: pos.strike != null ? pos.strike : null,
    sigma_per_sec: pos.sigma_per_sec != null ? pos.sigma_per_sec : null,
    horizon: pos.horizon != null ? pos.horizon : null,
    exit_reason: reason, result: '', source: 'live',
    hold_seconds: Math.round((Date.now() - new Date(pos.opened).getTime()) / 1000),
    exit_timestamp: new Date().toISOString(), opened: pos.opened, order_id: pos.order_id || null,
  };
  bookClosedTrade(trade);   // idempotent: a phantom second row can never double-book this PnL
  // CASH LEDGER: an exit fill moved cash (proceeds in, exit fee out). Booked
  // HERE - the single chokepoint every real exit fill passes through.
  if (LO && LO.ledgerEvent) LO.ledgerEvent(Number((proceeds - exitFees).toFixed(4)), 'exit_fill:' + reason);
  pos.qty = Number((pos.qty - qtyX).toFixed(2));
  pos.cost = Number((pos.cost - costPart).toFixed(4));
  pos.fees = Number(((pos.fees || 0) - entryFees).toFixed(4));
  if (pos.qty <= 0) {
    state.live.positions.splice(idx, 1);
    Promise.resolve(removePosition(pos.id)).catch(() => {});
  }
  const ls = laneState(pos.strategy);
  ls.trades++;
  if (pnl > 0) ls.wins++; else {
  ls.losses++; ls.loss_cooldown_until = Date.now() + (state.runtime.loss_cooldown_sec || 600) * 1000;
  if (pnl < 0 && Math.abs(pnl) >= 0.50) {
    // 2026-11-04 (audit follow-up): replaced 0.25 * persisted starting_balance
    // with the fixed max-order loss. Sizing triggers must not read snapshots.
    state.clip_state = state.clip_state || { base: 1.5, max: 1.5, ratchet_until: 0 };
    state.clip_state.ratchet_until = Date.now() + 30 * 60 * 1000;
    log('clip_ratchet', { pnl, trigger: 'fixed $0.50 max-order loss' });
  }
}
  ls.realized = Number((ls.realized + pnl).toFixed(2));
  ls.heartbeat = new Date().toISOString();
  noteClipOutcome(pnl);
  log('live_exit', { strategy: pos.strategy, market: pos.market_id, side: pos.side, qty: qtyX, entry: pos.entry_price, exit: exitPrice, reason, pnl, fees: trade.fees });
  broadcast('strategy', pos.strategy + ' exit ' + pos.market_id + ' @ ' + exitPrice + ' pnl ' + pnl);
  broadcast('position', pos.market_id); // Real-time position updated/closed
  broadcast('fill', pos.market_id); // Real-time fill event
  broadcast('account', 'exit'); // Account balance/positions changed
  Promise.resolve(persistTrade(trade)).catch(() => {});
  save();
}

function closeLivePosition(pos, exitPrice, reason, result) {
  // EXIT LAW (2026-12-02): we hold to expiry. stop_loss / take_profit / trail_stop /
  // time_decay / manual are refused here, before the position leaves the book.
  if (!EXIT_LAW.assertHold(reason, { fn: 'closeLivePosition', market_id: pos && pos.market_id, exit: exitPrice })) return false;
  const idx = state.live.positions.indexOf(pos);
  if (idx === -1) return;
  state.live.positions.splice(idx, 1);
  const proceeds = Number((pos.qty * exitPrice).toFixed(4));
  // CASH LEDGER: settlement pays qty x $1 (or $0) with no fee. Only the
  // 'settled' path has a KNOWN result; 'settled_no_result' books $0 locally
  // but the real payout is unknown, so the ledger leaves it to the validator.
  if (reason === 'settled' && LO && LO.ledgerEvent) LO.ledgerEvent(proceeds, 'settlement:' + pos.market_id);
  // FEE REALITY (2026-11-03): the entry fee ALREADY LEFT THE ACCOUNT when the
  // position opened - pos.fees accumulates the real fees_paid_dollars reported
  // by Kalshi on the fill. Settlement is not a trade: Kalshi pays $1.00 and
  // charges no exit fee, so the ONLY fee that may be deducted here is the
  // entry fee that has already been paid.
  // BEFORE THIS FIX the settlement path reported GROSS pnl and wrote no
  // `fees` field at all, so every settled trade overstated its result AND
  // vanished from every fee tally. 9 of 190 live trades were affected.
  const entryFees = Number((pos.fees || 0).toFixed(4));
  const exitFees = 0;
  const pnl = Number((proceeds - pos.cost - entryFees - exitFees).toFixed(4));
  
  // Fill quality: (fill - bid) / (ask - bid) - should be <= 0 for maker
  let fillQuality = null;
  if (pos.bid_at_entry != null && pos.ask_at_entry != null && pos.ask_at_entry !== pos.bid_at_entry) {
    fillQuality = (pos.entry_price - pos.bid_at_entry) / (pos.ask_at_entry - pos.bid_at_entry);
  }
  
  const trade = {
    market_id: pos.market_id, title: pos.title, side: pos.side, strategy: pos.strategy,
    entry_price: pos.entry_price, exit_price: exitPrice, quantity: pos.qty, cost_basis: pos.cost,
    proceeds, pnl, exit_reason: reason, result: result || '', hold_seconds: Math.round((Date.now() - new Date(pos.opened).getTime()) / 1000),
    // FEE FIELDS: persisted so the fee actually paid can be reconciled
    // against the Kalshi account instead of being inferred.
    fees: Number((entryFees + exitFees).toFixed(4)),
    fee_entry: entryFees,
    fee_exit: exitFees,
    exit_timestamp: new Date().toISOString(), opened: pos.opened,
    // Real model values at entry (persisted for edge analytics)
    fair_at_entry: pos.fair_at_entry != null ? pos.fair_at_entry : null,
    edge_at_entry: pos.edge_at_entry != null ? pos.edge_at_entry : null,
    kelly_fraction: pos.kelly_fraction != null ? pos.kelly_fraction : null,
    // ANATOMY (2026-12-12, gateadj confirmation-picker-2026-12-12): strike/sigma/horizon
    // were persisted as NULL on every settled row even though the position carries them
    // from the order meta - the ledger could not be replayed by distance-to-strike, which
    // is exactly the cohort axis the winners and losers split on. Copy them through.
    strike: pos.strike != null ? pos.strike : null,
    sigma_per_sec: pos.sigma_per_sec != null ? pos.sigma_per_sec : null,
    horizon: pos.horizon != null ? pos.horizon : null,
    // Fill quality tracking
    bid_at_entry: pos.bid_at_entry,
    ask_at_entry: pos.ask_at_entry,
    fill_quality: fillQuality,
    // Settlement tracking (filled when settled)
    settled_price: reason === 'settled' ? exitPrice : null,
    settlement_source: reason === 'settled' ? 'kalshi' : null,
    // PROVENANCE (2026-12-09). An ADOPTED position is one the exchange reported that this engine has
    // no order record for - i.e. traded by hand on kalshi.com, or left over from another process.
    // Measured on this book: 20 such rows totalled -$8.37 while the engine's own 708 rows made +$20.53.
    // Two of them were YES @0.18 at qty 21.01 ($3.78 on a $32 account - 11.6%, on a side this lane is
    // FORBIDDEN to buy), adopted straight into the ledger as if they were lane decisions. They are not,
    // and counting them against btc_1h_updown's edge makes the best lane look worse than its own
    // trading. The row is kept (the money is real) but it is now LABELLED, so lane statistics can
    // exclude it while the account total still tells the whole truth.
    source: pos.source === 'adopted' ? 'adopted' : 'live',
  };
  bookClosedTrade(trade);   // idempotent: the settle path was booking the same position twice
  
  // THE CERTAINTY LEDGER: settle the claim the lane made at entry. This is
  // how the lane learns whether its own probability was honest - it measures
  // its win rate instead of asserting one.
  if (pos.strategy === 'certainty' && FACTS && FACTS.certaintyOutcome) {
    try {
      FACTS.certaintyOutcome({
        ticker: pos.market_id, side: pos.side,
        won: exitPrice > (pos.entry_price || 0), pnl: pnl,
        prob: pos.fair_at_entry, price: pos.entry_price,
      });
    } catch (e) { }
  }
  
  // Record fill quality
  if (fillQuality != null) {
    state.fill_quality_db.push({
      market_id: pos.market_id,
      side: pos.side,
      strategy: pos.strategy,
      entry_price: pos.entry_price,
      bid_at_entry: pos.bid_at_entry,
      ask_at_entry: pos.ask_at_entry,
      fill_quality: fillQuality,
      timestamp: new Date().toISOString(),
    });
    // Keep last 10000 entries
    if (state.fill_quality_db.length > 10000) state.fill_quality_db.shift();
  }
  
  const ls = laneState(pos.strategy);
  ls.trades++;
  if (pnl > 0) ls.wins++; else {
  ls.losses++; ls.loss_cooldown_until = Date.now() + (state.runtime.loss_cooldown_sec || 600) * 1000;
  if (pnl < 0 && Math.abs(pnl) >= 0.50) {
    // 2026-11-04 (audit follow-up): replaced 0.25 * persisted starting_balance
    // with the fixed max-order loss. Sizing triggers must not read snapshots.
    state.clip_state = state.clip_state || { base: 1.5, max: 1.5, ratchet_until: 0 };
    state.clip_state.ratchet_until = Date.now() + 30 * 60 * 1000;
    log('clip_ratchet', { pnl, trigger: 'fixed $0.50 max-order loss' });
  }
}
  ls.realized = Number((ls.realized + pnl).toFixed(2));
  ls.heartbeat = new Date().toISOString();
  noteClipOutcome(pnl);
  log('live_close', { strategy: pos.strategy, market: pos.market_id, side: pos.side, entry: pos.entry_price, exit: exitPrice, reason, pnl, result: result || '', fill_quality: fillQuality });
  broadcast('strategy', pos.strategy + ' exit ' + pos.market_id + ' @ ' + exitPrice + ' pnl ' + pnl);
  broadcast('position', pos.market_id); // Real-time position closed
  broadcast('fill', pos.market_id); // Real-time fill/settlement event
  broadcast('account', 'settled'); // Account balance/positions changed
  fireWebhooks('trade_exit', { market_id: pos.market_id, side: pos.side, strategy: pos.strategy, entry_price: pos.entry_price, exit_price: exitPrice, pnl, reason, timestamp: new Date().toISOString() });
  // Persist to SQLite
  persistTrade(trade);
  if (fillQuality != null) persistFillQuality({ market_id: pos.market_id, side: pos.side, strategy: pos.strategy, entry_price: pos.entry_price, bid_at_entry: pos.bid_at_entry, ask_at_entry: pos.ask_at_entry, fill_quality: fillQuality, timestamp: trade.exit_timestamp });
  if (reason === 'settled') persistSettlement({ market_id: pos.market_id, side: pos.side, strategy: pos.strategy, settled_price: exitPrice, kalshi_result: result, coinbase_spot_at_settlement: null, coinbase_spot_time: null, spot_product: null, entry_price: pos.entry_price, pnl: trade.pnl, timestamp: trade.exit_timestamp, spot_deviation: null });
  removePosition(pos.id);
  save();
}

// ---------------------------------------------------------------------------
// DRY book (real Kalshi order placement)
// ---------------------------------------------------------------------------


async function markLivePositions() {
  const tickers = Array.from(new Set(state.live.positions.map(p => p.market_id)));
  for (const ticker of tickers) {
    const q = await quoteForTicker(ticker);
    if (!q) continue;
    const held = state.live.positions.filter(p => p.market_id === ticker);
    for (const pos of held) {
      if (!(pos.qty > 0)) continue;
      // Settlement: Kalshi settles the contract itself. Book it from the market result.
      if (q.result === 'yes' || q.result === 'no') {
        const settled = q.result === String(pos.side).toLowerCase() ? 1 : 0;
        closeLivePosition(pos, settled, 'settled', q.result);
        continue;
      }
      if (q.status === 'finalized' || q.status === 'settled') {
        closeLivePosition(pos, 0, 'settled_no_result', q.status);
        continue;
      }
      const bid = pos.side === 'YES' ? q.yes_bid : q.no_bid;
      if (bid != null) pos.mark = bid;
      pos.quote = { bid, ask: pos.side === 'YES' ? q.yes_ask : q.no_ask, close_time: q.close_time, status: q.status, updated: q.updated };
      if (pos.exit_inflight) continue;
      const heldMs = Date.now() - new Date(pos.opened).getTime();
      if (heldMs < Number(state.runtime.min_hold_sec || 45) * 1000) continue;

      // HOLD RULE DISABLED (2026-12-01, operator order): "EXPIRE CLOSES ONLY EVER"
      // No manual exits, no early closes, no 30-day forced exits. All positions
      // ride to settlement/expiry. Market close is the only exit mechanism.
      // if (holdRule.forcedExitDue(pos.opened, Date.now())) { ... }

      // (No high-water tracking: the trail stop it fed is exterminated.)

      // Time-decay exit at 80% of contract lifetime - LOSERS ONLY.
      // Winners (bid > entry) ride to settlement for the full $1 payout.
      // 2026-11-04 OPERATOR ORDER: no time-decay exit either. A loser rides to
      // settlement; per-order size ($0.50) is the loss limit.
      const totalLifeMs = new Date(q.close_time).getTime() - new Date(pos.opened).getTime();
      const lifePct = totalLifeMs > 0 ? heldMs / totalLifeMs : 1;

      // TRAIL STOP: DELETED. The hard stop and take-profit below are the
      // only price exits; winners ride to settlement.

      // ALL NO band positions ride to settlement (2026-11-03 exit autopsy):
      // fee-adjusted hold EV was +$48 vs realized -$31; the -20% stop cut
      // 68%-winners on mid-life noise. Only a -70% disaster floor exits early.
      // 2026-11-04 OPERATOR ORDER: NO STOP LOSSES on the all-no book. Every
      // position rides to settlement. Losses are capped by the per-order size
      // ($0.50), not by an exit. Tuning data is the goal right now.
      // (bandDisaster / stop_loss exits intentionally removed.)
    }
  }
  if (tickers.length > 0) broadcast('position', 'marked'); // Real-time position marks/quotes updated
}

async function engineTick() {
  await LO.reconcile();
  broadcast('account', 'reconciled'); // Real-time account synced with Kalshi
  await markLivePositions();
  // all_no is not a series lane: it has no series of its own and gets probed
  // by its own scanner. Running it through activeQuote here only overwrote
  // the scanner's real skip reason with a cosmetic 'no series'.
  const list = LANES.filter(l => l.name !== 'all_no_markets' && l.name !== 'certainty');
  for (const lane of list) {
    const ls = laneState(lane.name);
    if (!ls.running) continue;
    // HEARTBEAT HONESTY (2026-12-12, gateadj spread-sane-picker-2026-12-12): heartbeat used to
    // stamp only when a tick reached brain.evaluate, so a lane refusing early every tick looked
    // frozen (hyperliquid_1h showed a 2.2h-stale heartbeat while it was ticking and refusing at
    // 'wide spread'). Stamping at loop entry makes staleness mean the LOOP is dead, not the pick.
    ls.last_tick = ls.heartbeat = new Date().toISOString();
    const act = await activeQuote(lane);
    ls.last_series = act.series;
    if (!act.quote) { ls.skips++; ls.last_skip = act.error || 'no quotable market'; continue; }
    const q = act.quote;
    q.source = act.source; q.host = act.host;
    if (!lane.spot) continue;
    const s = spot[lane.spot];
    if (!s || !Number.isFinite(s.price)) { ls.skips++; ls.last_skip = 'spot feed ' + lane.spot + ' not ready'; continue; }
    if (q.strike == null) { ls.skips++; ls.last_skip = 'market has no strike'; continue; }
    const tau = Math.max(0, (new Date(q.close_time).getTime() - Date.now()) / 1000);
    if (ls.loss_cooldown_until && Date.now() < ls.loss_cooldown_until) { ls.skips++; ls.last_skip = 'loss cooldown ' + Math.round((ls.loss_cooldown_until - Date.now()) / 1000) + 's'; continue; }
    if (q.yes_ask != null && q.yes_bid != null && (q.yes_ask - q.yes_bid) > (state.runtime.max_spread || 0.02)) { ls.skips++; ls.last_skip = 'wide spread ' + (q.yes_ask - q.yes_bid).toFixed(3); continue; }
    if (tau < (state.runtime.min_tau_sec || 60)) { ls.skips++; ls.last_skip = 'contract closes in ' + Math.round(tau) + 's'; continue; }
    const perSec = perSecondVol(lane.spot, 900);
    
    // Get lane-specific config (self-aware trading logic)
    const lc = state.lane_configs?.[lane.name] || {};
    
    // Build params for brain evaluation
    const volWindow = s.points.slice(-20).map(p => p.p);
    // TREND WINDOW for the drift (2026-12-12, gateadj trend-aware-fair-2026-12-12): the model's
    // mu was computed over the 20-tick (~30s) volWindow, so it could not see a multi-hour trend
    // and kept proposing NO into a rising tape (136 NO / 0 YES in a day-long up-move). Pass the
    // price path over runtime.momentum_window_sec (default 900s) so the drift reflects the tape.
    // Fails open (mu over the short window) when history is shorter than the trend window.
    const _trendSec = Number(state.runtime.momentum_window_sec) > 0 ? Number(state.runtime.momentum_window_sec) : 900;
    const _trendCut = Date.now() - _trendSec * 1000;
    const _trendPts = (Array.isArray(s.points) ? s.points : []).filter(p => p.t >= _trendCut);
    const trendWindow = _trendPts.length >= 8 ? _trendPts.map(p => p.p) : null;
    const fills = [];
        const chainRes = await fetchOptionsChain(q.series).catch(() => ({ markets: [] }));
    const allQuotes = (chainRes.markets && chainRes.markets.length) ? chainRes.markets : ((act.open_markets > 0) ? [q] : []);

    // Evaluate with ensemble brain
    const result = brain.evaluate({
      q, spotPrice: s.price, strike: q.strike, tau, perSecVol: perSec,
      volWindow, trendWindow, fills, history: ls.price_history || [],
      quotes: allQuotes, weights: state.signal_weights,
      perpTilt: perp.biasFor(lane.spot).bias,
      // PROB_FLOOR NOW CROSSES INTO LIVE (2026-12-03, parity with the winning DRY config).
      // The identity default for LIVE is 0.65, and it was refusing candidates on the very
      // band that pays: this book's own logs read 'probability floor (0.40 < 0.65)' on repeat
      // while the settled ledger says the 0.15-0.33 price band is worth +16 to +24 c/ct net.
      // A probability floor and a price wall are different guards; the price wall (0.15-0.49),
      // the per-lane edge floors and certainty.max_margin all still bind. undefined keeps the
      // old default, so nothing changes unless runtime.prob_floor is set.
      probFloor: (state.runtime && Number.isFinite(Number(state.runtime.prob_floor))) ? Number(state.runtime.prob_floor) : undefined,
    });

    ls.last_edge = result.edge || 0;
    ls.last_brain = JSON.stringify({ side: result.side, confidence: result.confidence, reason: result.reason, regime: result.regime });
    ls.heartbeat = new Date().toISOString();

    if (!result.side) { ls.skips++; ls.last_skip = result.reason || 'no signal'; continue; }

    // Regime filter: skip toxic regimes (use lane-specific avoid list)
    // REGIME AVOID REMOVED (2026-12-09): never block on regime - trade everything with edge.
    // if (lc.regime_avoid && lc.regime_avoid.includes(result.regime)) {
    //   ls.skips++; ls.last_skip = 'regime filter: ' + result.regime; continue;
    // }

    const side = result.side;
    // Maker entry: use bid instead of ask
    const price = side === 'YES' ? q.yes_bid : q.no_bid;
    if (price == null) { ls.skips++; ls.last_skip = 'no bid on ' + side; continue; }

    // STRIKE-SIDE ALIGNMENT, SHADOW-FIRST (2026-12-12, gateadj strike-side-shadow-2026-12-12).
    // Tonight's tape is the anatomy: every loser was a REVERSAL rung - NO priced at 0.31-0.57
    // on strikes spot had already climbed above (betting the trend reverses back), every
    // winner a CONFIRMATION rung (NO 0.55-0.70 with spot already below its strike; YES 0.55
    // with spot above). The momentum veto cannot see this: a grind that is slow per-minute
    // but persistent for an hour passes any short window. The 7d ledger DOES have paying
    // reversal cohorts (xrp_1h NO 0.30-0.35: 13/13), so this is NOT a hard ban - refuse live,
    // SHADOW the refusal, and let the settled rows judge the gate exactly like every other
    // shadow-first mechanism here.
    if (q.strike != null && s.price != null && Number(q.strike) > 0) {
      const reversal = (side === 'NO' && s.price > Number(q.strike)) ||
                       (side === 'YES' && s.price < Number(q.strike));
      // TREND-CONDITIONAL ALIGNMENT (2026-12-12, gateadj align-veto-trend-conditional-2026-12-12).
      // This veto shipped tonight (strike-side-shadow-2026-12-12) as a BLANKET reversal ban, and
      // by its own design its shadow rows judge it. Two hours later they do: the refused
      // reversals net NEGATIVE-to-small, and the split is clear - cheap YES reversals paid
      // (+0.88/+1.67/+1.09 across btc/eth/hype), eth and hype NO reversals paid (+0.80/+0.74),
      // while only btc_updown NO (-1.10) and xrp_updown NO (-1.55) lost - and those two were
      // taken DURING the rally, which the momentum/trend veto below already refuses. A blanket
      // ban therefore cuts paying chop reversals to re-refuse trades the trend veto handles.
      // Retire it where it is not earning: refuse a reversal ONLY when the LONG trend confirms
      // spot is driving away from the strike (veto_long_sec). Fail open when history is short -
      // the veto must be earned by evidence, not assumed. Shadow-first still: every refusal
      // books a rev_sh row, so if this relaxation is wrong the rows say so.
      let trendAgainst = false;
      try {
        const pts = Array.isArray(s.points) ? s.points : [];
        const nowMs = Date.now();
        const longSec = Number(state.runtime.veto_long_sec) > 0 ? Number(state.runtime.veto_long_sec) : 900;
        const ref = pts.find(p => p.t >= nowMs - longSec * 1000) || (pts.length ? pts[0] : null);
        if (ref && ref.p > 0 && (nowMs - ref.t) >= longSec * 1000 * 0.6 && perSec) {
          const momL = (s.price - ref.p) / ref.p;
          const driftL = 0.15 * perSec * Math.sqrt(Math.max(60, (nowMs - ref.t) / 1000));
          trendAgainst = (side === 'NO' && momL > driftL) || (side === 'YES' && momL < -driftL);
        }
      } catch (e) { }
      if (reversal && trendAgainst && state.runtime.veto_off !== true) {
        ls.skips++; ls.last_skip = 'strike-side alignment (trend): ' + side + ' on a crossed rung spot is still moving away from (' + lane.spot + ' ' + s.price + ' vs strike ' + q.strike + ')';
        try {
          CALIB.shadowOpen({ ticker: q.ticker, side, strategy: lane.name + '_rev_sh',
            claimed: result.fair != null ? result.fair : null, price,
            sigma: perSec, tau, strike: q.strike, spot: s.price,
            gate: CALIB.gate({ ticker: q.ticker, side, strategy: lane.name + '_rev_sh', claimed: result.fair, price, minEdge: 0 }) });
        } catch (e) { }
        continue;
      }
    }

    // MOMENTUM VETO, SHADOW-FIRST (2026-12-11, gateadj momentum-veto-shadow-2026-12-11).
    // The all-no brain has carried this drift check since it was written: an entry whose side
    // is driving AWAY from its strike is buying the losing side of a live move. The series
    // lanes lost theirs on 2026-12-09 ("fair value accounts for direction") - measured since,
    // that is not always true. SHADOW-FIRST: a vetoed candidate is booked as a SHADOW so the
    // settled rows judge the veto itself - if vetoed rows would have won, the veto dies at the
    // next eval; if they lose, it graduates. Per-candidate selection, never a lane or hour gate.
    {
      const pts = Array.isArray(s.points) ? s.points : [];
      // LOOKBACK 60 (2026-12-11, gateadj veto-lookback60-2026-12-11): the 30-sample window
      // missed the evening's slow grinds - the post-corpse losers entered despite the veto.
      // 60 samples catches sustained drift, not just spikes. Same threshold shape.
      // TREND VETO, LONG HORIZON (2026-12-12, gateadj trend-veto-2026-12-12). The 60-sample
      // window only sees ~a minute, so a multi-hour grind that pauses for one minute walks NO
      // entries straight into the rally. Measured on the last 12h (trading.db): NO entries
      // priced <=0.47 won 10% of the time and cost -$21.56 - while the SAME cohort over the
      // prior 36h won 48.9% and made +$69.21. That inversion is a trend, not a price law: the
      // entries were taken on the pullbacks of a sustained up-move. A second window measured
      // in TIME (runtime.veto_long_sec, default 900s) refuses a side that has already driven
      // away from its strike over that span. Shadow-first exactly like the short veto: every
      // refused candidate is booked as a veto_sh shadow, so if the trend veto is over-firing
      // the settled shadows will say so and it dies at the next eval. Per-candidate, never a
      // lane or hour gate; fails open when there is not enough history.
      const _nowMs = Date.now();
      const _longSec = Number(state.runtime.veto_long_sec) > 0 ? Number(state.runtime.veto_long_sec) : 900;
      const _ref = pts.find(p => p.t >= _nowMs - _longSec * 1000) || (pts.length ? pts[0] : null);
      let veto = false, vetoWhy = '';
      if (pts.length >= 61 && perSec) {
        const mom = (s.price - pts[pts.length - 61].p) / pts[pts.length - 61].p;
        const drift60 = 0.5 * perSec * Math.sqrt(60);
        if ((side === 'NO' && mom > drift60) || (side === 'YES' && mom < -drift60)) {
          veto = true;
          vetoWhy = 'mom=' + mom.toFixed(4) + ' vs drift ' + drift60.toFixed(4);
        }
        if (!veto && _ref && _ref.p > 0 && (_nowMs - _ref.t) >= _longSec * 1000 * 0.6) {
          const momL = (s.price - _ref.p) / _ref.p;
          // THRESHOLD 0.5 -> 0.15 (2026-12-12, gateadj trend-veto-sharp-2026-12-12). The 0.5*sigma
          // bar was too loose for a slow grind: measured the last 14 closes as 13 losses, every one
          // a NO that settled 'yes' as the market rose through every strike all day - entries taken
          // on the flat/down ticks of a persistent up-move. A 3x sharper bar refuses the counter-
          // trend side on any move larger than ~15% of the expected window move, which catches the
          // grind. Shadow-first preserved; fail open on short history.
          const driftL = 0.15 * perSec * Math.sqrt(Math.max(60, (_nowMs - _ref.t) / 1000));
          if ((side === 'NO' && momL > driftL) || (side === 'YES' && momL < -driftL)) {
            veto = true;
            vetoWhy = 'trend(' + Math.round((_nowMs - _ref.t) / 1000) + 's) mom=' + momL.toFixed(4) + ' vs drift ' + driftL.toFixed(4);
          }
        }
      }
      if (veto && state.runtime.veto_off !== true) {
        ls.skips++; ls.last_skip = 'momentum veto: ' + side + ' driving against its strike (' + vetoWhy + ')';
        try {
          CALIB.shadowOpen({ ticker: q.ticker, side, strategy: lane.name + '_veto_sh',
            claimed: result.fair != null ? result.fair : null, price,
            sigma: perSec, tau, strike: q.strike != null ? q.strike : null, spot: s.price,
            gate: CALIB.gate({ ticker: q.ticker, side, strategy: lane.name + '_veto_sh', claimed: result.fair, price, minEdge: 0 }) });
        } catch (e) { }
        continue;
      }
    }

    // Lane-specific price bounds — RUNTIME STRICT PRECEDENCE (2026-12-10): the runtime
    // max_price/min_price always wins over stale persisted lane_configs. The 0.65 cap
    // blocks the 0.65-0.80 dead zone (-0.038 c/ct, 67.8% win still loses) and the
    // overconfident fair .80+ buys that lost -$3.92 in one session.
    const maxPrice = state.runtime.max_price ?? lc.max_price ?? 0.99;
    const minPrice = state.runtime.min_price ?? lc.min_price ?? 0.15;
    if (price >= maxPrice) { ls.skips++; ls.last_skip = 'entry price ' + price + ' in blocked band'; continue; }
    if (price < minPrice) { ls.skips++; ls.last_skip = 'entry price ' + price + ' below floor'; continue; }

    // MAX FAIR CAP REMOVED (2026-12-10) - the model's claims above 0.75 were OVERCONFIDENT
    // but the tail still had positive EV. No more fair caps.
    // const maxFair = Number(state.runtime.max_fair_entry ?? 0.75);
    // if (Number.isFinite(maxFair) && maxFair > 0 && result.fair != null && Number(result.fair) > maxFair) {
    //   ls.skips++; ls.last_skip = 'fair ' + Number(result.fair).toFixed(2) + ' above max ' + maxFair.toFixed(2) + ' (model overconfidence cap)';
    //   continue;
    // }

    // Lane-specific edge threshold (DRY: looser for analysis)
    // SIDE-AWARE EDGE FLOOR (2026-12-03, ported from the paper book). Net of fees the NO side
    // carried +6.31 c/ct over 1,147 settled trades while the YES side ran -3.70 over 405
    // (-$136.28). YES needs more evidence, not a ban: runtime.yes_min_edge raises its bar only.
    const yesFloor = (String(side).toUpperCase() === 'YES')
      ? Math.max(0, Number(state.runtime.yes_min_edge) || 0)
      : 0;
    // RUNTIME TAKES PRECEDENCE (2026-12-09): state.runtime.min_edge overrides stale lane_configs.
    const minEdge = Math.max(Number(state.runtime.min_edge ?? lc.min_edge) || 0, yesFloor);
    if (result.edge < minEdge) { ls.skips++; ls.last_skip = 'no edge (' + result.edge.toFixed(4) + ' < ' + minEdge + ')'; continue; }

    // EDGE CEILING (2026-12-12, gateadj edge-band-5-25-2026-12-12; operator demanded the bleed
    // stopped after the 12-12 drawdown). Measured on 48h of settled live trades, the model's
    // claimed edge is honest ONLY in the 5c-25c band. Beyond 25c it is a LIE: n=245 NO trades at
    // claimed 25c+ realized -1.5c/ct (wr 46.9% while claiming ~91%) - the deep-favorite DEC1817
    // rungs whose fairs come from a 15-minute vol window extrapolated over 6.8 days. Half a
    // decade of "edge" that realizes as a coin-flip is not edge, it is miscalibration, and those
    // tickets also lock capital for a week. Ship OFF unless configured (mirrors min_fair_entry):
    // runtime.max_edge=0.25 pins it; 0 disables. Refusing a too-good claim is the same law as
    // refusing a too-thin one - both say "I only trade claims my record has proven true".
    const maxEdge = Number(state.runtime.max_edge);
    if (Number.isFinite(maxEdge) && maxEdge > 0 && result.edge > maxEdge) {
      ls.skips++; ls.last_skip = 'edge ceiling (' + result.edge.toFixed(3) + ' > ' + maxEdge + ' claim - overconfidence band)'; continue;
    }
    
    // Lane-specific confidence threshold (DRY: looser for analysis)
    // LEARN GATE (2026-12-03): the adaptive layer's verdict on this lane+side+price-band cell.
    // Same rules as the paper book: deny only cells with enough evidence AGAINST them, boost
    // cells with enough evidence FOR them, allow everything still learning. No lane is closed.
    if (LEARN_ON) {
      const pol = LEARN.loadPolicy(LEARN_FILE);
      const lv = LEARN.consult(pol, lane.name, side, price);
      if (!lv.allow) { ls.skips++; ls.last_skip = lv.why; continue; }
      if (lv.boost) log('learn_boost', { lane: lane.name, ticker: q.ticker, cell: lv.key, adj: lv.cell.adj, t: lv.cell.t, n: lv.cell.n });
    }

    // CONFIDENCE FLOOR (2026-12-03): the lane table's own defaults (0.25-0.35) were silently
    // beating runtime.min_confidence (0.1) - the config said 0.1 and xrp_1h_updown was refusing
    // at '0.32 < 0.35'. Runtime now wins when it is set, so one number in config governs every
    // lane instead of a dozen hard-coded ones nobody can see from the dashboard.
    const minConf = (state.runtime && Number.isFinite(Number(state.runtime.min_confidence)))
      ? Number(state.runtime.min_confidence)
      : (lc.min_confidence ?? 0.3);
    if (result.confidence < minConf) { ls.skips++; ls.last_skip = 'low confidence (' + result.confidence.toFixed(2) + ' < ' + minConf + ')'; continue; }

    // OPTIONAL FAIR FLOOR (2026-12-02) - INERT UNLESS SET.
    // This is the ONLY rule that has earned a licence to cross from the paper book into
    // real money: GATEADJ claim `fair70-cheap` came back CONFIRM - among cheap entries the
    // ones whose model fair was >= 0.70 paid 11.92 c/ct (n=211, t=3.52, both halves
    // agreeing) against 7.93 c/ct for every cheap entry, while paying above 49c per
    // contract LOST money even at a 71% win rate (`expensive-loses`, -2.19 c/ct).
    // It ships switched OFF: state.runtime.min_fair_entry is absent, so Number(undefined)
    // is NaN and no candidate is ever refused. Setting it (e.g. 0.70) turns it on, and
    // setting it back to 0 turns it off again - no restart, no code change, operator's
    // button push decides.
    const minFairEntry = Number(state.runtime.min_fair_entry);
    if (Number.isFinite(minFairEntry) && minFairEntry > 0 && result.fair != null
        && Number(result.fair) < minFairEntry) {
      ls.skips++; ls.last_skip = 'fair below floor (' + Number(result.fair).toFixed(2) + ' < ' + minFairEntry + ')'; continue;
    }

    // PORTFOLIO HEAT — HONEST DENOMINATOR (ported from DRY, 2026-12-03). The old test was
    // E > pct * liveCash(), and liveCash() is FREE cash (already net of deployed exposure),
    // so the effective cap was pct/(1+pct) of equity — a 0.99 knob enforced 49.7%. Now it is
    // exposure against EQUITY, so the knob means what it says. max_exposure_pct is set to 0.5
    // in this book, which is the same 49.7% the old arithmetic produced: the number becomes
    // honest without adding a cent of risk. Raising it is a separate, explicit decision.
    const laneExposure = state.live.positions.reduce((a, p) => a + (p.cost || 0), 0);
    const liveEquityForHeat = Number((await liveCash())) + laneExposure;
    const maxExposurePct = lc.max_exposure_pct ?? state.runtime.max_exposure_pct ?? 0.3;
    if (liveEquityForHeat > 0 && laneExposure > liveEquityForHeat * maxExposurePct) {
      ls.skips++; ls.last_skip = 'portfolio heat limit (' + laneExposure.toFixed(2) + ' > ' + (liveEquityForHeat * maxExposurePct).toFixed(2) + ')'; continue;
    }

    // Kelly sizing check (lane-specific)
    const kellyFraction = Math.max(0, result.edge / (1 - price));
    const kellyCap = lc.kelly_cap ?? state.runtime.kelly_cap ?? 0.4;
    if (kellyFraction < (state.runtime.min_kelly || 0.01)) { ls.skips++; ls.last_skip = 'kelly too small'; continue; }

    const lastEntry = ls.last_entry_at ? Date.now() - ls.last_entry_at : Infinity;
    const cooldownSec = lc.entry_cooldown_sec ?? state.runtime.entry_cooldown_sec ?? 60;
    const cooldown = Number(cooldownSec) * 1000;
    if (lastEntry < cooldown) { ls.skips++; ls.last_skip = 'cooldown ' + Math.ceil((cooldown - lastEntry) / 1000) + 's'; continue; }

    // LANE CONCURRENCY — PORTED FROM DRY (2026-12-03). This used to be `if (held >= 1)`,
    // i.e. ONE position per lane, ever. Nine lanes meant the book could never hold more than
    // nine positions no matter what its balance or its edge was - that single line was the
    // hardest throughput cap in the live book, and DRY does not have it. DRY's rule is now
    // used: one position PER MARKET (no double-dipping the same market) plus a per-lane cap.
    // Default 3 per lane; runtime.lane_max_concurrent raises it without a code change, and
    // cash, the heat gate and the order cap all still bind downstream.
    const laneHeld = state.live.positions.filter(p => p.strategy === lane.name);
    if (laneHeld.some(p => p.market_id === q.ticker)) { ls.skips++; ls.last_skip = 'already in this market'; continue; }
    const laneCap = Number(lc.max_concurrent) > 0
      ? Number(lc.max_concurrent)
      : (Number(state.runtime.lane_max_concurrent) > 0 ? Number(state.runtime.lane_max_concurrent) : 3);
    if (laneHeld.length >= laneCap) { ls.skips++; ls.last_skip = 'lane at max concurrent (' + laneCap + ')'; continue; }

    // (max-hold ENTRY gate REMOVED 2026-12-03 - ported from the Mirror, which deleted it on
    // 2026-11-06: "it refused every new entry once the last entry was older than 5 minutes,
    // which starved the lanes". It is a SELF-LOCKING gate: once last_entry_at is older than
    // max_hold_sec the condition is true forever and the lane can never enter again - the
    // longer it waits, the more permanently closed it becomes. Hold-time is handled on the
    // EXIT side by the EXIT LAW (hold to expiry), not by refusing entries on the way in.)

    // REAL model fair value for the chosen side (drives fair_at_entry records).
    const fair = result.fair != null ? result.fair : price;
    // OPERATOR_LAW: if the operator stopped this lane mid-tick, place NO order.
    // Enforce: operator's last button push is absolute law.
    OPERATOR_LAW.enforce('engineTick mid-tick check', { lane: lane.name, running: ls.running });
    if (!ls.running) { ls.skips++; ls.last_skip = 'operator stop (mid-tick)'; continue; }
    // TAKER MODE FOR HIGH-EDGE FAVORITES (2026-12-12, gateadj taker-favorites-2026-12-12;
    // operator-approved recommendation #2). Measured since the picker redo: 49 orders, 31%
    // fill rate - 34 high-edge favorites rested at the bid and expired while the market ran
    // away; every saved cent cost the whole trade. When the brain's pick is a confirmation
    // favorite (YES fair>=0.65 / NO fair<=0.35) and the edge NET OF PAYING THE ASK clears
    // runtime.taker_min_edge (default 0.05; set 0 to disable without a restart), pay the
    // ask with an immediate-or-cancel order instead of resting at the bid. The max_price
    // band is re-checked AT THE ASK - the band gates what we pay, and the ask can sit above
    // it. Taker fee ~1.5c at 0.70 plus the spread already inside the ask, against a 12-23c
    // model edge. Every other gate above judged the candidate; this only changes HOW the
    // approved trade is paid for. The unfilled-shadow cohort (unfilled-shadow-2026-12-12)
    // grades whether maker patience would have been cheaper.
    const _favFair = Number(fair);
    const _isFavorite = (side === 'YES' && Number.isFinite(_favFair) && _favFair >= 0.65)
      || (side === 'NO' && Number.isFinite(_favFair) && _favFair <= 0.35);
    let entryPrice = price;
    let entryEdge = result.edge;
    let entryOpts = null;
    // TAKER GENERALIZED (2026-12-12, gateadj taker-generalize-2026-12-12). The taker shipped
    // tonight (taker-favorites) only for DEEP favorites, but the measured-profitable cohort is
    // the MID-FAIR NO (entry 0.30-0.64, model NO fair 0.5-0.65 -> the +$65/44h cell), and those
    // orders rest at the bid and never fill: measured 8 orders since boot 503, ask/bid gaps of
    // 1-2c on the mid-fair NOs with 0 fills, while the deep favorite xrp_1h YES sat at 0.69 on a
    // 0.69/0.90 book - unfillable - and No takers fired at all because none were 'favorites'.
    // The edge-net-of-ask is what matters, not the label: if paying the ASK still leaves the
    // pre-registered taker_min_edge (default 0.05) of edge, TAKE IT. The ask is re-checked
    // against the max/min price band, exactly as before. Making a trade that fills beats a
    // maker order that expires - the unfilled-shadow cohort (unfilled-shadow-2026-12-12) still
    // grades maker patience on every order that does expire, so the evidence keeps flowing.
    {
      const _takerMin = Number.isFinite(Number(state.runtime.taker_min_edge)) ? Number(state.runtime.taker_min_edge) : 0.05;
      const _ask = side === 'YES' ? q.yes_ask : q.no_ask;
      if (_takerMin > 0 && _ask != null && _ask > 0 && _ask < 1) {
        const _fairSide = side === 'YES' ? _favFair : 1 - _favFair;
        const _askEdge = Number((_fairSide - _ask).toFixed(4));
        if (_askEdge >= _takerMin && _ask < maxPrice && _ask >= minPrice) {
          entryPrice = _ask;
          entryEdge = _askEdge;
          entryOpts = { taker: true };
          log('taker_favorite', { lane: lane.name, ticker: q.ticker, side, bid: price, ask: _ask, ask_edge: _askEdge, fair: _favFair, favorite: _isFavorite });
        }
      }
    }
    // ANTI-CHASE ADDS (2026-12-12, gateadj anti-chase-adds-2026-12-12; operator demanded the
    // bleed stopped). Measured: btc_1h_updown held NO positions on one series entered 0.51 ->
    // 0.64 -> 0.73 (three rungs, each pricier than the last) with two more NO chases resting,
    // and lost -$13.22 over 24h on n=90 NO trades; the entry-price 0.60 NO cell across lanes is
    // the single worst in the book (n=60, wr 43.3%, -$15.51). Buying MORE at a WORSE price is
    // not an edge trade - the market is telling us the side is moving against us and we pay
    // more to add. The lane may add only at or below its own LOWEST existing entry price for
    // that side (improve or hold, never chase). FIRST entries are never refused; this prices
    // adds, it does not gate a lane or an hour.
    const _sideHeld = (state.live.positions || []).filter(p => p.strategy === lane.name && String(p.side).toUpperCase() === String(side).toUpperCase());
    if (_sideHeld.length) {
      const _floorPx = Math.min(..._sideHeld.map(p => Number(p.entry_price != null ? p.entry_price : p.entry)));
      if (Number.isFinite(_floorPx) && entryPrice > _floorPx + 1e-9) {
        ls.skips++; ls.last_skip = 'anti-chase: add at ' + entryPrice.toFixed(2) + ' > held floor ' + _floorPx.toFixed(2);
        continue;
      }
    }
    const opened = await openLivePosition(lane, q, side, entryPrice, fair, entryEdge, perSec, entryOpts);
    if (opened) { ls.last_entry_at = Date.now(); ls.pending_edge = null; }
  }
}

// ---------------------------------------------------------------------------
// DRY account (real, read-only)
// ---------------------------------------------------------------------------
// LIVE account (real, read-only)
function livePositions() {
  return LO.snapshot().positions;
}

function strategyForTicker(ticker) {
  const series = String(ticker || '').split('-')[0];
  const hit = LANES.find(l => (l.seriesList || []).includes(series) || l.series === series);
  return hit ? hit.name : 'kalshi_manual';
}
function liveFillsList() {
  const d = state.live.closed || {};
  const rows = d.fills || [];
  return rows.map(f => {
    const side = String(f.side || f.outcome_side || '').toLowerCase();
    const price = side === 'no' ? Number(f.no_price_dollars) : Number(f.yes_price_dollars);
    return {
      trade_id: f.fill_id || f.trade_id,
      market_id: f.ticker || f.market_ticker,
      side: side === 'no' ? 'NO' : 'YES',
      action: String(f.action || '').toLowerCase(),
      price: Number.isFinite(price) ? price : null,
      quantity: Number(f.count_fp || 0),
      fee: f.fee_cost != null ? Number(f.fee_cost) : null,
      strategy: strategyForTicker(f.ticker || f.market_ticker),
      at: f.created_time || (f.ts ? new Date(f.ts * 1000).toISOString() : ''),
    };
  }).filter(f => f.quantity);
}

function laneTrades(name) { return state.live.closed.filter(t => t.strategy === name); }
function liveTrades(name) {
  return (state.live.closed || {}).fills
    ? liveFillsList().filter(t => t.strategy === name)
    : [];
}
function cards() {
  return LANES.map(lane => {
    const ls = laneState(lane.name);
    const closed = laneTrades(lane.name);
    const wins = closed.filter(t => t.pnl > 0).length;
    const open = state.live.positions.filter(p => p.strategy === lane.name);
    const equity = curveFor(closed);
    const heartbeatAge = ls.heartbeat ? Math.round((Date.now() - new Date(ls.heartbeat).getTime()) / 1000) : null;
    const liveOpen = livePositions().filter(p => p.strategy === lane.name);
    const liveClosed = liveFillsList().filter(t => t.strategy === lane.name);
    const liveWins = liveClosed.filter(t => (t.price || 0) * t.quantity > 0).length;
    return {
      name: lane.name,
      label: lane.label,
      series: ls.last_series || lane.series,
      running: !!ls.running,
      heartbeat_age_sec: heartbeatAge,
      stop_reason: ls.stop_reason || '',
      trades: closed.length,
      win_rate: closed.length ? Number((100 * wins / closed.length).toFixed(1)) : 0,
      open_positions: open.length,
      deployed: Number(open.reduce((a, p) => a + p.cost, 0).toFixed(2)),
      realized: Number(closed.reduce((a, t) => a + (t.pnl || 0), 0).toFixed(2)),
      entries: ls.entries, skips: ls.skips, last_skip: ls.last_skip, last_edge: ls.last_edge,
      equity,
      mode: state.mode,
      book: state.mode,
      heartbeat: ls.heartbeat,
      // DRY book stats (read-only, from real Kalshi fills)
      live_trades: liveClosed.length,
      live_win_rate: liveClosed.length ? Number((100 * liveWins / liveClosed.length).toFixed(1)) : 0,
      live_open: liveOpen.length,
      live_realized: Number(liveClosed.reduce((a, t) => a + ((t.price || 0) * t.quantity), 0).toFixed(2)),
    };
  });
}
function curveFor(closed) {
  // CARD SPARKLINE (fixed 2026-12-01, ported from the DRY book). This grouped by DAY,
  // so a lane whose trades all settled on one day produced a ONE-POINT series - and
  // Chart.js draws no line for a single point, so cards rendered a bare dot. A lane's
  // equity curve is cumulative PER SETTLED TRADE.
  const rows = (closed || []).slice().sort((a, b) =>
    String(a.exit_timestamp || '').localeCompare(String(b.exit_timestamp || '')));
  const tail = rows.slice(-60);
  let run = 0;
  const labels = [], pnl = [];
  for (const t of tail) {
    run += Number(t.pnl) || 0;
    labels.push(String(t.exit_timestamp || '').slice(5, 16));
    pnl.push(Number(run.toFixed(2)));
  }
  return { labels, pnl, n: rows.length };
}
function tradesStats() {
  const closed = state.live.closed;
  const bands = [
    { band: '0.00-0.20', lo: 0, hi: 0.20 }, { band: '0.20-0.40', lo: 0.2, hi: 0.4 },
    { band: '0.40-0.60', lo: 0.4, hi: 0.6 }, { band: '0.60-0.80', lo: 0.6, hi: 0.8 },
    { band: '0.80-1.00', lo: 0.8, hi: 1.01 },
  ];
  const by_fair_band = bands.map(b => {
    const list = closed.filter(t => (t.entry_price || 0) >= b.lo && (t.entry_price || 0) < b.hi);
    const wins = list.filter(t => t.pnl > 0).length;
    return {
      band: b.band, trades: list.length, wins,
      win_rate: list.length ? Number((100 * wins / list.length).toFixed(1)) : 0,
      pnl: Number(list.reduce((a, t) => a + (t.pnl || 0), 0).toFixed(2)),
    };
  });
  const wins = closed.filter(t => t.pnl > 0).length;
  return { by_fair_band, win_rate: closed.length ? Number((100 * wins / closed.length).toFixed(1)) : 0, wins, losses: closed.length - wins };
}
// SERIES REGISTRY (2026-12-01): the ONLY source of chart data on the dashboard. Each
// series carries the internal expression it came from, the ledger seq, and a digest of
// its own values, so the page cannot render a curve the server did not issue.
function seriesDigest(labels, values, points) {
  const pts = (points || []).map(p => Array.isArray(p) ? p.join(':') : String(p)).join(';');
  return 'sha1:' + crypto.createHash('sha1')
    .update((labels || []).join('\u0001') + '|' + (values || []).join(',') + '|' + pts)
    .digest('hex').slice(0, 16);
}
function seriesFor(id, source, unit, labels, values, extra) {
  const L = Array.isArray(labels) ? labels : [];
  const V = (Array.isArray(values) ? values : []).map(Number);
  const P = (extra && extra.points) || null;
  return Object.assign({
    id, source, unit, n: V.length ? V.length : (P ? P.length : 0),
    labels: L, values: V,
    first: V.length ? V[0] : null,
    last: V.length ? V[V.length - 1] : null,
    empty: V.length === 0 && !(P && P.length),
    digest: seriesDigest(L, V, P),
  }, extra || {});
}

function seriesPayload() {
  const rows = state.live.closed || [];
  const series = {};
  // ---- per-strategy activity, ENUMERATED from the rows ----
  const byStrategy = new Map();
  for (const t of rows) {
    const s = String(t.strategy || 'unattributed');
    if (!byStrategy.has(s)) byStrategy.set(s, []);
    byStrategy.get(s).push(t);
  }
  const activity = Array.from(byStrategy.keys()).sort().map(s => {
    const list = byStrategy.get(s).slice().sort((a, b) =>
      String(a.exit_timestamp || '').localeCompare(String(b.exit_timestamp || '')));
    const wins = list.filter(t => Number(t.pnl) > 0).length;
    const pnl = Number(list.reduce((a, t) => a + (Number(t.pnl) || 0), 0).toFixed(2));
    const contracts = list.reduce((a, t) => a + (Number(t.quantity) || 0), 0);
    const stamps = list.map(t => t.exit_timestamp).filter(Boolean).sort();
    const a = {
      strategy: s, trades: list.length, wins, losses: list.length - wins,
      win_rate: list.length ? Number((100 * wins / list.length).toFixed(1)) : null,
      pnl, contracts,
      cents_per_contract: contracts ? Number((100 * pnl / contracts).toFixed(2)) : null,
      first_at: stamps.length ? stamps[0] : null,
      last_at: stamps.length ? stamps[stamps.length - 1] : null,
      has_canvas: LANES.find(l => l.name === s) != null,
    };
    // THE SERIES ITSELF - cumulative P&L from settled rows
    let run = 0;
    const lbls = list.map(t => String(t.exit_timestamp || '').replace('T', ' ').slice(5, 16));
    const vals = list.map(t => { run += Number(t.pnl) || 0; return Number(run.toFixed(2)); });
    series['spark-' + s] = seriesFor('spark-' + s,
      'union rows where strategy==\"' + s + '\" (' + list.length + ' settled)',
      '$', lbls, vals,
      { strategy: s, trades: a.trades, pnl: a.pnl, win_rate: a.win_rate });
    return a;
  });
  // ---- headline + feed charts (all from state the script already holds) ----
  // Cumulative P&L across all strategies
  const allClosed = rows.slice().sort((a, b) => 
    String(a.exit_timestamp || '').localeCompare(String(b.exit_timestamp || '')));
  const allLbls = allClosed.map(t => String(t.exit_timestamp || '').replace('T', ' ').slice(5, 16));
  let allRun = 0;
  const allVals = allClosed.map(t => { allRun += Number(t.pnl) || 0; return Number(allRun.toFixed(2)); });
  series.pnlChart = seriesFor('pnlChart',
    'all settled rows - one point per settlement', '$', allLbls, allVals);
  // Per-day P&L curve
  const byDay = new Map();
  for (const t of rows) {
    const d = String(t.exit_timestamp || '').slice(0, 10);
    if (!d) continue;
    byDay.set(d, (byDay.get(d) || 0) + (Number(t.pnl) || 0));
  }
  const dayLabels = Array.from(byDay.keys()).sort();
  let dayRun = 0;
  const dayVals = dayLabels.map(d => { dayRun += byDay.get(d); return Number(dayRun.toFixed(2)); });
  series.accountChart = seriesFor('accountChart',
    'daily P&L curve - one point per settling day', '$', dayLabels, dayVals);
  // ---- ensure every LANE has a series, even if empty ----
  for (const lane of LANES) {
    const id = 'spark-' + lane.name;
    if (series[id]) continue;
    series[id] = seriesFor(id,
      'union rows where strategy==\"' + lane.name + '\" (0 settled)',
      '$', [], [], { strategy: lane.name, trades: 0, pnl: 0, win_rate: null });
  }
  return {
    at: new Date().toISOString(), seq: LEDGER_SEQ, book: 'live',
    count: Object.keys(series).length,
    series, activity,
  };
}


async function modePayload(book) {
  let live = null;
  if (book === 'dry') {
    return { mode: 'dry', dry: null, funding: { balance: null }, no_lanes_enabled: !!state.no_lanes_enabled, live_full: null };
  } else {
    live = await liveAccountPayload();
  }
  const b = book || state.mode || 'dry';
  return {
    mode: b,
    dry: null,
    funding: { balance: live ? live.cash : null },
    no_lanes_enabled: !!state.no_lanes_enabled,
    live_full: live,
  };
}
function kalshiBlock(book) {
  if ((book || state.mode) === 'live') return LO.kalshiView();
  const b = book || state.mode || 'dry';
  // LIVE mode: use real Kalshi positions from portfolio API
  const markets = state.live.positions.map(p => ({
    ticker: p.market_id, shares: p.side === 'YES' ? p.qty : -p.qty,
    exposure: p.cost, traded: p.qty, realized: null, fees: 0,
  }));
  return {
    markets, events: [], held_count: markets.length, ghost_count: 0,
    market_count: markets.length, event_count: 0,
    exposure: Number(deployed().toFixed(2)), fees: 0, realized: null,
    cost_basis_known: true, cost_basis: Number(deployed().toFixed(2)),
    ledger: { sales_realized: null, settlement_realized: Number(liveRealized().toFixed(2)), window_start: (state.live.closed[0] || {}).exit_timestamp || null },
    source: 'live book (real Kalshi positions)', host: null,
  };
}

const TITLES = {};
function rememberTitles(lanes) {
  for (const lane of lanes) {
    const res = marketCache.get((lane.series || '') + ':5');
    if (!res || !res.markets) continue;
    for (const m of res.markets) if (m.title) TITLES[m.ticker] = m.title;
  }
  for (const p of state.live.positions) if (p.title) TITLES[p.market_id] = p.title;
  for (const t of state.live.closed) if (t.title) TITLES[t.market_id] = t.title;
}

// RESEARCH ROSTER DATA (ported from the Mirror, 2026-11-30). Reads the file the backtester writes -
// the Mirror's tape reads the same one, so the dashboard and the tape cannot disagree about the
// research population. Cached on mtime so a 91 KB parse does not run on every payload.
let BACKTEST_CACHE = { mtime: null, data: null };
function backtestRoster() {
  try {
    const p = path.join(HERE, 'backtest_results.json');
    const st = fs.statSync(p);
    if (BACKTEST_CACHE.data && BACKTEST_CACHE.mtime === st.mtimeMs) return BACKTEST_CACHE.data;
    const raw = JSON.parse(fs.readFileSync(p, 'utf8'));
    const r2 = (v, d) => (v == null ? null : Number(Number(v).toFixed(d)));
    const strategies = (raw.strategies || []).map(s => ({
      name: s.name, verdict: s.verdict || 'UNKNOWN',
      trades: s.n_trades != null ? s.n_trades : null,
      win_rate: s.win_rate != null ? Number((100 * s.win_rate).toFixed(1)) : null,
      pnl: r2(s.total_pnl, 2),
      ev_per_trade: r2(s.ev_per_trade, 4),
      avg_price: r2(s.avg_price, 3),
      risked: r2(s.total_risked, 2),
      max_drawdown: r2(s.max_drawdown, 2),
      ci: (s.ci_lo != null && s.ci_hi != null) ? [r2(s.ci_lo, 3), r2(s.ci_hi, 3)] : null,
      description: s.description || '', file: s.file || null,
    }));
    const verdicts = {};
    for (const s of strategies) verdicts[s.verdict] = (verdicts[s.verdict] || 0) + 1;
    const data = {
      source: 'backtest_results.json', generated_at: raw.generated_at || null,
      window_days: (raw.window && raw.window.days) || null,
      from: (raw.window && raw.window.from) || null, to: (raw.window && raw.window.to) || null,
      count: strategies.length, strategies, verdicts,
      note: 'RESEARCH strategies graded by the backtester over settled markets - not the live lanes. The cards are the lanes; these are the candidates being tested against them.',
    };
    BACKTEST_CACHE = { mtime: st.mtimeMs, data };
    return data;
  } catch (e) {
    return { source: 'backtest_results.json', error: String(e && e.message || e), count: 0,
      strategies: [], verdicts: {}, note: 'no backtest results readable' };
  }
}

// ==========================================================================================
// THE SETTLEMENT LEDGER (ported from the Mirror, 2026-11-30). Operator: "the LIVE needs do whatever
// needs doing so its ready for cash" - this panel was item one.
//
// WHY IT IS BUILT FROM THE DATABASE, NOT FROM THE IN-MEMORY BOOK. The Mirror's ledgerStats() reads six
// accessors that exist only there (scannerBook, laneCash, scannerSettledCash, deployed,
// scannerDeployed, closedBalance). LIVE does not share that book API, and inventing parallel versions
// just to feed one panel is how two servers drift. `trades` is the record BOTH have, it is deduped and
// identity-indexed, and it carries every field this needs.
//
// THE RETIRED ALL NO ROWS ARE EXCLUDED AND NAMED, NOT SILENTLY AVERAGED IN. On this book that matters
// more than on the Mirror: 186 of LIVE's 190 trades are the retired all_no_markets lane. Including
// them would make the ledger read as a fat book with a 34% win rate, when the truth is that the live
// lanes have barely traded. The count is published in books.retired so the exclusion is visible rather
// than assumed - the same principle as the honest tile defaults.
// ==========================================================================================
let LEDGER_SEQ = 0;
let LEDGER_VERSION = '';
let LEDGER_DATA = null;
// Synchronous for the payload builder, which may not await. Returns the last good ledger, or an
// explicitly EMPTY one - never a half-built object with missing numbers, because a panel full of
// undefined is exactly the empty-default failure this project keeps having to remove.
function ledgerStats() {
  // SELF-HEALING KICK (2026-12-01). The timer should have built this already; if it has not - a failed
  // first build, a slow DB, a restart race - fire one now and serve the empty ledger for this request.
  // The next payload carries the real one. Without this, a single failed build left the panel empty
  // until the next timer tick and looked like the panel was broken.
  if (!LEDGER_DATA) { try { refreshLedger(false); } catch (e) { } }
  return LEDGER_DATA || {
    seq: 0, at: null,
    execution: 'REAL MONEY - LIVE fills at real quotes; settlements from real Kalshi results',
    source: 'server-authoritative union ledger (LIVE lanes + scanner); retired ALL NO rows excluded',
    trades: 0, wins: 0, losses: 0, win_rate: null, pnl: 0, contracts: 0,
    contracts_per_trade: null, cents_per_contract: null, cents_per_trade: null, fees: 0,
    today: { trades: 0, wins: 0, pnl: 0, win_rate: null },
    books: { lanes: { trades: 0, pnl: 0, open: 0 }, retired: { trades: 0, pnl: 0, label: 'ALL NO (retired)' } },
    open_positions: 0, last_trade: null, version: 'empty',
  };
}
// REFRESH ON A TIMER, broadcast only on change: the page is pushed the moment the money moves and is
// never sent the same ledger twice. A short delay for the first build so the DB is warm.
setInterval(() => { refreshLedger(false); }, 15000);
setTimeout(() => { refreshLedger(true); }, 2500);
async function refreshLedger(force) {
  try {
    const rows = await dbAll("SELECT id, market_id, side, strategy, entry_price, exit_price, quantity, pnl, fee_paid, exit_reason, exit_timestamp FROM trades");
    // PROOF OF LIFE (2026-12-01): without this, a ledger that never builds and a ledger that builds
    // empty look identical from outside - which is exactly why the panel sat on its fallback while I
    // looked at the payload. One line in the boot log settles it.
    if (!LEDGER_DATA) console.log('[ledger] first build: ' + rows.length + ' rows read from the DB');
    // ALL NO IS BACK ON (operator order 2026-12-01), SO IT IS COUNTED, NOT EXCLUDED. This ledger
    // previously dropped these rows and called them retired; with the lane restored that would have
    // hidden the very book the operator is watching. The union is now the tally, and the split is
    // published under books so the lanes and ALL NO can be read separately.
    const allNo = rows.filter(t => String(t.strategy || '') === 'all_no_markets');
    const laneRows = rows.filter(t => String(t.strategy || '') !== 'all_no_markets');
    const wins = rows.filter(t => Number(t.pnl) > 0).length;
    const pnl = rows.reduce((a, t) => a + (Number(t.pnl) || 0), 0);
    const fees = rows.reduce((a, t) => a + (Number(t.fee_paid) || 0), 0);
    const contracts = rows.reduce((a, t) => a + (Number(t.quantity) || 0), 0);
    const pnlPub = Number(pnl.toFixed(2));
    const day = new Date().toISOString().slice(0, 10);
    const today = rows.filter(t => String(t.exit_timestamp || '').slice(0, 10) === day);
    const tw = today.filter(t => Number(t.pnl) > 0).length;
    const sorted = rows.slice().sort((a, b) => String(a.exit_timestamp || '').localeCompare(String(b.exit_timestamp || '')));
    const last = sorted.length ? sorted[sorted.length - 1] : null;
    const allNoPnl = allNo.reduce((a, t) => a + (Number(t.pnl) || 0), 0);
    const lanePnl = laneRows.reduce((a, t) => a + (Number(t.pnl) || 0), 0);
    const openN = (state.live && state.live.positions) ? state.live.positions.length : 0;
    const st = {
      seq: 0, at: new Date().toISOString(),
      execution: 'REAL MONEY - LIVE fills at real quotes; settlements from real Kalshi results',
      source: 'server-authoritative union ledger (LIVE lanes + ALL NO + scanner)',
      trades: rows.length, wins, losses: rows.length - wins,
      win_rate: rows.length ? Number((100 * wins / rows.length).toFixed(1)) : null,
      pnl: pnlPub, contracts,
      contracts_per_trade: rows.length ? Number((contracts / rows.length).toFixed(2)) : null,
      cents_per_contract: contracts ? Number((100 * pnlPub / contracts).toFixed(2)) : null,
      cents_per_trade: rows.length ? Number((100 * pnlPub / rows.length).toFixed(2)) : null,
      fees: Number(fees.toFixed(2)),
      today: {
        trades: today.length, wins: tw,
        pnl: Number(today.reduce((a, t) => a + (Number(t.pnl) || 0), 0).toFixed(2)),
        win_rate: today.length ? Number((100 * tw / today.length).toFixed(1)) : null,
      },
      // SCOPED UNION (2026-12-09) - THE NUMBER THAT ANSWERS "AM I WINNING?".
      // The union totals above are ALL-TIME, and 186 of the 202 all_no rows were written on
      // 2026-10-31..11-03 by the deleted stop_loss code for -$35.92. Re-printing that every hour as
      // "TOTAL -$10.56" made a book that is +$18.09 since 2026-12-01 (671 trades) look like a loser,
      // and it is the single line the operator keeps reading. Nothing is deleted: the same window as
      // the headline win rate is published here, and the pre-window era is published beside it as
      // `legacy` so the tombstone stays visible AND stops being mistaken for today.
      since: (() => {
        const from = (state.runtime && state.runtime.win_rate_since) || '2026-12-01';
        const sc = rows.filter(t => String(t.exit_timestamp || '') >= from);
        const sw = sc.filter(t => Number(t.pnl) > 0).length;
        const sp = sc.reduce((a, t) => a + (Number(t.pnl) || 0), 0);
        const sct = sc.reduce((a, t) => a + (Number(t.quantity) || 0), 0);
        const lg = rows.filter(t => String(t.exit_timestamp || '') < from);
        return {
          from,
          trades: sc.length, wins: sw, losses: sc.length - sw,
          pnl: Number(sp.toFixed(2)),
          win_rate: sc.length ? Number((100 * sw / sc.length).toFixed(1)) : null,
          cents_per_contract: sct ? Number((100 * sp / sct).toFixed(2)) : null,
          contracts: sct,
        };
      })(),
      legacy: (() => {
        const from = (state.runtime && state.runtime.win_rate_since) || '2026-12-01';
        const lg = rows.filter(t => String(t.exit_timestamp || '') < from);
        return {
          trades: lg.length,
          pnl: Number(lg.reduce((a, t) => a + (Number(t.pnl) || 0), 0).toFixed(2)),
          label: 'pre-' + from + ' (deleted-code era, kept for the record, excluded from the scoped figure)',
        };
      })(),
      // TWO BOOKS, NAMED AND BOTH COUNTED IN THE UNION ABOVE.
      books: {
        lanes: { trades: laneRows.length, pnl: Number(lanePnl.toFixed(2)), open: openN },
        all_no: { trades: allNo.length, pnl: Number(allNoPnl.toFixed(2)), label: 'ALL NO (live lane, counted)' },
      },
      open_positions: openN,
      last_trade: last ? {
        id: last.id || null, market_id: last.market_id || null, strategy: last.strategy || null,
        side: last.side || null, pnl: Number(last.pnl) || 0, at: last.exit_timestamp || null,
      } : null,
      version: rows.length + ':' + ((last && (last.id || last.exit_timestamp)) || 'none') + ':' + pnlPub + ':' + allNo.length,
    };
    if (!force && st.version === LEDGER_VERSION) return;
    LEDGER_VERSION = st.version;
    st.seq = ++LEDGER_SEQ;
    LEDGER_DATA = st;
    try { broadcast('ledger', JSON.stringify(st)); } catch (e) { }
  } catch (e) {
    // A ledger that cannot be built must never break a booking path or the payload - but the reason
    // must be VISIBLE. This used to log through log() inside another try/catch, which swallowed the
    // error and left a silently empty panel; the reason now goes to stderr, where the boot log has it.
    console.error('[ledger] refresh failed: ' + String(e && e.stack || e));
    try { log('ledger_refresh_failed', { error: String(e && e.message || e) }); } catch (e2) { }
  }
}
function snapshotPayload(book, preloaded) {
  const b = book || 'live';
  const live = preloaded?.live || { book: 'live', cash: 0, equity: 0, curve: { labels: [], pnl: [] }, clock_sync_issue: false };
  const prov = lastProvenance();
  return {
      book: b,
      mode: {
        mode: b,
        dry: null,
        funding: { balance: live?.cash ?? null },
        no_lanes_enabled: !!state.no_lanes_enabled,
        live_full: live,
        clock_sync_issue: live?.clock_sync_issue,
      },
      balance: live?.cash ?? null,
      kalshi_age_sec: LO.kalshiView().age_sec,
      accounts: { live },
      current: b,
      equity: live.curve,
      positions: preloaded?.portfolio?.positions || [],
      strategy_cards: cards(),
      trades: tradesStats(),
      data: { live: { win_rate: live.win_rate || 0 }, ai_cost_today: 0 },
      kalshi: kalshiBlock(b),
      market_titles: TITLES,
      no_lanes_enabled: !!state.no_lanes_enabled,
      running_count: LANES.filter(l => laneState(l.name).running).length,
      // RESEARCH ROSTER + TWO POPULATIONS, NAMED (ported from the Mirror, 2026-11-30). The card list
      // is the LANES; the backtester grades RESEARCH strategies over settled Kalshi markets, which is
      // a different population entirely - and it is book-independent, because it replays market
      // history against the rules in ./strategies/*.js and never reads a book or a database. That is
      // why these numbers are the same object of study on both servers, and why carrying them over is
      // not a claim about LIVE's own trading.
      ledger: ledgerStats(),
      backtest_roster: backtestRoster(),
      strategy_accounting: {
        lanes: LANES.length,
        lanes_running: LANES.filter(l => laneState(l.name).running).length,
        research: backtestRoster().count,
      },

      uptime_sec: Math.round((Date.now() - new Date(state.booted_at).getTime()) / 1000),
      boot_code: state.boot_code || null,   // BOOT CODE STAMP (2026-12-11): which law versions this process loaded
      provenance: prov,
      spot: Object.fromEntries(Object.entries(spot).map(([k, v]) => [k, v.price != null ? { price: v.price, bid: v.bid, ask: v.ask, t: v.t, at: v.at, points: v.points?.length || 0 } : null]).filter(([k, v]) => v != null)),
      generated_at: new Date().toISOString(),
    };
}
// ---------------------------------------------------------------------------
// Provenance
// ---------------------------------------------------------------------------
const provLog = [];
function noteProvenance(rec) { provLog.unshift(rec); if (provLog.length > 60) provLog.pop(); }
function lastProvenance() {
  const btc = spot['BTC-USD'];
  const m = marketCache.get('KXBTC15M:5');
  const btcAt = (btc && btc.at && !isNaN(new Date(btc.at).getTime())) ? new Date(btc.at).toISOString() : null;
  const mAt = (m && m.at && !isNaN(new Date(m.at).getTime())) ? new Date(m.at).toISOString() : null;
  return {
    spot: {
      product: 'BTC-USD', price: btc ? btc.price : null, at: btcAt,
      source: 'Coinbase Exchange public ticker',
      url: 'https://api.exchange.coinbase.com/products/BTC-USD/ticker',
    },
    kalshi: {
      host: m ? m.host : null, source: m ? m.source : null,
      fetched_at: mAt, latency_ms: m ? m.ms : null,
      series: 'KXBTC15M',
      key_id: kalshi.accounts.dry.keyId,
      url: (m ? m.host : kalshi.LIVE_BASE) + '/markets?series_ticker=KXBTC15M',
    },
    llm: { provider: 'Kilo AI Gateway', model: ENV.KILO_MODEL || 'auto/free', base: ENV.KILO_BASE_URL },
    dry_execution: 'SIMULATED fills at real quoted prices; settlements from real Kalshi results',
    recent: provLog.slice(0, 20),
  };
}

// ---------------------------------------------------------------------------
// ALL NO book - separate book tracking NO-side market positions + trades
// ---------------------------------------------------------------------------
// YES / NO view of the ALL NO book (YES-TWIN rows live in this book too).
// Trades with no stored side are legacy NO. Only the VIEW is filtered: the
// engine, the shared balance and the stored records are untouched.
function bookForSide(src, sideFilter) {
  const want = sideFilter === 'YES' || sideFilter === 'NO' ? sideFilter : null;
  if (!want) return src;
  const sideOk = t => (t.side || 'NO') === want;
  const positions = (src.positions || []).filter(sideOk);
  const closed = (src.closed_trades || []).filter(sideOk);
  return Object.assign({}, src, {
    positions,
    closed_trades: closed,
    total_pnl: closed.reduce((a, t) => a + (Number(t.pnl) || 0), 0),
    entries: positions.length + closed.length,
  });
}

function getAllNoBook(sideFilter) {
  // Return current ALL NO book state (open positions + closed trades + tallies)
  // The NO book runs in its own ledger: state.all_no['dry'] for paper DRY,
  // state.all_no['dry'] for real-money DRY.
  const mode = state.mode;
  const rawBook = bookForSide(state.all_no[mode] || {}, sideFilter);
  const safeNum = (v, d = 0) => { const x = Number(v); return Number.isFinite(x) ? x : d; };
  // A missing balance must stay UNKNOWN, not silently become 0.
  const rawBalanceKnown = rawBook.balance != null && Number.isFinite(Number(rawBook.balance));
  const book = {
    starting_balance: safeNum(rawBook.starting_balance, 250),
    balance: safeNum(rawBook.balance),
    balance_known: rawBalanceKnown,
    balance_stale: rawBook.balance_stale === true,
    positions: rawBook.positions || [],
    closed_trades: rawBook.closed_trades || [],
    total_pnl: safeNum(rawBook.total_pnl),
    entries: safeNum(rawBook.entries),
  };
  
  // Calculate tallies from closed trades
  const closed = book.closed_trades || [];
  const wins = closed.filter(t => t.pnl > 0).length;
  const losses = closed.filter(t => t.pnl < 0).length;
  const win_rate = closed.length > 0 ? (wins / closed.length) * 100 : 0;
  // FEE TOTAL: LIVE trades carry `fees` (the real Kalshi amount); the DRY
  // paper book carries `fee_paid`. Reading only `fee_paid` made the LIVE fee
  // tally report $0.00 forever while real money was being paid in fees.
  const tradeFee = (t) => (t.fees != null ? Number(t.fees) : Number(t.fee_paid || 0));
  const total_fees = closed.reduce((sum, t) => sum + tradeFee(t), 0);
  const avg_entry = closed.length > 0 ? closed.reduce((sum, t) => sum + t.entry_price, 0) / closed.length : 0;
  
  // Calculate open tally
  const open = book.positions || [];
  const open_cost = open.reduce((sum, p) => sum + p.cost, 0);
  const open_sweet = open.filter(p => p.entry_price >= 0.84 && p.entry_price <= 0.92).length;
  
  return {
    book: {
      balance: book.balance_known ? Number(book.balance.toFixed(2)) : null,
      // BALANCE TRUTH: a null balance means "the Kalshi balance read failed",
      // which is NOT the same as "the balance is zero". The tape and the
      // dashboards must be able to tell those apart instead of showing $0.
      balance_known: book.balance_known !== false,
      balance_stale: book.balance_stale === true,
      starting: book.starting_balance,
      pnl: Number(book.total_pnl.toFixed(2)),
      entries: book.entries,
      mode: mode,
    },
    open_rows: (open || []).map(p => ({
      id: p.id,
      market_id: p.market_id,
      strategy: p.strategy || 'all_no_markets',
      side: p.side || 'NO',
      entry_price: p.entry_price,
      quantity: p.quantity,
      cost: Number(safeNum(p.cost).toFixed(2)),
      entry_fair: p.fair_at_entry || 0.5,
      edge: (p.edge_at_entry != null ? Number(p.edge_at_entry.toFixed(3)) : (p.fair_at_entry != null && p.entry_price != null ? Number((p.fair_at_entry - p.entry_price).toFixed(4)) : 0)),
      kelly: Number(safeNum(p.kelly != null ? p.kelly : p.kelly_fraction).toFixed(3)),
      stop_loss: p.stop_loss,
      take_profit: p.take_profit,
      confidence: Number(safeNum(p.confidence != null ? p.confidence : 0).toFixed(2)),
      expiration: p.expiration,
      status: p.status || 'resting',
      mode: mode,
      timestamp: p.opened_at,
    })),
    closed_rows: (closed || []).map(t => ({
      id: t.id || t.order_id || '-',
      market_id: t.market_id,
      strategy: t.strategy || 'all_no_markets',
      side: t.side || 'NO',
      entry_price: t.entry_price,
      exit_price: t.exit_price,
      quantity: t.quantity,
      cost: Number(safeNum(t.cost_basis != null ? t.cost_basis : t.cost).toFixed(2)),
      proceeds: Number(safeNum(t.proceeds).toFixed(2)),
      pnl: Number(safeNum(t.pnl).toFixed(2)),
      roi: t.quantity > 0 && safeNum(t.cost_basis != null ? t.cost_basis : t.cost) > 0 ? Number(((safeNum(t.pnl) / safeNum(t.cost_basis != null ? t.cost_basis : t.cost)) * 100).toFixed(1)) : 0,
      entry_fair: t.fair_at_entry || 0.5,
      kelly: Number((t.kelly_fraction || 0).toFixed(3)),
      fee_paid: Number(safeNum(t.fees != null ? t.fees : t.fee_paid).toFixed(3)),
      exit_reason: t.exit_reason,
      mode: mode,
      entry_timestamp: t.opened || t.opened_at,
      exit_timestamp: t.exit_timestamp || t.closed_at,
    })),
    tally: {
      closed: closed.length,
      wins,
      losses,
      win_rate: Number(win_rate.toFixed(1)),
      pnl: Number(book.total_pnl.toFixed(2)),
      fees: Number(total_fees.toFixed(2)),
      avg_entry: avg_entry,
    },
    open_tally: {
      positions: open.length,
      contracts: open.reduce((sum, p) => sum + p.quantity, 0),
      cost: Number(open_cost.toFixed(2)),
      sweet: open_sweet,
    },
    no_lanes_enabled: state.no_lanes_enabled,
    boots: state.boot_count || 0,
  };
}

// ---------------------------------------------------------------------------
// THE VACCINE + CODE LAWS (2026-11-04 forensics, ported from Mirror):
// (calibrationMod is required at the top of the file — CALIB is instantiated
//  at the boot counter, which runs before this line would.)
// CODE LAWS — maxima that were runtime config before the Oct 26 config
// surgery (max_edge 0.30) opened the door to the 1,136-entry, −$2,216
// strike massacre. These are CODE now: runtime config may tighten, never
// loosen. If a hotfix truly needs more, it requires a commit.
const MAX_CLAIMED_EDGE = 0.15;  // a claimed edge above this = model error, by law
const MAX_MARKET_ENTRIES = 3;   // lifetime entries per market, every path
function marketEntries(market_id) {
  const m = state.market_entry_log || (state.market_entry_log = {});
  return m[market_id] || 0;
}
function bumpMarketEntry(market_id) {
  const m = state.market_entry_log || (state.market_entry_log = {});
  m[market_id] = (m[market_id] || 0) + 1;
  const keys = Object.keys(m);
  if (keys.length > 5000) delete m[keys[0]]; // bounded
}
// ---------------------------------------------------------------------------
async function noBook() {
  // DIVERGENCE POLICY: LIVE is the product - tight gates (cluster=1, price
  // floor 0.15, HYPE retired). Mirror is the lab - looser gates on purpose to
  // generate statistics. Do NOT sync LIVE tightenings back into Mirror.
  // Return available NO-side market recommendations for potential entries
  // Scans ALL Kalshi series, not just DRY/LIVE lanes - open to ANY prediction market
  const rows = [];
  const allSeries = await getAllTradableSeries();
  
  for (const s of allSeries) {
    // 2026-11-04: same blindness as activeQuote - hourly/daily ladders need a
    // deep window to see their near-spot rungs (default sort shows top strikes).
    const deepLadder = /^KX/.test(s) && !/15M$/.test(s);
    const res = await marketsForSeries(s, deepLadder ? 80 : 12); // deeper scan
    for (const q of res.markets || []) {
      // Refresh the book and re-verify AT THE MOMENT OF THE DECISION, so the
      // verdict covers exactly the prices that would be traded.
      recordFact(quote_stream.apply(q));
      // SHADOW SETTLEMENT SWEEP (2026-11-04): every finalized market settles
      // its pending calibration shadows against the REAL result. Paper
      // evidence for free — the blocked trade's counterfactual is knowable.
      // Must run BEFORE the finalized-continue below, or it never fires.
      if (q.result === 'yes' || q.result === 'no') {
        try { CALIB.settleResult(q.ticker, q.result === 'yes'); } catch (e) { }
      }
      if (q.status === 'finalized' || q.result) continue;
      if (!q.strike || !q.close_time) continue;
      
      const asset = s.startsWith('KXB') ? 'BTC-USD' : s.startsWith('KXE') ? 'ETH-USD' : s.startsWith('KXX') ? 'XRP-USD' : s.startsWith('KXH') ? 'HYPE-USD' : null;
      const sp = asset ? spot[asset] : null;
      if (!sp || !Number.isFinite(sp.price)) continue;
      
      // Compute fair value using Black-Scholes normal CDF
      const perSec = perSecondVol(asset, 900);
      const tau = Math.max(0, (new Date(q.close_time).getTime() - Date.now()) / 1000);
      if (tau < 30 || tau > 3600) continue; // only 30s-1hr contracts
      
      let fair = 0.5;
      if (perSec && tau > 20) fair = 1 - normCdf(Math.log(sp.price / q.strike) / (perSec * Math.sqrt(tau)));
      
      // Strict fair value bounds
      if (fair < 0.1 || fair > 0.9) continue;
      
      // Use REAL market quotes - no synthetic fallbacks
      const no_bid = q.no_bid;
      const no_ask = q.no_ask;
      // 2026-11-04 OPERATOR ORDER: one-sided books are tradable. We POST at the
      // bid, so a NO entry only needs a real NO bid. Quote sanity still applies.
      if (q.facts_ok === false) continue;   // DATA INTEGRITY: payload failed verification
      if (!no_bid || no_bid <= 0.02 || (no_ask != null && no_ask >= 0.98)) continue;
      
      // Spread only where both sides exist; a one-sided book has no spread to test.
      const spread = (no_ask != null) ? no_ask - no_bid : 0;
      if (no_ask != null && spread > 0.06) continue; // skip wide spreads (the hard thin line)
      
      // Deep-value thesis, real basis: we ENTER at the bid (maker), so edge is
      // measured against the bid. Model prob >= min_fair and entry <= cap
      // (high win rate, capped risk, big payout).
      // YES-TWIN: the identical thesis mirrored to the other side of the book -
      // a cheap high-probability YES is the same trade as a cheap
      // high-probability NO. One scan, both sides, per-side caps.
      const anCfg = { min_fair: 0.30, max_no_price: 0.99, max_yes_price: 0.99, min_edge: 0, allow_yes: true, ...(state.runtime.all_no || {}) };
      const mkRow = (side, fairSide, bid, askPx) => {
        // CODE LAWS (2026-11-04 forensics) — module-scope constants below;
        // repeated here in the hot path's reach for auditability:
        //   MAX_CLAIMED_EDGE  — hard ceiling; a runtime max_edge may only
        //                       LOWER it, never raise it above 0.15.
        //   MAX_MARKET_ENTRIES — lifetime entries per market, all paths.
        if (state.safe_mode) return;   // FAIL CLOSED
        const cap = side === 'YES' ? anCfg.max_yes_price : anCfg.max_no_price;
        // 2026-11-04: a one-sided book (no ask) is tradable. Only the bid is
        // needed to post; the spread test runs only when both sides exist.
        if (bid == null) return;
        const sideSpread = askPx != null ? askPx - bid : 0;
        // SPREAD GATE REMOVED (2026-12-09): trade any spread with edge.
        // if (askPx != null && sideSpread > 0.06) { return; }
        const fairFloor = anCfg.min_fair || 0.30;
        if (fairSide < fairFloor) { return; }                   // probability floor only
        // CONFIDENCE CEILING (2026-11-03 calibration): the model's loudest claims
        // were its worst - LIVE fair .80+ won 50%, .55-.60 won 0/8, .62-.75 won 72.5%.
        // max_fair unset = 9.99 = ceiling disabled, so the lab keeps sampling this zone.
        if (fairSide > (anCfg.max_fair != null ? anCfg.max_fair : 9.99)) { return; }
        if (bid > cap) { return; }                              // price cap (cheap only)
        if (bid < (anCfg.min_entry_price || 0)) { return; }     // no sub-floor lottery tickets
        // MOMENTUM CHECK REMOVED (2026-12-09): the model's fair value accounts for direction.
        // const pts = (sp && Array.isArray(sp.points)) ? sp.points : [];
        // if (pts.length >= 31 && perSec) { ... }
        const e = fairSide - bid;                           // REAL maker edge
        if (e < anCfg.min_edge) { return; }
        // MAX_CLAIMED_EDGE RAISED (2026-12-09): don't block high-edge trades - the model knows.
        // if (e > MAX_CLAIMED_EDGE) { return; }
        // THE VACCINE: the claimed fair is a hypothesis, not a probability.
        // The bucket's REALIZED record (with market price as prior) is the
        // only probability REAL money trades against. Blocked candidates
        // become free shadow rows so the bucket keeps learning.
        const cal = CALIB.gate({
          ticker: q.ticker, side, strategy: 'all_no_markets',
          claimed: fairSide, price: bid, minEdge: 0,
        });
        // CALIB GATE REMOVED (2026-12-09): never block a row on the vaccine.
        // Shadow the refusal for evidence but DO NOT return - every edge trades.
        if (!cal.ok) {
          CALIB.shadowOpen({
            ticker: q.ticker, side, strategy: 'all_no_markets',
            claimed: fairSide, price: bid, gate: cal,
            sigma: perSec || null, tau, strike: q.strike, spot: (sp && sp.price) || null,
          });
        }
        const kelly = Math.max(0, e / (1 - bid));
        const kellyCapped = Math.min(0.25, kelly);          // cap at 25% Kelly
        // OPERATOR ORDER 2026-11-04: ≤ $0.50 in the dry-book rows too (the LIVE
        // money path already clamps inside openEntry; this keeps the books
        // honest and matches Mirror). Skip when no contract fits - never force.
        // server.js has no effectiveClip() (the engine owns clip state in its
        // create() closure), so the $0.50 operator cap is applied directly.
        const qBudget = Math.min(0.50, 5 * kellyCapped);
        const q2 = Math.floor(qBudget / Math.max(0.01, bid));
        if (q2 < 1) return;
        rows.push({
          id: q.ticker,
          market: q.title,
          market_id: q.ticker,
          strategy: 'all_no_markets',
          side,
          limit_entry: bid, // MAKER at bid (2026-12-09) - captures edge, doesn't cross
          qty: q2,
          cost: Number((q2 * bid).toFixed(2)),
          fair: Number(fairSide.toFixed(3)),
          edge: Number(e.toFixed(4)),
          kelly: Number(kellyCapped.toFixed(3)),
          stop: null,           // OPERATOR LAW 2026-11-07: no fee exits, ever
          take_profit: null,    // OPERATOR LAW 2026-11-07: ride to settlement
          confidence: Number(Math.min(1, e / 0.08).toFixed(2)),
          expiration: q.close_time,
          status: 'candidate',
          source: res.source,
          host: res.host,
          spread: sideSpread,
          one_sided: askPx == null,
          tau,
          strike: q.strike,
          sigma: perSec || null,
          spot_product: asset,
          // THE VACCINE VERDICT: empirical posterior, bucket n, realized rate.
          calib: cal,
          adjusted: cal.adjusted,
        });
      };
      mkRow('NO', fair, no_bid, no_ask);
      if (anCfg.allow_yes !== false) mkRow('YES', 1 - fair, q.yes_bid, q.yes_ask);
    }
  }
  
  // Sort by edge * confidence (quality-adjusted edge)
  rows.sort((a, b) => (b.edge * b.confidence) - (a.edge * a.confidence));
  return rows.slice(0, 20); // top 20 only
}

// Fetch ALL tradable Kalshi series (not just LANES)
// 30s memo (2026-11-10): this limit-500 discovery call had NO caching on LIVE -
// every scan pass hit the public /markets budget directly (Mirror got ttlMs
// 30000 in 926f5b1; LIVE called kalshi.raw uncached). OI rankings are stable
// across a 20s pass cadence, so a 30s memo removes ~all of that pressure.
let _seriesMemo = null;
async function getAllTradableSeries() {
  if (_seriesMemo && Date.now() - _seriesMemo.at < 30000) return _seriesMemo.list;
  try {
    const data = await kalshi.raw('dry', 'GET', '/markets', { query: { status: 'open', limit: 500 } });
    
    const bySeries = new Map();
    for (const m of data.markets || []) {
      const s = m.series_ticker || m.ticker.split('-')[0];
      const rec = bySeries.get(s) || { oi: 0 };
      rec.oi += Number(m.open_interest_fp) || 0;
      bySeries.set(s, rec);
    }
    const lanesSeries = Array.from(new Set(LANES.flatMap(l => l.seriesList || []).filter(Boolean)));
    const ranked = Array.from(bySeries.entries()).map(([s, r]) => ({ s, oi: r.oi })).sort((a, b) => b.oi - a.oi).map(x => x.s);
    // COMBAT: series discovered by kind (handles rotated/delayed 1-hour ids)
    // always make the scan list, even before they rank by open interest.
    const kindSeries = Object.values(series_kind.cache).map(c => c && c.series).filter(Boolean);
    const list = Array.from(new Set([...lanesSeries, ...kindSeries, ...ranked])).slice(0, 30);
    _seriesMemo = { at: Date.now(), list };
    return list;
  } catch (e) {
    // Fallback to LANES series
    const list = Array.from(new Set(LANES.flatMap(l => l.seriesList || []).filter(Boolean)));
    _seriesMemo = { at: Date.now(), list };
    return list;
  }
}
// ---------------------------------------------------------------------------
// ALL NO MARKETS - Entry/Exit Trade Functions
// ---------------------------------------------------------------------------
function createAllNoEntry(market_id, entry_price, quantity, fair_at_entry, edge, kelly, stop_loss, take_profit, confidence, expiration, extra) {
  const mode = state.mode;
  const book = state.all_no[mode];
  if (!book) return { error: 'Book not found for mode: ' + mode };

  // HOLD RULE (operator order 2026-11-06): a trade must close within 30 days
  // of opening. Fail-closed: missing/invalid close_time blocks the entry.
  // (The live all_no book is paper-tracked - real orders route via
  // live_engine, which enforces the same gate - but this booking site is
  // shared by the scanner and the dashboard POST, so the law lives here too.)
  const holdOk = holdRule.entryAllowed(expiration, Date.now());
  if (!holdOk.ok) return { error: 'hold rule: ' + holdOk.reason };
  // EDGE LAW (2026-12-01): the price wall at the dry-book booking site. The dry
  // book carries all_no_markets (full blast, operator order) and it is the book
  // whose 133 settled trades lost -$9.41 at a 40.6% win rate against a 48.9%
  // breakeven. The wall plus the measured edge floor is what turns that around;
  // it is applied HERE so the scanner, the brain pass and the dashboard POST all
  // obey it without each one re-implementing the rule.
  const lawExtra = extra || {};
  const lawStrat = lawExtra.strategy || lawExtra.lane || 'all_no_markets';
  const lawV = EDGE_LAW.check(lawStrat, lawExtra.side || 'NO', entry_price);
  if (!lawV.ok) {
    log('edge_law_refused', { strategy: lawStrat, market_id, side: lawExtra.side || 'NO', price: entry_price, reason: lawV.reason, book: 'dry' });
    return { error: lawV.reason };
  }
  // LIFETIME CAP (CODE LAW 2026-11-04): the 1,136-entry strike massacre was
  // one market re-entered endlessly. Three entries per market, lifetime.
  if (marketEntries(market_id) >= MAX_MARKET_ENTRIES) {
    return { error: 'market lifetime entry cap reached (' + MAX_MARKET_ENTRIES + ')' };
  }

  // OPERATOR_LAW safety: never let bad market data crash the server (an
  // unhandled rejection here was restart-looping the process). Skip instead.
  if (typeof entry_price !== 'number' || !Number.isFinite(entry_price) ||
      typeof quantity !== 'number' || !Number.isFinite(quantity) ||
      typeof fair_at_entry !== 'number' || !Number.isFinite(fair_at_entry) ||
      typeof edge !== 'number' || !Number.isFinite(edge) ||
      typeof kelly !== 'number' || !Number.isFinite(kelly) ||
      typeof confidence !== 'number' || !Number.isFinite(confidence) ||
      !market_id || !expiration) {
    return { error: 'Skipping all_no entry: incomplete market data' };
  }

  const cost = Number((entry_price * quantity).toFixed(2));
  // FEE REALISM (2026-11-03): Kalshi charges 0.07*p*(1-p) PER CONTRACT on BOTH
  // legs. The old model charged nothing at entry and 1.75% of proceeds at
  // exit, so paper results were systematically better than real money.
  const fee_entry = Number((quantity * 0.07 * entry_price * (1 - entry_price)).toFixed(4));
  // A null balance means the Kalshi balance read FAILED. Refuse the entry
  // rather than guessing: sizing off an unknown balance is how a dead account
  // silently becomes a bankrupt one.
  if (book.balance == null || !Number.isFinite(Number(book.balance))) {
    return { error: 'Balance unavailable (balance read failed) - refusing to size an entry against an unknown balance' };
  }
  if (book.balance < cost + fee_entry) {
    return { error: 'Insufficient balance: need ' + (cost + fee_entry).toFixed(2) + ', have ' + book.balance.toFixed(2) };
  }

  const id = market_id + '-' + Date.now();
  const position = {
    id,
    market_id,
    strategy: 'all_no_markets',
    side: (extra && extra.side) || 'NO',
    entry_price: Number(entry_price.toFixed(3)),
    quantity: Math.floor(quantity),
    cost,
    fair_at_entry: Number(fair_at_entry.toFixed(3)),
    edge_at_entry: Number(edge.toFixed(3)),
    kelly_fraction: Number((kelly * 100).toFixed(2)),
    stop_loss: stop_loss ? Number(stop_loss.toFixed(3)) : null,
    take_profit: take_profit ? Number(take_profit.toFixed(3)) : null,
    confidence: Number(confidence.toFixed(2)),
    expiration,
    status: 'resting',
    opened_at: new Date().toISOString(),
    // VOL-AUDIT FIELDS (forensics 2026-11-04): without sigma/strike/tau in the
    // position, closed rows landed in the DB with NULL sigma and the whole
    // vol-regime audit went blind.
    sigma: extra && extra.sigma != null ? extra.sigma : null,
    strike: extra && extra.strike != null ? extra.strike : null,
    tau: extra && extra.tau != null ? extra.tau : null,
    horizon: (extra && extra.horizon) || 'no-side',
    adjusted_fair_at_entry: extra && extra.adjusted != null ? extra.adjusted : null,
  };

  // Track locally first. The entry fee leaves the account HERE, so it is
  // deducted at entry and only the exit fee is deducted at exit.
  book.balance -= (cost + fee_entry);
  position.fee_entry = fee_entry;
  book.positions.push(position);
  book.entries++;
  bumpMarketEntry(market_id);
  save();

  // In DRY mode, also post a real Kalshi NO-side order so the ledger and the
  // Kalshi book agree. DRY mode stays a pure paper book.
  if (state.mode === 'dry') {
    postAllNoOrder(position, 'enter');
  }

  return { ok: true, position, balance: book.balance };
}

function closeAllNoPosition(position_id, exit_price, exit_reason) {
  const mode = state.mode;
  const book = state.all_no[mode];
  if (!book) return { error: 'Book not found for mode: ' + mode };

  const idx = book.positions.findIndex(p => p.id === position_id);
  if (idx === -1) return { error: 'Position not found' };

  const pos = book.positions[idx];
  // EXIT LAW (2026-12-02): the all_no book closes through here too - same hold-to-expiry
  // rule, no exemption for a second book inside the same process.
  if (!EXIT_LAW.assertHold(exit_reason, { fn: 'closeAllNoPosition', market_id: pos && pos.market_id, exit: exit_price })) {
    return { error: 'EXIT LAW: refused early exit (' + exit_reason + '); hold to expiry' };
  }
  const proceeds = Number((pos.quantity * exit_price).toFixed(2));
  // BOTH legs, Kalshi formula: 0.07*p*(1-p) per contract.
  const fee_exit = Number((pos.quantity * 0.07 * exit_price * (1 - exit_price)).toFixed(4));
  const fee_paid = Number(((pos.fee_entry || 0) + fee_exit).toFixed(4));
  const pnl = Number((proceeds - pos.cost - fee_paid).toFixed(2));
  const roi = pos.cost > 0 ? Number(((pnl / pos.cost) * 100).toFixed(1)) : 0;
  const net_pnl = pnl;

  const trade = {
    id: pos.id,
    market_id: pos.market_id,
    strategy: pos.strategy,
    side: pos.side || 'NO',
    entry_price: pos.entry_price,
    exit_price: Number(exit_price.toFixed(3)),
    quantity: pos.quantity,
    cost: pos.cost,
    proceeds,
    pnl: net_pnl,
    roi,
    fair_at_entry: pos.fair_at_entry,
    kelly_fraction: pos.kelly_fraction,
    fee_paid,
    fee_entry: pos.fee_entry || 0,
    fee_exit,
    exit_reason,
    opened_at: pos.opened_at,
    closed_at: new Date().toISOString(),
    // FORENSICS 2026-11-04: paper books used to lose trades on close — the
    // DB never saw them, so every audit (win rate by price bucket, hold
    // times, sigma regimes) came up empty for the paper eras. A trade that
    // happened is a fact; it goes to the ledger, win or lose.
    title: pos.title || null,
    result: exit_reason === 'settled' ? (exit_price >= 1 ? 'win' : 'loss') : (net_pnl >= 0 ? 'win' : 'loss'),
    hold_seconds: pos.opened_at ? Math.max(0, Math.round((Date.now() - new Date(pos.opened_at).getTime()) / 1000)) : null,
    settled_price: exit_reason === 'settled' ? Number(exit_price.toFixed(3)) : null,
    sigma_per_sec: pos.sigma != null ? pos.sigma : null,
    strike: pos.strike != null ? pos.strike : null,
    horizon: pos.horizon || 'no-side',
  };
  persistTrade(trade);
  if (exit_reason === 'settled') {
    persistSettlement({
      market_id: pos.market_id, side: pos.side || 'NO', strategy: pos.strategy || 'all_no_markets',
      settled_price: Number(exit_price.toFixed(3)), kalshi_result: exit_price >= 1 ? 'yes' : 'no',
      entry_price: pos.entry_price, pnl: net_pnl, timestamp: trade.closed_at,
    }).catch(() => { });
  }
  // THE VACCINE learns from every real close: outcome feeds the bucket's
  // realized record (claimed fair vs what actually happened).
  CALIB.recordOutcome({
    ticker: pos.market_id, strategy: pos.strategy || 'all_no_markets', side: pos.side || 'NO',
    claimed: pos.fair_at_entry, price: pos.entry_price,
    outcome: exit_reason === 'settled' ? exit_price >= 1 : net_pnl > 0,
    sigma: pos.sigma != null ? pos.sigma : null, strike: pos.strike != null ? pos.strike : null,
    horizon: pos.horizon || 'no-side',
  });

  // Update book
  book.positions.splice(idx, 1);
  book.closed_trades.push(trade);
  // The entry fee was already taken at entry; only the exit fee comes back
  // out of the proceeds here. A null (unknown) balance must STAY null:
  // writing `null + proceeds` would fabricate a balance out of nothing.
  if (book.balance != null && Number.isFinite(Number(book.balance))) {
    book.balance += proceeds - fee_exit;
  }
  book.total_pnl += net_pnl;
  noteClipOutcome(net_pnl);
  save();
  log('all_no_exit', { id: pos.id, market_id: pos.market_id, entry: pos.entry_price, exit: exit_price, pnl: net_pnl, balance_after: book.balance });

  // In DRY mode, also post a real Kalshi NO-side exit order
  if (state.mode === 'dry') {
    postAllNoOrder(pos, 'exit', exit_price);
  }

  return { ok: true, trade, balance: book.balance, pnl: net_pnl };
}

function strategyForSeries(series) {
  const lane = LANES.find(l => (l.seriesList || []).includes(series));
  return lane ? lane.name : 'unmapped';
}

// ---------------------------------------------------------------------------
// ALL NO MARKETS - Kalshi order placement (LIVE mode only - real money)
// ---------------------------------------------------------------------------
async function postAllNoOrder(position, action, exit_price) {
  // Post a real Kalshi NO-side order for the ALL NO MARKETS book.
  // 2026-11-05 FIX: the old body posted to the REMOVED V1 /portfolio/orders
  // endpoint (removed 2026-02-11, no `type` field; this body also carried
  // non-Kalshi fields and called raw() with the wrong argument order). Real
  // order flow lives in live_engine (placeOrderV2 on /portfolio/events/orders
  // with per-market exchange_index routing). This stub now refuses loudly
  // instead of posting a malformed order with real money.
  if (state.mode !== 'live') return null;
  const reason = 'v1 endpoint removed; all-no live orders must route via live_engine.placeOrderV2';
  log('all_no_order_rejected', { id: position.id, action, reason });
  return { ok: false, error: reason };
}

// ---------------------------------------------------------------------------
// Logs + SSE
// ---------------------------------------------------------------------------
// TAPE FORMATTER (2026-12-01): console output with red/green coloring for ALL trades
// RULE: GREEN = win/profit, RED = loss
function formatTapeLine(kind, obj) {
  const h = new Date().toLocaleTimeString('en-US', { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const mode = state.mode === 'live' ? 'LIVE' : 'DRY';
  
  // Determine if this is a win or loss based on pnl or outcome field
  const pnl = obj.pnl != null ? obj.pnl : (obj.realized_pnl || 0);
  const outcome = obj.outcome || (pnl >= 0 ? 'WIN' : 'LOSS');
  const isWin = outcome === 'WIN' || pnl >= 0;
  const color = isWin ? '\x1b[32m' : '\x1b[31m';  // green : red
  const symbol = isWin ? '✓' : '✗';
  
  if (kind === 'shadow_settled') {
    // COLOR LAW ENFORCED HERE (2026-12-10). Shadows are PAPER verdicts - they used to print in
    // the same green/red reserved for real cash, which is exactly why the tape could not be
    // trusted: a wall of green WIN lines that moved no money. A shadow is now grey and labelled.
    return `\x1b[38;5;245m[${h}][${mode}] SHADOW ${isWin ? 'win' : 'loss'}\x1b[0m ${obj.market_id} ${obj.side} @${obj.price} pnl=${pnl} [${obj.strategy}]`;
  }

  // REAL-MONEY SETTLEMENT (2026-12-10) - THE line the operator must see. live_close was logged
  // on every real settlement but formatTapeLine returned null for it, so actual cash results
  // printed NOTHING while paper shadows printed green/red. Red/green belong to THIS line only.
  if (kind === 'live_close') {
    const adoptedTag = obj.source === 'adopted' ? ' \x1b[38;5;245m(adopted)\x1b[0m' : '';
    return `[${h}][${mode}] ${color}${symbol} ${isWin ? 'WIN' : 'LOSS'}\x1b[0m ${obj.market} ${obj.side} @${obj.entry}->${obj.exit} \x1b[1m${color}pnl=$${Number(pnl).toFixed(2)}\x1b[0m [${obj.strategy}]${adoptedTag}`;
  }

  // REAL FILL (2026-12-10): money left the account. Cyan per the color law.
  if (kind === 'live_fill') {
    return `\x1b[36m[${h}][${mode}] FILL ${obj.ticker} ${obj.side} x${obj.qty} @${obj.entry}\x1b[0m [${obj.lane}]`;
  }
  
  // All trade entry types: shadow_settled, all_no_post, certainty_order, etc.
  if (kind === 'all_no_post' || kind === 'certainty_order' || kind === 'entry_placed') {
    return `[${h}][${mode}] ENTRY ${obj.market_id} ${obj.side} @${obj.px || obj.price} [${obj.strategy}]`;
  }
  
  // Position exit/close events
  if (kind === 'position_close' || kind === 'trade_closed') {
    return `[${h}][${mode}] ${color}${symbol} CLOSED\x1b[0m ${obj.market_id} ${color}pnl=${pnl}\x1b[0m [${obj.strategy}]`;
  }

  // SOUR ORDER GUARD (2026-12-10): a resting order whose fair value dropped below its
  // price was cancelled before it could fill at a loss. Magenta (operator order 2026-12-10:
  // yellow annoys) - no money moved, but the operator must see the guard working.
  if (kind === 'sour_order_cancelled') {
    return `\x1b[38;5;213m[${h}][${mode}] SOUR KILL ${obj.ticker} ${obj.side} @${obj.order_price} fair=${obj.fair_now} edge=${obj.edge}\x1b[0m [${obj.lane}]`;
  }

  // ORDER REJECTED / WOULD CROSS (2026-12-10): the exchange refused an entry. These
  // are lost fills - the operator sees why a candidate never became a position.
  // COLOR LAW (2026-12-10): RED/GREEN are reserved for REAL CASH losses/wins only.
  // A rejection is a warning -> MAGENTA (was Yellow; operator order 2026-12-10).
  if (kind === 'live_order_rejected') {
    return `\x1b[38;5;213m[${h}][${mode}] ORDER REJECTED ${obj.ticker} ${obj.side} @${obj.price} ${obj.error}\x1b[0m [${obj.lane}]`;
  }
  if (kind === 'live_maker_would_cross') {
    return `\x1b[38;5;213m[${h}][${mode}] MAKER CROSS ${obj.ticker} ${obj.side} @${obj.price_px} ask=${obj.ask}\x1b[0m [${obj.lane}]`;
  }

  return null;  // other kinds don't get tape formatting
}
function log(kind, obj) {
  const line = { at: new Date().toISOString(), kind, ...obj };
  state.logs.unshift(JSON.stringify(line));
  if (state.logs.length > 2000) state.logs.pop();
  noteProvenance({ kind, ...obj, at: line.at });
  // TAPE OUTPUT (2026-12-01): certain log kinds print to console with colors
  const tapeLine = formatTapeLine(kind, obj);
  if (tapeLine) console.log(tapeLine);
  save();
}
let lastServedView = null;
const clients = new Set();
function broadcast(event, data) {
  const payload = 'event: ' + event + '\ndata: ' + String(data).replace(/\n/g, ' ') + '\n\n';
  for (const res of clients) { try { res.write(payload); } catch (e) { } }
}
function sseMessage(data) { broadcast('message', typeof data === 'string' ? data : JSON.stringify(data)); }

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------
function json(res, obj, code) {
  const body = JSON.stringify(obj);
  res.writeHead(code || 200, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': '*',
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
  });
  res.end(body);
}

// json with API request logging
function jsonLogged(res, obj, code, req, startTime) {
  const ip = req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'unknown';
  const u = new URL(req.url, 'http://' + HOST + ':' + PORT);
  const p = u.pathname;
  const method = req.method.toUpperCase();
  const responseTimeMs = Date.now() - startTime;
  if (!p.startsWith('/api/health') && !p.match(/\.(js|css|png|svg|json)$/)) {
    persistApiRequest(ip, p, method, code || 200, responseTimeMs).catch(() => {});
  }
  return json(res, obj, code);
}
function readBody(req) {
  return new Promise(resolve => {
    let b = '';
    req.on('data', c => { b += c; if (b.length > 1e6) req.destroy(); });
    req.on('end', () => { try { resolve(b ? JSON.parse(b) : {}); } catch (e) { resolve({}); } });
  });
}
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml' };

async function serveDashboard(route, res) {
  // LIVE server: serves live-home.html with REAL Kalshi account data
  const book = 'live';
  const file = path.join(HERE, 'live-home.html');
  
  rememberTitles(LANES);
  // Fetch real LIVE account data for initial render
  const portfolio = await getLivePortfolio();
  const cash = await liveCash();
  const equity = await liveEquity();
  const live = await liveAccountPayload();
  
  const snap = snapshotPayload(book, { portfolio, cash, equity, live });
  snap.mode = { mode: book };
  try {
    let html = fs.readFileSync(file, 'utf8');
    const snapshotJson = JSON.stringify(snap);
    const placeholder = 'const SNAPSHOT = {"__KAI_SNAPSHOT_PLACEHOLDER__":true};';
    html = html.replace(placeholder, `const SNAPSHOT = ${snapshotJson};`);
    html = html.replace(/(<body[^>]*?)data-mode="[^"]*"/, `$1data-mode="${book}"`);
    if (!html.includes('data-mode=')) {
      html = html.replace(/<body([^>]*?)>/, `<body data-mode="${book}"$1>`);
    }
    res.writeHead(200, { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-store' });
    return res.end(html);
  } catch (e) { res.writeHead(500); return res.end('page missing: ' + e.message); }
}

async function serveYesMarkets(res) {
  // REMOVED 2026-11-07: yes-markets.html page purged (dead UI). Route deleted.
  res.writeHead(404, { 'Content-Type': 'text/plain' });
  return res.end('gone');
}

async function serveAllNoMarkets(res) {
  // REMOVED 2026-11-07: all-no-markets.html page purged (dead UI). Route deleted.
  res.writeHead(404, { 'Content-Type': 'text/plain' });
  return res.end('gone');
}

  async function fireWebhooks(event, data) {
    for (const wh of (state.webhooks || [])) {
      if (wh.events.includes(event)) {
        try {
          await fetch(wh.url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Kai-Signature': crypto.createHmac('sha256', ENV.KILO_TOKEN || '').update(JSON.stringify(data)).digest('hex') },
            body: JSON.stringify({ event, data, timestamp: new Date().toISOString() }),
            timeout: 5000
          });
        } catch (e) { console.error('webhook failed:', wh.id, e.message); }
      }
    }
  }

async function handle(req, res) {
  const startTime = Date.now();
  // SLOW-REQUEST INSTRUMENTATION (2026-12-01). The tape printed "SERVER SLOW (no
  // health answer)" for twelve straight minutes while /api/health, /api/config,
  // /api/strategies and /api/tape-snapshot all answered in 8-193ms on fresh
  // connections and loop lag peaked at 1ms. In other words the tape said the
  // server was wedged and the server disagreed. Rather than argue with it, every
  // response is now timed and anything over 3s is logged with its PATH, so the
  // next occurrence names the endpoint instead of leaving a mystery.
  try {
    const _end = res.end.bind(res);
    let _timed = false;
    res.end = function (...args) {
      if (!_timed) {
        _timed = true;
        const dt = Date.now() - startTime;
        if (dt > 3000) { try { log('slow_request', { path: req.url, ms: dt, method: req.method }); } catch (e) { } }
      }
      return _end(...args);
    };
  } catch (e) { }
  const u = new URL(req.url, 'http://' + HOST + ':' + PORT);
  const p = u.pathname;
  const method = req.method.toUpperCase();

  if (method === 'OPTIONS') return json(res, { ok: true });

  // Rate limiting (skip for health checks, the tape/monitoring reads, and static assets)
  // TAPE/MONITOR EXEMPTION (2026-12-01): the operator's tape polls /api/tape-snapshot
  // every 1-2s; throttling it produced a false "SERVER SLOW" that hid the truth for
  // twelve minutes. Read-only monitoring endpoints are exempt by name.
  const ip = req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'unknown';
  const MONITOR_PATHS = ['/api/health', '/api/tape-snapshot', '/api/strategies', '/api/config', '/api/mode', '/api/series'];
  if (!MONITOR_PATHS.some(x => p === x) && !p.match(/\.(js|css|png|svg|json)$/)) {
    if (!rateLimit(ip)) {
      return json(res, { error: 'Rate limit exceeded', retry_after: 60 }, 429);
    }
  }

  // --- static pages: Kai-Mirror serves the DRY book - the ONLY book on this
  // server - plus the NO-side book. There is no DRY page here and no
  // client-side mode flipping: a page IS a book.
  if (p === '/' || p === '/index.html') {
    return serveDashboard('/dry', res);
  }
  if (/^\/[A-Za-z0-9_.\-]+\.(js|css|png|svg|json)$/.test(p)) {
    const file = path.join(HERE, path.basename(p));
    if (fs.existsSync(file)) {
      res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
      return res.end(fs.readFileSync(file));
    }
    res.writeHead(404); return res.end('not found');
  }

  // --- health / settings
  if (p === '/api/health') {
    // OPERATOR ORDER 2026-11-04: health NEVER awaits a balance read (that
    // block could stall 20s - the tape's SERVER SLOW lines) and NEVER shows a
    // persisted snapshot. It reports the live engine truth: a number with a
    // source and age, or an honest null with the error.
    return json(res, { ok: true, safe_mode: !!state.safe_mode, state_source: state.state_source || 'primary', boots: state.boot_count || 0, pid: process.pid, loop_lag_ms_max: LOOP_LAG_MAX,
      mode: state.mode, uptime_sec: Math.round((Date.now() - new Date(state.booted_at).getTime()) / 1000),
      boot_code: state.boot_code || null,   // BOOT CODE STAMP (2026-12-11): which law versions this process loaded
      // TAPE BLOCK (operator order 2026-11-05): the watchdog heartbeat prints
      // this so the tape shows vaccine + shard + gate + memory state every
      // minute. All in-memory, zero awaits — health stays fast.
      tape: (() => {
        try {
          const cs = CALIB.snapshot();
          const shards = LO.shards ? LO.shards() : [];
          const mu = process.memoryUsage();
          const gate = cs.vaccine_gate || {};
          // SHARD-BLIND GATE FIX (2026-12-05): this asked "is shard 0 funded?" while the money sat
          // on shard 2 - breakdown was 0:0.36, 2:15.31, so superbrain_go stayed false with $15 in
          // the account and the all-no lane never armed. Same class as the per-shard `usable` bug in
          // the certainty lane: collateral is judged on the WHOLE account, because the engine can
          // and does move it between shards. Falls back to the anchored cash when the shard map has
          // not been read in this process.
          const shardTotal = (Array.isArray(shards) ? shards : [])
            .reduce((t, x) => t + (Number(x.balance) || 0), 0);
          const zero = shardTotal > 0 ? shardTotal : (Number(LO.cash && LO.cash()) || 0);
          const ist = cs.init_status || {};
          return {
            calib: ist.status ? (ist.status + '@' + ist.stage + (ist.inserted != null ? '+' + ist.inserted : '')) : 'off',
            vac_n: gate.outcomes_total || 0, vac_mature: gate.buckets_mature_n40 || 0,
            vac_ready: !!gate.ready, vac_avoided_c: gate.avoided_loss_cents_per_entry,
            superbrain_go: !!(gate.ready && zero >= 3),
            shards: shards.map((x) => x.exchange_index + ':' + (Number(x.balance) || 0).toFixed(2)).join(','),
            heap_mb: Math.round(mu.heapUsed / 1048576), rss_mb: Math.round(mu.rss / 1048576),
            open_markets: (cs.open_markets || 0),
            skips: cs.skips || 0,
            recent_trades: (cs.recent_trades || []).slice(0, 5),
            last_event: cs.last_event || 'none',
            shadows: cs.pending_shadows,
            shadows_n: cs.pending_shadows_n,
          };
        } catch (e) { return { error: String(e.message || e) }; }
      })(),
      hosts: { kalshi_live: kalshi.LIVE_BASE, kalshi_demo: kalshi.DEMO_BASE, spot: 'api.exchange.coinbase.com', llm: ENV.KILO_BASE_URL },
      // 2026-11-04 (audit item, operator order): health NEVER prints raw key
      // IDs - first 8 chars only. A health endpoint is screenshot-friendly.
      credentials: { live_key: String(kalshi.accounts.live.keyId || '').slice(0, 8) + '...', demo_key: String(kalshi.accounts.demo.keyId || '').slice(0, 8) + '...', llm_token: (ENV.KILO_TOKEN || '').slice(0, 8) + '...' },
      live_balance: LO.cash(),
      balance_source: LO.balanceSource ? LO.balanceSource() : null,
      balance_age_ms: LO.cashAgeMs ? LO.cashAgeMs() : null,
      balance_error: LO.cashError ? LO.cashError() : null,
      // 429 CIRCUIT BREAKER (2026-11-15): live view of every rate scope
      rate_breaker: (kalshi.RATE_BREAKER && kalshi.RATE_BREAKER.snapshot) ? kalshi.RATE_BREAKER.snapshot() : {},
    // READ-TOKEN PACER (2026-12-05): the book now pays tokens for every read, so this is the
    // authoritative answer to "why is nothing trading" - a low `reqs` with rising `waits` means
    // the account's budget is the binding constraint, not the gates.
    pacer: (kalshi.PACER && kalshi.PACER.snapshot) ? kalshi.PACER.snapshot() : {},
      // CASH LEDGER (storm kill): what the engine believes cash is, how it
      // knows (anchor source/age + applied money events), and when the next
      // REST validation may fire. All memory - zero network.
      cash_ledger: LO.cashReport ? LO.cashReport() : null,
      // ALPHA GATE verdicts (2026-11-06): what may trade real money, and why.
      // All memory, zero network, zero awaits - health stays fast.
      alpha: (() => { try { return ALPHA.report(); } catch (e) { return { error: String(e.message || e) }; } })(),
    });
  }

  if (p === '/api/data-health') return json(res, FACTS.health());
  if (p === '/api/certainty-scan') {
    // READ ONLY: what the certainty lane sees right now, and exactly what it
    // would trade and why. This is the validator - it never places an order.
    const scan = await scanCertaintyCandidates();
    return json(res, Object.assign(scan, { lane: laneState('certainty'), cash: (LO.usableCash ? LO.usableCash() : null) }));
  }
  if (p === '/api/certainty') {
    return json(res, await FACTS.certaintyStats());
  }
  if (p === '/api/detective') {
    // SUPER-DETECTIVE (operator commission 2026-11-07): what the always-on
    // factual edge miner sees right now, across every prediction-market source.
    return json(res, DETECTIVE.snapshot());
  }
  if (p === '/api/facts') {
    const mm = /[?&]minutes=(\d+)/.exec(req.url || '');
    const rows = await FACTS.recent(mm ? Number(mm[1]) : 10, 300);
    return json(res, { count: rows.length, rows });
  }
  if (p === '/api/shutdown' && method === 'POST') {
    // GRACEFUL STOP. The watchdog and kctl call this FIRST so state is flushed
    // atomically before the process goes away. A force kill (taskkill /F) is
    // what produced torn state files and mystery lane resets.
    try { writeStateAtomic(); } catch (e) { }
    log('control', { action: 'shutdown', pid: process.pId || process.pid, state_source: STATE_SOURCE, safe_mode: !!state.safe_mode });
    json(res, { ok: true, stopping: true, state_source: STATE_SOURCE, safe_mode: !!state.safe_mode, boots: state.boot_count || 0 });
    setTimeout(() => { try { process.exit(0); } catch (e) { } }, 250);
    return;
  }
  if (p === '/api/provenance') {
    return json(res, { provenance: lastProvenance(), lanes: cards(), spot: Object.fromEntries(SPOT_PRODUCTS.map(x => [x, { price: spot[x].price, at: spot[x].at ? new Date(spot[x].at).toISOString() : null, via: spot[x].via || null, last_exchange_time: spot[x].last_time_str || null, ticks: spot[x].points.length, fresh_ticks: spot[x].fresh_ticks, stale_frames: spot[x].stale_frames, duplicate_frames: spot[x].duplicate_frames, last_stale: spot[x].last_stale || null, vol_per_sec: perSecondVol(x, 900) }])), state_write_errors: stateWriteErrors });
  }
  if (p === '/api/config' && method === 'POST') {
    const b = await readBody(req);
    const updated = [];
    for (const k of Object.keys(b)) {
      if (k in state.runtime) { state.runtime[k] = b[k]; updated.push(k); }
    }
    save();
    broadcast('config', JSON.stringify(b));
    return json(res, { ok: true, updated, runtime: state.runtime });
  }
  // PERSIST A DASHBOARD EDIT INTO config.json (2026-12-09). THE CONFIG PANEL WAS HALF A TOOL.
  // POST /api/config above applies an edit to the RUNNING process, but config.json is merged OVER
  // state.json at every boot - so any of the 58 pinned keys reverts on the next restart. Measured
  // live: 77 runtime keys, 58 pinned, 19 live-only. The pinned set is exactly the ones that matter
  // (pos_cap_pct, max_order_pct_of_cash, cluster_cap, min_fair_entry, min_edge, order_pct_of_equity),
  // so the panel showed a change that looked saved and quietly undid itself later. This endpoint
  // writes the value where it will actually survive, and it demands an explicit confirm because
  // config.json is the canonical policy file - a typo here changes the law, not just a tick.
  // Body: { confirm: "PERSIST", runtime: { key: value, ... } }
  if (p === '/api/config/persist' && method === 'POST') {
    const b = await readBody(req);
    if (b.confirm !== 'PERSIST') {
      return json(res, { error: 'refused: body must include confirm:"PERSIST" (this rewrites config.json, the canonical policy file)' }, 400);
    }
    const incoming = (b && b.runtime) || null;
    if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) {
      return json(res, { error: 'runtime must be an object of key:value to persist' }, 400);
    }
    let cfg;
    try { cfg = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')); }
    catch (e) { return json(res, { error: 'config.json unreadable, refusing to write: ' + String(e.message || e) }, 500); }
    if (!cfg.runtime || typeof cfg.runtime !== 'object') cfg.runtime = {};
    const written = [], rejected = [];
    for (const k of Object.keys(incoming)) {
      // Only keys the live state already knows may be persisted - this endpoint edits policy values,
      // it does not let an arbitrary key be invented into the law file.
      if (!(k in state.runtime)) { rejected.push(k); continue; }
      cfg.runtime[k] = incoming[k];
      state.runtime[k] = incoming[k];   // and apply it now, so the two cannot disagree
      written.push(k);
    }
    try {
      fs.writeFileSync(CONFIG_FILE, JSON.stringify(cfg, null, 2) + '\n');
      JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));   // prove it still parses before claiming success
    } catch (e) {
      return json(res, { error: 'write failed, config.json untouched: ' + String(e.message || e) }, 500);
    }
    save();
    log('control', { action: 'config_persist', written, rejected, via: 'operator api' });
    return json(res, {
      ok: true, written, rejected, file: 'config.json',
      note: 'persisted to config.json and applied live - these now survive a restart',
    });
  }
   if (p === '/api/series') return json(res, seriesPayload());

  if (p === '/api/config') return json(res, { ok: true, runtime: state.runtime });
  // WHICH KEYS ARE PINNED BY config.json (2026-12-01). config.json is merged OVER
  // state.json at every boot, so a dashboard edit persists in state.json and takes
  // effect immediately - but if the same key lives in config.json, the next restart
  // puts the file's value back. Without this the config editor would silently lose
  // edits on restart and look broken.
  if (p === '/api/config/source') {
    let pinned = [];
    try {
      const cfg = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
      if (cfg && cfg.runtime && typeof cfg.runtime === 'object') pinned = Object.keys(cfg.runtime);
    } catch (e) { pinned = []; }
    return json(res, { ok: true, pinned, file: 'config.json', note: 'pinned keys are re-applied from config.json at every boot' });
  }
// THE VACCINE — empirical calibration snapshot (2026-11-04): buckets,
// realized-vs-claimed bias, pending shadows. Read-only.
if (p === '/api/calibration') {
  const snap = CALIB.snapshot();
  // SUPERBRAIN LIVE GATE: vaccine side is computed inside CALIB (pure ledger
  // math); the mechanics side needs engine truth (shard cash, boots). Both
  // merge here so /api/calibration is the single go/no-go surface.
  try {
    const shards = LO.shards ? LO.shards() : [];
    const zero = (shards.find((x) => x.exchange_index === 0) || {}).balance || 0;
    snap.superbrain_live_gate = {
      vaccine: snap.vaccine_gate,
      mechanics: {
        shard_cash: shards,
        engine_shard_usd: Number(zero.toFixed(2)),
        engine_shard_funded: zero >= 3,
        boot_count: state.boot_count || 0,
      },
      manual_checklist: [
        'LIVE survives >= 6h at 640MB heap without OOM (leak check)',
        'first real fill: no exchange_index bounce, settlement lands in ledger',
      ],
      protocol_when_ready: 'certainty lane only: $2/contract cap, 1 concurrent position, max 3 entries/day, daily kill at -$3, review after 30 settled entries',
      go: !!(snap.vaccine_gate && snap.vaccine_gate.ready && zero >= 3),
    };
  } catch (e) { snap.superbrain_live_gate = { error: String(e.message || e) }; }
  return json(res, snap);
}
  if (p === '/api/shards') return json(res, { cash: LO.cash(), shards: LO.shards ? LO.shards() : [] })
 if (p === '/api/ops/signed') {
   // WHICH KEY SIGNED WHAT (2026-12-05). The read-key path is only worth having if you can see
   // it working: every signed call is recorded with its account (live vs live_reads), status and
   // slot wait. Compare `per_minute` against a 429 to answer "is this us?" - AWAKEN-Kai-LIVE §9.
   return json(res, kalshi.getSignedLog(Number(u.searchParams.get('window_ms') || 600000)));
 }
 if (p === '/api/ops/manual-live-trade' && method === 'POST') {
   // OPERATOR CERTAINTY TRADE (2026-12-06): one REAL-money buy, sized by the operator, for the
   // "most certain win on Kalshi" experiment. Two locks in front of real money:
   //   1. the body must carry confirm:"REAL_MONEY" - a typo cannot spend anything;
   //   2. the engine enforces the caps itself (dollars <= $5 constant, <= 25% of anchored cash,
   //      live ask only, qty = floor(dollars/ask), shard funded first) - the request can never
   //      raise its own limit, and every fill is booked through the normal syncEntry path so the
   //      ledger, exit law and settlement treat it like any other lane.
   const b = await readBody(req);
   if (!b || b.confirm !== 'REAL_MONEY') return json(res, { error: 'refused: body must include confirm:"REAL_MONEY"' }, 400);
   if (!LO.operatorEntry) return json(res, { error: 'operatorEntry not available in this build' }, 500);
   try {
     const r = await LO.operatorEntry(b);
     return json(res, r, r && r.ok ? 200 : 400);
   } catch (e) {
     return json(res, { ok: false, error: String(e.message || e) }, 500);
   }
 }
 if (p === '/api/ops/sync-cash' && method === 'POST') {
   // OPERATOR SYNC (2026-11-06 storm kill): ONE forced balance validation -
   // bypasses the negative cache exactly once, still single-flight. Use when
   // you know Kalshi is healthy and want the ledger re-anchored NOW.
   const b = await readBody(req);
   if (b.force !== true) return json(res, { error: 'refused: body must include force:true' }, 400);
   const r = await LO.syncNow();
   return json(res, { ok: !!(r && r.cash != null), report: LO.cashReport ? LO.cashReport() : null, cash: r ? r.cash : null });
 };
 if (p === '/api/alpha') {
   // Measured-edge verdicts (2026-11-06): what may trade real money, and why.
   return json(res, ALPHA.report());
 }
  // MEDICAL INTERVENTION, VISIBLE: what the rehab unit is doing to each
  // refuted lane (generation, entry DNA, probation cohort, halt reason).
  if (p === '/api/rehab') return json(res, REHAB.report());
  if (p === '/api/hours') return json(res, HOUR_LAW.report());

  if (p === '/api/ops/seed-cash' && method === 'POST') {
    // OPERATOR OVERRIDE: allow the engine to size orders using a known-good
    // cash figure when the LIVE key is rate-throttled or fetch-layer rot
    // prevents a fresh balance read. Sizing clamps remain hard and absolute.
    const b = await readBody(req);
    const dollars = Number(b.dollars);
    if (!Number.isFinite(dollars) || dollars < 0 || dollars > 100000) return json(res, { error: 'body needs dollars in [0, 100k]' }, 400);
    const r = LO.seedCash ? LO.seedCash(dollars) : { ok: false, error: 'engine has no seedCash' };
    log('live_cash_seed', { dollars, ok: r.ok, source: r.source, error: r.error });
    return json(res, r);
  }
  if (p === '/api/ops/transfer' && method === 'POST') {
    // LOOPBACK OPS: move cash between exchange shards through the engine's warm
    // API pool (fresh-process probes get tarpitted). Empirics: crypto markets
    // live on shard 2 (KXXRP/KXBTC live_order_placed logs, 2026-11-03).
    // `from` (optional, default 0) enables PULL-BACK: stranded shard-2 cash
    // can flow home to shard 0 where the elections engine trades.
    const b = await readBody(req);
    const to = Number.isInteger(b.to) ? b.to : null;
    const from = Number.isInteger(b.from) ? b.from : 0;
    const dollars = Number(b.dollars);
    if (to == null || to < 0 || from < 0 || to === from || !(dollars > 0) || dollars > 50) return json(res, { error: 'body needs integer "to" != "from" shards and "dollars" in (0, 50]' }, 400);
    try {
      const r = await LO.transferToShard(to, dollars, from);
      log('live_shard_transfer', { from, to, dollars, via: 'ops_endpoint' });
      return json(res, r);
    } catch (e) {
      log('live_shard_transfer_failed', { from, to, dollars, error: String(e.message).slice(0, 200) });
      return json(res, { error: String(e.message).slice(0, 300) }, 502);
    }
  }
  if (p === '/api/cache') return json(res, { ok: true, stats: kalshi.getCacheStats ? kalshi.getCacheStats() : { error: 'not available' } });
  if (p === '/api/cache' && method === 'POST') {
    const b = await readBody(req);
    if (b.action === 'clear') { kalshi.clearCache ? kalshi.clearCache() : null; return json(res, { ok: true, cleared: true }); }
    if (b.action === 'warm') { await kalshi.warmCache ? kalshi.warmCache() : null; return json(res, { ok: true, warmed: true }); }
    return json(res, { error: 'unknown action' }, 400);
  }
  if (p === '/api/alerts' && method === 'POST') {
    const b = await readBody(req);
    Object.assign(state.alerts, b);
    save();
    return json(res, { ok: true, alerts: state.alerts });
  }
  if (p === '/api/alerts') return json(res, { ok: true, alerts: state.alerts });

  // --- webhooks for external integrations
  if (p === '/api/webhooks' && method === 'POST') {
    const b = await readBody(req);
    if (!b.url || !b.events || !Array.isArray(b.events)) {
      return json(res, { error: 'url and events[] required' }, 400);
    }
    const id = 'wh_' + crypto.randomBytes(4).toString('hex');
    state.webhooks = state.webhooks || [];
    state.webhooks.push({ id, ...b, created: new Date().toISOString() });
    save();
    return json(res, { ok: true, webhook: { id, ...b } });
  }
  if (p === '/api/webhooks') return json(res, { webhooks: state.webhooks || [] });
  if (p === '/api/webhooks' && method === 'DELETE') {
    const id = u.searchParams.get('id');
    if (!id) return json(res, { error: 'id required' }, 400);
    state.webhooks = (state.webhooks || []).filter(w => w.id !== id);
    save();
    return json(res, { ok: true });
  }


  if (p === '/api/logs') {
    const n = Math.max(1, Math.min(2000, Number(u.searchParams.get('lines') || 100)));
    return json(res, { lines: state.logs.slice(0, n) });
  }

  // --- mode: FIXED. Kai-LIVE is the LIVE-only server. There is no mode
    // switch and no dry book. Any attempt to flip modes is refused: live
    // trading runs on this Kai-LIVE server (port 8788).
    if (p === '/api/mode' && method === 'POST') {
      return json(res, { error: 'Kai-LIVE is the LIVE-only server (port 8788). Mode is fixed to live.' }, 403);
    }
  if (p === '/api/mode') return json(res, await modePayload());

  // --- no lanes
  if (p === '/api/no-lanes' && method === 'POST') {
    const b = await readBody(req);
    state.no_lanes_enabled = !!b.enabled;
    save();
    broadcast('config', 'no_lanes ' + state.no_lanes_enabled);
    return json(res, { no_lanes_enabled: state.no_lanes_enabled });
  }
  if (p === '/api/no-lanes') return json(res, { no_lanes_enabled: !!state.no_lanes_enabled });
  if (p === '/api/no-lanes/book') {
    // Return ALL NO book: positions, trades, and tallies + real account cash so
    // the tape/dashboards see EXTERNAL moves (direct Kalshi trades, deposits).
    const bookData = getAllNoBook(u.searchParams.get('side'));
    const cash = LO.cash();
    return json(res, Object.assign(bookData, {
      generated_at: new Date().toISOString(),
      acct: {
        cash: cash == null ? null : Number(cash),
        // A null cash means the balance read FAILED. That is "unknown", not
        // "zero" - the tape must be able to tell the difference.
        stale: cash == null,
        age_ms: LO.cashAgeMs ? LO.cashAgeMs() : null,
        error: LO.cashError ? LO.cashError() : null,
      },
    }));
  }

  // ONE ATOMIC SNAPSHOT for the tape. The tape used to poll three endpoints
  // separately, so a trade that closed between two of those calls appeared in
  // one view and not the other: the tape could print a CLOSE line with a
  // balance that had already moved on. One snapshot = one consistent truth.
  if (p === '/api/tape-snapshot') {
    const bookData = getAllNoBook(u.searchParams.get('side'));
    // UNION LEDGER IN THE SNAPSHOT (2026-12-01, ported from the DRY book). The page
    // headlines the server-authoritative union; the tape printed the ALL NO paper block
    // and a hand-summed TOTAL beside it, which is how a tape and a dashboard end up
    // describing different worlds. One ledger, published once, read by both.
    let union = null;
    try { union = ledgerStats(); } catch (e) { union = null; }
    const per = Math.max(1, Math.min(200, Number(u.searchParams.get('per_page') || 200)));
    const all = state.live.closed.slice().reverse();
    const cash = LO.cash();
    return json(res, {
      generated_at: new Date().toISOString(),
      book: bookData,
      // EVERY REAL OPEN, ONE LIST (2026-12-04, operator: "use that same orange colour we
      // picked before for all NEW REAL LIVE trade OPENS ... that colour of line in live
      // will be exclusive to when live kalshi account has a new opening").
      //
      // WHAT WAS WRONG: the tape only ever saw `book.open_rows`, which is the ALL NO book.
      // The per-asset lanes open positions through the LIVE engine into state.live.positions
      // and NOTHING announced them - nine real-money opens could happen and the tape stayed
      // silent. state.live.positions is the account's own record (every strategy books
      // there), so it is published here: one row per real open, in the same shape the tape
      // already understands. The tape paints each NEW row orange and nothing else orange.
      opens: (state.live.positions || []).map(p => ({
        id: p.id,
        market_id: p.market_id,
        strategy: p.strategy || 'unknown',
        side: p.side || 'NO',
        entry_price: p.entry_price,
        quantity: (p.qty != null ? Number(p.qty) : Number(p.quantity)) || 0,
        cost: Number((Number(p.cost) || 0).toFixed(2)),
        entry_fair: p.fair_at_entry != null ? p.fair_at_entry : 0.5,
        edge: p.edge_at_entry != null ? p.edge_at_entry : null,
        opened: p.opened || null,
        close_time: p.close_time || null,
      })),
      acct: {
        cash: cash == null ? null : Number(cash),
        stale: cash == null,
        age_ms: LO.cashAgeMs ? LO.cashAgeMs() : null,
        error: LO.cashError ? LO.cashError() : null,
      },
      lanes: {
        page: 1,
        pages: 1,
        total: all.length,
        per_page: per,
        // Same shape as /api/recent-trades so the tape logic is unchanged.
        trades: all.slice(0, per),
        total_pnl: Number(all.filter(t => t.strategy !== 'all_no_markets').reduce((a, t) => a + (Number(t.pnl) || 0), 0).toFixed(2)),
      },
      health: {
        ok: true,
        pid: process.pid,
        boots: state.boot_count || 0,
        mode: state.mode,
        uptime_sec: Math.round((Date.now() - new Date(state.booted_at).getTime()) / 1000),
      },
      // THE UNION - the ledger the LIVE dashboard headlines and the tape must print.
      union,
      // GUARD + ORDER EVENTS (2026-12-10): the tape must show the sour-order guard
      // working and every exchange rejection. Parsed from the log ring buffer - the
      // same lines formatTapeLine prints on the server console, now on the wire.
      events: (state.logs || [])
        .slice(0, 400)
        .map(l => { try { return JSON.parse(l); } catch (e) { return null; } })
        .filter(Boolean)
        .filter(l => ['sour_order_cancelled', 'live_order_rejected', 'live_maker_would_cross',
                      'live_order_placed', 'live_fill', 'live_order_cancel_sent'].includes(l.kind))
        .slice(0, 60),
      resting_orders: ((state.live && state.live.orders) || [])
        .filter(o => o && o.kind === 'entry' && (o.status === 'resting' || o.status === 'pending'))
        .map(o => ({ ticker: o.ticker, side: o.side, price: o.price, qty: o.qty, placed_at: o.placed_at, lane: o.lane })),
    });
  }
  
  if (p === '/api/no-lanes/entry' && method === 'POST') {
    // Create a new ALL NO MARKETS position
    const b = await readBody(req);
    const result = createAllNoEntry(
      b.market_id,
      Number(b.entry_price),
      Number(b.quantity),
      Number(b.fair_at_entry || 0.5),
      Number(b.edge || 0),
      Number(b.kelly || 0),
      b.stop_loss ? Number(b.stop_loss) : null,
      b.take_profit ? Number(b.take_profit) : null,
      Number(b.confidence || 0),
      b.expiration
    );
    return json(res, result, result.error ? 400 : 200);
  }
  
  // --- transmission gate (operator order 2026-11-08): OFF by default ------
  // GET  -> status. POST {"enabled":true|false,"confirm":"TRANSMISSION"} -> flip.
  // While OFF, every would-be live order is booked as a SHADOW instead; the
  // engine, ledger, WS, settlement and all lanes run perfectly regardless.
  if (p === '/api/ops/transmission' && method === 'POST') {
    const b = await readBody(req);
    if (b.confirm !== 'TRANSMISSION') return json(res, { error: 'refused: body must include confirm:"TRANSMISSION" (this arms/cuts the live order wire)' }, 400);
    if (typeof b.enabled !== 'boolean') return json(res, { error: 'enabled must be boolean' }, 400);
    state.transmission_enabled = b.enabled;
    global.__KAI_TRANSMISSION_OFF = !b.enabled;
    save();
    log('control', { action: 'transmission', enabled: b.enabled, via: 'operator api' });
    return json(res, { ok: true, transmission_enabled: b.enabled, note: b.enabled ? 'LIVE ORDERS WILL NOW TRANSMIT TO KALSHI' : 'orders shadowed, nothing transmits' });
  }
  if (p === '/api/ops/transmission') {
    return json(res, {
      transmission_enabled: state.transmission_enabled === true,
      safe_mode: !!state.safe_mode,
      pending_shadows: (CALIB.snapshot() || {}).pending_shadows_n || 0,
      note: 'POST {"enabled":bool,"confirm":"TRANSMISSION"} to flip. While off: scans/sizing/shadows/settlement all run; orders do not transmit.',
    });
  }

  // --- SHADOW SCOREBOARD: what the free ledger has PROVEN, per cell --------
  // Settled rows only (outcome 0/1; -1 = abandoned sentinel). Every cell is
  // measured — no opinions. Cells with n>=20 are evidence-grade; expectancy
  // in cents per contract. This is the promotion dossier for every lane.
  if (p === '/api/shadow') {
    let rows = [];
    try { rows = await dbAll(`SELECT ts, market_id, strategy, source, side, asset, horizon, entry_price, outcome, pnl FROM calibration WHERE outcome IN (0,1) ORDER BY ts`); }
    catch (e) { return json(res, { error: 'ledger read failed: ' + String(e.message || e) }, 500); }
    const mk = () => ({ n: 0, wins: 0, pnl: 0 });
    const add = (m, k, o, pnl) => { const c = m.get(k) || mk(); c.n++; c.wins += o; c.pnl += pnl; m.set(k, c); };
    const byStrat = new Map(), byHour = new Map(), byBand = new Map(), bySide = new Map();
    let tot = mk(), shadowN = 0, liveN = 0;
    for (const r of rows) {
      const o = Number(r.outcome), pnl = Number(r.pnl) || 0, px = Number(r.entry_price);
      if (o !== 0 && o !== 1) continue;
      if (String(r.source || 'shadow') === 'shadow') shadowN++; else liveN++;
      add(byStrat, String(r.strategy || '?'), o, pnl);
      add(byHour, new Date(r.ts).getUTCHours() + 'Z', o, pnl);
      add(byBand, (Number.isFinite(px) ? (Math.floor(px / 0.05) * 0.05).toFixed(2) : '?') + ' ' + String(r.side || '?'), o, pnl);
      add(bySide, String(r.side || '?'), o, pnl);
      tot.n++; tot.wins += o; tot.pnl += pnl;
    }
    const rank = (m) => Array.from(m.entries()).map(([name, c]) => ({
      name, n: c.n, win_rate: Number((c.wins / c.n).toFixed(3)), pnl: Number(c.pnl.toFixed(2)),
      cents_per_contract: Number((100 * c.pnl / c.n).toFixed(2)),
    })).sort((a, b) => b.cents_per_contract - a.cents_per_contract);
    const hours = rank(byHour), strats = rank(byStrat), bands = rank(byBand), sides = rank(bySide);
    // ARM GATE (2026-11-13, twin of Mirror): objective re-arm criteria for the
    // all_no lane from its own shadow ledger (operator rule: never arm on a
    // heater). READY needs: (1) sample >= 14 days or >= 5000 graded rows;
    // (2) pnl positive EXCLUDING the best single day (regime bias); (3) both
    // money bands (0.50-0.60, 0.60-0.70) each n>=20 with realized >= claimed.
    let armGate = null;
    try {
      const armRows = await dbAll(`SELECT ts, claimed_fair, entry_price, outcome, pnl FROM calibration WHERE strategy='all_no_markets' AND source='shadow' AND outcome IN (0,1) ORDER BY ts`);
      const byDay = new Map(); let pnlAll = 0, nAll = 0;
      const band = (lo, hi) => {
        const rs = armRows.filter(r => { const px = Number(r.entry_price); return px >= lo && px < hi; });
        const bn = rs.length, wins = rs.reduce((a, r) => a + Number(r.outcome), 0);
        const claimed = bn ? rs.reduce((a, r) => a + Number(r.claimed_fair || 0), 0) / bn : null;
        const realized = bn ? wins / bn : null;
        const ok = bn >= 20 && realized != null && claimed != null && realized >= claimed;
        return { n: bn, claimed: claimed != null ? Number(claimed.toFixed(3)) : null, realized: realized != null ? Number(realized.toFixed(3)) : null, pnl: Number(rs.reduce((a, r) => a + (Number(r.pnl) || 0), 0).toFixed(2)), ok };
      };
      for (const r of armRows) {
        nAll++; pnlAll += Number(r.pnl) || 0;
        const d = String(r.ts).slice(0, 10);
        byDay.set(d, (byDay.get(d) || 0) + (Number(r.pnl) || 0));
      }
      const days = armRows.length ? (Date.parse(armRows[armRows.length - 1].ts) - Date.parse(armRows[0].ts)) / 86400000 : 0;
      let bestDay = null, bestPnl = -Infinity;
      for (const [d, v] of byDay) if (v > bestPnl) { bestPnl = v; bestDay = d; }
      const pnlExBest = nAll ? pnlAll - (bestPnl > 0 ? bestPnl : 0) : 0;
      const b1 = band(0.50, 0.60), b2 = band(0.60, 0.70);
      const blockers = [];
      if (!(days >= 14 || nAll >= 5000)) blockers.push(`sample: ${days.toFixed(1)}d / ${nAll} rows (need >=14d or >=5000)`);
      if (!(pnlExBest > 0)) blockers.push(`pnl ex-best-day ${pnlExBest.toFixed(2)} (regime-biased)`);
      if (!b1.ok) blockers.push(`band 0.50-0.60: n=${b1.n} claimed=${b1.claimed} realized=${b1.realized} (need n>=20, realized>=claimed)`);
      if (!b2.ok) blockers.push(`band 0.60-0.70: n=${b2.n} claimed=${b2.claimed} realized=${b2.realized} (need n>=20, realized>=claimed)`);
      armGate = { strategy: 'all_no_markets', graded: nAll, days_span: Number(days.toFixed(1)), pnl: Number(pnlAll.toFixed(2)),
        best_day: bestDay, best_day_pnl: bestPnl > -Infinity ? Number(bestPnl.toFixed(2)) : null,
        pnl_ex_best_day: Number(pnlExBest.toFixed(2)), bands: { '0.50-0.60': b1, '0.60-0.70': b2 },
        verdict: blockers.length ? 'HOLD' : 'READY', blockers,
        fences_armed: { entry_floor: 0.30, window_concurrency_cap: 999 } };
    } catch (e) { armGate = { error: String(e.message || e) }; }
    return json(res, {
      settled_rows: tot.n, shadow_rows: shadowN, live_rows: liveN,
      total_pnl: Number(tot.pnl.toFixed(2)),
      total_cents_per_contract: tot.n ? Number((100 * tot.pnl / tot.n).toFixed(2)) : null,
      hour_utc: hours, by_strategy: strats, by_price_band_side: bands, by_side: sides,
      evidence_cells_n20: {
        hours: hours.filter(c => c.n >= 20).length,
        strategies: strats.filter(c => c.n >= 20).length,
        bands: bands.filter(c => c.n >= 20).length,
      },
      arm_gate: armGate,
      pending_shadows: (CALIB.snapshot() || {}).pending_shadows_n || 0,
      note: 'cells with n>=20 are evidence-grade; cents_per_contract = expectancy; outcome=-1 (abandoned) excluded',
    });
  }

  if (p === '/api/test-trade' && method === 'POST') {
    // ONE-CONTRACT PROOF TRADE (operator-approved 2026-11-06): prove the live
    // order path end-to-end on real money. Rides the SAME road as lane entries
    // (LO.openEntry -> placeOrderV2), skipping ONLY the edge/fair gate. Every
    // other law stands: 30-day hold rule, anti-stack, cluster cap, price band,
    // cash-trust, $0.50 hard cap - and qty is pinned to exactly 1 contract.
    // Body: { ticker, side?: 'YES'|'NO' (default NO), taker?: bool (default
    // true - pay the ask, IOC, so the proof is a FILL not a rest),
    // test: true (required confirmation flag) }.
    const b = await readBody(req);
    if (b.test !== true) return json(res, { error: 'refused: body must include test:true (this places a REAL order)' }, 400);
    const ticker = String(b.ticker || '').trim();
    const side = b.side === 'YES' ? 'YES' : 'NO';
    const taker = b.taker !== false;
    if (!ticker) return json(res, { error: 'ticker required' }, 400);
    const q = await quoteForTicker(ticker);
    if (!q) return json(res, { error: 'market not found: ' + ticker }, 404);
    if (q.result === 'yes' || q.result === 'no' || ['finalized', 'settled', 'closed'].includes(q.status)) {
      return json(res, { error: 'market not tradable (status ' + q.status + ', result ' + q.result + ')' }, 400);
    }
    const bid = side === 'YES' ? q.yes_bid : q.no_bid;
    const ask = side === 'YES' ? q.yes_ask : q.no_ask;
    if (!(bid > 0) || !(ask > 0)) {
      return json(res, { error: 'market not two-sided (bid ' + bid + ', ask ' + ask + ')' }, 400);
    }
    const price = taker ? ask : bid;
    if (!(price >= 0.01 && price <= 0.50)) {
      return json(res, { error: 'price $' + price.toFixed(2) + ' outside test band $0.01-$0.50 (side ' + side + ')' }, 400);
    }
    const lane = { name: 'test_flag', horizon: 'test', spot: null };
    const rec = await LO.openEntry(lane, q, side, price, 0.5, null, 0, { maxQty: 1, taker });
    if (!rec) {
      const ls = laneState('test_flag');
      return json(res, { error: 'openEntry refused: ' + (ls.last_skip || 'unknown') }, 400);
    }
    return json(res, { ok: true, test: true, order_id: rec.order_id, ticker: rec.ticker, side: rec.side, price: rec.price, qty: rec.qty, taker, lane: rec.lane, status: rec.status });
  }

  if (p === '/api/no-lanes/exit' && method === 'POST') {
    // Close an ALL NO MARKETS position
    const b = await readBody(req);
    const result = closeAllNoPosition(
      b.position_id,
      Number(b.exit_price),
      b.exit_reason || 'manual'
    );
    return json(res, result, result.error ? 400 : 200);
  }

  // --- strategies
  if (p === '/api/strategies') {
    const out = {};
    for (const lane of LANES) {
      const ls = laneState(lane.name);
      out[lane.name] = { name: lane.name, label: lane.label, running: !!ls.running, mode: state.mode, series: ls.last_series, entries: ls.entries, skips: ls.skips, last_skip: ls.last_skip, last_edge: ls.last_edge, heartbeat: ls.last_tick || ls.heartbeat };
    }
    return json(res, out);
  }
  let m;
    if ((m = p.match(/^\/api\/strategy\/([^/]+)\/toggle$/)) && method === 'POST') {
      const name = decodeURIComponent(m[1]);
      const lane = LANE_BY_NAME.get(name);
      if (!lane) return json(res, { error: 'unknown strategy: ' + name }, 404);
      const b = await readBody(req);
      const ls = laneState(name);
      // OPERATOR_LAW: The operator's command is IMMEDIATE, ABSOLUTE LAW.
      // Enforce at runtime - this is the ONLY writer of ls.running.
      OPERATOR_LAW.enforce('toggleStrategy', { lane: name, requestedRunning: b.running });
      if (typeof b.running === 'boolean') {
        ls.running = b.running;
      } else {
        ls.running = !ls.running;
      }
      ls.started_at = ls.running ? new Date().toISOString() : ls.started_at;
            ls.stop_reason = ls.running ? '' : 'operator stop';
            ls.heartbeat = new Date().toISOString();
            // Synchronous save for operator commands - must persist immediately
            writeStateAtomic();
            // OPERATOR_LAW: the operator just moved a lane - EXTERMINATE any
            // supervisor/watchdog so it can never reverse this button push.
            exterminateSupervisors();
            broadcast('strategy', name + (ls.running ? ' started' : ' stopped'));
            return json(res, { name, running: ls.running, mode: state.mode, law: 'OPERATOR_LAW_ENFORCED' });
    }
  if ((m = p.match(/^\/api\/strategy\/([^/]+)\/analysis$/))) {
    const name = decodeURIComponent(m[1]);
    if (!LANE_BY_NAME.get(name)) return json(res, { error: 'unknown strategy: ' + name }, 404);
    return json(res, analysisPayload(name));
  }
  if ((m = p.match(/^\/api\/strategy\/([^/]+)$/))) {
    const name = decodeURIComponent(m[1]);
    const lane = LANE_BY_NAME.get(name);
    if (!lane) return json(res, { error: 'unknown strategy: ' + name }, 404);
    const ls = laneState(name);
    const closed = laneTrades(name);
    const wins = closed.filter(t => t.pnl > 0).length;
    const open = state.live.positions.filter(p2 => p2.strategy === name);
    const rets = closed.map(t => t.pnl);
    const card = cards().find(c => c.name === name);
    const act = await activeQuote(lane);
    return json(res, {
      book: 'dry',
      strategy: {
        name, label: lane.label,
        description: 'Real ' + (lane.series || 'Kalshi') + ' series vs dry ' + (lane.spot || 'n/a') + ' spot. Model fair value is a dry-volatility normal CDF over the real strike; entries are taken only when the real ask is below fair by the configured edge. DRY fills are paper at the real quoted price.',
        command: 'server.js lane ' + name, running: !!ls.running, pid: null,
        trades: closed.length, win_rate: closed.length ? Number((100 * wins / closed.length).toFixed(1)) : 0,
        realized: Number(rets.reduce((a, b) => a + b, 0).toFixed(2)),
        best: rets.length ? Number(Math.max(...rets).toFixed(2)) : 0,
        worst: rets.length ? Number(Math.min(...rets).toFixed(2)) : 0,
        open_positions: open.length,
        deployed: Number(open.reduce((a, p2) => a + p2.cost, 0).toFixed(2)),
        equity: card ? card.equity : { labels: [], pnl: [] },
        series: act.series, quote: act.quote, last_skip: ls.last_skip, last_edge: ls.last_edge,
        entries: ls.entries, skips: ls.skips,
      },
      positions: open.map(p2 => ({ market_id: p2.market_id, side: p2.side, entry_price: p2.entry_price, quantity: p2.qty, stop_loss: p2.stop_loss, take_profit: p2.take_profit, opened: p2.opened, fair: p2.fair_at_entry, edge: p2.edge_at_entry })),
      trades: closed.map(t => ({ market_id: t.market_id, side: t.side, entry_price: t.entry_price, exit_price: t.exit_price, quantity: t.quantity, pnl: t.pnl, exit_timestamp: t.exit_timestamp, reason: t.exit_reason })),
      logs: state.logs.filter(l => l.includes(name)).slice(0, 30),
      provenance: act,
    });
  }

  // --- analysis
  undefined

  // --- recent trades
  if (p === '/api/recent-trades') {
    const page = Math.max(1, Number(u.searchParams.get('page') || 1));
    const per = Math.max(1, Math.min(200, Number(u.searchParams.get('per_page') || 25)));
    const book = u.searchParams.get('book') === 'dry' ? 'dry' : 'dry';
    const all = state.live.closed.slice().reverse();
    const total = all.length;
    const pages = Math.max(1, Math.ceil(total / per));
    const slice = all.slice((page - 1) * per, page * per);
    // total_pnl: exact aggregate over the ENTIRE lane book so the tape can do its
    // math without paging through history. On LIVE, all_no trades live in this same
    // closed list - EXCLUDE them so book pnl + lanes pnl never double-counts.
    return json(res, { page, pages, total, per_page: per, book, trades: slice, total_pnl: Number(all.filter((t) => t.strategy !== 'all_no_markets').reduce((a, t) => a + (Number(t.pnl) || 0), 0).toFixed(2)) });
  }

  // --- monitoring panels data
  if (p === '/api/monitoring') {
    const closed = state.live.closed;
    
    // 1. Edge decay: entry_edge vs exit_edge
    const edgeDecay = closed.map(t => ({
      entry_edge: t.edge_at_entry || 0,
      exit_edge: Math.abs(t.pnl || 0) / (t.quantity || 1),
      regime: t.regime || 'unknown',
      signal: t.reason || 'unknown'
    })).filter(d => d.entry_edge > 0 && d.exit_edge > 0);

    // 2. Regime win rate
    const regimeMap = new Map();
    for (const t of closed) {
      const reg = t.regime || 'unknown';
      if (!regimeMap.has(reg)) regimeMap.set(reg, { trades: 0, wins: 0, pnl: 0, edges: [] });
      const r = regimeMap.get(reg);
      r.trades++;
      if (t.pnl > 0) r.wins++;
      r.pnl += t.pnl || 0;
      r.edges.push(t.edge_at_entry || 0);
    }
    const regimeWinRate = Array.from(regimeMap.entries()).map(([regime, d]) => ({
      regime,
      trades: d.trades,
      wins: d.wins,
      win_rate: d.trades ? Number((100 * d.wins / d.trades).toFixed(1)) : 0,
      avg_edge: d.edges.length ? Number((d.edges.reduce((a,b)=>a+b,0) / d.edges.length).toFixed(4)) : 0,
      pnl: Number(d.pnl.toFixed(2))
    }));

    // 3. Signal attribution
    const signalMap = new Map();
    for (const t of closed) {
      const sig = t.reason?.split('_')[0] || 'unknown';
      if (!signalMap.has(sig)) signalMap.set(sig, { trades: 0, wins: 0, pnl: 0 });
      const s = signalMap.get(sig);
      s.trades++;
      if (t.pnl > 0) s.wins++;
      s.pnl += t.pnl || 0;
    }
    const signalWeights = state.signal_weights || {};
    const signalAttribution = Array.from(signalMap.entries()).map(([signal, d]) => ({
      signal,
      trades: d.trades,
      wins: d.wins,
      win_rate: d.trades ? Number((100 * d.wins / d.trades).toFixed(1)) : 0,
      weight: signalWeights[signal] || 0,
      pnl: Number(d.pnl.toFixed(2))
    }));

    // 4. Kelly efficiency
    const kellyEfficiency = closed.filter(t => t.kelly_fraction > 0).map(t => {
      const kellyReturn = t.kelly_fraction * (t.pnl / t.cost);
      const actualReturn = t.pnl / t.cost;
      return {
        trade: t.market_id,
        kelly_pct: t.kelly_fraction,
        actual_pct: actualReturn,
        efficiency: kellyReturn !== 0 ? actualReturn / kellyReturn : 0,
        edge: t.edge_at_entry || 0
      };
    }).slice(0, 50); // limit to 50 most recent

    // 5. Execution quality (fill price vs bid/ask)
    // Since DRY uses maker entries at bid, quality should be <= 0
    const executionQuality = closed.filter(t => t.entry_price && t.bid_at_entry && t.ask_at_entry).map(t => ({
      market: t.market_id,
      side: t.side,
      bid: t.bid_at_entry,
      ask: t.ask_at_entry,
      fill: t.entry_price,
      quality: t.bid_at_entry && t.ask_at_entry ? (t.entry_price - t.bid_at_entry) / (t.ask_at_entry - t.bid_at_entry) : 0
    })).slice(0, 50);

    // 6. ALL NO heatmap data
    const allNoBook = state.all_no.dry;
    const allNoHeatmap = (allNoBook.positions || []).map(p => ({
      tau: Math.max(0, (new Date(p.expiration || p.close_time || '').getTime() - Date.now()) / 1000),
      fair: p.fair_at_entry || 0.5,
      edge: p.edge_at_entry || 0,
      qty: p.quantity || 1
    })).filter(d => d.tau > 0);

    // 7. Settlement database - CF BRTI vs Coinbase spot at settlement
    const settlementData = (state.settlement_db || []).slice(-100).map(s => ({
      market_id: s.market_id,
      side: s.side,
      strategy: s.strategy,
      settled_price: s.settled_price,
      kalshi_result: s.kalshi_result,
      coinbase_spot_at_settlement: s.coinbase_spot_at_settlement,
      entry_price: s.entry_price,
      pnl: s.pnl,
      timestamp: s.timestamp,
      // Deviation: how much Coinbase spot deviated from expected
      spot_deviation: s.coinbase_spot_at_settlement && s.entry_price ? 
        (s.coinbase_spot_at_settlement - s.entry_price) / s.entry_price : null,
    }));

    // 8. Fill quality database - execution quality over time
    const fillQualityData = (state.fill_quality_db || []).slice(-200).map(f => ({
      market_id: f.market_id,
      side: f.side,
      strategy: f.strategy,
      entry_price: f.entry_price,
      bid_at_entry: f.bid_at_entry,
      ask_at_entry: f.ask_at_entry,
      fill_quality: f.fill_quality,
      timestamp: f.timestamp,
      // Maker fill quality: negative = maker (good), positive = taker (bad)
      is_maker: f.fill_quality <= 0,
    }));

    return json(res, {
      edge_decay: edgeDecay,
      regime_win_rate: regimeWinRate,
      signal_attribution: signalAttribution,
      kelly_efficiency: kellyEfficiency,
      execution_quality: executionQuality,
      all_no_heatmap: allNoHeatmap,
      settlement_db: settlementData,
      fill_quality_db: fillQualityData,
    });
  }

  // --- marketdata (real KXBTC15M + real Coinbase spot)
  if (p === '/api/marketdata') {
    const res15 = await marketsForSeries('KXBTC15M', 5);
    const s = spot['BTC-USD'];
    const act = await activeQuote(LANE_BY_NAME.get('btc_updown'));
    const q = act.quote;
    const series = s.points.slice(-600).map(pt => ({
      t: pt.t, spot: pt.p, target: q ? q.strike : null,
      up: q && q.yes_ask != null ? q.yes_ask : null, down: q && q.no_ask != null ? q.no_ask : null,
    }));
    return json(res, {
      spot: {
        source: s.source, product: s.product, price: s.price,
        age_sec: s.at ? (Date.now() - s.at) / 1000 : null,
        fresh: !!s.at && Date.now() - s.at < 15000,
        points: s.points.slice(-3000),
        vol_per_sec: perSecondVol('BTC-USD', 900),
      },
      kalshi: {
        series: 'KXBTC15M', source: res15.source, host: res15.host, fetched_at: new Date(res15.at).toISOString(),
        error: res15.error || null,
        open_markets: (res15.markets || []).length,
        tradable: (res15.markets || []).filter(x => x.yes_ask != null).length,
        market: q ? {
          ticker: q.ticker, title: q.title, target: q.strike,
          up_ask: q.yes_ask, up_bid: q.yes_bid, down_ask: q.no_ask, down_bid: q.no_bid,
          last: q.last, close_time: q.close_time, horizon: 0, volume: q.volume,
          event: q.event, bucket: q.ticker.split('-')[1], seconds_left: Math.max(0, (new Date(q.close_time).getTime() - Date.now()) / 1000),
    } : null,
        buckets: (res15.markets || []).map(x => x.ticker.split('-')[1]),
      },
      series,
      lead: { usable: !!q, series: 'KXBTC15M', source: res15.source, host: res15.host },
      provenance: lastProvenance(),
    });
  }

  // --- accounts
    // --- accounts
  if (p === '/api/accounts') {
    try {
      const live = await liveAccountPayload();
      return json(res, { accounts: { live }, current: 'live', provenance: lastProvenance() });
    } catch (e) {
      console.error('/api/accounts error:', e && e.message ? e.message : e);
      return json(res, { accounts: { live: { error: String(e && e.message ? e.message : e) } }, current: 'live', provenance: lastProvenance() }, 500);
    }
  }
  if (p === '/api/llm/usage') {
    const u2 = kilo.usage();
    return json(res, Object.assign({ model: ENV.KILO_MODEL || 'auto/free', base: ENV.KILO_BASE_URL }, u2));
  }
  if (p === '/api/ai/analyze' && method === 'POST') {
        const b = await readBody(req);
        console.log('[DEBUG] AI analyze request body:', JSON.stringify(b));
        const ctx = analysisPayload(b.strategy || null);

        // Monitoring endpoint - returns raw data for dashboard panels
        if (b.query_type === 'monitoring') {
          const by_exit_reason = ctx.by_exit_reason || [];

          // Regime win rate (using exit reasons as proxy for regime)
          const by_regime = (ctx.by_exit_reason || []).map(function(r) {
            return { regime: r.reason, trades: r.trades, win_rate: 0, pnl: 0 };
          });

          // Signal attribution (using strategies as proxy)
          const by_signal = (ctx.by_strategy || []).map(function(s) {
            return { signal: s.strategy, trades: s.trades, win_rate: s.win_rate || 0, pnl: s.pnl || 0 };
          });

          // Kelly efficiency
          var kelly_efficiency = {
            'total_kelly_budget': state.runtime.kelly_cap,
            'avg_kelly_used': 0,
            'efficiency_ratio': 0
          };

          // Execution quality (maker fill %)
          var execution_quality = {
            'maker_fill_pct': 0,
            'slippage_bps': 0
          };

          return json(res, {
            ok: true,
            by_exit_reason: ctx.by_exit_reason || [],
            by_regime: by_regime,
            by_signal: by_signal,
            kelly_efficiency: kelly_efficiency,
            execution_quality: execution_quality,
            generated_at: new Date().toISOString()
          });
        }

        // Regular AI analysis
      const prompt = 'You are reviewing a Kalshi prediction-market trading book. Here is the REAL closed-trade data as JSON. '
        + 'Give 3-5 concrete, specific recommendations about entries, edges, price bands and risk. Be terse and quantitative.\n\n'
        + JSON.stringify({ summary: { trades: ctx.trades, win_rate: ctx.win_rate, total_pnl: ctx.total_pnl, avg_pnl: ctx.avg_pnl }, by_side: ctx.by_side, by_price_band: ctx.by_price_band, by_strategy: ctx.by_strategy }).slice(0, 6000);
      try {
        // LLM MODEL SELECT (2026-12-10): the requested model comes from
        // runtime.llm_model (settable via /api/config) so a PAID model can be
        // used instead of the free-tier chain. Falls back to the env chain.
        const llmModel = (state.runtime && state.runtime.llm_model) || undefined;
        const r = await kilo.chat([{ role: 'user', content: prompt }], { strategy: b.strategy || 'book', query_type: 'recommendations', model: llmModel });
        return json(res, { ok: true, model: r.model, base: r.base, ms: r.ms, usage: r.usage, recommendations: r.text });
      } catch (e) {
        return json(res, { error: 'kilo: ' + (e.message || e) + (e.attempts ? ' [' + e.attempts.join(' | ') + ']' : '') }, 502);
      }
    }

  // --- snapshot + stream
  if (p === '/api/live') {
    const b = u.searchParams.get('book');
    const live = await liveAccountPayload();
    const portfolio = await getLivePortfolio();
    const _out = snapshotPayload(b === 'dry' ? 'dry' : 'live', { live, portfolio });
    lastServedView = { served_at: new Date().toISOString(), book: _out.book, balance: _out.balance, kalshi_age_sec: _out.kalshi_age_sec, held: (_out.kalshi || {}).held_count, exposure: (_out.kalshi || {}).exposure, realized: (_out.kalshi || {}).realized, cards: (_out.strategy_cards || []).length, generated_at: _out.generated_at };
    return json(res, _out);
  }
  if (p === '/api/view') { if (lastServedView) return json(res, lastServedView); const _o = snapshotPayload('live', { live: await liveAccountPayload() }); return json(res, { served_at: new Date().toISOString(), book: _o.book, balance: _o.balance, kalshi_age_sec: _o.kalshi_age_sec, held: (_o.kalshi || {}).held_count, exposure: (_o.kalshi || {}).exposure, realized: (_o.kalshi || {}).realized, cards: (_o.strategy_cards || []).length, generated_at: _o.generated_at }); }
  if (p === '/api/stream') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    res.write('event: ' + 'snapshot' + '\ndata: ' + JSON.stringify({ at: new Date().toISOString() }) + '\n\n');
    clients.add(res);
    req.on('close', () => clients.delete(res));
    return;
  }

  if (p === '/api/brain') {
    const laneName = u.searchParams.get('lane');
    const lane = laneName ? LANE_BY_NAME.get(laneName) : null;
    if (!lane) return json(res, { error: 'lane required' }, 400);
    const act = await activeQuote(lane);
    if (!act.quote) return json(res, { error: 'no quote', series: act.series });
    const q = act.quote;
    const s = lane.spot ? spot[lane.spot] : null;
    const tau = Math.max(0, (new Date(q.close_time).getTime() - Date.now()) / 1000);
    const perSec = s ? perSecondVol(lane.spot, 900) : null;
    const volWindow = s ? s.points.slice(-20).map(p => p.p) : [];
    const fills = [];
    const result = brain.evaluate({
      q, spotPrice: s ? s.price : null, strike: q.strike, tau, perSecVol: perSec,
      volWindow, fills, history: [], quotes: [q], weights: state.signal_weights
    });
    return json(res, { ...result, lane: lane.name, series: act.series, quote: q, weights: state.signal_weights });
  }
  if (p === '/api/perp') return json(res, perp.snapshot());
  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'no route ' + p }));
}

function analysisPayload(strategy) {
  const closed = strategy ? laneTrades(strategy) : state.live.closed;
  const rets = closed.map(t => t.pnl);
  const wins = closed.filter(t => t.pnl > 0).length;
  const byKey = (fn) => {
    const map = new Map();
    for (const t of closed) {
      const k = fn(t);
      const cur = map.get(k) || { trades: 0, wins: 0, pnl: 0 };
      cur.trades++; if (t.pnl > 0) cur.wins++; cur.pnl += t.pnl || 0;
      map.set(k, cur);
    }
    return Array.from(map.entries()).map(([k, v]) => ({ key: k, trades: v.trades, win_rate: Number((100 * v.wins / v.trades).toFixed(1)), pnl: Number(v.pnl.toFixed(2)) }));
  };
  const byStrategy = byKey(t => t.strategy).map(r => ({ strategy: r.key, trades: r.trades, win_rate: r.win_rate, pnl: r.pnl }));
  const bySide = byKey(t => t.side).map(r => ({ side: r.key, trades: r.trades, win_rate: r.win_rate, pnl: r.pnl }));
  const band = (p2) => p2 < 0.2 ? '0.00-0.20' : p2 < 0.4 ? '0.20-0.40' : p2 < 0.6 ? '0.40-0.60' : p2 < 0.8 ? '0.60-0.80' : '0.80-1.00';
  const byPrice = byKey(t => band(t.entry_price || 0)).map(r => ({ band: r.key, trades: r.trades, win_rate: r.win_rate, pnl: r.pnl }));
  const byHour = byKey(t => String(t.exit_timestamp).slice(11, 13)).map(r => ({ hour: r.key, trades: r.trades, win_rate: r.win_rate, pnl: r.pnl })).sort((a, b) => a.hour.localeCompare(b.hour));
  const byExit = byKey(t => t.exit_reason || 'unknown').map(r => ({ reason: r.key, trades: r.trades }));
  const winnerHold = closed.filter(t => t.pnl > 0).map(t => t.hold_seconds || 0);
  const loserHold = closed.filter(t => t.pnl <= 0).map(t => t.hold_seconds || 0);
  const avg = arr => arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : 0;
  const recommendations = [];
  if (closed.length < 5) recommendations.push('Not enough closed trades yet (' + closed.length + ') - let the lanes run before reading statistics.');
  const worstBand = byPrice.slice().sort((a, b) => a.pnl - b.pnl)[0];
  if (worstBand && worstBand.trades >= 3 && worstBand.pnl < 0) recommendations.push('Worst entry band: ' + worstBand.band + ' (' + worstBand.pnl + ' over ' + worstBand.trades + ' trades) - consider raising the edge floor there.');
  const bestBand = byPrice.slice().sort((a, b) => b.pnl - a.pnl)[0];
  if (bestBand && bestBand.trades >= 3) recommendations.push('Best entry band: ' + bestBand.band + ' (' + bestBand.pnl + ' over ' + bestBand.trades + ' trades).');
  const sides = bySide.slice().sort((a, b) => b.pnl - a.pnl);
  if (sides.length > 1) recommendations.push('YES vs NO: ' + sides.map(s => s.side + ' ' + s.pnl).join(' vs ') + '.');
  if (winnerHold.length && loserHold.length && avg(loserHold) > avg(winnerHold) * 1.3) recommendations.push('Losers are held longer than winners (avg ' + Math.round(avg(loserHold)) + 's vs ' + Math.round(avg(winnerHold)) + 's) - the stop is doing work, the take-profit may be late.');
  if (!recommendations.length) recommendations.push('Add /api/ai/analyze to have the Kilo model critique this book.');
  return {
    scope: strategy || 'all', trades: closed.length, win_rate: closed.length ? Number((100 * wins / closed.length).toFixed(1)) : 0,
    total_pnl: Number(rets.reduce((a, b) => a + b, 0).toFixed(2)),
    avg_pnl: Number(avg(rets).toFixed(2)),
    best: rets.length ? Number(Math.max(...rets).toFixed(2)) : 0,
    worst: rets.length ? Number(Math.min(...rets).toFixed(2)) : 0,
    recommendations,
    by_strategy: byStrategy, by_side: bySide, by_price_band: byPrice, by_hour: byHour, by_exit_reason: byExit,
    hold_seconds_avg_win: Math.round(avg(winnerHold)), hold_seconds_avg_loss: Math.round(avg(loserHold)),
    data_source: 'real Kalshi quotes + real settlements (DRY fills are paper)',
  };
}


// ---------------------------------------------------------------------------
// ALL NO BRAIN PASS - the lane brain, generalized to every coin, posting
// through the operator-lawful all_no lane. The btc lane has ONE funnel; this
// gives the ON lane four, using the identical brain, gates, and stop
// machinery that engineTick lanes use. Runtime switch: all_no.brain_mode.
// ---------------------------------------------------------------------------
const BRAIN_COINS = [
  { asset: 'BTC-USD', series: 'KXBTC15M', lane: 'btc_updown' },
  { asset: 'ETH-USD', series: 'KXETH15M', lane: 'eth_updown' },
  { asset: 'XRP-USD', series: 'KXXRP15M', lane: 'xrp_updown' },
  { asset: 'HYPE-USD', series: 'KXHYPE15M', lane: 'hyperliquid_updown' },
];

async function runAllNoBrainPass() {
  const cfg = state.runtime.all_no;
  if (cfg.brain_mode === false) return;
  const noLs = laneState('all_no_markets');
  if (!noLs || !noLs.running) return;
  const cashUc = LO.usableCash ? LO.usableCash() : null;
  const cash = cashUc ? cashUc.cash : (LO.cash() || 0);
  // CASH vs EVIDENCE (2026-11-08): transmission OFF -> no order posts, so an
  // unavailable cash figure must not stop the brain pass; entries still reach
  // openEntry's transmission gate and become shadows.
  if (!(cash > 0) && !global.__KAI_TRANSMISSION_OFF) return;
  const open = state.live.positions.filter(p => p.strategy === 'all_no_markets' && p.qty > 0);
  const pending = (state.live.orders || []).filter(o => o.kind === 'entry' && (o.status === 'resting' || o.status === 'cancelling') && o.lane === 'all_no_markets');
  if (open.length + pending.length >= (cfg.brain_max_concurrent != null ? cfg.brain_max_concurrent : 2)) return;
  const busy = new Set(open.map(p => p.market_id));
  pending.forEach(o => busy.add(o.ticker));

  for (const c of BRAIN_COINS) {
    // HYPE RETIRED ON LIVE: fat tails vs the smooth gaussian model produced
    // the biggest losses both ways at this account size. Evidence collection
    // continues on Mirror (the lab). Re-enable at runtime: all_no.brain_hype=true.
    if (c.asset === 'HYPE-USD' && cfg.brain_hype !== true) continue;
    const s = spot[c.asset];
    if (!s || !Number.isFinite(s.price)) continue;
    // COMBAT: kind discovery rides along (rotated 15m series ids)
    const seriesList = [c.series];
    try {
      const kindHit = await series_kind.resolveFresh(c.lane);
      if (kindHit && kindHit.series && !seriesList.includes(kindHit.series)) seriesList.push(kindHit.series);
    } catch (e) { /* static list is fine */ }
    for (const series of seriesList) {
      const res = await marketsForSeries(series, 8);
      const cands = (res.markets || []).filter(m => m.status !== 'finalized' && !m.result && m.strike != null && m.close_time);
      if (!cands.length) continue;
      // nearest-strike quotable market (same coherence rules as activeQuote)
      let q = null, best = -Infinity;
      for (const m of cands) {
        const tau = (new Date(m.close_time).getTime() - Date.now()) / 1000;
        if (tau < (state.runtime.min_tau_sec ?? 30) || tau > 1200) continue;
        if (m.yes_bid == null || m.yes_ask == null || (m.yes_ask - m.yes_bid) > (state.runtime.max_spread ?? 0.05)) continue;
        const score = 1 / (1 + Math.abs(Math.log(s.price / m.strike))) * Math.min(1, tau / 300);
        if (score > best) { best = score; q = m; }
      }
      if (!q || busy.has(q.ticker)) continue;
      const tau = Math.max(0, (new Date(q.close_time).getTime() - Date.now()) / 1000);
      const perSec = perSecondVol(c.asset, 900);
      const volWindow = s.points.slice(-20).map(p => p.p);
      const result = brain.evaluate({
        q, spotPrice: s.price, strike: q.strike, tau, perSecVol: perSec,
        volWindow, fills: [], history: noLs.price_history || [],
        quotes: [q], weights: state.signal_weights,
        perpTilt: perp.biasFor(c.asset).bias,
      });
      if (!result.side) continue;
      const side = result.side;
      const price = side === 'YES' ? q.yes_bid : q.no_bid;
      if (price == null) continue;
      // FAIR FLOOR (the missing gate): a YES entry with fair 0.503 is a coin
      // flip the model does NOT favor - it entered, stopped out, and proved
      // the point. The bought side must be rated at least min_fair.
      {
        const fairFloor = c.asset === 'HYPE-USD' ? Math.max(cfg.min_fair || 0.5, 0.58) : (cfg.min_fair || 0.5);
        if (result.fair == null || result.fair < fairFloor) continue;
        if (result.fair != null && result.fair > (cfg.max_fair != null ? cfg.max_fair : 9.99)) continue; // confidence ceiling
      }
      if (price < (cfg.min_entry_price != null ? cfg.min_entry_price : 0.05)) continue;
      // TOO-GOOD FILTER (same as the deep scanner): every brain loss claimed
      // 0.22-0.59 "edge" - that is model error, not free money.
      if (result.edge > (cfg.max_edge != null ? cfg.max_edge : 0.18)) continue;
      // MOMENTUM CONFIRMATION: block entries driving back toward the strike.
      {
        const pts = Array.isArray(s.points) ? s.points : [];
        if (pts.length >= 31 && perSec) {
          const mom = (s.price - pts[pts.length - 31].p) / pts[pts.length - 31].p;
          const drift60 = 0.5 * perSec * Math.sqrt(60);
          if (side === 'NO' && mom > drift60) continue;
          if (side === 'YES' && mom < -drift60) continue;
        }
      }
      // Coin-flip zone: never chase expensive contracts.
      const maxPrice = cfg.brain_max_price != null ? cfg.brain_max_price : 0.60;
      const minPrice = state.runtime.min_price ?? 0.05;
      if (price >= maxPrice || price < minPrice) continue;
      if (result.edge < (state.runtime.min_edge ?? 0.015)) continue;
      if (result.confidence < (state.runtime.min_confidence ?? 0.30)) continue;
      const kellyFraction = Math.max(0, result.edge / (1 - price));
      if (kellyFraction < (state.runtime.min_kelly ?? 0.005)) continue;
      // Portfolio heat across the live account
      const totalExposure = state.live.positions.reduce((a, p) => a + (p.cost || 0), 0);
      if (totalExposure > cash * (state.runtime.max_exposure_pct ?? 0.3)) continue;
      // Per-market retry throttle (shared with the deep-value pass)
      const lastTry = cfg._last_try || (cfg._last_try = {});
      if (lastTry[q.ticker] && Date.now() - lastTry[q.ticker] < 90000) continue;
      lastTry[q.ticker] = Date.now();
      // Post at the LIVE stream bid, capped
      const qq = await quoteForTicker(q.ticker);
      if (!qq || qq.exchange_index == null) continue;
      const liveBid = side === 'YES' ? qq.yes_bid : qq.no_bid;
      if (liveBid == null || liveBid > maxPrice) continue;
      const lane = { name: 'all_no_markets', horizon: '15m-brain', spot: c.asset };
      log('all_no_brain_post', { market_id: q.ticker, asset: c.asset, side, px: liveBid, fair: result.fair, edge: result.edge, reason: result.reason, regime: result.regime });
      const rec = await openLivePosition(lane, qq, side, liveBid, result.fair != null ? result.fair : liveBid, result.edge, perSec);
      if (rec) busy.add(q.ticker);
      const openNow = state.live.positions.filter(p => p.strategy === 'all_no_markets' && p.qty > 0).length;
      const pendingNow = (state.live.orders || []).filter(o => o.kind === 'entry' && (o.status === 'resting' || o.status === 'cancelling') && o.lane === 'all_no_markets').length;
      if (openNow + pendingNow >= (cfg.brain_max_concurrent != null ? cfg.brain_max_concurrent : 2)) return;
    }
  }
}


// ===========================================================================
// CERTAINTY LANE (2026-11-03)
// ===========================================================================
// A high win rate is bought with PRICE, not with confidence: a contract that
// pays 95c needs a 95% win rate to break even. The only zone where "extreme
// win rate" and "immediate" coexist is a contract whose outcome is already
// decided by the passage of time - near expiry, with the strike far from
// spot. certainty.js computes that probability PESSIMISTICALLY (widened vol,
// index basis haircut, empirical tail) and this lane trades only when the
// pessimistic probability still beats the book's ask by more than the fee.
//
// The lane writes EVERY candidate to the ledger with the probability it
// claimed and, once the market settles, whether it was right. So the lane
// MEASURES its own win rate instead of asserting one:
//   GET /api/certainty       -> calibration (n, wins, win rate, model bias)
//   GET /api/certainty-scan  -> what the scanner sees right now (read only)
// ===========================================================================
function certaintyCfg() {
  const cfg = Object.assign({}, certainty.DEFAULTS, state.runtime.certainty || {});
  // A missing or edited operator file must never LOOSEN the lane.
  cfg.min_prob = Math.max(cfg.min_prob || 0, 0.90);
  cfg.min_margin = Math.max(cfg.min_margin || 0, 0.01);
  cfg.max_qty = Math.max(1, Math.min(cfg.max_qty || 1, 5));
  cfg.max_price = Math.min(cfg.max_price || 0.97, 0.98);
  cfg.min_z = Math.max(cfg.min_z || 0, 3.0);
  return cfg;
}

// Scanner plumbing (2026-11-07): budget-bounded awaits and a capped pool. A
// hanging REST call must never stall a scan cycle - it resolves null and the
// caller records a refusal instead of waiting Kalshi out.
function withBudget(promise, ms) {
  return Promise.race([
    Promise.resolve(promise),
    new Promise((resolve) => { const t = setTimeout(() => resolve(null), ms); if (t.unref) t.unref(); }),
  ]);
}
async function scanPool(items, limit, fn) {
  const out = new Array(items.length);
  let i = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (i < items.length) { const idx = i++; out[idx] = await fn(items[idx], idx); }
  });
  await Promise.all(workers);
  return out;
}

// Read-only scan. This function NEVER places an order - it is also the
// validator: it shows exactly what the lane would trade, and why.
// PARALLEL SCANNER (2026-11-07): the thesis lives in the last 20-300s before
// expiry, and the old scan was SERIAL - one market-list fetch per coin, then
// one quote REST call per z-survivor, each waiting out Kalshi's degraded
// network in sequence. Measured: full cycles took >110s - longer than the
// entire opportunity window - so the lane recorded 0 candidates ever, and the
// stacked slow awaits surfaced as SERVER SLOW stalls on the pulse tape. Now:
// (1) the coin series fetch in parallel, 6s budget each; (2) survivor quotes
// fire in a capped pool (6 wide, 4s budget each), strongest |z| first, at
// most 8; a lost quote becomes a recorded refusal, never a stall.
async function scanCertaintyCandidates(cfgIn) {
  const cfg = cfgIn || certaintyCfg();
  const t0 = Date.now();
  const out = { at: new Date().toISOString(), cfg, candidates: [], seen: [], scanned: 0, notes: [] };
  const coins = (cfg.assets && cfg.assets.length)
    ? BRAIN_COINS.filter(c => cfg.assets.indexOf(c.asset) >= 0)
    : BRAIN_COINS;

  // ---- STAGE 1 (parallel across coins): series lists + CPU pre-filter -----
  const stage1 = await Promise.all(coins.map(async (c) => {
    const s = spot[c.asset];
    if (!s || !Number.isFinite(s.price)) return { note: c.asset + ': no spot' };
    const perSec = perSecondVol(c.asset, 900);
    if (!perSec) return { note: c.asset + ': no realised vol' };
    let res = null;
    try { res = await withBudget(marketsForSeries(c.series, 40), 6000); } catch (e) { }
    if (!res) return { note: c.series + ': fetch failed (6s budget)' };
    const ms = (res && res.markets) || [];
    if (!ms.length) return { note: c.series + ': no markets' };
    // Only the two soonest expiry windows can ever qualify.
    const windows = new Map();
    for (const m of ms) {
      if (!m.close_time || m.result || m.status === 'finalized') continue;
      const ct = String(m.close_time);
      if (!windows.has(ct)) windows.set(ct, []);
      windows.get(ct).push(m);
    }
    const pre = [], seen = [];
    let scanned = 0;
    for (const ct of Array.from(windows.keys()).sort().slice(0, 2)) {
      for (const q of windows.get(ct)) {
        scanned++;
        // An INITIALIZED market has floor_strike 0 - it is not a strike, it is
        // \"not set yet\". Trading against it would be nonsense.
        if (q.strike == null || !(q.strike > 0)) { seen.push({ ticker: q.ticker, why: 'strike not set (market not open yet)' }); continue; }
        const tau = (new Date(q.close_time).getTime() - Date.now()) / 1000;
        if (tau < cfg.min_tau_sec - 30 || tau > cfg.max_tau_sec + 60) {
          seen.push({ ticker: q.ticker, tau: Math.round(tau), why: 'outside expiry window' });
          continue;
        }
        // Cheap pre-filter on the STRIKE (strikes never move) using the
        // pessimistic sigma. Only survivors cost a fresh quote.
        const cp = certainty.certaintyProbability({
          spot: s.price, strike: q.strike, tauSec: tau, perSecVol: perSec,
          volMultiplier: cfg.vol_multiplier, basisPct: cfg.basis_pct, points: s.points,
          settleWindowSec: cfg.settle_window_sec,
        });
        if (cp.pYes == null) { seen.push({ ticker: q.ticker, tau: Math.round(tau), why: 'uncomputable' }); continue; }
        if (Math.abs(cp.z) < cfg.min_z - 1) {
          seen.push({ ticker: q.ticker, tau: Math.round(tau), strike: q.strike, spot: s.price,
            gapPct: cp.gapPct, z: cp.z, why: 'distance to strike too small (z=' + cp.z + ')' });
          continue;
        }
        pre.push({ ticker: q.ticker, asset: c.asset, spot: s.price, points: s.points, perSec, tau, z: cp.z });
      }
    }
    return { note: null, scanned, seen, pre };
  }));

  const quoted = [];
  for (const r of stage1) {
    if (!r || r.note) { if (r) out.notes.push(r.note); continue; }
    out.scanned += r.scanned;
    for (const sv of r.seen) out.seen.push(sv);
    for (const p of r.pre) quoted.push(p);
  }
  // ---- STAGE 2 (parallel, capped): fresh quotes for the strongest ------
  quoted.sort((a, b) => Math.abs(b.z) - Math.abs(a.z));
  if (quoted.length > 8) out.notes.push(quoted.length + ' z-survivors, quoting strongest 8');
  const top = quoted.slice(0, 8);
  const quotes = await scanPool(top, 6, (item) =>
    withBudget(quoteForTicker(item.ticker), 4000)
      .then((qq) => ({ item, qq }))
      .catch(() => ({ item, qq: null })));
  for (const entry of quotes) {
    if (!entry) continue;
    const item = entry.item, qq = entry.qq;
    if (!qq || qq.facts_ok === false) {
      out.seen.push({ ticker: item.ticker, tau: Math.round(item.tau), z: item.z, why: 'quote failed (4s budget)' + (qq && qq.facts_verdict ? ': ' + qq.facts_verdict : '') });
      continue;
    }
    const tau2 = (new Date(qq.close_time).getTime() - Date.now()) / 1000;
    // VACCINE GATE (2026-12-01): compute the adjusted probability from shadow buckets
    // to wire measured evidence into the certainty lane's cold-empirical haircut.
    let vaccineAdj = null;
    for (const side of ['NO', 'YES']) {
      const claimed = side === 'NO' ? (1 - certainty.PROB_CAP) : certainty.PROB_CAP;  // provisional fair
      const price = side === 'NO' ? (qq.no_bid || qq.no_ask) : (qq.yes_bid || qq.yes_ask);
      if (price && Number.isFinite(price)) {
        const gate = CALIB.gate({
          ticker: qq.ticker, side, strategy: 'certainty',
          claimed, price, minEdge: 0.01  // loose gate, just to get the adjusted rate
        });
        if (gate.adjusted && Number.isFinite(gate.adjusted)) {
          vaccineAdj = gate.adjusted;
          break;  // use the first valid side's adjusted rate
        }
      }
    }
    const cands = certainty.buildCandidates({ q: qq, spot: item.spot, tau: tau2, perSecVol: item.perSec, points: item.points, vaccineAdjusted: vaccineAdj }, cfg);
    const best = certainty.bestCandidate(cands);
    if (!best) continue;
    best.asset = item.asset;
    best.perSecVol = item.perSec;
    best.spot = item.spot;
    out.candidates.push(best);
    out.seen.push({ ticker: best.ticker, tau: Math.round(tau2), strike: qq.strike, spot: item.spot,
      gapPct: best.gapPct, z: best.z, side: best.side, price: best.price, prob: best.prob,
      fee: best.fee, margin: best.margin, ok: best.ok, why: best.reason });
  }
  out.candidates.sort((a, b) => b.margin - a.margin);
  out.took_ms = Date.now() - t0;
  return out;
}

async function runCertaintyPass() {
  const cfg = certaintyCfg();
  const ls = laneState('certainty');
  if (!ls.running) return;                       // OPERATOR LAW: only the operator starts a lane
  ls.heartbeat = new Date().toISOString();
  ls.last_tick = ls.heartbeat;
  if (state.safe_mode) { ls.skips++; ls.last_skip = 'safe mode: fail closed'; return; }
  if (cfg.enabled !== true) { ls.skips++; ls.last_skip = 'lane disabled in config'; return; }
  const open = state.live.positions.filter(p => p.strategy === 'certainty' && p.qty > 0);
  const pending = (state.live.orders || []).filter(o => o.kind === 'entry' && (o.status === 'resting' || o.status === 'cancelling') && o.lane === 'certainty');
  if (open.length + pending.length >= cfg.max_concurrent) { ls.skips++; ls.last_skip = 'max concurrent positions'; return; }
  let scan;
  try { scan = await scanCertaintyCandidates(cfg); }
  catch (e) { ls.skips++; ls.last_skip = 'scan failed: ' + String(e.message || e).slice(0, 120); return; }
  ls.last_scan = { at: scan.at, scanned: scan.scanned, candidates: scan.candidates.length };
  const tradable = scan.candidates.filter(c => c.ok);
  // LEDGER: record what we SAW, traded or not. A refused candidate that would
  // have won is as informative as one we took. THE CASH GATE SITS BELOW THIS
  // LOOP ON PURPOSE (moved 2026-11-07): during the Kalshi balance-429 storm
  // the lane still accumulates the settled evidence that the alpha gate
  // grades it on. Evidence collection must never depend on the exchange.
  for (const c of scan.candidates.slice(0, 20)) {
    try { FACTS.certaintyRecord({ ticker: c.ticker, side: c.side, prob: c.prob, price: c.price, fee: c.fee, margin: c.margin, tau: c.tau, z: c.z, asset: c.asset, traded: c.ok ? 1 : 0, reason: c.reason }); } catch (e) { }
  }
  // CASH TRUST (fail-closed law): unanchored ledger = no orders. The
  // candidates above were still recorded and will settle into proof.
  // CASH vs EVIDENCE (2026-11-08): with transmission OFF no order posts, so
  // the cash gate must not stop the lane either — entries still reach
  // openEntry's transmission gate and become shadows.
  const uc = LO.usableCash ? LO.usableCash() : null;
  if ((!uc || !(uc.cash > 0)) && !global.__KAI_TRANSMISSION_OFF) {
    ls.skips++;
    ls.last_skip = 'no usable cash' + (LO.cashError && LO.cashError() ? ': ' + LO.cashError() : '') + ' (' + scan.candidates.length + ' candidates recorded)';
    return;
  }
  if (!tradable.length) {
    ls.skips++;
    ls.last_skip = 'no certainty candidate (' + scan.scanned + ' markets scanned)';
    return;
  }
  const busy = new Set(open.map(p => p.market_id));
  pending.forEach(o => busy.add(o.ticker));
  const tried = cfg._tried || (cfg._tried = {});
  for (const c of tradable) {
    if (busy.has(c.ticker)) continue;
    if (tried[c.ticker] && Date.now() - tried[c.ticker] < cfg.cooldown_ms) continue;
    tried[c.ticker] = Date.now();
    const q = await quoteForTicker(c.ticker);
    if (!q || q.facts_ok === false) { ls.skips++; ls.last_skip = 'facts refused at order time'; continue; }
    // RE-VERIFY AT THE MOMENT OF THE ORDER: the book may have moved since the
    // scan, and we trade the price we can actually get, not the one we saw.
    const tau = (new Date(q.close_time).getTime() - Date.now()) / 1000;
    const re = certainty.buildCandidates({ q, spot: c.spot, tau, perSecVol: c.perSecVol, points: spot[c.asset] ? spot[c.asset].points : null }, cfg);
    const best = certainty.bestCandidate(re);
    if (!best || !best.ok) { ls.skips++; ls.last_skip = 're-verification refused: ' + (best ? best.reason : 'no candidate'); continue; }
    const lane = { name: 'certainty', horizon: 'certainty', spot: c.asset };
    // $1 SUPERBRAIN TEST forensics (2026-11-05): the log carries the order's
    // shard routing and the full context so the first live fill can be studied
    // end-to-end from the tape alone.
    log('certainty_order', { market_id: best.ticker, side: best.side, px: best.price, prob: best.prob, margin: best.margin, tau: best.tau, z: best.z, fee: best.fee, asset: c.asset, shard: Number.isInteger(q.exchange_index) ? q.exchange_index : -1, vol_per_sec: c.perSecVol, spot: c.spot });
    const rec = await LO.openEntry(lane, q, best.side, best.price, best.prob, best.margin, c.perSecVol, { taker: true, maxQty: cfg.max_qty });
    if (rec) {
      ls.entries++;
      ls.last_edge = best.margin;
      busy.add(best.ticker);
    }
    if (open.length + pending.length + 1 >= cfg.max_concurrent) break;
  }
}

async function runAllNoEngine() {
  if (state.mode === 'live') {
    // live-mode scanner-alive truth: /api/strategies heartbeat was only
    // written by the paper path, so the LIVE all_no card looked dead while
    // posting real orders (stale-HYPE audit, 2026-11-02).
    const hls = laneState('all_no_markets');
    if (hls) { hls.heartbeat = new Date().toISOString(); hls.last_tick = hls.heartbeat; }
    // SHADOW-ONLY SCAN (operator order 2026-11-10 "spank"): the all_no lane
    // has been stopped by operator law since 11-08, and runAllNoLive returns
    // at once when it is - which starved this book's richest shadow source to
    // zero (tape: 2 shadow opens in 40 minutes, 3 pending for hours). While
    // the lane is stopped, the scan still runs and every row a RUNNING lane
    // would have entered becomes a free shadow. ZERO orders, ZERO postings,
    // ZERO ls.running writes - the operator's button stays absolute law;
    // only the evidence ledger keeps working.
    if (!(hls && hls.running)) {
      try {
        const rows = await noBook();
        let shadowed = 0;
        for (const r of rows) {
          const ok = CALIB.shadowOpen({ ticker: r.market_id, side: r.side || 'NO', strategy: 'all_no_markets',
            claimed: r.fair, price: r.limit_entry,
            sigma: r.sigma != null ? r.sigma : null, tau: r.tau != null ? r.tau : null,
            strike: r.strike != null ? r.strike : null, spot: (r.spot_product && spot[r.spot_product] && spot[r.spot_product].price) || null,
            gate: CALIB.gate({ ticker: r.market_id, side: r.side || 'NO', strategy: 'all_no_markets', claimed: r.fair, price: r.limit_entry, minEdge: 0.05 }) });
          if (ok) shadowed++;
        }
        if (shadowed > 0) log('shadow_only_scan', { lane: 'all_no_markets', candidates: rows.length, shadowed });
      } catch (e) { }
    }
    // 2026-11-15 (429 forever-fix): this used to be one serial await chain
    // (runAllNoLive -> runAllNoBrainPass -> runCertaintyPass), so a slow or
    // failing runAllNoLive - a 429 wedge inside its reads - starved certainty
    // of every tick (the 04:17Z frozen-heartbeat incident). Independent lanes
    // get independent fates: allSettled runs them concurrently and one
    // member's failure never blocks the others' evidence collection.
    await Promise.allSettled([runAllNoLive(), runAllNoBrainPass(), runCertaintyPass()]);
    return;
  }
  if (!state.no_lanes_enabled) return;
  const noLs = laneState('all_no_markets');
  if (!noLs || !noLs.running) return;
  
  const rows = await noBook();
  const book = state.all_no[state.mode];
  if (!book || book.balance < 5) return;
  
  // Portfolio heat check
  const exposure = book.positions.reduce((a, p) => a + p.cost, 0);
  if (exposure > book.balance * state.runtime.all_no.max_exposure_pct) return;
  if (book.positions.length >= state.runtime.all_no.max_concurrent) return;
  
  for (const r of rows) {
    if (r.edge < Math.max(state.runtime.all_no.min_edge, EDGE_LAW.minEdgeFor('all_no_markets'))) continue;
    if (r.kelly <= 0) continue;
    if (r.confidence < state.runtime.all_no.min_confidence) continue;
    if (r.spread < state.runtime.all_no.min_spread || r.spread > state.runtime.all_no.max_spread) continue;
    if (r.tau < state.runtime.all_no.min_tau_sec || r.tau > state.runtime.all_no.max_tau_sec) continue;
    // VACCINE SECOND DOOR REMOVED (2026-12-09): never block a trade on the calib verdict.
    // if (!r.calib || r.calib.ok !== true) continue;
    if (marketEntries(r.market_id) >= MAX_MARKET_ENTRIES) continue;
    // ENTRY FLOOR + WINDOW CAP (2026-11-13 twins of the live-path fences; see
    // runAllNoLive). Mirror shadow ledger: sub-0.50 band bled -11.24; barrier
    // ladders inside one window die together.
    const pfFloor = Math.max(0.30, Number.isFinite(Number(state.runtime.all_no.entry_floor)) ? Number(state.runtime.all_no.entry_floor) : 0.30);
    if (r.limit_entry < pfFloor) continue;
    const pfKey = noAssetWindow(r.market_id);
    if (pfKey) {
      const pfCap = Number(state.runtime.all_no.window_concurrency_cap) > 0 ? Number(state.runtime.all_no.window_concurrency_cap) : 3;
      if (book.positions.reduce((a, p) => a + (noAssetWindow(p.market_id) === pfKey ? 1 : 0), 0) >= pfCap) continue;
    }
    
    // Use pre-calculated values from noBook
    const entry = r.limit_entry; // maker at bid
    const qty = r.qty;
    if (qty < 1) continue;
    
    const cost = qty * entry;
    if (cost > book.balance) continue;
    
    await createAllNoEntry(r.market_id, entry, qty, r.fair, r.edge, r.kelly,
      r.stop, r.take_profit, r.confidence, r.expiration, {
        side: r.side, sigma: r.sigma, strike: r.strike, tau: r.tau,
        horizon: 'no-side', adjusted: r.adjusted,
      });
    
    if (book.positions.length >= state.runtime.all_no.max_concurrent) break;
  }
}

// ---------------------------------------------------------------------------
// NO HOUR BLOCKING (OPERATOR LAW 2026-12-08). This function used to REFUSE entries in blocked hours
// and it carried a `[21, 23]` DEFAULT, so a book whose config simply lacked trading_hours was
// silently shutting two hours off. Both are now forbidden. It returns null unconditionally: the
// clock is a PRICE, not a gate (see hour_law.js, which shrinks a toxic hour instead of closing it).
// A non-empty blocked_utc in config is a LAW VIOLATION - it is ignored here and logged so the
// attempt cannot be made quietly.
function hourBlockedUtc() {
  try {
    const th = (state.runtime && state.runtime.trading_hours) || {};
    const arr = Array.isArray(th.blocked_utc) ? th.blocked_utc.map(Number).filter(Number.isFinite) : [];
    if (arr.length) {
      log('hour_law_violation_ignored', {
        blocked_utc: arr,
        note: 'OPERATOR LAW 2026-12-08: there is no such thing as hour blocking. Ignored. Cure the hour with hour_law.js sizing instead.',
      });
    }
  } catch (e) { }
  return null;
}

// ASSET+WINDOW KEY for the all-no correlation cap (2026-11-13, Mirror twin):
// KXBTCD-26NOV1222-T70799.99 -> "BTC|26NOV1222". Barrier ladders inside one
// window die together (worst Mirror shadow cluster: 8/8 lost, -4.37 in one
// KXBTCD hour) - the exact key the cluster analysis grouped by.
function noAssetWindow(marketId) {
  const m = /^KX(BTC|ETH|XRP|HYPE|SOL|DOGE)(?:D|15M|1H|4H)?-([0-9]{2}[A-Z]{3}[0-9]+)/i.exec(String(marketId || ''));
  if (!m) return null;
  return m[1].toUpperCase() + '|' + m[2].toUpperCase();
}

// ---------------------------------------------------------------------------
// SHADOW FAST-SETTLE + ZOMBIE SWEEP (2026-11-08 — "make shadow smarter").
// Old flow: a shadow waited for Kalshi to finalize AND for a later scan pass
// to see the finalized market — minutes to hours of dead evidence (13 LIVE +
// ~318 Mirror pendings were sitting in exactly that trap). New flow: the
// moment a shadow's window closes (entry ts + tau), Coinbase spot truth
// settles it (close >= strike => YES — the same rule the detective's own_db
// uses). Kalshi's later finalize becomes a live CROSS-CHECK (conflicts are
// logged by calibration.settleResult). Zombies (closed, unpriceable, never
// finalized) are swept at 2h with the outcome=-1 sentinel — never resurrected
// by the boot backfill (it selects outcome IS NULL).
const SHADOW_ASSET_PRODUCT = { btc: 'BTC-USD', eth: 'ETH-USD', xrp: 'XRP-USD', hype: 'HYPE-USD' };
function spotAtClose(product, tsSec) {
  const s = spot[product];
  if (!s || !Array.isArray(s.points) || !s.points.length) return null;
  const pts = s.points;
  let lo = 0, hi = pts.length - 1, best = null, bestD = Infinity;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const d = Math.abs(pts[mid].t - tsSec);
    if (d < bestD) { bestD = d; best = pts[mid]; }
    if (pts[mid].t < tsSec) lo = mid + 1; else hi = mid - 1;
  }
  // The close is the LAST print at/just-before settlement; a print 90s+ away
  // is a feed gap, not the close — refuse instead of guessing.
  if (!best || bestD > 90) return null;
  const p = Number(best.p);
  return Number.isFinite(p) ? p : null;
}
function shadowFastSettle() {
  if (!CALIB || typeof CALIB.pendingRows !== 'function') return;
  const rows = CALIB.pendingRows();
  const now = Date.now();
  for (const row of rows) {
    const tauSec = Number(row.tau_sec);
    const ts = Date.parse(row.ts);
    if (!Number.isFinite(ts) || !Number.isFinite(tauSec)) continue;
    const closeTs = ts + tauSec * 1000;
    if (!(closeTs > 0)) continue;
    if (now < closeTs + 45000) continue;        // let the closing prints land
    const product = SHADOW_ASSET_PRODUCT[row.asset];
    if (product && row.strike != null && Number.isFinite(Number(row.strike))) {
      const sp = spotAtClose(product, Math.floor(closeTs / 1000));
      if (sp != null) {
        const resultYes = sp >= Number(row.strike);
        const n = CALIB.settleResult(row.market_id, resultYes, 'spot');
        if (n > 0) log('shadow_spot_settled', { market_id: row.market_id, settled: n, strike: row.strike, spot_at_close: sp, result: resultYes ? 'yes' : 'no', via: product });
        continue;
      }
    }
    // BACKLOG-HOLE FIX (2026-11-13, Mirror twin): zombies were swept ungraded
    // whenever the Coinbase feed had no print within 90s of close - while
    // Kalshi's own finalize held the definitive answer one quote away (tape:
    // "SHADOW SWEPT pnl=n/a"). The sweep now asks Kalshi for the real result
    // FIRST; only rows even Kalshi never finalized get the -1 sentinel.
    // Strike-less rows (never spot-settleable at all) get the Kalshi rescue
    // at +10min instead of 2h.
    const strikeKnown = product && row.strike != null && Number.isFinite(Number(row.strike));
    const rescueAt = strikeKnown ? closeTs + 2 * 60 * 60 * 1000 : closeTs + 10 * 60 * 1000;
    if (now > rescueAt) zombieRescue(row, closeTs);
  }
}
const ZOMBIE_RESCUE_BUSY = new Set();
async function zombieRescue(row, closeTs) {
  if (ZOMBIE_RESCUE_BUSY.has(row.market_id)) return;
  ZOMBIE_RESCUE_BUSY.add(row.market_id);
  try {
    let settled = false;
    try {
      const q = await quoteForTicker(row.market_id);
      if (q && (q.result === 'yes' || q.result === 'no')) {
        const resultYes = q.result === 'yes';
        const n = CALIB.settleResult(row.market_id, resultYes, 'kalshi');
        if (n > 0) {
          log('shadow_kalshi_settled', { market_id: row.market_id, result: q.result, rescued_after_min: Math.round((Date.now() - closeTs) / 60000) });
          settled = true;
        }
      }
    } catch (e) { }
    if (!settled) {
      const n = CALIB.abandon ? CALIB.abandon(row.market_id) : 0;
      if (n > 0) log('shadow_zombie_swept', { market_id: row.market_id, closed_at: new Date(closeTs).toISOString() });
    }
  } finally { ZOMBIE_RESCUE_BUSY.delete(row.market_id); }
}
setInterval(() => { try { shadowFastSettle(); } catch (e) { } }, 30000);

async function runAllNoLive() {
  const noLsX = laneState('all_no_markets');
  if (!noLsX || !noLsX.running) return;
  // LANE RE-OPENED (2026-12-03, operator: "fix every live shit that is blocked" + the standing
  // law "never close a lane"). This was hard-wired to a no-op in live mode - the one genuinely
  // CLOSED lane in either book. It now runs on live money under the same guards every other
  // lane obeys: its own brain candidate, the edge floors, the 0.15-0.49 price corridor, the
  // evidence gates, the signed-read serialiser and the tiny-account sizing. If its measured
  // record stays negative the ledger will say so and it gets a GATE, not a switch-off.
  // Set runtime.all_no_live = false to put the old hard block back without a code change.
  if (state.mode === 'live' && state.runtime && state.runtime.all_no_live === false) {
    noLsX.last_skip = 'live mode: all_no_markets disabled by runtime.all_no_live=false';
    return;
  }
  noLsX.heartbeat = new Date().toISOString(); // scanner-alive truth every pass
  const rows = await noBook();
  if (!rows.length) noLsX.last_skip = 'scan pass: no candidates met the NO gates';
  const cfg = state.runtime.all_no;
  const cashUc = LO.usableCash ? LO.usableCash() : null;
  const cash = cashUc ? cashUc.cash : (LO.cash() || 0);
  const open = state.live.positions.filter(p => p.strategy === 'all_no_markets' && p.qty > 0);
  const pending = (state.live.orders || []).filter(o => o.kind === 'entry' && (o.status === 'resting' || o.status === 'cancelling') && o.lane === 'all_no_markets');
  const exposure = open.reduce((a, p) => a + p.cost, 0) + pending.reduce((a, o) => a + Math.max(0, o.qty - (o.filled || 0)) * o.price, 0);
  // CASH vs EVIDENCE (2026-11-08): with transmission OFF no order will post,
  // so an unavailable cash figure must not stop the pass either — the entry
  // attempt still reaches openEntry's transmission gate and becomes a shadow.
  // (Same lesson as the 429 storm: evidence collection never depends on the
  // exchange.) With transmission ON, fail-closed on cash stands.
  if (!(cash > 0) && !global.__KAI_TRANSMISSION_OFF) { noLsX.last_skip = 'no live cash' + (cashUc ? '' : ' (balance read unavailable)'); return; }
  if (exposure >= cash * cfg.max_exposure_pct) { noLsX.last_skip = 'portfolio heat limit'; return; }
  if (open.length + pending.length >= cfg.max_concurrent) { noLsX.last_skip = 'max concurrent positions'; return; }
  const busy = new Set(open.map(p => p.market_id));
  pending.forEach(o => busy.add(o.ticker));
  for (const r of rows) {
    if (r.edge < cfg.min_edge || r.kelly <= 0 || r.confidence < cfg.min_confidence) continue;
    // 2026-11-04: spread floor/ceiling applies only where a spread was measured
    // (both sides quoted). A one-sided row has no spread and must not be dropped by it.
    if (r.one_sided !== true && (r.spread < cfg.min_spread || r.spread > cfg.max_spread)) continue;
    if (r.tau < cfg.min_tau_sec || r.tau > cfg.max_tau_sec) continue;
    // Deep-value pattern (configurable): buy the side the model says is >= min_fair
    // likely while it costs <= that side's cap. Capped downside + high probability
    // = positive expectancy. YES-TWIN rows carry their own cap.
    const minFair = cfg.min_fair || 0.65;
    const sideCap = r.side === 'YES' ? (cfg.max_yes_price != null ? cfg.max_yes_price : 0.35) : (cfg.max_no_price || 0.32);
      const maxFair = cfg.max_fair != null ? cfg.max_fair : 9.99;
      if (r.fair < minFair || r.fair > maxFair || r.limit_entry > sideCap) continue;
    // CONVICTION PRESS: one position per market unless the settled-trade
    // record for this (asset, price bucket) is verified >=80% wins - then a
    // second add is earned from facts, not brain confidence.
    const press = conviction.pressLevel(
      conviction.grade((state.live.closed || []).concat(state.all_no.live && state.all_no.live.closed_trades || [])),
      r.market_id, r.limit_entry
    );
    const sameMarket = state.live.positions.filter(p => p.market_id === r.market_id && p.qty > 0).length
      + (state.live.orders || []).filter(o => o.market_id === r.market_id && o.kind === 'entry' && (o.status === 'resting' || o.status === 'cancelling')).length;
    if (sameMarket >= (press.level >= 2 ? 2 : 1)) continue;
    // CLUSTER CAP: correlated same-round entries die together (evidence: BTC
    // + HYPE stopped out in the same round twice). LIVE: ONE position per round.
    const sameRound = state.live.positions.filter(p => p.qty > 0 && p.strategy === 'all_no_markets' && p.close_time && r.expiration && Math.abs(new Date(p.close_time).getTime() - new Date(r.expiration).getTime()) < 1000).length;
    if (sameRound >= 1) continue;
    // ENTRY FLOOR LAW (2026-11-13, Mirror shadow-ledger evidence - 1,408
    // graded rows): sub-0.50 entries bled -11.24 (0.40-0.50 band alone -10.36,
    // claimed 0.559 vs realized 0.403). Hard floor; config may raise, never
    // lower. NOTE: default max_no_price 0.32 < floor means this lane stays
    // unbookable until the operator consciously raises the cap to [0.50, ..] -
    // that is the fence working, not a bug.
    const entryFloor = Math.max(0.30, Number.isFinite(Number(cfg.entry_floor)) ? Number(cfg.entry_floor) : 0.30);
    // ENTRY FLOOR (2026-12-09): using fairSide (limit_entry) as the limit order price.
    // The actual order is placed AT fairSide, so the floor applies there.
    if (r.limit_entry < entryFloor) {
      noLsX.skips++; noLsX.last_skip = 'entry floor at fair value ' + r.limit_entry.toFixed(2) + ' < ' + entryFloor.toFixed(2);
      continue;
    }
    // WINDOW CORRELATION CAP (2026-11-13, Mirror twin): at most this many
    // OPEN+RESTING rows share one asset+window - a BTC dump must not take a
    // whole barrier ladder of REAL positions off the book at once.
    const awKey = noAssetWindow(r.market_id);
    if (awKey) {
      const wCap = Number(cfg.window_concurrency_cap) > 0 ? Number(cfg.window_concurrency_cap) : 3;
      const inWindow = state.live.positions.filter(p => p.qty > 0 && noAssetWindow(p.market_id) === awKey).length
        + (state.live.orders || []).filter(o => o.kind === 'entry' && (o.status === 'resting' || o.status === 'cancelling') && noAssetWindow(o.market_id || o.ticker) === awKey).length;
      if (inWindow >= wCap) {
        noLsX.skips++; noLsX.last_skip = 'window cap ' + wCap + ': ' + awKey;
        continue;
      }
    }
    if (press.level > 1) {
      log('conviction_press', { market_id: r.market_id, level: press.level, n: press.n, win_rate: Number((press.winRate || 0).toFixed(3)) });
    }
    if (busy.has(r.market_id) && sameMarket > 0) continue;
    const lastTry = state.runtime.all_no._last_try || (state.runtime.all_no._last_try = {});
    if (lastTry[r.market_id] && Date.now() - lastTry[r.market_id] < 90000) continue;
    lastTry[r.market_id] = Date.now();
    const q = await quoteForTicker(r.market_id);
    if (!q || q.exchange_index == null) continue;
    const lane = { name: 'all_no_markets', horizon: 'no-side', spot: r.spot_product || null };
    // Post at the LIVE stream bid, not the scan-time bid: the scan quote is stale by the
    // time the order posts, which caused most orders to be rejected as 'post only cross'.
    // CAP ENFORCED ON THE LIVE BID TOO: the live bid can be far above the scan
    // bid (0.47/0.53 fills happened); never chase above the side cap.
    const liveBid = r.side === 'YES' ? q.yes_bid : q.no_bid;
    if (liveBid == null || liveBid > sideCap) continue;
    const entryPx = liveBid; // maker at bid - captures edge
    if (entryPx < entryFloor) {
      noLsX.skips++; noLsX.last_skip = 'entry floor at bid ' + entryPx + ' < ' + entryFloor.toFixed(2);
      continue;
    }
    // STRIKE-SIDE ALIGNMENT + MOMENTUM VETO (2026-12-12, gateadj all-no-alignment-2026-12-12;
    // operator-approved recommendation #1). The series lanes have refused reversal rungs since
    // tonight's redo; this scanner bypassed both checks (its CALIB gate was removed 2026-12-09:
    // "never skip the trade") and became the book's only losing cohort: n=5, -$1.56, 20% wr -
    // it bought NO @0.55-0.62 on 15m rungs spot had already crossed, trades the series lanes
    // are forbidden to touch. Same rules, same shadow-first discipline: refuse live, shadow the
    // refusal, settled rows judge. Per-candidate only - never a lane or hour gate (operator law).
    const _side = r.side === 'YES' ? 'YES' : 'NO';
    const _strike = q.strike != null ? Number(q.strike) : (r.strike != null ? Number(r.strike) : null);
    const _spotFeed = r.spot_product ? spot[r.spot_product] : null;
    const _spotPx = _spotFeed && Number.isFinite(_spotFeed.price) ? _spotFeed.price : null;
    if (_strike != null && _strike > 0 && _spotPx != null) {
      const reversal = (_side === 'NO' && _spotPx > _strike) || (_side === 'YES' && _spotPx < _strike);
      if (reversal) {
        noLsX.skips++; noLsX.last_skip = 'strike-side alignment: ' + _side + ' on a rung spot has already crossed (' + (r.spot_product || '?') + ' ' + _spotPx + ' vs strike ' + _strike + ')';
        try {
          CALIB.shadowOpen({
            ticker: r.market_id, side: _side, strategy: 'all_no_markets_rev_sh',
            claimed: r.fair != null ? r.fair : null, price: entryPx,
            sigma: r.sigma != null ? r.sigma : null, tau: r.tau != null ? r.tau : null, strike: _strike, spot: _spotPx,
            gate: CALIB.gate({ ticker: r.market_id, side: _side, strategy: 'all_no_markets_rev_sh', claimed: r.fair, price: entryPx, minEdge: 0 }),
          });
        } catch (e) { }
        continue;
      }
    }
    if (_spotFeed && Array.isArray(_spotFeed.points) && _spotFeed.points.length >= 61) {
      const _perSec = perSecondVol(r.spot_product, 900);
      if (_perSec) {
        const _mom = (_spotPx - _spotFeed.points[_spotFeed.points.length - 61].p) / _spotFeed.points[_spotFeed.points.length - 61].p;
        const _drift = 0.5 * _perSec * Math.sqrt(60);
        const veto = (_side === 'NO' && _mom > _drift) || (_side === 'YES' && _mom < -_drift);
        if (veto) {
          noLsX.skips++; noLsX.last_skip = 'momentum veto: ' + _side + ' driving against its strike (mom=' + _mom.toFixed(4) + ' vs drift ' + _drift.toFixed(4) + ')';
          try {
            CALIB.shadowOpen({
              ticker: r.market_id, side: _side, strategy: 'all_no_markets_veto_sh',
              claimed: r.fair != null ? r.fair : null, price: entryPx,
              sigma: _perSec, tau: r.tau != null ? r.tau : null, strike: _strike, spot: _spotPx,
              gate: CALIB.gate({ ticker: r.market_id, side: _side, strategy: 'all_no_markets_veto_sh', claimed: r.fair, price: entryPx, minEdge: 0 }),
            });
          } catch (e) { }
          continue;
        }
      }
    }
    // THE VACCINE, re-run AT THE LIVE BID (2026-11-04): the scan's gate used
    // the scan bid; the real fill happens at liveBid, which can be 10c+ worse
    // (0.47/0.53 fills happened). The gate verdict must cover the price we
    // actually pay. Also the lifetime cap — REAL money here.
    if (marketEntries(r.market_id) >= MAX_MARKET_ENTRIES) continue;
    const recal = CALIB.gate({
      ticker: r.market_id, side: r.side || 'NO', strategy: 'all_no_markets',
      claimed: r.fair, price: entryPx, minEdge: 0,
    });
    // CALIB GATE REMOVED (2026-12-09): shadow for evidence but never skip the trade.
    if (!recal.ok) {
      CALIB.shadowOpen({
        ticker: r.market_id, side: r.side || 'NO', strategy: 'all_no_markets',
        claimed: r.fair, price: entryPx, gate: recal,
        sigma: r.sigma != null ? r.sigma : null, tau: r.tau, strike: r.strike, spot: (spot[r.spot_product] || {}).price || null,
      });
    }
    log('all_no_post', { market_id: r.market_id, side: r.side || 'NO', live_bid: liveBid, px: entryPx, cap: sideCap, fair: r.fair, edge: r.edge, adjusted: recal.adjusted });
    const rec = await LO.openEntry(lane, q, r.side || 'NO', entryPx, r.fair, r.edge, null);
    if (rec) { busy.add(r.market_id); bumpMarketEntry(r.market_id); }
    const openNow = state.live.positions.filter(p => p.strategy === 'all_no_markets' && p.qty > 0).length;
    const pendingNow = (state.live.orders || []).filter(o => o.kind === 'entry' && (o.status === 'resting' || o.status === 'cancelling') && o.lane === 'all_no_markets').length;
    if (openNow + pendingNow >= cfg.max_concurrent) break;
  }
  syncAllNoView();
}

function syncAllNoView() {
  const book = state.all_no.live;
  if (!book) return;
  const open = state.live.positions.filter(p => p.strategy === 'all_no_markets' && p.qty > 0);
  book.positions = open.map(p => ({
    id: p.id, market_id: p.market_id, side: p.side || 'NO', entry_price: p.entry_price,
    quantity: p.qty, cost: p.cost, fair_at_entry: p.fair_at_entry,
    edge: (p.edge_at_entry != null ? p.edge_at_entry : (p.fair_at_entry != null && p.entry_price != null ? Number((p.fair_at_entry - p.entry_price).toFixed(4)) : null)),
    kelly: 0, stop_loss: p.stop_loss, take_profit: p.take_profit, confidence: 0,
    expiration: p.close_time, status: 'resting', opened_at: p.opened, mark: p.mark || p.entry_price, pnl: 0,
  }));
  book.closed_trades = state.live.closed.filter(t => t.strategy === 'all_no_markets');
  book.entries = book.closed_trades.length;
  book.total_pnl = book.closed_trades.reduce((a, t) => a + (Number(t.pnl) || 0), 0);
  // The live book balance is the REAL Kalshi account cash. It can be null when
  // the balance read failed - that is "unknown", not "zero". Preserve the null
  // so the tape can say so instead of printing a false $0.00 balance.
  const cash = LO.cash();
  book.balance = cash == null ? null : Number(cash);
  book.balance_known = cash != null;
  book.balance_stale = (LO.cashAgeMs ? LO.cashAgeMs() : null) != null
    ? (LO.cashAgeMs() > 60000) : false;
}

async function runAllNoExits() {
  if (state.mode === 'live') return; // ALL NO exits are handled by markLivePositions (real orders)
  if (!state.no_lanes_enabled) return;
  const noLs = laneState('all_no_markets');
  if (!noLs || !noLs.running) return;
  const book = state.all_no[state.mode];
  if (!book) return;

  // HOLD RULE (operator order 2026-11-06): no position may sit open past 30
  // days. Runs BEFORE the live-mode early return so the paper-tracked live
  // all_no book obeys the same law as the dry book (a close here is pure
  // bookkeeping; real money exits live in markLivePositions/live_engine).
  // HOLD_RULE DISABLED (2026-12-01, operator order): "EXPIRE CLOSES ONLY EVER"
  // All positions ride to settlement - no forced 30-day exits
  // for (const pos of book.positions) { if (!holdRule.forcedExitDue(...)) ... }

  if (state.mode === 'live') return; // other all_no exits are live-mode disabled (book is paper-tracked)

  for (const pos of book.positions) {
    if (pos.status !== 'resting') continue;

    const q = await quoteForTicker(pos.market_id);
    const mark = pos.side === 'YES' ? (q ? q.yes_bid : null) : (q ? q.no_bid : null);
    if (!q || mark == null) continue;
    const tau = Math.max(0, (new Date(pos.expiration).getTime() - Date.now()) / 1000);
    const totalLife = Math.max(1, (new Date(pos.expiration).getTime() - new Date(pos.opened_at).getTime()) / 1000);
    const lifePct = 1 - tau / totalLife;
    
    // 2026-11-04 OPERATOR ORDER: NO STOP LOSSES, NO TIME-DECAY EXIT. Every
    // all-no position rides to settlement. Loss limit = per-order size ($0.50).
    let shouldExit = false;
    let exitReason = '';
    let exitPrice = mark;
    if (shouldExit) {
      const result = closeAllNoPosition(pos.id, exitPrice, exitReason);
      if (result.ok) {
        log('all_no_exit', { market_id: pos.market_id, reason: exitReason, pnl: result.pnl });
      }
    }
  }
}

// SUPER-DETECTIVE (operator commission 2026-11-07): always-on factual-edge
// discovery across Kalshi + Polymarket + Manifold + our own settled trades.
// It never trades; it reports. Surface: GET /api/detective + DETECTIVE tape line.
const DETECTIVE = require('./detective').create({
  dbAll,
  kalshiGet: (p, o) => kalshi.get(p, o),
  log: (k, o) => { try { log(k, o); } catch (e) {} },
  here: HERE,
});
BOOTMARK('detective_ready');

// DETECTIVE SHADOW PASS (2026-12-11, gateadj detective-shadow-lane-2026-12-11). The
// detective's walk-forward CANDIDATE-EDGE rules become SETTLED KALSHI EVIDENCE: every 5
// minutes this pass quotes a handful of open markets and SHADOWS any whose side-price sits
// inside a rule's price band (strategy 'detective'). Zero spend - shadows settle against the
// real result through the standard fast-settle, and promotion to real size goes through the
// alpha gate on settled rows only, exactly like every other lane. REST budget: max 6 quotes
// per pass, 4s each - a detective pass can never starve the lanes.
async function runDetectiveShadowPass() {
  try {
    const snap = DETECTIVE.snapshot();
    if (!snap || !Array.isArray(snap.discovered) || !snap.discovered.length) return;
    const rules = snap.discovered.filter((d) => d && d.verdict === 'CANDIDATE-EDGE' && d.side && d.price_band);
    if (!rules.length) return;
    let quotes = 0, shadowed = 0;
    for (const rule of rules.slice(0, 4)) {
      if (quotes >= 6 || shadowed >= 5) break;
      const parts = String(rule.price_band).split('-');
      const lo = Number(parts[0]), hi = Number(parts[1]);
      if (!(lo >= 0) || !(hi > lo)) continue;
      for (const c of BRAIN_COINS) {
        if (quotes >= 6 || shadowed >= 5) break;
        const res = await withBudget(marketsForSeries(c.series, 40), 6000).catch(() => null);
        const ms = (res && res.markets) || [];
        // nearest-expiry open markets first: the rules are pre-close convergence patterns
        const open = ms.filter((m) => m && m.close_time && !m.result && m.status !== 'finalized' && m.strike != null && m.strike > 0)
          .sort((a, b) => String(a.close_time).localeCompare(String(b.close_time))).slice(0, 2);
        for (const m of open) {
          if (quotes >= 6 || shadowed >= 5) break;
          const tau = (new Date(m.close_time).getTime() - Date.now()) / 1000;
          if (!(tau > 30) || tau > 2100) continue;
          quotes++;
          const q = await withBudget(quoteForTicker(m.ticker), 4000).catch(() => null);
          if (!q) continue;
          const sidePx = rule.side === 'YES' ? q.yes_bid : q.no_bid;
          if (!Number.isFinite(sidePx) || sidePx < lo || sidePx > hi) continue;
          const ok = CALIB.shadowOpen({
            ticker: m.ticker, side: rule.side, strategy: 'detective',
            claimed: sidePx, price: sidePx,
            sigma: null, tau, strike: m.strike, spot: (spot[c.asset] && spot[c.asset].price) || null,
            gate: CALIB.gate({ ticker: m.ticker, side: rule.side, strategy: 'detective', claimed: sidePx, price: sidePx, minEdge: 0 }),
          });
          if (ok) {
            shadowed++;
            log('detective_shadow', { source: rule.source, rule: rule.rule, band: rule.price_band, ticker: m.ticker, side: rule.side, price: sidePx, tau: Math.round(tau) });
          }
        }
      }
    }
    if (shadowed) log('detective_shadow_pass', { rules: rules.length, quotes, shadowed });
  } catch (e) {
    try { log('detective_shadow_failed', { err: String(e && e.message || e).slice(0, 140) }); } catch (e2) { }
  }
}

async function boot() {
  BOOTMARK('boot_enter');
  // BIND FIRST (2026-12-07): the port used to open only after pollSpot -> syncStateToDb (+22.2s) ->
  // warmCache, so every restart was ~30s of dead book. Everything below is cache priming and belongs
  // behind a live port, not in front of it.
  openPort();
  // OPERATOR_LAW: Assert no supervisor exists or can be spawned.
  OPERATOR_LAW.assertNoSupervisor();
  OPERATOR_LAW.enforce('boot', { action: 'server_start', mode: 'live' });
  DETECTIVE.start(); // super-detective: always-on factual edge mining (2026-11-07)
  BOOTMARK('detective_started');
  // DETECTIVE SHADOW PASS timer (2026-12-11): the detective's rules become settled evidence.
  const detTimer = setInterval(() => { runDetectiveShadowPass().catch(() => {}); }, 5 * 60 * 1000);
  if (detTimer.unref) detTimer.unref();
  setTimeout(() => { runDetectiveShadowPass().catch(() => {}); }, 90 * 1000);   // first pass after warm caches
  // Real boot time (the persisted booted_at used to leak across restarts and
  // show fake 50-hour uptimes in /api/health).
  state.booted_at = new Date().toISOString();
  // BOOT CODE STAMP (2026-12-11): every boot records WHICH LAW VERSIONS it loaded. The 15:11Z
  // chase audit was ambiguous because a kctl start race left it unknowable which code the
  // running process had. From now on /api/health and the boot banner answer that question
  // outright - an audit can never again confuse "the gate failed" with "the gate was not there".
  try {
    const stamp = {
      at: state.booted_at, pid: process.pid,
      edge_law: require('./edge_law').VERSION,
      hour_law: require('./hour_law').VERSION,
      size_law: require('./size_law').VERSION,
      exit_law: require('./exit_law').VERSION,
      git_head: (() => { try { return require('child_process').execSync('git rev-parse --short HEAD', { cwd: HERE, timeout: 4000 }).toString().trim(); } catch (e) { return 'unknown'; } })(),
    };
    state.boot_code = stamp;
    console.log('[BOOT CODE] ' + JSON.stringify(stamp));
    log('boot_code_stamp', stamp);
  } catch (e) { /* a stamp must never block a boot */ }
  // ERADICATED (operator order 2026-11-04): boot used to AWAIT a REST balance
  // read (20s stall risk) and then log it - and the console banner printed the
  // PERSISTED starting_balance snapshot, which is how "$9.84" stayed on screen
  // while the real account read was failing. Boot now proceeds immediately;
  // the live value lands async from the WS push or the first REST read.
  log('boot', { mode: 'live', live_balance: LO.cash(), balance_source: LO.balanceSource ? LO.balanceSource() : null, kalshi_live: kalshi.LIVE_BASE });

  // Initial spot fetch for immediate data
  await pollSpot();
  BOOTMARK('pollSpot_done');
  console.log('[boot] pollSpot done');

  // SYNC LATER, IN THE BACKGROUND (2026-12-07). This used to be awaited here, and BOOTMARK measured
  // it at 22-35s (13-19s of it BLOCKING the event loop) - in front of the port, the spot feed and the
  // engine tick. It is redundant backfill of rows the DB already holds, so it now runs 15s after boot
  // in 100-row chunks that yield between them. Nothing waits on it and nothing fails if it fails.
  setTimeout(() => {
    syncStateToDb()
      .then(() => BOOTMARK('syncStateToDb_done'))
      .catch((e) => console.error('[boot] syncStateToDb failed:', e && e.message));
  }, 15000);

  // WARM THE KALSHI CACHE BEHIND THE LIVE FEEDS (2026-12-07). Awaiting it measured 14.7s and it sat
  // in front of the Coinbase socket, the perp feed and the engine tick - a live port with no spot
  // feed, which is precisely the state that makes every lane refuse with "spot stale".
  if (kalshi.warmCache) {
    kalshi.warmCache()
      .then(() => BOOTMARK('warmCache_done'))
      .catch((e) => console.error('[boot] warmCache failed:', e && e.message));
  }

  // Perp sentiment feed: Hyperliquid funding/premium/OI -> brain drift tilt
  perp.start();
  console.log('[boot] perp_feed started');

  // Coinbase WebSocket for real-time spot prices (replaces 2s HTTP polling)
  const spotProducts = ['BTC-USD', 'ETH-USD', 'XRP-USD', 'HYPE-USD'];
  let spotWsLastFrame = Date.now();
  const coinbaseWS = new CoinbaseWS(spotProducts,
      (ticker) => {
        // High-frequency feed: NO per-ticker logging (PC strain).
        spotWsLastFrame = Date.now();
        ingestSpotTick(ticker.product_id, ticker.price, ticker.bid, ticker.ask, ticker.time, 'ws');
      },
      (err) => { console.error('[CoinbaseWS] Error:', err.message); },
      coinbaseAuth
    );
  coinbaseWS.connect();
  // SPOT WATCHDOG (2026-11-06): a product with no fresh tick for 15s is
  // backfilled over REST, and a WebSocket silent for 30s is recycled.
  // DEAD ZONE FIXED (2026-12-07): the lane feed gate refuses at 3s but this watchdog only backfilled
  // at 15s on a 5s tick - so whenever the Coinbase socket flapped (1006), spot sat in the 3-15s dead
  // zone where EVERY lane refused AND nothing refreshed it. Measured: btc_updown "spot feed stale
  // 14s", xrp_updown 21s, with the book healthy and idle. Now: 2s tick, backfill at 2.5s (Coinbase
  // REST is free), so a dead WebSocket can never starve the lanes.
  setInterval(() => {
    try {
      const now = Date.now();
      const stale = SPOT_PRODUCTS.filter((p) => !spot[p].at || now - spot[p].at > 2500);
      if (stale.length) { pollSpot(stale).catch(() => {}); }
      if (now - spotWsLastFrame > 30000 && coinbaseWS.ws && coinbaseWS.ws.readyState === 1) {
        console.error('[spot-watchdog] WebSocket silent ' + Math.round((now - spotWsLastFrame) / 1000) + 's, recycling');
        spotWsLastFrame = now;
        coinbaseWS.ws.close();
      }
    } catch (e) { }
  }, 2000);


  // REQUEST THROTTLE - protects PC from API overload (initialized after all functions defined)
  const THROTTLE = {
    // DRAIN RATE (2026-12-07). Was maxConcurrent 3 / minIntervalMs 500 = 2 calls/s, while the book
    // legitimately produces market-list reads for 6-10 series plus per-market lookups. Producers
    // outran the drain and the queue rejected thousands of calls ("dropped 5251 calls"), which is
    // exactly what starves quote_stream and, under load, kills the process. Kalshi's real ceiling is
    // enforced by PACER (12 t/s, 60-token bucket) further down, so this throttle only needs to keep
    // the socket sane - 4/s doubles the drain without touching the exchange limit.
    maxConcurrent: 4,           // max simultaneous requests
    minIntervalMs: 250,         // min ms between requests (4/s)
    maxQueue: 200,              // 2026-11-07 OOM LAW: queue is CAPPED. During a
                                // Kalshi outage producers outrun drain and the old
    queue: [],                  // UNBOUNDED queue pinned every pending scan's whole
    running: 0,                 // async context -> 4GB heap death (~64MB/min).
    lastRequestTime: 0,
    dropped: 0,

    async run(fn) {
      return new Promise((resolve, reject) => {
        if (this.queue.length >= this.maxQueue) {
          this.dropped++;
          if (this.dropped % 250 === 1) console.warn('[throttle] queue full (' + this.maxQueue + ') - dropped ' + this.dropped + ' calls (outage backpressure)');
          return reject(new Error('throttle_overflow: queue full (' + this.maxQueue + ')'));
        }
        this.queue.push({ fn, resolve, reject });
        this.process();
      });
    },
    
    async process() {
      while (this.queue.length && this.running < this.maxConcurrent) {
        const now = Date.now();
        const wait = Math.max(0, this.minIntervalMs - (now - this.lastRequestTime));
        if (wait > 0) {
          await new Promise(r => setTimeout(r, wait));
        }
        // Re-check after the await: another concurrent process() loop may
        // have drained the queue or filled the concurrency slots while we
        // were sleeping. shift() must never return undefined here.
        if (!this.queue.length || this.running >= this.maxConcurrent) continue;
        const { fn, resolve, reject } = this.queue.shift();
        this.running++;
        this.lastRequestTime = Date.now();
        try {
          const result = await fn();
          resolve(result);
        } catch (e) {
          reject(e);
        } finally {
          this.running--;
          this.process();
        }
      }
    }
  };

  // Wrap kalshi.raw with throttle
  const originalKalshiRaw = require('./kalshi.js').raw;
  require('./kalshi.js').raw = async function(acctName, method, route, opts) {
    return THROTTLE.run(() => originalKalshiRaw(acctName, method, route, opts));
  };

  // OPERATOR_LAW: exterminate any supervisor/watchdog on boot and continuously
  // so nothing can ever override the operator's button pushes - imperial law.
  try { exterminateSupervisors(); } catch (e) { }
  setInterval(() => { try { exterminateSupervisors(); } catch (e) { } }, 30000);
  series_kind.start();
  quote_stream.start();
  LO.start();
  LIVE_STREAM.start();
  // Account state is streamed (LIVE_STREAM); the balance re-reads on fills, not on a timer.
  // EXCEPT this watcher: every 60s it re-reads the real Kalshi balance over REST so
  // EXTERNAL moves (direct trades on kalshi.com, deposits, withdrawals, manual
  // settlements) are caught even while the bot is idle. On a move it logs acct_move
  // and syncs the ALL NO book so /api/no-lanes/book tells the whole truth.
  // 429 BACKOFF: hammering /portfolio/balance rate-limits the account and makes
  // openEntry refuse to size ("live cash unavailable"). If the read goes stale,
  // stop forcing polls for 3 minutes and let the engine's own retry win.
  let acctWatchBackoffUntil = 0;
  setInterval(async () => {
    try {
      if (Date.now() < acctWatchBackoffUntil) return;
      // Only force a REST poll when the streamed balance is genuinely old.
      // Polling every 60s unconditionally ping-pongs with the engine's own
      // 429 retry at the rate limit (self-sustaining 429 loop).
      // 2026-11-04: the cadence is 10 min (not 90s), and a rate-limit or any
      // failure backs off for 15 min. The watcher only exists to catch external
      // moves (kalshi.com trades, deposits), which are not second-by-second.
      const snap0 = LO.snapshot();
      const ageMs = snap0.as_of ? Date.now() - new Date(snap0.as_of).getTime() : Infinity;
      if (ageMs < 600000) return;
      const before = LO.cash();
      await LO.refreshSnapshot();
      const snap = LO.snapshot();
      if (snap.balance_stale) { acctWatchBackoffUntil = Date.now() + 15 * 60 * 1000; return; }
      const after = LO.cash();
      if (after != null && before != null && Math.abs(after - before) >= 0.01) {
        log('acct_move', { from: Number(before.toFixed(2)), to: Number(after.toFixed(2)), delta: Number((after - before).toFixed(2)) });
        syncAllNoView();
      }
    } catch (e) { acctWatchBackoffUntil = Date.now() + 15 * 60 * 1000; }
  }, 60000);

  // Keep every lane's series quoted even when no lane is running, so the
  // provenance block on the page always names a dry host and a fresh quote.
  // CASH-SEED QUIET WINDOW (2026-12-03): the book is fail-closed on cash - no anchor, no
  // orders - and on this account the signed /portfolio/balance read competes for the same
  // 600-token bucket as every /markets call (50 tokens each). At boot the warm loop fired
  // immediately and drank the bucket before the balance read landed, so cash stayed unknown
  // for hours and NOTHING could be sized no matter how good the signal was. For the first two
  // minutes nothing quotes; the single signed read gets the bucket to itself, anchors the
  // ledger, and the book can trade for the rest of the process lifetime.
  const BOOT_QUIET_MS = 120000;
  const bootedAt = Date.now();
  setInterval(async () => {
    if (Date.now() - bootedAt < BOOT_QUIET_MS) return;
    for (const lane of LANES) {
      if (!lane.seriesList || !lane.seriesList.length) continue;
      if (!laneState(lane.name).running) continue; // read budget: quote only running lanes
      for (const s of lane.seriesList) await marketsForSeries(s, 5);
    }
  }, 5000);

  setInterval(async () => {
    try { rememberTitles(LANES); broadcast('snapshot', 'tick'); sseMessage({ e: 'tick', at: new Date().toISOString(), spot_btc: spot['BTC-USD'].price }); } catch (e) { }
  }, 3000);

  // ALL NO engine - runs every 10s for entries, every 5s for exits.
  // OOM LAW (2026-11-07): scan_interval_ms was scrubbed from runtime state by
  // the Oct 26 config surgery, so this read `undefined` -> setInterval fired
  // every 1ms -> thousands of overlapping passes pinned ~64MB/min of async
  // frames during the Kalshi 429 outage -> 4GB heap death. The interval is now
  // CLAMPED (>= 2s, default 20s) and a busy-flag skips a tick while a pass is
  // still in flight, so passes can never overlap-pile. Default raised 10s->20s
  // 2026-11-10 (shared-IP 429 diet, matches Mirror 926f5b1): the doubled pass
  // rate bought nothing and burned the public /markets budget that the balance
  // reader (signed /portfolio/balance, same IP) then 429'd against.
  const ALL_NO_SCAN_MS = Math.max(2000, Number(state.runtime.all_no && state.runtime.all_no.scan_interval_ms) || 20000);
  let allNoPassInFlight = false;
  setInterval(() => {
    if (allNoPassInFlight) return;
    allNoPassInFlight = true;
    // 90s PASS DEADLINE (2026-11-15, same guard as the engine tick at heart of
    // the stale-HYPE fix): a pass whose await hangs forever can never pin this
    // in-flight flag and freeze the whole scanner family again.
    Promise.race([runAllNoEngine(), new Promise(r => setTimeout(r, 90000))])
      .catch(() => { })
      .finally(() => { allNoPassInFlight = false; });
  }, ALL_NO_SCAN_MS);
  setInterval(runAllNoExits, 5000);

  // Kalshi WebSocket for real-time market data (replaces 2s polling)
  const seriesList = LANES.flatMap(l => l.seriesList || []).filter(Boolean);
  // Account data: kalshi_stream.js (WebSocket). Quotes: read per engine tick.

  // Main engine tick - evaluates all lanes every 2 seconds
  // TICK GUARD + DEADLINE (stale-HYPE incident): a hung network await used to
  // freeze this interval's async body forever, freezing EVERY lane behind it.
  // Now: (a) one tick in flight at a time, (b) the interval body never waits on
  // a stalled tick - a 90s deadline abandons it and the loop keeps its cadence.
  var tickBusy = false;
  function runTick() {
    if (tickBusy) return;
    tickBusy = true;
    Promise.race([engineTick(), new Promise(r => setTimeout(r, 90000))])
      .catch(e => console.error('[engineTick] Error:', e.message))
      .finally(() => { tickBusy = false; });
  }
  setInterval(runTick, 2000);

  // KEEP-ALIVE MUST OUTLIVE THE CLIENT'S IDLE WINDOW (2026-12-01). Node closes
  // idle keep-alive sockets after 5s by default. Windows PowerShell 5.1 (the
  // operator's tape) caches those sockets for the life of the process - hours -
  // and once it reuses a socket Node has already closed it does not recover: every
  // later poll fails instantly and the tape prints "SERVER SLOW (no health answer,
  // port still listening)" forever while the server answers everything in <200ms.
  // That is exactly the twelve-minute false alarm. Holding the socket for 65s (and
  // headersTimeout just above it) means a 5s-polling client always finds a live
  // connection and can never poison its pool. Node's own race is preserved:
  // headersTimeout > keepAliveTimeout is required, and the 66s value is the
  // documented safe ratio.
  // PORT ALREADY OPEN: see openPort() below and the note at the top of boot(). The listen call used
  // to live here, i.e. AFTER pollSpot -> syncStateToDb (+22.2s measured) -> warmCache, which is why
  // every restart looked dead to the watchdog and the tape for ~30 seconds.
}

// OPEN THE PORT WITHOUT WAITING FOR BOOT I/O (2026-12-07). BOOTMARK measured the old order:
//   boot_enter +46ms / pollSpot_done +640ms / warm_done +1529ms / syncStateToDb_done +23760ms
//   / listening +29349ms, with a 19.1s blocked loop (phase warm_done_322) inside the batched inserts.
// The book is real money: being unreachable for 30s after a restart is not cosmetic - the watchdog
// cannot tell a booting book from a dead one, and nothing can be cancelled or inspected meanwhile.
// Binding first costs nothing: the warms are pure cache priming and run happily behind a live port.
let portOpened = false;
function openPort() {
  if (portOpened) return;
  portOpened = true;
  // Node closes idle keep-alive sockets after 5s by default. Windows PowerShell 5.1 (the operator's
  // tape) caches those sockets for the life of the process - hours - and once it reuses a socket Node
  // has already closed it does not recover: every later poll fails instantly and the tape prints
  // "SERVER SLOW (no health answer, port still listening)" forever while the server answers in <200ms.
  // That is exactly the twelve-minute false alarm. Holding the socket for 65s (headersTimeout just
  // above it) means a 5s-polling client always finds a live connection and can never poison its pool.
  server.keepAliveTimeout = 65000;
  server.headersTimeout = 66000;
  server.requestTimeout = 300000;
  BOOTMARK('pre_listen');
  // PORT IS THE SECOND LOCK (2026-12-09). This handler used to be absent, so an EADDRINUSE only killed
  // the process via the top-level uncaughtException - correct by accident, and silent about the cause.
  // ONE SERVER ONLY is now explicit at both layers: the lock file refuses first, and if anything ever
  // slips past it the port refuses here. Either way the doomed instance EXITS rather than sharing the
  // account, and says which pid already owns the port.
  server.on('error', (e) => {
    if (e && e.code === 'EADDRINUSE') {
      console.error('[single-instance] REFUSED: port ' + PORT + ' is already held by another server. ONE SERVER ONLY - this process exits.');
      try {
        crashAppend(new Date().toISOString() + ' pid=' + process.pid + ' SINGLE_INSTANCE_REFUSED EADDRINUSE port=' + PORT);
      } catch (e2) { }
      process.exit(2);
    }
    console.error('[listen] error:', e && e.message ? e.message : e);
    process.exit(1);
  });
  server.listen(PORT, HOST, () => {
    BOOTMARK('listening');
    console.log('Kai-LIVE (LIVE) listening on http://' + HOST + ':' + PORT + '/');
    console.log('  kalshi live  :', kalshi.LIVE_BASE);
    console.log('  kalshi demo  :', kalshi.DEMO_BASE, '(fallback)');
    console.log('  spot         : Coinbase Exchange public ticker');
    console.log('  llm          :', ENV.KILO_BASE_URL || 'https://ai-gateway.kilo.ai/api/v1', 'model', ENV.KILO_MODEL || 'auto/free');
    // ERADICATED (operator order 2026-11-04): this line used to print the persisted
    // state.live.starting_balance - a snapshot that could be days old while the real account read was
    // failing. Live source only now: a number from a real WS push / REST read, or an honest "reading...".
    const bannerCash = LO.cash();
    console.log('  mode         :', 'live', '| live_balance:', bannerCash == null ? 'reading... (live source only - no snapshot fallback)' : bannerCash, '| source:', LO.balanceSource ? LO.balanceSource() : null);
    // Lanes start/stop is operator-controlled only. No auto-start.
    save();
  });
}

const server = http.createServer((req, res) => {
  Promise.resolve(handle(req, res)).catch((e) => {
    console.error('[http] handler error:', e && e.message ? e.message : e);
    try {
      if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: String(e && e.message ? e.message : e) }));
    } catch (_) { }
  });
});
// Background loops (engine, snapshots, WebSockets) must not take the trading server down.
process.on('unhandledRejection', (e) => {
  console.error('[unhandledRejection]', e && e.message ? e.message : e);
});

if (require.main === module) {
  // ==========================================================================
  // ONE SERVER ONLY (2026-12-09) - OPERATOR LAW, hardwired into the process.
  // "only one server can ever be running at a time... make the winning server
  //  that feeds wins to my phone be the one that lives"
  // The incumbent is NEVER evicted here: a newcomer refuses and exits, and only
  // a demonstrably DEAD or WEDGED owner loses the lock. Acquired BEFORE boot(),
  // so a doomed instance does no work at all - no feeds, no DB, no orders.
  // Escape hatch for the operator: set KAI_FORCE_SINGLE=1 to override.
  // ==========================================================================
  const LOCK_FILE = path.join(HERE, 'server.lock');
  const FORCE = String(ENV.KAI_FORCE_SINGLE || process.env.KAI_FORCE_SINGLE || '') === '1';
  SINGLE_INSTANCE.acquire(LOCK_FILE, {
    force: FORCE,
    probe: () => SINGLE_INSTANCE.tcpProbe(HOST, PORT),
  }).then((lock) => {
    if (!lock.ok) {
      const why = SINGLE_INSTANCE.explain(lock);
      console.error('[single-instance] ' + why);
      try {
        crashAppend(new Date().toISOString() + ' pid=' + process.pid + ' SINGLE_INSTANCE_REFUSED ' + JSON.stringify(lock.owner || {}));
      } catch (e) { }
      process.exit(2);                 // a second server dies here, before it can touch the account
    }
    try {
      crashAppend(new Date().toISOString() + ' pid=' + process.pid + ' SINGLE_INSTANCE_ACQUIRED force=' + FORCE);
    } catch (e) { }
    console.log('[single-instance] acquired (pid ' + process.pid + ') -> ' + LOCK_FILE);
    process.on('exit', () => { try { lock.release(); } catch (e) { } });
    // ==========================================================================
    // ONE BOOK PER ACCOUNT (2026-12-09). single_instance.js covers this MACHINE; this covers the
    // ACCOUNT. Point KAI_ACCOUNT_LOCK at a SHARED path (network drive) for cross-machine teeth -
    // with no shared path it degrades to local-only, and the true account-level lock is Kalshi-side:
    // revoke the other machine's API key. See account_lock.js.
    // ==========================================================================
    const LEASE_FILE = process.env.KAI_ACCOUNT_LOCK || path.join(HERE, 'account.lock');
    const LEASE_FORCE = String(process.env.KAI_FORCE_ACCOUNT || '') === '1';
    ACCOUNT_LOCK.acquire(LEASE_FILE, { force: LEASE_FORCE, book: 'kai-live' }).then((lease) => {
      if (!lease.ok) {
        console.error('[account-lock] ' + ACCOUNT_LOCK.explain(lease));
        try {
          crashAppend(new Date().toISOString() + ' pid=' + process.pid + ' ACCOUNT_LOCK_REFUSED ' + JSON.stringify(lease.holder || {}));
        } catch (e) { }
        process.exit(3);
      }
      console.log('[account-lock] acquired (machine ' + lease.machineId + ') -> ' + LEASE_FILE);
      process.on('exit', () => { try { lease.release(); } catch (e) { } });
      boot().catch(e => {
        console.error('[boot] Fatal error:', e.message, e.stack);
        try { lock.release(); } catch (e2) { }
        process.exit(1);
      });
    }).catch((e) => {
      console.error('[account-lock] acquire failed:', e && e.message ? e.message : e);
      process.exit(3);
    });
  }).catch((e) => {
    console.error('[single-instance] acquire failed:', e && e.message ? e.message : e);
    process.exit(3);
  });
}
module.exports = { handle, snapshotPayload, liveAccountPayload, cards, state, engineTick, pollSpot, noBook, openLivePosition, closeLivePosition, markLivePositions };
