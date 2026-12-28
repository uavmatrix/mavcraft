import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));

import {
  addedPerms,
  compareVersions,
  isVoicePack,
  keptVersion,
  listings,
  pluginAdds,
  pluginName,
  pluginSearchText,
  sortedPerms,
  unverifiedMayRun,
  usePlugins,
  worksWith,
  type InstalledPlugin,
  type IndexView,
  type Manifest,
  type PluginsState,
} from "./plugins";
import { _test, values } from "./pluginHost";
import { live, useApp } from "./store";
import { useFleet } from "./fleet";
import type { FleetVehicle } from "./core";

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

function installed(
  m: Manifest,
  p: Partial<InstalledPlugin> = {},
): InstalledPlugin {
  return {
    id: m.id,
    version: m.version,
    source: "registry",
    enabled: true,
    acked: [...m.permissions],
    installedAt: 0,
    manifest: m,
    problem: null,
    runs: true,
    ...p,
  };
}

function state(p: Partial<PluginsState> = {}): PluginsState {
  return {
    safe: false,
    allOff: false,
    allowUnverified: false,
    api: 1,
    version: "0.1.0",
    installed: [],
    builtins: [],
    ...p,
  };
}

function index(entries: Manifest[], p: Partial<IndexView> = {}): IndexView {
  return {
    entries: entries.map((m) => ({
      section: m.id.startsWith("com.uavmatrix") ? "official" : "community",
      reviewed: true,
      manifest: m,
    })),
    blocked: [],
    fetched: 0,
    error: null,
    ...p,
  };
}

describe("plugin listings", () => {
  it("merges built-ins, the registry and what is installed, one card each", () => {
    const mcp = manifest({
      id: "com.uavmatrix.agent-mcp",
      kind: "native",
      permissions: ["telemetry.read", "local.server", "flight.command"],
    });
    const rain = manifest({ id: "com.uavmatrix.rain-watch" });
    const hello = manifest({ id: "dev.example.hello" });
    const side = manifest({ id: "dev.me.mine" });
    const l = listings(
      state({
        builtins: [mcp],
        installed: [installed(rain), installed(side, { source: "sideload" })],
      }),
      index([mcp, rain, hello], { blocked: ["dev.example.hello"] }),
    );
    expect(l.map((x) => x.manifest.id)).toEqual([
      "com.uavmatrix.agent-mcp",
      "com.uavmatrix.rain-watch",
      "dev.example.hello",
      "dev.me.mine",
    ]);
    expect(l[0].section).toBe("official");
    expect(l[1].installed?.id).toBe("com.uavmatrix.rain-watch");
    expect(l[2].section).toBe("community");
    expect(l[2].blocked).toBe(true);
    // A plugin from a folder is never "reviewed" and always "Unverified".
    expect(l[3]).toMatchObject({
      section: "community",
      reviewed: false,
      unverified: true,
    });
  });

  it("keeps a plugin whose manifest can't be read, with the reason", () => {
    const side = installed(manifest({ id: "dev.me.mine" }), { source: "sideload", manifest: null, problem: "plugin.toml: expected `=`" });
    const [l] = listings(state({ installed: [side] }), index([]));
    expect(l.manifest).toMatchObject({ id: "dev.me.mine", name: "dev.me.mine", permissions: [] });
    expect(l.installed?.problem).toBe("plugin.toml: expected `=`");
    expect(l.unverified).toBe(true);
  });

  it("offers an update only for a newer registry version, and names the new permissions", () => {
    const v1 = manifest({ version: "1.2.0" });
    const v2 = manifest({
      version: "1.10.0",
      permissions: ["telemetry.read", "gadget", "net"],
    });
    const [l] = listings(state({ installed: [installed(v1)] }), index([v2]));
    expect(l.update?.version).toBe("1.10.0");
    expect(addedPerms(l)).toEqual(["net"]);
    // The page describes what is installed: the update's permissions aren't granted yet.
    expect(l.manifest.version).toBe("1.2.0");
    expect(l.manifest.permissions).not.toContain("net");
    const [same] = listings(state({ installed: [installed(v2)] }), index([v1]));
    expect(same.update).toBeNull();
  });

  it("calls going back to the newer version an update, not a roll back", () => {
    const [v1, v2] = [manifest({ version: "1.9.0" }), manifest({ version: "1.10.0" })];
    const kept = (m: Manifest, previous: string | null, idx: Manifest[], p: Partial<InstalledPlugin> = {}) =>
      keptVersion(listings(state({ installed: [installed(m, { previous, ...p })] }), index(idx))[0]);
    expect(kept(v2, null, [v2])).toBeNull();
    expect(kept(v2, "1.9.0", [v2])).toEqual({ v: "1.9.0", newer: false });
    // Rolled back: the kept version is the newer one. Update offers it already, unless the registry can't be reached.
    expect(kept(v1, "1.10.0", [v2])).toBeNull();
    expect(kept(v1, "1.10.0", [])).toEqual({ v: "1.10.0", newer: true });
    expect(kept(v2, "1.9.0", [v2], { source: "sideload" })).toBeNull();
  });
});

