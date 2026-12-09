'use strict';
// Kalshi REST client: RSA-PSS request signing + dry-first / demo-fallback.
// Live ("hot") API is the primary source for BOTH dry and dry books; the demo
// API is only touched when the dry call fails (rate limit / outage).

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const https = require('https');   // dedicated balance transport (see balanceDirect) - no undici pool

// POOL-ROT VACCINE (2026-11-05): this machine's TCP stack periodically kills
// long-lived keep-alive sockets SILENTLY. Node's global fetch (undici) then
// hands new requests to dead pooled sockets - every call times out while a
// FRESH process (fresh pool) fetches the same URL in 1.7s. Measured
// 2026-11-05: a minutes-old server process had 'balance read timed out after
// 20s' on every Kalshi call while a fresh probe returned HTTP in 1717ms.
// Fix: short keep-alive reaping + pipelining off, and the pool is REBUILT
// from scratch on every network error inside raw() - self-healing transport.
let _undici = null;
try { _undici = require('undici'); } catch (e) { /* bundled fetch still works with defaults */ }
let kalshiAgent = null;
let _agentRefreshAt = 0;
function refreshAgent() {
  if (!_undici || !_undici.setGlobalDispatcher || !_undici.Agent) return false;
  // REFRESH COOLDOWN (2026-12-07, the hourly-lane blackout). kalshiAgent.close() destroys EVERY
  // pooled socket, including the healthy ones other lanes have in flight. Those then fail, call
  // back in here, and the "vaccine" becomes the disease. Measured on the live book: the four
  // hourly lanes (KXBTCD / KXETHD / KXHYPE / KXXRPD) aborted at the 15s per-call timeout on every
  // tick while a FRESH client fetched the identical URL in 948ms, and `pick_no_usable` read
  // "dry: The operation was aborted due to timeout | demo: ..." every ~75s. A rebuild only helps
  // against dead keep-alives, which keepAliveTimeout:4000 already reaps, so cap it at one per 20s.
  const now = Date.now();
  if (now - _agentRefreshAt < 20000) return false;
  _agentRefreshAt = now;
  try { if (kalshiAgent) kalshiAgent.close(); } catch (e) { }
  kalshiAgent = new _undici.Agent({
    connect: { timeout: 6000 },
    // KEEP-ALIVE RAISED 4s -> 20s (2026-12-07, measured). The old 4s/8s reaping was a vaccine for
    // "this machine kills long-lived sockets", but it cost a DNS lookup per request and DNS here is
    // NOT reliable: `Resolve-DnsName external-api.kalshi.com` measured 5,461ms on a cold lookup and
    // 17-28ms warm (round-robin between 16.58.154.197 and 13.58.206.7). With a 4s keep-alive every
    // ladder read paid that cold lookup again, and a hung lookup ate the entire 15s per-call abort -
    // which is exactly the "dry: The operation was aborted due to timeout | demo: ..." that was
    // blacking out KXXRPD/KXETHD while a fresh client fetched the same URL in 248ms.
    // Holding connections for 20s amortises DNS across ~5x more requests. A socket that really has
    // died is still handled: connection errors rotate the pool (cooldown-limited) and retry.
    keepAliveTimeout: 20000,
    keepAliveMaxTimeout: 45000,   // ignore the server's shorter keep-alive offers
    pipelining: 0,                // never queue a second request on a socket
    headersTimeout: 12000,
    bodyTimeout: 15000,
  });
  _undici.setGlobalDispatcher(kalshiAgent);
  return true;
}
const AGENT_OK = refreshAgent();

