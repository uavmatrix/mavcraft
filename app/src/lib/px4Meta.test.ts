// PX4 parameter metadata: the vehicle's own when it serves it, the bundled
// copy otherwise, and never another vehicle's.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { create, type StoreApi, type UseBoundStore } from "zustand";
import type { MetaOwnerInput } from "./px4";

const h = vi.hoisted(() => ({
  fetch: vi.fn(),
  app: null as unknown as UseBoundStore<StoreApi<MetaOwnerInput>>,
}));

vi.mock("./core", () => ({
  inTauri: true,
  onCoreEvent: () => Promise.resolve(() => {}),
  core: { vehicleParamMeta: (expect: number) => h.fetch(expect) },
}));
vi.mock("./store", () => ({ useApp: h.app }));

h.app = create<MetaOwnerInput>(() => ({ connected: false, t: null }));

const {
  loadPx4Meta,
  mergeMeta,
  metaOwner,
  px4ChannelValues,
  px4SlotModes,
  resetPx4Meta,
  usePx4Meta,
} = await import("./px4");

const px4 = (sysid: number, flavor?: string) => ({
  connected: true,
  vehicleLost: false,
  t: { sysid, firmware: "px4", ...(flavor ? { flavor } : {}) },
});

/** The slot values PX4 v1.16 lists for COM_FLTMODEn (no Altitude Cruise). */
const V116_SLOTS: Record<string, string> = Object.fromEntries(
  (
    [
      [-1, "Unassigned"],
      [0, "Manual"],
      [1, "Altitude"],
      [2, "Position"],
      [3, "Mission"],
      [4, "Hold"],
      [5, "Return"],
      [6, "Acro"],
      [7, "Offboard"],
      [8, "Stabilized"],
      [9, "Position Slow"],
      [10, "Takeoff"],
      [11, "Land"],
      [12, "Follow Me"],
      [13, "Precision Land"],
      [100, "External Mode 1"],
      [101, "External Mode 2"],
    ] as [number, string][]
  ).map(([k, v]) => [String(k), v]),
);

const vehicleFile = (bat3: string) =>
  JSON.stringify({
    COM_FLTMODE1: { g: "Commander", t: "e", d: -1, v: V116_SLOTS },
    COM_LOW_BAT_ACT: {
      g: "Commander",
      t: "e",
      d: 0,
      v: { "0": "Warning", "2": "Land mode", "3": bat3 },
    },
  });

const flush = () => new Promise((r) => setTimeout(r, 0));

describe("metaOwner", () => {
  it("is a connected PX4 vehicle, never ACFLY, ArduPilot, MSP or a lost one", () => {
    expect(metaOwner(px4(1))).toBe(1);
    expect(metaOwner(px4(1, "acfly"))).toBeNull();
    expect(
      metaOwner({ connected: true, t: { sysid: 1, firmware: "ardupilot" } }),
    ).toBeNull();
    expect(
      metaOwner({ connected: true, t: { sysid: 1, firmware: "inav" } }),
    ).toBeNull();
    expect(metaOwner({ ...px4(1), connected: false })).toBeNull();
    expect(metaOwner({ ...px4(1), vehicleLost: true })).toBeNull();
    expect(metaOwner({ ...px4(1), reconnecting: { url: "udp:", attempt: 1 } })).toBeNull();
    expect(metaOwner({ connected: true, t: null })).toBeNull();
  });
});

describe("px4SlotModes", () => {
  it("offers only the modes the vehicle's metadata lists", () => {
    const list = px4SlotModes(V116_SLOTS);
    expect(list.some((m) => m.v === 16)).toBe(false);
    expect(list.find((m) => m.v === 9)?.mode).toBe("POSCTL_SLOW");
    // External modes have no mode name: the metadata's label.
    expect(list.find((m) => m.v === 100)).toEqual({
      v: 100,
      mode: "",
      label: "External Mode 1",
    });
    expect(list[0].v).toBe(-1);
  });

  it("keeps the whole table without metadata", () => {
    expect(px4SlotModes(undefined).some((m) => m.v === 16)).toBe(true);
  });
});

describe("px4ChannelValues", () => {
  it("follows the metadata, else 0..18", () => {
    expect(
      px4ChannelValues({
        g: "",
        t: "e",
        v: { "0": "Unassigned", "1": "Channel 1", "2": "Channel 2" },
      }),
    ).toEqual([0, 1, 2]);
    expect(px4ChannelValues(undefined)).toHaveLength(19);
  });
});

describe("mergeMeta", () => {
  it("takes the vehicle's entry whole and keeps bundled ones it lacks", () => {
    const m = mergeMeta(
      {
        A: { g: "x", t: "e", v: { "1": "old", "16": "new in 1.18" } },
        B: { g: "x", t: "i" },
      },
      { A: { g: "x", t: "e", v: { "1": "old" } } },
    );
    expect(m.A.v).toEqual({ "1": "old" });
    expect(m.B).toEqual({ g: "x", t: "i" });
  });
});

