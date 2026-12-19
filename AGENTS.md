# AGENTS.md

Guide for contributors and coding agents working on MavCraft GCS: a ground control station for ArduPilot and PX4, with a Rust core, a Tauri 2 shell and a React UI. GPLv3 or later. Alpha: not yet for flying real aircraft.

Write clean-room code. Don't copy code from Mission Planner, QGroundControl or other ground control stations.

## Layout

| Path | What it is |
| --- | --- |
| `crates/mavcraft-core` | MAVLink link, vehicle state, autopilot profiles, parameters, missions, calibration, logging and replay. No UI code. `msp/` bridges INAV and Betaflight boards (MSP) to MAVLink inside the core. |
| `crates/mavcraft-sim` | Simulated ArduCopter and PX4 vehicles for Demo mode and tests. Not a flight dynamics model. |
| `crates/mavcraft-video` | Video sources (RTSP, RTP/UDP) as encoded frames for WebCodecs; recording; the HUD output (RTSP server, RTP/UDP sender). |
| `crates/mavcraft-firmware` | Firmware manifests and images (.apj, .px4), flashing over USB bootloaders; ArduPilot and PX4 SITL downloads and launching for the Simulator drawer (`sitl.rs`, `px4_sitl.rs`; PX4 on Windows runs in WSL through the `mavcraft-px4-sitl` runner). |
| `crates/mavcraft-joystick` | Joystick input (gilrs; on Windows XInput and raw HID, which need no focus), profiles, RC override and MANUAL_CONTROL. Needs `libudev-dev` on Linux. |
| `crates/mavcraft-tiles` | Map tile cache, offline sets and elevation (SQLite). |
| `crates/mavcraft-agent` | Agent control: typed intents, the command gate, supervisor and audit log; `pilots.rs` gives each flying plugin its own agent with the pilot's per-drone grants and limits. |
| `crates/mavcraft-plugins` | Plugins: `plugin.toml` manifests and permissions, the signed registry index, `.mcplugin` packages, what is installed; the `mavcraft-plugin` CLI (check, pack, sign). |
| `plugins/` | Example plugins. `plugins/example-line-sensor` is an example driver (Rust to WebAssembly); `plugins/example-native-hello` an example full-access program; `plugins/example-orbit` an example flying plugin. The Agent MCP (MCP server over HTTP and stdio for outside AI agents) is a full-access plugin in the `uavmatrix/mavcraft-plugins` registry, built on the host API only. |
| `packages/plugin-sdk` | The SDK every UI plugin gets at `_sdk/mavcraft.js` (MIT). See `docs/plugins.md`. |
| `app/src-tauri` | Tauri shell and commands. Crate `mavcraft`, lib `mavcraft_lib`. |
| `app/src` | UI: `views/` (Fly, Plan, Setup, Params, Tools), `components/` (drawers, HUD, map layers), `lib/` (state and logic, with tests). |
| `scripts/` | Branding, licence check and third-party notices, OG image, Store update upload. |
| `branding.toml` | The only place the display name lives. |

MAVLink and vehicle logic belong in `mavcraft-core`. Keep Tauri commands thin and UI components free of protocol logic.

Plugins: a UI plugin runs in an `<iframe sandbox="allow-scripts">` from the `mcplugin://` scheme (`app/src-tauri/src/plugins.rs`, strict CSP) and reaches MavCraft only through the broker in `app/src/lib/pluginHost.ts`, which checks every call against the permissions the pilot agreed to. Never give plugin code the Tauri API or a same-origin frame. Flight commands from a plugin go through `mavcraft-agent`'s gate, never straight to the vehicle. A driver plugin's WebAssembly runs in `mavcraft_plugins::driver` (wasmi, fuel and memory limits) on the one port the pilot assigns (`app/src-tauri/src/plugin_drivers.rs`); never give it more host functions than the four in that module (no MAVLink, vehicle, files or other sockets). A full-access plugin (`kind = "native"` with `[native] program`, permission `system.full`) is its own program, started and stopped by `app/src-tauri/src/plugin_native.rs` (process group / job object) and served the host API over stdin/stdout (`mavcraft_plugins::native_api`, newline-delimited JSON-RPC); its host API calls are checked against the pilot's agreement on every call and its flight commands go only through `plugin_flight` (the gate). The host API is versioned: `native_api::API` (the manifest's `api`) and `native_api::REVISION` for additions within it; add a method to `native_api` (constant, `ALL`, `permission_for`, the doc table in `docs/plugins.md`) and to `plugin_native.rs`, and bump `REVISION`, never change what an existing one does. `[[settings]]` in plugin.toml (`mavcraft_plugins::settings`) are drawn on the plugin's page and checked in Rust; never treat a setting as a secret. It never starts in safe start, and an unverified one never while a real drone is connected. Community plugins and the registry live in the public `uavmatrix/mavcraft-plugins` repo.

