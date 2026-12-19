# MavCraft plugins (host API 1)

Plugins add gadgets, map data, tools and even flight behaviour to MavCraft GCS
without changing the app. This page is for people who write them.

- Our own plugins live in this repo under `plugins/` (the Agent MCP is
  `plugins/mcp`).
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
| `native` | Built into MavCraft and turned on by installing it (the Agent MCP). | Inside MavCraft; only UAVmatrix ships these. |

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
built-in plugin, whose settings are shown on its page. The buttons work while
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
| `net` | GET https URLs on the domains in `[net]`, through MavCraft | medium |
| `service` | run a page with no window (`service = "service.html"`) while the plugin is on, in the main window: it can watch telemetry and answer the plugin's commands without a gadget shown | medium |
| `params.propose` | read the shown vehicle's parameters and propose new values: the pilot gets a card, Review puts them into Parameters as unsaved edits marked with the plugin's name, and only Write sends them | medium |
| `mission.propose` | read the plan and propose a mission: Review puts it into Plan as unsaved edits; only Write sends it | medium |
| `ui.replace` | show one of its gadgets full size in place of a built-in view (`[[replaces]]`, ui plugins), only once the pilot turns that on; see [Replacing a view](#replacing-a-view) | medium |
| `local.server` | listen on 127.0.0.1 (native plugins only) | medium |
| `vehicle.scripts` | offer Lua scripts (`[[scripts]]`) the pilot can install on the flight controller; only when they press Install, while every drone is disarmed, after a confirm | high |
| `flight.command` | send typed flight intents through the command gate and supervisor; shown as a red "Flies the drone" badge, and every drone must be allowed separately | high |

There is no permission for raw MAVLink, arming outside the gate, parameters,
links or files.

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

[i18n.nb]
contents = { night-ops = "Nattoperasjon" }
checklists = { club = ["Vindpølse sjekket", "Observatør orientert"] }
```

Themes apply only while their plugin runs (safe start shows the plain look).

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

`index.json` (`format = 1`) lists `plugins` (`section`, `reviewed`,
`manifest`, `package { url, sha256, size }`, `commit`, `published`) and
`blocked` ids. `index.json.sig` is the base64 Ed25519 signature of the exact
bytes. The app ships the registry's public keys in
`crates/mavcraft-plugins/src/registry.rs` (`KEYS`) and rejects anything not
signed by one of them.
