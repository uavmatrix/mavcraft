import { beforeEach, describe, expect, it, vi } from "vitest";
import { bootValues, noteParamChanged, noteParamsLoaded, noteRestarted, noteVehicleKind, pendingFrameParams, resetFrameBoot, trackReboot, useFrameBoot } from "./frameReboot";

const p = (v: Record<string, number>) => Object.fromEntries(Object.entries(v).map(([k, value]) => [k, { value }]));
const pending = (sysid: number, params: Record<string, number>) => pendingFrameParams(useFrameBoot.getState().booted[sysid], p(params));

describe("QuadPlane frame reboot", () => {
  beforeEach(() => resetFrameBoot());

  it("keeps only the boot-only frame parameters", () => {
    expect(bootValues(p({ Q_FRAME_CLASS: 1, Q_FRAME_TYPE: 1, Q_TILT_TYPE: 0, FRAME_CLASS: 1, RTL_ALT: 100 }))).toEqual({ Q_FRAME_CLASS: 1, Q_FRAME_TYPE: 1, Q_TILT_TYPE: 0 });
  });

  it("needs a reboot once a frame value differs from the booted one", () => {
    noteParamsLoaded(1, p({ Q_FRAME_CLASS: 1, Q_FRAME_TYPE: 1, Q_TILT_TYPE: 0 }));
    expect(pending(1, { Q_FRAME_CLASS: 1, Q_FRAME_TYPE: 1, Q_TILT_TYPE: 0 })).toEqual([]);
    expect(noteParamChanged(1, "Q_FRAME_CLASS", 1, 2)).toBe(true);
    expect(noteParamChanged(1, "Q_TILT_TYPE", 0, 1)).toBe(true);
    expect(pending(1, { Q_FRAME_CLASS: 2, Q_FRAME_TYPE: 1, Q_TILT_TYPE: 1 })).toEqual(["Q_FRAME_CLASS", "Q_TILT_TYPE"]);
    // Written back to what it booted with: nothing waits.
    expect(pending(1, { Q_FRAME_CLASS: 1, Q_FRAME_TYPE: 1, Q_TILT_TYPE: 0 })).toEqual([]);
  });

  it("says so only on the write that makes a reboot needed", () => {
    noteParamsLoaded(1, p({ Q_FRAME_CLASS: 1 }));
    expect(noteParamChanged(1, "Q_FRAME_CLASS", 1, 2)).toBe(true);
    expect(noteParamChanged(1, "Q_FRAME_CLASS", 2, 3)).toBe(false);
    expect(noteParamChanged(1, "RTL_ALT", 100, 200)).toBe(false);
    expect(noteParamChanged(null, "Q_FRAME_CLASS", 1, 2)).toBe(false);
  });

  it("takes the value before the first write as booted when parameters were never loaded here", () => {
    expect(noteParamChanged(3, "Q_FRAME_TYPE", 1, 3)).toBe(true);
    expect(pending(3, { Q_FRAME_TYPE: 3 })).toEqual(["Q_FRAME_TYPE"]);
  });

  it("keeps a pending change when the parameters are read again (a refresh or a vehicle switch is no reboot)", () => {
    noteParamsLoaded(1, p({ Q_FRAME_CLASS: 1 }));
    noteParamChanged(1, "Q_FRAME_CLASS", 1, 2);
    noteParamsLoaded(1, p({ Q_FRAME_CLASS: 2, Q_TILT_TYPE: 0 }));
    expect(pending(1, { Q_FRAME_CLASS: 2, Q_TILT_TYPE: 0 })).toEqual(["Q_FRAME_CLASS"]);
  });

  it("shares what it knows with other windows through localStorage", () => {
    const mem = new Map<string, string>();
    vi.stubGlobal("localStorage", { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => void mem.set(k, v) });
    resetFrameBoot();
    noteParamsLoaded(1, p({ Q_FRAME_CLASS: 1 }));
    noteParamChanged(1, "Q_FRAME_CLASS", 1, 2);
    expect(JSON.parse(localStorage.getItem("mavcraft.frameBoot")!)).toEqual({ 1: { Q_FRAME_CLASS: 1 } });
    // A window opened now reads the cached (already written) value: the stored baseline wins.
    noteParamsLoaded(1, p({ Q_FRAME_CLASS: 2 }));
    expect(pending(1, { Q_FRAME_CLASS: 2 })).toEqual(["Q_FRAME_CLASS"]);
    vi.unstubAllGlobals();
  });

  it("is per vehicle", () => {
    noteParamsLoaded(1, p({ Q_FRAME_CLASS: 1 }));
    noteParamsLoaded(2, p({ Q_FRAME_CLASS: 1 }));
    noteParamChanged(1, "Q_FRAME_CLASS", 1, 2);
    expect(pending(1, { Q_FRAME_CLASS: 2 })).toEqual(["Q_FRAME_CLASS"]);
    expect(pending(2, { Q_FRAME_CLASS: 1 })).toEqual([]);
  });

  it("clears once a reboot is accepted, not when it is refused", async () => {
    noteParamsLoaded(1, p({ Q_FRAME_CLASS: 1 }));
    noteParamChanged(1, "Q_FRAME_CLASS", 1, 2);
    const now = p({ Q_FRAME_CLASS: 2 });
    const refused = Promise.reject(new Error("armed"));
    trackReboot(refused, 1, now);
    await refused.catch(() => {});
    await Promise.resolve();
    expect(pending(1, { Q_FRAME_CLASS: 2 })).toEqual(["Q_FRAME_CLASS"]);
    let accept = () => {};
    const ok = new Promise<void>((r) => (accept = r));
    // Parameters taken when sent: they are this vehicle's even if another becomes active before the answer.
    trackReboot(ok, 1, now);
    accept();
    await ok;
    await Promise.resolve();
    expect(pending(1, { Q_FRAME_CLASS: 2 })).toEqual([]);
  });

  it("takes what the autopilot set itself while booting from the first list after the reboot", async () => {
    // Turning Q_ENABLE on: ArduPlane boots the QuadPlane at 300 Hz (SITL: 50 before).
    noteParamsLoaded(1, p({ Q_ENABLE: 0, SCHED_LOOP_RATE: 50 }));
    noteParamChanged(1, "Q_ENABLE", 0, 1);
    const ok = Promise.resolve();
    trackReboot(ok, 1, p({ Q_ENABLE: 1, SCHED_LOOP_RATE: 50 }));
    await ok;
    await Promise.resolve();
    noteParamsLoaded(1, p({ Q_ENABLE: 1, SCHED_LOOP_RATE: 300 }));
    expect(pending(1, { Q_ENABLE: 1, SCHED_LOOP_RATE: 300 })).toEqual([]);
    // Later lists are no reboot again: a new write stays pending.
    noteParamChanged(1, "SCHED_LOOP_RATE", 300, 400);
    noteParamsLoaded(1, p({ Q_ENABLE: 1, SCHED_LOOP_RATE: 400 }));
    expect(pending(1, { Q_ENABLE: 1, SCHED_LOOP_RATE: 400 })).toEqual(["SCHED_LOOP_RATE"]);
  });

  it("keeps a write made between the reboot and the next list pending", async () => {
    noteParamsLoaded(1, p({ Q_FRAME_CLASS: 1 }));
    const ok = Promise.resolve();
    trackReboot(ok, 1, p({ Q_FRAME_CLASS: 1 }));
    await ok;
    await Promise.resolve();
    noteParamChanged(1, "Q_FRAME_CLASS", 1, 2);
    noteParamsLoaded(1, p({ Q_FRAME_CLASS: 2 }));
    expect(pending(1, { Q_FRAME_CLASS: 2 })).toEqual(["Q_FRAME_CLASS"]);
  });
});

