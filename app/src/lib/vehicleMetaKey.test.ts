import { beforeEach, describe, expect, it, vi } from "vitest";
import { adoptLegacyMeta, linkKey, lookupMeta, metaKey, metaLink, metaSysid } from "./vehicleMetaKey";
import { ACTIVE_COLOR, activeVehicleColor, moveMetaWhenDone, moveVehicleMeta, nameVehicle, registerJob, setVehicleMeta, startFleetBridge, useFleet, vehicleColor, vehicleName } from "./fleet";
import { useKnownDrones } from "./knownDrones";
import { useApp } from "./store";
import * as coreModule from "./core";
import type { CoreEvent, FleetVehicle } from "./core";

const DF3 = "uavlink:dc1f00";
const USB = "serial:COM5:115200";
const named = (n: string) => (n === "DF3" ? DF3 : null);

describe("vehicle meta keys", () => {
  it("keys by id and link, serial without its baud rate", () => {
    expect(linkKey(USB)).toBe("serial:COM5");
    expect(metaKey(1, USB)).toBe("1@serial:COM5");
    expect(metaKey(1, "serial:COM5:57600")).toBe(metaKey(1, USB));
    expect(linkKey("msp:serial:COM7:115200")).toBe("msp:serial:COM7");
    expect(metaSysid("1@udp://0.0.0.0:14550")).toBe(1);
    expect(metaSysid("12")).toBe(12);
    expect(metaSysid("x")).toBeNaN();
    expect(metaLink("3@uavlink:ab")).toBe("uavlink:ab");
    expect(metaLink("3")).toBeNull();
  });

  it("a name given on one link doesn't show on another drone with the same id", () => {
    const meta = { [metaKey(1, DF3)]: { name: "DF3" } };
    expect(lookupMeta(meta, 1, DF3)?.name).toBe("DF3");
    expect(lookupMeta(meta, 1, USB)).toBeUndefined();
    // Not connected: the id's only name.
    expect(lookupMeta(meta, 1, undefined)?.name).toBe("DF3");
  });

  it("an old id-only name named after a link stays with that link's drone", () => {
    const meta = { 1: { name: "DF3", color: "#fff" } };
    expect(lookupMeta(meta, 1, USB, named)).toBeUndefined();
    expect(lookupMeta(meta, 1, DF3, named)?.name).toBe("DF3");
    // Any other old name still applies until a link has its own.
    expect(lookupMeta({ 1: { name: "Quad" } }, 1, USB, named)?.name).toBe("Quad");
    expect(lookupMeta({ 1: { name: "Quad" }, [metaKey(1, DF3)]: { name: "X" } }, 1, USB, named)).toBeUndefined();
  });

  it("moves old names to their link", () => {
    expect(adoptLegacyMeta({ 1: { name: "DF3" } }, [{ sysid: 1, link: USB }], named)).toEqual({ [metaKey(1, DF3)]: { name: "DF3" } });
    expect(adoptLegacyMeta({ 2: { name: "Quad" } }, [{ sysid: 2, link: USB }], named)).toEqual({ [metaKey(2, USB)]: { name: "Quad" } });
    // Not seen, or seen on two links: kept for now.
    expect(adoptLegacyMeta({ 2: { name: "Quad" } }, [], named)).toBeNull();
    expect(adoptLegacyMeta({ 2: { name: "Quad" } }, [{ sysid: 2, link: USB }, { sysid: 2, link: DF3 }], named)).toBeNull();
    expect(adoptLegacyMeta({ [metaKey(1, DF3)]: { name: "DF3" } }, [{ sysid: 1, link: USB }], named)).toBeNull();
  });
});

/** The fleet bridge with a fake core, started once: what the core sends goes in through these. */
let wired: Promise<{ onList: (l: FleetVehicle[]) => void; onEvent: (e: CoreEvent) => void }> | null = null;
function bridge() {
  return (wired ??= (async () => {
    let onList: (l: FleetVehicle[]) => void = () => {};
    let onEvent: (e: CoreEvent) => void = () => {};
    vi.spyOn(coreModule, "subscribeFleet").mockImplementation(async (cb) => {
      onList = cb;
    });
    vi.spyOn(coreModule, "onCoreEvent").mockImplementation(async (cb) => {
      onEvent = cb;
      return () => {};
    });
    vi.spyOn(coreModule.core, "fleetModes").mockResolvedValue([]);
    vi.spyOn(coreModule.core, "fleetList").mockResolvedValue([]);
    vi.spyOn(coreModule.core, "setPaired").mockResolvedValue(undefined);
    await startFleetBridge();
    return { onList, onEvent };
  })());
}

