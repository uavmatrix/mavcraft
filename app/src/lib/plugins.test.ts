import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));

import { addedPerms, listings, pluginName, sortedPerms, usePlugins, worksWith, type InstalledPlugin, type IndexView, type Manifest, type PluginsState } from "./plugins";
import { _test } from "./pluginHost";

function manifest(p: Partial<Manifest> = {}): Manifest {
  return {
    id: "dev.example.x",
    name: "X",
    version: "1.0.0",
    api: 1,
    kind: "ui",
    author: "a",
    license: "MIT",
    description: "d",
    category: "tools",
    entry: "index.html",
    permissions: ["telemetry.read", "gadget"],
    net: { domains: [] },
    gadgets: [{ id: "g", name: "G", width: 240, height: 140 }],
    vehicles: [],
    firmware: [],
    i18n: { nb: { name: "Iks" } },
    ...p,
  };
}

function installed(m: Manifest, p: Partial<InstalledPlugin> = {}): InstalledPlugin {
  return { id: m.id, version: m.version, source: "registry", enabled: true, acked: [...m.permissions], installedAt: 0, manifest: m, problem: null, runs: true, ...p };
}

function state(p: Partial<PluginsState> = {}): PluginsState {
  return { safe: false, allOff: false, allowUnverified: false, api: 1, version: "0.1.0", installed: [], builtins: [], ...p };
}

function index(entries: Manifest[], p: Partial<IndexView> = {}): IndexView {
  return { entries: entries.map((m) => ({ section: m.id.startsWith("com.uavmatrix") ? "official" : "community", reviewed: true, manifest: m })), blocked: [], fetched: 0, error: null, ...p };
}

describe("plugin listings", () => {
  it("merges built-ins, the registry and what is installed, one card each", () => {
    const mcp = manifest({ id: "com.uavmatrix.agent-mcp", kind: "native", permissions: ["telemetry.read", "local.server", "flight.command"] });
    const rain = manifest({ id: "com.uavmatrix.rain-watch" });
    const hello = manifest({ id: "dev.example.hello" });
    const side = manifest({ id: "dev.me.mine" });
    const l = listings(
      state({ builtins: [mcp], installed: [installed(rain), installed(side, { source: "sideload" })] }),
      index([mcp, rain, hello], { blocked: ["dev.example.hello"] }),
    );
    expect(l.map((x) => x.manifest.id)).toEqual(["com.uavmatrix.agent-mcp", "com.uavmatrix.rain-watch", "dev.example.hello", "dev.me.mine"]);
    expect(l[0].section).toBe("official");
    expect(l[1].installed?.id).toBe("com.uavmatrix.rain-watch");
    expect(l[2].section).toBe("community");
    expect(l[2].blocked).toBe(true);
    // A plugin from a folder is never "reviewed" and always "Unverified".
    expect(l[3]).toMatchObject({ section: "community", reviewed: false, unverified: true });
  });

  it("offers an update only for a newer registry version, and names the new permissions", () => {
    const v1 = manifest({ version: "1.2.0" });
    const v2 = manifest({ version: "1.10.0", permissions: ["telemetry.read", "gadget", "net"] });
    const [l] = listings(state({ installed: [installed(v1)] }), index([v2]));
    expect(l.update?.version).toBe("1.10.0");
    expect(addedPerms(l)).toEqual(["net"]);
    const [same] = listings(state({ installed: [installed(v2)] }), index([v1]));
    expect(same.update).toBeNull();
  });
});

describe("plugin manifests", () => {
  it("shows the worst permission first", () => {
    expect(sortedPerms(manifest({ permissions: ["gadget", "flight.command", "net"] }))[0]).toBe("flight.command");
  });

  it("uses the translated name when there is one", () => {
    const m = manifest();
    expect(pluginName(m, "nb")).toBe("Iks");
    expect(pluginName(m, "nb-NO")).toBe("Iks");
    expect(pluginName(m, "de")).toBe("X");
  });

  it("knows which drones a plugin works with", () => {
    const m = manifest({ vehicles: ["copter", "plane"], firmware: ["ardupilot"] });
    expect(worksWith(m, { class: "multirotor", firmware: "ardupilot" })).toBe(true);
    expect(worksWith(m, { class: "rover", firmware: "ardupilot" })).toBe(false);
    expect(worksWith(m, { class: "plane", firmware: "px4" })).toBe(false);
    expect(worksWith(m, null)).toBe(true);
    expect(worksWith(manifest(), { class: "sub", firmware: "ardupilot" })).toBe(true);
  });
});

describe("plugin broker", () => {
  const m = manifest({ id: "dev.example.b", permissions: ["gadget"] });
  const frame = () => ({ win: {} as Window, ctx: { pluginId: m.id, gadget: { id: "g", instance: "i" }, getConfig: () => ({ a: 1 }) }, subs: new Map(), window: { start: 0, n: 0 } });

  beforeEach(() => usePlugins.setState({ state: state({ installed: [installed(m)] }) }));

  it("answers hello with data only (no functions, so it can be posted)", async () => {
    const v = await _test.handle(frame(), "hello", null);
    expect(() => structuredClone(v)).not.toThrow();
    expect(v).toMatchObject({ api: 1, plugin: { id: m.id }, gadget: { id: "g", config: { a: 1 } } });
  });

  it("refuses what the plugin didn't ask for", async () => {
    await expect(_test.handle(frame(), "telemetry.subscribe", { key: "1", fields: ["lat"] })).rejects.toThrow(/telemetry\.read/);
    await expect(_test.handle(frame(), "net.fetch", { url: "https://example.com" })).rejects.toThrow(/net/);
    await expect(_test.handle(frame(), "notify", { text: "x" })).rejects.toThrow(/notify/);
    await expect(_test.handle(frame(), "gadget.config", null)).resolves.toEqual({ a: 1 });
  });

  it("refuses everything once the plugin is off, or its permission wasn't agreed to", async () => {
    usePlugins.setState({ state: state({ installed: [installed(m, { runs: false })] }) });
    await expect(_test.handle(frame(), "gadget.config", null)).rejects.toThrow();
    usePlugins.setState({ state: state({ installed: [installed(m, { acked: [] })] }) });
    await expect(_test.handle(frame(), "gadget.config", null)).rejects.toThrow(/gadget/);
  });
});
