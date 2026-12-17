import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetFlyMapViews, save2d, save3d, saved2d, saved3d, saveOnClose } from "./flyMapView";

const view2 = { center: [59.9, 10.7] as [number, number], zoom: 15, follow: false, centered: "fix" as const, fleetFitted: true };
const view3 = { position: [3e6, 6e5, 5.5e6] as [number, number, number], heading: 1, pitch: -0.5, roll: 0, follow: null };

describe("Fly map views", () => {
  let mem: Map<string, string>;
  beforeEach(() => {
    mem = new Map();
    vi.stubGlobal("localStorage", { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => void mem.set(k, v), removeItem: (k: string) => void mem.delete(k) });
  });
  afterEach(() => {
    resetFlyMapViews();
    vi.unstubAllGlobals();
  });

  it("keeps the main window's view in memory only", () => {
    save2d("main", view2);
    save3d("main", view3);
    expect(saved2d("main")).toEqual(view2);
    expect(saved3d("main")).toEqual(view3);
    expect(mem.size).toBe(0);
  });

  it("keeps the map window's view for its next opening (a new page)", () => {
    save2d("window", view2);
    save3d("window", view3);
    // What a new page finds: only local storage.
    const stored = new Map(mem);
    resetFlyMapViews();
    mem = stored;
    vi.stubGlobal("localStorage", { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => void mem.set(k, v), removeItem: (k: string) => void mem.delete(k) });
    expect(saved2d("window")).toEqual(view2);
    expect(saved3d("window")).toEqual(view3);
    // 3D switched off: forgotten there too.
    save3d("window", null);
    expect(saved3d("window")).toBeNull();
  });

  it("ignores a broken stored view", () => {
    mem.set("mavcraft.mapWindowView.3d", JSON.stringify({ position: [1, "x"], heading: 0 }));
    mem.set("mavcraft.mapWindowView.2d", "{not json");
    expect(saved3d("window")).toBeNull();
    expect(saved2d("window")).toBeNull();
    // Right numbers, wrong kinds elsewhere: a string "false" must not turn following on.
    mem.set("mavcraft.mapWindowView.2d", JSON.stringify({ ...view2, follow: "false" }));
    expect(saved2d("window")).toBeNull();
    mem.set("mavcraft.mapWindowView.2d", JSON.stringify({ ...view2, centered: "yes" }));
    expect(saved2d("window")).toBeNull();
    mem.set("mavcraft.mapWindowView.3d", JSON.stringify({ ...view3, follow: { heading: 1, pitch: "x", range: 5 } }));
    expect(saved3d("window")).toBeNull();
  });

  it("saves when the page goes away", () => {
    const listeners = new Map<string, () => void>();
    vi.stubGlobal("window", { addEventListener: (e: string, f: () => void) => listeners.set(e, f), removeEventListener: (e: string) => listeners.delete(e) });
    const save = vi.fn();
    const stop = saveOnClose(save);
    listeners.get("pagehide")!();
    expect(save).toHaveBeenCalledOnce();
    stop();
    expect(listeners.has("pagehide")).toBe(false);
  });
});
