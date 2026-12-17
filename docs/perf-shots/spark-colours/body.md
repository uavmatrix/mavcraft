<!-- claude-projects-attribution: {"github_login":"sinamics"} -->
_Requested by **Bernt** · [project thread](https://claude.ai/code/project/chan_01FBm2vgzAVwxBE9uQbydQ7D?thread=cmsg_01FBm2vgzAVwxBE9uQbydQ7DM9RL5HMuo4Fdikq6LKzqVG)_

## Problem

Every spark graph gadget called `getComputedStyle` on each draw (10 times a second per graph) to read its theme colours. A computed-style read right after other gadgets wrote to the DOM can force a style recalculation in the middle of the frame.

## Fix

The graph reads its seven theme colours once and keeps them. It reads them again every 2 s, when its look settings change and when the app theme changes, so a theme switch still redraws in the new colours at once. The Tuning graph already works this way.

## Measurements

Six spark graphs on the Fly view, fed at 20 Hz, 10 s:

| | getComputedStyle per second | style recalcs per second |
|---|---|---|
| before | 57.6 | 40.1 |
| after | 3.0 | 37.1 |

Headless Chromium recalculates styles once per frame anyway, so its recalc count barely moves. The win is the forced reads that are gone, which matter more on WebKit with many gadgets.

Numbers: https://raw.githubusercontent.com/uavmatrix/mavcraft/@SHA@/docs/perf-shots/spark-colours/numbers.md

| before | after | after, light theme 400 ms after switching |
|---|---|---|
| ![before](https://raw.githubusercontent.com/uavmatrix/mavcraft/@SHA@/docs/perf-shots/spark-colours/before.png) | ![after](https://raw.githubusercontent.com/uavmatrix/mavcraft/@SHA@/docs/perf-shots/spark-colours/after.png) | ![light](https://raw.githubusercontent.com/uavmatrix/mavcraft/@SHA@/docs/perf-shots/spark-colours/after-light-theme.png) |

The measurement files were added in one commit and removed in the next.

## Checks

- `npm run typecheck`, `vitest src/lib/gadgetLook.test.ts`
