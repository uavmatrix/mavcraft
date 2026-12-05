# AGENTS.md

Guide for contributors and coding agents working on Oxide GCS.

## What Oxide is

Oxide GCS is a ground control station for ArduPilot and PX4 vehicles, written in Rust with a Tauri 2 shell and a React UI. It is licensed under GPLv3 and is in early beta: fine for trying out, not yet for flying real aircraft.

The code is written clean-room. Do not copy code from Mission Planner, QGroundControl or other GCS projects. Reusing the UAVmatrix colour palette is fine.

## Workspace layout

| Path | What it is |
| --- | --- |
| `crates/oxide-core` | MAVLink link, vehicle state, parameters, missions, logging and replay. No UI code. |
| `crates/oxide-sim` | Simulated ArduCopter and PX4 vehicle for demos and tests. Not a flight dynamics model. |
| `crates/oxide-video` | Video sources (RTSP, RTP/UDP), delivered as encoded frames for WebCodecs. |
| `crates/oxide-firmware` | Firmware images (.apj, .px4), official manifests, and flashing over USB bootloaders. |
| `crates/oxide-joystick` | Joystick and gamepad input (gilrs), profiles, and RC override or MANUAL_CONTROL output. |
| `crates/oxide-tiles` | Map tile store: cache, offline tile sets and elevation data (SQLite). |
| `app/src-tauri` | Tauri shell and Tauri commands (crate `oxide`, lib `oxide_lib`). |
| `app/` | React + TypeScript UI (Vite, Tailwind, zustand, i18next). |
| `scripts/` | Branding, OG image and update publishing helpers. |
| `branding.toml` | The only place the product's display name lives. |

Rules that follow from this split: MAVLink and vehicle logic belong in `oxide-core`, not in the UI or the Tauri layer. Keep the Tauri commands thin.

## Build, run, test

Prerequisites: Rust stable (1.85 or newer), Node 22, and on Linux the GTK and WebKit dev packages needed by Tauri:

```sh
sudo apt-get install -y libwebkit2gtk-4.1-dev libappindicator3-dev librsvg2-dev patchelf libudev-dev libgtk-3-dev pkg-config
```

The Tauri crate needs GTK on Linux. The crates under `crates/` do not (oxide-joystick needs libudev-dev), so `cargo test -p oxide-core` works without it.

```sh
cd app && npm ci
npm run tauri dev                  # app with hot reload
npm run tauri dev -- -- --demo     # app with the simulated ArduCopter started
```

Tests and checks:

```sh
cargo fmt --all --check
cargo test -p oxide-core -p oxide-sim -p oxide-video -p oxide-firmware -p oxide-tiles -p oxide-joystick
cargo clippy -p oxide-core -p oxide-sim -p oxide-video -p oxide-firmware -p oxide-tiles -p oxide-joystick --all-targets -- -D warnings
cd app && npm run typecheck && npm test
node scripts/check-branding.mjs
```

CI enforces `cargo fmt --all --check` and `tsc --noEmit` (through `npm run typecheck`). Run them before you push. Run `cargo fmt --all` to fix formatting.

## Demo vehicle and simulator

- **Start demo** in the Connections drawer, or `--demo` on the command line, starts a simulated ArduCopter over UDP.
- **PX4 demo** (⌘K, "PX4 demo") starts a simulated PX4 quadcopter with PX4 modes, parameters and calibration flows.
- `oxide-sim` is used by the app and by tests in `oxide-core`. Prefer it over real hardware for anything that can be tested in CI.

## Branding

The display name, short name, tagline and company live in `branding.toml`. Do not hard-code the product name anywhere else. `scripts/check-branding.mjs` (run in CI) fails if the display name appears in other tracked files. Markdown files are allowed.

Run `npm run branding` (in `app/`) to write the branding into `tauri.conf.json` and the UI. `npm run dev` and `npm run build` do this automatically.

The package names, crate names and app identifier (`oxide`, `oxide-*`, `com.uavmatrix.oxide`) are separate from the display name. Changing the app identifier breaks updates for existing installs, so leave it alone.

