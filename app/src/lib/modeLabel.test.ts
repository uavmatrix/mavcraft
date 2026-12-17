import { afterEach, describe, expect, it } from "vitest";
import type { FleetVehicle, Telemetry } from "./core";
import { useApp } from "./store";
import { useFleet } from "./fleet";
import { modeLabel, modeLabelOf, vehicleKind } from "./modeLabel";

const sub = { firmware: "ardupilot", class: "sub" } as const;
const copter = { firmware: "ardupilot", class: "copter" } as const;

afterEach(() => {
  useApp.setState({ t: null });
  useFleet.setState({ vehicles: [] });
});

describe("mode labels by vehicle type", () => {
  it("names ArduSub's ALT_HOLD Depth hold, a copter's Alt hold", () => {
    expect(modeLabel("ALT_HOLD", sub)).toBe("Depth hold");
    expect(modeLabel("ALT_HOLD", copter)).toBe("Alt hold");
    expect(modeLabel("ALT_HOLD")).toBe("Alt hold");
  });

  it("falls back to the shared names, then the raw name", () => {
    expect(modeLabel("LOITER", sub)).toBe("Loiter");
    expect(modeLabel("NOT_A_MODE", sub)).toBe("NOT_A_MODE");
    expect(modeLabel("ALT_HOLD", { firmware: "px4", class: "sub" })).toBe("Alt hold");
  });

  it("takes the type from the active vehicle or the fleet by system id", () => {
    useApp.setState({ t: { sysid: 2, ...sub } as unknown as Telemetry });
    useFleet.setState({ vehicles: [{ sysid: 3, ...copter } as unknown as FleetVehicle] });
    expect(vehicleKind()).toEqual(sub);
    expect(modeLabelOf("ALT_HOLD")).toBe("Depth hold");
    expect(modeLabelOf("ALT_HOLD", 2)).toBe("Depth hold");
    expect(modeLabelOf("ALT_HOLD", 3)).toBe("Alt hold");
    expect(modeLabelOf("ALT_HOLD", 9)).toBe("Alt hold");
  });
});
