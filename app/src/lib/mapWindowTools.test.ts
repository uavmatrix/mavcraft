import { expect, it, vi } from "vitest";

/** Tauri's events between two windows; `me` is the window whose modules are loaded now. */
const bus = vi.hoisted(() => ({ me: "main", sent: 0, on: [] as { label: string; event: string; cb: (e: { payload: unknown }) => void }[] }));
vi.mock("./core", () => ({ core: {}, inTauri: true }));
vi.mock("./offline", () => ({ groundElevation: async () => null }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: async (event: string, cb: (e: { payload: unknown }) => void) => {
    bus.on.push({ label: bus.me, event, cb });
    return () => {};
  },
  // Between windows an event takes a moment.
  emitTo: async (label: string, event: string, payload: unknown) => {
    bus.sent++;
    setTimeout(() => bus.on.filter((l) => l.label === label && l.event === event).forEach((l) => l.cb({ payload })), 5);
  },
}));

/** One window: its own copy of the stores (loading the app's modules twice takes a while). */
async function load(label: string) {
  bus.me = label;
  vi.resetModules();
  return { ...(await import("./mapWindow")), ...(await import("./mapTools")), ...(await import("./store")) };
}

const arrived = () => new Promise((r) => setTimeout(r, 60));

async function twoWindows() {
  const main = await load("main");
  await main.serveMapWindow();
  main.useApp.setState({ mapDetached: true });
  const map = await load(main.MAP_LABEL);
  return { main, map };
}

it("keeps the footprints of the pictures taken when the map moves to its window and back", async () => {
  const { main, map } = await twoWindows();
  const shot = (n: number): [number, number][] => [[n, 0], [n, 1], [n + 1, 1], [n + 1, 0]];
  main.useMapTools.getState().set({ footprints: [shot(1)] });
  await map.joinMainWindow();
  await arrived();
  expect(map.useMapTools.getState().footprints).toEqual([shot(1)]);
  // One more there: the main window has it when the map comes back.
  map.useMapTools.getState().set({ footprints: [shot(1), shot(2)] });
  await arrived();
  expect(main.useMapTools.getState().footprints).toEqual([shot(1), shot(2)]);
  // The main window's page loaded again, while the map window stayed: it gets them back.
  bus.on = bus.on.filter((l) => l.label !== "main");
  const again = await load("main");
  await again.serveMapWindow();
  await arrived();
  expect(again.useMapTools.getState().footprints).toEqual([shot(1), shot(2)]);
  // Cleared there: gone here too.
  map.useMapTools.getState().set({ footprints: [] });
  await arrived();
  expect(again.useMapTools.getState().footprints).toEqual([]);
}, 60_000);

it("lets a click in the map window be the one a payload panel in the main window waits for", async () => {
  const { main, map } = await twoWindows();
  await map.joinMainWindow();
  const picking = async () => {
    await arrived();
    return [main, map].map((w) => w.useMapTools.getState().roiPick);
  };
  const set = (w: typeof main, roiPick: boolean) => w.useMapTools.getState().set({ roiPick });

  // The panel's ROI button, and off again.
  set(main, true);
  expect(await picking()).toEqual([true, true]);
  set(main, false);
  expect(await picking()).toEqual([false, false]);

  // On, then the click on the map: done in both.
  set(main, true);
  await picking();
  set(map, false);
  expect(await picking()).toEqual([false, false]);

  // From a panel in the map window, its button shows as on in both too.
  set(map, true);
  expect(await picking()).toEqual([true, true]);
  set(map, false);
  await picking();

  // Twice in a row: two events, that don't go back and forth.
  bus.sent = 0;
  set(main, true);
  set(main, false);
  expect(await picking()).toEqual([false, false]);
  expect(bus.sent).toBe(2);
}, 60_000);
