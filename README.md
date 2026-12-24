<div align="center">

<img src="app/branding/logo-mark.svg" width="112" alt="MavCraft GCS logo" />

<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="app/branding/wordmark-dark.png" />
    <img src="app/branding/wordmark-light.png" height="64" alt="MavCraft GCS" />
  </picture>
</h1>

**A fast, modern, open-source ground control station for ArduPilot and PX4, that also sets up and monitors INAV and Betaflight boards, with mission planning for INAV.**

A desktop alternative to Mission Planner and QGroundControl that runs natively on Windows, macOS and Linux, and as an app on Android phones and tablets.
Highly customizable, with tons of options: gadget layouts and groups in the Fly view and its windows, a HUD layout editor, appearance for every gadget, pop-out windows, custom action buttons and 36 languages.
Its main job is to make it easy for UAVcast users to link their drone over 4G/5G, and it flies any ArduPilot or PX4 drone too.

Rust core, Tauri shell, React interface.

[![CI](https://github.com/uavmatrix/mavcraft/actions/workflows/ci.yml/badge.svg)](https://github.com/uavmatrix/mavcraft/actions/workflows/ci.yml)
[![Latest release](https://img.shields.io/github/v/release/uavmatrix/mavcraft?include_prereleases&sort=semver&label=release&color=ff7a00)](https://github.com/uavmatrix/mavcraft/releases)
[![License: GPL v3](https://img.shields.io/badge/license-GPLv3-blue.svg)](LICENSE)
![Platforms](https://img.shields.io/badge/platforms-Windows%20%7C%20macOS%20%7C%20Linux%20%7C%20Android-555)
![Autopilots](https://img.shields.io/badge/autopilots-ArduPilot%20%7C%20PX4%20%7C%20INAV%20%7C%20Betaflight-555)

[Download](https://github.com/uavmatrix/mavcraft/releases/latest) ·
[Website](https://uavmatrix.com/mavcraft) ·
[Demo video](https://www.youtube.com/watch?v=WUrKrA7f_3A) ·
[Discussions](https://github.com/uavmatrix/mavcraft/discussions) ·
[Documentation](https://docs.uavmatrix.com) ·
[Report a bug](https://github.com/uavmatrix/mavcraft/issues/new?template=bug_report.yml) ·
[Request a feature](https://github.com/uavmatrix/mavcraft/issues/new?template=feature_request.yml) ·
[Contributing](CONTRIBUTING.md)

<img src="docs/screenshots/fly.jpg" alt="Fly view: four copters flying a mission over a mountain village, with the HUD over the main camera, the fleet panel, a second camera and an airspace label on the map" width="100%" />

</div>

> [!WARNING]
> **Alpha software. Use at your own risk.** MavCraft GCS is good for trying out and for bench and simulator work. It is not yet ready for flying real aircraft.

## Try it without a drone

Click **Demo** in the top bar. Four simulated copters connect and fly a mission on their own, with a demo camera feed and ADS-B traffic. Change a mode, arm or upload a mission to take one over.

Or point it at [ArduPilot SITL](https://ardupilot.org/dev/docs/sitl-simulator-software-in-the-loop.html) or [PX4 SITL](https://docs.px4.io/main/en/simulation/): open **Connections** and add a link of type **UDP** with port `14550`, or **TCP** with host `127.0.0.1` and port `5760`.

## Why MavCraft?

MavCraft was made to make it easy for UAVcast users to link their drone. Paste the drone's Connect ID under **Connections** (on a phone or tablet, scan the QR code on the drone's Remote Access page). The drone then connects over 4G/5G or any other network, with no port forwarding or VPN. The drone's owner approves the request in UAVcast, under Ground Control Stations › Direct link, by typing the approval code that MavCraft shows, and can block a computer there at any time. Telemetry and video then start on their own, and several drones can be linked at once.

Any ArduPilot or PX4 drone works without UAVcast too. Beyond the link, MavCraft offers:

- **One app for ArduPilot and PX4**, aiming at full Mission Planner depth: setup, calibration, tuning, parameters, logs and tools, not just flying.
- **Native on all three desktops.** No Mono, no Wine, one universal macOS app for Apple silicon and Intel.
- **Built for many vehicles.** Fly a fleet with group commands, formation flight, per-vehicle safety checks and a preview before anything is sent.
- **Video first.** Several streams at once over RTSP, RTP/UDP or MPEG-TS (six in the main window by default, more in pop-out windows), with a stats overlay, tap-to-aim gimbal control, object tracking (draw a box on the video) and finding any spot in the video on the map.
- **Customizable.** Arrange gadgets in groups in the Fly view and its pop-out windows, including round cockpit instruments (attitude, airspeed, altimeter, vertical speed, turn coordinator, compass/HSI, clock, battery, RPM, G-meter and more), edit the HUD layout, style every gadget's appearance, pop out maps and video, and build your own action buttons.
- **Fast.** The MAVLink link, logging and video run in Rust, so the UI stays smooth with heavy telemetry.
- **Free and open source** under GPLv3, with no account needed.

Mission Planner and QGroundControl are mature and battle-tested; MavCraft is alpha. If you fly real aircraft today, keep using them as your main GCS, and try MavCraft on the bench, in SITL and alongside them. Feedback on what is missing is the most useful thing you can give us.

## Top 10 features

| Area | What you get |
| --- | --- |
| **Fly** | HUD, 2D or 3D map, telemetry gadgets and several video streams at once, over RTSP, RTP/UDP or MPEG-TS |
| **Plan** | Waypoint missions, survey grids and corridors, geofences, rally points, landing patterns, KML/SHP and QGC `.plan` import, terrain profile and mission time/battery estimates |
| **Setup** | Frame, radio, accelerometer, compass and ESC calibration, flight modes, failsafes, tuning, firmware install and a searchable parameter tree with docs, for ArduPilot and PX4. For INAV and Betaflight: modes, ports, receiver, PIDs and rates, frame, motor test, calibration and DFU flashing, plus servos and OSD on INAV |
| **Logs** | Automatic `.tlog` logging and replay with synced video, `.bin` and `.ulg` log review with graphs, and CSV, KML and GPX export |
| **Maps** | Several providers, a dark map, elevation, and offline tile sets |
| **Traffic** | ADS-B from the vehicle or an SBS server, with proximity warnings |
| **Joystick** | Gamepads and joysticks mapped like a transmitter, plus on-screen sticks |
| **UAVcast direct link** | Reach a drone running UAVcast-Pro over 4G/5G by its Connect ID, with no port forwarding or VPN; telemetry, cameras and the UAVcast dashboard |
| **Fleet** | Several vehicles at once, with group commands and a preview before anything is sent |
| **Safety** | Commands are picked per vehicle type, confirmations while armed, and link-loss handling |
| **+ many more** | RTK corrections (NTRIP), Lua scripts, Remote ID, terrain following, OSD editor, DroneCAN, SiK radio setup, traditional helicopters, harmonic notch setup, follow-me, MAVLink inspector, link signing, warning rules, offline maps, a built-in ArduPilot simulator, an opt-in AI assistant that uses your own API key, and 36 languages |

<table>
  <tr>
    <td width="50%"><img src="docs/screenshots/instruments-plane.jpg" alt="Popped-out map window with a plane and round cockpit instruments: a six-pack group (airspeed, attitude, altimeter, turn coordinator, HSI, vertical speed) and angle of attack, G-meter and fuel gauges" /></td>
    <td width="50%"><img src="docs/screenshots/instruments-copter.jpg" alt="Popped-out map window with a copter, an attitude indicator, compass and clock on mounting plates, and battery, throttle and rotor RPM gauges" /></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/screenshots/plan.jpg" alt="Plan view with a terrain profile, legs below clearance and an airspace check on the mission" /></td>
    <td width="50%"><img src="docs/screenshots/map-3d.jpg" alt="3D map with terrain, the mission in the air and a gimbal camera window" /></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/screenshots/camera.jpg" alt="HUD over the live camera, with the map in the corner and a second camera" /></td>
    <td width="50%"><img src="docs/screenshots/share.jpg" alt="Read-only share link in a browser: live map, every vehicle, HUD and camera" /></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/screenshots/gadgets.jpg" alt="Fly view gadgets: speed gauge, smart battery card and a live graph" /></td>
    <td width="50%"><img src="docs/screenshots/simulator.jpg" alt="Built-in ArduPilot simulator: pick a frame, set home on the map and start a swarm" /></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/screenshots/setup.jpg" alt="Accelerometer calibration in Setup" /></td>
    <td width="50%"><img src="docs/screenshots/params.jpg" alt="Parameter list with groups, docs, defaults and units" /></td>
  </tr>
</table>

## Install

| Platform | Download |
| --- | --- |
| Windows 10 and 11 (x64) | `.exe` installer from [Releases](https://github.com/uavmatrix/mavcraft/releases/latest) |
| Windows 11 on ARM (arm64) | `_arm64-setup.exe` installer from [Releases](https://github.com/uavmatrix/mavcraft/releases/latest) |
| macOS (Apple silicon and Intel, one universal app) | `.dmg` from [Releases](https://github.com/uavmatrix/mavcraft/releases/latest) |
| Linux (x64) | `.AppImage` or `.deb` from [Releases](https://github.com/uavmatrix/mavcraft/releases/latest) |
| Linux (arm64, e.g. Raspberry Pi 5) | `_aarch64.AppImage` or `_arm64.deb` from [Releases](https://github.com/uavmatrix/mavcraft/releases/latest) |
| Android (phones and tablets) | `.apk` from the [MavCraft page on the UAVmatrix Store](https://uavmatrix.com/mavcraft) |

Installed desktop apps update themselves from the [UAVmatrix Store](https://uavmatrix.com/products). Update notices are quiet, and an update never installs while a vehicle is armed.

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
- **Tested against real autopilots.** Before every release, integration tests fly real ArduPilot SITL builds (Copter, Plane, QuadPlane, Rover, Sub and helicopter) and PX4 SITL, and check that each control does what it says. INAV and Betaflight SITL tests cover the MSP link, the setup pages and INAV missions. All of this runs alongside the built-in simulator and unit tests.
- **Strict CI.** Formatting, Clippy with no warnings, type checks and licence checks gate every merge.

If you spot something that looks wrong, it may well be. Please [tell us](https://github.com/uavmatrix/mavcraft/issues/new?template=bug_report.yml).

## Help MavCraft grow

If MavCraft is useful to you, or you want it to be, the easiest ways to help are:

- **Star the repo** so other pilots can find it.
- **Tell us what you fly** with a [hardware report](https://github.com/uavmatrix/mavcraft/issues/new?template=hardware_report.yml), or what is missing compared to your current GCS in [Discussions](https://github.com/uavmatrix/mavcraft/discussions).
- **Share it** on your club's forum or Discord.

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
