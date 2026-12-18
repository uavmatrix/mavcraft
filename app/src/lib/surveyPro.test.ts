import { describe, expect, it } from "vitest";
import type { MissionItem } from "./core";
import { PLAN_VEHICLES, SURVEY_DEFAULTS, frameAt, planProblem, planSurvey, sortiePlan, surveyItems, type LatLon, type Pass, type SurveySettings, type SurveyShape } from "./survey";
import { blockedIntervals, clipPolyline, insetPolygon, laneCells, routeAround, signedArea, type XY } from "./surveyGeo";
import { followTerrain, simplify, FollowError } from "./terrainFollow";
import { followPlaced } from "./surveyState";
import { placeSurvey, ringsOf, surveyLines } from "./surveyState";

const HOME: LatLon = { lat: -35.363261, lon: 149.16523 };
const f = frameAt(HOME);
const rect = (w: number, h: number, dx = 0, dy = 0): LatLon[] =>
  [
    { x: dx, y: dy },
    { x: dx + w, y: dy },
    { x: dx + w, y: dy + h },
    { x: dx, y: dy + h },
  ].map(f.from);
const S = (p: Partial<SurveySettings> = {}): SurveySettings => ({ ...SURVEY_DEFAULTS, useCamera: false, laneSpacing: 20, triggerDist: 10, takeoffReturn: false, ...p });
const copter = PLAN_VEHICLES.find((p) => p.id === "ap-copter")!.v;
const px4 = PLAN_VEHICLES.find((p) => p.id === "px4-copter")!.v;

/** Every straight piece the vehicle flies, in the survey's own frame (via, leads, passes). */
function legs(passes: Pass[], from: LatLon | null): [XY, XY][] {
  const out: [XY, XY][] = [];
  let prev = from ? f.to(from) : null;
  for (const p of passes) {
    for (const q of [...(p.via ?? []), p.leadIn, ...p.pts, p.leadOut].filter((x): x is LatLon => !!x)) {
      const c = f.to(q);
      if (prev) out.push([prev, c]);
      prev = c;
    }
  }
  return out;
}

