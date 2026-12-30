import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null), convertFileSrc: (_: string, s: string) => `${s}://localhost/` }));

import { useApp } from "./store";
import { useParamStage } from "./ai/stage";
import { proposeMission, proposeParams, readMission, readParams, reviewProposal, useProposals } from "./pluginProposals";

const t = { sysid: 1, compid: 1, firmware: "ardupilot", class: "copter" };

beforeEach(() => {
  useProposals.setState({ list: [] });
  useParamStage.setState({ pending: {}, fromAssistant: {}, sources: {} });
  useApp.setState({
    t: t as never,
    linkUrl: "udp:x",
    params: { RTL_ALT: { name: "RTL_ALT", value: 1500, ptype: 9, index: 0 }, WPNAV_SPEED: { name: "WPNAV_SPEED", value: 500, ptype: 9, index: 1 } },
    mission: [],
    missionDirty: false,
    view: "fly",
  } as never);
});

describe("plugin parameter proposals", () => {
  it("read only values of the shown vehicle", () => {
    expect(readParams(["RTL_ALT", "NOPE"])).toEqual({ RTL_ALT: 1500, NOPE: null });
    expect(() => readParams("RTL_ALT")).toThrow();
  });

  it("are no change when the vehicle has that value, kept as a 32-bit number", () => {
    const p = (name: string, value: number) => ({ [name]: { name, value: Math.fround(value), ptype: 9, index: 0 } });
    useApp.setState({ params: { ...p("ATC_RAT_RLL_P", 0.12), ...p("WPNAV_SPEED", 500) } } as never);
    expect(proposeParams("p", "P", { ATC_RAT_RLL_P: 0.12, WPNAV_SPEED: 500 }, "")).toEqual({ id: 0, changes: 0 });
    expect(proposeParams("p", "P", { ATC_RAT_RLL_P: 0.121, WPNAV_SPEED: 500 }, "").changes).toBe(1);
    // A small change of a very small value is one.
    useApp.setState({ params: p("EK3_MAGB_P_NSE", 0.00001) } as never);
    expect(proposeParams("p", "P", { EK3_MAGB_P_NSE: 0.000011 }, "").changes).toBe(1);
  });

  it("are checked, keep only changes, and replace the plugin's earlier one", () => {
    expect(() => proposeParams("p", "P", { NOPE: 1 }, "")).toThrow(/no such parameter/);
    expect(() => proposeParams("p", "P", { RTL_ALT: "1" }, "")).toThrow();
    expect(() => proposeParams("p", "P", { RTL_ALT: Infinity }, "")).toThrow();
    expect(proposeParams("p", "P", { RTL_ALT: 1500 }, "")).toEqual({ id: 0, changes: 0 });
    proposeParams("p", "P", { RTL_ALT: 2000 }, "first");
    const r = proposeParams("p", "P", { RTL_ALT: 2500, WPNAV_SPEED: 500 }, "second");
    expect(r.changes).toBe(1);
    expect(useProposals.getState().list).toHaveLength(1);
    expect(useProposals.getState().list[0]).toMatchObject({ note: "second", params: [{ name: "RTL_ALT", from: 1500, to: 2500 }] });
    // Nothing is staged until the pilot reviews it.
    expect(useParamStage.getState().pending).toEqual({});
  });

  it("are staged as unsaved edits on review, marked with the plugin, only on their own vehicle", () => {
    proposeParams("p", "Tuner", { RTL_ALT: 2500 }, "");
    const p = useProposals.getState().list[0];
    useApp.setState({ t: { ...t, sysid: 2 } as never });
    expect(reviewProposal(p)).toBe("otherVehicle");
    expect(useParamStage.getState().pending).toEqual({});
    useApp.setState({ t: t as never });
    expect(reviewProposal(p)).toBe("ok");
    expect(useParamStage.getState().pending.RTL_ALT.value).toBe(2500);
    expect(useParamStage.getState().sources.RTL_ALT).toBe("Tuner");
    expect(useApp.getState().view).toBe("params");
    expect(useProposals.getState().list).toEqual([]);
  });

  it("use the vehicle's own name and unit when a release renamed the parameter", () => {
    useApp.setState({ params: { RTL_ALT_M: { name: "RTL_ALT_M", value: 15, ptype: 9, index: 0 } } } as never);
    expect(readParams(["RTL_ALT"])).toEqual({ RTL_ALT: 1500 });
    proposeParams("p", "P", { RTL_ALT: 3000 }, "");
    expect(useProposals.getState().list[0].params).toEqual([{ name: "RTL_ALT_M", from: 15, to: 30 }]);
  });
});

describe("plugin mission proposals", () => {
  it("are checked and go into Plan unsaved on review", () => {
    expect(() => proposeMission("p", "P", [{ command: 99999, lat: 1, lon: 1, alt: 10 }], "")).toThrow(/unknown command/);
    expect(() => proposeMission("p", "P", [{ command: 16, lat: 100, lon: 1, alt: 10 }], "")).toThrow(/out of range/);
    expect(() => proposeMission("p", "P", [{ command: 16, lat: 1, lon: 1, alt: 10, frame: 6 }], "")).toThrow(/frame/);
    expect(() => proposeMission("p", "P", [], "")).toThrow();
    // Bad numbers are refused, not turned into defaults.
    expect(() => proposeMission("p", "P", [{ command: 16, lat: Number.NaN, lon: 1, alt: 10 }], "")).toThrow(/lat/);
    expect(() => proposeMission("p", "P", [{ command: 16, lat: 1, lon: 1 }], "")).toThrow(/alt is missing/);
    expect(() => proposeMission("p", "P", [{ command: 16, lat: 1, lon: 1, alt: "x" }], "")).toThrow(/alt/);
    expect(() => proposeMission("p", "P", [{ command: 16, lat: 1, lon: 1, alt: 5, params: [Number.POSITIVE_INFINITY] }], "")).toThrow(/params/);
    // Frame 2 only for a command with no position or height (RTL).
    expect(() => proposeMission("p", "P", [{ command: 16, lat: 1, lon: 1, alt: 5, frame: 2 }], "")).toThrow(/frame/);
    expect(proposeMission("p", "P", [{ command: 20, frame: 2 }], "").items).toBe(1);
    proposeMission("p", "P", [{ command: 22, lat: 59.9, lon: 10.7, alt: 20 }, { command: 16, lat: 59.91, lon: 10.71, alt: 30, params: [5] }], "a loop");
    expect(useApp.getState().mission).toEqual([]);
    const p = useProposals.getState().list[0];
    expect(reviewProposal(p)).toBe("ok");
    const m = useApp.getState().mission;
    // Row 0 is Plan's home row; the plugin's items follow it.
    expect(m[0]).toMatchObject({ seq: 0, command: 16, frame: 0 });
    expect(m.slice(1).map((x) => [x.seq, x.command, x.x, x.y, x.z, x.frame, x.param1])).toEqual([
      [1, 22, 59.9, 10.7, 20, 3, 0],
      [2, 16, 59.91, 10.71, 30, 3, 5],
    ]);
    expect(useApp.getState().missionDirty).toBe(true);
    expect(useApp.getState().view).toBe("plan");
    // Read back without home, as proposed.
    expect(readMission()).toHaveLength(2);
    expect(readMission()[1]).toEqual({ command: 16, frame: 3, lat: 59.91, lon: 10.71, alt: 30, params: [5, 0, 0, 0] });
  });
});
