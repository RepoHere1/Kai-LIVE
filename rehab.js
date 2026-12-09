'use strict';
// ===========================================================================
// REHAB v2 - DNA REVAMP FOR REFUTED LANES (operator commission 2026-11-10)
// "no mercy on any death spiral of any lane ... but much mercy on their brain
//  and guts: a full retrofit if need be, measured of course."
//
// A refuted lane is never hospiced. It receives a new ENTRY DNA, mined from
// its own closed trades:  dna = { edge_bar, price_min, price_max }.
//
// LAWS
//  0. NO LANE KILLING (OPERATOR LAW 2026-12-08, supersedes the halt of 1 and 4): a lane is never
//     retired, parked or abandoned. Every failure is an ADMISSION to evidence probation - one
//     contract, ORDINARY gates, no DNA invented - so the lane keeps trading and keeps producing the
//     rows its own cure is mined from. Nothing in this module may return max_qty 0. See release().
//  1. RE-ADMISSION (replaces the death-spiral halt): a generation on probation (or graduated) that
//     loses DEATH_SPIRAL_LOSSES trades in a row, or whose cohort EV falls to PROBATION_REFUTE_EV over
//     >= MIN_PROBATION_N trades, is RE-ADMITTED to evidence probation: 1 contract, ordinary gates.
//     That generation's DNA is recorded as failed and can never be re-adopted. It is NOT halted.
//  2. RETROFIT (mercy on the brain): a clean or full-ward lane searches a small DNA grid over its own
//     record. A DNA is adopted only if it is +EV on its matching trades (n >= MIN_REPLAY_N) AND +EV
//     on the most recent half of those trades (out-of-sample guard against the luckiest cell). The new
//     generation trades 1 contract under that DNA.
//  3. MEASURED: at most GEN_CAP waves of reconstruction per lane. Past the cap the lane stays in the
//     ward on ORDINARY gates (it is never parked), and cohort evidence alone can still discharge it.
//  4. DISCHARGE, NOT HOSPICE: a ward lane whose own cohort earns DISCHARGE_EV per contract over
//     DISCHARGE_N trades is DISCHARGED to full size (max_qty null -> order_pct_of_equity, size_law
//     and alpha_max_qty govern). "Return them to win big" is part of the law: a lane held at one
//     contract forever is a lane killed slowly.
// ===========================================================================

const MIN_REPLAY_N = 20;            // matching trades a DNA needs to count as proof
const MIN_RECENT_N = 10;            // recent-half trades that must also be +EV
const BLEED_LIVE_EV = -0.15;        // live EV/trade below this: no paper (shadow) revival, ever
const MIN_PROBATION_N = 15;         // cohort size before cohort EV can halt/graduate
const DEATH_SPIRAL_LOSSES = 4;      // straight losses on a generation = immediate halt
const PROBATION_REFUTE_EV = -0.02;  // cohort EV at/below this halts the generation
const PROBATION_GRADUATE_EV = 0.01; // cohort EV at/above this graduates it (1 contract, re-earning)
const DISCHARGE_N = 20;             // ward cohort that can earn FULL SIZE back (law 2026-12-08)
const DISCHARGE_EV = 0.04;          // c/ct the cohort must show to be discharged to full size
// A lane whose OWN record clears size_law's STRONG bar is not in distress and must not be held at one
// contract. Same bar the sizing law uses (t>=1.2), so the ward and the governor cannot disagree.
const OWN_DISCHARGE_T = 1.2;
const GEN_CAP = 5;                  // max retrofits per lane
const REDIAGNOSE_MS = 60 * 1000;    // retrofit search is rate-limited
const EDGE_BARS = [0, 0.02, 0.03, 0.05, 0.08, 0.10, 0.12, 0.15, 0.18, 0.20, 0.23, 0.26, 0.30];
// PRICE BANDS (2026-12-07). The old five coarse cells could not EXPRESS the zones a lane actually
// wins in, so a profitable band was invisible to the retrofit and the lane was halted for "no DNA
// replays +EV". Measured on btc_updown's own 38 settled trades: 0.50-0.65 n=21 -20.2c/trade (the
// whole loss lives here), but 0.40-0.50 n=5 +12.4c and 0.65-0.80 n=9 +6.0c - and no old cell could
// name either of them. The grid now carries the narrow cells as well, so as the record grows the
// retrofit can split the toxic middle out instead of averaging it with the winners.
const PRICE_BANDS = [
  [0, 1], [0.15, 0.55], [0.25, 0.65], [0.35, 0.75], [0.45, 0.9],
  [0.20, 0.50], [0.30, 0.50], [0.40, 0.50],
  [0.55, 0.80], [0.65, 0.80], [0.70, 0.90],
];