const HERE = __dirname;
// MASTER ENV CHAIN (2026-11-07, new hardware): D:\master.env is the single
// source of truth for credentials on this PC. Resolution order:
//   1. an explicitly passed file (tools that ask for one specific .env)
//   2. D:\master.env (or $KAI_MASTER_ENV) — ALWAYS overrides when present
//   3. <repo>/.env — fills gaps only (may be absent entirely)
// Name adapters translate master.env conventions (KALSHI_API_KEY_ID +
// KALSHI_PRIVATE_KEY_PATH, path-based) onto this codebase's names
// (KALSHI_LIVE_KEY_ID + KALSHI_LIVE_PRIVATE_KEY, inline PEM).
const MASTER_ENV_PATH = process.env.KAI_MASTER_ENV || 'D:\\master.env';
const ENV_SOURCES = {};
function parseEnvFile(p) {
  const out = {};
  let text = '';
  try { text = fs.readFileSync(p, 'utf8'); } catch (e) { return out; }
  const lines = text.split(/\r?\n/);
  let key = null, buf = [];
  const flush = () => {
    if (key) out[key] = buf.join('\n').trim();
    key = null; buf = [];
  };
  for (const line of lines) {
    // Skip empty lines and comments
    if (!line.trim() || line.trim().startsWith('#')) {
      if (key && buf.length > 0) {
        // If we were building a value and hit a comment/empty line, flush
        flush();
      }
      continue;
    }
    if (/^[A-Z0-9_]+\s*=/.test(line)) {
      flush();
      const i = line.indexOf('=');
      key = line.slice(0, i).trim();
      buf.push(line.slice(i + 1));
    } else if (key) {
      buf.push(line);
    }
  }
  flush();
  return out;
}
function readPemFile(v, baseDir) {
  if (!v) return '';
  const t = String(v).trim().replace(/^["']|["']$/g, '');
  if (!t) return '';
  let p = t;
  try {
    if (!path.isAbsolute(p)) p = path.join(baseDir || process.cwd(), p);
    return fs.readFileSync(p, 'utf8').trim();
  } catch (e) { return ''; }
}
function loadEnv(file) {
  // Repo .env first (gap-fill), then master.env overlays — master wins.
  const out = parseEnvFile(file || path.join(HERE, '.env'));
  if (!file) {
    const master = parseEnvFile(MASTER_ENV_PATH);
    const masterDir = path.dirname(MASTER_ENV_PATH);
    for (const k of Object.keys(master)) {
      if (String(master[k] || '').trim() !== '') {
        out[k] = master[k];
        ENV_SOURCES[k] = MASTER_ENV_PATH;
      }
    }
    // ---- adapters: fill gaps only; native names always win ----
    if (!out.KALSHI_LIVE_KEY_ID && out.KALSHI_API_KEY_ID) out.KALSHI_LIVE_KEY_ID = out.KALSHI_API_KEY_ID;
    if (!out.KALSHI_LIVE_PRIVATE_KEY && out.KALSHI_PRIVATE_KEY_PATH) out.KALSHI_LIVE_PRIVATE_KEY = readPemFile(out.KALSHI_PRIVATE_KEY_PATH, masterDir);
    if (!out.KALSHI_DEMO_KEY_ID && out.KALSHI_DEMO_API_KEY_ID) out.KALSHI_DEMO_KEY_ID = out.KALSHI_DEMO_API_KEY_ID;
    if (!out.KALSHI_DEMO_PRIVATE_KEY && out.KALSHI_DEMO_PRIVATE_KEY_PATH) out.KALSHI_DEMO_PRIVATE_KEY = readPemFile(out.KALSHI_DEMO_PRIVATE_KEY_PATH, masterDir);
    if (!out.KALSHI_LIVE_BASE && out.KALSHI_BASE_URL) out.KALSHI_LIVE_BASE = out.KALSHI_BASE_URL;
  }
  return out;
}

const ENV = loadEnv();
// LIVE_BASE is read AFTER .env is loaded. It used to be read before, so it always
// fell back to api.kalshi.com, which does not resolve on this machine.
const LIVE_BASE = ENV.KALSHI_LIVE_BASE || 'https://api.elections.kalshi.com/trade-api/v2';
const DEMO_BASE = 'https://demo-api.kalshi.co/trade-api/v2';

// LIVE KEY SLOT (2026-12-08). The original live key (KALSHI_LIVE_KEY_ID / dc817127…) now returns
// HTTP 401 authentication_error on /portfolio/balance, so the book boots FAIL-CLOSED and cannot size
// a single order. Rather than rewrite the credential file, the live key is selected by env:
// KALSHI_LIVE_KEY_SLOT=4 signs with KALSHI_KEY4_ID (Ed25519). Unset/1 = the old behaviour, so deleting
// one line in master.env reverts it. Each spare was verified live first with a signed balance read.
// A PEM WITHOUT A BODY IS NOT A KEY (2026-12-09). Found live: master.env carried
// KALSHI_KEY3/4/5_PRIVATE_KEY as EXACTLY 27 characters - the bare header
// "-----BEGIN PRIVATE KEY-----" and nothing else. The guard below only tested `!pem`, and a bodyless
// header is truthy, so KALSHI_LIVE_KEY_SLOT=4 was accepted and ROTATED THE TRADING KEY TO GARBAGE.
// Every signed call then returned HTTP 401 authentication_error - including /portfolio/balance - and
// because the book is FAIL-CLOSED ON CASH, the next restart would have silently stopped trading
// entirely. The existing comment says "a typo must not leave the money book unable to sign at all";
// this is the check that makes that true. The body must be big enough to be a real DER key.
function isUsablePem(pem) {
  const p = String(pem || '');
  if (!/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(p)) return false;
  const body = p
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----/g, '')
    .replace(/-----END [A-Z ]*PRIVATE KEY-----/g, '')
    .replace(/\s+/g, '');
  return body.length >= 40;      // Ed25519 DER is ~48 bytes -> base64 is far longer than this
}

function keyFromSlot(slot, fallback, label) {
  const s = parseInt(slot, 10);
  if (!Number.isInteger(s) || s < 2 || s > 5) return fallback;
  const id = (ENV['KALSHI_KEY' + s + '_ID'] || '').trim();
  let pem = (ENV['KALSHI_KEY' + s + '_PRIVATE_KEY'] || '').trim();
  // A placeholder body must NOT win over a real file - prefer the path when the inline PEM is hollow.
  if (!isUsablePem(pem) && ENV['KALSHI_KEY' + s + '_PRIVATE_KEY_PATH']) {
    pem = readPemFile(ENV['KALSHI_KEY' + s + '_PRIVATE_KEY_PATH'], masterDir);
  }
  if (!id || !isUsablePem(pem)) {
    // Fail-SAFE: a typo must not leave the money book unable to sign at all.
    console.error('[kalshi] KALSHI_LIVE_KEY_SLOT=' + s + ' but KEY' + s + ' is incomplete or unusable -> using the original live key');
    return fallback;
  }
  return Object.assign({}, fallback, { keyId: id, pem, name: label, key_slot: s });
}

const accounts = {
  // DRY mode: uses live API credentials but paper trading (simulated fills)
  dry: {
    keyId: (ENV.KALSHI_LIVE_KEY_ID || '').trim(), 
    pem: (ENV.KALSHI_LIVE_PRIVATE_KEY || '').trim(), 
    base: LIVE_BASE, 
    name: 'dry' 
  },
  // LIVE mode: real Kalshi account with shard support
  // Shard accounts are separate exchange_index for different trading segments
  // (crypto, politics, sports, etc.) that don't appear on web/app UI
  live: { 
    keyId: (ENV.KALSHI_LIVE_KEY_ID || '').trim(), 
    pem: (ENV.KALSHI_LIVE_PRIVATE_KEY || '').trim(), 
    base: LIVE_BASE, 
    name: 'live',
    // Shard exchange_index values - user must provide these
    // exchange_index 0 = primary, 1+ = category-specific shards
    shards: {
      crypto: parseInt(ENV.KALSHI_SHARD_CRYPTO) || 0,
      politics: parseInt(ENV.KALSHI_SHARD_POLITICS) || 0,
      sports: parseInt(ENV.KALSHI_SHARD_SPORTS) || 0,
      finance: parseInt(ENV.KALSHI_SHARD_FINANCE) || 0,
    },
    subaccount: parseInt(ENV.KALSHI_SUBACCOUNT) || 0,
  },
  demo: { 
    keyId: (ENV.KALSHI_DEMO_KEY_ID || '').trim(), 
    pem: (ENV.KALSHI_DEMO_PRIVATE_KEY || '').trim(), 
    base: DEMO_BASE, 
    name: 'demo'
  },
};

// APPLY THE LIVE KEY SLOT (2026-12-08). Done after the literal so the original credential stays the
// declared, visible fallback instead of being overwritten in place.
// BOTH ACCOUNTS, NOT JUST accounts.live (2026-12-09). get() calls raw('dry', ...) and readAcctFor()
// returns null for any acctName !== 'live', so EVERY general signed call - market reads, position
// reads, and the order POST path - resolves to accounts.dry. Rotating only accounts.live left the
// account that actually trades on the OLD key. Measured: balanceDirect() (which hardcodes
// accounts.live) returned HTTP 200 while get('/portfolio/balance') returned HTTP 401 IN THE SAME
// PROCESS - the same key, the same pem, the same signature, two different account objects.
if (ENV.KALSHI_LIVE_KEY_SLOT) {
  const before = accounts.live.keyId.slice(0, 8);
  accounts.live = keyFromSlot(ENV.KALSHI_LIVE_KEY_SLOT, accounts.live, 'live');
  accounts.dry = keyFromSlot(ENV.KALSHI_LIVE_KEY_SLOT, accounts.dry, 'dry');
  if (accounts.live.key_slot) {
    console.log('[kalshi] LIVE signing key ROTATED: slot ' + accounts.live.key_slot +
      ' (key ' + accounts.live.keyId.slice(0, 8) + '...) replaces ' + before + '...' +
      (accounts.dry.key_slot ? ' [also applied to accounts.dry, the account get()/raw() actually use]'
        : ' [WARNING: accounts.dry did NOT rotate - signed get() calls will 401]'));
  }
}

// ---------------------------------------------------------------------------
// SPARE READ KEYS (2026-12-05). The trading key's signed bucket is 10 tokens and ONE
// /portfolio/balance costs all 10, so every signed READ competes with order placement - and on
// this account it also competes with ANOTHER MACHINE still using the same key (AWAKEN-Kai-LIVE
// §9: 429 with remaining=6 after 90 idle seconds, and WIN notices for trades neither book
// placed). master.env now carries THREE spare Ed25519 keys on the same account (KALSHI_KEY3/4/5,
// id + inline PEM + path). A signed GET can be signed by a spare instead, so reads stop sharing
// the trading key's bucket at all.
//   USE_READ_KEY=1        gates the whole path (off by default - native behaviour preserved)
//   KALSHI_READ_KEY        which spare signs the reads (3|4|5, default 3)
// Orders are POST/DELETE and ALWAYS sign with the TRADING key - a read key must never be able
// to place or cancel anything (it is only ever handed GET requests).
// ---------------------------------------------------------------------------
const SPARE_KEYS = [];
for (const n of [3, 4, 5]) {
  const id = (ENV['KALSHI_KEY' + n + '_ID'] || '').trim();
  let pem = (ENV['KALSHI_KEY' + n + '_PRIVATE_KEY'] || '').trim();
  // SAME HOLLOW-PEM BUG AS keyFromSlot (2026-12-09). This tested only `!pem`, and master.env carries
  // KALSHI_KEY3/4/5_PRIVATE_KEY as the bare 27-character header "-----BEGIN PRIVATE KEY-----" with no
  // body - truthy, so the PATH was never consulted and the spare was registered with a PEM that cannot
  // sign. Every read routed to it then answered HTTP 401. Prefer the file whenever the inline value is
  // not a usable key.
  if (!isUsablePem(pem)) {
    const p = (ENV['KALSHI_KEY' + n + '_PRIVATE_KEY_PATH'] || '').trim();
    if (p) pem = readPemFile(p, path.dirname(MASTER_ENV_PATH));
  }
  if (id && isUsablePem(pem)) SPARE_KEYS.push({ n: n, keyId: id, pem: pem });
}
const USE_READ_KEY = /^(1|true|yes|on)$/i.test(String(ENV.USE_READ_KEY || process.env.USE_READ_KEY || '').trim());
const READ_KEY_N = parseInt(ENV.KALSHI_READ_KEY || process.env.KALSHI_READ_KEY || '3', 10) || 3;
const READ_SPARE = SPARE_KEYS.find(k => k.n === READ_KEY_N) || SPARE_KEYS[0] || null;
const READ_KEY_ACTIVE = !!(USE_READ_KEY && READ_SPARE);
if (READ_KEY_ACTIVE) {
  accounts.live_reads = {
    keyId: READ_SPARE.keyId,
    pem: READ_SPARE.pem,
    base: LIVE_BASE,
    name: 'live_reads',
    keyN: READ_SPARE.n,
    shards: accounts.live.shards,
    subaccount: accounts.live.subaccount,
  };
}
// Signed reads: they cost the whole bucket and cannot move money, so they are the ones worth
// moving onto a spare key. /portfolio/orders/{id} (GET) is a read too.
const READ_ROUTES = /^\/portfolio\/(balance|positions|orders)/;
function readAcctFor(acctName, method, route, opts) {
  if (!READ_KEY_ACTIVE) return null;
  if (acctName !== 'live') return null;        // dry/demo keep their own keys
  if (method !== 'GET') return null;           // POST/DELETE = orders = trading key, always
  if (opts && opts.noReadKey) return null;     // explicit opt-out per call
  if (!READ_ROUTES.test(route)) return null;
  return accounts.live_reads;
}

// ED25519 SPARES (2026-12-05): KEY3/4/5 are Ed25519. They sign with NO digest and NO padding -
// handing sha256/RSA options to an Ed25519 key throws, and a silent catch would surface as a 401
// from Kalshi. RSA keys keep the measured RSA-PSS scheme exactly as before.
const KEY_TYPE_CACHE = new WeakMap();
function keyTypeOf(acct) {
  const hit = KEY_TYPE_CACHE.get(acct);
  if (hit) return hit;
  let t = 'rsa';
  try { t = crypto.createPrivateKey(acct.pem).asymmetricKeyType || 'rsa'; } catch (e) { t = 'rsa'; }
  KEY_TYPE_CACHE.set(acct, t);
  return t;
}
function sign(acct, method, fullPath, ts, scheme) {
  const msg = ts + method.toUpperCase() + fullPath;
  if (keyTypeOf(acct) !== 'rsa') {
    return crypto.sign(null, Buffer.from(msg, 'utf8'), acct.pem).toString('base64');
  }
  const opts = scheme === 'pkcs1'
    ? { key: acct.pem, padding: crypto.constants.RSA_PKCS1_PADDING }
    : { key: acct.pem, padding: crypto.constants.RSA_PKCS1_PSS_PADDING, saltLength: crypto.constants.RSA_PSS_SALTLEN_DIGEST };
  return crypto.sign('sha256', Buffer.from(msg, 'utf8'), opts).toString('base64');
}

function buildUrl(acct, route, query) {
  const qs = query ? '?' + new URLSearchParams(query).toString() : '';
  const fullPath = '/trade-api/v2' + route + qs;
  return { url: acct.base + route + qs, fullPath };
}

// ---------------------------------------------------------------------------
// 429 CIRCUIT BREAKER (2026-11-15, the forever-fix). Kalshi throttles per API
// key (signed routes) and per IP (public reads). The old in-loop 429 handler
// slept up to 4x5s WHILE HOLDING A THROTTLE SLOT, so a handful of throttled
// calls wedged the entire request pipeline (the 04:17Z certainty-starvation
// incident) and the blind retries re-ignited the very storm they were fleeing.
// THE LAW NOW: the FIRST 429 opens a per-scope breaker with an escalating,
// jittered cooloff. While open, every caller fails fast with the same error -
// no network touch, no throttle slot - and the negative caches absorb them.
// One probe after the cooloff half-opens the scope; success resets it. A
// storm can therefore cost at most one probe per cooloff window, forever.
// ---------------------------------------------------------------------------
const RATE_BREAKER = {
  BASE_MS: 10 * 1000,          // first cooloff: 10s
  MAX_MS: 5 * 60 * 1000,       // ceiling: 5 min (external-raid safety)
  scopes: {},                  // scope -> { until, cooloff, trips }
  scopeFor(acctName, method, route) {
    const acct = accounts[acctName] || {};
    const isPublicRead = method === 'GET' && /^(\/markets|\/series|\/events|\/calendar|\/exchange|\/tags)/.test(route);
    // signed routes share the KEY's budget; public reads share the IP's (per base).
    return isPublicRead ? 'public@' + String(acct.base || acctName) : 'key@' + String(acct.keyId || acctName);
  },
  open(scope, retryAfterMs) {
    const s = this.scopes[scope] || (this.scopes[scope] = { until: 0, cooloff: 0, trips: 0 });
    const hint = Number.isFinite(retryAfterMs) && retryAfterMs > 0 ? Math.min(retryAfterMs, this.MAX_MS) : 0;
    s.cooloff = Math.max(hint, s.cooloff > 0 ? Math.min(s.cooloff * 2, this.MAX_MS) : this.BASE_MS);
    s.trips++;
    s.until = Date.now() + Math.round(s.cooloff * (0.9 + Math.random() * 0.2)); // jitter: no synchronized probes
    try { console.warn('[rate-breaker] OPEN ' + scope + ' for ' + Math.round(s.cooloff / 1000) + 's (trip ' + s.trips + ')'); } catch (e) { }
    return s;
  },
  isOpen(scope) {
    const s = this.scopes[scope];
    return (s && Date.now() < s.until) ? s : null;
  },
  noteSuccess(scope) {
    const s = this.scopes[scope];
    if (s && s.trips > 0) { try { console.warn('[rate-breaker] closed ' + scope + ' after ' + s.trips + ' trip(s)'); } catch (e) { } }
    // A success proves the scope healthy: clear the window too, or a success
    // racing a concurrent trip leaves a stale 'open' (seen live 2026-11-15).
    if (s) { s.cooloff = 0; s.trips = 0; s.until = 0; }
  },
  snapshot() { // observability for health endpoints / probes
    const now = Date.now();
    const out = {};
    for (const k of Object.keys(this.scopes)) out[k] = { open: now < this.scopes[k].until, ms_left: Math.max(0, this.scopes[k].until - now), trips: this.scopes[k].trips, cooloff_ms: this.scopes[k].cooloff };
    return out;
  },
};

// Request signing: RSA-PSS (SHA-256) over timestamp + METHOD + path, where the path
// EXCLUDES the query string. Verified live: GET /portfolio/balance returns 200 with the
// query stripped from the signed path, and 401 INCORRECT_API_KEY_SIGNATURE when it was included.
// SIGNED-CALL SERIALISER: one signed request per ~1.1s (the account's signed bucket is 10
// tokens, cost 10, reset 1s - measured from the live headers). Everything signed queues here,
// so balance / positions / orders never collide inside one refill window.
let signedBusy = Promise.resolve();
let signedLastAt = 0;
function signedSlot() {
  // 2600ms, not 1100ms. Measured: a /portfolio/balance costs 10 tokens against a 10-token
  // bucket, and after a neighbouring signed call the bucket reads remaining:3 - i.e. it had
  // not refilled even ~1s later. A read that needs the WHOLE bucket must give it time to be
  // whole again, so signed calls are spaced 2.6s apart. Nothing here is latency-critical:
  // the balance anchors once and is then maintained from booked money events.
  const GAP = 2600;
  const run = async () => {
    const wait = GAP - (Date.now() - signedLastAt);
    if (wait > 0) await new Promise(r => setTimeout(r, wait));
    signedLastAt = Date.now();
  };
  const next = signedBusy.then(run, run);
  signedBusy = next.catch(() => { });
  return next;
}

// SIGNED-CALL LEDGER (2026-12-05): which KEY signed what, and how long the call waited for a
// slot. This is the diagnostic the awakening doc points at - GET /api/ops/signed?window_ms=...
// - so our own signed usage can always be compared against a 429 and the "is it us?" question
// gets an answer instead of a theory.
const SIGNED_LOG = [];
const SIGNED_LOG_MAX = 300;
function noteSignedCall(rec) {
  try {
    SIGNED_LOG.push(rec);
    if (SIGNED_LOG.length > SIGNED_LOG_MAX) SIGNED_LOG.splice(0, SIGNED_LOG.length - SIGNED_LOG_MAX);
  } catch (e) { }
}
function getSignedLog(windowMs) {
  const w = Number(windowMs) > 0 ? Number(windowMs) : 600000;
  const since = Date.now() - w;
  const rows = SIGNED_LOG.filter(r => r.at >= since);
  const by = {};
  for (const r of rows) by[r.acct] = (by[r.acct] || 0) + 1;
  return {
    window_ms: w,
    count: rows.length,
    per_minute: Math.round((rows.length / (w / 60000)) * 100) / 100,
    by_account: by,
    spare_keys_loaded: SPARE_KEYS.map(k => k.n),
    read_key_active: READ_KEY_ACTIVE,
    read_key_n: READ_KEY_ACTIVE ? READ_SPARE.n : null,
    read_key_id: READ_KEY_ACTIVE ? String(READ_SPARE.keyId).slice(0, 8) + '...' : null,
    calls: rows.slice(-60),
  };
}

// ---------------------------------------------------------------------------
// READ-TOKEN PACER (2026-12-05, ported from the DRY book).
// start-live.ps1 has set KAI_KALSHI_TPS=32 / KAI_KALSHI_BUCKET=240 since 2026-12-04, but THIS
// client had no pacer at all - the signed slot below only serialises SIGNED calls - so both
// variables were inert and every public read left unpaced. Measured consequence: six concurrent
// /markets reads already earn a 429 from Kalshi's per-IP budget (probe: 5x200 + 1x429), and a
// bigger burst does not 429 at all - it HANGS, so raw() aborts on its own 15s signal, retries 4x,
// and the lane reports "network: The operation was aborted due to timeout" with zero market data.
// That is why open_markets sat at 0 while a fresh process fetched the same URL in 378ms.
// Paying for each request in tokens turns a thundering herd into a queue: at the configured
// 32 tps x 0.25 safety = 8 tokens/s, one 50-token /markets read every ~6.25s, which is the fair
// share the handoff documents for a ~17.6 token/s account shared by both books.
const PACER = {
  TPS: Math.max(10, Number(process.env.KAI_KALSHI_TPS) || 32),        // read tokens/s
  BUCKET: Math.max(50, Number(process.env.KAI_KALSHI_BUCKET) || 240), // read bucket tokens
  SAFETY: Math.min(1, Math.max(0.1, Number(process.env.KAI_KALSHI_SAFETY) || 0.5)),
  // SAFETY 0.25 -> 0.5 (2026-12-09). At 0.25 the effective budget was 8 tokens/sec = 0.16 public
  // reads/sec = 9.6 reads/min, while the book actually needs ~13/min (8 lanes on 8 series plus the
  // scanner) - measured live at 7.77 of 8 tokens/sec CONSUMED, queue 9, and eth_1h_updown failing
  // with 'paced out' because the bucket never refilled in time. That starvation is self-imposed, not
  // Kalshi's: 0.22 reads/sec against a nominal 32 tokens/sec is nowhere near any real API limit, and
  // overruns fell from 33 to 1 purely from the depth-churn fix. 0.5 gives 16 tokens/sec = 0.32
  // reads/sec = 19/min, which covers demand with headroom while still leaving HALF the nominal rate
  // unused as the safety margin this knob exists for. Watch rate_breaker in /api/health after any
  // change here: if 429s appear, this is the first number to put back.
  buckets: {},     // 'kalshi' | 'demo' -> { tokens, at }
  byRoute: {},
  MAX_WAIT_MS: Math.max(1000, Number(process.env.KAI_KALSHI_MAX_WAIT_MS) || 45000),
  // RESERVE (2026-12-05, the balance-anchor killer). Measured: cap 60 tokens, a filtered public
  // /markets read costs 50, and LIVE was issuing ~15 of them a minute (1990 tokens in 3 min) - so
  // the bucket lived near empty and the 10-token /portfolio/balance read STARVED behind it, waited
  // out MAX_WAIT_MS, and threw 'paced out'. The book then had no cash to size with while its own
  // quote traffic hoovered the budget. Public reads now hold back this reserve, so the calls that
  // decide whether money moves - balance, orders, fills - always find tokens. Clamped to cap so a
  // 50-token read can still fire on a full bucket (and then leaves the reserve behind).
  RESERVE: Math.max(0, Number(process.env.KAI_KALSHI_RESERVE_TOKENS) || 20),

  waits: 0, overruns: 0, reqs: 0, spent: 0,
  queue: [],      // arrival-order tickets (see FAIR QUEUE in take())
  seq: 0,
  wants: {},      // ticket -> token bar it is waiting for
  refill() { return this.TPS * this.SAFETY; },
  cap() { return this.BUCKET * this.SAFETY; },
  note(label, tokens) { const r = this.byRoute[label] || (this.byRoute[label] = { n: 0, tokens: 0 }); r.n++; r.tokens += tokens; },
  // Signed and unsigned traffic are two different Kalshi pools but the same spend of ours; one
  // bucket per real host caps the TOTAL this process can emit, which is the number that matters
  // when the key is shared with another machine.
  bucketKey(scope) { return /demo-api\.kalshi\.co/.test(scope) ? 'demo' : 'kalshi'; },
  async take(scope, cost) {
    const c = Math.max(1, Number(cost) || 10);
    const bk = this.bucketKey(scope);
    // Public market data defers to the reserved lane; the signed key scope (balance, orders, fills)
    // spends freely. See RESERVE above for the measurement that forced this.
    const isPublic = /\bpublic@/.test(String(scope));
    const want = isPublic ? Math.min(this.cap(), c + this.RESERVE) : c;
    // Zero-burst cold start: a new bucket begins EMPTY so a boot cannot fire a clump of requests.
    const b = this.buckets[bk] || (this.buckets[bk] = { tokens: 0, at: Date.now() });
    // FAIR QUEUE (2026-12-07). The bucket used to be a free-for-all: whoever happened to poll when
    // enough tokens had banked took them. Signed 10-token reads (balance every ~3s, orders, fills)
    // knocked the bucket down constantly, so a 50-token public read waiting on c+RESERVE could never
    // reach its bar. Measured on the live book: "paced out: public@... needs 50 tokens, has 32.0
    // after waiting 45s" - 45 SECONDS of starvation while the account itself was 96% idle (0.3 req/s
    // against a 15 t/s ceiling). Waiters are now served in arrival order: the head may spend down to
    // its own bar, and anyone behind it may only spend what is left OVER the head's bar. Waits are
    // bounded by queue depth instead of letting a trickle of small reads starve a large one forever.
    const ticket = ++this.seq;
    this.wants[ticket] = want;
    this.queue.push(ticket);
    const start = Date.now();
    try {
      for (;;) {
        const now = Date.now();
        const add = ((now - b.at) / 1000) * this.refill();
        if (add > 0) { b.tokens = Math.min(this.cap(), b.tokens + add); b.at = now; }
        const head = this.queue[0];
        const headWant = this.wants[head] || want;
        if (b.tokens >= want && (head === ticket || (b.tokens - c) >= headWant)) {
          b.tokens -= c; this.reqs++; this.spent += c; this.note(bk + ' ' + scope, c);
          return true;
        }
        if (Date.now() - start > this.MAX_WAIT_MS) {
          this.overruns++;
          const e = new Error('paced out: ' + scope + ' needs ' + c + ' tokens (bar ' + want + '), has '
            + b.tokens.toFixed(1) + ' after waiting ' + Math.round((Date.now() - start) / 1000) + 's, queue ' + this.queue.length);
          e.paced = true; e.status = 429;
          throw e;
        }
        this.waits++;
        const need = Math.ceil(((want - b.tokens) / this.refill()) * 1000);
        await new Promise(r => setTimeout(r, Math.max(25, Math.min(need, 250))));
      }
    } finally {
      const i = this.queue.indexOf(ticket);
      if (i >= 0) this.queue.splice(i, 1);
      delete this.wants[ticket];
    }
  },
  snapshot() {
    const now = Date.now();
    const hosts = {};
    for (const h of Object.keys(this.buckets)) {
      const b = this.buckets[h];
      hosts[h] = { tokens: Number(Math.min(this.cap(), b.tokens + ((now - b.at) / 1000) * this.refill()).toFixed(1)) };
    }
    const byRoute = Object.entries(this.byRoute).map(([k, v]) => ({ route: k, n: v.n, tokens: v.tokens })).sort((a, b) => b.tokens - a.tokens).slice(0, 8);
    return { tps: this.TPS, bucket: this.BUCKET, safety: this.SAFETY, effective_tps: Math.round(this.refill()), waits: this.waits, overruns: this.overruns, reqs: this.reqs, spent_tokens: this.spent, queue: this.queue.length, by_route: byRoute, hosts };
  },
};
// Documented cost: a filtered GET /markets is 50 tokens (x-ratelimit-cost: 50); everything else 10.
function endpointCost(method, route) {
  if (method === 'GET' && route === '/markets') return 50;
  return 10;
}

// DEDICATED BALANCE READ (2026-12-05, operator: "a dedicated single-attempt balance read with a 30s
// timeout"). Why its own transport instead of the fetch path: the shared undici agent is REBUILT by
// refreshAgent() whenever any other call fails, and a balance request in flight on that pool at that
// moment can be torn down without ever settling. Measured twice on boot - attempts_last_hour stuck at
// 1, error null, cash null for the LIFE of the process, because a stuck single-flight slot makes
// scheduleBalance() return early forever. This path owns its socket (agent:false, Connection: close),
// its own 30s ceiling and its own signing, and shares nothing with the pool that churns. It is the
// same code shape as the standalone probe that returned $15.8359 first try where the engine hung.
function balanceDirect(timeoutMs) {
  const use = accounts.live;
  if (!use || !use.keyId || !use.pem) return Promise.reject(new Error('balanceDirect: no live key material'));
  const t = Math.max(2000, Number(timeoutMs) || 30000);
  const u = new URL(use.base);
  const route = '/portfolio/balance';
  // Kalshi signs the FULL request path, gateway prefix included - raw() uses '/trade-api/v2' + route
  // (line "const pathNoQuery = ..."). Signing the bare route returns 401 INCORRECT_API_KEY_SIGNATURE.
  const signedPath = '/trade-api/v2' + route;
  const ts = Math.floor(Date.now() / 1000).toString();
  const headers = {
    'KALSHI-ACCESS-KEY': use.keyId,
    'KALSHI-ACCESS-SIGNATURE': sign(use, 'GET', signedPath, ts, 'pss'),
    'KALSHI-ACCESS-TIMESTAMP': ts,
    'Accept': 'application/json',
    'Connection': 'close',
  };
  return new Promise((resolve, reject) => {
    let done = false;
    const finish = (fn, arg) => { if (!done) { done = true; fn(arg); } };
    const req = https.request({
      host: u.hostname,
      port: u.port || 443,
      path: u.pathname.replace(/\/$/, '') + route,
      method: 'GET',
      headers,
      agent: false,          // no pooling, no shared sockets
    }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; });
      res.on('end', () => {
        let parsed = null;
        try { parsed = body ? JSON.parse(body) : null; } catch (e) { parsed = { raw: body }; }
        if (res.statusCode >= 200 && res.statusCode < 300) return finish(resolve, parsed);
        const err = new Error('HTTP ' + res.statusCode + ' GET ' + route + ' :: ' + String(body).slice(0, 300));
        err.status = res.statusCode;
        finish(reject, err);
      });
      res.on('error', (e) => finish(reject, e));
    });
    // The ceiling that used to be missing: a socket that never answers is aborted at t, and the
    // promise SETTLES - it can no longer sit in the single-flight slot swallowing every retry.
    req.setTimeout(t, () => {
      const e = new Error('balance socket timeout after ' + t + 'ms');
      e.paced = false; e.status = 0;
      req.destroy(e);
      finish(reject, e);
    });
    // HARD KILL (2026-12-06, measured: 12 failed reads in an hour, anchor 20.9 MINUTES stale). The
    // socket timeout above only fires on socket INACTIVITY - a hung DNS lookup or TCP connect never
    // reaches that state, so the request sat there until the 135s outer guard and every retry was
    // wasted. This timer covers every phase (DNS, connect, TLS, headers, body) by destroying the
    // request outright.
    const hardKill = setTimeout(() => {
      const e = new Error('balance hard timeout after ' + (t + 2000) + 'ms (dns/connect/headers)');
      e.paced = false; e.status = 0;
      try { req.destroy(e); } catch (x) { }
      finish(reject, e);
    }, t + 2000);
    if (hardKill.unref) hardKill.unref();
    const origFinish = finish;
    // make sure the timer never outlives the request
    req.on('close', () => { try { clearTimeout(hardKill); } catch (x) { } });
    req.on('error', (e) => finish(reject, e));
    req.end();
  });
}



