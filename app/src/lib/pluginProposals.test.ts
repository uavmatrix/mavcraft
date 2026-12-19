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
});

describe("plugin mission proposals", () => {
  it("are checked and go into Plan unsaved on review", () => {
    expect(() => proposeMission("p", "P", [{ command: 99999, lat: 1, lon: 1, alt: 10 }], "")).toThrow(/unknown command/);
    expect(() => proposeMission("p", "P", [{ command: 16, lat: 100, lon: 1, alt: 10 }], "")).toThrow(/out of range/);
    expect(() => proposeMission("p", "P", [{ command: 16, lat: 1, lon: 1, alt: 10, frame: 6 }], "")).toThrow(/frame/);
    expect(() => proposeMission("p", "P", [], "")).toThrow();
    proposeMission("p", "P", [{ command: 22, lat: 59.9, lon: 10.7, alt: 20 }, { command: 16, lat: 59.91, lon: 10.71, alt: 30, params: [5] }], "a loop");
    expect(useApp.getState().mission).toEqual([]);
    const p = useProposals.getState().list[0];
    expect(reviewProposal(p)).toBe("ok");
    const m = useApp.getState().mission;
    expect(m.map((x) => [x.seq, x.command, x.x, x.y, x.z, x.frame, x.param1])).toEqual([
      [0, 22, 59.9, 10.7, 20, 3, 0],
      [1, 16, 59.91, 10.71, 30, 3, 5],
    ]);
    expect(useApp.getState().missionDirty).toBe(true);
    expect(useApp.getState().view).toBe("plan");
    expect(readMission()[1]).toEqual({ command: 16, frame: 3, lat: 59.91, lon: 10.71, alt: 30, params: [5, 0, 0, 0] });
  });
});
