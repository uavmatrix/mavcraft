import { beforeEach, expect, it, vi } from "vitest";

const hold = vi.hoisted(() => ({ held: null as { kinds: string[] } | null, begin: async () => true as boolean }));
vi.mock("./setupVehicle", () => ({
  useHold: { getState: () => hold },
  beginOnVehicle: async () => {
    const ok = await hold.begin();
    if (ok) hold.held = { kinds: ["surfaces"] };
    return ok;
  },
  stopThenRelease: (_: string, stop: () => Promise<unknown>) => {
    if (!hold.held) return;
    void stop().finally(() => (hold.held = null));
  },
}));
const modes = vi.hoisted(() => ({ asked: [] as string[], change: async (_: string) => true as boolean }));
vi.mock("./armFirst", () => ({
  changeMode: (m: string) => {
    modes.asked.push(m);
    return modes.change(m);
  },
}));
vi.mock("./fleet", () => ({ shownSysid: () => 1 }));
vi.mock("./armIntent", () => ({ waitsForArming: (_: unknown, m: string) => m === "AUTO" }));

import { borrowMode } from "./borrowMode";
import { useApp } from "./store";

const now = (mode: string, armed = false) => useApp.setState({ t: { sysid: 1, mode, armed } as never });
/** An answer the test gives when it wants to. */
const later = () => {
  let give!: (v: boolean) => void;
  const p = new Promise<boolean>((r) => (give = r));
  return { p, give };
};

beforeEach(() => {
  hold.held = null;
  hold.begin = async () => true;
  modes.asked = [];
  modes.change = async (m) => {
    now(m);
    return true;
  };
  now("LOITER");
});

it("puts the first mode back and lets the vehicle go", async () => {
  const b = borrowMode("surfaces");
  await b.switchTo("FBWA");
  await b.switchTo("MANUAL");
  expect(hold.held).not.toBeNull();
  await b.close();
  await vi.waitFor(() => expect(hold.held).toBeNull());
  expect(modes.asked).toEqual(["FBWA", "MANUAL", "LOITER"]);
});

it("switches nothing when the page closes while the pilot is asked", async () => {
  const q = later();
  hold.begin = () => q.p;
  const b = borrowMode("surfaces");
  void b.switchTo("FBWA");
  const closed = b.close();
  q.give(true);
  await closed;
  await vi.waitFor(() => expect(hold.held).toBeNull());
  expect(modes.asked).toEqual([]);
});

it("still puts it back when the page closes during the switch", async () => {
  const q = later();
  modes.change = async (m) => {
    if (m !== "FBWA") return true;
    // Accepted; the heartbeat with the new mode comes a little after.
    await q.p;
    setTimeout(() => now("FBWA"), 100);
    return true;
  };
  const b = borrowMode("surfaces");
  void b.switchTo("FBWA");
  await vi.waitFor(() => expect(modes.asked).toEqual(["FBWA"]));
  const closed = b.close();
  q.give(true);
  await closed;
  await vi.waitFor(() => expect(hold.held).toBeNull());
  expect(modes.asked).toEqual(["FBWA", "LOITER"]);
});

it("leaves an armed vehicle and a mode that would arm it alone", async () => {
  let b = borrowMode("surfaces");
  await b.switchTo("FBWA");
  now("FBWA", true);
  await b.close();
  await vi.waitFor(() => expect(hold.held).toBeNull());
  now("AUTO");
  b = borrowMode("surfaces");
  await b.switchTo("MANUAL");
  await b.close();
  await vi.waitFor(() => expect(hold.held).toBeNull());
  expect(modes.asked).toEqual(["FBWA", "MANUAL"]);
});