async function raw(acctName, method, route, opts) {
  opts = opts || {};
  const acct = accounts[acctName];
    if (!acct || !acct.base) throw new Error('no account config for ' + acctName);
    // READ-KEY ROUTING (2026-12-05): a signed GET read is signed by a spare key when
    // USE_READ_KEY is on, so it never spends the trading key's 10-token bucket. Everything
    // else - including every order - keeps using the account it asked for.
    const readAcct = readAcctFor(acctName, method, route, opts);
    const use = readAcct || acct;
    const acctLabel = readAcct ? readAcct.name : acctName;
    // Public market-data reads need no credentials; only signed routes do.
    const isPublicRoute = method === 'GET' && /^(\/markets|\/series|\/events|\/calendar|\/exchange|\/tags)/.test(route);
    if (!isPublicRoute && (!use.keyId || !use.pem)) throw new Error('no credentials for ' + acctLabel);
  // SIGNED-READ SERIALISER (2026-12-03). Measured directly against the account:
  //     x-ratelimit-limit: 10   x-ratelimit-cost: 10   x-ratelimit-reset: 1s
  // A single /portfolio/balance read costs the ENTIRE 10-token signed bucket, which refills
  // once a second. So the account can sustain exactly ONE signed call per second, and any
  // collision (balance + positions + an order in the same second) is an instant 429 - which is
  // what had the book fail-closed on unknown cash for hours while the key itself was perfectly
  // healthy (a hand-made signed probe returned 200 with the real balance).
  // This gate spaces signed calls 1.1s apart. It costs nothing when the book is quiet and it
  // is the difference between "cash unknown" and "cash known" when it is busy.
  let slotWaitMs = 0;
  if (!isPublicRoute) { const t0 = Date.now(); await signedSlot(); slotWaitMs = Date.now() - t0; }
  const query = Object.assign({}, opts.query || {});
  const qs = Object.keys(query).length ? '?' + new URLSearchParams(query).toString() : '';
  const url = use.base + route + qs;
  const pathNoQuery = '/trade-api/v2' + route;
  let lastErr = null;
  // 429 CIRCUIT BREAKER: fail fast while this scope's cooloff runs - no network
  // touch, no throttle slot held. Callers' negative caches absorb the error.
  // noRetry429 (2026-12-05): the BALANCE read opts out. The signed bucket is 10 tokens with a
  // 1-SECOND reset, measured directly: attempt 1 returned 429, attempt 2 one second later returned
  // 200 with the cash. Tripping a breaker on that collision is what kept the money book cashless
  // for hours - one lost race silenced every later read for the whole cooloff. A single cheap read
  // is a bad thing to silence a route over, so it neither consults nor trips the breaker.
  const bScope = RATE_BREAKER.scopeFor(acctLabel, method, route);
  const openB = opts.noRetry429 ? null : RATE_BREAKER.isOpen(bScope);
  if (openB) {
    const e = new Error('429 breaker open (' + bScope + '): cooloff ' + Math.ceil((openB.until - Date.now()) / 1000) + 's left (trips ' + openB.trips + ')');
    e.status = 429; e.breaker = true;
    throw e;
  }
  for (let attempt = 0; attempt < (opts.singleAttempt ? 1 : 4); attempt++) {
    // 2026-11-04: Kalshi market data (/markets, /series, /events...) is PUBLIC -
    // unsigned GETs return 200 (verified live: 311-597ms). Signing these GETs
    // with the LIVE key married every quote to that key's 429 penalty: the
    // server's own scan load tripped constant 429 retry-storms, series_kind
    // sweeps serialized into minutes, and every lane past #1 starved inside the
    // 90s tick budget (frozen since 2026-11-03 09:33). Public reads carry no key
    // throttle; /portfolio/* (balance, orders) stays signed.
    const isPublicRead = method === 'GET' && /^(\/markets|\/series|\/events|\/calendar|\/exchange|\/tags)/.test(route);
    // PAY FOR THE REQUEST BEFORE SENDING IT (2026-12-05). Before this line, this book had NO
    // read pacer: eight lanes plus the section polls could emit a clump of 50-token /markets
    // reads in the same second, Kalshi's per-IP budget answered with 429s (measured at six
    // concurrent) and with hangs at anything larger, and every hung read burned a 15s abort and
    // three retries - the "no market data at all" state, with open_markets at 0. Waiting for
    // tokens here is the difference between a herd and a queue.
    try {
      await PACER.take(bScope, endpointCost(method, route));
    } catch (paceErr) {
      lastErr = paceErr;
      throw paceErr;   // fail fast; the market cache serves the last good value
    }
    // SIGN AT SEND TIME, NOT AT QUEUE TIME (2026-12-09). THE ORDERS WERE BEING THROWN AWAY BY THIS.
    // The timestamp and signature used to be built BEFORE the pacer released the request, so any
    // queueing delay aged the signature past Kalshi's window and the exchange answered
    //   HTTP 401 POST /portfolio/events/orders :: {"error":{"code":"header_timestamp_expired"}}
    // Measured live on this book: eth_updown computed a valid 3-contract order at 0.44 twice
    // (05:03:34Z, 05:06:03Z) and both were REJECTED for an expired header while the pacer held a
    // queue of 9 - the size was right, the price was right, and the order never reached the book.
    // The pacer's whole purpose is to make a request WAIT, so anything time-sensitive has to be
    // computed after the wait. Timestamp, signature and body are now built immediately before fetch,
    // and rebuilt on every retry for the same reason.
    const ts = Math.floor(Date.now() / 1000).toString();
    const headers = isPublicRead ? {
      'Accept': 'application/json',
    } : {
      'KALSHI-ACCESS-KEY': use.keyId,
      'KALSHI-ACCESS-SIGNATURE': sign(use, method, pathNoQuery, ts, 'pss'),
      'KALSHI-ACCESS-TIMESTAMP': ts,
      'Content-Type': 'application/json',
      'Accept': 'application/json',
    };
    const init = { method, headers };
    if (opts.body !== undefined) init.body = JSON.stringify(opts.body);
    let r;
    try {
      // TIMEOUT GUARD: a stalled TCP connection used to hang this promise
      // FOREVER (undici has no default body/head timeout). One hung call froze
      // the whole lane tick chain - the 'stale HYPE heartbeat' incident.
      // PER-CALL TIMEOUT (2026-12-05): opts.timeoutMs lets a caller that must settle quickly (the
      // balance read) ask for a different socket budget instead of inheriting 15s x 4 attempts.
      // PER-ATTEMPT BUDGET 15s -> 9s (2026-12-07). With a cold DNS lookup measured at 5.5s, a single
      // stalled attempt could burn the entire 15s and then the retry paid the lookup again - 4 attempts
      // of that is 60s of a lane's tick spent on nothing. 9s still covers a 562KB ladder payload
      // (measured 426ms) with huge margin, and lets the attempt loop retry inside the tick budget.
      r = await fetch(url, Object.assign({}, init, { signal: AbortSignal.timeout(Math.max(2000, Number(opts.timeoutMs) || 9000)) }));
    } catch (e) {
      // POOL-ROT VACCINE: a CONNECTION failure means the pooled sockets may be dead. Rebuild the
      // pool and RETRY (bounded by the attempt loop) instead of throwing - the old code gave up
      // instantly while a fresh process could fetch the same URL fine.
      // TIMEOUTS ARE NOT CONNECTION FAILURES (2026-12-07): AbortSignal.timeout() fires here with
      // "The operation was aborted due to timeout", and rebuilding the pool for that tore down the
      // healthy sockets the other seven lanes were using - every abort bred more aborts. A timeout
      // now retries on the SAME pool, quickly (120ms), and only genuine socket errors rotate it.
      const nm = String((e && e.name) || '');
      const tmsg = String((e && e.message) || e);
      const timedOut = nm === 'TimeoutError' || nm === 'AbortError' || /aborted due to timeout/i.test(tmsg);
      if (!timedOut) refreshAgent();
      lastErr = new Error((timedOut ? 'timeout: ' : 'network: ') + tmsg);
      await new Promise(resolve => setTimeout(resolve, timedOut ? 120 : 600));
      continue;
    }
    const text = await r.text();
    if (!isPublicRead) noteSignedCall({ at: Date.now(), acct: acctLabel, key: String(use.keyId || '').slice(0, 8), method: method, route: route, status: r.status, slot_wait_ms: slotWaitMs, remaining: r.headers.get('x-ratelimit-remaining'), reset: r.headers.get('x-ratelimit-reset') });
    let parsed = null;
    try { parsed = text ? JSON.parse(text) : null; } catch (e) { parsed = { raw: text }; }
    if (r.ok) { RATE_BREAKER.noteSuccess(bScope); return parsed; }
    lastErr = new Error('HTTP ' + r.status + ' ' + method + ' ' + pathNoQuery + qs + ' :: ' + text.slice(0, 300));
    lastErr.status = r.status;
    // 429 CIRCUIT BREAKER (2026-11-15): NO in-loop retry, ever. The old
    // sleep-and-retry (up to 4x5s) ran while HOLDING A THROTTLE SLOT - three
    // throttled calls wedged the whole pipeline (the 04:17Z certainty
    // starvation) and blind retries re-ignited the storm. Trip the breaker and
    // let its cooloff pace the next attempt for EVERY caller at once.
    if (r.status === 429) {
      const raHdr = parseInt(r.headers.get('retry-after') || '', 10);
      const raBody = (parsed && parsed.retry_after != null) ? parseInt(parsed.retry_after, 10) : NaN;
      const raMs = Math.max(0, ((Number.isFinite(raHdr) && raHdr > 0 ? raHdr : (Number.isFinite(raBody) ? raBody : 0)) * 1000));
      if (!opts.noRetry429) RATE_BREAKER.open(bScope, raMs);
      break;
    }
    break;
  }
  throw lastErr;
}

