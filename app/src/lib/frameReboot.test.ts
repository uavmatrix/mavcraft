import { beforeEach, describe, expect, it } from "vitest";
import { bootValues, markBooted, noteParamChanged, noteParamsLoaded, pendingFrameParams, trackReboot, useFrameBoot } from "./frameReboot";

const p = (v: Record<string, number>) => Object.fromEntries(Object.entries(v).map(([k, value]) => [k, { value }]));
const pending = (sysid: number, params: Record<string, number>) => pendingFrameParams(useFrameBoot.getState().booted[sysid], p(params));

describe("QuadPlane frame reboot", () => {
  beforeEach(() => useFrameBoot.setState({ booted: {} }));

  it("keeps only the boot-only frame parameters", () => {
    expect(bootValues(p({ Q_FRAME_CLASS: 1, Q_FRAME_TYPE: 1, Q_TILT_TYPE: 0, FRAME_CLASS: 1, RTL_ALT: 100 }))).toEqual({ Q_FRAME_CLASS: 1, Q_FRAME_TYPE: 1, Q_TILT_TYPE: 0 });
  });

  it("needs a reboot once a frame value differs from the booted one", () => {
    noteParamsLoaded(1, p({ Q_FRAME_CLASS: 1, Q_FRAME_TYPE: 1, Q_TILT_TYPE: 0 }), true);
    expect(pending(1, { Q_FRAME_CLASS: 1, Q_FRAME_TYPE: 1, Q_TILT_TYPE: 0 })).toEqual([]);
    expect(noteParamChanged(1, "Q_FRAME_CLASS", 1, 2)).toBe(true);
    expect(noteParamChanged(1, "Q_TILT_TYPE", 0, 1)).toBe(true);
    expect(pending(1, { Q_FRAME_CLASS: 2, Q_FRAME_TYPE: 1, Q_TILT_TYPE: 1 })).toEqual(["Q_FRAME_CLASS", "Q_TILT_TYPE"]);
    // Written back to what it booted with: nothing waits.
    expect(pending(1, { Q_FRAME_CLASS: 1, Q_FRAME_TYPE: 1, Q_TILT_TYPE: 0 })).toEqual([]);
  });

  it("says so only on the write that makes a reboot needed", () => {
    noteParamsLoaded(1, p({ Q_FRAME_CLASS: 1 }), true);
    expect(noteParamChanged(1, "Q_FRAME_CLASS", 1, 2)).toBe(true);
    expect(noteParamChanged(1, "Q_FRAME_CLASS", 2, 3)).toBe(false);
    expect(noteParamChanged(1, "RTL_ALT", 100, 200)).toBe(false);
    expect(noteParamChanged(null, "Q_FRAME_CLASS", 1, 2)).toBe(false);
  });

  it("takes the value before the first write as booted when parameters were never loaded here", () => {
    expect(noteParamChanged(3, "Q_FRAME_TYPE", 1, 3)).toBe(true);
    expect(pending(3, { Q_FRAME_TYPE: 3 })).toEqual(["Q_FRAME_TYPE"]);
  });

  it("keeps a pending change when the vehicle's cached parameters come back (switching vehicles)", () => {
    noteParamsLoaded(1, p({ Q_FRAME_CLASS: 1 }), true);
    noteParamChanged(1, "Q_FRAME_CLASS", 1, 2);
    noteParamsLoaded(1, p({ Q_FRAME_CLASS: 2 }), false);
    expect(pending(1, { Q_FRAME_CLASS: 2 })).toEqual(["Q_FRAME_CLASS"]);
    // Downloaded again from the vehicle (after its reboot): what it runs now.
    noteParamsLoaded(1, p({ Q_FRAME_CLASS: 2 }), true);
    expect(pending(1, { Q_FRAME_CLASS: 2 })).toEqual([]);
  });

  it("is per vehicle", () => {
    noteParamsLoaded(1, p({ Q_FRAME_CLASS: 1 }), true);
    noteParamsLoaded(2, p({ Q_FRAME_CLASS: 1 }), true);
    noteParamChanged(1, "Q_FRAME_CLASS", 1, 2);
    expect(pending(1, { Q_FRAME_CLASS: 2 })).toEqual(["Q_FRAME_CLASS"]);
    expect(pending(2, { Q_FRAME_CLASS: 1 })).toEqual([]);
  });

  it("clears once a reboot is accepted, not when it is refused", async () => {
    noteParamsLoaded(1, p({ Q_FRAME_CLASS: 1 }), true);
    noteParamChanged(1, "Q_FRAME_CLASS", 1, 2);
    const now = p({ Q_FRAME_CLASS: 2 });
    const refused = Promise.reject(new Error("armed"));
    trackReboot(refused, 1, () => now);
    await refused.catch(() => {});
    await Promise.resolve();
    expect(pending(1, { Q_FRAME_CLASS: 2 })).toEqual(["Q_FRAME_CLASS"]);
    const ok = Promise.resolve();
    trackReboot(ok, 1, () => now);
    await ok;
    await Promise.resolve();
    expect(pending(1, { Q_FRAME_CLASS: 2 })).toEqual([]);
    markBooted(null, now);
  });
});
