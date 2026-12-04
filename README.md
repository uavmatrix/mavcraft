# Mavrix

Ground control station for ArduPilot and PX4, built with Tauri 2 (Rust core, React UI).
Licensed under GPLv3. The product name lives in `branding.toml` only.

> **Status: early MVP.** For trying the app and getting a feel for it, not for flying real aircraft yet.

## Install a build

Every push builds installers in GitHub Actions (workflow **Build installers**). Open the latest run and download the artifact for your OS:

| OS | Artifact | Notes |
| --- | --- | --- |
| Windows | `mavrix-windows-x64-*` (`.msi` or `-setup.exe`) | Unsigned: SmartScreen shows "More info → Run anyway". |
| macOS (Intel + Apple Silicon) | `mavrix-macos-universal-*` (`.dmg`) | Unsigned: after copying to Applications run `xattr -cr /Applications/Mavrix.app`, then open it. |
| Linux | `mavrix-linux-x64-*` (`.AppImage`, `.deb`, `.rpm`) | AppImage: `chmod +x` and run. Serial ports need your user in the `dialout` group. |

## Try it without a vehicle

Open the **Connections** drawer (right edge) and click **Start demo**, or start with `--demo`. A built-in simulated ArduCopter connects over UDP. You can arm, take off, change modes, plan and upload a mission, fly it in AUTO, and browse and edit about 340 parameters.

**PX4 demo** (next to it, or ⌘K "PX4 demo") starts the same simulator as a PX4 quadcopter: PX4 flight modes, about 2,500 PX4 parameters with descriptions, and the PX4 setup flows (airframe, sensor and compass calibration, actuator test, ESC calibration).

## Connect a vehicle

On startup the app looks for a vehicle on UDP 14550, TCP 5760 and USB autopilots or telemetry radios, and connects to the first that answers. If none does, it listens on UDP 14550 (or your last link). To pick a link yourself, open the **Connections** drawer or press ⌘K / Ctrl+K and type "connect".

| Link | Example |
| --- | --- |
| UDP listen (SITL, most telemetry radios over Wi-Fi, UAVcast Pro) | `udp://0.0.0.0:14550` |
| UDP send | `udpout://192.168.1.10:14550` |
| TCP (SITL `--out tcp`) | `tcp://127.0.0.1:5760` |
| Serial | pick the port, 57600 or 115200 baud |

From the command line: `mavrix --connect udp://0.0.0.0:14550`.

## Video

Video is found and started automatically: streams the vehicle's camera announces over MAVLink, RTP arriving on UDP 5600-5602, and RTSP on the vehicle (UAVcast Pro's `:8554/camera`). Right-click the HUD or video for sources, HUD overlay, main view and full screen, or enter a URL in the **Video** drawer.

* Up to three streams at once: click **+** next to a source in the right-click menu. Extra streams float as tiles you can drag, resize, or double-click to make the main video.
* **Open in a window** moves a stream to its own window with the HUD (F for full screen, H for the HUD). Close the window, or click **Bring it back**, to return it.
* **Record** writes the stream to MP4 as it arrives, with no re-encoding, in `Videos/<app name>` (H.264 over RTSP or UDP). REC in the top bar shows what is recording; click it to stop. Recording works even where the system can't decode the video for display.

* `rtsp://user:pass@camera/stream` (TCP; add `#udp` for RTP over UDP)
* `udp://0.0.0.0:5600` raw RTP H.264 (UAVcast Pro, GStreamer `rtph264pay`)
* `http://…/mjpeg` MJPEG

Decoding uses the system's WebCodecs (hardware where available). On Linux, WebKitGTK may lack WebCodecs, in which case RTSP/UDP video shows an error; MJPEG still works. A test stream:

```sh
ffmpeg -re -f lavfi -i testsrc=size=1280x720:rate=30 -pix_fmt yuv420p \
  -c:v libx264 -tune zerolatency -profile:v baseline -f rtp rtp://127.0.0.1:5600
```

## Maps

Open the **Map** drawer (right edge) to pick a provider and map type (street, satellite, hybrid, terrain), turn on the dark map, and choose where ground elevation comes from.

