<div align="center">

<img src="app/branding/logo-mark.svg" width="112" alt="MavCraft GCS logo" />

<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="app/branding/wordmark-dark.png" />
    <img src="app/branding/wordmark-light.png" height="64" alt="MavCraft GCS" />
  </picture>
</h1>

**A fast, modern ground control station for ArduPilot and PX4.**

Rust core, Tauri shell, React interface. Windows, macOS and Linux.

[![CI](https://github.com/uavmatrix/mavcraft/actions/workflows/ci.yml/badge.svg)](https://github.com/uavmatrix/mavcraft/actions/workflows/ci.yml)
[![Latest release](https://img.shields.io/github/v/release/uavmatrix/mavcraft?include_prereleases&sort=semver&label=release&color=ff7a00)](https://github.com/uavmatrix/mavcraft/releases)
[![License: GPL v3](https://img.shields.io/badge/license-GPLv3-blue.svg)](LICENSE)
![Platforms](https://img.shields.io/badge/platforms-Windows%20%7C%20macOS%20%7C%20Linux-555)
![Autopilots](https://img.shields.io/badge/autopilots-ArduPilot%20%7C%20PX4-555)

[Download](https://github.com/uavmatrix/mavcraft/releases/latest) ·
[Documentation](https://docs.uavmatrix.com) ·
[Report a bug](https://github.com/uavmatrix/mavcraft/issues/new?template=bug_report.yml) ·
[Request a feature](https://github.com/uavmatrix/mavcraft/issues/new?template=feature_request.yml) ·
[Contributing](CONTRIBUTING.md)

<img src="docs/screenshots/fly.jpg" alt="Fly view: four copters flying a mission over Oslo, with HUD, fleet panel, two camera streams and ADS-B traffic" width="100%" />

</div>

> [!WARNING]
> **Alpha software. Use at your own risk.** MavCraft GCS is good for trying out and for bench and simulator work. It is not yet ready for flying real aircraft.

## Try it without a drone

Click **Demo** in the top bar. Four simulated copters connect and fly a mission on their own, with a demo camera feed and ADS-B traffic. Change a mode, arm or upload a mission to take one over.

## Top 10 features

| Area | What you get |
| --- | --- |
| **Fly** | HUD, map, telemetry gadgets and up to three video streams at once, over RTSP or RTP/UDP |
| **Plan** | Plan, upload, download and save `.waypoints` missions, with a map right-click menu, measuring and fly-to |
| **Setup** | Frame, radio, accelerometer, compass and ESC calibration, flight modes, failsafes and firmware install, for ArduPilot and PX4 |
| **Parameters** | Searchable tree with descriptions, editing, and save to file |
| **Logs** | Automatic `.tlog` logging, replay with synced video, and CSV, KML and GPX export |
| **Maps** | Several providers, a dark map, elevation, and offline tile sets |
| **Traffic** | ADS-B from the vehicle or an SBS server, with proximity warnings |
| **Joystick** | Gamepads and joysticks mapped like a transmitter, plus on-screen sticks |
| **UAVcast direct link** | Reach a drone running UAVcast-Pro over 4G/5G by its Connect ID, with no port forwarding or VPN; telemetry, cameras and the UAVcast dashboard |
| **Fleet** | Several vehicles at once, with group commands and a preview before anything is sent |
| **Safety** | Commands are picked per vehicle type, confirmations while armed, and link-loss handling |
| **+ many more** | Preflight checklists, firmware install, MAVLink inspector, link signing, servo and relay outputs, Mission Planner style settings, ten languages, and more |

<table>
  <tr>
    <td width="50%"><img src="docs/screenshots/plan.jpg" alt="Plan view with mission table" /></td>
    <td width="50%"><img src="docs/screenshots/adsb.jpg" alt="ADS-B traffic around the fleet" /></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/screenshots/camera.jpg" alt="Full-screen camera with the HUD, the map in the corner and a second camera" /></td>
    <td width="50%"><img src="docs/screenshots/setup.jpg" alt="Radio calibration in Setup" /></td>
  </tr>
</table>

## Install

| Platform | Download |
| --- | --- |
| Windows 10 and 11 (x64) | `.exe` installer from [Releases](https://github.com/uavmatrix/mavcraft/releases/latest) |
| macOS (Apple silicon and Intel, one universal app) | `.dmg` from [Releases](https://github.com/uavmatrix/mavcraft/releases/latest) |
| Linux (x64) | `.AppImage` or `.deb` from [Releases](https://github.com/uavmatrix/mavcraft/releases/latest) |

Installed apps update themselves from the [UAVmatrix Store](https://uavmatrix.com/products). Update notices are quiet, and an update never installs while a vehicle is armed.

Pre-releases (tags like `v0.3.0-beta.1`) go to the beta channel.

## Build from source

You need Rust stable (1.85 or newer) and Node.js 22. On Linux, install the GTK and WebKit development packages first:

```sh
sudo apt-get install -y libwebkit2gtk-4.1-dev libappindicator3-dev librsvg2-dev patchelf libudev-dev libgtk-3-dev pkg-config
```

Then:

```sh
cd app && npm ci
npm run tauri dev                  # run the app with hot reload
npm run tauri dev -- -- --demo     # start with a simulated vehicle
```

Run the tests and checks:

```sh
cargo fmt --all --check
cargo test -p mavcraft-core -p mavcraft-sim -p mavcraft-video -p mavcraft-firmware -p mavcraft-tiles -p mavcraft-joystick
cd app && npm run typecheck && npm test
```

## Repository layout

| Path | What it is |
| --- | --- |
| [`crates/mavcraft-core`](crates/mavcraft-core) | MAVLink link, vehicle state, parameters, missions, logging and replay |
| [`crates/mavcraft-sim`](crates/mavcraft-sim) | Simulated ArduCopter and PX4 vehicles for demos and tests |
| [`crates/mavcraft-video`](crates/mavcraft-video) | Video sources (RTSP, RTP/UDP) as encoded frames for WebCodecs |
| [`crates/mavcraft-firmware`](crates/mavcraft-firmware) | Firmware manifests and flashing over USB bootloaders |
| [`crates/mavcraft-joystick`](crates/mavcraft-joystick) | Joystick and gamepad input, profiles, RC override |
| [`crates/mavcraft-tiles`](crates/mavcraft-tiles) | Map tile cache, offline sets and elevation data |
| [`crates/uavmatrix-link`](crates/uavmatrix-link) | Ground side of the UAVcast direct link (iroh QUIC), MIT or Apache-2.0 |
| [`app/src-tauri`](app/src-tauri) | Tauri shell and commands |
| [`app/src`](app/src) | React and TypeScript UI |

[AGENTS.md](AGENTS.md) has the full developer guide: architecture rules, branding, i18n, safety rules and CI.

## Built with AI, flown with care

MavCraft GCS is built in close partnership with AI. Much of the code is written through AI pair programming, which lets a small team move at the pace of a much larger one, toward full Mission Planner parity on a modern stack.

AI writes, people decide. Every change is directed, reviewed and merged by a human maintainer, and the parts that matter most get the most scrutiny:

- **Safety rules live in one place.** Commands are chosen per vehicle type in the Rust core, with confirmations while armed, and the UI can't send its own.
- **Tested against real autopilots.** On every pull request, integration tests fly real ArduPilot SITL builds (Copter, Plane, QuadPlane and Rover) and check that each control does what it says, alongside the built-in simulator and unit tests.
- **Strict CI.** Formatting, Clippy with no warnings, type checks and licence checks gate every merge.

If you spot something that looks wrong, it may well be. Please [tell us](https://github.com/uavmatrix/mavcraft/issues/new?template=bug_report.yml).

## Contributing

Bug reports, ideas and pull requests are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md) first, and follow the [Code of Conduct](CODE_OF_CONDUCT.md).

- **Bugs:** [open a bug report](https://github.com/uavmatrix/mavcraft/issues/new?template=bug_report.yml). Paste **Help → Copy diagnostics** into it, and attach a support bundle if you can.
- **Ideas:** [request a feature](https://github.com/uavmatrix/mavcraft/issues/new?template=feature_request.yml).
- **Hardware:** tell us what works or doesn't with a [compatibility report](https://github.com/uavmatrix/mavcraft/issues/new?template=hardware_report.yml).
- **Security issues:** don't open an issue. See [SECURITY.md](SECURITY.md).

Translations are welcome too. UI strings live in [`app/src/locales`](app/src/locales).

## License

MavCraft GCS is free software, licensed under the [GNU General Public License v3.0 or later](LICENSE). Third-party licences are listed in `THIRD_PARTY_NOTICES.txt`, which ships with every installer.

Made by [UAVmatrix](https://uavmatrix.com).