// ---------------------------------------------------------------------------
// LIVE order endpoints (Kalshi V2 event-order API). Signed like every other call.
//   place:  POST   /portfolio/events/orders
//   cancel: DELETE /portfolio/events/orders/{order_id}?market_ticker=...
//   read:   GET    /portfolio/orders/{order_id}
// ---------------------------------------------------------------------------
async function placeOrderV2(body) {
  // TRANSMISSION GATE (operator order 2026-11-08): the LAST chokepoint before
  // the wire. With transmission off, NOTHING that creates orders on the live
  // account leaves this process (reads, balance, cash ops still pass). The
  // engine converts would-be orders into shadows instead of calling here.
  if (global.__KAI_TRANSMISSION_OFF) { const e = new Error('TRANSMISSION OFF (operator order 2026-11-08): order not transmitted - shadowed instead'); e.code = 'KAI_TRANSMISSION_OFF'; throw e; }
  if (global.__KAI_TRADE_BLOCKED) { const e = new Error('TRADE BLOCKED: safe mode'); e.code = 'KAI_SAFE_MODE'; throw e; }
  return raw('live', 'POST', '/portfolio/events/orders', { body });
}
async function cancelOrderV2(orderId, marketTicker) {
  if (global.__KAI_TRANSMISSION_OFF) { const e = new Error('TRANSMISSION OFF (operator order 2026-11-08): cancel not transmitted'); e.code = 'KAI_TRANSMISSION_OFF'; throw e; }
  const query = marketTicker ? { market_ticker: marketTicker } : {};
  return raw('live', 'DELETE', '/portfolio/events/orders/' + encodeURIComponent(orderId), { query });
}
async function getOrder(orderId, exchangeIndex) {
  const query = Number.isInteger(exchangeIndex) ? { exchange_index: exchangeIndex } : {};
  return raw('live', 'GET', '/portfolio/orders/' + encodeURIComponent(orderId), { query });
}

