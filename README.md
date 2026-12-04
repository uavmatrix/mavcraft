<div align="center">

<img src="app/branding/logo-mark.svg" width="120" alt="Oxide GCS logo" />

# Oxide GCS

**Oxide GCS, a fast, modern ground control station for ArduPilot and PX4.**

[Documentation](https://uavmatrix.com) · [Download](https://github.com/uavmatrix/oxide/releases) · [Bug Report](https://github.com/uavmatrix/oxide/issues/new?labels=bug) · [Feature Request](https://github.com/uavmatrix/oxide/issues/new?labels=enhancement)

</div>

> [!WARNING]
> **Beta release, use at your own risk.**

> **Early MVP.** Good for trying the app out. Not yet for flying real aircraft.

**Try it without a drone:** click **Demo** in the top bar. Four simulated copters connect and fly a mission on their own, with a demo camera and ADS-B traffic. Change a mode, arm or upload a mission to take one over.

## Features

- **Flight view:** HUD, map, video and telemetry gadgets, with up to three video streams at once
- **Missions:** plan, upload, download and save `.waypoints` files
- **Parameters:** searchable tree with descriptions, editing and save to file
- **Setup:** frame, radio, sensor and ESC calibration, failsafes, for ArduPilot and PX4
- **Logs:** automatic `.tlog` logging, replay with synced video, CSV, KML and GPX export
- **Maps:** several providers, dark map, elevation, and offline tile sets
- **Traffic:** ADS-B from the vehicle or an SBS server, with proximity warnings
- **Joystick:** gamepads and joysticks mapped like a transmitter, plus on-screen sticks
- **Preflight:** a checklist per vehicle type, with automatic checks that go green or red live
- **Fleet:** several vehicles at once, with group commands and a preview before sending
- **Fast:** a Rust core with a React interface, and every setting within three clicks

## Install

- **UAVmatrix Store:** installs and updates automatically
- **GitHub Releases:** [download the installer](https://github.com/uavmatrix/oxide/releases) for Windows, macOS or Linux

## Build from source

Requires Node.js and a Rust toolchain.

```sh
cd app && npm ci
npm run tauri dev          # run the app with hot reload
npm run tauri dev -- -- --demo   # start with a simulated vehicle
```

Run the tests:

```sh
cargo test -p oxide-core -p oxide-sim -p oxide-video -p oxide-firmware -p oxide-tiles -p oxide-joystick
npm run typecheck && npm test
```

## License

Oxide GCS is free software, licensed under the [GNU General Public License v3.0](LICENSE).