describe("no-fly zones", () => {
  const hole = rect(60, 60, 70, 20);
  const shape: SurveyShape = { kind: "grid", pts: rect(200, 100), center: HOME, radius: 5, holes: [hole] };

  it("keeps lanes and transits the margin away from a zone in the middle", () => {
    const from = f.from({ x: -50, y: -50 });
    const plan = planSurvey(shape, S({ angle: 90, holeMargin: 10 }), from);
    const z = [hole.map(f.to)];
    for (const [a, b] of legs(plan.passes, from)) expect(blockedIntervals(a, b, z, 9.9)).toEqual([]);
    expect(plan.stats.blocked).toBe(false);
    // Lanes on both sides of the zone: the left part, the right part and the full lanes above and below.
    expect(plan.passes.length).toBeGreaterThan(5);
    // The area counts without the zone.
    expect(plan.stats.area).toBeCloseTo(200 * 100 - 60 * 60, -2);
  });

  it("flies the parts beside a zone one after the other, not lane by lane across it", () => {
    const plan = planSurvey(shape, S({ angle: 90, holeMargin: 5 }), HOME);
    // A detour around the zone between every pair of pieces would be many; cell by cell needs few.
    const detours = plan.passes.filter((p) => p.via?.length).length;
    expect(detours).toBeLessThanOrEqual(3);
  });

  it("routes a transit around a zone and refuses one it can't leave", () => {
    const z = [[{ x: -10, y: -10 }, { x: 10, y: -10 }, { x: 10, y: 10 }, { x: -10, y: 10 }]];
    const path = routeAround({ x: -50, y: 0 }, { x: 50, y: 0 }, z, 5)!;
    expect(path.length).toBeGreaterThan(0);
    const all = [{ x: -50, y: 0 }, ...path, { x: 50, y: 0 }];
    for (let i = 1; i < all.length; i++) expect(blockedIntervals(all[i - 1], all[i], z, 4.9)).toEqual([]);
    // Boxed in by a ring of zones: no way out.
    const box = [
      [{ x: -40, y: -40 }, { x: 40, y: -40 }, { x: 40, y: -30 }, { x: -40, y: -30 }],
      [{ x: -40, y: 30 }, { x: 40, y: 30 }, { x: 40, y: 40 }, { x: -40, y: 40 }],
      [{ x: -40, y: -40 }, { x: -30, y: -40 }, { x: -30, y: 40 }, { x: -40, y: 40 }],
      [{ x: 30, y: -40 }, { x: 40, y: -40 }, { x: 40, y: 40 }, { x: 30, y: 40 }],
    ];
    expect(routeAround({ x: 0, y: 0 }, { x: 100, y: 0 }, box, 5)).toBeNull();
  });

  it("refuses a transit that starts or ends inside a zone instead of flying through it", () => {
    const z = [[{ x: -10, y: -10 }, { x: 10, y: -10 }, { x: 10, y: 10 }, { x: -10, y: 10 }]];
    expect(routeAround({ x: 0, y: 0 }, { x: 50, y: 0 }, z, 5)).toBeNull();
    expect(routeAround({ x: 50, y: 0 }, { x: 12, y: 0 }, z, 5)).toBeNull();
    // Home inside a zone: the plan is blocked and can't be written.
    const home = f.from({ x: -40, y: -40 });
    const plan = planSurvey({ ...shape, holes: [hole, rect(20, 20, -50, -50)] }, S({ angle: 90, holeMargin: 5 }), home);
    expect(plan.stats.blocked).toBe(true);
    expect(planProblem(plan)).toBe("blocked");
    const m: MissionItem = { seq: 0, frame: 0, command: 16, param1: 0, param2: 0, param3: 0, param4: 0, x: home.lat, y: home.lon, z: 0 };
    expect(placeSurvey([m], { ...shape, holes: [hole, rect(20, 20, -50, -50)] }, S({ angle: 90, holeMargin: 5 }), copter, null, []).problem).toBe("blocked");
  });

  it("flies home round a zone after the last pass, with the camera off on every detour", () => {
    // The zone sits between the area and home: the way back goes round it before the return.
    const area = rect(100, 60, 0, 100);
    const wall = rect(160, 20, -30, 60);
    const home = f.from({ x: 50, y: 0 });
    const sh: SurveyShape = { kind: "grid", pts: area, center: HOME, radius: 5, holes: [wall] };
    const st = S({ angle: 90, holeMargin: 5, trigger: true, triggerInTurns: true, takeoffReturn: true });
    const plan = planSurvey(sh, st, home);
    expect(plan.stats.blocked).toBe(false);
    expect(plan.back?.length).toBeGreaterThan(0);
    const items = surveyItems(plan, st, copter, { takeoff: true, rtl: true });
    const rtl = items.findIndex((i) => i.command === 20);
    const wps = items.slice(0, rtl).filter((i) => i.command === 16);
    const lastWp = wps[wps.length - 1];
    const tail = [f.to({ lat: lastWp.x, lon: lastWp.y }), f.to(home)];
    expect(blockedIntervals(tail[0], tail[1], [wall.map(f.to)], 4.9)).toEqual([]);
    // The lines the maps draw include the way home.
    expect(surveyLines(plan, home, home, 0).back.length).toBeGreaterThan(2);
    // Camera: each detour between passes is flown with the trigger off.
    // Two areas with a wide zone between them: going from one to the other is a detour.
    const p2 = planSurvey({ kind: "grid", pts: rect(100, 60, 0, 100), areas: [rect(100, 60, 0, -60)], center: HOME, radius: 5, holes: [rect(400, 20, -150, 30)] }, st, f.from({ x: -20, y: 130 }));
    expect(p2.stats.blocked).toBe(false);
    const it2 = surveyItems(p2, st, copter, { takeoff: false, rtl: false });
    let on = false;
    let wpSince = 0;
    const detourWps = new Set(p2.passes.slice(1).flatMap((p) => (p.via ?? []).map((q) => `${q.lat},${q.lon}`)));
    expect(detourWps.size).toBeGreaterThan(0);
    for (const i of it2) {
      if (i.command === 206) on = i.param1 > 0;
      if (i.command === 16 && detourWps.has(`${i.x},${i.y}`)) {
        expect(on).toBe(false);
        wpSince++;
      }
    }
    expect(wpSince).toBe(detourWps.size);
  });

  it("keeps the way home round a zone when an RTL is already there", () => {
    const sh: SurveyShape = { kind: "grid", pts: rect(100, 60, 0, 100), center: HOME, radius: 5, holes: [rect(160, 20, -30, 60)] };
    const homeLL = f.from({ x: 50, y: 0 });
    const m = (cmd: number, p: LatLon | null, seq: number): MissionItem => ({ seq, frame: 3, command: cmd, param1: 0, param2: 0, param3: 0, param4: 0, x: p?.lat ?? 0, y: p?.lon ?? 0, z: p ? 20 : 0 });
    const r = placeSurvey([m(16, homeLL, 0), m(22, null, 1), m(20, null, 2)], sh, S({ angle: 90, holeMargin: 5, takeoffReturn: true }), copter, null, []);
    const rtl = r.mission.findIndex((i) => i.command === 20);
    expect(r.mission.filter((i) => i.command === 20).length).toBe(1);
    const lastWp = r.mission.slice(0, rtl).filter((i) => i.command === 16).pop()!;
    expect(blockedIntervals(f.to({ lat: lastWp.x, lon: lastWp.y }), f.to(homeLL), [sh.holes![0].map(f.to)], 4.9)).toEqual([]);
  });

  it("routes and budgets every flight of a split survey from the waypoint it follows (each replays the mission before it)", () => {
    // Home south of a wall; the survey is inserted after a waypoint north of it, beside the area.
    const area = rect(200, 200, 0, 100);
    const wall = rect(400, 20, -100, 40);
    const homeLL = f.from({ x: 100, y: 0 });
    const wpLL = f.from({ x: -30, y: 150 });
    const sh: SurveyShape = { kind: "grid", pts: area, center: HOME, radius: 5, holes: [wall] };
    const plan = planSurvey(sh, S({ angle: 90, holeMargin: 5, alt: 30, split: true, splitMinutes: 6, splitReserve: 0, speed: 5 }), wpLL, homeLL);
    expect(plan.splitTooShort).toBeFalsy();
    expect(plan.stats.blocked).toBe(false);
    expect(plan.sorties!.length).toBeGreaterThan(1);
    // Flight 1 goes straight on from the waypoint: no detour round the wall to get to its first lane.
    expect(plan.sorties![0].passes[0].via ?? []).toEqual([]);
    expect(surveyLines(plan, wpLL, homeLL, 0).approach[0]).toEqual(wpLL);
    // Later flights replay the mission up to that waypoint too: same start, no detour from home.
    expect(plan.sorties![1].passes[0].via ?? []).toEqual([]);
    expect(surveyLines(plan, wpLL, homeLL, 1).approach[0]).toEqual(wpLL);
    // But each one flies home round the wall.
    expect(plan.sorties![1].back.length).toBeGreaterThan(0);
  });

  it("routes the leg on to the next waypoint round a zone, and refuses one it can't get to", () => {
    const sh: SurveyShape = { kind: "grid", pts: rect(100, 60, 0, 100), center: HOME, radius: 5, holes: [rect(160, 20, -30, 60)] };
    const homeLL = f.from({ x: -200, y: 300 });
    const m = (cmd: number, p: LatLon | null, seq: number): MissionItem => ({ seq, frame: 3, command: cmd, param1: 0, param2: 0, param3: 0, param4: 0, x: p?.lat ?? 0, y: p?.lon ?? 0, z: p ? 20 : 0 });
    const nextWp = f.from({ x: 50, y: 0 });
    const st = S({ angle: 90, holeMargin: 5 });
    const r = placeSurvey([m(16, homeLL, 0), m(183, null, 1), m(16, nextWp, 2)], sh, st, copter, null, [0]);
    expect(r.problem).toBeNull();
    const at = r.mission.findIndex((i, n) => n > 0 && i.command === 16 && i.x === nextWp.lat && i.y === nextWp.lon);
    const prev = r.mission.slice(0, at).filter((i) => i.command === 16).pop()!;
    expect(blockedIntervals(f.to({ lat: prev.x, lon: prev.y }), f.to(nextWp), [sh.holes![0].map(f.to)], 4.9)).toEqual([]);
    // A camera target (ROI) before an RTL is not where the vehicle goes: the way on is still home, round the zone.
    const roi: MissionItem = { ...m(195, f.from({ x: 50, y: 300 }), 1), frame: 3 };
    const r2 = placeSurvey([m(16, f.from({ x: 50, y: 0 }), 0), roi, m(20, null, 2)], sh, st, copter, null, [0]);
    expect(r2.plan.exit).toEqual(f.from({ x: 50, y: 0 }));
    expect(r2.plan.back?.length).toBeGreaterThan(0);
    // The next waypoint inside a zone: refused.
    const inside = f.from({ x: 50, y: 70 });
    expect(placeSurvey([m(16, homeLL, 0), m(16, inside, 1)], sh, st, copter, null, [0]).problem).toBe("blocked");
  });

  it("gives a corridor its line handles with its zones", () => {
    const line = [f.from({ x: 0, y: 0 }), f.from({ x: 200, y: 0 })];
    const rings = ringsOf({ kind: "corridor", pts: line, center: HOME, radius: 5, holes: [hole] });
    expect(rings.map((r) => r.ref)).toEqual([0, -1]);
    expect(rings[0].pts).toBe(line);
  });

  it("never lets a transit inside the keep-away margin", () => {
    const z = [[{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 10, y: 10 }, { x: 0, y: 10 }]];
    // 9.9 m from the zone with a 10 m margin: not a straight line.
    expect(routeAround({ x: -20, y: 19.9 }, { x: 30, y: 19.9 }, z, 10)).not.toEqual([]);
    expect(routeAround({ x: -20, y: 20.5 }, { x: 30, y: 20.5 }, z, 10)).toEqual([]);
  });

  it("doesn't split surveys for rovers and boats", () => {
    const rover = PLAN_VEHICLES.find((p) => p.id === "ap-rover")!.v;
    const home: MissionItem = { seq: 0, frame: 0, command: 16, param1: 0, param2: 0, param3: 0, param4: 0, x: HOME.lat, y: HOME.lon, z: 0 };
    const r = placeSurvey([home], { kind: "grid", pts: rect(400, 300, 100, 100), center: HOME, radius: 5 }, S({ angle: 90, split: true, splitMinutes: 3 }), rover, null, []);
    expect(r.plan.sorties).toBeUndefined();
    expect(r.problem).toBeNull();
  });

  it("counts a corner that only touches a lane consistently", () => {
    // The corner at (0,0) touches y=0; the zone's lower bay x 10..30 is crossed further on.
    const z = [{ x: -5, y: 5 }, { x: 0, y: 0 }, { x: 5, y: 5 }, { x: 10, y: 5 }, { x: 10, y: -10 }, { x: 30, y: -10 }, { x: 30, y: 10 }, { x: -5, y: 10 }];
    const iv = blockedIntervals({ x: -10, y: 0 }, { x: 40, y: 0 }, [z], 1);
    const at = (x: number) => iv.some(([s, e]) => -10 + 50 * s <= x && x <= -10 + 50 * e);
    for (const x of [12, 20, 28]) expect(at(x)).toBe(true);
    expect(at(-8)).toBe(false);
    expect(at(36)).toBe(false);
  });

  it("cuts a corridor where it crosses a zone", () => {
    const line = [{ x: 0, y: 0 }, { x: 300, y: 0 }].map(f.from);
    const z = rect(40, 100, 130, -50);
    const plan = planSurvey({ kind: "corridor", pts: line, center: HOME, radius: 5, holes: [z] }, S({ width: 20, holeMargin: 5 }), HOME);
    expect(plan.passes.length).toBe(2);
    for (const [a, b] of legs(plan.passes, HOME)) expect(blockedIntervals(a, b, [z.map(f.to)], 4.9)).toEqual([]);
  });

  it("clips a polyline into the clear pieces", () => {
    const z = [[{ x: 40, y: -5 }, { x: 60, y: -5 }, { x: 60, y: 5 }, { x: 40, y: 5 }]];
    const pieces = clipPolyline([{ x: 0, y: 0 }, { x: 100, y: 0 }], z, 0);
    expect(pieces).toHaveLength(2);
    expect(pieces[0][1].x).toBeCloseTo(40, 6);
    expect(pieces[1][0].x).toBeCloseTo(60, 6);
  });
});