// Moves funds between exchange shards on the primary account (Kalshi intra-account transfer).
// Kalshi collateral is per shard: an order is checked against the shard its market lives on.
// amount is in centicents: 1 dollar = 10,000 centicents. PROVEN on this account
// (2026-11-03 logs: $0.10/$0.24/$0.32 transfers 0->2 settled and funded shard-2
// KXXRP/KXBTC orders minutes later). A third-party doc summary claims "amount in
// cents" - if that were true those transfers (1000/2400/3200 = $10/$24/$32) would
// have exceeded the ~$8 balance and been refused. Empirics beat summaries.
// Shard map per Kalshi docs: 0 default engine, 1 combos, 2 crypto+commodities,
// 3 tennis/baseball/basketball. The engine trusts each market's own
// exchange_index field (q.exchange_index) - this map is documentation only.
// Transfers settle asynchronously; poll the balance breakdown after.
async function transferBetweenShards(dollars, sourceShard, destShard) {
  return raw("live", "POST", "/portfolio/intra_exchange_instance_transfer", { body: {
    amount: Math.round(dollars * 10000),
    client_transfer_id: crypto.randomUUID(),
    source: "event_contract",
    destination: "event_contract",
    source_exchange_shard: sourceShard,
    destination_exchange_shard: destShard,
    source_subaccount: 0,
    destination_subaccount: 0,
  } });
}

