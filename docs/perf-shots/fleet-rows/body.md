<!-- claude-projects-attribution: {"github_login":"sinamics"} -->
_Requested by **Bernt** · [project thread](https://claude.ai/code/project/chan_01FBm2vgzAVwxBE9uQbydQ7D?thread=cmsg_01FBm2vgzAVwxBE9uQbydQ7DM9RL5HMuo4Fdikq6LKzqVG)_

## Problem

The fleet list is a new array four times a second. The Fleet panel re-rendered every vehicle row (with its battery, health dot and follow badge), the command bar's seven buttons, Hold to stop, and the ground, new-vehicle and formation sections on every update, even when nothing they show had changed. With many drones this was the busiest part of the Fly view's React work.

## Fix

- `VehicleRow` is memoised. It re-renders only when what it shows changes, rounded the way the row shows it (`rowShows`: mode, height in whole metres, distance, heading to the degree, battery, armed, health and seconds lost, warning, active) or when its name, selection or switching state changes. The name is now passed in as a prop so a rename still shows.
- `useTargets` returns the same array until a vehicle comes or goes, so the command bar doesn't re-render on each update.
- The ground rows, new vehicles, formation bars and command bar are memoised; they read their own stores.

## Measurements

12 vehicles, 40 fleet updates at 4 Hz:

| | vehicle rows | command buttons | sections below the rows |
|---|---|---|---|
| before, hovering | 480 | 240 | 40 each |
| after, hovering | 0 | 0 | 0 |
| after, all turning 0.3° per update | 168 | 0 | 0 |

Checked in the browser: selecting a row, a mode/height/battery change and a rename all still show at once.

Numbers: https://raw.githubusercontent.com/uavmatrix/mavcraft/@SHA@/docs/perf-shots/fleet-rows/numbers.md

| before | after |
|---|---|
| ![before](https://raw.githubusercontent.com/uavmatrix/mavcraft/@SHA@/docs/perf-shots/fleet-rows/before.png) | ![after](https://raw.githubusercontent.com/uavmatrix/mavcraft/@SHA@/docs/perf-shots/fleet-rows/after.png) |

The measurement files were added in one commit and removed in the next.

## Checks

- `npm run typecheck`