describe("plugin versions", () => {
  it("follow semver precedence, pre-releases included", () => {
    expect(compareVersions("1.0.0-beta.2", "1.0.0-beta.1")).toBeGreaterThan(0);
    expect(compareVersions("1.0.0", "1.0.0-beta.2")).toBeGreaterThan(0);
    expect(compareVersions("1.0.0-beta.10", "1.0.0-beta.9")).toBeGreaterThan(0);
    expect(compareVersions("1.0.0-alpha", "1.0.0-alpha.1")).toBeLessThan(0);
    expect(
      compareVersions("1.0.0-alpha.beta", "1.0.0-alpha.1"),
    ).toBeGreaterThan(0);
    expect(compareVersions("1.10.0", "1.9.9")).toBeGreaterThan(0);
    expect(compareVersions("1.0.0+build.5", "1.0.0")).toBe(0);
  });

  it("offer a stable release over the beta that is installed", () => {
    const beta = manifest({ version: "1.0.0-beta.1" });
    const [l] = listings(
      state({ installed: [installed(beta)] }),
      index([manifest({ version: "1.0.0" })]),
    );
    expect(l.update?.version).toBe("1.0.0");
  });
});

describe("plugin telemetry", () => {
  it("sends attitude in degrees, yaw 0-360", () => {
    live.t = {
      roll: Math.PI / 6,
      pitch: -Math.PI / 12,
      yaw: -Math.PI / 2,
      alt_rel: 12,
    } as never;
    const v = values(["roll", "pitch", "yaw", "alt_rel"]) as Record<
      string,
      number
    >;
    expect(v.roll).toBeCloseTo(30);
    expect(v.pitch).toBeCloseTo(-15);
    expect(v.yaw).toBeCloseTo(270);
    expect(v.alt_rel).toBe(12);
    live.t = null;
  });
});

describe("plugin manifests", () => {
  it("shows the worst permission first", () => {
    expect(
      sortedPerms(
        manifest({ permissions: ["gadget", "flight.command", "net"] }),
      )[0],
    ).toBe("flight.command");
  });

  it("uses the translated name when there is one", () => {
    const m = manifest();
    expect(pluginName(m, "nb")).toBe("Iks");
    expect(pluginName(m, "nb-NO")).toBe("Iks");
    expect(pluginName(m, "de")).toBe("X");
  });

  it("knows which drones a plugin works with", () => {
    const m = manifest({
      vehicles: ["copter", "plane"],
      firmware: ["ardupilot"],
    });
    expect(worksWith(m, { class: "copter", firmware: "ardupilot" })).toBe(true);
    // A QuadPlane is "vtol", a traditional helicopter "heli": not plane / copter.
    expect(
      worksWith(m, {
        class: "plane",
        firmware: "ardupilot",
        vtol: "yes",
        mav_type: 1,
      }),
    ).toBe(false);
    expect(
      worksWith(manifest({ vehicles: ["vtol"] }), {
        class: "plane",
        firmware: "px4",
        vtol: "yes",
        mav_type: 22,
      }),
    ).toBe(true);
    expect(
      worksWith(m, {
        class: "copter",
        firmware: "ardupilot",
        vtol: "no",
        mav_type: 4,
      }),
    ).toBe(false);
    expect(
      worksWith(manifest({ vehicles: ["heli"] }), {
        class: "copter",
        firmware: "ardupilot",
        vtol: "no",
        mav_type: 4,
      }),
    ).toBe(true);
    expect(worksWith(m, { class: "rover", firmware: "ardupilot" })).toBe(false);
    expect(worksWith(m, { class: "plane", firmware: "px4" })).toBe(false);
    expect(worksWith(m, null)).toBe(true);
    expect(worksWith(manifest(), { class: "sub", firmware: "ardupilot" })).toBe(
      true,
    );
  });
});