const cache = new Map();
const CACHE_MAX_SIZE = 1000; // LRU eviction limit
const NEG_TTL_MS = 5000;     // fast-fail window for failed keys (outage storm bound)
const cacheAccessOrder = new Set(); // For LRU tracking

function cached(key, ttlMs, fn) {
  const now = Date.now();
  const hit = cache.get(key);
  if (hit && !hit.err && now - hit.at < ttlMs) {
    // Update LRU order
    cacheAccessOrder.delete(key);
    cacheAccessOrder.add(key);
    return Promise.resolve(hit.val);
  }
  // NEGATIVE CACHE (2026-11-07 OOM LAW): during an outage every producer poll
  // used to hit raw() directly (measured 60+ calls/s -> the unbounded throttle
  // queue pinned ~64MB/min of async contexts -> 4GB heap death). A failed key
  // now fast-fails for NEG_TTL_MS without touching the network, so any number
  // of callers self-bound to ~one real attempt per key per window.
  if (hit && hit.err && now - hit.at < NEG_TTL_MS) {
    return Promise.reject(hit.err);
  }
  return Promise.resolve(fn()).then(val => {
    // Evict oldest if at capacity
    if (cache.size >= CACHE_MAX_SIZE && !cache.has(key)) {
      const oldestKey = cacheAccessOrder.values().next().value;
      if (oldestKey) {
        cacheAccessOrder.delete(oldestKey);
        cache.delete(oldestKey);
      }
    }
    cache.set(key, { at: now, val });
    cacheAccessOrder.delete(key);
    cacheAccessOrder.add(key);
    return val;
  }, err => {
    if (hit && !hit.err) return hit.val; // serve the last GOOD value on error
    if (hit && hit.err) { hit.at = Date.now(); throw err; } // already negative: refresh window
    // record a negative entry (same LRU bookkeeping)
    if (cache.size >= CACHE_MAX_SIZE && !cache.has(key)) {
      const oldestKey = cacheAccessOrder.values().next().value;
      if (oldestKey) {
        cacheAccessOrder.delete(oldestKey);
        cache.delete(oldestKey);
      }
    }
    cache.set(key, { at: Date.now(), err });
    cacheAccessOrder.delete(key);
    cacheAccessOrder.add(key);
    throw err;
  });
}

