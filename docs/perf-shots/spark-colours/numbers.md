# Spark graph gadgets: getComputedStyle calls

Browser preview (headless Chromium), Fly view with 6 spark graphs fed at 20 Hz, 10 s window, CDP Performance metrics.

| | getComputedStyle / s | style recalcs / s | script ms / s |
|---|---|---|---|
| before | 57.6 | 40.1 | 48 |
| after  | 3.0  | 37.1 | 49 |

Chromium recalculates styles once per frame anyway here, so the recalc count barely moves;
the change removes the per-draw forced reads (each one can force a style pass when other
gadgets have just written to the DOM). Switching to the light theme redraws the graphs in
the new colours at once (after-light-theme.png, taken 400 ms after the switch).
