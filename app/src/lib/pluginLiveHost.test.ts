import { beforeEach, describe, expect, it, vi } from "vitest";

vi.stubGlobal("window", { addEventListener: () => {}, removeEventListener: () => {} });
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null), Channel: class {}, convertFileSrc: (_: string, s: string) => `${s}://localhost/` }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));

import { invoke } from "@tauri-apps/api/core";
import { _test, registerFrame } from "./pluginHost";
import { usePlugins, type InstalledPlugin, type Manifest } from "./plugins";
import { liveShapes, setPreflight, usePluginLive } from "./pluginLive";
import { resetFlyMapViews, setArea, viewKey } from "./flyMapView";

function manifest(p: Partial<Manifest> = {}): Manifest {
  return {
    id: "com.example.notams",
    name: "NOTAMs",
    version: "1.0.0",
    api: 1,
    kind: "ui",
    author: "a",
    license: "MIT",
    description: "d",
    category: "airspace",
    entry: "index.html",
    permissions: ["gadget", "map.layer", "plan.check", "preflight.item"],
    net: { domains: [] },
    gadgets: [{ id: "g", name: "G", width: 240, height: 140 }],
    map_layers: [{ id: "notams", name: "NOTAMs", live: true }, { id: "fixed", name: "Fixed", file: "x.geojson" }],
    vehicles: [],
    firmware: [],
    ...p,
  } as Manifest;
}

const installed = (m: Manifest): InstalledPlugin => ({ id: m.id, version: m.version, source: "registry", enabled: true, acked: [...m.permissions], installedAt: 0, manifest: m, problem: null, runs: true });
const frame = (pluginId: string) => ({ win: { postMessage: () => {} } as unknown as Window, ctx: { pluginId, gadget: { id: "g", instance: "i" } }, subs: new Map(), window: { start: 0, n: 0 }, ready: true, queue: [], plan: false, port: null });
const fc = (features: unknown[]) => ({ type: "FeatureCollection", features });
const square = { type: "Feature", properties: { name: "R-102", description: "Active 10-12", stroke: "#f00", "stroke-dasharray": "4 4" }, geometry: { type: "Polygon", coordinates: [[[10, 59], [10.1, 59], [10.1, 59.1], [10, 59]]] } };