## Build and check

Needs Rust 1.85+, Node 22, and on Linux:

```sh
sudo apt-get install -y libwebkit2gtk-4.1-dev libappindicator3-dev librsvg2-dev patchelf libudev-dev libgtk-3-dev pkg-config
```

```sh
cd app && npm ci
npm run tauri dev                  # hot reload
npm run tauri dev -- -- --demo     # with a simulated ArduCopter
```

Before pushing, run what CI runs (`.github/workflows/ci.yml`):

```sh
cargo fmt --all --check
cargo clippy -p mavcraft-core -p mavcraft-sim -p mavcraft-video -p mavcraft-firmware -p mavcraft-tiles -p mavcraft-joystick -p mavcraft-agent -p mavcraft-plugins --all-targets -- -D warnings
cargo test -p mavcraft-core -p mavcraft-sim -p mavcraft-video -p mavcraft-firmware -p mavcraft-tiles -p mavcraft-joystick -p mavcraft-agent -p mavcraft-plugins
mkdir -p app/dist && cargo clippy -p mavcraft -- -D warnings
node scripts/third-party-notices.mjs --check
cd app && npm run branding && npm run typecheck && npm test
node scripts/check-branding.mjs
```

## Safety

- Never guess what a command means on a vehicle. Mode numbers, aux functions and motor numbers differ per vehicle type (Copter RTL is 6, which is FBWB on a plane). Take every command from `autopilot::Kind` in `mavcraft-core` (firmware, class from the HEARTBEAT, VTOL from `Q_ENABLE`). Unknown vehicles get disarm only. The UI shows and previews the core's `Commands`/`Profile`, never its own copy. `crates/mavcraft-core/tests/vehicle_types.rs` checks the numbers for every vehicle type.
- Setup, Parameters and Tools act on the active vehicle, named by the selector bar (`components/SetupVehicleBar.tsx`). A Tauri command that changes the vehicle from there takes `expect: Option<u8>` and runs on `gcs.for_vehicle(expect)` (`blocking_for`); list it in `app/src/lib/boundCommands.ts`, which adds the shown drone's id to the call (a test checks both lists match). The core refuses a bound handle's message for any other drone (`crates/mavcraft-core/src/gcs/vehicle_lock.rs`). Calibrations and motor tests start with `beginOnVehicle()` (`app/src/lib/setupVehicle.ts`): it names the drone when two or more are connected and holds it, so the active vehicle can't switch until they end.
- UI code sends vehicle commands through `guard()` in `app/src/lib/safety.ts`, which asks for confirmation while armed. Leaving a link uses `guardLinkChange()`.
- Parameters: ArduPilot 4.7 renamed many parameters and moved them to SI units (`RTL_ALT` cm → `RTL_ALT_M` m, `SRn_*` → `MAVn+1_*`, `ARMING_CHECK` → `ARMING_SKIPCHK` with inverted bits). Ask by either name and get that name's unit: `Gcs::param`/`set_param` and `ParamStore::value` in the core, `useParam`/`paramValue` in the UI. Don't branch on the ArduPilot version at call sites; add a missing rename to `crates/mavcraft-core/src/ardupilot_renames.json`.
- ACFLY flight controllers say PX4 in their HEARTBEAT but have their own parameters and position sub modes. The core tells them apart (`autopilot::Flavor`, from their STATUSTEXT or parameters) and gives them their own mode table. ACFLY checks nothing when a parameter is written and echoes whatever was sent, so `set_param` checks ACFLY writes against `crates/mavcraft-core/src/acfly.rs` and reads the value back. Its pages are in `app/src/views/setup/acfly/`.
- Long-lived threads the UI depends on run under `diag::supervised` (`app/src-tauri/src/diag.rs`), which restarts them after a panic.

## UI conventions

