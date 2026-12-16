import { describe, expect, it } from "vitest";
import type { MissionItem } from "./core";
import { EMPTY, MAX_AGE_MS, current, forgetResume, useResume, defaultFrom, finished, remaining, resumable, skippedBefore, stepFrom, track } from "./missionResume";
import { phaseOf } from "../components/ResumeCard";

const item = (command: number, x = 0, y = 0, frame = 3): MissionItem => ({ seq: 0, frame, command, param1: 0, param2: 0, param3: 0, param4: 0, x, y, z: 20 });
const wp = (n: number) => item(16, 59 + n * 0.001, 10);
// 0 home, 1 takeoff, 2 speed, 3 A, 4 B, 5 C, 6 D, 7 RTL
const mission: MissionItem[] = [item(16, 59, 10, 0), item(22), item(178, 0, 0, 2), wp(1), wp(2), wp(3), wp(4), item(20, 0, 0, 2)].map((it, i) => ({ ...it, seq: i }));

describe("resume tracking", () => {
  const T = (mode: string, wp: number, armed = true) => ({ mode, wp_current: wp, armed });

  it("remembers where the mission stopped and why", () => {
    let r = track(EMPTY, T("GUIDED", 0), "AUTO", 1);
    expect(r).toBe(EMPTY);
    r = track(r, T("AUTO", 3), "AUTO", 2);
    r = track(r, T("AUTO", 5), "AUTO", 3);
    expect(r).toMatchObject({ active: true, wp: 5, stoppedAt: null });
    // Same telemetry again: the same record (nothing to save).
    expect(track(r, T("AUTO", 5), "AUTO", 4)).toBe(r);
    r = track(r, T("RTL", 5), "AUTO", 5);
    expect(r).toMatchObject({ active: false, stoppedAt: 5, stoppedBy: "RTL", at: 5 });
    // Landing and disarming after that changes nothing.
    expect(track(r, T("RTL", 0, false), "AUTO", 6)).toBe(r);
    // Back in the mission: the offer goes.
    expect(track(r, T("AUTO", 5), "AUTO", 7)).toMatchObject({ active: true, stoppedAt: null });
  });

  it("a mission flown to its end offers nothing to continue or rebuild", () => {
    let r = track(EMPTY, T("AUTO", 6), "AUTO", 1);
    expect(r.done).toBe(false);
    // ArduCopter hovers at the last waypoint in AUTO with the mission complete.
    r = track(r, { ...T("AUTO", 6), mission_state: 5 }, "AUTO", 2);
    expect(r).toMatchObject({ active: true, wp: 6, done: true });
    expect(track(r, { ...T("AUTO", 6), mission_state: 5 }, "AUTO", 3)).toBe(r);
    // RTL pressed afterwards: no "continue" in the air, "done" once landed.
    r = track(r, { ...T("RTL", 6), mission_state: 5 }, "AUTO", 4);
    expect(r).toMatchObject({ stoppedAt: 6, stoppedBy: "RTL", done: true });
    expect(phaseOf(r, true, null)).toBeNull();
    expect(phaseOf(r, false, mission)).toBe("done");
    // Not before the vehicle's mission is read (and checked to be the one flown).
    expect(phaseOf(r, false, null)).toBeNull();
    // The vehicle holds no mission any more (only home): nothing to remove.
    expect(phaseOf(r, false, mission.slice(0, 1))).toBeNull();
    // Started again: a new run, not done.
    expect(track(r, { ...T("AUTO", 3), mission_state: 3 }, "AUTO", 5)).toMatchObject({ active: true, done: false });
  });

  it("a complete report that comes just after the mode change still counts", () => {
    let r = track(EMPTY, { ...T("AUTO", 6), mission_state: 3 }, "AUTO", 1);
    // HEARTBEAT says RTL before MISSION_CURRENT says complete.
    r = track(r, { ...T("RTL", 6), mission_state: 3 }, "AUTO", 2);
    expect(r).toMatchObject({ stoppedAt: 6, stoppedBy: "RTL", done: false });
    r = track(r, { ...T("RTL", 6), mission_state: 5 }, "AUTO", 3);
    expect(r).toMatchObject({ stoppedAt: 6, done: true });
    expect(phaseOf(r, true, null)).toBeNull();
    // Left part way: still an offer to continue.
    let p = track(EMPTY, { ...T("AUTO", 4), mission_state: 3 }, "AUTO", 1);
    p = track(p, { ...T("RTL", 4), mission_state: 4 }, "AUTO", 2);
    expect(phaseOf(p, true, null)).toBe("continue");
  });

  it("the mission's own Return item ends it (ArduPlane switches to RTL for it)", () => {
    let r = track(EMPTY, { ...T("AUTO", 5), mission_state: 3, nav_command: 16 }, "AUTO", 1);
    // Same tick: RTL mode and the current item is the mission's Return.
    let a = track(r, { ...T("RTL", 6), mission_state: 3, nav_command: 20 }, "AUTO", 2);
    expect(a).toMatchObject({ stoppedBy: "RTL", done: true });
    expect(phaseOf(a, true, null)).toBeNull();
    // HEARTBEAT first, then MISSION_CURRENT moves on to the Return item.
    a = track(r, { ...T("RTL", 5), mission_state: 3, nav_command: 16 }, "AUTO", 2);
    expect(a.done).toBe(false);
    a = track(a, { ...T("RTL", 6), mission_state: 3, nav_command: 20 }, "AUTO", 3);
    expect(a.done).toBe(true);
    // RTL pressed part way: the current item stays a waypoint, the offer stays.
    r = track(EMPTY, { ...T("AUTO", 3), nav_command: 16 }, "AUTO", 1);
    r = track(r, { ...T("RTL", 3), nav_command: 16 }, "AUTO", 2);
    expect(phaseOf(r, true, null)).toBe("continue");
  });

  it("disarming in the mission mode stops it with no mode", () => {
    let r = track(EMPTY, T("AUTO", 7), "AUTO", 1);
    r = track(r, T("AUTO", 7, false), "AUTO", 2);
    expect(r).toMatchObject({ stoppedAt: 7, stoppedBy: "" });
  });

  it("starts afresh from a record older than the expiry", () => {
    const old = { ...EMPTY, wp: 5, active: true, at: 1 };
    // Reopened a day later, disarmed: no stale offer.
    expect(track(old, T("LAND", 0, false), "AUTO", 1 + MAX_AGE_MS + 1)).toBe(EMPTY);
  });

  it("a rebuilt mission stays ready until it is past the takeoff", () => {
    const ready = { ...EMPTY, readyAt: 3, fp: "abc", at: 1 };
    // Armed in AUTO on the ground, still on the takeoff item.
    expect(track(ready, T("AUTO", 1), "AUTO", 2)).toBe(ready);
    expect(track(ready, T("AUTO", 3), "AUTO", 3)).toMatchObject({ active: true, readyAt: null, fp: null });
  });

  it("does nothing for a vehicle with no mission mode", () => {
    expect(track(EMPTY, T("AUTO", 3), null, 1)).toBe(EMPTY);
  });

  it("forgets old offers", () => {
    const r = { ...EMPTY, stoppedAt: 4, at: 1000 };
    expect(current(r, 1000 + MAX_AGE_MS - 1)).toBe(r);
    expect(current(r, 1000 + MAX_AGE_MS + 1)).toBeNull();
    expect(current(undefined, 0)).toBeNull();
  });
});