describe("several areas", () => {
  it("surveys every area, nearest first", () => {
    const shape: SurveyShape = { kind: "grid", pts: rect(100, 60, 400, 0), center: HOME, radius: 5, areas: [rect(100, 60, 0, 0)] };
    const plan = planSurvey(shape, S({ angle: 90 }), f.from({ x: -20, y: 0 }));
    const xs = plan.passes.map((p) => f.to(p.pts[0]).x);
    // The near area (x 0..100) comes first, then the far one.
    expect(Math.max(...xs.slice(0, 3))).toBeLessThan(150);
    expect(Math.max(...xs)).toBeGreaterThan(350);
    expect(plan.stats.area).toBeCloseTo(12000, -2);
  });

  it("groups lane pieces into cells one to one", () => {
    const L = (line: number, u0: number, u1: number) => ({ line, u0, u1 });
    // A bay splits lines 1-2 into two pieces.
    const cells = laneCells([[L(0, 0, 100)], [L(1, 0, 40), L(1, 60, 100)], [L(2, 0, 40), L(2, 60, 100)], [L(3, 0, 100)]]);
    expect(cells.map((c) => c.length)).toEqual([1, 2, 2, 1]);
  });
});

describe("spiral and perimeter", () => {
  it("insets a rectangle and stops when nothing is left", () => {
    const r = insetPolygon([{ x: 0, y: 0 }, { x: 200, y: 0 }, { x: 200, y: 100 }, { x: 0, y: 100 }], 10)!;
    expect(Math.abs(signedArea(r))).toBeCloseTo(180 * 80, 3);
    expect(insetPolygon([{ x: 0, y: 0 }, { x: 200, y: 0 }, { x: 200, y: 100 }, { x: 0, y: 100 }], 50)).toBeNull();
  });

  it("insets a concave L shape without crossing itself", () => {
    const l = [{ x: 0, y: 0 }, { x: 100, y: 0 }, { x: 100, y: 30 }, { x: 30, y: 30 }, { x: 30, y: 100 }, { x: 0, y: 100 }];
    const r = insetPolygon(l, 10)!;
    expect(r).toHaveLength(6);
    expect(Math.abs(signedArea(r))).toBeGreaterThan(0);
  });

  it("spirals inwards ring by ring, a lane apart", () => {
    const plan = planSurvey({ kind: "grid", pts: rect(200, 100), center: HOME, radius: 5 }, S({ pattern: "spiral" }), f.from({ x: -10, y: -10 }));
    // Rings 10 and 30 m in; the middle that is left (less than a lane) gets one at 40 m.
    expect(plan.passes).toHaveLength(3);
    const minX = plan.passes.map((p) => Math.min(...p.pts.map((q) => f.to(q).x)));
    expect(minX[0]).toBeCloseTo(10, 1);
    expect(minX[1]).toBeCloseTo(30, 1);
    expect(minX[2]).toBeCloseTo(40, 1);
    // Each ring closes, and starts at the corner nearest the vehicle.
    expect(plan.passes[0].pts[0]).toEqual(plan.passes[0].pts[plan.passes[0].pts.length - 1]);
    const s0 = f.to(plan.passes[0].pts[0]);
    expect(s0.x).toBeCloseTo(10, 1);
    expect(s0.y).toBeCloseTo(10, 1);
    // From the middle out: the same rings, reversed.
    const out = planSurvey({ kind: "grid", pts: rect(200, 100), center: HOME, radius: 5 }, S({ pattern: "spiral", spiralOut: true }), HOME);
    expect(Math.min(...out.passes[0].pts.map((q) => f.to(q).x))).toBeCloseTo(40, 1);
  });

  it("flies the set number of perimeter loops", () => {
    const plan = planSurvey({ kind: "grid", pts: rect(400, 400), center: HOME, radius: 5 }, S({ pattern: "perimeter", loops: 2 }), HOME);
    expect(plan.passes).toHaveLength(2);
  });

  it("keeps rings out of no-fly zones", () => {
    const hole = rect(30, 30, -10, 40);
    const plan = planSurvey({ kind: "grid", pts: rect(200, 100), center: HOME, radius: 5, holes: [hole] }, S({ pattern: "perimeter", loops: 1, holeMargin: 5 }), HOME);
    expect(plan.passes.length).toBe(1);
    for (const [a, b] of legs(plan.passes, HOME)) expect(blockedIntervals(a, b, [hole.map(f.to)], 4.9)).toEqual([]);
  });
});

