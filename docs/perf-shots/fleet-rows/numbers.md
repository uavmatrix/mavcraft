# Fleet panel: React renders per fleet update

Browser preview (vite), 12 vehicles in the fleet card, 40 fleet updates at 4 Hz (10 s).
Renders counted per component with a React DevTools hook (fibers that did work in a commit).

| | VehicleRow (+Battery, HealthDot, FollowBadge each) | ActionButton | GroupBar, GroundRows, NewVehicles, FormationBars, HoldToStop |
|---|---|---|---|
| before, hovering fleet | 480 | 240 | 40 each |
| after, hovering fleet  | 0   | 0   | 0 |
| before, turning/flying away (heading +0.3°/update) | 480 | 240 | 40 each |
| after, same                                         | 168 | 0   | 0 |

Rows still update when what they show changes (mode, height, distance, battery, armed, health, name, selection).
