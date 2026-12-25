import { describe, expect, it } from "vitest";
import "../i18n";
import { rowIssues, type RowInputs } from "./connectionIssues";
import type { UavLink } from "./uavlink";

const v = (o: Partial<RowInputs["on"][number]> = {}) => ({ sysid: 1, health: "ok" as const, age_ms: 100, link_loss_pct: 0, battery_remaining: 80, battery_voltage: 16, ...o });
const uav = (o: Partial<UavLink> = {}) => ({ id: "a".repeat(64), state: "connected", access: "granted", telemetryActive: true, path: "direct", ...o }) as UavLink;
const base: RowInputs = { on: [v()], isUav: false, uav: undefined, clash: null, prefs: { battLowPct: 25, battCritPct: 10, battLowV: 0, battCritV: 0 } };
const keys = (i: Partial<RowInputs>) => rowIssues({ ...base, ...i }).map((x) => [x.level, x.key]);

describe("the reasons behind a connection row's !", () => {
  it("has none when all is well, or while a link only waits", () => {
    expect(keys({})).toEqual([]);
    expect(keys({ on: [] })).toEqual([]);
    expect(keys({ on: [], isUav: true, uav: uav({ state: "connecting", access: "pending", telemetryActive: false }) })).toEqual([]);
    // A relayed link works: slower, not wrong.
    expect(keys({ isUav: true, uav: uav({ path: "relay" }) })).toEqual([]);
  });
  it("lists packet loss and a low battery, worst first", () => {
    expect(keys({ on: [v({ link_loss_pct: 6 })] })).toEqual([["warn", "linkLossy"]]);
    expect(keys({ on: [v({ link_loss_pct: 6, battery_remaining: 0 })] })).toEqual([["error", "battCrit"], ["warn", "linkLossy"]]);
    expect(rowIssues({ ...base, on: [v({ link_loss_pct: 6 })] })[0].vars).toEqual({ pct: 6 });
  });
  it("says a vehicle is lost, not what it last reported", () => {
    expect(keys({ on: [v({ health: "lost", link_loss_pct: 60, battery_remaining: 0 })] })).toEqual([["error", "fleet.health.lost"]]);
  });
  it("keeps apart which vehicle on a shared link it is", () => {
    expect(rowIssues({ ...base, on: [v(), v({ sysid: 2, link_loss_pct: 30 })] }).map((i) => [i.sysid, i.level])).toEqual([[2, "error"]]);
  });
  it("tells about a drone that answers without telemetry, awaits approval, is blocked or shares an ID", () => {
    expect(keys({ on: [], isUav: true, uav: uav({ telemetryActive: false }) })).toEqual([["warn", "uavlink.noTelemetry"]]);
    expect(keys({ on: [], isUav: true, uav: uav({ access: "pending", telemetryActive: false }) })).toEqual([["warn", "uavlink.state.pending"]]);
    expect(keys({ on: [], isUav: true, uav: uav({ access: "denied", telemetryActive: false }) })).toEqual([["error", "uavlink.state.denied"]]);
    expect(keys({ on: [], clash: "Acme" })).toEqual([["warn", "uavlink.clash.chip"]]);
  });
});