describe("names follow the drone, not its id", () => {
  const veh = (sysid: number, link: string) => ({ sysid, link, class: "copter" }) as unknown as FleetVehicle;
  beforeEach(() => {
    useApp.getState().setSettings({ vehicleMeta: {}, uavcastDrones: [{ id: "dc1f00", name: "DF3" }], linkNames: {} });
  });

  it("a flight controller on USB with DF3's id isn't called DF3", () => {
    useFleet.setState({ vehicles: [veh(1, DF3)] });
    setVehicleMeta(1, { name: "DF3 quad", color: "#123456" });
    useFleet.setState({ vehicles: [veh(1, USB)] });
    expect(vehicleName(1)).not.toBe("DF3 quad");
    expect(vehicleColor(1)).not.toBe("#123456");
    // Renaming the USB one leaves DF3's name alone.
    setVehicleMeta(1, { name: "Egeland Direct" });
    expect(vehicleName(1)).toBe("Egeland Direct");
    useFleet.setState({ vehicles: [veh(1, DF3)] });
    expect(vehicleName(1)).toBe("DF3 quad");
    expect(vehicleColor(1)).toBe("#123456");
  });

  it("a drone given only a name keeps its colours", () => {
    useFleet.setState({ vehicles: [veh(2, USB)] });
    nameVehicle(2, " Survey ");
    expect(vehicleName(2)).toBe("Survey");
    expect(activeVehicleColor(2)).toBe(ACTIVE_COLOR);
    nameVehicle(2, "Survey", "#4dd4d4");
    expect(activeVehicleColor(2)).toBe("#4dd4d4");
    // Named again: the colour picked before stays.
    nameVehicle(2, "Mapper");
    expect([vehicleName(2), vehicleColor(2)]).toEqual(["Mapper", "#4dd4d4"]);
  });

  it("a rename while the drone is away stays with its link", () => {
    useFleet.setState({ vehicles: [veh(3, USB)] });
    setVehicleMeta(3, { name: "Before" });
    useFleet.setState({ vehicles: [] });
    setVehicleMeta(3, { name: "After" });
    expect(useApp.getState().settings.vehicleMeta).toEqual({ [metaKey(3, USB)]: { name: "After" } });
    useFleet.setState({ vehicles: [veh(3, USB)] });
    expect(vehicleName(3)).toBe("After");
  });

  it("an old name by id moves to the drone it was given when renamed", () => {
    useApp.getState().setSettings({ vehicleMeta: { 4: { name: "Quad" } } });
    useFleet.setState({ vehicles: [veh(4, USB)] });
    setVehicleMeta(4, { color: "#abcdef" });
    expect(useApp.getState().settings.vehicleMeta).toEqual({ [metaKey(4, USB)]: { name: "Quad", color: "#abcdef" } });
  });

  it("a demo, a simulator or a replayed log never takes a real drone's old name", async () => {
    const { onList } = await bridge();
    const old = { 1: { name: "Survey quad", color: "#123456" } };
    useApp.getState().setSettings({ vehicleMeta: old });
    const pretend = [{ ...veh(1, "udpin:127.0.0.1:14599"), on_sim_link: true }, { ...veh(1, "tcpout:127.0.0.1:5760"), sim: true }, veh(1, "replay:/logs/a.tlog")];
    for (const v of pretend) {
      onList([v]);
      expect(useApp.getState().settings.vehicleMeta[1]).toEqual(old[1]);
      expect(vehicleName(1)).not.toBe("Survey quad");
      // Naming the simulated one leaves the real drone's name alone too.
      setVehicleMeta(1, { name: "Pretend" });
      onList([v]);
      expect(useApp.getState().settings.vehicleMeta[1]).toEqual(old[1]);
      expect(vehicleName(1)).toBe("Pretend");
    }
    // The real drone is back, next to the names given to the others.
    onList([veh(1, USB)]);
    expect(vehicleName(1)).toBe("Survey quad");
    expect(useApp.getState().settings.vehicleMeta[metaKey(1, USB)]).toEqual(old[1]);
    expect(useApp.getState().settings.vehicleMeta[1]).toBeUndefined();
  });

  it("a drone given a new id keeps its name, and the other one doesn't get it", async () => {
    const { onEvent } = await bridge();
    const meta = { name: "Survey quad", color: "#123456" };
    const ended = (job: number, step: "done" | "failed") => onEvent({ type: "fleetJob", job, sysid: 1, step, reason: "noAnswer", detail: "" } as unknown as CoreEvent);

    useApp.getState().setSettings({ vehicleMeta: { [metaKey(1, USB)]: meta } });
    registerJob(1, "reassign", "ID 1 to 2", [1]);
    void moveMetaWhenDone(1, USB, 2);
    ended(1, "failed");
    expect(useApp.getState().settings.vehicleMeta).toEqual({ [metaKey(1, USB)]: meta });
    // Started in a pop-out: this window doesn't have the job.
    void moveMetaWhenDone(2, USB, 2);
    ended(2, "done");
    expect(useApp.getState().settings.vehicleMeta).toEqual({ [metaKey(2, USB)]: meta });
    useFleet.setState({ vehicles: [veh(1, DF3), veh(2, USB)] });
    expect(vehicleName(2)).toBe("Survey quad");
    expect(vehicleName(1)).not.toBe("Survey quad");

    // The Start screen keeps one card for it.
    const known = (sysid: number) => ({ link: USB, sysid, name: "", icon: "quad", class: "copter", model: null, color: "", seen: 1, battery: 80, aircraft: "", setup: [] });
    useKnownDrones.getState().set({ list: [known(1)] });
    void moveMetaWhenDone(4, USB, 2);
    ended(4, "failed");
    expect(useKnownDrones.getState().list).toEqual([known(1)]);
    void moveMetaWhenDone(5, USB, 2);
    ended(5, "done");
    expect(useKnownDrones.getState().list).toEqual([known(2)]);

    // Ended before this window was told what it was for.
    useApp.getState().setSettings({ vehicleMeta: { [metaKey(1, USB)]: meta } });
    ended(3, "done");
    void moveMetaWhenDone(3, USB, 2);
    expect(useApp.getState().settings.vehicleMeta).toEqual({ [metaKey(2, USB)]: meta });

    // Kept by id alone from an older version: it moves too.
    useApp.getState().setSettings({ vehicleMeta: { 1: meta } });
    moveVehicleMeta(1, USB, 7);
    expect(useApp.getState().settings.vehicleMeta).toEqual({ [metaKey(7, USB)]: meta });
  });
});
