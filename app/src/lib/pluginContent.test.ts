import { beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.fn(async (_cmd: string, _args?: unknown): Promise<unknown> => null);
vi.mock("@tauri-apps/api/core", () => ({ invoke: (c: string, a?: unknown) => invoke(c, a) }));

import { usePlugins, pluginAdds, type InstalledPlugin, type Manifest, type PluginsState } from "./plugins";
import { addChecklist, applyThemeColors, checklistAdded, geojsonShapes, pluginTheme, runningLayers, scriptRefusal, tilesOk, validColor } from "./pluginContent";
import { itemsFor, setItems, usePreflight } from "./preflight";

function pack(p: Partial<Manifest> = {}): Manifest {
  return {
    id: "dev.example.pack",
    name: "Pack",
    version: "1.0.0",
    api: 1,
    kind: "pack",
    author: "a",
    license: "MIT",
    description: "d",
    category: "themes",
    permissions: ["net"],
    net: { domains: ["tiles.example.org"] },
    gadgets: [],
    themes: [{ id: "night", name: "Night", base: "dark", colors: { primary: "#ff0000", bg: "url(x)", nope: "#000" } }],
    map_layers: [
      { id: "zones", name: "Zones", file: "zones.geojson", opacity: 0.8, on: true },
      { id: "sea", name: "Sea", tiles: "https://tiles.example.org/{z}/{x}/{y}.png", opacity: 1, on: false },
    ],
    checklists: [{ id: "c", name: "Club", profiles: ["copter"], items: ["One", "Two"] }],
    vehicles: [],
    firmware: [],
    i18n: { nb: { contents: { night: "Natt" }, checklists: { c: ["En", "To"] } } },
    ...p,
  };
}
const installed = (m: Manifest, p: Partial<InstalledPlugin> = {}): InstalledPlugin => ({ id: m.id, version: m.version, source: "registry", enabled: true, acked: [...m.permissions], installedAt: 0, manifest: m, problem: null, runs: true, ...p });
const state = (installed: InstalledPlugin[]): PluginsState => ({ safe: false, allOff: false, allowUnverified: false, api: 1, version: "0.1.0", installed, builtins: [] });

beforeEach(() => {
  usePreflight.setState({ settings: { lists: {}, warnOnArm: true } });
});

describe("plugin themes", () => {
  it("checks colours as the core does", () => {
    for (const ok of ["#fff", "#ff8800", "#ff880080", "rgb(1, 2, 3)", "rgba(1,2,3,0.5)", "oklch(0.7 0.1 40 / 50%)"]) expect(validColor(ok)).toBe(true);
    for (const bad of ["red", "url(x)", "rgb(1,2,var(--x))", "#ff88", "oklch(1 2 3); --x: 1", "expression(alert(1))"]) expect(validColor(bad)).toBe(false);
  });

  it("applies only while the plugin runs, and only known, valid colours", () => {
    const m = pack();
    expect(pluginTheme(`${m.id}/night`, state([installed(m)]))).toMatchObject({ base: "dark", colors: { primary: "#ff0000" }, css: null });
    expect(pluginTheme(`${m.id}/night`, state([installed(m, { runs: false })]))).toBeNull();
    expect(pluginTheme(`${m.id}/other`, state([installed(m)]))).toBeNull();
    expect(pluginTheme(null, state([installed(m)]))).toBeNull();
  });

  it("takes the last theme's colours off", () => {
    const vars = new Map<string, string>();
    const el = { style: { setProperty: (k: string, v: string) => vars.set(k, v), removeProperty: (k: string) => vars.delete(k), getPropertyValue: (k: string) => vars.get(k) ?? "" } } as unknown as HTMLElement;
    applyThemeColors({ primary: "#f00", bg: "#000" }, el);
    expect(el.style.getPropertyValue("--bg")).toBe("#000");
    applyThemeColors({ primary: "#0f0" }, el);
    expect(el.style.getPropertyValue("--bg")).toBe("");
    expect(el.style.getPropertyValue("--primary")).toBe("#0f0");
  });
});

describe("plugin map layers", () => {
  it("are shown by their own default until the pilot says otherwise", () => {
    const m = pack();
    const l = runningLayers(state([installed(m)]), {});
    expect(l.map((x) => [x.key, x.on])).toEqual([
      [`${m.id}/zones`, true],
      [`${m.id}/sea`, false],
    ]);
    expect(runningLayers(state([installed(m)]), { [`${m.id}/zones`]: false })[0].on).toBe(false);
    expect(runningLayers(state([installed(m, { runs: false })]), {})).toEqual([]);
  });

  it("load tiles only from the plugin's own hosts, over https", () => {
    const m = pack();
    expect(tilesOk(m, "https://tiles.example.org/{z}/{x}/{y}.png")).toBe(true);
    expect(tilesOk(m, "https://evil.example.com/{z}/{x}/{y}.png")).toBe(false);
    expect(tilesOk(m, "http://tiles.example.org/{z}/{x}/{y}.png")).toBe(false);
    expect(tilesOk(pack({ permissions: [] }), "https://tiles.example.org/{z}/{x}/{y}.png")).toBe(false);
  });

  it("reads GeoJSON into checked shapes", () => {
    const shapes = geojsonShapes(
      JSON.stringify({
        type: "FeatureCollection",
        features: [
          { type: "Feature", properties: { name: "Field", stroke: "#00ff00", "fill-opacity": 0.5 }, geometry: { type: "Polygon", coordinates: [[[10, 59], [10.1, 59], [10.1, 59.1], [10, 59]]] } },
          { type: "Feature", properties: { title: "Mast", "marker-color": "javascript:x" }, geometry: { type: "Point", coordinates: [10, 59] } },
          { type: "Feature", properties: {}, geometry: { type: "LineString", coordinates: [[10, 59], [200, 99]] } },
          { type: "Feature", properties: {}, geometry: { type: "MultiLineString", coordinates: [[[10, 59], [11, 60]]] } },
        ],
      }),
    );
    expect(shapes.map((s) => s.kind)).toEqual(["poly", "point", "line"]);
    expect(shapes[0]).toMatchObject({ name: "Field", color: "#00ff00", fillOpacity: 0.5 });
    expect(shapes[0].rings[0][0]).toEqual([59, 10]);
    // A colour that isn't one falls back to the default.
    expect(shapes[1].color).toBe("#f97316");
    expect(geojsonShapes("not json")).toEqual([]);
  });
});

describe("plugin checklists", () => {
  it("adds manual items once, to the lists they fit, in MavCraft's language", () => {
    const m = pack();
    const c = m.checklists![0];
    expect(checklistAdded(m, c)).toBe(false);
    addChecklist(m, c);
    addChecklist(m, c);
    const items = itemsFor("copter").filter((i) => i.id.startsWith("p:"));
    expect(items).toEqual([
      { id: `p:${m.id}:c:0`, kind: "manual", label: "One" },
      { id: `p:${m.id}:c:1`, kind: "manual", label: "Two" },
    ]);
    expect(itemsFor("plane").some((i) => i.id.startsWith("p:"))).toBe(false);
    expect(checklistAdded(m, c)).toBe(true);
    // One item taken out: it can be added again, without doubling the other.
    setItems("copter", itemsFor("copter").filter((i) => i.id !== `p:${m.id}:c:1`));
    expect(checklistAdded(m, c)).toBe(false);
    addChecklist(m, c);
    expect(itemsFor("copter").filter((i) => i.id.startsWith("p:")).length).toBe(2);
  });
});

describe("plugin scripts", () => {
  it("go only on ArduPilot vehicles of the types they are for", () => {
    const s = { id: "s", name: "S", file: "scripts/s.lua", description: "d", vehicles: ["copter"] };
    expect(scriptRefusal(s, null)).toBe("noVehicle");
    expect(scriptRefusal(s, { firmware: "px4", class: "copter" })).toBe("ardupilotOnly");
    expect(scriptRefusal(s, { firmware: "ardupilot", class: "plane" })).toBe("wrongVehicle");
    expect(scriptRefusal(s, { firmware: "ardupilot", class: "copter", mav_type: 4 })).toBe("wrongVehicle");
    expect(scriptRefusal(s, { firmware: "ardupilot", class: "copter", mav_type: 2 })).toBeNull();
    expect(scriptRefusal({ ...s, vehicles: [] }, { firmware: "ardupilot", class: "rover" })).toBeNull();
  });
});

describe("plugin page", () => {
  it("lists every content item with where it ends up", () => {
    usePlugins.setState({ state: state([]) });
    const adds = pluginAdds(pack(), "nb");
    expect(adds.map((a) => [a.id, a.kind, a.name, a.open])).toEqual([
      ["theme:night", "theme", "Natt", "drawer:app"],
      ["map:zones", "map", "Zones", "drawer:map"],
      ["map:sea", "map", "Sea", "drawer:map"],
      ["checklist:c", "checklist", "Club", "drawer:preflight"],
    ]);
  });

  it("reads content through the core", async () => {
    invoke.mockResolvedValueOnce('{"type":"Point","coordinates":[1,2]}');
    const { loadContent } = await import("./plugins");
    await loadContent("dev.example.pack", "zones.geojson");
    expect(invoke).toHaveBeenCalledWith("plugin_content", { id: "dev.example.pack", file: "zones.geojson" });
  });
});