describe("one flight per battery", () => {
  const shape: SurveyShape = { kind: "grid", pts: rect(600, 400, 50, 50), center: HOME, radius: 5 };
  const s = S({ angle: 90, speed: 10, alt: 50, split: true, splitMinutes: 6, splitReserve: 20 });

  it("splits into flights that each fit the battery, covering every lane", () => {
    const whole = planSurvey(shape, { ...s, split: false }, HOME);
    const plan = planSurvey(shape, s, HOME, HOME);
    expect(plan.sorties!.length).toBeGreaterThan(1);
    for (const so of plan.sorties!) expect(so.time).toBeLessThanOrEqual(6 * 60 * 0.8 + 1e-6);
    // Same photographed length in total (a lane may be cut between two flights).
    const len = (ps: Pass[]) => ps.reduce((a, p) => a + p.pts.reduce((d, q, i) => (i ? d + Math.hypot(f.to(q).x - f.to(p.pts[i - 1]).x, f.to(q).y - f.to(p.pts[i - 1]).y) : 0), 0), 0);
    expect(len(plan.sorties!.flatMap((x) => x.passes))).toBeCloseTo(len(whole.passes), 0);
    // Each flight picks up where the last one stopped.
    for (let i = 1; i < plan.sorties!.length; i++) {
      const prev = plan.sorties![i - 1];
      const a = f.to(prev.end);
      const b = f.to(plan.sorties![i].start);
      expect(Math.hypot(a.x - b.x, a.y - b.y)).toBeLessThan(25);
    }
  });

  it("says when one battery can't even reach the area and back", () => {
    const far: SurveyShape = { kind: "grid", pts: rect(100, 100, 5000, 0), center: HOME, radius: 5 };
    expect(planSurvey(far, { ...s, splitMinutes: 2 }, HOME, HOME).splitTooShort).toBe(true);
  });

  it("needs a home to split, and times the whole mission (the rows around the survey too)", async () => {
    const shape: SurveyShape = { kind: "grid", pts: rect(400, 300, 100, 100), center: HOME, radius: 5 };
    const sp = S({ angle: 90, split: true, splitMinutes: 10, splitReserve: 0, takeoffReturn: true });
    const none = planSurvey(shape, sp, null, null);
    expect(planProblem(none)).toBe("noHome");
    const home: MissionItem = { seq: 0, frame: 0, command: 16, param1: 0, param2: 0, param3: 0, param4: 0, x: HOME.lat, y: HOME.lon, z: 0 };
    // Flights sized on their own still fit once timed as written, every one of them.
    const n = placeSurvey([home], shape, sp, copter, null, []).plan.sorties!.length;
    expect(n).toBeGreaterThan(1);
    for (let k = 0; k < n; k++) await expect(followPlaced(placeSurvey([home], shape, sp, copter, null, [], k), sp, async () => 0)).resolves.toBeTruthy();
    // A long hold before the survey replays in every flight: it no longer fits.
    const hold: MissionItem = { ...home, seq: 1, command: 19, param1: 400, frame: 3, z: 30 };
    const held = placeSurvey([home, hold], shape, sp, copter, null, [1]);
    expect(held.plan.sorties?.length).toBeGreaterThan(1);
    await expect(followPlaced(held, sp, async () => 0)).rejects.toMatchObject({ reason: "tooLong" });
  });

  it("writes each flight as a mission of its own, with takeoff and return", () => {
    const home: MissionItem = { seq: 0, frame: 0, command: 16, param1: 0, param2: 0, param3: 0, param4: 0, x: HOME.lat, y: HOME.lon, z: 0 };
    const a = placeSurvey([home], shape, { ...s, takeoffReturn: true }, copter, null, [], 0);
    const b = placeSurvey([home], shape, { ...s, takeoffReturn: true }, copter, null, [], 1);
    for (const r of [a, b]) {
      expect(r.mission[1].command).toBe(22);
      expect(r.mission[r.mission.length - 1].command).toBe(20);
    }
    // Flight 2 starts from home, not from where flight 1 left off.
    expect(b.from).toEqual(HOME);
    expect(JSON.stringify(a.mission)).not.toEqual(JSON.stringify(b.mission));
    // Update replaces flight 1's rows with flight 2's in place.
    const upd = placeSurvey(a.mission, shape, { ...s, takeoffReturn: true }, copter, a.block, [], 1);
    expect(upd.mission.filter((i) => i.command === 22)).toHaveLength(1);
    // The maps show every flight, the picked one current, with numbered starts.
    const lines = surveyLines(b.plan, HOME, HOME, 1);
    expect(lines.paths.filter((p) => p.current)).toHaveLength(1);
    expect(lines.starts.map((x) => x.n)).toEqual(b.plan.sorties!.map((_, i) => i + 1));
    expect(sortiePlan(b.plan, 1).passes).toBe(b.plan.sorties![1].passes);
  });
});