// Cache statistics
function getCacheStats() {
  return {
    size: cache.size,
    maxSize: CACHE_MAX_SIZE,
    keys: Array.from(cache.keys()).slice(0, 20)
  };
}

// Clear cache
function clearCache() {
  cache.clear();
  cacheAccessOrder.clear();
}

// Warm cache for critical endpoints
async function warmCache() {
  const criticalEndpoints = [
    // balance is owned by the engine (one call per second on the basic tier)
    { route: '/markets', opts: { query: { limit: 5, status: 'open', series_ticker: 'KXBTC15M' } } },
    { route: '/markets', opts: { query: { limit: 5, status: 'open', series_ticker: 'KXETH15M' } } },
  ];
  
  let warmed = 0;
  for (const { route, opts } of criticalEndpoints) {
    const key = 'GET ' + route + ' ' + JSON.stringify(opts.query || {});
    if (!cache.has(key)) {
      try {
        await cached(key, 1500, async () => {
          const data = await raw('dry', 'GET', route, opts);
          return { data, source: 'dry', host: LIVE_BASE, ms: 0, at: new Date().toISOString() };
        });
        warmed++;
      } catch (e) {
        console.warn('[cache] Warm failed for', route, e.message);
      }
    }
  }
  console.log('[cache] Warmed', warmed, 'endpoints');
}

