import { describe, expect, it } from "vitest";
import { missionProgress, routeParts, waypointFlown, wpState, type MissionProgress } from "./missionProgress";

// Home and four places 1000 m apart, going north. Row 3 is not a place (a camera trigger).
const M = 1 / 111_320;
const route = [0, 1, 2, 4, 5].map((seq, i) => ({ seq, lat: 60 + i * 1000 * M, lon: 7, d: i * 1000 }));
const tel = (wp: number, m: number, o = {}) => ({ armed: true, mode: "AUTO", wp_current: wp, lat: 60 + m * M, lon: 7, has_position: true, mission_state: 3, ...o });
const step = (p: MissionProgress | null, t: ReturnType<typeof tel> | null, trail: [number, number][] = []) => missionProgress(p, t, "AUTO", route, trail);
const trailTo = (m: number, from = 0): [number, number][] => Array.from({ length: Math.ceil((m - from) / 50) + 1 }, (_, i) => [60 + (from + i * 50) * M, 7]);

describe("the waypoint the distance is to", () => {
  it("is the current item while the mission is flown", () => {
    expect(waypointFlown({ mode: "AUTO", wp_current: 2, mission_state: 3 }, "AUTO")).toBe(2);
    // Not every version sends the state.
    expect(waypointFlown({ mode: "MISSION", wp_current: 2, mission_state: 0 }, "MISSION")).toBe(2);
    // The landing part of a mission, flown in a mode of its own.
    expect(waypointFlown({ mode: "AUTO_RTL", wp_current: 7, mission_state: 3 }, "AUTO")).toBe(7);
  });
  it("is none once it left the mission: the distance is to home or the point picked", () => {
    expect(waypointFlown({ mode: "RTL", wp_current: 2, mission_state: 2 }, "AUTO")).toBeNull();
    expect(waypointFlown({ mode: "GUIDED", wp_current: 2, mission_state: 0 }, "AUTO")).toBeNull();
    // The mission's state comes later than the mode, or not at all on a slow link.
    expect(waypointFlown({ mode: "RTL", wp_current: 2, mission_state: 3 }, "AUTO")).toBeNull();
  });
  it("is none without a mission, and as sent while its modes aren't known", () => {
    expect(waypointFlown({ mode: "GUIDED", wp_current: 0 }, "AUTO")).toBeNull();
    expect(waypointFlown({ mode: "?", wp_current: 2 }, null)).toBe(2);
  });
});

describe("missionProgress", () => {
  it("has nothing flown on the ground, without a mission mode, or without a route", () => {
    expect(step(null, null)).toBeNull();
    expect(step(null, tel(2, 0, { armed: false }))).toBeNull();
    expect(missionProgress(null, tel(2, 0), null, route, [])).toBeNull();
    expect(missionProgress(null, tel(2, 0), "AUTO", route.slice(0, 1), [])).toBeNull();
  });
  it("follows the vehicle along the leg it is on", () => {
    let p = step(null, tel(1, 400));
    expect(p?.next).toBe(1);
    expect(p?.d).toBeCloseTo(400, 0);
    p = step(p, tel(2, 1500));
    expect(p?.next).toBe(2);
    expect(p?.d).toBeCloseTo(1500, 0);
    expect([...p!.flown]).toEqual([1]);
  });
  it("takes a row that is not a place as on the way to the next place", () => {
    expect(step(null, tel(3, 2200))?.next).toBe(4);
  });
  it("keeps the same object while the move is too small to see", () => {
    const p = step(null, tel(1, 400));
    expect(step(p, tel(1, 401))).toBe(p);
    expect(step(p, tel(1, 410))).not.toBe(p);
  });
  it("freezes when it leaves the mission in the air, and clears on disarm", () => {
    const p = step(step(null, tel(1, 900)), tel(2, 1500));
    const rtl = step(p, tel(2, 700, { mode: "RTL" }));
    expect(rtl).toEqual({ ...p, next: null });
    expect(step(rtl, tel(2, 300, { mode: "RTL" }))).toBe(rtl);
    expect(step(rtl, tel(2, 0, { mode: "RTL", armed: false }))).toBeNull();
    // Back in the mission: goes on.
    expect(step(rtl, tel(2, 1600))?.next).toBe(2);
  });
  it("knows from the trail what was flown before the app opened", () => {
    const p = step(null, tel(4, 2500), trailTo(2500));
    expect([...p!.flown]).toEqual([1, 2]);
  });
  it("tells legs that were jumped over from flown ones", () => {
    // Set to row 5 while on the way to row 1.
    const p = step(step(null, tel(1, 500), trailTo(500)), tel(5, 500), trailTo(500));
    expect([...p!.flown]).toEqual([]);
    // The leg being flown is orange up to the vehicle, which has not reached it yet.
    expect(routeParts(route, p).map((x) => x.state)).toEqual(["skipped", "ahead"]);
    expect(wpState(route[2], p)).toBe("skipped");
  });
  it("puts legs ahead again when the mission jumps back", () => {
    const late = step(step(step(null, tel(1, 900)), tel(2, 1900)), tel(4, 2500));
    expect([...late!.flown]).toEqual([1, 2]);
    expect([...step(late, tel(2, 2400))!.flown]).toEqual([1]);
  });
  it("is all flown once the vehicle says the mission is complete", () => {
    let p: MissionProgress | null = null;
    for (const [wp, m] of [[1, 900], [2, 1900], [4, 2900], [5, 3990]]) p = step(p, tel(wp, m));
    p = step(p, tel(5, 4000, { mission_state: 5 }));
    expect(p?.next).toBeNull();
    expect(p?.d).toBe(4000);
    expect(routeParts(route, p)).toEqual([{ from: 0, to: 4000, state: "flown" }]);
  });
});

describe("routeParts", () => {
  it("is one piece ahead with no progress", () => {
    expect(routeParts(route, null)).toEqual([{ from: 0, to: 4000, state: "ahead" }]);
  });
  it("cuts the leg it is on where the vehicle is", () => {
    const p = { d: 1500, next: 2, flown: new Set([1]) };
    expect(routeParts(route, p)).toEqual([
      { from: 0, to: 1500, state: "flown" },
      { from: 1500, to: 4000, state: "ahead" },
    ]);
    expect(route.map((v) => wpState(v, p)).slice(1)).toEqual(["flown", "next", "ahead", "ahead"]);
  });
});
