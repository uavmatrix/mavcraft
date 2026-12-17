<!-- claude-projects-attribution: {"github_login":"sinamics"} -->
_Requested by **Bernt** · [project thread](https://claude.ai/code/project/chan_01FBm2vgzAVwxBE9uQbydQ7D?thread=cmsg_01FBm2vgzAVwxBE9uQbydQ7DM9RL5HMuo4Fdikq6LKzqVG)_

## Problem

Scrolling the Status drawer's value list re-rendered every visible row on every scroll event. Each row got new `onPin`, `onMenu` and value-cell ref callbacks on each render, so React also detached and re-attached every value cell and repainted it.

## Fix

- `ValueRow` is memoised.
- The pane hands it stable callbacks: `onPin(key)` and `onMenu(x, y, row)` through `useCallback`, and one cached ref callback per row key that paints through a ref to the latest `paintOne`.

Nothing visible changes: same rows, same window, same values.

## Measurements

200 scroll steps in the browser preview, Status drawer with 65 telemetry rows and 400 raw MAVLink fields:

| | ValueRow renders | value-cell ref detach/attach |
|---|---|---|
| before | 7508 | every visible row, every step |
| after | 99 | only rows scrolled into view |

Numbers: https://raw.githubusercontent.com/uavmatrix/mavcraft/@SHA@/docs/perf-shots/status-rows/numbers.md

| before | after |
|---|---|
| ![before](https://raw.githubusercontent.com/uavmatrix/mavcraft/@SHA@/docs/perf-shots/status-rows/before.png) | ![after](https://raw.githubusercontent.com/uavmatrix/mavcraft/@SHA@/docs/perf-shots/status-rows/after.png) |

The measurement files were added in one commit and removed in the next.

## Checks

- `npm run typecheck`, `vitest src/lib/status.test.ts`