// Periodic cache cleanup
setInterval(() => {
  const now = Date.now();
  for (const [key, val] of cache.entries()) {
    if (now - val.at > 300000) { // 5 minutes
      cache.delete(key);
      cacheAccessOrder.delete(key);
    }
  }
}, 60000);

// Live-first with demo fallback. Every return is stamped with provenance so the
// dashboard (and the operator) can see exactly which host answered.
async function get(route, opts) {
  opts = opts || {};
  const key = 'GET ' + route + ' ' + JSON.stringify(opts.query || {});
  return cached(key, opts.ttlMs || 1500, async () => {
    const started = Date.now();
    try {
      const data = await raw('dry', 'GET', route, opts);
      return { data, source: 'dry', host: LIVE_BASE, ms: Date.now() - started, at: new Date().toISOString() };
    } catch (liveErr) {
      // DEMO FALLBACK IS FORBIDDEN ON THE LIVE BOOK (2026-12-09). This used to fall through to the
      // DEMO host on any live failure and stamp `source:'demo'`. Measured: the 15m lanes were picking
      // candidates off demo market lists ("pick_fallthrough ... source=demo") while real orders would
      // have been priced from that data - a demo ladder has no relation to the live book, so every
      // ticker it returns is unquotable and the lane simply goes dead for the 120s the demo list stays
      // cached. Failing CLOSED is strictly better: an 'error' result is cached for 5s, so the lane
      // retries almost immediately, and no decision is ever made on another environment's prices.
      // Re-enable only by setting KALSHI_ALLOW_DEMO_FALLBACK=1 (paper/demo books).
      if (process.env.KALSHI_ALLOW_DEMO_FALLBACK === '1') {
        try {
          const data = await raw('demo', 'GET', route, opts);
          return { data, source: 'demo', host: DEMO_BASE, ms: Date.now() - started, at: new Date().toISOString(), live_error: String(liveErr.message || liveErr) };
        } catch (demoErr) {
          const e = new Error('dry: ' + (liveErr.message || liveErr) + ' | demo: ' + (demoErr.message || demoErr));
          e.live_error = String(liveErr.message || liveErr);
          e.demo_error = String(demoErr.message || demoErr);
          throw e;
        }
      }
      const e = new Error('live read failed (demo fallback disabled on the live book): ' + String(liveErr.message || liveErr));
      e.live_error = String(liveErr.message || liveErr);
      throw e;
    }
  });
}

async function post(route, body) {
  try {
    const data = await raw('dry', 'POST', route, { body });
    return { data, source: 'dry', host: LIVE_BASE };
  } catch (liveErr) {
    const data = await raw('demo', 'POST', route, { body });
    return { data, source: 'demo', host: DEMO_BASE, live_error: String(liveErr.message || liveErr) };
  }
}

// Convenience methods for common queries

async function markets(series, limit) {
  return get('/markets', { query: { limit: limit || 5, status: 'open', series_ticker: series }, ttlMs: 1500 });
}

module.exports = { loadEnv, ENV, ENV_SOURCES, accounts, sign, raw, balanceDirect, get, post, LIVE_BASE, DEMO_BASE, cache, markets, getCacheStats, clearCache, warmCache, placeOrderV2, cancelOrderV2, getOrder, transferBetweenShards, refreshAgent, agentActive: () => !!kalshiAgent, RATE_BREAKER, PACER, getSignedLog, spareKeys: () => SPARE_KEYS.map(k => ({ n: k.n, keyId: String(k.keyId).slice(0, 8) + '...' })), readKeyActive: () => READ_KEY_ACTIVE };
