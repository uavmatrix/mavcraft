# Bug hunt 2026-12-16: non-quad vehicles (ArduPilot 4.6.2 SITL, real app over WebDriver)
Format: terse, for an agent picking this up.

## Tested OK
rover: mission write/read, AUTO, Pause/Continue, RTL, all pages sweep (smoke.py-style visit of every view/Setup/Tools/drawer)
sub (vectored, home alt 0!): arm, Depth hold via HUD bar, Dive card depth steps, leak banner (LEAK1_PIN 5/TYPE 1/LOGIC 0, reboot, SIM_PIN_MASK 32), Mute, Surface now, Setup>Sub button map, HUD depth
heli: page sweep clean
sailboat, motorboat: page sweep clean
quadplane tilt: sweep, VTOL Guided takeoff 10 m, Land->QLAND
tailsitter: sweep; NAV_TAKEOFF in GUIDED does not climb in SITL even from raw pymavlink -> ArduPlane/SITL, not app
balloon/rocket demo (core.startDemoFlight): phases, apogee, landing prediction

## Fixed (PRs)
496 Pause on finished mission (MISSION_STATE 5) offered Continue -> restarted from item 1 (+ rover SITL test)
498 "Mission complete, remove?" card on vehicle with no mission
500 SURFTRAK / MOTOR_DETECT mode labels + test: every core mode has a mode.* label
508 telemetry strip over sub HUD lights/modes/status cards (useBlocker)
514 closed, duplicate of #480 (MOUNT_STATUS request on AP 4.6)

## Found, not fixed (next)
- mode.* labels not vehicle-aware: sub top bar + confirm say "Alt hold", sub UI says "Depth hold"
- heli: mode list offers Throw/Flip/Sport (Throw refused on heli, Sport not built in 4.6)
- heli: no motor interlock control in app; "Arm and take off" can never work without RC (PreArm: Motor Interlock Enabled). Hide/explain for heli
- Vehicle drawer Setup shortcuts are static (CORE_SETUP_PAGES): heli shows Motor test/ESCs (unavailable), no Swash/Rotor/Tail; should filter by setupPageState
- rover drawer: Takeoff altitude row, "Land" button (= HOLD)
- balloon/rocket top bar shows "Unknown" mode chip
- telemetry strip overlaps HUD "Bat" text when HUD is main view
- leak toast covers sub mode bar
- vehicle kind swap on same sysid: old vehicle's messages ("Angle assist", from tailsitter) shown as "Copter 1"; Sub Dive gadget stays ("No sub connected")
- SITL only: rover/sub relative_alt ~= AMSL with home 584 m; sub baro nonsense unless home alt 0; sailboat "Field Elevation Set" spam

## Not tested yet
heli actual flight (needs RC8 interlock via RC override), skid-steer flight, motorboat/sailboat missions, sub joystick + lights buttons, sub 6dof flight, tailsitter forward flight/transition in AUTO, rover/boat Setup pages writes, Dive card on real depth changes over time
