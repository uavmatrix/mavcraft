# Status drawer: React renders while scrolling the value list

Browser preview (vite), Status drawer open with 65 telemetry rows + 400 raw MAVLink fields,
200 scroll steps of 12 px, one animation frame each. Renders counted per component with a
React DevTools hook (fibers that did work in a commit).

| | ValueRow renders | ValuesPane renders | value-cell ref detach/attach |
|---|---|---|---|
| before | 7508 | 200 | ~7500 (every visible row, every step) |
| after  | 99   | 200 | only rows scrolled into view |

Idle (no scrolling, 5 s): no change, the values are still painted straight to the DOM 4x/s.
Rows shown, values painted and window positions at 0 / 1103 px are identical before and after.
