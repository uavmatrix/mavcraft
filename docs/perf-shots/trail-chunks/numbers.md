# Map trails drawn in pieces

Browser preview (headless Chromium), Fly map with 12 vehicles circling, each with a 1200-point
fleet trail (trimmed by 200 when full, like the app), one new point per vehicle at 4 Hz.
CPU profile over 15 s, self time.

| | Leaflet (project, clip/simplify, latLngToPoint) | canvas path calls | script ms/s |
|---|---|---|---|
| before | 202 ms | 22 ms | 94 |
| after  | 50 ms  | 37 ms | 81 |

The trails look the same (before.png / after.png).