describe("plugin broker", () => {
  const m = manifest({ id: "dev.example.b", permissions: ["gadget"] });
  const frame = () => ({
    win: {} as Window,
    ctx: {
      pluginId: m.id,
      gadget: { id: "g", instance: "i" },
      getConfig: () => ({ a: 1 }),
    },
    subs: new Map(),
    window: { start: 0, n: 0 },
    ready: false,
    queue: [],
    plan: false,
    port: null,
  });

  beforeEach(() =>
    usePlugins.setState({ state: state({ installed: [installed(m)] }) }),
  );

  it("answers hello with data only (no functions, so it can be posted)", async () => {
    const v = await _test.handle(frame(), "hello", null);
    expect(() => structuredClone(v)).not.toThrow();
    expect(v).toMatchObject({
      api: 1,
      plugin: { id: m.id },
      gadget: { id: "g", config: { a: 1 } },
    });
  });

  it("refuses what the plugin didn't ask for", async () => {
    await expect(
      _test.handle(frame(), "telemetry.subscribe", {
        key: "1",
        fields: ["lat"],
      }),
    ).rejects.toThrow(/telemetry\.read/);
    await expect(
      _test.handle(frame(), "net.fetch", { url: "https://example.com" }),
    ).rejects.toThrow(/net/);
    await expect(
      _test.handle(frame(), "notify", { text: "x" }),
    ).rejects.toThrow(/notify/);
    await expect(_test.handle(frame(), "gadget.config", null)).resolves.toEqual(
      { a: 1 },
    );
  });

  it("refuses everything once the plugin is off, or its permission wasn't agreed to", async () => {
    usePlugins.setState({
      state: state({ installed: [installed(m, { runs: false })] }),
    });
    await expect(
      _test.handle(frame(), "gadget.config", null),
    ).rejects.toThrow();
    usePlugins.setState({
      state: state({ installed: [installed(m, { acked: [] })] }),
    });
    await expect(_test.handle(frame(), "gadget.config", null)).rejects.toThrow(
      /gadget/,
    );
  });
});

describe("what a plugin adds", () => {
  it("lists settings first, then every gadget with a link, then the rest", () => {
    const m = manifest({
      kind: "native",
      gadgets: [
        { id: "g", name: "G", width: 240, height: 140 },
        { id: "h", name: "H", width: 240, height: 140 },
      ],
      adds: [
        { id: "chip", kind: "chip", name: "Chip", place: "Top bar" },
        {
          id: "warn",
          kind: "gadget",
          name: "Warning gadget",
          open: "gadget:h",
        },
        {
          id: "settings",
          kind: "settings",
          name: "Settings",
          open: "settings",
        },
      ],
      i18n: { nb: { adds: { chip: "Brikke" }, gadgets: { g: "Gé" } } },
    });
    const list = pluginAdds(m, "en");
    expect(list.map((a) => a.id)).toEqual([
      "settings",
      "warn",
      "gadget:g",
      "chip",
    ]);
    // A gadget the manifest already lists isn't listed twice.
    expect(list.filter((a) => a.open === "gadget:h")).toHaveLength(1);
    expect(list.find((a) => a.id === "gadget:g")?.open).toBe("gadget:g");
    const nb = pluginAdds(m, "nb-NO");
    expect(nb.find((a) => a.id === "chip")?.name).toBe("Brikke");
    expect(nb.find((a) => a.id === "gadget:g")?.name).toBe("Gé");
  });

  it("keeps a gadget listed when only an action links to it, and never clashes with own ids", () => {
    const m = manifest({
      adds: [
        { id: "warning", kind: "action", name: "Warning", open: "gadget:g" },
        { id: "gadget-g", kind: "chip", name: "Chip" },
      ],
    });
    const list = pluginAdds(m, "en");
    expect(list.map((a) => a.id)).toEqual(["gadget:g", "warning", "gadget-g"]);
    expect(new Set(list.map((a) => a.id)).size).toBe(list.length);
  });

  it("works with lists from before [[adds]] existed", () => {
    const m = manifest();
    delete m.adds;
    expect(pluginAdds(m, "en").map((a) => a.open)).toEqual(["gadget:g"]);
    expect(pluginAdds(manifest({ gadgets: [] }), "en")).toEqual([]);
  });

  it("opens a map layer at its own row in the Map drawer", () => {
    const m = manifest({
      gadgets: [],
      map_layers: [
        { id: "n", name: "NOTAMs" },
      ] as unknown as Manifest["map_layers"],
    });
    const a = pluginAdds(m, "en").find((x) => x.id === "map:n");
    expect(a?.open).toBe("drawer:map");
    expect(a?.reveal).toBe('[data-plugin-layer="dev.example.x/n"]');
  });
});

