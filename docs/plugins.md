# MavCraft plugins (host API 1)

Plugins add gadgets, map data, tools and even flight behaviour to MavCraft GCS
without changing the app. This page is for people who write them.

- Example plugins live in this repo under `plugins/`. The Agent MCP, which
  lets AI agents such as Claude Code fly simulators through MavCraft, is a
  full-access plugin in the registry (listing and source in
  `plugins/com.uavmatrix.agent-mcp`), built only on the host API described
  here; see [The Agent MCP](#the-agent-mcp).
- The registry the app installs from, and the example plugin
  [Rain watch](https://github.com/uavmatrix/mavcraft-plugins/tree/main/examples/rain-watch),
  live in the public repo
  [uavmatrix/mavcraft-plugins](https://github.com/uavmatrix/mavcraft-plugins).
  Community plugins are listed there by pull request; their code stays in the
  author's own repo.

## Kinds

| Kind | What it is | Runs |
| --- | --- | --- |
| `ui` | A web page shown as one or more gadgets (and later panels). | In a sandboxed frame with no access to MavCraft, the network or the computer. Everything goes through the SDK. |
| `pack` | Data only: colour themes, HUD layouts, map layers, preflight checklists, Lua scripts for the flight controller. See [Packs](#packs). | Nothing runs. |
| `native` | A **full-access** plugin: its own program, with `[native] program` and the `system.full` permission. See [Full-access (native) plugins](#full-access-native-plugins). (A native plugin without `[native]` would be built into MavCraft; there are none now.) | As a separate program with the user's full rights, talking to MavCraft over stdin/stdout. Desktop only. |
| `driver` | WebAssembly that reads one device (a sonar, a gas sensor) on the one serial port, UDP socket or TCP connection the pilot assigns, and publishes named values. See [Drivers](#drivers). | In MavCraft's core, in an interpreter with fuel and memory limits; no MAVLink, files or other network. Desktop only. |

## plugin.toml

```toml
id = "com.example.my-plugin"   # reverse domain, lower case, unique forever
name = "My plugin"
version = "1.0.0"              # semver; the registry only takes higher versions
api = 1                        # host API this plugin is written for
mavcraft = ">=0.2"             # optional: app versions it needs (semver range)
kind = "ui"
author = "Your name"
license = "MIT"                # SPDX id
description = "One or two sentences for the store card."
category = "weather"           # maps planning hardware marine weather video tools themes ai other
source = "https://github.com/you/my-plugin"
icon = "icon.svg"              # optional, in the package
entry = "index.html"           # ui plugins
permissions = ["telemetry.read", "gadget", "net"]
vehicles = ["copter", "plane"] # optional: empty = every vehicle
firmware = ["ardupilot"]       # optional: ardupilot, px4

[net]
domains = ["api.example.com"]  # the only hosts net.fetch may reach (https)

[[gadgets]]
id = "main"
name = "My gadget"
width = 240
height = 140

[[adds]]                       # optional: anything else it adds, listed on its page
id = "warning"
kind = "action"                # settings, gadget, chip, menu, view, map, server, action, other
name = "Rain warning before arming"
open = "gadget:main"           # optional link: gadget:<id>, view:<fly|plan|setup|params|tools>, drawer:<id>
# place = "Top bar"            # where to find it, when there is no link

[i18n.nb]                      # optional translations of name, description, gadget and adds names
name = "Mitt tillegg"
gadgets = { main = "Min gadget" }
adds = { warning = "Regnvarsel før arming" }
```

`mavcraft-plugin check <dir>` validates it. Unknown keys are an error.

### Settings

UI and full-access plugins can declare a few values the pilot sets on the
plugin's page. MavCraft draws the form, checks every value against the
declaration in Rust, keeps the values (in `plugins/data/settings/<id>.json`
in the app data folder) and drops them when the plugin is removed.

```toml
[[settings]]
id = "port"                    # lower case, digits and -; the key you read
kind = "number"                # toggle, number, text, secret, choice
name = "Port"                  # 1 to 60 characters
help = "On 127.0.0.1 only."    # optional, at most 200 characters
default = 8749                 # optional: off, min or 0, "" and the first choice
min = 1024                     # number: optional range
max = 65535
integer = true                 # number: whole numbers only
unit = "s"                     # number: optional, shown after the field

[[settings]]
id = "note"
kind = "text"
name = "Call sign"
max_len = 40                   # text: default 200, at most 1000; one line

[[settings]]
id = "api-key"
kind = "secret"                # an API key or token: a password field, no default
name = "API key"

[[settings]]
id = "mode"
kind = "choice"
name = "Mode"
choices = [{ id = "fast", name = "Fast" }, { id = "safe", name = "Careful" }]

[i18n.nb]
settings = { port = "Port", mode = "Modus", "mode.safe" = "Forsiktig" }
settings_help = { port = "Bare på 127.0.0.1." }
```

At most 32 settings, 16 choices each. A UI plugin reads them with
`mc.settings.get()` and hears of changes with `mc.on("settings", ...)`; a
full-access program with `settings.get` and the `settings` notification
(see [The protocol](#the-protocol)). No permission is needed: they are the
plugin's own. Other settings are shown on the page and kept in a plain file;
a `secret` is kept in the system keychain instead, shown only as "Set" with
Change and Remove, never written to the settings file, and deleted from the
keychain when the plugin is removed (also one an earlier version stored
and a later one dropped). Where the computer has no keychain, the value is
kept until MavCraft closes and the page says so. The plugin itself gets the
value (`settings.get`), and only the page that started the SDK does: the
broker sends settings over a channel it handed that page alone, and a frame
that shows another page gets nothing more. `[[adds]]` and `[[commands]]` may
link to them with `open = "settings"`.

### What it adds

A plugin's page in the Plugins view lists everything it adds to the app, with
a button that opens each one, so pilots don't have to search the app for it.
Every `[[gadgets]]` entry is listed on its own (its button adds the gadget to
the Fly view, or shows the one already there). List everything else under
`[[adds]]`: a `kind`, a short `name`, and either `open` (a link) or `place`
(where to find it in words). Links go only to the app's own places:
`gadget:<one of your gadgets>`, `view:<view>`, `drawer:<drawer>` (`link`,
`sim`, `vehicle`, `outputs`, `preflight`, `safety`, `alerts`, `video`, `map`,
`status`, `share`, `assistant`, `logs`, `app`, `help`), or `settings` for a
plugin with [`[[settings]]`](#settings), which are shown on its page. The buttons work while
the plugin is on.

### Commands

`[[commands]]` put entries in Ctrl+K (`palette`), the right-click menu of every
map (`map`, with the place clicked) and a vehicle's menu (`vehicle`, with that
vehicle). Each is shown with the plugin's name. A command with `open` is a
link (as in `[[adds]]`); without it, the plugin's code gets a `command` event:

```toml
service = "service.html"       # optional, ui plugins, needs the service permission

[[commands]]
id = "mark"
name = "Mark this spot"
places = ["palette", "map", "vehicle"]   # empty: palette
keywords = "pin note"                    # extra words Ctrl+K finds it by

[[commands]]
id = "settings"
name = "Open map settings"
open = "drawer:map"                      # a link: no code needed (packs can do this)
```

```js
mavcraft.on("command", (c) => {
  // c.id, c.at = { lat, lon } from a map menu, c.vehicle = sysid from a vehicle menu
});
```

The event goes to the service page when the plugin has one, otherwise to its
gadgets shown in the main window; with neither, the pilot is told to show
its gadget. A command can do nothing a plugin can't already do: every call it
makes is checked against its permissions. Commands also appear on the
plugin's page, with a Run button for Ctrl+K ones.

## Permissions

The pilot sees every permission before installing, worst first, and agrees
to them. An update that adds one asks again.

| Permission | Lets the plugin | Risk |
| --- | --- | --- |
| `telemetry.read` | read the active vehicle's values and the vehicle list | low |
| `gadget` | add gadgets and keep their settings with the layout | low |
| `notify` | show short pop-ups with its name (6 a minute) | low |
| `storage` | keep one JSON object (256 KB) | low |
| `map.layer` | draw its own GeoJSON on its live `[[map_layers]]` (`live = true`) on every map, with a card on click (ui plugins) | low |
| `plan.check` | read the plan in the Plan view and add findings to its airspace check (ui plugins) | low |
| `preflight.item` | add one automatic item to the Preflight checklist (ui plugins) | low |
| `net` | GET https URLs on the domains in `[net]`, through MavCraft (answers up to 8 MB) | medium |
| `service` | run a page with no window (`service = "service.html"`) while the plugin is on, in the main window: it can watch telemetry and answer the plugin's commands without a gadget shown | medium |
| `params.propose` | read the shown vehicle's parameters and propose new values: the pilot gets a card, Review puts them into Parameters as unsaved edits marked with the plugin's name, and only Write sends them | medium |
| `mission.propose` | read the plan and propose a mission: Review puts it into Plan as unsaved edits; only Write sends it | medium |
| `logs.read` | read the flight logs on this computer through MavCraft's log reader, as numbers and events without positions (full-access plugins) | medium |
| `ui.replace` | show one of its gadgets full size in place of a built-in view (`[[replaces]]`, ui plugins), only once the pilot turns that on; see [Replacing a view](#replacing-a-view) | medium |
| `local.server` | listen on 127.0.0.1 (native plugins only; for a full-access program it is a statement, not a limit) | medium |
| `device.port` | read and write the one serial port, UDP socket or TCP connection the pilot assigns on its page, and publish the values in `[driver]` (drivers only) | high |
| `vehicle.scripts` | offer Lua scripts (`[[scripts]]`) the pilot can install on the flight controller; only when they press Install, while every drone is disarmed, after a confirm | high |
| `vehicle.files` | list and read files on the drone MavCraft shows, while it is disarmed, and propose changes: the pilot gets a card, Review shows every file with its contents, and only its Make changes button writes them (full-access plugins) | high |
| `flight.command` | send typed flight plans through the command gate and supervisor (see [Flying the drone](#flying-the-drone)); shown as a red "Flies the drone" badge, and every drone must be allowed separately | high |
| `system.full` | run its own program with the user's full rights on this computer (full-access plugins only, see [Full-access (native) plugins](#full-access-native-plugins)); the biggest red label, "Full access to this computer", and a tick of its own at every install and update | **full** (above high) |

There is no permission for raw MAVLink, arming outside the gate, writing
parameters, links, or files without the pilot's button. A driver's `device.port` is not a way to them either: its port
is one the pilot picks, never a drone link.

## Replacing a view

A UI plugin can stand in for a whole built-in view (Fly, Plan, Setup, Params
or Tools) with one of its own gadgets, shown full size:

```toml
permissions = ["gadget", "telemetry.read", "ui.replace"]

[[gadgets]]
id = "cockpit"
name = "Big cockpit"

[[replaces]]
view = "fly"                   # fly plan setup params tools, each at most once
gadget = "cockpit"             # one of your [[gadgets]]
name = "Big-number cockpit"    # optional; default: the gadget's name
```

It is off until the pilot turns it on with **Use instead of Fly** on the
plugin's page (where everything it adds is listed). Then the view shows the
gadget's page (with `?gadget=cockpit&view=fly`, and `info.view = "fly"` in
`mavcraft.ready`) under a bar MavCraft draws: "Shown by *plugin* · Use built-in
view". One click goes back, and that choice is kept for the view. The page
gets the same calls as a gadget and keeps its own settings
(`mc.gadget.setConfig`) per view. Nothing is replaced in safe start, while the
plugin is off, or for an unverified plugin that may not run now.

## The safety layer

Whatever a theme or a replaced view does, MavCraft draws a thin protected
strip at the bottom of the window while a plugin theme is on, a view is
shown by a plugin, or a plugin flies. It shows whether a drone is armed, the
newest critical alarm or failsafe, which plugin is flying (with Stop),
**Use built-in view** for a replaced view, and **All plugins off** (after a
confirm in the strip itself). It lives in a closed shadow root in the
browser's top layer with its style inline and `!important`, so page styles
can't reach it, and theme style sheets may not name it.

## Flying the drone

A UI plugin or a full-access program with the `flight.command` permission
may fly the drone, but only one way: it submits a typed plan to MavCraft's
command gate and supervisor (`crates/mavcraft-agent`). The Agent MCP is one
such plugin. There is no raw MAVLink, no mode string and no
other way to a vehicle.

```js
const mc = window.mavcraft;
const fleet = await mc.flight.vehicles();
// { vehicles: [{ sysid, name, level, simulator, vehicle, in_job, state, intents_now, not_now }],
//   limits, simulators_only, real_vehicles_allowed }
const r = await mc.flight.run({
  purpose: "Orbit the tower",
  vehicles: [1],
  steps: [
    { do: { intent: "orbit", lat: 59.91, lon: 10.75, radius_m: 40, alt_m: 30 }, then_wait_s: 60 },
    { do: { intent: "hold" } },
  ],
});
if (!r.ok) console.log(r.refused.refusals); // [{ step, code, sysid?, message }]
mc.on("job", (job) => {}); // this plugin's jobs only: { id, status, step, steps, events, result ... }
await mc.flight.job(r.job.id);
await mc.flight.abort(r.job.id); // its drones hold
```

Intents: `takeoff {alt_m}`, `goto {lat, lon, alt_m}`, `change_alt {alt_m}`,
`change_speed {m_s}`, `orbit {lat, lon, radius_m, alt_m?, clockwise?}`,
`hold`, `pause`, `resume`, `start_mission`, `return_home`, `land`, `disarm`.
What a drone can do now is in its `intents_now`; `orbit`, for one, is not there
for ArduPilot copters: their Circle mode takes climb and descent from the
throttle stick.
A step may add `then_wait_s`, `expect` and `never`; a plan may add an
`envelope` (which only tightens the pilot's limits), `on_violation`
(`hold`, `return_home`, `land`) and `on_failure` (`isolate`, `hold_all`).

**Grants.** Installing the plugin grants nothing. Each drone starts at
*No*: the plugin sees it (`level: "read"`) but every command is refused. On
the plugin's page under **Flight access** the pilot picks, per drone, *Ask
each job* (each job waits for Approve in the top bar) or *Without asking*,
for this session or always (saved in `plugin-flight.json` in the app data
folder). **Revoke** (per drone, or all) stops the plugin's jobs at once (the
supervisor makes the drones hold) and drops the grants back to *No*.

**The gate.** Every call is checked again in Rust: the plugin is installed
and on (not blocked, not under All plugins off, not in safe start), the
pilot agreed to `flight.command`, and the plugin's grant for each drone.
Then the gate checks each step against the drone's firmware, frame and
version, a recipe proven in SITL, its state (link, position, flying or not,
battery) and the pilot's limits (App › Plugins › **Limits for flying
plugins**: highest altitude, farthest from home, fastest speed, lowest
battery, largest tilt, longest job), which hold for every flying plugin and
which a plan's `envelope` can only tighten. One drone is in at most one
job, whichever plugin asked. The supervisor watches every
job and steps down hold, return, land when a limit breaks. A mode change,
the sticks or Return from the pilot takes over: the job lets go of that
drone.

**What stops a plugin's jobs.** Revoke; Stop in the top-bar card or the
safety layer (which names the flying plugin); the plugin turned off,
removed, blocked, updated or rolled back; All plugins off; quitting
MavCraft. Every request, refusal, command and abort goes to
`plugin-flight-audit.jsonl` in the log folder, tagged with the plugin id.

**Simulators only.** In this version every real drone is refused, whatever
is granted. A plugin loaded from a folder (unverified) may only ever command
simulators, even once real drones are allowed for reviewed plugins.

## Packs

A pack carries data that MavCraft uses itself; none of it is code that runs
in the app. Any plugin kind can carry these too. A pack may ask only for
`net` (map tiles from its own hosts) and `vehicle.scripts`, and needs at
least one of the sections below. Ids share one namespace and are lower-case
letters, digits and `-`. Up to 64 items, files up to 8 MB (scripts 256 KB).
Everything is listed on the plugin's page with a button that uses it.

```toml
kind = "pack"
permissions = ["net", "vehicle.scripts"]   # only if you use tiles / scripts

[net]
domains = ["tiles.example.org"]

[[themes]]                     # App › Appearance › Plugin theme, or "Use" on its page
id = "night-ops"
name = "Night ops"
base = "dark"                  # dark or light: the look it starts from
colors = { primary = "#e11d48", bg = "#050505", panel = "#0b0b0b" }
css = "themes/night-ops.css"   # optional: a style sheet for the whole app (see below)
# bg panel raised line fg muted dim primary primary-fg primary-soft ok warn bad route hud-sky hud-ground nav-bg
# values: #rgb, #rrggbb, #rrggbbaa, rgb(), rgba(), oklch() with numbers only

[[hud_layouts]]                # "Use on HUD": a file exported from the HUD layout editor
id = "big-numbers"
name = "Big numbers"
file = "hud/big-numbers.json"  # its vehicle type comes from the file

[[map_layers]]                 # on every 2D and 3D map and the map window; Map › Plugin layers
id = "club-zones"
name = "Club zones"
file = "layers/zones.geojson"  # GeoJSON (simplestyle: stroke, stroke-width, fill, fill-opacity, marker-color; name/title as tooltip)
opacity = 0.9                  # 0.05 to 1
on = true                      # shown when first turned on

[[map_layers]]                 # live: the plugin draws it with mc.map.set (permission map.layer, ui plugins)
id = "notams"
name = "NOTAMs"
live = true                    # no file or tiles

[[map_layers]]
id = "sea-chart"
name = "Sea chart"
tiles = "https://tiles.example.org/{z}/{x}/{y}.png"   # host must be in [net] domains
attribution = "© Example"
max_zoom = 18

[[checklists]]                 # "Add to preflight": manual items for the profiles listed
id = "club"
name = "Club field checks"
profiles = ["copter", "plane"] # copter plane vtol rover; empty = all
items = ["Wind sock checked", "Spotter briefed"]

[[scripts]]                    # "Install on drone": into the vehicle's scripts folder (ArduPilot)
id = "rangefinder-alt"
name = "Rangefinder altitude"
file = "scripts/rf_alt.lua"    # the file name is the name on the vehicle
description = "Says the rangefinder altitude every 10 s."
vehicles = ["copter"]

[[voices]]                     # a recorded voice for spoken alerts in one app language
id = "ava"
name = "Ava"
lang = "nb"                    # app language code (de, pt, zh-Hans, ...)
dir = "voice"                  # voice.json + clips/<name>.mp3
sample = "voice/sample.mp3"    # "Play sample" on the plugin's page
sample_url = "https://example.org/sample.mp3"  # optional: playable before install

[i18n.nb]
contents = { night-ops = "Nattoperasjon" }
checklists = { club = ["Vindpølse sjekket", "Observatør orientert"] }
```

Themes apply only while their plugin runs (safe start shows the plain look).

A voice's `voice.json` is `{"format": 1, "clips": {"<line>": "clips/<name>.mp3"}}`,
where `<line>` is the spoken text in lower case with single spaces and no
punctuation at either end. Every installed voice is listed in Messages and
alerts › Voice, and a voice pack the pilot installs becomes the one in use.
While the plugin runs and its voice is picked there, MavCraft says a line with it when it has
a clip for the whole line, or for every piece of the alert (its words,
numbers 0-99, 100-900 and 1000-9000, unit words, and "point" for decimals);
otherwise the whole line uses the system voice. Clips are MP3, at most 1 MB
each and 5000 per voice. The voices UAVmatrix lists are made with
`voices/gen.py` in the plugin registry.

A theme's `css` restyles every screen: fonts, density, radii, anything the
colours can't. It goes on the page after MavCraft's own styles, is kept so
it is there from the first paint on the next start, and is dropped (saved
copy too) in safe start, when the plugin is turned off or removed, and with
All plugins off. It applies in the main window only, where the protected
safety layer is; pop-out windows take the theme's colours but not its sheet.
MavCraft and `mavcraft-plugin check` refuse a sheet that:

- is larger than 64 KB, or has a backslash escape or an unclosed comment;
- uses `@import`, `expression(`, `behavior`, `-moz-binding`, `javascript:`,
  `image-set(` or `src(`;
- has a `url()` that isn't a `data:` image or font, or a relative path to a
  file of the plugin (no `..`, no leading `/`, no spaces or quotes in it).
  Relative paths are from the sheet's folder; MavCraft serves them from the
  plugin (fonts too);
- names the safety layer (`mc-safety`).

Prefer the colour variables (`var(--panel)` and so on) so the theme also
follows the pilot's settings, and leave the app usable: the safety layer
stays on top whatever the sheet does.
Checklist items become the pilot's own once added, so they stay if the
plugin is removed. A HUD layout replaces the pilot's layout for that vehicle
type (Reset in the HUD editor brings the default back). `mavcraft-plugin
check` reads every file: HUD layouts must be HUD editor exports, GeoJSON must
parse, scripts must be UTF-8.

## Drivers

A driver (`kind = "driver"`) teaches MavCraft a device: a sonar, a gas
sensor, a laser range finder on a serial adapter or the network. It is a
WebAssembly module that MavCraft runs in its core (the
[wasmi](https://github.com/wasmi-labs/wasmi) interpreter) on the one port the
pilot assigns on the plugin's page. It parses the device's bytes and
publishes named values; it may write to that device. That is all it can do:
no MAVLink, no flight commands, no files, no clock, no other socket.

```toml
id = "com.example.line-sensor"
name = "Line sensor"
version = "0.1.0"
api = 1
kind = "driver"
author = "Your name"
license = "MIT"
description = "Reads DIST,<metres> lines from a serial distance sensor."
category = "hardware"
permissions = ["device.port"]       # the only permission a driver has

[driver]
wasm = "driver.wasm"                 # in the package
port = "serial"                      # serial, udp or tcp: the pilot picks which one
baud = 115200                        # optional, serial only: the speed to start with
values = [                           # 1 to 32; ids are lower case, digits and -
  { id = "dist", name = "Distance", unit = "m", kind = "float" },
  { id = "lines", name = "Readings", kind = "int" },
  { id = "status", name = "Sensor status", kind = "text" },
]

[i18n.nb]
values = { dist = "Avstand" }        # value names, translated
```

On the plugin's page the pilot picks the port (a serial port and speed, a
UDP port to listen on or a device's `host:port`, or a TCP `host:port`) and
presses Start. The page shows whether it runs, its values per second, its
values and its last error. Number values show in Status under "Plugin
values", in the value picker of gadgets (Quick values, dials, bars) and in
warning rules, named "Distance (Line sensor)" and keyed
`mav:PLUGIN#<plugin id>/<value id>.value`. UI plugins with `telemetry.read`
get every running driver's values in `u.devices` of a telemetry update, keyed
`<plugin id>/<value id>`.

A driver runs only while its plugin is on: not in safe start
(`--no-plugins`), not with "All plugins off", not when the registry blocks
it, and an unverified (sideloaded) driver only while every drone is a
simulator, the demo or a replay, as other sideloaded plugins. It can't take
a serial port that a drone link uses. Drivers run on desktop computers only.

### The ABI

Everything is in the `env` import module; pointers and lengths are `i32`
offsets into the driver's own memory. A module that imports anything else
(WASI included) is refused at `check` and at load.

| Export | Signature | |
| --- | --- | --- |
| `memory` | memory | its linear memory, at most 16 MB |
| `alloc` | `(len: i32) -> i32` | called once, before `init`, with 4096: where MavCraft puts incoming bytes |
| `init` | `()` | called once, after `alloc` |
| `on_bytes` | `(ptr: i32, len: i32)` | bytes from the port, at most 4096 per call, at `ptr` |
| `on_tick` | `()` | optional: about every 100 ms |

| Import | Signature | |
| --- | --- | --- |
| `mc_write` | `(ptr, len)` | send bytes to its port, at most 16 KB per call |
| `mc_value_f64` | `(id_ptr, id_len, value: f64)` | publish a `float` or `int` value (ints are truncated) |
| `mc_value_text` | `(id_ptr, id_len, ptr, len)` | publish a `text` value, at most 256 bytes of UTF-8 |
| `mc_log` | `(ptr, len)` | a line for the plugin's page and MavCraft's log, at most 256 bytes |

Limits: each call gets 10 million units of fuel (about one per instruction;
`alloc` and `init` together 50 million), and a driver may burn 100 million a
second over all its calls. Memory stops at 16 MB; the module at 2 MB; no
start function. Running out of fuel, trapping, growing past the memory cap,
publishing a value id the manifest doesn't list (or of another kind) or
writing too much stops the driver with that error on its page. MavCraft
starts it again after 2, 10 and 30 seconds; after the third failure in a row
it stays stopped until the pilot presses Start.

### An example

`plugins/example-line-sensor` is a driver in Rust (`no_std`, no allocator,
about 20 KB) that reads `DIST,1.23` lines. Its core:

```rust
#[link(wasm_import_module = "env")]
extern "C" {
    fn mc_write(ptr: *const u8, len: usize);
    fn mc_value_f64(id: *const u8, id_len: usize, value: f64);
}

static mut INPUT: [u8; 4096] = [0; 4096];

#[no_mangle]
pub extern "C" fn alloc(_len: usize) -> *mut u8 {
    core::ptr::addr_of_mut!(INPUT) as *mut u8
}

#[no_mangle]
pub extern "C" fn init() {
    unsafe { mc_write(b"START\n".as_ptr(), 6) }
}

#[no_mangle]
pub extern "C" fn on_bytes(ptr: *const u8, len: usize) {
    let bytes = unsafe { core::slice::from_raw_parts(ptr, len) };
    // ... collect a line, then for "DIST,1.23":
    // unsafe { mc_value_f64("dist".as_ptr(), 4, 1.23) }
}
```

Build it with `rustup target add wasm32-unknown-unknown` once, then
`./build.sh`, which writes `driver.wasm` next to `plugin.toml`. Any language
that compiles to WebAssembly without WASI works (C with `--target=wasm32`,
Zig, AssemblyScript). `mavcraft-plugin check <dir>` loads the module and
checks its imports, exports and size; `pack` leaves a Rust `target/` folder
out.

## Full-access (native) plugins

Some things can't run in a sandbox: a vendor's SDK for a camera or a radio,
a custom radio stack, a bridge to another program. A **full-access** plugin
ships its own program, which MavCraft starts as a child process. That
program runs with the user's account's full rights: it can read and write
files, open sockets and serial ports, and start other programs. MavCraft
can't limit what it does; it controls only *when* it runs and what the host
API gives it. That is why it is its own tier:

- the `system.full` permission, risk **full**, above every sandboxed one;
- a red **Full access to this computer** label on its card, its page and in
  App › Plugins, and in the install dialog a mandatory tick, "I understand
  this program can do anything my user account can", at every install and
  every update;
- in the registry: open source required (`source` in plugin.toml), each
  version reviewed by a maintainer (`reviewed`), and the SHA-256 of every
  file in the signed entry. MavCraft refuses to install a full-access plugin
  that isn't reviewed or has no file list;
- never in safe start (`--no-plugins`), and stopped by All plugins off,
  turning it off, the registry's block list, updating, rolling back and
  removing it, and closing MavCraft.

Use it only when nothing else can do the job: a UI plugin, a pack or a
driver is always the better choice when it fits.

```toml
id = "com.example.radio-bridge"
name = "Radio bridge"
version = "0.1.0"
api = 1
kind = "native"
author = "Your name"
license = "MIT"
description = "Bridges the Example radio's SDK to MavCraft."
category = "hardware"
source = "https://github.com/you/radio-bridge"   # required: reviewed from source
permissions = ["system.full", "telemetry.read", "notify"]

[native]
# One program per computer it supports (at least one), each a file in the
# package of at most 64 MB, built for that computer (ELF, PE or Mach-O; no
# scripts). Windows programs end in .exe.
program = { "x86_64-unknown-linux-gnu" = "bin/linux-x64/helper", "aarch64-unknown-linux-gnu" = "bin/linux-arm64/helper", "x86_64-pc-windows-msvc" = "bin/win-x64/helper.exe", "aarch64-pc-windows-msvc" = "bin/win-arm64/helper.exe", "x86_64-apple-darwin" = "bin/mac-x64/helper", "aarch64-apple-darwin" = "bin/mac-arm64/helper" }
args = ["--quiet"]        # optional, at most 16, passed as they are (no shell)
```

A full-access plugin has `[native]` and nothing that needs a page: no
`entry`, `service`, gadgets, contents or driver. Besides `system.full` it can
ask for the host API's permissions (`telemetry.read`, `notify`, `storage`,
`params.propose`, `mission.propose`, `flight.command`, `logs.read`, `vehicle.files`) and `local.server`.
`net` isn't offered: its program can reach any host, so "only these domains"
would be a promise MavCraft can't keep. `[[adds]]` and `[[commands]]` with an
`open` link work as for other plugins.

### When it runs

The program starts when the plugin runs (installed, on, not blocked, not All
plugins off, not safe start) and the pilot agreed to `system.full`, in the
plugin's folder, with `MAVCRAFT_PLUGIN_ID`, `MAVCRAFT_PLUGIN_VERSION` and
`MAVCRAFT_HOST_API` set. A registry plugin's program starts only if its
SHA-256 is still the one the registry signed. Its page shows its state, how
often it was restarted and its log (its stderr, the last 200 lines); Stop
holds it until Start (or the next start of MavCraft).

If it crashes (exits with an error) it starts again after 2, 10 and 30
seconds, then stays stopped until the pilot presses Start; a run of a minute
or more starts the count again. If it exits with success it stays stopped
until Start.

To stop it, MavCraft sends the `shutdown` notification, waits half a second,
sends SIGTERM to its process group (Unix), waits another half second and
then kills the whole group: on Unix the program runs in a process group of
its own, on Windows in a kill-on-close job object, and on Linux it also gets
the parent-death signal, so nothing it started outlives it, even when
MavCraft itself is killed.

**Unverified** (loaded from a folder) full-access plugins start only when
the pilot turns on App › Plugins › **Run unverified full-access plugins**
(off by default, shown once one is loaded), and never while any real drone
is connected: only simulators, the demo or a replay, or no drone. A real
drone connecting stops the program at once. This is separate from
"Unverified plugins on real drones", which never applies to them.

Full-access plugins run on desktop computers only.

### The protocol

The program talks to MavCraft over its **stdin** and **stdout**:
newline-delimited [JSON-RPC 2.0](https://www.jsonrpc.org/specification), one
JSON object per line, UTF-8. The program writes requests to stdout and reads
answers and notifications from stdin; stderr is its log. Answers can come in
any order (match them by `id`).

```text
-> {"jsonrpc":"2.0","id":1,"method":"hello"}
<- {"jsonrpc":"2.0","id":1,"result":{"api":1,"app_version":"0.4.0","plugin":{"id":"com.example.radio-bridge","name":"Radio bridge","version":"0.1.0"},"permissions":["system.full","telemetry.read","notify"],"limits":{...}}}
-> {"jsonrpc":"2.0","id":2,"method":"telemetry.subscribe","params":{"fields":["alt_rel","armed"]}}
<- {"jsonrpc":"2.0","id":2,"result":{"fields":["alt_rel","armed"]}}
<- {"jsonrpc":"2.0","method":"telemetry","params":{"vehicles":[{"sysid":1,"active":true,"sim":true,"values":{"alt_rel":12.3,"armed":true}}]}}
-> {"jsonrpc":"2.0","id":3,"method":"notify","params":{"text":"Above 10 m","level":"info"}}
<- {"jsonrpc":"2.0","id":3,"result":null}
<- {"jsonrpc":"2.0","method":"shutdown","params":{"reason":"stopped by the pilot"}}
```

| Method | Params → result | Permission |
| --- | --- | --- |
| `hello` | `{}` → `{ api, app_version, plugin { id, name, version }, permissions, limits }` | none |
| `vehicles` | `{}` → `[{ sysid, class, firmware, armed, sim, active, mode, lat, lon }]` | `telemetry.read` |
| `telemetry.subscribe` | `{ fields }` → `{ fields }` (the ones kept); then a `telemetry` notification every 250 ms | `telemetry.read` |
| `telemetry.unsubscribe` | `{}` → `null` | none |
| `notify` | `{ text, level? }` (info, ok, warn, error) → `null`; a pop-up in the main window with the plugin's name, 6 a minute | `notify` |
| `storage.get` / `storage.set` | `{}` → its JSON / `{ value }` → `null` (256 KB) | `storage` |
| `params.get` / `params.propose` | `{ names }` → `{ NAME: value }` / `{ values, note? }` → `{ id, changes }`: the same card as a UI plugin's in the main window | `params.propose` |
| `mission.get` / `mission.propose` | `{}` → items / `{ items, note? }` → `{ id, items }`: the same card | `mission.propose` |
| `flight.vehicles` / `flight.run` / `flight.job` / `flight.abort` | as the SDK's `flight.*` ([Flying the drone](#flying-the-drone)): `{ plan }` → `{ ok, job?, refused? }`, `{ id }` → job or `null`, `{ id, reason? }` → bool (`reason`: revision 2) | `flight.command` |
| `flight.validate` (rev. 2) | `{ plan }` → `{ ok, refusals, needs_approval }`: what `flight.run` would say now, nothing sent | `flight.command` |
| `flight.state` (rev. 2) | `{ vehicle }` (sysid or the pilot's name for it) → `{ sysid, name, vehicle, simulator, state }`: mode, armed, flying, position, altitude, speeds, attitude, battery, GPS, home, link. Read only | `flight.command` |
| `flight.params` (rev. 2) | `{ vehicle, names }` (at most 20) → `{ sysid, params: { NAME: number \| null } }`. Read only: nothing writes parameters this way | `flight.command` |
| `flight.jobs` (rev. 2) | `{}` → its own recent jobs, newest first | `flight.command` |
| `flight.recipes` (rev. 2) | `{}` → `[{ id, firmware, class, vtol, versions, intents, proofs }]`: the intents proven in SITL per firmware, frame and version | `flight.command` |
| `logs.list` (rev. 3) | `{ query?, kind?, limit? }` (kind `any`, `tlog`, `bin`, `ulg`) → `{ total, logs: [{ name, path, type, started, lengthS, … }] }`: the flight logs on this computer, newest first | `logs.read` |
| `logs.read` (rev. 3) | `{ log, what, … }` → one look at a log; see [Logs](#logs) | `logs.read` |
| `files.list` / `files.read` (rev. 3) | `{ vehicle, path }` → `{ path, entries: [{ name, dir, size }] }` / `{ path, size, text }` (or `base64` when it isn't text; at most 512 KB); see [Files on the drone](#files-on-the-drone) | `vehicle.files` |
| `files.propose` / `files.proposal` (rev. 3) | `{ vehicle, changes, note? }` → `{ id, changes }`: a card for the pilot / `{ id }` → `{ state, done, error? }`: how it went | `vehicle.files` |
| `settings.get` (rev. 2) | `{}` → `{ id: value }`: its [`[[settings]]`](#settings), defaults where the pilot set none | none |
| `status.set` (rev. 2) | `{ lines?: [..], copy?: [{ label, text }] }` → `null`: a small read-only block under its program on its page, until set again or the program stops (`{}` clears it). At most 12 lines of 200 characters (plain text, one line each) and 4 copy buttons; a button shows only its label (40 characters) and puts `text` (at most 4 KB) on the clipboard, so a client configuration with a token is never shown | none |

Telemetry fields: `lat`, `lon`, `alt_rel`, `alt_msl`, `has_position`,
`heading`, `groundspeed`, `airspeed`, `climb`, `armed`, `mode`,
`battery_voltage`, `battery_remaining`, `gps_fix`, `gps_sats`, for every
vehicle. Notifications from MavCraft: `telemetry`, `job` (one of its own
flight jobs changed, the whole job as `flight.job` gives it), `settings`
(revision 2: every setting after the pilot changed one) and `shutdown`.

**Versions.** `api` (in plugin.toml and `hello`) is the host API version;
within it, `hello.revision` says which additions the host has (1 when
absent): revision 2 added the methods marked "rev. 2", the `settings`
notification and the plugin's own data folder; revision 3 added
`logs.*` and `files.*`. A program checks the
revision before it relies on an addition; existing methods never change
meaning.

**Its own data folder.** The program gets a folder of its own in
`MAVCRAFT_PLUGIN_DATA` (and `hello.data_dir`): `plugins/data/<id>/` in the
app data folder, readable by this user only (Unix), kept across updates and
removed with the plugin. Keep tokens and other secrets there, never in
settings.

Errors: `-32700` parse, `-32600` invalid request, `-32601` unknown method,
`-32602` bad params, `-32001` not permitted (no permission, or the pilot
hasn't agreed), `-32002` rate limited, `-32003` too large, `-32004` refused
(no vehicle, a bad value, the gate said no), `-32005` unavailable (no main
window, stopping).

Limits: a request line at most 256 KB, 50 requests a second and 8 waiting
for their answer at once; MavCraft's lines at most 1 MB; a log line is cut at
500 characters and at most 100 log lines a second are kept. A program that
doesn't read its stdin loses notifications, not its turn.

<a id="logs"></a>
**Logs.** `log` is `"latest"` (the newest onboard log, else the newest
telemetry log), `"open"` (the one open in Log review), or a name or path from
`logs.list`; no other file can be read. `what` is one of:

- `summary`: the whole flight in short: modes, events with their meaning, the
  automatic report, vital signs, how it ended. Start here.
- `moment` (`t`, `before?`, `after?`): what happened around a time.
- `values` (`message`, `field`, `from?`, `to?`, `armed_only?`, `points?`):
  one field's extremes, mean, percentiles and shape.
- `fields` (`query`), `events` (`from?`, `to?`, `query?`), `params` (`query`).

Times are seconds from the start of the log. Positions are left out. The
first look at a big log takes a while: wait up to two minutes for an answer.

<a id="files-on-the-drone"></a>
**Files on the drone.** `vehicle` is the sysid of the drone MavCraft shows;
another one is refused, and so is every call while it is armed. A proposal is
a list of at most 50 changes, made in order:

```json
{ "vehicle": 1, "note": "Fixes the height check", "changes": [
  { "op": "mkdir", "path": "/APM/scripts" },
  { "op": "write", "path": "/APM/scripts/check.lua", "text": "..." },
  { "op": "rename", "from": "/APM/old.txt", "to": "/APM/old.bak" },
  { "op": "delete", "path": "/APM/tmp.bin" }
] }
```

`write` takes `text` or `base64` (the whole request line at most 256 KB).
Paths are full paths; ArduPilot's built-in folders (`@PARAM`, `@SYS`...) can
be read but not changed. A list that can't be made (no such folder, a file in
the way) is refused at once. Otherwise the pilot gets a card, and Review
shows each file, its contents and what it replaces; nothing is written before
they press **Make changes**. MavCraft then checks that the drone is still
disarmed and its files are as the pilot saw them, checks each written file
with the drone's CRC, and stops at the first change that fails. Each file is
sent as `<name>.new` and takes its place only once it has arrived whole; the
old file waits as `<name>.old` until then, so those two names must be free. `files.proposal` says
`waiting`, `working`, `done`, `failed` (after `done` changes, with `error`)
or `dismissed`.

**Flight commands go only through the gate.** A full-access program could
technically open a serial port or a MAVLink socket itself; MavCraft can't
prevent that, which is why the label is the biggest and the review is
mandatory. Through the host API, `flight.*` goes through the same command
gate and supervisor as a UI plugin's: each drone allowed by the pilot under
Flight access on the plugin's page, simulators only for unverified plugins
(and for every plugin in this alpha), Revoke and All plugins off stop its
jobs. The registry's review refuses programs that command vehicles any
other way.

The protected safety layer (armed state, failsafes, who is flying, Revoke
and All plugins off) stays on top of everything, as for every plugin.

### In Rust

`crates/mavcraft-plugins` has the protocol (`native_api`: methods, events,
error codes, limits, the types) and a small blocking client. A program
depends on it without MavCraft's host side:

```toml
[dependencies]
mavcraft-plugins = { git = "https://github.com/uavmatrix/mavcraft", default-features = false }
```

```rust
use mavcraft_plugins::native_api::{event, method, Client};

let (client, events) = Client::stdio();
let hello = client.hello()?;
client.call(method::TELEMETRY_SUBSCRIBE, serde_json::json!({ "fields": ["alt_rel"] }))?;
for ev in events {
    match ev.method.as_str() {
        event::TELEMETRY => { /* ev.params: TelemetryFrame */ }
        event::SHUTDOWN => break,
        _ => {}
    }
}
```

`plugins/example-native-hello` is a complete example: it says hello,
follows each drone's height and shows a pop-up when one climbs past 10 m.
Build it with `./build.sh` (the program for this computer goes under
`bin/`), then Plugins › Load from folder, and turn on App › Plugins › Run
unverified full-access plugins. Any language works: the protocol is lines of
JSON on stdin and stdout.

### The Agent MCP

The Agent MCP lets AI agents on this computer (Claude Code, Claude Desktop,
any MCP client) read the fleet and fly simulators through MavCraft. It was
built into MavCraft until it moved to the registry as an official
full-access plugin (By UAVmatrix): a program that serves the MCP tools on
127.0.0.1 with a bearer token kept in its data folder, and with `--stdio`
forwards a client's stdio to the running instance. It reaches MavCraft only
through this host API (`flight.*`, `settings.get`, `status.set`), so its
flight commands go through the same gate and supervisor as every plugin's:
each drone is allowed on its page under **Flight access**, and the
pilot's limits hold. Its page shows the address and copy buttons for the
client configurations (`status.set`; the token is only in the copied text).
The token is kept in `server.json` in its data folder; to renew it, stop
the plugin, delete that file and start it again. It needs host API
revision 2.

Older installs: MavCraft drops the old built-in entry at the first start of
this version and says once where it went (Plugins › By UAVmatrix). The
Agent control limits carry over as the limits for flying plugins. The old
port, default level and per-vehicle levels are not carried over: the
plugin's port is a setting on its page, and each drone is allowed again
under its Flight access. Clients set up with the old `mavcraft --mcp-stdio`
command or the old token must be set up again with the plugin's
configuration.

`mavcraft-plugin check` checks each program (there, at most 64 MB, built for
the computer it is listed for); `pack` keeps their executable bit and writes
`<out>.mcplugin.files.json`, the SHA-256 of every file, for the registry
entry's `files`. Full-access packages may be up to 160 MB (400 MB unpacked).

## The SDK

MavCraft serves the SDK to every UI plugin, so a page needs only:

```html
<link rel="stylesheet" href="_sdk/mavcraft.css" />
<script src="_sdk/mavcraft.js"></script>
<script src="main.js" defer></script>
```

`_sdk/mavcraft.css` gives the MavCraft look (CSS variables `--bg`, `--panel`,
`--fg`, `--primary`... that follow the pilot's theme, and the classes
`mc-title`, `mc-num`, `mc-dim`, `mc-chip`, `mc-btn`). Types are in
`packages/plugin-sdk/mavcraft.d.ts`.

```js
const mc = window.mavcraft;
const info = await mc.ready; // { api, plugin, gadget: { id, instance, config }, lang, look, units }

// Active vehicle, at most 4 times a second while the gadget is shown.
const stop = mc.telemetry.subscribe(["lat", "lon", "armed", "mode"], (u) => {
  // u.vehicle: { sysid, name, class, firmware, sim } | null; u.values: { lat, lon, armed, mode }
});
const fleet = await mc.vehicles(); // [{ sysid, name, class, firmware, armed, sim, active, lat, lon }]

const r = await mc.net.fetch("https://api.example.com/x?lat=59.9"); // { status, ok, contentType, text(), json() }
// POST a form or JSON (at most 64 KB). No redirects are followed.
await mc.net.fetch("https://api.example.com/search", { method: "POST", body: "q=ENOR", contentType: "application/x-www-form-urlencoded" });
await mc.storage.set({ last: 1 }); const saved = await mc.storage.get();
await mc.notify("Rain in 20 minutes", "warn"); // info | ok | warn | error
await mc.gadget.setConfig({ lead: 30 }); const cfg = await mc.gadget.config();
mc.on("config", (c) => {}); mc.on("look", (look) => {}); mc.on("lang", (lang) => {});
mc.t({ en: { hi: "Hi {name}" }, nb: { hi: "Hei {name}" } }, "hi", { name: "DF3" });

// params.propose: read, then suggest; the pilot reviews it in Parameters and presses Write.
const v = await mc.params.get(["RTL_ALT", "WPNAV_SPEED"]); // { RTL_ALT: 1500, WPNAV_SPEED: null }
// Names and units as you ask; a release that renamed one (RTL_ALT_M) gets its own name and unit.
await mc.params.propose({ RTL_ALT: 3000 }, "Higher return over the trees"); // { id, changes }
// mission.propose: MAV_CMD numbers; items after home (Plan adds the home row).
// lat/lon are required for commands with a position, alt for those with a height;
// frame is 3 (above home) unless given, or 2 for commands with neither (speed, RTL).
// Proposals come from plugins in the main window; a pop-out frame is refused.
const plan = await mc.mission.get(); // [{ command, frame, lat, lon, alt, params }], without home
await mc.mission.propose([{ command: 22, lat: 59.91, lon: 10.75, alt: 20 }, { command: 16, lat: 59.92, lon: 10.75, alt: 30 }], "Survey start");

// map.layer: draw on a live [[map_layers]] entry, on the 2D, 3D and pop-out maps alike.
// properties: name, description (the card on click), stroke, stroke-width,
// stroke-dasharray, fill, fill-opacity. Each set replaces the layer; 2 MB at most.
await mc.map.set("notams", { type: "FeatureCollection", features: [/* ... */] });
await mc.map.clear("notams");
const v = await mc.map.view(); // { lat, lon, zoom } of the main window's map (2D or 3D), or null; for "where is the pilot looking" without GPS

// plan.check: the plan now and after each edit (debounced), with the route
// as flown: path [{ t, lat, lon, amsl, agl }], start (ms), duration (s).
mc.on("plan", async (plan) => {
  if (!plan) return;
  // levels block | caution | info; at most 50; shown in Plan's airspace check,
  // and a block makes Write warn (never refuse).
  const r = await mc.plan.report(plan.key, [{ level: "block", text: "R-102 active 10:00-12:00", at: { lat: 59.9, lon: 10.7 } }]);
  // r.current is false when the plan changed meanwhile: a new "plan" event follows.
});
await mc.plan.watch();

// preflight.item: one automatic row, named after the plugin. "bad" counts as not passed.
await mc.preflight.set({ level: "ok", value: "Nothing on the route", detail: "Updated 10:02" });
await mc.preflight.set(null); // remove it
```

Telemetry fields: `lat lon alt_rel alt_msl has_position heading groundspeed
airspeed climb roll pitch yaw throttle armed mode battery_voltage
battery_current battery_remaining gps_fix gps_sats gps_hdop press_abs`.
Distances are metres, speeds m/s, angles degrees; convert with `info.units`
if you show them.

A call the plugin has no permission for is refused with an error that names
the permission. A plugin that is turned off gets nothing.

## The sandbox

A UI plugin page is served from `mcplugin://localhost/<id>/` (on Windows
`http://mcplugin.localhost/<id>/`) and shown in
`<iframe sandbox="allow-scripts">`: an opaque origin, no cookies or
localStorage, no Tauri API, no access to the MavCraft window. Its CSP allows
only its own files: `connect-src 'none'`, no frames, no remote scripts. All
network goes through `net.fetch`, which MavCraft checks against `[net]`.

## Try it

1. Write the plugin in a folder.
2. In MavCraft, Plugins › **Load from folder…** and pick it. It shows as
   **Unverified** and runs only with a simulator, the demo or a log replay,
   unless the pilot turns on "Unverified plugins on real drones" in App ›
   Plugins.
3. Add its gadget from the Fly view's **Gadget** menu.

Start MavCraft with `--no-plugins` (safe start) to run with every plugin off.
App › Plugins › **All plugins off** does the same while it runs.

## Publish

1. `mavcraft-plugin check <dir>` and `mavcraft-plugin pack <dir> out.mcplugin`
   (reproducible zip; `cargo run -p mavcraft-plugins --bin mavcraft-plugin`).
2. Open a pull request on uavmatrix/mavcraft-plugins adding
   `plugins/<id>/listing.json` that points at your repo, tag and commit.
3. Its checks build the package from that commit. When it merges, the
   registry signs the new `index.json` (Ed25519) and MavCraft picks it up
   within the hour. Nothing installs by itself: pilots install and update, and
   updates wait until every drone is disarmed.

Community plugins always show a warning the pilot must tick before
installing. A plugin can be blocked from the registry; MavCraft then turns it
off (command plugins at once, others at the next disarm).

## Registry format

`index-v2.json` (`format = 1`) lists `plugins` (`section`, `reviewed`,
`manifest`, `package { url, sha256, size, files? }`, `commit`, `published`) and
`blocked` ids. `index-v2.json.sig` is the base64 Ed25519 signature of the exact
bytes. MavCraft reads each entry on its own and leaves out one it can't read
(a field or permission from a newer MavCraft), never the whole list. The
older `index.json` is still published for MavCraft builds from before that,
which refuse the whole list over one such entry: it holds only the entries
they can read. `files` maps each path in the package to its SHA-256, so the
signature covers every file; MavCraft checks them after unpacking (nothing
missing, changed or extra), and a full-access plugin can't be installed
without them. The app ships the registry's public keys in
`crates/mavcraft-plugins/src/registry.rs` (`KEYS`) and rejects anything not
signed by one of them.