describe("loadPx4Meta", () => {
  beforeEach(() => {
    resetPx4Meta();
    h.fetch.mockReset();
    h.app.setState({ connected: false, vehicleLost: false, reconnecting: null, t: null }, true);
  });

  it("uses the vehicle's metadata over the bundled copy", async () => {
    h.app.setState(px4(1));
    h.fetch.mockResolvedValue({
      version: "1.16.0",
      crc: 1,
      params: vehicleFile("Return at critical level, land at emergency level"),
    });
    await loadPx4Meta();
    const s = usePx4Meta.getState();
    expect(h.fetch).toHaveBeenCalledWith(1);
    expect(s.source).toBe("vehicle");
    expect(s.version).toBe("v1.16.0");
    expect(s.sysid).toBe(1);
    expect(s.params?.COM_LOW_BAT_ACT.v?.["3"]).toBe(
      "Return at critical level, land at emergency level",
    );
    expect(s.params?.COM_FLTMODE1.v?.["16"]).toBeUndefined();
    // Parameters the vehicle's file lacks keep their bundled entry.
    expect(s.params?.BAT_LOW_THR).toBeDefined();
    expect(s.airframes?.length).toBeGreaterThan(10);
    // Asked once per vehicle.
    await loadPx4Meta();
    expect(h.fetch).toHaveBeenCalledTimes(1);
  });

  it("falls back to the bundled copy silently when the vehicle serves none", async () => {
    h.app.setState(px4(1));
    h.fetch.mockRejectedValue("timed out waiting for component metadata");
    await loadPx4Meta();
    const s = usePx4Meta.getState();
    expect(s.source).toBe("bundled");
    expect(s.version).toMatch(/^v1\.\d+/);
    expect(s.params?.COM_FLTMODE1).toBeDefined();
    // Not asked again for the same vehicle.
    await loadPx4Meta();
    expect(h.fetch).toHaveBeenCalledTimes(1);
  });

  it("never asks ACFLY or ArduPilot", async () => {
    h.app.setState(px4(1, "acfly"));
    await loadPx4Meta();
    h.app.setState({ connected: true, t: { sysid: 1, firmware: "ardupilot" } });
    await loadPx4Meta();
    expect(h.fetch).not.toHaveBeenCalled();
    expect(usePx4Meta.getState().source).toBe("bundled");
  });

  it("drops a vehicle's metadata when another vehicle or link comes, and reads the new one's", async () => {
    h.app.setState(px4(1));
    h.fetch.mockResolvedValueOnce({
      version: "1.16.0",
      crc: 1,
      params: vehicleFile("one"),
    });
    await loadPx4Meta();
    expect(usePx4Meta.getState().params?.COM_LOW_BAT_ACT.v?.["3"]).toBe("one");

    // Another PX4 vehicle, on another release.
    h.fetch.mockResolvedValueOnce({
      version: "1.18.0",
      crc: 2,
      params: vehicleFile("two"),
    });
    h.app.setState(px4(2));
    expect(usePx4Meta.getState().source).toBe("bundled");
    await flush();
    await flush();
    expect(h.fetch).toHaveBeenLastCalledWith(2);
    expect(usePx4Meta.getState()).toMatchObject({
      source: "vehicle",
      sysid: 2,
      version: "v1.18.0",
    });
    expect(usePx4Meta.getState().params?.COM_LOW_BAT_ACT.v?.["3"]).toBe("two");

    // The link closes and the same sysid comes back (maybe reflashed): read again.
    h.app.setState({ connected: false, t: null });
    expect(usePx4Meta.getState().source).toBe("bundled");
    h.fetch.mockResolvedValueOnce({
      version: "1.16.1",
      crc: 3,
      params: vehicleFile("three"),
    });
    h.app.setState(px4(2));
    await flush();
    await flush();
    expect(h.fetch).toHaveBeenCalledTimes(3);
    expect(usePx4Meta.getState().version).toBe("v1.16.1");
  });

  it("drops a late answer for a vehicle no longer shown", async () => {
    h.app.setState(px4(1));
    let answer: (v: unknown) => void = () => {};
    h.fetch.mockReturnValueOnce(new Promise((r) => (answer = r)));
    const load = loadPx4Meta();
    await flush();
    await flush();
    h.fetch.mockRejectedValueOnce("none");
    h.app.setState(px4(2));
    answer({ version: "1.16.0", crc: 1, params: vehicleFile("one") });
    await load;
    await flush();
    expect(usePx4Meta.getState().source).toBe("bundled");
  });
  it("never lets an old answer for the same sysid win (A → B → A)", async () => {
    h.app.setState(px4(1));
    let late: (v: unknown) => void = () => {};
    h.fetch.mockReturnValueOnce(new Promise((r) => (late = r)));
    const load = loadPx4Meta();
    await flush();
    await flush();
    h.fetch.mockRejectedValueOnce("none");
    h.app.setState(px4(2));
    await flush();
    h.fetch.mockResolvedValueOnce({ version: "1.16.1", crc: 2, params: vehicleFile("new") });
    h.app.setState(px4(1));
    await flush();
    await flush();
    expect(usePx4Meta.getState().params?.COM_LOW_BAT_ACT.v?.["3"]).toBe("new");
    late({ version: "1.16.0", crc: 1, params: vehicleFile("old") });
    await load;
    await flush();
    expect(usePx4Meta.getState().params?.COM_LOW_BAT_ACT.v?.["3"]).toBe("new");
  });

  it("reads the vehicle again after the link reconnects", async () => {
    h.app.setState(px4(1));
    h.fetch.mockRejectedValueOnce("link dropped");
    await loadPx4Meta();
    expect(usePx4Meta.getState().source).toBe("bundled");
    h.app.setState({ reconnecting: { url: "udp:", attempt: 1 } } as Partial<MetaOwnerInput>);
    h.fetch.mockResolvedValueOnce({ version: "1.16.0", crc: 1, params: vehicleFile("back") });
    h.app.setState({ reconnecting: null } as Partial<MetaOwnerInput>);
    await flush();
    await flush();
    expect(h.fetch).toHaveBeenCalledTimes(2);
    expect(usePx4Meta.getState().source).toBe("vehicle");
  });
});