- **Strings:** every user-visible string goes through i18next. Base strings are in `app/src/locales/en.json`; settings areas have their own file, `locales/<lang>/<area>.json`, reached as `t("<area>.<key>")`. 26 languages ship (list in `app/src/lib/language.ts`). Add every new key to all of them, translated, in the same PR: `app/src/locales/locales.test.ts` fails UI checks when a language lacks a key English has (plural keys need that language's own plural forms, for example `_few` and `_many` in Polish), has a duplicate key or uses a placeholder English doesn't.
- **Settings:** a new settings area gets its own persisted store with `definePrefs(key, defaults)` from `app/src/lib/prefs.ts` (localStorage key `mavcraft.<key>`).
- **Drawers:** settings open in edge drawers, within three clicks. App drawers (`link`, `logs`, `app`, `help`) sit on the left rail, vehicle drawers on the right (`APP_DRAWERS` in `app/src/lib/store.ts`).
- **Layout restore:** the view, open drawers and popped-out windows are restored on start by `app/src/lib/layout.ts`. Add a new view or drawer there too.
- **Look:** data-dense, UAVmatrix orange on neutral greys. Avoid per-frame allocations and needless re-renders in the HUD, map and telemetry paths.

## Branding

The display name, short name, tagline, company and help links live in `branding.toml`. `npm run branding` writes them into `tauri.conf.json` and `app/src/branding.json` (`npm run dev` and `npm run build` do it for you). `scripts/check-branding.mjs` fails if the display name appears in any other tracked file except Markdown.

Crate and package names (`mavcraft`, `mavcraft-*`) and the app identifier `com.uavmatrix.oxide` are separate from the display name. The app was called Oxide until December 2026; the identifier kept that name on purpose, because installed apps update and keep their settings only while it stays the same. Don't change it. Other deliberate leftovers of the old name: the NTRIP keychain service (`app/src-tauri/src/rtk.rs`), the `oxide.*` settings migration (`app/src/lib/renameMigration.ts`), `oxide-tiles` packs on import, and the Windows installer hook that removes an old "Oxide GCS" install (`app/src-tauri/installer/hooks.nsh`).

## Tests

- Add a test for behaviour you change in `mavcraft-core`, and for logic in `app/src/lib` (Vitest, `*.test.ts` next to the file).
- Prefer `mavcraft-sim` over real hardware for anything CI can cover.
- `sitl.yml` ("All SITL") flies real ArduPilot SITL (Copter, Plane, QuadPlane, Rover, Sub, AntennaTracker) and checks that each control changes the vehicle the way the button says: modes, arm/disarm, takeoff, mission, Return, Land, servo, relay, aux functions, motor test, the joystick, the ADS-B transponder, message signing, the MAVLink inspector, CoT to TAK, the vehicle's log list and download, proximity avoidance, the battery panel (two batteries, cells, time left) and the battery monitor page's calibration maths (a third monitor scaled and offset live), follow-me, swarm flight (four copters: spaced takeoff, two formations at once; four planes in a column formation), one plan sent to three copters on offset routes, the antenna tracker, traditional helicopter setup and flight (rotor run-up through the motor interlock, takeoff, Fly to, Return), a copter flown over the UAVcast direct link, the user's warning rules on a recorded survey flight (`app/src/lib/warnRules.sitl.test.ts`), Plane/QuadPlane landing patterns, the plane setup wizard's steps (VTOL on, loop rate, lift motors, Quicktune, servo travel, tilt / tailsitter; `app/src/lib/planeWizard.sitl.test.ts`) and the wind estimate (Plane and Copter), the Simulator drawer's failure and wind injection (GPS, battery, RC, motor, wind; only SIM_ parameters, only on a simulator's own link; `tests/ardupilot_sitl_faults.rs`) and the ArduSub controls (lights, gain, camera tilt, depth hold steps, leak alarm) the parachute (refused on the ground, ground test on a servo and a relay, release in flight) and package delivery (gripper and winch commands, a Plan delivery mission with payload place, gripper, winch and servo drops checked where and when each releases and each still found as one delivery after reading it back and through .plan and .waypoints files (`app/src/lib/delivery.sitl.test.ts`), Abort drop winding the line in). It is run by hand before each release (Actions › All SITL › Run workflow, on any branch or tag), not on every PR: all jobs run in parallel and the SITL summary job lists the results. A maintainer runs it on one PR (forks too) by adding the `run-sitl` label; remove and re-add it to run again after new commits. When you change behaviour that reaches the vehicle, ask for the `run-sitl` label (or run it on your branch) before merging. When you add a control that reaches the vehicle, add its check there, asserting what the vehicle reports back (HEARTBEAT, SERVO_OUTPUT_RAW and so on). Locally: set `ARDUPILOT_SITL` (and `ARDUPILOT_PARAMS`) and run `cargo test -p mavcraft-core --test ardupilot_sitl --test ardupilot_sitl_controls` and `cargo test -p mavcraft-joystick --test ardupilot_sitl`; for `ardupilot_sitl_vehicles` set `ARDUPILOT_SITL_PLANE`, `ARDUPILOT_SITL_ROVER` and `ARDUPILOT_DEFAULTS`; `ardupilot_sitl_landing` and `ardupilot_sitl_plane_wizard` need `ARDUPILOT_SITL_PLANE` and `ARDUPILOT_DEFAULTS`; `ardupilot_sitl_plane_takeoff` (fixed-wing Takeoff through TAKEOFF mode, button and fleet) and `ardupilot_sitl_plane_formation` (four planes in formation) need only `ARDUPILOT_SITL_PLANE`; for `ardupilot_sitl_follow` also set `ARDUPILOT_SITL_TRACKER` (`ardupilot_sitl_formation` and `ardupilot_sitl_fleet_mission` need only `ARDUPILOT_SITL`). `ardupilot_sitl_frames` (hexa, octa, Y6, tri, octaquad and deca copters; Rover, skid-steer Rover, motorboat and sailboat missions) needs `ARDUPILOT_SITL`, `ARDUPILOT_SITL_ROVER` and `ARDUPILOT_DEFAULTS` with all of ArduPilot's `default_params`; run it with `--test-threads 1`. For `ardupilot_sitl_heli` set `ARDUPILOT_SITL_HELI` (an `arducopter-heli` build, `./waf heli`) and `ARDUPILOT_HELI_PARAMS` (copter-heli.parm). For `ardupilot_sitl_sub` set `ARDUPILOT_SITL_SUB` (an `ardusub` build, `./waf sub`) and `ARDUPILOT_SUB_PARAMS` (sub.parm). `ardupilot_sitl_heli_flight` needs the same two. `ardupilot_sitl_uavlink` (built with `--features uavmatrix`) needs only `ARDUPILOT_SITL`. Without them the tests skip.
- The `video` job in `sitl.yml` streams ffmpeg test sources (H.264 and H.265 over RTP, H.264 in MPEG-TS over UDP, H.264 with Opus sound on the port + 2) into the video pipeline and checks codec, size, key frames, frame count and timestamps, and that the sound comes through. Locally: `MAVCRAFT_FFMPEG=1 cargo test -p mavcraft-video --test ffmpeg_sources -- --test-threads 1` (needs `ffmpeg` on PATH).
- The `px4-sih` job in `sitl.yml` runs `tests/px4_sitl_events.rs` against PX4 SITL with the SIH simulator (PX4 built once per tag and cached): events metadata over MAVFTP and the health and arming checks; and `tests/px4_sitl_flight.rs`, which flies a SIH quad, plane and standard VTOL (modes, parameters, mission, Pause/Continue, Orbit, Return, Land, log download). Locally: set `PX4_SITL` to a PX4 `build/px4_sitl_default` directory.
- `px4-sitl.yml` builds the PX4 SITL archives the Simulator drawer downloads (PX4 publishes none; `scripts/px4-sitl-bundle.sh`, with fixes from PX4's main branch in `scripts/px4-sitl-patches/<version>/`) on Linux and macOS, starts each one, and on `main` attaches them to the `px4-sitl-<version>` pre-release. Bumping `px4_sitl::VERSION` needs a new run; check each SIH frame still flies a mission from Plan › Fly in simulator.
- The `msp` job in `sitl.yml` runs `tests/msp_sitl.rs` against INAV and Betaflight SITL (each built once per tag and cached): it fakes their simulators (X-Plane data-refs for INAV, Gazebo FDM packets for Betaflight), sets up switches over MSP, flips them and checks what MavCraft shows (position, attitude, battery, modes, arming, home); on INAV it also writes and reads a waypoint mission through the plan and checks each waypoint on the board over MSP; on both it adds a mode range from Setup › Modes, checks the mode follows its switch, clears it and saves, and sets up a serial port from Setup › Ports (INAV: functions per port, its sharing rules refused before writing; Betaflight: the port setting per feature) and saves, and sets up the receiver from Setup › Radio (settings by name with their ranges, the channel map, Betaflight's receiver type from its feature bits), checks each on the board and restores it, and sets PIDs and rates from Setup › Tuning in the active profile, switches profiles (Betaflight's PID and rate profiles apart) and refuses a write once the board is on another profile than the page read, runs the motor test (one motor follows MSP_SET_MOTOR, the bridge stops it when the test isn't renewed), and sets the mixer from Setup › Frame (INAV: a rule table checked slot by slot on the board, bad tables refused before writing; Betaflight: the mixer type and reversed motors) and restores it, and on INAV sets up a servo from Setup › Servos (reversed, its mixer rule halved; the servo output follows its RC channel the new way, bad settings and rules and a stale mixer profile refused before writing) and restores it, and moves an OSD item in one layout from Setup › OSD with the video system (checked on the board; unknown layouts, items and position bits refused before writing) and restores it, and calibrates the compass from Setup › Compass (a simulated field turning around an offset; the board's new offsets match it) and checks how the board takes accelerometer readings (INAV's SITL collects none); on Betaflight it takes the level reading from Setup › Accelerometer (the offsets match a tilt fed to the simulator) and starts a compass calibration that ends unsaved when the aircraft isn't turned; finally, on both, it reads the board's target and version for Tools › Firmware and restarts the board into its bootloader over MSP (the SITL exits, as it has no bootloader). Locally: set `INAV_SITL` (`cmake -DSITL=ON` build) and/or `BETAFLIGHT_SITL` (`make TARGET=SITL`).
- The `app-smoke` job in `sitl.yml` runs the real app (WebDriver, Xvfb) against SITL Copter, Plane and Rover with `app/e2e/smoke.py`: it opens every view, Setup page, Tools page and drawer and fails on a crash, NaN, undefined or a raw i18n key; on Copter it also writes a parameter in the Params view, arms, takes off, changes altitude, writes and reads a mission, flies it with Pause and Continue in the flight controls and returns. Locally: run vite on :1420, `tauri-driver`, then `python3 app/e2e/smoke.py --name copter --kind copter --url tcp:127.0.0.1:5760 --app target/debug/mavcraft --out /tmp/smoke --fly`.
- `app/src/lib/guardCoverage.test.ts` fails when a UI path arms, changes mode, takes off or starts a mission without `guard()` or a confirm control.
- Required checks on `main`: Rust core tests and UI checks. Merge only when they are green. Before a release, run All SITL (`sitl.yml`) on the release commit and release only when it is all green.

## Pull requests

- Small and focused. Titles are conventional commits in the imperative (`feat: ...`, `fix: ...`, `chore: ...`); they become the release notes and set the release-note section.
- No AI attribution lines, `Co-Authored-By` trailers or "generated with" links in commits, PRs, comments or docs.
- No personal data (names, emails, local paths) or credentials in code, docs or fixtures.
- New Rust and npm dependencies must have a GPLv3-compatible licence (`scripts/third-party-notices.mjs --check`).

## Workflows and releases

- Workflows default to a read-only token and widen it per job. Workflows with secrets (`release.yml`) never run on `pull_request`, and nothing uses `pull_request_target` with a checkout of PR code.
- `build.yml`: unsigned installers for Windows, macOS and Linux, run by hand, kept 3 days.
- Releases: Release Drafter keeps a draft release up to date from merged PRs (label `bump:minor` or `bump:major` for a bigger bump). Publishing it runs `release.yml`, which sets the version from the tag, builds signed installers for all three platforms, attaches them to the release and uploads updates to the UAVmatrix Store. Tags like `v0.3.0-beta.1`, or a pre-release, go to the beta channel.
- Store uploads (`scripts/publish-update.sh`) send files over 16 MB in parts, because Cloudflare in front of the Store times out (524) or refuses one request of ~100 MB. If a release attached its installers but its Store upload failed, run `store-upload.yml` (Actions › Store upload from a release) with the tag and platform; it sends that release's files with main's script and publishes the platform, without rebuilding or touching the tag.
- Never commit private keys. Secrets are listed at the top of `release.yml`.