describe("another vehicle behind the same id", () => {
  it("forgets what the old one booted with", () => {
    resetFrameBoot();
    expect(noteVehicleKind(7, "ardupilot:copter")).toBe(false);
    noteParamsLoaded(7, p({ SCHED_LOOP_RATE: 400 }) as never);
    expect(noteVehicleKind(7, "ardupilot:copter")).toBe(false);
    expect(useFrameBoot.getState().booted[7]).toEqual({ SCHED_LOOP_RATE: 400 });
    // A plane at the same id: its 50 Hz is not a pending change.
    expect(noteVehicleKind(7, "ardupilot:plane")).toBe(true);
    expect(useFrameBoot.getState().booted[7]).toBeUndefined();
    noteParamsLoaded(7, p({ SCHED_LOOP_RATE: 50 }) as never);
    expect(pending(7, { SCHED_LOOP_RATE: 50 })).toEqual([]);
  });
});

describe("a restart the app didn't send", () => {
  it("ends the wait: the battery was swapped, or it is another drone with the same id", () => {
    resetFrameBoot();
    noteParamsLoaded(1, p({ Q_FRAME_CLASS: 1, SCHED_LOOP_RATE: 300 }));
    noteParamChanged(1, "Q_FRAME_CLASS", 1, 2);
    expect(pending(1, { Q_FRAME_CLASS: 2, SCHED_LOOP_RATE: 300 })).toEqual(["Q_FRAME_CLASS"]);
    noteRestarted(1);
    expect(pending(1, { Q_FRAME_CLASS: 2, SCHED_LOOP_RATE: 300 })).toEqual([]);
    noteParamsLoaded(1, p({ Q_FRAME_CLASS: 2, SCHED_LOOP_RATE: 400 }));
    expect(pending(1, { Q_FRAME_CLASS: 2, SCHED_LOOP_RATE: 400 })).toEqual([]);
    // From here on a change waits again.
    expect(noteParamChanged(1, "Q_FRAME_CLASS", 2, 1)).toBe(true);
    expect(pending(1, { Q_FRAME_CLASS: 1 })).toEqual(["Q_FRAME_CLASS"]);
  });
  it("says a change made before the list is read again", () => {
    resetFrameBoot();
    noteParamsLoaded(1, p({ Q_FRAME_CLASS: 1 }));
    noteRestarted(1);
    expect(noteParamChanged(1, "Q_FRAME_CLASS", 1, 2)).toBe(true);
    noteParamsLoaded(1, p({ Q_FRAME_CLASS: 2 }));
    expect(pending(1, { Q_FRAME_CLASS: 2 })).toEqual(["Q_FRAME_CLASS"]);
  });
  it("keeps a write made after the app's own reboot was accepted waiting", async () => {
    resetFrameBoot();
    noteParamsLoaded(1, p({ Q_FRAME_CLASS: 1, SCHED_LOOP_RATE: 300 }));
    const ok = Promise.resolve();
    trackReboot(ok, 1, p({ Q_FRAME_CLASS: 1, SCHED_LOOP_RATE: 300 }));
    await ok;
    await Promise.resolve();
    noteParamChanged(1, "Q_FRAME_CLASS", 1, 2);
    noteRestarted(1);
    noteParamsLoaded(1, p({ Q_FRAME_CLASS: 2, SCHED_LOOP_RATE: 400 }));
    expect(pending(1, { Q_FRAME_CLASS: 2, SCHED_LOOP_RATE: 400 })).toEqual(["Q_FRAME_CLASS"]);
  });
});
