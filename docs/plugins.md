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
| `pack` | Data only: themes, layouts, map layers, checklists. | Nothing runs. |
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
| `local.server` | listen on 127.0.0.1 (native plugins only) | medium |
| `flight.command` | send typed flight intents through the command gate and supervisor; shown as a red "Flies the drone" badge, and every drone must be allowed separately | high |

There is no permission for raw MAVLink, arming outside the gate, parameters,
links or files.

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
