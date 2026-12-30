import { describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));
const heard: Record<string, (e: { payload: unknown }) => void> = {};
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (name: string, cb: (e: { payload: unknown }) => void) => {
    heard[name] = cb;
    return () => {};
  }),
}));

import { pluginAdds, RISK, type InstalledPlugin, type Manifest, type PluginsState } from "./plugins";
import { invoke } from "@tauri-apps/api/core";
import { baudOf, deviceValues, emptyStatus, follow, registerDriverValues, useDrivers } from "./pluginDrivers";
import { driverMsgValue, driverValueKey, driverValues } from "./driverKeys";
import { knownMav } from "./status";
import { field, fieldLabel } from "./fields";
import i18n from "../i18n";

const sonar: Manifest = {
  id: "dev.example.sonar",
  name: "Sonar",
  version: "1.0.0",
  api: 1,
  kind: "driver",
  author: "a",
  license: "MIT",
  description: "d",
  category: "hardware",
  permissions: ["device.port"],
  net: { domains: [] },
  gadgets: [],
  driver: {
    wasm: "driver.wasm",
    port: "serial",
    baud: 9600,
    values: [
      { id: "depth", name: "Depth", unit: "m", kind: "float" },
      { id: "note", name: "Note", kind: "text" },
    ],
  },
  vehicles: [],
  firmware: [],
  i18n: { nb: { values: { depth: "Dybde" } } },
};

const state = (inst: InstalledPlugin[]): PluginsState => ({ safe: false, allOff: false, allowUnverified: false, api: 1, version: "0.1.0", installed: inst, builtins: [] });
const inst = (m: Manifest): InstalledPlugin => ({ id: m.id, version: m.version, source: "registry", enabled: true, acked: [...m.permissions], installedAt: 0, manifest: m, problem: null, runs: true });

describe("driver plugins", () => {
  it("asks for a high-risk port permission", () => {
    expect(RISK["device.port"]).toBe("high");
  });

  it("lists its values on its page, numbers linked to Status", () => {
    const adds = pluginAdds(sonar, "nb");
    expect(adds.map((a) => [a.id, a.kind, a.name, a.open])).toEqual([
      ["value:depth", "value", "Dybde", "drawer:status"],
      ["value:note", "value", "Note", null],
    ]);
  });

  it("names its numbers in Status and gadgets, clearly from the plugin", () => {
    const key = driverValueKey(sonar.id, "depth");
    expect(key).toBe("mav:PLUGIN#dev.example.sonar/depth.value");
    expect(driverMsgValue("PLUGIN#dev.example.sonar/depth")).toBe("dev.example.sonar/depth");
    expect(driverMsgValue("NAMED_VALUE_FLOAT#depth")).toBeUndefined();
    // Before the plugin list arrives: under Plugin values, no name kept.
    driverValues.clear();
    expect(knownMav("PLUGIN#dev.example.sonar/depth.value")?.group).toBe("plugin");
    expect(fieldLabel(i18n.t, key)).toBe("PLUGIN#dev.example.sonar/depth.value");
    registerDriverValues(state([inst(sonar)]), "en");
    // Text values aren't numbers: not in the catalog.
    expect([...driverValues.keys()]).toEqual(["dev.example.sonar/depth"]);
    expect(knownMav("PLUGIN#dev.example.sonar/depth.value")).toMatchObject({ group: "plugin", unit: "m" });
    expect(field(key).unit).toBe("m");
    expect(fieldLabel(i18n.t, key)).toBe("Depth (Sonar)");
    // An update that changes the unit: the field follows the new list.
    const updated = { ...sonar, driver: { ...sonar.driver!, values: sonar.driver!.values.map((v) => (v.id === "depth" ? { ...v, unit: "cm" } : v)) } };
    registerDriverValues(state([inst(updated)]), "en");
    expect(field(key).unit).toBe("cm");
  });

  it("offers the running drivers' values to UI plugins and keeps the serial speed", () => {
    const st = emptyStatus(sonar.id);
    expect(baudOf(sonar, st)).toBe(9600);
    expect(baudOf(sonar, { ...st, assignment: { address: "COM3", baud: 57600, on: true } })).toBe(57600);
    useDrivers.getState().set({
      status: {
        [sonar.id]: { ...st, state: "running", values: { depth: 1.5, note: "ok" } },
        "dev.example.off": { ...emptyStatus("dev.example.off"), values: { x: 1 } },
      },
    });
    expect(deviceValues()).toEqual({ "dev.example.sonar/depth": 1.5, "dev.example.sonar/note": "ok" });
  });

  it("shows a running driver as running in a window that opens while its values come in", async () => {
    useDrivers.getState().set({ status: {} });
    const running = { ...emptyStatus(sonar.id), state: "running" as const, assignment: { address: "COM3", baud: null, on: true }, values: { depth: 1 } };
    vi.mocked(invoke).mockImplementationOnce(async () => {
      // The core sends values four times a second: some come before the answer is here.
      heard["plugin-driver-values"]({ payload: { id: sonar.id, values: { depth: 1.5 }, rate: 10 } });
      return [running];
    });
    await follow();
    expect(useDrivers.getState().status[sonar.id]).toMatchObject({ state: "running", assignment: { address: "COM3" } });
    heard["plugin-driver-values"]({ payload: { id: sonar.id, values: { depth: 2 }, rate: 10 } });
    expect(deviceValues()).toEqual({ "dev.example.sonar/depth": 2 });
    // A change of state that came before the answer is newer than it.
    useDrivers.getState().set({ status: {} });
    vi.mocked(invoke).mockImplementationOnce(async () => {
      heard["plugin-driver"]({ payload: { ...running, state: "failed" } });
      return [running];
    });
    await follow();
    expect(useDrivers.getState().status[sonar.id].state).toBe("failed");
  });
});