describe("terrain following", () => {
  // A ridge 40 m high running north-south, 200 m east of home.
  const ridge = async (lat: number, lon: number) => {
    const x = f.to({ lat, lon }).x;
    return 100 + 40 * Math.exp(-(((x - 200) / 60) ** 2));
  };
  const home: MissionItem = { seq: 0, frame: 0, command: 16, param1: 0, param2: 0, param3: 0, param4: 0, x: HOME.lat, y: HOME.lon, z: 0 };
  const shape: SurveyShape = { kind: "grid", pts: rect(400, 60, 0, 20), center: HOME, radius: 5 };
  const s = S({ angle: 90, alt: 50, terrainFollow: true, followTolerance: 2, followStep: 5 });

  it("keeps the height above the ground within the tolerance, on any autopilot", async () => {
    for (const v of [copter, px4]) {
      const r = placeSurvey([home], shape, s, v, null, []);
      const count = (JSON.parse(r.block.rows) as unknown[]).length;
      const out = await followTerrain(r.mission, { start: r.block.start, count }, r.from, r.home, ridge, { tolerance: 2, step: 5 });
      expect(out.added).toBeGreaterThan(4);
      expect(out.groundMax).toBeCloseTo(40, 0);
      const wps = out.items.filter((i) => i.command === 16 && i.seq > 0);
      expect(wps.every((i) => i.frame === 3)).toBe(true);
      // Walk the flown line between the written waypoints: never more than the tolerance off 50 m above the ground.
      for (let i = 1; i < wps.length; i++) {
        const a = wps[i - 1];
        const b = wps[i];
        for (let k = 0; k <= 20; k++) {
          const t = k / 20;
          const lat = a.x + (b.x - a.x) * t;
          const lon = a.y + (b.y - a.y) * t;
          const flown = a.z + (b.z - a.z) * t;
          const want = 50 + (await ridge(lat, lon)) - 100;
          expect(Math.abs(flown - want)).toBeLessThan(2 + 0.6);
        }
      }
    }
  });

  it("refuses without elevation data or a home", async () => {
    const r = placeSurvey([home], shape, s, copter, null, []);
    const count = (JSON.parse(r.block.rows) as unknown[]).length;
    await expect(followTerrain(r.mission, { start: r.block.start, count }, r.from, r.home, async () => null, { tolerance: 2, step: 5 })).rejects.toBeInstanceOf(FollowError);
    await expect(followTerrain(r.mission, { start: r.block.start, count }, r.from, null, ridge, { tolerance: 2, step: 5 })).rejects.toMatchObject({ reason: "noHome" });
  });

  it("gets to the right height over the start before the first leg, whatever height it had there", async () => {
    // Home on low ground; the first lane starts on the ridge. A takeoff lower than the survey height must not be flown up the slope.
    const ridgeStart: SurveyShape = { kind: "grid", pts: rect(60, 60, 170, 20), center: HOME, radius: 5 };
    const r = placeSurvey([home], ridgeStart, { ...s, takeoffReturn: true }, copter, null, []);
    const count = (JSON.parse(r.block.rows) as unknown[]).length;
    const out = await followTerrain(r.mission, { start: r.block.start, count }, r.from, r.home, ridge, { tolerance: 2, step: 5 });
    const wps = out.items.filter((i) => i.command === 16 && i.seq > 0);
    // First waypoint over home at the survey height above home's ground, then the legs.
    expect(f.to({ lat: wps[0].x, lon: wps[0].y }).x).toBeCloseTo(0, 0);
    expect(wps[0].z).toBeCloseTo(50 + (await ridge(HOME.lat, HOME.lon)) - 100, 1);
  });

  it("follows the ground on the way home before the return, and refuses a split flight the climbs make too long", async () => {
    // The survey lies beyond the ridge: the way home crosses it.
    const beyond: SurveyShape = { kind: "grid", pts: rect(60, 60, 300, 20), center: HOME, radius: 5 };
    const st = { ...s, takeoffReturn: true };
    const r = placeSurvey([home], beyond, st, copter, null, []);
    const count = (JSON.parse(r.block.rows) as unknown[]).length;
    const out = await followTerrain(r.mission, { start: r.block.start, count }, r.from, r.home, ridge, { tolerance: 2, step: 5 });
    const rtl = out.items.findIndex((i) => i.command === 20);
    const before = out.items.slice(0, rtl).filter((i) => i.command === 16 && i.seq > 0);
    const end = before[before.length - 1];
    // Ends over home at the survey height there, having climbed over the ridge on the way.
    expect(f.to({ lat: end.x, lon: end.y }).x).toBeCloseTo(0, 0);
    expect(end.z).toBeCloseTo(50 + (await ridge(HOME.lat, HOME.lon)) - 100, 0);
    const homeward = before.slice(before.findIndex((i) => f.to({ lat: i.x, lon: i.y }).x < 290));
    expect(Math.max(...homeward.map((i) => i.z))).toBeGreaterThan(85);
    // Split with a budget the flat estimate just fits: the ridge climbs push it over and Insert is refused.
    const tight = { ...st, split: true, splitReserve: 0, climbRate: 0.5, sinkRate: 0.5 };
    const big: SurveyShape = { kind: "grid", pts: rect(120, 120, 300, 20), center: HOME, radius: 5 };
    let minutes = 1;
    let placed = placeSurvey([home], big, { ...tight, splitMinutes: minutes }, copter, null, []);
    while (!(placed.plan.sorties && placed.plan.sorties.length >= 2) && minutes < 60) {
      minutes += 0.5;
      placed = placeSurvey([home], big, { ...tight, splitMinutes: minutes }, copter, null, []);
    }
    expect(placed.plan.sorties?.length).toBeGreaterThanOrEqual(2);
    await expect(followPlaced(placed, { ...tight, splitMinutes: minutes }, ridge)).rejects.toMatchObject({ reason: "tooLong" });
    // One flight by the flat estimate is checked too.
    let one = 1;
    let single = placeSurvey([home], big, { ...tight, splitMinutes: one }, copter, null, []);
    while (!single.plan.single && one < 120) {
      one += 0.5;
      single = placeSurvey([home], big, { ...tight, splitMinutes: one }, copter, null, []);
    }
    expect(single.plan.sorties).toBeUndefined();
    await expect(followPlaced(single, { ...tight, splitMinutes: one }, ridge)).rejects.toMatchObject({ reason: "tooLong" });
    // An RTL after a servo command still gets the way home profiled.
    const servo: MissionItem = { ...home, seq: 1, command: 183, x: 0, y: 0 };
    const rtlRow: MissionItem = { ...home, seq: 2, command: 20, x: 0, y: 0 };
    const r2 = placeSurvey([home, servo, rtlRow], beyond, { ...s, takeoffReturn: false }, copter, null, [0]);
    const c2 = (JSON.parse(r2.block.rows) as unknown[]).length;
    const o2 = await followTerrain(r2.mission, { start: r2.block.start, count: c2 }, r2.from, r2.home, ridge, { tolerance: 2, step: 5 });
    const lastBlock = o2.items[r2.block.start + o2.count - 1];
    expect(f.to({ lat: lastBlock.x, lon: lastBlock.y }).x).toBeCloseTo(0, 0);
  });

  it("measures from a real home only, and stays off where its controls are hidden", async () => {
    // No home row position and no vehicle: the previous waypoint is not used as the datum.
    const blank: MissionItem = { ...home, x: 0, y: 0 };
    const wp: MissionItem = { ...home, seq: 1, x: HOME.lat, y: HOME.lon, z: 30 };
    const r = placeSurvey([blank, wp], shape, s, copter, null, []);
    expect(r.from).not.toBeNull();
    expect(r.datum).toBeNull();
    const count = (JSON.parse(r.block.rows) as unknown[]).length;
    await expect(followTerrain(r.mission, { start: r.block.start, count }, r.from, r.datum, ridge, { tolerance: 2, step: 5 })).rejects.toMatchObject({ reason: "noHome" });
    // A structure scan never follows the ground, even with the setting left on.
    const st = placeSurvey([home], { kind: "structure", pts: [], center: f.from({ x: 50, y: 50 }), radius: 10 }, s, copter, null, []);
    expect(st.follow).toBe(false);
  });

  it("keeps only the points a line can't skip", () => {
    expect(simplify([0, 1, 2, 3, 4], [0, 0, 0, 0, 0], 1)).toEqual([0, 4]);
    expect(simplify([0, 1, 2, 3, 4], [0, 0, 5, 0, 0], 1)).toEqual([0, 1, 2, 3, 4]);
  });

  it("writes relative altitudes even when the terrain frame is picked", () => {
    const plan = planSurvey(shape, { ...s, frame: 10 }, HOME);
    const items = surveyItems(plan, { ...s, frame: 10 }, copter, { takeoff: false, rtl: false });
    expect(items.filter((i) => i.command === 16).every((i) => i.frame === 3)).toBe(true);
  });
});

