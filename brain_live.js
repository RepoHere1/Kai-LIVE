"use strict";
// LIVE now runs the SAME brain file as the paper book (2026-12-03, operator: "port dry brain
// into live so both folders stay separate"). The two files were already LINE-IDENTICAL - 295
// lines each, and every one of the 18 differing lines was a comment about the prob_floor knob -
// so this is not a behaviour change, it is a guarantee that they can never drift apart again.
// Kai-Mirror keeps its own copy; this folder keeps its own copy; both are the same source.
module.exports = require('./brain_dry');