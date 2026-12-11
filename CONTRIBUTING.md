# Contributing to MavCraft GCS

Thanks for helping. MavCraft GCS is a ground control station: people use it to command aircraft, so we care a lot about correctness and safety. This guide keeps contributions easy to review.

## Ways to help

- **Report a bug** with the [bug report form](https://github.com/uavmatrix/mavcraft/issues/new?template=bug_report.yml). A support bundle (**Help → Save support bundle**) and a `.tlog` make most bugs quick to fix.
- **Suggest a feature** with the [feature request form](https://github.com/uavmatrix/mavcraft/issues/new?template=feature_request.yml).
- **Report hardware compatibility** (autopilot boards, radios, video sources, joysticks) with the [compatibility form](https://github.com/uavmatrix/mavcraft/issues/new?template=hardware_report.yml).
- **Translate** the UI. Strings live in `app/src/locales/`.
- **Send a pull request.** Issues labelled [`good first issue`](https://github.com/uavmatrix/mavcraft/labels/good%20first%20issue) are a good start.

Security problems go by email, not in issues. See [SECURITY.md](SECURITY.md).

## Before you start

For anything bigger than a small fix, open an issue first so we can agree on the approach. It saves you from writing code that can't be merged.

## Development setup

You need Rust stable (1.85 or newer) and Node.js 22. On Linux, also install the GTK and WebKit packages:

```sh
sudo apt-get install -y libwebkit2gtk-4.1-dev libappindicator3-dev librsvg2-dev patchelf libudev-dev libgtk-3-dev pkg-config
```

```sh
cd app && npm ci
npm run tauri dev                  # app with hot reload
npm run tauri dev -- -- --demo     # app with a simulated ArduCopter
```

No drone needed: the built-in simulator (`crates/mavcraft-sim`) and **Demo** mode cover most work.

## CI and testing

CI (`ci.yml`) runs on every pull request: formatting, Rust tests, Clippy, licence checks, UI typecheck and tests, and the branding check.

The ArduPilot and PX4 SITL tests are not run on pull requests: maintainers run them all at once (the All SITL workflow) before each release, and on a pull request that changes autopilot behaviour by adding the `run-sitl` label to it. For core changes that touch real autopilot behaviour, run them locally against a SITL build first:

```sh
ARDUPILOT_SITL=/path/to/arducopter cargo test -p mavcraft-core --test ardupilot_sitl --test ardupilot_sitl_controls
ARDUPILOT_SITL=/path/to/arducopter cargo test -p mavcraft-joystick --test ardupilot_sitl
ARDUPILOT_SITL_PLANE=/path/to/arduplane ARDUPILOT_SITL_ROVER=/path/to/ardurover \
  ARDUPILOT_DEFAULTS=/path/to/params cargo test -p mavcraft-core --test ardupilot_sitl_vehicles -- --test-threads 1
```

Without those variables the SITL tests skip.

## Checks to run before pushing

CI runs these on every pull request. Run them locally first:

```sh
cargo fmt --all --check
cargo clippy -p mavcraft-core -p mavcraft-sim -p mavcraft-video -p mavcraft-firmware -p mavcraft-tiles -p mavcraft-joystick --all-targets -- -D warnings
cargo test -p mavcraft-core -p mavcraft-sim -p mavcraft-video -p mavcraft-firmware -p mavcraft-tiles -p mavcraft-joystick
cd app && npm run typecheck && npm test
node scripts/check-branding.mjs
```

## Code guidelines

[AGENTS.md](AGENTS.md) is the full guide. The short version:

- **Where code goes.** MAVLink and vehicle logic belong in `mavcraft-core`, not in the UI or the Tauri layer. Keep Tauri commands thin.
- **Safety.** Never guess what a command means on a vehicle. Mode numbers, aux functions and motor numbers differ per vehicle type, so pick them from `autopilot::Kind`. New UI command paths go through `guard()` in `app/src/lib/safety.ts`. Nothing that arms or changes mode while armed may skip confirmation.
- **Performance.** Avoid per-frame allocations and needless re-renders in the HUD, map and telemetry paths.
- **Strings.** Every user-visible string goes in `app/src/locales/en.json` and is used through i18next. Don't hard-code text in components.
- **Branding.** The product's display name lives only in `branding.toml`.
- **Tests.** Add a test for behaviour you change in `mavcraft-core`, and for UI logic in `app/src/lib`.
- **Clean room.** Don't copy code from Mission Planner, QGroundControl or other ground control stations. Licences differ, and we want code we can stand behind.
- **Dependencies.** New Rust and npm dependencies must have a licence compatible with GPLv3. CI checks this (`scripts/third-party-notices.mjs`).

## Pull requests

- Keep each PR small and about one thing.
- Write the title as a [conventional commit](https://www.conventionalcommits.org/) in the imperative, for example `feat: add RTK inject over NTRIP` or `fix: keep map centred after reconnect`. Titles become the release notes.
- Explain what changed and how you tested it. Add a screenshot for UI changes.
- Don't commit personal data (names, emails, local paths) or credentials.
- Maintainers squash-merge, so the PR title becomes the commit message.

## Licence

MavCraft GCS is licensed under the GNU General Public License v3.0 or later. By contributing, you agree that your contribution is licensed under the same terms.
