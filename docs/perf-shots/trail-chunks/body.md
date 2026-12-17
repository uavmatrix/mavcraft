<!-- claude-projects-attribution: {"github_login":"sinamics"} -->
_Requested by **Bernt** · [project thread](https://claude.ai/code/project/chan_01FBm2vgzAVwxBE9uQbydQ7D?thread=cmsg_01FBm2vgzAVwxBE9uQbydQ7DM9RL5HMuo4Fdikq6LKzqVG)_

## Problem

Each vehicle's trail on the Fly map was one Leaflet line of up to 1200 points (5000 for the active vehicle). Every new point called `redraw()`, which re-projects, clips and simplifies the whole line and repaints its whole bounds. With many drones that is every point of every trail, four times a second.

## Fix

- `ChunkedTrail` (`lib/trailLine.ts`) draws a trail as pieces of at most 256 points. New points go into the last piece, so only that piece is re-projected and repainted. Neighbouring pieces share their end point, so the line has no gaps. A trim or a replaced trail still rebuilds once, as before.
- `components/trailLayer.ts` wraps it for Leaflet. The Fly map's own trail and the fleet trails (Fly map, pop-out map, Plan) use it. The pieces have butt line ends, so no darker dots show where two pieces meet.
- `syncTrail` is gone; its job is now part of `ChunkedTrail`.

## Measurements

12 circling vehicles with 1200-point trails, 4 Hz, CPU profile over 15 s:

| | Leaflet self time | canvas path calls | script ms per s |
|---|---|---|---|
| before | 202 ms | 22 ms | 94 |
| after | 50 ms | 37 ms | 81 |

Numbers: https://raw.githubusercontent.com/uavmatrix/mavcraft/@SHA@/docs/perf-shots/trail-chunks/numbers.md

| before | after |
|---|---|
| ![before](https://raw.githubusercontent.com/uavmatrix/mavcraft/@SHA@/docs/perf-shots/trail-chunks/before.png) | ![after](https://raw.githubusercontent.com/uavmatrix/mavcraft/@SHA@/docs/perf-shots/trail-chunks/after.png) |

The measurement files were added in one commit and removed in the next.

## Checks

- `npm run typecheck`, `vitest src/lib/trailLine.test.ts` (pieces join without gaps, only the last piece redraws, trims rebuild and drop the old pieces)
