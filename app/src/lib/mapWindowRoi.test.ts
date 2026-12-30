import { expect, it, vi } from "vitest";

/** Tauri's events between two windows; `me` is the window whose modules are loaded now. */
const bus = vi.hoisted(() => ({ me: "main", on: [] as { label: string; event: string; cb: (e: { payload: unknown }) => void }[] }));
vi.mock("./core", () => ({ core: {}, inTauri: true }));
vi.mock("./offline", () => ({ groundElevation: async () => null }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: async (event: string, cb: (e: { payload: unknown }) => void) => {
    bus.on.push({ label: bus.me, event, cb });
    return () => {};
  },
  emitTo: async (label: string, event: string, payload: unknown) => bus.on.filter((l) => l.label === label && l.event === event).forEach((l) => l.cb({ payload })),
}));

/** One window: its own copy of the stores (loading the app's modules twice takes a while). */
async function load(label: string) {
  bus.me = label;
  vi.resetModules();
  return { ...(await import("./mapWindow")), ...(await import("./mapTools")), ...(await import("./store")) };
}

it("lets a click in the map window be the one a payload panel in the main window waits for", async () => {
  const main = await load("main");
  await main.serveMapWindow();
  main.useApp.setState({ mapDetached: true });
  const map = await load(main.MAP_LABEL);
  await map.joinMainWindow();
  const picking = () => [main, map].map((w) => w.useMapTools.getState().roiPick);

  // The panel's ROI button, and off again.
  main.useMapTools.getState().set({ roiPick: true });
  expect(picking()).toEqual([true, true]);
  main.useMapTools.getState().set({ roiPick: false });
  expect(picking()).toEqual([false, false]);

  // On, then the click on the map: done in both.
  main.useMapTools.getState().set({ roiPick: true });
  map.useMapTools.getState().set({ roiPick: false });
  expect(picking()).toEqual([false, false]);

  // From a panel in the map window, its button shows as on in both too.
  map.useMapTools.getState().set({ roiPick: true });
  expect(picking()).toEqual([true, true]);
}, 60_000);