describe("what to offer", () => {
  it("offers the last waypoint reached", () => {
    expect(resumable(mission)).toEqual([4, 5, 6]);
    expect(defaultFrom(mission, 5)).toBe(4);
    expect(defaultFrom(mission, 7)).toBe(6);
    // Flying to B: resuming at A would skip nothing, so B.
    expect(defaultFrom(mission, 4)).toBe(4);
    // Flying to A: nothing flown yet.
    expect(defaultFrom(mission, 3)).toBeNull();
    expect(skippedBefore(mission, 4)).toBe(1);
    expect(skippedBefore(mission, 6)).toBe(3);
    expect(stepFrom(mission, 4, -1)).toBe(4);
    expect(stepFrom(mission, 4, 1)).toBe(5);
    expect(stepFrom(mission, 6, 1)).toBe(6);
  });

  it("an ROI is not a waypoint to resume at", () => {
    // home, takeoff, A, B, ROI (195, with a position), C, RTL
    const roi: MissionItem[] = [mission[0], mission[1], wp(1), wp(2), item(195, 59.5, 10), wp(3), item(20, 0, 0, 2)].map((it, i) => ({ ...it, seq: i }));
    expect(resumable(roi)).toEqual([3, 5]);
    expect(defaultFrom(roi, 5)).toBe(3);
    expect(skippedBefore(roi, 5)).toBe(2);
  });

  it("knows a finished mission", () => {
    expect(remaining(mission, 5)).toBe(2);
    expect(finished(mission, 6)).toBe(false);
    expect(finished(mission, 7)).toBe(true);
    expect(finished([], 3)).toBe(true);
    const landing = [...mission.slice(0, 7), item(21, 59.01, 10)];
    expect(finished(landing, 7)).toBe(true);
  });

  it("picks the card", () => {
    const stopped = { ...EMPTY, stoppedAt: 5, stoppedBy: "RTL", at: 1 };
    expect(phaseOf(null, false, mission)).toBeNull();
    expect(phaseOf({ ...stopped, active: true }, true, mission)).toBeNull();
    expect(phaseOf(stopped, true, null)).toBe("continue");
    expect(phaseOf({ ...stopped, stoppedBy: "" }, true, null)).toBeNull();
    expect(phaseOf(stopped, false, null)).toBeNull();
    expect(phaseOf(stopped, false, mission)).toBe("resume");
    expect(phaseOf({ ...stopped, stoppedAt: 7 }, false, mission)).toBe("done");
    // Nothing on the vehicle: no "Mission complete, remove it?" card.
    expect(phaseOf(stopped, false, [])).toBeNull();
    expect(phaseOf(stopped, false, mission.slice(0, 1))).toBeNull();
    expect(phaseOf({ ...stopped, stoppedAt: null, readyAt: 3 }, false, mission)).toBe("ready");
  });
});

describe("forgetResume", () => {
  it("drops the offers of the given ids only", () => {
    const rec = { ...EMPTY, readyAt: 1, fp: "x", at: Date.now() };
    useResume.getState().set({ records: { "1": rec, "2": rec } });
    forgetResume([1, 7]);
    expect(Object.keys(useResume.getState().records)).toEqual(["2"]);
  });
});
