# Sizing sandbox (2026-12-09)

The evidence behind `OPERATOR_LAWS.md` → **LAW 2026-12-09**. Read-only; it never writes to the book.

Run any of these from this folder:

```bash
node sandbox_run1.js   # the raw dial grid (contaminated - see note in the file)
node sandbox_run2.js   # additions on top of the gates that are ALREADY live  <- the honest baseline
node sandbox_run3.js   # fold detail for the apparent winner + the sizing curve
node sandbox_run4.js   # sizing sweep with max drawdown
node sandbox_run5.js   # flat vs per-lane Kelly
node sandbox_run6.js   # scaling the shipped scheme
node sandbox_run7.js   # drawdown brake - the one that produced the shipped change
```

## Method

The unit is a **settled row**; a strategy is a filter plus a size multiplier. Every candidate is
judged on **5 walk-forward folds** and must be strictly positive in *every* fold.

Two traps this harness exists to catch, both of which produced fake results first:

1. **Re-blocking history is not a gain.** `sandbox_run1` reported `drop px < 0.30` at +$9.68 — but the
   0.30 floor is already live, so those rows can no longer happen. `sandbox_run2` filters to rows that
   pass the *current* gates first, making the baseline the book as it will actually trade.
2. **A no-op fold is not a win.** The first fold counter treated `delta >= 0` as "better", so a filter
   that changed nothing in a fold scored it as a win — which is how `edge >= 0.05` reported "4/5" when
   fold 5 alone carried the entire +$5.05. Only strictly positive deltas count now.

## Result

- **No selection filter survives** — see `sandbox_run2` / `sandbox_run3`.
- **Per-lane Kelly beats flat staking** — see `sandbox_run5`.
- **The drawdown brake beats a plain deleverage on both axes** — see `sandbox_run7`. This is what
  shipped, in `drawdown_brake.js`.
