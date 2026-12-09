'use strict';
// ===========================================================================
// ORDER SIGNING LAW (2026-12-09) - sign at SEND time, never at queue time.
// ===========================================================================
// WHY. Kalshi rejects a request whose KALSHI-ACCESS-TIMESTAMP is older than a few seconds:
//   HTTP 401 POST /portfolio/events/orders :: {"error":{"code":"header_timestamp_expired"}}
// raw() built the timestamp and signature BEFORE awaiting the pacer, and the pacer's job is to make
// a request WAIT (measured: queue of 9, 8,917 waits on this book). So a perfectly sized, perfectly
// priced order aged out in the queue and was thrown away. Live proof: eth_updown computed a valid
// 3-contract order at 0.44 twice (05:03:34Z, 05:06:03Z) and both got header_timestamp_expired.
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const src = fs.readFileSync(path.join(__dirname, 'kalshi.js'), 'utf8');

// ---- 1) Inside raw(), the pacer must be awaited BEFORE the timestamp is stamped ---------------
const rawStart = src.indexOf('async function raw(');
assert.ok(rawStart > 0, 'raw() must exist');
const rawBody = src.slice(rawStart, src.indexOf('async function post(', rawStart) > rawStart
  ? src.indexOf('async function post(', rawStart) : rawStart + 40000);

const pacerIdx = rawBody.indexOf('await PACER.take(');
const tsIdx = rawBody.indexOf("'KALSHI-ACCESS-TIMESTAMP': ts");
const signIdx = rawBody.indexOf("'KALSHI-ACCESS-SIGNATURE': sign(");
assert.ok(pacerIdx > 0, 'raw() must still pay the pacer');
assert.ok(tsIdx > 0, 'raw() must still stamp a timestamp');
assert.ok(signIdx > 0, 'raw() must still sign');
assert.ok(pacerIdx < tsIdx,
  'LAW: the pacer must be awaited BEFORE the timestamp is built (pacer@' + pacerIdx + ' ts@' + tsIdx + ')');
assert.ok(pacerIdx < signIdx,
  'LAW: the pacer must be awaited BEFORE the signature is built (pacer@' + pacerIdx + ' sign@' + signIdx + ')');

// ---- 2) The stamp must be generated fresh, not hoisted above the loop wait --------------------
const loopIdx = rawBody.indexOf('for (let attempt');
assert.ok(loopIdx > 0, 'the attempt loop must exist');
const between = rawBody.slice(loopIdx, pacerIdx);
assert.ok(!/const ts\s*=\s*Math\.floor\(Date\.now\(\)/.test(between),
  'LAW: ts must NOT be computed before the pacer inside the attempt loop');
assert.ok(/const ts\s*=\s*Math\.floor\(Date\.now\(\)\s*\/\s*1000\)\.toString\(\)/.test(rawBody.slice(pacerIdx)),
  'LAW: ts must be computed after the pacer, immediately before the send');

// ---- 3) The signature must be inside the attempt loop so a retry re-signs fresh --------------
const attemptBody = rawBody.slice(loopIdx);
assert.ok(/KALSHI-ACCESS-SIGNATURE/.test(attemptBody),
  'LAW: signing must live inside the attempt loop, so every retry carries a fresh timestamp');

console.log('  pacer@' + pacerIdx + ' < sign@' + signIdx + ' < ts@' + tsIdx + ' - sign at send time');
console.log('ORDER SIGNING LAW TESTS PASS - no order can age out in the queue.');