// crates/mavcraft-core/tests/ardupilot_sitl_survey_pro.rs uploads and flies these
// in ArduCopter SITL. Regenerate with UPDATE_SURVEY_FIXTURE=1 npx vitest run surveyPro.
describe("SITL fixture (pro survey)", () => {
  it("matches the generator", async () => {
    const home: MissionItem = { seq: 0, frame: 0, command: 16, param1: 0, param2: 0, param3: 0, param4: 0, x: HOME.lat, y: HOME.lon, z: 0 };
    const base = S({ alt: 20, laneSpacing: 15, triggerDist: 10, speed: 8, takeoffReturn: true, angle: 90 });
    // A grid with a no-fly zone in the middle: the copter must keep 8 m away from it.
    const hole = rect(30, 30, 45, 55);
    const holes = placeSurvey([home], { kind: "grid", pts: rect(120, 80, 0, 30), center: HOME, radius: 5, holes: [hole] }, { ...base, holeMargin: 8 }, copter, null, []).mission;
    // Terrain following over a made-up ridge 25 m high, 20 m above the ground.
    const ridge = async (lat: number, lon: number) => 500 + 25 * Math.exp(-(((f.to({ lat, lon }).x - 100) / 30) ** 2));
    const shape: SurveyShape = { kind: "grid", pts: rect(200, 30, 0, 30), center: HOME, radius: 5 };
    const tf = { ...base, terrainFollow: true, followTolerance: 1.5, followStep: 5 };
    const r = placeSurvey([home], shape, tf, copter, null, []);
    const count = (JSON.parse(r.block.rows) as unknown[]).length;
    const follow = (await followTerrain(r.mission, { start: r.block.start, count }, r.from, r.home, ridge, { tolerance: 1.5, step: 5 })).items;
    // Split by battery: two flights, each from home and back.
    const sp = { ...base, split: true, splitMinutes: 1.6, splitReserve: 0, climbRate: 2.5, sinkRate: 1.5 };
    const big: SurveyShape = { kind: "grid", pts: rect(120, 90, 0, 30), center: HOME, radius: 5 };
    const f1 = placeSurvey([home], big, sp, copter, null, [], 0);
    const f2 = placeSurvey([home], big, sp, copter, null, [], 1);
    expect(f1.plan.sorties?.length).toBeGreaterThanOrEqual(2);
    const fixture = {
      holes: { mission: holes, hole: hole.map((p) => [p.lat, p.lon]), margin: 8 },
      follow: { mission: follow, groundAt: "500 + 25 * exp(-((x - 100) / 30)^2), x metres east of home", agl: 20, tolerance: 1.5 },
      split: { flights: [f1.mission, f2.mission], starts: f1.plan.sorties!.map((s) => [s.start.lat, s.start.lon]) },
    };
    const fresh = JSON.parse(JSON.stringify(fixture));
    const env = (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env;
    const fs = (await import(/* @vite-ignore */ "node:" + "fs")) as { writeFileSync: (p: URL, t: string) => void; readFileSync: (p: URL, e: string) => string };
    const file = new URL("./surveyPro.fixture.json", import.meta.url);
    if (env?.UPDATE_SURVEY_FIXTURE) {
      fs.writeFileSync(file, JSON.stringify(fixture, null, 1) + "\n");
      return;
    }
    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual(fresh);
  });
});