describe("live data calls in the broker", () => {
  const m = manifest();
  beforeEach(() => {
    usePlugins.setState({ state: { safe: false, allOff: false, allowUnverified: false, api: 1, version: "0.1.0", installed: [installed(m)], builtins: [] } as never });
    usePluginLive.setState({ layers: {}, findings: {}, preflight: {}, planKey: "" });
  });

  it("draws on its own live layers only", async () => {
    const f = frame(m.id);
    expect(await _test.handle(f, "map.set", { layer: "notams", geojson: fc([square]) })).toEqual({ shapes: 1 });
    const [s] = liveShapes(`${m.id}/notams`);
    expect(s).toMatchObject({ name: "R-102", body: "Active 10-12", dashed: true });
    await expect(_test.handle(f, "map.set", { layer: "fixed", geojson: fc([]) })).rejects.toThrow(/live map layers/);
    await expect(_test.handle(f, "map.set", { layer: "nope", geojson: fc([]) })).rejects.toThrow(/live map layers/);
    await expect(_test.handle(f, "map.set", { layer: "notams", geojson: { pad: "x".repeat(2_100_000) } })).rejects.toThrow(/2 MB/);
    expect(await _test.handle(f, "map.clear", { layer: "notams" })).toEqual({ shapes: 0 });
    expect(liveShapes(`${m.id}/notams`)).toEqual([]);
  });

  it("refuses the calls without their permission", async () => {
    const bare = manifest({ id: "com.example.bare", permissions: ["gadget"] });
    usePlugins.setState({ state: { ...usePlugins.getState().state!, installed: [installed(bare)] } });
    const f = frame(bare.id);
    await expect(_test.handle(f, "map.set", { layer: "notams", geojson: fc([]) })).rejects.toThrow(/map\.layer/);
    await expect(_test.handle(f, "plan.watch", null)).rejects.toThrow(/plan\.check/);
    await expect(_test.handle(f, "plan.report", { key: "k", findings: [] })).rejects.toThrow(/plan\.check/);
    await expect(_test.handle(f, "preflight.set", { item: { level: "ok", value: "" } })).rejects.toThrow(/preflight\.item/);
  });

  it("keeps findings only for the plan the plugin was last sent", async () => {
    const f = frame(m.id);
    usePluginLive.setState({ planKey: "k2" });
    expect(await _test.handle(f, "plan.report", { key: "k1", findings: [{ level: "block", text: "old" }] })).toEqual({ current: false });
    expect(usePluginLive.getState().findings).toEqual({});
    expect(await _test.handle(f, "plan.report", { key: "k2", findings: [{ level: "block", text: "R-102" }] })).toEqual({ current: true });
    expect(usePluginLive.getState().findings[m.id].list[0].text).toBe("R-102");
  });

  it("sets and clears its preflight item", async () => {
    const f = frame(m.id);
    await _test.handle(f, "preflight.set", { item: { level: "bad", value: "1 on the route" } });
    expect(usePluginLive.getState().preflight[m.id]).toMatchObject({ level: "bad", value: "1 on the route" });
    await _test.handle(f, "preflight.set", { item: null });
    expect(usePluginLive.getState().preflight[m.id]).toBeUndefined();
  });

  it("refuses findings while no plan is current, and for a plan edited since", async () => {
    const f = frame(m.id);
    expect(await _test.handle(f, "plan.report", { key: "", findings: [{ level: "block", text: "x" }] })).toEqual({ current: false });
    usePluginLive.setState({ planKey: "k2" });
    _test.planChanged();
    expect(usePluginLive.getState().planKey).toBe("");
    expect(await _test.handle(f, "plan.report", { key: "k2", findings: [{ level: "block", text: "x" }] })).toEqual({ current: false });
    expect(usePluginLive.getState().findings).toEqual({});
  });

  it("measures a layer's size in bytes as sent", async () => {
    const f = frame(m.id);
    // Under 2 MB in string length, over it in UTF-8 (3 bytes each).
    const big = fc([{ ...square, properties: { name: "x", description: "€".repeat(800_000) } }]);
    await expect(_test.handle(f, "map.set", { layer: "notams", geojson: big })).rejects.toThrow(/2 MB/);
  });

  it("hands settings (its secrets) only to the page that said hello, over that page's own channel", async () => {
    const sent: { msg: Record<string, unknown>; transfer?: Transferable[] }[] = [];
    const win = { postMessage: (msg: Record<string, unknown>, _t: string, transfer?: Transferable[]) => sent.push({ msg, transfer }) } as unknown as Window;
    vi.mocked(invoke).mockImplementation(async (cmd: string) => (cmd === "plugin_settings_get" ? { values: { key: "s3cret" } } : null) as never);
    const off = registerFrame(win, { pluginId: m.id, gadget: null, service: true });
    const tick = () => new Promise((r) => setTimeout(r, 10));
    _test.onMessage({ source: win, data: { mcp: 1, id: 1, call: "hello", args: {} } } as MessageEvent);
    await tick();
    const hello = sent.find((x) => x.msg.re === 1)!;
    const port = hello.transfer?.[0] as MessagePort;
    expect(port).toBeInstanceOf(MessagePort);
    const got: Record<string, unknown>[] = [];
    port.onmessage = (e) => got.push(e.data);
    _test.onMessage({ source: win, data: { mcp: 1, id: 2, call: "settings.get", args: null } } as MessageEvent);
    await tick();
    await tick();
    expect(sent.some((x) => x.msg.re === 2)).toBe(false);
    expect(got[0]).toMatchObject({ re: 2, ok: true, value: { key: "s3cret" } });
    // Another document in the frame says hello: it gets nothing, and the frame is done.
    _test.onMessage({ source: win, data: { mcp: 1, id: 3, call: "hello", args: {} } } as MessageEvent);
    await tick();
    expect(sent.find((x) => x.msg.re === 3)?.msg.ok).toBe(false);
    expect([..._test.frames].some((x) => x.win === win)).toBe(false);
    port.close();
    off();
  });

  it("drops what a plugin showed when its last frame goes", () => {
    const off = registerFrame({ postMessage: () => {} } as unknown as Window, { pluginId: m.id, gadget: null, service: true });
    setPreflight(m.id, { level: "bad", value: "x", at: 0 });
    off();
    expect(usePluginLive.getState().preflight[m.id]).toBeUndefined();
  });

  it("tells where the map looks (map.view) and passes a POST on to the fetch", async () => {
    const f = frame(m.id);
    resetFlyMapViews();
    expect(await _test.handle(f, "map.view", {})).toBeNull();
    // The pop-out map window's view isn't the main map's.
    setArea(viewKey(true), { center: [10, 20], zoom: 5, centered: "" });
    expect(await _test.handle(f, "map.view", {})).toBeNull();
    setArea(viewKey(false), { center: [59.95, 10.95], zoom: 9, centered: "" });
    expect(await _test.handle(f, "map.view", {})).toEqual({ lat: 59.95, lon: 10.95, zoom: 9 });
    const withNet = manifest({ permissions: [...m.permissions, "net"], net: { domains: ["notams.example.com"] } });
    usePlugins.setState({ state: { safe: false, allOff: false, allowUnverified: false, api: 1, version: "0.1.0", installed: [installed(withNet)], builtins: [] } as never });
    vi.mocked(invoke).mockClear();
    await _test.handle(f, "net.fetch", { url: "https://notams.example.com/s", method: "POST", body: "a=1", contentType: "application/x-www-form-urlencoded" });
    expect(vi.mocked(invoke)).toHaveBeenCalledWith("plugin_fetch", { id: m.id, url: "https://notams.example.com/s", method: "POST", body: "a=1", contentType: "application/x-www-form-urlencoded" });
  });
});
