import { beforeEach, describe, expect, it, vi } from "vitest";

const sent = vi.hoisted(() => [] as { mission?: unknown }[]);
/** The window as Tauri has it: there a moment after it was asked for. */
const tauri = vi.hoisted(() => ({ ready: false, on: {} as Record<string, () => void> }));

vi.mock("./core", () => ({ core: {}, inTauri: true }));
// It watches the network as soon as it is loaded in the app.
vi.mock("./offline", () => ({ groundElevation: async () => null }));
vi.mock("./windowTitle", () => ({ windowTitle: (t: string) => t }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: async () => () => {},
  emitTo: async (_label: string, _event: string, p?: { mission?: unknown }) => void (p && sent.push(p)),
}));
vi.mock("@tauri-apps/api/webviewWindow", () => ({
  WebviewWindow: class {
    static getByLabel = async () => (tauri.ready ? { once: async () => () => {}, setFocus: async () => {} } : null);
    once = async (event: string, cb: () => void) => {
      tauri.on[event] = cb;
      return () => {};
    };
  },
}));

import { detachMap, serveMapWindow } from "./mapWindow";
import { useApp } from "./store";

describe("opening the map window", () => {
  beforeEach(() => {
    sent.length = 0;
    tauri.ready = false;
  });

  it("counts as open although the window takes a moment to be there, until it closes", async () => {
    await serveMapWindow();
    await detachMap();
    await vi.dynamicImportSettled();
    expect(useApp.getState().mapDetached).toBe(true);

    // So it follows the plan.
    tauri.ready = true;
    useApp.getState().set({ mission: [] });
    expect(sent).toEqual([{ mission: [] }]);

    tauri.on["tauri://destroyed"]();
    expect(useApp.getState().mapDetached).toBe(false);
  });
});
