import { afterAll, beforeAll, expect, it, vi } from "vitest";

// The map window: WINDOW is read from the address when the module loads.
const emitTo = vi.fn(async (..._a: unknown[]) => {});
const opened = vi.fn();
vi.mock("@tauri-apps/api/event", () => ({ emitTo, listen: async () => () => {} }));
vi.mock("@tauri-apps/api/webviewWindow", () => ({
  WebviewWindow: class {
    static getByLabel = async () => null;
    constructor(label: string) {
      opened(label);
    }
    once = async () => () => {};
  },
}));
beforeAll(() => vi.stubGlobal("location", { hash: "#map" }));
afterAll(() => vi.unstubAllGlobals());

it("lets the main window open a cockpit picked in the map window, so it sees the board close", async () => {
  const { openCockpitAnywhere } = await import("./gadgetBoard");
  const { useApp } = await import("./store");
  const s = useApp.getState();
  s.setSettings({ gadgets: [], cockpits: [{ id: "c1", name: "One", w: 400, h: 300, gadgets: [{ id: "a", kind: "readout", field: "alt_rel", x: 8, y: 40, w: 150, h: 76 }] }] });
  await openCockpitAnywhere("c1");
  expect(emitTo).toHaveBeenCalledWith("main", "mavcraft://run-in-main", { name: "openCockpit", args: ["c1"] });
  expect(opened).not.toHaveBeenCalled();
  expect(useApp.getState().settings.gadgets).toEqual([]);
});
