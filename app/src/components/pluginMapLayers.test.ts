// Plugin shapes act the same on the 2D and 3D maps.
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginsState } from "../lib/plugins";
import type { Shape } from "../lib/pluginContent";
import { usePlugins } from "../lib/plugins";
import { setLiveLayer } from "../lib/pluginLive";

const seen = vi.hoisted(() => ({ items: [] as Record<string, unknown>[], cards: [] as string[], styles: [] as Record<string, unknown>[] }));

vi.mock("leaflet", () => {
  const layer = () => ({ bindTooltip: vi.fn(), addTo: vi.fn(), remove: vi.fn(), addLayer: vi.fn() });
  const shape = (_at: unknown, style: Record<string, unknown>) => (seen.styles.push(style), layer());
  const popup = { setLatLng: () => popup, setContent: (html: string) => (seen.cards.push(html), popup), openOn: () => popup, on: vi.fn() };
  return { default: { layerGroup: layer, polygon: shape, polyline: shape, circleMarker: shape, popup: () => popup } };
});
vi.mock("@cesium/engine", () => ({ Credit: class {}, ImageryLayer: class {}, UrlTemplateImageryProvider: class {} }));
vi.mock("./map3d/extras3d", () => ({
  Draw3D: class {
    set(items: Record<string, unknown>[]) {
      seen.items = items;
      return false;
    }
    remove() {}
  },
}));

const { pluginMapLayer } = await import("./pluginMapLayer");
const { pluginLayers3d } = await import("./map3d/pluginLayers3d");

const shape = (kind: Shape["kind"], ring: [number, number][], dashed: boolean): Shape => ({ kind, rings: [ring], name: "A1", body: "Crane", color: "#f00", fill: "#f00", fillOpacity: 0.2, width: 2, dashed });
const square: [number, number][] = [
  [0, 0],
  [0, 10],
  [10, 10],
  [10, 0],
];
const flush = () => new Promise((r) => setTimeout(r));

beforeEach(() => {
  Object.assign(seen, { items: [], cards: [], styles: [] });
  const manifest = { id: "com.example.zones", version: "1", permissions: ["map.layer"], net: { domains: [] }, map_layers: [{ id: "z", name: "Zones", live: true, on: true, opacity: 1 }] };
  usePlugins.setState({ state: { installed: [{ id: manifest.id, runs: true, manifest }], builtins: [] } as unknown as PluginsState });
});

function map2d() {
  let click = (_e: unknown) => {};
  const map = { getPane: () => ({}), on: (_n: string, f: typeof click) => (click = f), off: vi.fn(), closePopup: vi.fn(), latLngToContainerPoint: ([lat, lon]: [number, number]) => ({ x: lon * 100, y: lat * 100 }) };
  const remove = pluginMapLayer(map as unknown as Parameters<typeof pluginMapLayer>[0]);
  return { remove, click: (mvxTool?: boolean) => click({ latlng: { lat: 5, lng: 5 }, originalEvent: { mvxTool } }) };
}

describe("plugin shapes on the maps", () => {
  it("draws a dashed line dashed in 2D and 3D", async () => {
    setLiveLayer("com.example.zones/z", [shape("line", square, true), shape("line", square, false)]);
    const m = map2d();
    const scene = { onGroundClick: () => () => {}, setOverlayImagery: vi.fn() };
    const d3 = pluginLayers3d(scene as unknown as Parameters<typeof pluginLayers3d>[0]);
    await flush();
    expect(seen.styles.map((s) => !!s.dashArray)).toEqual([true, false]);
    expect(seen.items.map((s) => !!s.dash)).toEqual([true, false]);
    m.remove();
    d3.remove();
  });

  it("opens no card for a click the measure or camera tool took", async () => {
    setLiveLayer("com.example.zones/z", [shape("poly", square, false)]);
    const m = map2d();
    await flush();
    m.click(true);
    expect(seen.cards).toEqual([]);
    m.click();
    expect(seen.cards).toHaveLength(1);
    m.remove();
  });
});
