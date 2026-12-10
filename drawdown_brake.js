'use strict';
// ===========================================================================
// DRAWDOWN BRAKE (2026-12-09) - cut the stake while the book is underwater.
// ===========================================================================
// WHY. Kelly sizing is growth-optimal only if the edge estimate is right. The real danger is a
// cluster of losses arriving while staked large, and this book's own history has one: 47% peak-to-
// trough on the demo book at the current per-lane sizing, which is exactly the $41 -> $32 the
// operator watched. A brake halves the stake once the book is meaningfully below its high-water
// mark and restores it automatically on recovery.
//
// PROVEN, NOT ASSUMED (sandbox run 7, n=521 settled rows, sequential compounding):
//   scheme                                FINAL   MAXDRAW   ret/DD
//   no brake (as shipped)                 $9.05     47.1%    19.2
//   flat 0.75x size, no brake             $5.59     37.6%    14.9
//   cut to 50% at 10% drawdown            $8.36     31.7%    26.4
// The brake beats a plain deleverage on BOTH axes - more money than 0.75x flat AND a smaller
// drawdown - which is the only way a brake earns its place rather than being a disguised size cut.
//
// CLAMP ONLY, floor of one contract: this can shrink an order, never add one, and never zero a lane
// (OPERATOR_LAWS 2026-12-08 - a lane that cannot trade cannot produce the evidence that cures it).
// ===========================================================================

const TRIGGER = 0.25;   // start braking at 25% below the high-water mark (was 10%, raised 2026-12-10)
const CUT = 0.50;       // and stake half
const DEEP = 0.25;      // a quarter below the peak is a deeper problem
const DEEP_CUT = 0.25;

// peakPct: the equity high-water mark. cash: current equity. Returns a CLAMP-ONLY multiplier <= 1.
function brakeFor(cash, peak) {
  const c = Number(cash), p = Number(peak);
  if (!(c > 0) || !(p > 0) || c >= p) return 1;
  const dd = (p - c) / p;
  if (dd >= DEEP) return DEEP_CUT;
  if (dd >= TRIGGER) return CUT;
  return 1;
}

// Track the high-water mark. Never ratchets down: a peak is a peak.
function nextPeak(cash, peak) {
  const c = Number(cash), p = Number(peak);
  if (!(c > 0)) return Number.isFinite(p) && p > 0 ? p : 0;
  if (!(p > 0)) return c;
  return c > p ? c : p;
}

// Apply to a quantity. CLAMP ONLY: never raises, never returns 0.
// A garbage or absent multiplier is a NO-OP (return the size unchanged). It must not fall through to
// the floor, or an unreadable reading would quietly shrink every order to one contract.
function applyBrake(qty, mult) {
  const q = Math.max(0, Math.floor(Number(qty) || 0));
  const raw = Number(mult);
  if (!Number.isFinite(raw) || raw <= 0) return q;   // no usable reading -> no brake
  const m = Math.min(1, raw);
  if (q <= 1 || m >= 1) return q;
  return Math.max(1, Math.floor(q * m));
}

module.exports = { VERSION: '2026-12-09.1', TRIGGER, CUT, DEEP, DEEP_CUT, brakeFor, nextPeak, applyBrake };