| Provider | Types | Key | Offline downloads |
| --- | --- | --- | --- |
| OpenStreetMap | Street | none | no (OSM tile policy) |
| OpenTopoMap | Terrain | none | no |
| Kartverket (Norway) | Street, terrain | none | yes |
| USGS National Map (US) | Satellite, hybrid, terrain | none | yes |
| Esri | Street, satellite, hybrid, terrain | Esri API key | no |
| Mapbox | Street, satellite, hybrid, terrain, your own style | Mapbox token | no |
| MapTiler | Street, satellite, hybrid, terrain | MapTiler key | no |
| VWorld (South Korea) | Street, satellite, hybrid | VWorld key | no |
| Custom tile server | `{z}`/`{zoom}`, `{x}`, `{y}`, `{s}`, `{-y}`, `{q}` | – | yes (check your server's terms) |

Google and Bing are not offered: their terms don't allow their tiles outside their own SDKs.

* **Tile cache.** Tiles are loaded through the app, cached on disk and in memory (limits in MB under **Tile cache**) and shown when offline. Cache headers are honoured and requests carry the app's name, as tile servers ask.
* **Offline maps.** **Add area** draws a box on the map (drag the corners or the middle) and picks a zoom range; the drawer shows the tile count and size before downloading. Sets can be edited, resumed, shown on the map, exported to a `.mvxtiles` pack and imported on another computer. `.mbtiles` files (raster) can be imported too and show up as a provider of their own.
* **Dark map** uses the provider's dark style where it has one (Mapbox, Esri, MapTiler) and darkens street and terrain maps otherwise. Satellite imagery is left as it is.
* **Elevation** under the cursor comes from Terrain Tiles (global, also offline for downloaded areas) or Kartverket's 1 m terrain model (Norway, online).

## Logging and replay

Every link is logged automatically to a `.tlog` file, the standard format Mission Planner and QGroundControl open. Logging starts with the first message received after connecting, so an idle listening port leaves no empty files. Incoming and outgoing messages are both logged. The default folder is `Documents/Mavrix/Logs`. To turn logging off or change the folder, use the **Logs** drawer (right edge).

Next to each tlog is an operator log, `<name>.ops.jsonl`, which records:

* commands sent and the vehicle's answer
* mode changes, from any source
* arming
* parameter writes, with the old and new value
* mission upload and clear
* link open and close
* bookmarks

Press **B** to bookmark the current moment, live or during replay.

To replay a log, open it from the **Logs** drawer, or press ⌘K / Ctrl+K and type "Open a log to replay". The log becomes the link, so the HUD, map, gadgets, messages and parameters all show the replayed flight. Commands are refused while replaying. The map shows the whole track faintly.

The replay bar has play/pause and speeds from 0.25x to 20x. Its timeline is coloured by flight mode, with an orange line where the vehicle was armed, red and yellow ticks for errors and warnings, white ticks for commands, orange flags for bookmarks, and a blue line where a video recording exists. Click or drag the timeline to jump. Jumping is instant, even on long logs.

Replay keys: Space play/pause · Left/Right 5 s (Shift 30 s) · [ and ] slower/faster · , and . previous/next bookmark · Home/End · B bookmark

Video recordings (MP4 files in `Videos/Mavrix` or next to the log) that overlap the log play in step with it. Hover the video to nudge the sync by 0.1 s.

Export from the **Logs** drawer or the replay bar: telemetry CSV (10 Hz, one column per value), all-messages CSV (every MAVLink message with its fields), KML (3D track plus mode-change pins, for Google Earth) and GPX.

## ADS-B traffic

Aircraft show on the map from two sources, merged by ICAO address:

* **The vehicle**: `ADSB_VEHICLE` from an ADS-B receiver on the autopilot (or one with its own MAVLink id). Nothing to set up. The demo vehicles send seven simulated aircraft of different types, including a helicopter that crosses close to home about every three minutes.
* **An SBS server**: the BaseStation output of dump1090, readsb, PiAware or Virtual Radar Server. In the **Map** drawer turn on **Connect to ADS-B SBS server** and set the host and port (default `127.0.0.1:30003`). The app reconnects on its own, backing off from 1 to 30 seconds.

Aircraft are drawn as silhouettes shaped and sized by type (light, jet, heavy, helicopter, glider, drone and so on), rotated to their track, with a short trail coloured by altitude. Callsign tags appear when you zoom in (altitude too, closer still). Targets fade after 10 seconds without news and disappear after 60. Hover an aircraft for a quick look; click it for a details panel (altitude, speed, track, climb, distance, altitude profile) and its whole trail.

**Proximity warning**: an aircraft inside the warning volume (default 1000 m horizontally and 150 m vertically), or whose course brings it inside within 30 seconds, turns red, gets a 30-second leader line, and shows a banner over the Fly view. The advisory volume (default 3000 m and 300 m) turns it amber. A `COLLISION` report from the vehicle counts too. Both volumes are in the Map drawer.

**Show demo traffic** (Map drawer) puts about 45 made-up aircraft of every kind around the vehicle, or around the map without one, with a helicopter passing close within half a minute so the warning can be seen. Demo aircraft are called DEMO…, a purple badge says the traffic is not real, they never merge with real targets, and the demo stops when the vehicle arms. Click Stop on the badge to end it.

To try hundreds of aircraft without a receiver:

```sh
cargo run -p mavrix-sim --example sbs_feed -- 300   # aircraft, then optional port, lat, lon
```
## Joystick

**Setup → Joystick** (or ⌘K "joystick") maps a joystick or gamepad, like Mission Planner's joystick setup:

* Pick the device. Every axis and button shows live; gamepads come mapped (mode 2), other sticks map with **Detect** (click, then move the stick).
* Per channel (up to 18): input axis or buttons (high/low, momentary or latching), reverse, expo, deadzone, and the PWM range (the vehicle's radio calibration by default). **Calibrate** records each axis' travel and centre.
* Buttons (and hat or axis directions) run actions while sending: flight mode, arm and disarm (held 1 s), RTL, land, start mission, relay set/toggle/cycle, servo set/while held/cycle, take photo, gimbal mode, and a kill switch that stops the joystick.
* Sends RC_CHANNELS_OVERRIDE (ArduPilot) or MANUAL_CONTROL (PX4, ArduSub) at 10-50 Hz, from the Rust core so a busy or minimised UI never stutters it. Saved per device.

Safety: off at every start and never turned on by itself. Starting needs the throttle low or centred, and a slide to confirm if the vehicle is armed. Unplugging the device, changing the link or starting a replay stops it and hands control back to the RC transmitter (optionally switching mode as well). **JOY** in the top bar shows while it sends. On Windows the joystick can only be read while the app has focus; until you click back in, sticks centre and the throttle holds (configurable). Try it with the demo vehicle: it flies from the sticks in Stabilize, AltHold, Loiter and PosHold.

**On-screen joystick**: the gamepad button on the Fly map (or the Map drawer, or ⌘K) shows two translucent thumbsticks for mouse or touch: left throttle and yaw, right pitch and roll. **Take control** starts them with the same rules as a real joystick (throttle at centre or below, slide to confirm when armed). If they are hidden or the window goes to the background, output stops within half a second. The throttle springs back to centre by default (hover in AltHold/Loiter); turn that off in the Map drawer to have it stay where you leave it. Mapping, rate and buttons are under Setup, Joystick, device "On-screen sticks".

## Keyboard

⌘K / Ctrl+K command palette (finds any setting or parameter) · 1–4 switch views · H toggle HUD · V swap map and video.

## What's in the MVP

* UDP, TCP and serial links, auto-detect ArduPilot or PX4
* HUD (attitude, speed/alt tapes, heading, battery, GPS, EKF/vibration) with Full / Minimal / Off over video
* Map with vehicle, track, home and mission
* Mission plan: waypoint grid in a bottom drawer with all common mission commands, params, frames, distance, gradient and ETA, multi-select and bulk edit, reorder; upload, download, save/load `.waypoints`
* Parameter tree with search, edit, save to file
* Logging to `.tlog` with an operator log, replay with video sync, CSV, KML and GPX export
* Setup: frame, basics and failsafes (battery, RC, GCS, geofence) for ArduPilot and PX4
* PX4 parity: every PX4 flight mode, airframe selection, accelerometer/level/gyro/compass/airspeed/ESC calibration over PX4's calibration protocol, radio, mode switch and dedicated switches, actuator outputs, geometry and motor test, safety and failsafes
* PX4 parameter metadata (descriptions, units, ranges, value names) bundled from PX4 v1.18.0 by `scripts/px4-metadata.py`, loaded only when a PX4 vehicle connects
* Arm/disarm (double-click to confirm), takeoff, RTL, land, mission start, flight modes, reboot
* Gadgets: opt-in dials, numbers, bars and graphs for any telemetry value (+ Gadget on the map, or right-click a value)
* Slide to arm and disarm
* Joystick and gamepad control with per-device profiles (see Joystick above)
* Right-edge drawers, any setting within 3 clicks, ⌘K palette, every string through i18n (English)

## Not done yet

* SITL tests in CI
* Code signing and notarisation
* Offline map tiles and tile caching
* MAVFTP, log download, firmware upload
* Sensor and radio calibration, motor test
* Loading PX4 metadata from the vehicle itself (needs MAVFTP; the bundled v1.18.0 set is used until then)
* Multi-vehicle, detachable map and HUD windows, H.265 recording
* Translations beyond English

## Updates

Mavrix gets its updates from the UAVmatrix Store. It checks quietly in the
background (a minute after start, then every six hours). When a new version
is out, a small "Update" label appears under the version number at the bottom
of the left rail; there is no popup. Click it to open the App drawer, where
you can read the notes and download. A downloaded update installs when you
quit and applies on the next launch, or right away with "Restart now". It
never installs while the connected vehicle is armed. Turn background checks
off or switch to the beta channel in the App drawer.

### Releasing

Releases work like Torqvoice's: Release Drafter keeps a draft GitHub
Release up to date as PRs merge into `main`, and publishing that draft builds
and ships the version. Pushes and pull requests only run the checks
(`ci.yml`), never the installer builds.

- **Versioning.** The draft's version is the last release plus a patch bump.
  Label a PR `minor` or `major` for a bigger bump. PR titles become the
  release notes, so write them as imperatives ("Add terrain following").
- **Cutting a release.** Open the draft under Releases, check the notes and
  the tag, and press Publish. For a beta, change the tag to something like
  `v0.3.0-beta.1` or tick "Set as a pre-release".
- **What happens then** (`release.yml`): the app version is set from the tag,
  signed installers are built for Windows (`.exe`), macOS (`.dmg`) and Linux
  (`.deb`, `.AppImage`) and attached to the release, and the update files go
  to the UAVmatrix Store, where apps see the update with the release's notes.
  This takes about 20 minutes. No workflow artifacts are kept.

Once, before the first release: run `npx tauri signer generate -w
~/.tauri/mavrix.key` in `app/`. Put the public key in `branding.toml`
(`[updates] pubkey`), and add the repository secrets
`TAURI_SIGNING_PRIVATE_KEY` (the private key file's contents),
`TAURI_SIGNING_PRIVATE_KEY_PASSWORD` and `MAVRIX_STORE_UPLOAD_TOKEN` (the same
value as the secret of that name in uav-apps). Keep the private key safe: without it, installed copies
can't verify new updates.

For a one-off test build of a branch, run "Build installers" by hand from the
Actions tab.

A bad release can be pulled from the Store's admin pages (Installer, App
updates), which also list every uploaded file.

## Development

```sh
cd app && npm ci
npm run tauri dev          # app with hot reload
npm run tauri dev -- -- --demo
cargo test -p mavrix-core -p mavrix-sim -p mavrix-video
npm run typecheck && npm test
```

Workspace: `crates/mavrix-core` (MAVLink, no UI code), `crates/mavrix-sim` (simulated vehicle), `crates/mavrix-video` (RTSP/RTP receive), `app/` (Tauri shell and React UI).

Rename the product by editing `branding.toml` and running `node scripts/apply-branding.mjs`.

No code was copied from UAVcast Pro; only the UAVmatrix colour palette was reused. Written clean-room, with no Mission Planner or QGroundControl code.
