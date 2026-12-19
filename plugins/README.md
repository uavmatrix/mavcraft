# MavCraft's own plugins

Plugins made by UAVmatrix live here, one folder each, and are listed in the
"By UAVmatrix" section of the Plugins page. They are built and tested in this
repository's CI against the current host API.

| Folder | Plugin | Kind |
| --- | --- | --- |
| `example-line-sensor/` | Example driver in Rust (WebAssembly): reads `DIST,<metres>` lines from a serial sensor and publishes the distance. Build with `./build.sh`; load it with Plugins › Load from folder. | driver |
| `example-native-hello/` | Example full-access plugin: a small Rust program that says hello, follows each drone's height over the host API (JSON-RPC on stdin/stdout) and shows a pop-up when one climbs past 10 m. Build with `./build.sh`; load it with Plugins › Load from folder and turn on App › Plugins › Run unverified full-access plugins. | native (full access) |
| `example-orbit/` | Example flying plugin: a gadget whose "Orbit here" button sends a typed plan (orbit, then hold) through the command gate and supervisor. Load it with Plugins › Load from folder, then grant it a simulator under Flight access on its page. | ui |

The Agent MCP (a local Model Context Protocol server that lets AI agents
read the fleet and fly simulators through the command gate) was built in
here until it became a full-access plugin in the registry:
`plugins/com.uavmatrix.agent-mcp` (listing, and its program's source in
`source/`) of https://github.com/uavmatrix/mavcraft-plugins. It talks to MavCraft only
through the host API (`crates/mavcraft-plugins/src/native_api.rs`), and its
flight commands go through the same gate and supervisor as every other
flying plugin's.

A native plugin with `[native] program` and `system.full` is a full-access
program of its own that MavCraft starts as a child process (see
`docs/plugins.md`). It is turned on and off from the Plugins page like any
other; its `plugin.toml` is what the Plugins page and the install dialog
show. Everything else (community plugins, the example in
the registry) is a UI plugin or a pack: see `docs/plugins.md` and the
registry at https://github.com/uavmatrix/mavcraft-plugins.