## Internationalisation

All user-visible UI strings go in `app/src/locales/`. English (`en.json`) is the base locale. Simplified Chinese (`zh-Hans.json`) and Traditional Chinese (`zh-Hant.json`, Taiwan terms) are also shipped, each with settings-area files under `locales/<lang>/`. Add a new language by adding its file set and an entry in `app/src/lib/language.ts`. No string should be hard-coded in a component. Use the i18next keys.

## Design principles

- Elegant and data-dense, in UAVmatrix colours (orange primary on neutral greys).
- Settings reachable within three clicks, through right-edge drawers.
- Performance first. Avoid per-frame allocations and unnecessary re-renders in the HUD, map and telemetry paths.
- Aim for full Mission Planner and QGroundControl parity over time.
- Safety first for anything that sends commands. Never send an arm or a mode change while armed without confirmation. Handle link loss with a failsafe.
- Never guess what a command means on a vehicle. Mode numbers, aux functions and motor numbers differ per vehicle type (Copter RTL is 6, which is FBWB on a plane). Pick every command from `autopilot::Kind` (firmware, class from the autopilot's own HEARTBEAT, and VTOL from `Q_ENABLE`), per vehicle. Unknown or unsupported vehicles get nothing but disarm. The UI shows and previews from the core's `Commands`/`Profile`, never its own copy. `tests/vehicle_types.rs` checks the numbers sent for every vehicle type.

## Contribution rules

- Keep PRs small and focused. Use conventional commit style for titles (for example `feat: add ...`, `fix: ...`, `chore: ...`). PR titles become release notes, so write them as imperatives.
- Do not add AI attribution lines, `Co-Authored-By` trailers, or "generated with" links to commits, PRs, comments or docs.
- Do not add personal data (names, emails, local paths, credentials) to code, docs or fixtures.
- Add a test for behaviour you change in `oxide-core`, and for UI logic in `app/src/lib`.

## CI and cost

- CI runs on pushes to `main` and on pull requests (`.github/workflows/ci.yml`): Rust core tests, clippy, UI typecheck and tests, and the branding check.
- `sitl.yml` runs `crates/oxide-core/tests/ardupilot_sitl.rs` against real ArduCopter SITL by hand only (workflow_dispatch), never on PRs, pushes or a schedule, to save Actions minutes. Start it by hand before merging a risky core change. The SITL binary is built once per ArduPilot tag and cached. Locally: set `ARDUPILOT_SITL` (and optionally `ARDUPILOT_PARAMS`) and run `cargo test -p oxide-core --test ardupilot_sitl`; without them the test skips. `ardupilot_sitl_vehicles.rs` does the same for Plane, QuadPlane and Rover (`ARDUPILOT_SITL_PLANE`, `ARDUPILOT_SITL_ROVER`, `ARDUPILOT_DEFAULTS`).
- macOS and Windows runners are expensive. Keep path filters on jobs, and do not add new jobs casually.
- Installer builds (`build.yml`) are manual. Releases (`release.yml`) are built from a published GitHub Release, for Windows (NSIS), macOS (universal `.app` and `.dmg`) and Linux (AppImage and `.deb`).
- The repository is public. Workflows that use secrets (`release.yml`) must never run on `pull_request`, and no workflow may use `pull_request_target` with a checkout of PR code. Give every workflow a read-only `permissions` default and widen it per job only where needed.
- Keep CI artifact storage low: installers only, with short retention.

## Releases

1. Release Drafter keeps a draft GitHub Release up to date as PRs merge into `main`, sorted into sections by label (it labels PRs from their conventional-commit title). Label a PR `minor` or `major` for a bigger version bump.
2. Publish the draft under Releases. Use a tag like `v0.3.0-beta.1` or mark it as a pre-release for the beta channel.
3. `release.yml` sets the version from the tag, builds signed installers, attaches them to the release, and uploads the update files to the UAVmatrix Store.

The update signing key and secrets are described in `README.md`. Never commit private keys.