describe("unverified plugins run only without a real drone", () => {
  const v = (sysid: number, p: Partial<FleetVehicle>) =>
    ({ sysid, link: `udpin:0.0.0.0:${14550 + sysid}`, ...p }) as FleetVehicle;
  const base = {
    safe: false,
    allOff: false,
    allowUnverified: false,
    api: 1,
    version: "0.1.0",
    installed: [],
    builtins: [],
  };
  beforeEach(() => {
    usePlugins.setState({ state: base });
    useApp.setState({ demo: false, linkUrl: null });
  });
  it("runs with no drone, simulators and demo drones", () => {
    useFleet.setState({ vehicles: [] });
    expect(unverifiedMayRun()).toBe(true);
    useFleet.setState({
      vehicles: [v(1, { sim: true }), v(2, { on_sim_link: true })],
    });
    expect(unverifiedMayRun()).toBe(true);
  });
  it("stops when a real drone joins, even while the demo runs", () => {
    useApp.setState({ demo: true });
    useFleet.setState({ vehicles: [v(1, { on_sim_link: true }), v(2, {})] });
    expect(unverifiedMayRun()).toBe(false);
  });
  it("runs while a log is replayed, or when the pilot allows unverified plugins", () => {
    useFleet.setState({ vehicles: [v(1, {})] });
    expect(unverifiedMayRun()).toBe(false);
    useApp.setState({ linkUrl: "replay:/logs/flight.tlog" });
    expect(unverifiedMayRun()).toBe(true);
    useApp.setState({ linkUrl: "udpin:0.0.0.0:14550" });
    usePlugins.setState({ state: { ...base, allowUnverified: true } });
    expect(unverifiedMayRun()).toBe(true);
  });
});

describe("plugin list search and voice packs", () => {
  const voice = manifest({ id: "com.example.voice-de", name: "Voice: Deutsch (Ava)", kind: "pack", category: "other", voices: [{ id: "ava", name: "Ava", lang: "de", dir: "voice", sample: "s.mp3" }] });
  const listing = (m: Manifest) => listings(null, { entries: [{ section: "official", reviewed: true, manifest: m }], blocked: [], fetched: 0, error: null })[0];
  const t = (k: string) => k;

  it("tells a voice-only pack from other packs", () => {
    expect(isVoicePack(voice)).toBe(true);
    expect(isVoicePack({ ...voice, themes: [{ id: "a", name: "A", base: "dark", colors: {} } as never] })).toBe(false);
    expect(isVoicePack(manifest({ kind: "pack" }))).toBe(false);
    expect(isVoicePack({ ...voice, kind: "ui" })).toBe(false);
  });

  it("finds a voice by its language in English and in the app's language", () => {
    expect(pluginSearchText(listing(voice), t, "nb")).toContain("german");
    expect(pluginSearchText(listing(voice), t, "nb")).toContain("tysk");
    expect(pluginSearchText(listing(voice), t, "en")).toContain("deutsch");
    expect(pluginSearchText(listing(manifest({ name: "Rain watch" })), t, "en")).toContain("rain watch");
  });
});