function create(deps) {
  const getTrades = (deps && deps.getTrades) || (() => []);
  const getRecords = (deps && deps.getRecords) || (() => ({})); // live object in runtime state
  // SETTLED SHADOWS (2026-12-07): the same lane's own decisions, settled against the real Kalshi
  // result. A halted lane takes no live trades, so without these its record cannot grow and the
  // halt is permanent by construction. Live results still VETO (see liveOnly in searchDna).
  const getShadow = (deps && deps.getShadow) || (() => []);
  const since = (deps && deps.since) || '2026-12-01';
  const log = (deps && deps.log) || (() => {});
  const num = (x) => { const n = Number(x); return Number.isFinite(n) ? n : 0; };
  const closeTs = (t) => String(t.closed_at || t.exit_timestamp || '');
  const evOf = (arr) => (arr.length ? arr.reduce((a, t) => a + num(t.pnl), 0) / arr.length : 0);
  const diagCache = {};
  // The ward dose (OPERATOR LAW 2026-12-08): permissive BY CONSTRUCTION so it refuses nothing and
  // the ordinary gates decide. Declared up here so rec() can resurrect a halted lane at boot.
  const WARD_DNA = { edge_bar: 0, price_min: 0, price_max: 1, side: null, label: 'evidence probation (ordinary gates)' };
  // Best +EV cell that still failed a proof bar, so a halt can explain itself (see nearNote()).
  let lastNear = null;
  function nearNote() {
    if (!lastNear) return '';
    return ' | closest +EV cell edge>=' + lastNear.dna.edge_bar + ' price[' + lastNear.dna.price_min + ',' + lastNear.dna.price_max + '] n=' + lastNear.n + ' ev=' + lastNear.ev + ' (needs n>=' + MIN_REPLAY_N + ')';
  }

  // HOSPITAL LAW (2026-12-08): a lane that was halted or hospiced is RESURRECTED into the ward the
  // moment its record is read. There is no such thing as a dead lane, so a stale 'halted' in the
  // runtime state is a bug, not a policy - we heal it here rather than honour it.
  function rec(lane) {
    const all = getRecords();
    if (!all[lane]) all[lane] = { status: 'clean', gen: 0, attempts: 0, failed_dnas: [] };
    const r = all[lane];
    if (r.status === 'hospice' || r.status === 'halted') {
      const why = r.halt_reason || (r.status === 'hospice' ? 'v1 hospice' : 'legacy halt');
      r.status = 'probation';
      r.dna = WARD_DNA;
      r.treated_at = new Date().toISOString();
      r.released_at = r.treated_at;
      r.release_reason = 'RESURRECTED by OPERATOR LAW 2026-12-08 (no lane killing): was ' + why;
      r.halt_reason = null;
      r.cohort_n = 0; r.cohort_ev = null; r.streak = 0;
      log('rehab_resurrect', { lane, was: why });
    }
    if (!r.failed_dnas) r.failed_dnas = [];
    if (r.gen == null) r.gen = 0;
    // SELF-HEAL A NULL DNA (2026-12-09). A record can be on probation with no DNA - written by an
    // older build whose halt cleared the DNA, or resurrected before WARD_DNA existed. verdictOf() then
    // published min_edge/price bounds of `undefined`, and live_engine refused EVERY entry with
    // "rehab DNA: ... outside edge>=undefined price[undefined,undefined]". Measured live on
    // eth_1h_updown and xrp_1h_updown: two lanes silently frozen by a missing field, not by evidence.
    // A ward lane always carries a DNA, and the ward DNA is permissive, so healing can only free a
    // lane onto its ordinary gates - never tighten it.
    const wardish = r.status === 'probation' || r.status === 'graduated' || r.status === 'discharged';
    if (wardish && !r.dna) {
      r.dna = WARD_DNA;
      log('rehab_dna_healed', { lane, status: r.status, note: 'missing DNA replaced with the permissive ward DNA - ordinary gates apply' });
    }
    // A DISCHARGED lane is finished with the ward, so it must not still be wearing the treatment DNA.
    // A retrofit window like 'edge >= 0.2' is a CURE, not a life sentence: measured live, btc_1h_updown
    // was refused at edge 0.182 / price 0.51 by its own old DNA while running +15 c/ct. Discharge means
    // ordinary gates at full size (the measured price law still applies, size_law still sizes it).
    if (r.status === 'discharged' && dnaKey(r.dna) !== dnaKey(WARD_DNA)) {
      r.dna = WARD_DNA;
      log('rehab_dna_released', { lane, note: 'discharged lane released from its treatment DNA onto ordinary gates' });
    }
    return r;
  }

  function laneTrades(lane) {
    return (getTrades() || []).filter((t) => (t.strategy || 'all_no_markets') === lane);
  }
  // Same evidence pooling as the alpha gate, so the doctor and the gate agree.
  function evidenceSet(lane) {
    const own = laneTrades(lane);
    if (own.length >= MIN_REPLAY_N) return { set: own, scope: 'own' };
    const pooled = (getTrades() || []).filter((t) => (t.strategy || 'all_no_markets') !== 'certainty');
    if (pooled.length > own.length) return { set: pooled, scope: 'pooled family' };
    return { set: own, scope: 'own' };
  }

  // SIDE-AWARE KEYS (2026-12-07): a DNA may name a side. The key includes it so a failed YES-only
  // treatment and a failed NO-only treatment at the same price band are different, non-reusable DNAs.
  function dnaKey(dna) { return dna ? [dna.edge_bar, dna.price_min, dna.price_max, dna.side || ''].join('|') : 'none'; }
  function matches(t, dna) {
    if (!dna) return true;
    if (t.edge_at_entry == null) return false;
    if (dna.side && String(t.side || 'NO').toUpperCase() !== String(dna.side).toUpperCase()) return false;
    const p = num(t.entry_price);
    return num(t.edge_at_entry) >= dna.edge_bar && p >= dna.price_min && p <= dna.price_max;
  }
  // Settled shadows for this lane (see getShadow above): paper evidence that can grow while halted.
  function shadowSet(lane) {
    const all = getShadow() || [];
    return all.filter((t) => (t.strategy || 'all_no_markets') === lane);
  }
  // The trade's OPEN time: a generation is judged only on trades it took itself.
  const openTs = (t) => String(t.opened || t.opened_at || t.entry_timestamp || closeTs(t));

  // ---- RETROFIT SEARCH: mine a DNA from the lane's own record ---------------
  // Grid over (edge_bar, price band). A DNA is adopted only if it is +EV on its
  // matching trades AND +EV on the most recent half of them (out-of-sample
  // guard against the luckiest cell). Failed DNAs are never re-adopted.
  function searchDna(trades, failedKeys, liveOnly) {
    const failed = new Set(failedKeys || []);
    const chrono = trades.filter((t) => t.edge_at_entry != null)
      .sort((a, b) => closeTs(a).localeCompare(closeTs(b)));
    const recentStart = chrono.slice(Math.floor(chrono.length / 2));
    let best = null;
    lastNear = null;
    for (const bar of EDGE_BARS) {
      for (const [pmin, pmax] of PRICE_BANDS) {
        // SIDE-AWARE MINE (2026-12-07): the grid also tries NO-only and YES-only cells. Measured
        // reason: hyperliquid_updown at 0.60-0.75 pays +16.4c on NO and -63.7c on YES, so the
        // side-blind cell is negative and the side-aware one is the best cell the lane has. The
        // miner could not see that before, which is why the lane sat on a permanent halt.
        for (const sd of [null, 'NO', 'YES']) {
        const dna = { edge_bar: bar, price_min: pmin, price_max: pmax };
        if (sd) dna.side = sd;
        if (failed.has(dnaKey(dna))) continue;
        const sub = chrono.filter((t) => matches(t, dna));
        // DIAGNOSTIC: remember the best +EV cell even when it is still too thin to adopt, so the
        // halt reason can name it instead of leaving the operator to guess.
        if (sub.length) {
          const evNear = evOf(sub);
          if (evNear > 0 && (!lastNear || evNear > lastNear.ev)) {
            lastNear = { dna, n: sub.length, ev: Number(evNear.toFixed(4)) };
          }
        }
        if (sub.length < MIN_REPLAY_N) continue;
        const ev = evOf(sub);
        if (ev <= 0) continue;
        const recent = recentStart.filter((t) => matches(t, dna));
        const recentEv = evOf(recent);
        if (recent.length < MIN_RECENT_N || recentEv <= 0) continue;
        // LIVE MUST NOT CONTRADICT (2026-12-07): shadows may PROPOSE a cell, but if the lane has
        // really traded that cell and lost, the proposal dies here. This is what lets a halted lane
        // escape a permanent halt on fresh shadow evidence without letting paper resurrect a lane
        // whose own money says the cell is bad.
        if (liveOnly && liveOnly.length) {
          const lv = liveOnly.filter((t) => matches(t, dna));
          if (lv.length >= 5 && evOf(lv) <= 0) continue;
        }
        if (!best || ev > best.ev) {
          best = { dna, n: sub.length, ev: Number(ev.toFixed(4)), recent_n: recent.length, recent_ev: Number(recentEv.toFixed(4)) };
        }
        }
      }
    }
    return best;
  }

  // ---- GENERATION STATE MACHINE --------------------------------------------
  function cohortOf(lane, r) {
    if (!r.treated_at || !r.dna) return [];
    return evidenceSet(lane).set.filter((t) => openTs(t) >= r.treated_at && matches(t, r.dna));
  }
  function trailingLosses(cohort) {
    const sorted = cohort.slice().sort((a, b) => closeTs(a).localeCompare(closeTs(b)));
    let k = 0;
    for (let i = sorted.length - 1; i >= 0 && num(sorted[i].pnl) <= 0; i--) k++;
    return k;
  }
  // ---- HOSPITAL, NOT GRAVEYARD (OPERATOR LAW 2026-12-08) -------------------
  // "make it a matter of LAW that we dont kill lanes we code hospital them for the cure and return
  // them to win big." A lane is NEVER retired or parked. Every failure is an ADMISSION: evidence
  // probation - one contract, ORDINARY gates, no DNA invented - so the lane keeps trading and keeps
  // producing the rows its own cure is mined from. Nothing in this module may return max_qty 0.
  // The ward DNA is permissive BY CONSTRUCTION (edge>=0, price[0,1], both sides) so it refuses
  // nothing; the ordinary gates (edge_law floor/skip, min_fair_entry, the price wall) decide.
  // (WARD_DNA is declared above, next to diagCache.)
  function release(lane, r, why, extra) {
    if (r.dna) {
      const key = dnaKey(r.dna);
      if (key !== dnaKey(WARD_DNA) && !r.failed_dnas.includes(key)) r.failed_dnas.push(key);
    }
    const from = r.status;
    const alreadyInWard = (from === 'probation' || from === 'graduated' || from === 'discharged');
    r.status = 'probation';
    r.dna = WARD_DNA;
    // Keep a continuous evidence window for a lane that is merely demoted inside the ward: resetting
    // treated_at on every re-admission would wipe cohort_n each cycle, so the lane could never
    // accumulate the rows that would have earned it a discharge - killed slowly. Start the clock only
    // when the lane is genuinely (re-)admitted from outside the ward.
    const opened = alreadyInWard && r.treated_at ? r.treated_at : new Date().toISOString();
    r.treated_at = opened;
    r.released_at = new Date().toISOString();
    r.release_reason = why;
    r.halt_reason = null;
    r.streak = 0;
    log('rehab_release', Object.assign({ lane, gen: r.gen, from, reason: why }, extra || {}));
    return r;
  }
  function halt(lane, r, why, extra) {
    // FORBIDDEN BY LAW 2026-12-08. Kept ONLY so that a legacy call site cannot kill a lane - any
    // halt() is rerouted into the ward. If rehab_halt_forbidden appears in the log, find the caller
    // and delete the call: there is no such thing as a halt any more.
    log('rehab_halt_forbidden', { lane, reason: why });
    return release(lane, r, why, extra);
  }
  function adopt(lane, r, found, why) {
    r.gen += 1; r.attempts = (r.attempts || 0) + 1;
    r.dna = found.dna; r.status = 'probation';
    r.treated_at = new Date().toISOString(); r.halt_reason = null;
    r.cohort_n = 0; r.cohort_ev = null; r.streak = 0;
    r.last_diagnosis = { n: found.n, ev: found.ev, recent_n: found.recent_n, recent_ev: found.recent_ev, at: r.treated_at, why };
    log('rehab_retrofit', { lane, gen: r.gen, dna: found.dna, replay_n: found.n, replay_ev: found.ev, recent_ev: found.recent_ev, why });
  }
  function verdictOf(lane, r) {
    const dna = r.dna || {};
    if (r.status === 'halted') {
      // UNREACHABLE BY LAW 2026-12-08 - nothing sets 'halted' any more. Tripwire only.
      console.error('[rehab] LAW BROKEN: ' + lane + ' is halted - resurrecting into the ward');
      r.status = 'probation'; r.dna = WARD_DNA; r.halt_reason = null;
    }
    const dnaTxt = 'DNA gen ' + r.gen + ' edge>=' + dna.edge_bar + ' price[' + dna.price_min + ',' + dna.price_max + ']' + (dna.side ? ' side=' + dna.side : '');
    const common = { min_edge: dna.edge_bar, price_min: dna.price_min, price_max: dna.price_max, dna, rehab: true };
    // DISCHARGED: the lane won its size back. max_qty null = no ward ceiling; order_pct_of_equity,
    // size_law and alpha_max_qty govern from here. THIS is "return them to win big".
    if (r.status === 'discharged') {
      return Object.assign({}, common, { allowed: true, verdict: 'proven', max_qty: null,
        reason: 'REHAB DISCHARGED (full size restored): ' + dnaTxt + ' cohort n=' + r.cohort_n + ' ev=' + r.cohort_ev });
    }
    if (r.status === 'probation') {
      return Object.assign({}, common, { allowed: true, verdict: 'probation', max_qty: 1,
        reason: 'REHAB probation: ' + dnaTxt + ' (cohort n=' + r.cohort_n + ' ev=' + r.cohort_ev + ')' });
    }
    if (r.status === 'graduated') {
      return Object.assign({}, common, { allowed: true, verdict: 'unproven', max_qty: 1,
        reason: 'REHAB graduated: ' + dnaTxt + ' cohort ev=' + r.cohort_ev + ' n=' + r.cohort_n + '; re-earning at 1 contract' });
    }
    return null;
  }
  // ---- JUDGE ONE PATIENT (LAW 2026-12-08) -----------------------------------
  // One place decides a ward lane's state from its OWN cohort. Called by evaluate() when a candidate
  // arrives AND by reconcile() on a clock, so a lane's fate never depends on a candidate showing up.
  function judgeWard(lane, r) {
    // DISCHARGE ON THE LANE'S OWN RECORD (2026-12-09). The ward exists for lanes in DISTRESS, and it
    // caps them at one contract. But a lane whose OWN settled record is strongly positive is not in
    // distress - and holding it at one contract is exactly the "killed slowly" the law forbids.
    // Measured live: btc_1h_updown sat "graduated" (max_qty 1) with a cohort of 48 at +1.66 c/ct while
    // its own record since 2026-12-01 read n=124, +14.16 c/ct, t=3.28 - the book's single engine,
    // clamped to one contract by the ward that was meant to protect it. The bar here is the same one
    // size_law uses to call a lane STRONG (n>=20, ev>=4c/ct, t>=1.2), so nothing is let out that the
    // sizing law would not already fund, and a bleeder (negative ev) can never clear it.
    let ownEv = null;
    try {
      // Judged on the same window as the book's headline stats (win_rate_since), never on the dead
      // pre-December era - that contamination is what produced the fake +0.70c prior once already.
      const ownAll = laneTrades(lane);
      const own = since ? ownAll.filter((t) => String(t.opened || t.created_at || t.exit_timestamp || '') >= since) : ownAll;
      if (own.length >= DISCHARGE_N) {
        const ev = evOf(own);
        const n2 = own.length;
        let s = 0, ss = 0;
        for (const t of own) { const x = num(t.pnl); s += x; ss += x * x; }
        const mean = s / n2;
        const varr = n2 > 1 ? Math.max(0, (ss - n2 * mean * mean) / (n2 - 1)) : 0;
        const se = varr > 0 ? Math.sqrt(varr / n2) : 0;
        const t = se > 0 ? mean / se : 0;
        ownEv = Number(ev.toFixed(4));
        if (ev >= DISCHARGE_EV && t >= OWN_DISCHARGE_T && r.status !== 'discharged') {
          r.status = 'discharged';
          r.discharged_at = new Date().toISOString();
          // The treatment DNA was the CURE, not a life sentence: a discharged lane trades on its
          // ordinary gates (the measured price law) at full size, otherwise a narrow retrofit window
          // like 'edge >= 0.2' keeps refusing the entries the lane now earns - measured live on
          // btc_1h_updown, whose own DNA was refusing edge 0.182 at price 0.51 while the lane was
          // running +15 c/ct. Discharge means the ward's work is done.
          r.dna = WARD_DNA;
          r.discharge_reason = 'own record: n=' + n2 + ' ev=' + Number(ev.toFixed(4)) + ' t=' + Number(t.toFixed(2));
          r.cohort_n = n2; r.cohort_ev = Number(ev.toFixed(4));
          log('rehab_discharged', { lane, gen: r.gen, cohort_n: n2, cohort_ev: r.cohort_ev, t: Number(t.toFixed(2)), reason: 'own record cleared the strong bar - full size restored' });
          return verdictOf(lane, r);
        }
      }
    } catch (e) { }
    const cohort = cohortOf(lane, r);
    const ev = evOf(cohort);
    r.cohort_n = cohort.length; r.cohort_ev = Number(ev.toFixed(4));
    r.streak = trailingLosses(cohort);
    const alreadyWard = r.status === 'probation';
    if (r.streak >= DEATH_SPIRAL_LOSSES) {
      // Already in the ward means already at 1 contract on permissive gates - there is nothing left
      // to take away, so re-releasing every cycle would only churn the state and the log. The spiral
      // is still RECORDED, because the operator has to be able to see it.
      if (!alreadyWard) {
        release(lane, r, 're-admitted: ' + r.streak + ' straight losses on gen ' + r.gen + ' (ward: 1 contract, ordinary gates)', { cohort_n: cohort.length, cohort_ev: r.cohort_ev });
      }
      if (r.spiral_n !== r.streak) {
        r.spiral_n = r.streak; r.spiral_at = new Date().toISOString();
        log('rehab_spiral_noted', { lane, streak: r.streak, cohort_n: cohort.length, cohort_ev: r.cohort_ev, note: 'in the ward: no size to revoke, lane keeps trading at 1 contract' });
      }
    } else if (cohort.length >= MIN_PROBATION_N && ev <= PROBATION_REFUTE_EV) {
      if (!alreadyWard) {
        // A DISCHARGED lane that goes negative loses its SIZE, not its life: back to the ward.
        release(lane, r, (r.status === 'discharged' ? 'size revoked: cohort EV ' : 're-admitted: cohort EV ')
          + r.cohort_ev + ' over n=' + cohort.length + ' (ward: 1 contract, ordinary gates)', { cohort_n: cohort.length, cohort_ev: r.cohort_ev });
      }
    }
    // REVOKE A DISCHARGE ITS OWN RECORD NEVER EARNED (2026-12-09). The own-record discharge added above
    // only stops NEW discharges from being granted on a lucky cohort - it never took one back. Measured:
    // btc_updown was discharged on a 28-row cohort of +10.11 c/ct while its OWN settled record since
    // 2026-12-01 read -0.95 c/ct over 111 trades (t=-0.21), so it kept trading at ordinary gates on a
    // record that never justified it. A discharge buys SIZE; it must be re-earned. Symmetric rule: a
    // discharged lane whose own record is clearly negative goes back to the ward - 1 contract, ordinary
    // gates, still trading (LAW 2026-12-08: no lane is killed), just not funded.
    if (r.status === 'discharged' && ownEv != null && ownEv <= PROBATION_REFUTE_EV) {
      release(lane, r, 'discharge revoked: own record EV ' + ownEv + ' is negative (ward: 1 contract)', { own_ev: ownEv });
    } else if (alreadyWard && cohort.length >= MIN_PROBATION_N && ev >= PROBATION_GRADUATE_EV) {
      r.status = 'graduated'; r.graduated_at = new Date().toISOString();
      log('rehab_graduated', { lane, gen: r.gen, cohort_n: cohort.length, cohort_ev: r.cohort_ev });
    }
    // DISCHARGE: the ward earns full size back on its own measured cohort. "Return them to win big."
    // GUARD (2026-12-09): the cohort can be lucky. btc_updown was let out on a 28-row cohort of
    // +10.11 c/ct while its OWN record was -0.95 c/ct over 111 trades - a bleeder escaping on a
    // hot sample, which is exactly the trap every earlier gate in this file fell into. A lane must
    // also be non-negative on its own record to be discharged by cohort.
    const ownOk = ownEv == null || ownEv >= 0;
    if (r.status === 'graduated' && cohort.length >= DISCHARGE_N && ev >= DISCHARGE_EV && ownOk) {
      r.status = 'discharged'; r.discharged_at = new Date().toISOString();
      r.dna = WARD_DNA;   // the cure is over: ordinary gates at full size, not the treatment window
      r.discharge_reason = 'cohort: n=' + cohort.length + ' ev=' + r.cohort_ev;
      log('rehab_discharged', { lane, gen: r.gen, cohort_n: cohort.length, cohort_ev: r.cohort_ev, reason: 'cohort earned full size' });
    }
    return verdictOf(lane, r);
  }

  // RECONCILE (LAW 2026-12-08): the ward is judged on a CLOCK, not only when a candidate happens to
  // arrive. Without this, a lane that stopped producing candidates could sit at 1 contract forever
  // even after its cohort had earned full size back - killed slowly, which the law forbids. Wired to
  // server.js at boot and on an interval. Safe to call at any time; returns what changed.
  function reconcile() {
    const all = getRecords() || {};
    const out = [];
    for (const lane of Object.keys(all)) {
      const r = rec(lane);
      if (r.status === 'probation' || r.status === 'graduated' || r.status === 'discharged') {
        const v = judgeWard(lane, r);
        out.push({ lane, status: r.status, cohort_n: r.cohort_n, cohort_ev: r.cohort_ev, max_qty: v && v.max_qty });
      }
    }
    return out;
  }

  // ---- EVALUATE: called by the alpha gate on every candidate -------------------
  // Returns a verdict override (probation/graduated/discharged) or null.
  function evaluate(lane, baseVerdict) {
    // THE WARD GOVERNS ITS PATIENTS (LAW 2026-12-08). A lane that is already admitted is judged by
    // its own cohort WHATEVER the pooled gate says - otherwise "return them to win big" can never
    // fire: a healed lane's pooled record still looks bad, the gate stops asking, and the discharge
    // check never runs. Refuted lanes are evaluated too, as before.
    if (baseVerdict !== 'refuted') {
      const cur = (getRecords() || {})[lane];
      const inWard = cur && (cur.status === 'probation' || cur.status === 'graduated' || cur.status === 'discharged' || cur.status === 'halted' || cur.status === 'hospice');
      if (!inWard) return null;
    }
    const r = rec(lane);
    const es = evidenceSet(lane);

    // 1) A live generation: judge it on its own cohort, no mercy - but the sentence is the WARD,
    //    never the grave (OPERATOR LAW 2026-12-08).
    if (r.status === 'probation' || r.status === 'graduated' || r.status === 'discharged') {
      return judgeWard(lane, r);
    }

    // 2) Halted or clean: retrofit a new DNA from the lane's own record
    //    (rate-limited), unless the generation cap is spent.
    if (r.status === 'halted' || r.status === 'clean') {
      const now = Date.now();
      if (diagCache[lane] && now - diagCache[lane] <= REDIAGNOSE_MS) return verdictOf(lane, r);
      diagCache[lane] = now;
      // POOL THE LANE'S OWN SHADOWS (2026-12-07). Live trades keep their scope label; the label now
      // records that paper evidence was pooled in, so a log line always says what proved it.
      // NO PAPER RESURRECTION OF A REAL BLEEDER: pooling shadows revived all_no_markets (live
      // -19c/trade over 186 trades, halted on purpose) on a 28-row paper cell. A lane losing at
      // least BLEED_LIVE_EV per live trade is not revived on paper at all - btc_updown (-8.8c/trade)
      // still qualifies, which is the case this pooling was built for.
      const liveEv = evOf(es.set);
      const shadows = liveEv > BLEED_LIVE_EV ? shadowSet(lane) : [];
      const pooled = shadows.length ? es.set.concat(shadows) : es.set;
      r.scope = es.scope + (shadows.length ? '+shadow' : '');
      if (r.gen >= GEN_CAP) {
        // CAP IS NOT A DEATH SENTENCE (LAW 2026-12-08): no further retrofits, but the lane keeps
        // trading in the ward on ORDINARY gates, where its own cohort can still discharge it.
        release(lane, r, 'generation cap ' + GEN_CAP + ' reached: no further retrofits, staying in the ward on ordinary gates');
        return verdictOf(lane, r);
      }
      // Live evidence (es.set) is passed as the VETO set: a cell the lane really lost in is refused.
      const found = searchDna(pooled, r.failed_dnas, es.set);
      if (found) {
        adopt(lane, r, found, r.scope);
      } else {
        // NO CURE FOUND TODAY - the lane is still not killed (LAW 2026-12-08). It goes to evidence
        // probation: 1 contract, ordinary gates, so tomorrow's rows are what the next diagnosis reads.
        release(lane, r, 'no DNA replays +EV out-of-sample (scope ' + r.scope + ', n=' + pooled.length + ')' + nearNote() + ' - admitted to evidence probation');
      }
    }
    return verdictOf(lane, r);
  }

  // ---- ENTRY DNA: enforced at the booking chokepoints ----------------------
  // DNA OVERRIDE (2026-12-03, operator: "fix every live shit that is blocked"). A lane in
  // probation carries the DNA profile proven for it, and refusing everything outside that
  // profile is how eth_1h_updown froze at 'edge >= 0.2' while its live candidates run 0.09 -
  // the lane could not trade at all, by a rule recorded months ago on a different tune. The DNA
  // stays the default; setEnforce(false) lets the lanes run on their ORDINARY gates (edge floor,
  // price corridor, confidence) while their records keep being measured, so the ledger decides
  // whether the DNA or the gate was right. Wired to runtime.rehab_dna_enforce at boot.
  let ENFORCE_DNA = true;
  function setEnforce(v) { ENFORCE_DNA = v !== false; }
  function entryCheck(lane, edge, price) {
    const r = getRecords()[lane];
    if (!r || (r.status !== 'probation' && r.status !== 'graduated' && r.status !== 'discharged') || !r.dna) return { ok: true };
    const d = r.dna;
    if (!ENFORCE_DNA) return { ok: true, dna: d, bypassed: true };
    const e = num(edge), p = num(price);
    if (e >= d.edge_bar && p >= d.price_min && p <= d.price_max) return { ok: true, dna: d };
    return { ok: false, dna: d, reason: 'REHAB DNA gen ' + r.gen + ': ' + lane + ' trades only at edge>=' + d.edge_bar + ' price[' + d.price_min + ',' + d.price_max + '] (got edge ' + e.toFixed(3) + ' price ' + p.toFixed(2) + ')' };
  }

  function report() {
    const lanes = {};
    const all = getRecords() || {};
    for (const lane of Object.keys(all)) {
      const r = rec(lane);
      lanes[lane] = {
        status: r.status, gen: r.gen || 0, attempts: r.attempts || 0, scope: r.scope || 'own',
        dna: r.dna || null, halt_reason: r.halt_reason || null, treated_at: r.treated_at || null,
        released_at: r.released_at || null, release_reason: r.release_reason || null,
        cohort_n: r.cohort_n != null ? r.cohort_n : null, cohort_ev: r.cohort_ev != null ? r.cohort_ev : null,
        streak: r.streak || 0, failed_dnas: r.failed_dnas || [], diagnosis: r.last_diagnosis || null,
      };
    }
    return {
      at: new Date().toISOString(),
      law: 'NO LANE KILLING (2026-12-08): no lane is ever retired or halted. A refuted lane is retrofitted to a '
        + 'measured DNA (1 contract); with no DNA it is ADMITTED to evidence probation (1 contract, ordinary gates) '
        + 'so its record keeps growing; a ward lane whose cohort earns ' + DISCHARGE_EV + '/ct over n>=' + DISCHARGE_N
        + ' is DISCHARGED to full size. Cap ' + GEN_CAP + ' generations of reconstruction per lane, never a death.',
      lanes,
    };
  }

  return { evaluate, entryCheck, report, setEnforce, reconcile };
}

module.exports = { create };
