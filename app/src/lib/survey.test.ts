import { describe, expect, it } from "vitest";
import committed from "./survey.fixture.json";
import type { MissionItem } from "./core";
import {
  TOO_LONG_S,
  defaultShape,
  roughTime,
  PLAN_VEHICLES,
  SURVEY_DEFAULTS,
  altForGsd,
  cameraGeometry,
  corridorPasses,
  frameAt,
  framesFor,
  gridPasses,
  kindsFor,
  layerAlts,
  lineLength,
  longestEdgeAngle,
  planSurvey,
  polygonArea,
  structurePasses,
  surveyItems,
  surveyVehicle,
  type LatLon,
  type SurveySettings,
  type SurveyShape,
  type SurveyVehicle,
} from "./survey";
import { insertion, placeSurvey } from "./surveyState";

// ArduPilot SITL's default home (CMAC), used by the SITL test too.
const HOME: LatLon = { lat: -35.363261, lon: 149.16523 };
const f = frameAt(HOME);
const rect = (w: number, h: number, dx = 0, dy = 0): LatLon[] =>
  [
    { x: dx, y: dy },
    { x: dx + w, y: dy },
    { x: dx + w, y: dy + h },
    { x: dx, y: dy + h },
  ].map(f.from);

const vehicle = (id: string): SurveyVehicle => PLAN_VEHICLES.find((p) => p.id === id)!.v;
const S = (p: Partial<SurveySettings> = {}): SurveySettings => ({ ...SURVEY_DEFAULTS, ...p });

describe("camera maths", () => {
  it("works out GSD and footprint from the sensor", () => {
    // 13.2 mm sensor, 8.8 mm lens, 5472 px wide, 100 m up.
    const g = cameraGeometry(SURVEY_DEFAULTS.camera, 100, false);
    expect(g.across).toBeCloseTo(150, 6);
    expect(g.along).toBeCloseTo(100, 6);
    expect(g.gsd).toBeCloseTo(2.741, 3);
    const p = cameraGeometry(SURVEY_DEFAULTS.camera, 100, true);
    expect(p.across).toBeCloseTo(100, 6);
    expect(altForGsd(SURVEY_DEFAULTS.camera, g.gsd)).toBeCloseTo(100, 6);
  });
});

describe("geometry", () => {
  it("measures area and the longest edge", () => {
    expect(polygonArea(rect(200, 100))).toBeCloseTo(20000, -1);
    expect(longestEdgeAngle(rect(200, 100))).toBe(90);
    expect(longestEdgeAngle(rect(100, 200))).toBe(0);
  });

  it("covers a rectangle with evenly spaced lanes inside it", () => {
    const lines = gridPasses(rect(200, 100), 90, 20, 0);
    expect(lines).toHaveLength(5);
    const ys = lines.map((l) => f.to(l[0].pts[0]).y).sort((a, b) => a - b);
    expect(ys[0]).toBeCloseTo(10, 3);
    expect(ys[4]).toBeCloseTo(90, 3);
    for (const l of lines) expect(lineLength(l[0].pts)).toBeCloseTo(200, 0);
  });

  it("adds turnaround runs outside the area", () => {
    const [[p]] = gridPasses(rect(200, 100), 90, 200, 30);
    expect(f.to(p.leadIn!).x).toBeCloseTo(-30, 2);
    expect(f.to(p.leadOut!).x).toBeCloseTo(230, 2);
  });

  it("splits lanes in a concave area", () => {
    // A U shape: lanes across the gap get two pieces.
    const u = [
      { x: 0, y: 0 },
      { x: 300, y: 0 },
      { x: 300, y: 200 },
      { x: 200, y: 200 },
      { x: 200, y: 50 },
      { x: 100, y: 50 },
      { x: 100, y: 200 },
      { x: 0, y: 200 },
    ].map(f.from);
    const lines = gridPasses(u, 90, 20, 0);
    expect(lines.some((l) => l.length === 2)).toBe(true);
    expect(lines.some((l) => l.length === 1)).toBe(true);
  });

  it("offsets a corridor on both sides of the line", () => {
    const line = [{ x: 0, y: 0 }, { x: 300, y: 0 }].map(f.from);
    const lanes = corridorPasses(line, 60, 20, 0);
    expect(lanes).toHaveLength(3);
    expect(lanes.map((l) => Math.round(f.to(l[0].pts[0]).y))).toEqual([20, 0, -20]);
  });

  it("stacks structure layers and starts the ring facing the vehicle", () => {
    expect(layerAlts(10, 30, 8)).toEqual([10, 16.67, 23.33, 30]);
    expect(layerAlts(10, 10, 5)).toEqual([10]);
    const from = f.from({ x: 0, y: -200 });
    const [ring] = structurePasses(HOME, 10, 5, [20], from);
    const first = f.to(ring.pts[0]);
    expect(first.y).toBeCloseTo(-15, 1);
    expect(Math.abs(first.x)).toBeLessThan(0.01);
    // Closed ring, every point at the flight radius.
    expect(ring.pts[ring.pts.length - 1]).toEqual(ring.pts[0]);
    for (const p of ring.pts) expect(Math.hypot(f.to(p).x, f.to(p).y)).toBeCloseTo(15, 3);
  });
});

describe("planning", () => {
  it("starts at the corner nearest the vehicle", () => {
    const shape: SurveyShape = { kind: "grid", pts: rect(200, 100, 50, 50), center: HOME, radius: 5 };
    const near = f.from({ x: 260, y: 160 });
    const plan = planSurvey(shape, S({ angle: 90, alt: 50 }), near);
    const start = f.to(plan.passes[0].pts[0]);
    expect(start.x).toBeGreaterThan(200);
    expect(start.y).toBeGreaterThan(100);
  });

  it("slows down so the camera keeps up", () => {
    const shape: SurveyShape = { kind: "grid", pts: rect(200, 100), center: HOME, radius: 5 };
    const fast = planSurvey(shape, S({ speed: 15, alt: 40, frontlap: 80 }), HOME);
    // 40 m up: 40 m along, 80% overlap: a photo every 8 m, 2 s apart: 4 m/s.
    expect(fast.stats.triggerDist).toBeCloseTo(8, 3);
    expect(fast.stats.speed).toBeCloseTo(4, 3);
    expect(planSurvey(shape, S({ speed: 15, alt: 40, frontlap: 80, autoSpeed: false }), HOME).stats.speed).toBe(15);
  });

  it("flies the grid twice with crosshatch", () => {
    const shape: SurveyShape = { kind: "grid", pts: rect(200, 200), center: HOME, radius: 5 };
    const one = planSurvey(shape, S({ useCamera: false, laneSpacing: 50 }), HOME);
    const two = planSurvey(shape, S({ useCamera: false, laneSpacing: 50, crosshatch: true }), HOME);
    expect(two.passes.length).toBe(one.passes.length * 2);
  });
});

describe("vehicles", () => {
  it("only plans for vehicles it knows", () => {
    expect(surveyVehicle({ firmware: "ardupilot", class: "copter", vtol: "no" })?.family).toBe("multirotor");
    expect(surveyVehicle({ firmware: "px4", class: "plane", vtol: "unknown" })).toEqual({ firmware: "px4", family: "plane", vtol: null });
    expect(surveyVehicle({ firmware: "ardupilot", class: "boat", vtol: "no" })?.family).toBe("ground");
    expect(surveyVehicle({ firmware: "ardupilot", class: "sub", vtol: "no" })).toBeNull();
    expect(surveyVehicle({ firmware: "generic", class: "copter", vtol: "no" })).toBeNull();
    expect(surveyVehicle(null)).toBeNull();
    expect(kindsFor(vehicle("ap-plane"))).not.toContain("structure");
    expect(kindsFor(vehicle("px4-copter"))).toContain("structure");
    expect(framesFor(vehicle("px4-copter"))).toEqual([3]);
    expect(framesFor(vehicle("ap-copter"))).toEqual([3, 10]);
  });

  const shape: SurveyShape = { kind: "grid", pts: rect(120, 60, 20, 20), center: HOME, radius: 5 };
  const cmds = (items: MissionItem[]) => items.map((i) => i.command);

  it("gives a multirotor ground speed and per-lane camera triggers", () => {
    const s = S({ angle: 90, useCamera: false, laneSpacing: 30, triggerDist: 10, speed: 6 });
    const plan = planSurvey(shape, s, HOME);
    const items = surveyItems(plan, s, vehicle("ap-copter"), { takeoff: true, rtl: true });
    expect(cmds(items)).toEqual([22, 178, 16, 206, 16, 206, 16, 206, 16, 206, 20]);
    expect(items[0].param1).toBe(0); // no pitch on a copter takeoff
    expect([items[1].param1, items[1].param2]).toEqual([1, 6]);
    expect([items[3].param1, items[3].param3]).toEqual([10, 1]);
    expect(items[5].param1).toBe(0);
    expect(items.filter((i) => i.command === 16).every((i) => i.frame === 3 && i.z === s.alt)).toBe(true);
  });

  it("gives planes airspeed, a takeoff pitch and turnaround runs", () => {
    const s = S({ angle: 90, useCamera: false, laneSpacing: 30, turnaround: 40, speed: 18, autoSpeed: false });
    const items = surveyItems(planSurvey(shape, s, HOME), s, vehicle("ap-plane"), { takeoff: true, rtl: true });
    expect(items[0]).toMatchObject({ command: 22, param1: 15 });
    expect(items[1]).toMatchObject({ command: 178, param1: 0, param2: 18 });
    // Each lane: lead-in, start, trigger on, end, trigger off, lead-out.
    expect(cmds(items).slice(2, 8)).toEqual([16, 16, 206, 16, 206, 16]);
  });

  it("takes off vertically on a VTOL and never guesses an unknown one", () => {
    const s = S();
    const plan = planSurvey(shape, s, HOME);
    expect(surveyItems(plan, s, vehicle("ap-quadplane"), { takeoff: true, rtl: false })[0]).toMatchObject({ command: 84, param1: 0 });
    expect(surveyItems(plan, s, vehicle("px4-vtol"), { takeoff: true, rtl: false })[0].command).toBe(84);
    const unknown: SurveyVehicle = { firmware: "ardupilot", family: "plane", vtol: null };
    expect(surveyItems(plan, s, unknown, { takeoff: true, rtl: false })[0].command).toBe(178);
  });

  it("keeps ground vehicles on the ground and PX4 off the terrain frame", () => {
    const s = S({ frame: 10 });
    const plan = planSurvey(shape, s, HOME);
    const rover = surveyItems(plan, s, vehicle("ap-rover"), { takeoff: true, rtl: false });
    expect(rover.some((i) => i.command === 22)).toBe(false);
    expect(rover.filter((i) => i.command === 16).every((i) => i.z === 0)).toBe(true);
    expect(surveyItems(plan, s, vehicle("px4-copter"), { takeoff: false, rtl: false }).filter((i) => i.command === 16).every((i) => i.frame === 3)).toBe(true);
    expect(surveyItems(plan, s, vehicle("ap-copter"), { takeoff: false, rtl: false }).filter((i) => i.command === 16).every((i) => i.frame === 10)).toBe(true);
  });

  it("triggers once around the survey when the camera stays on in turns", () => {
    const s = S({ triggerInTurns: true });
    const items = surveyItems(planSurvey(shape, s, HOME), s, vehicle("ap-copter"), { takeoff: false, rtl: false });
    expect(items.filter((i) => i.command === 206)).toHaveLength(2);
    expect(surveyItems(planSurvey(shape, S({ trigger: false }), HOME), S({ trigger: false }), vehicle("ap-copter"), { takeoff: false, rtl: false }).some((i) => i.command === 206)).toBe(false);
  });

  it("points at the structure on each layer and lets go after", () => {
    const st: SurveyShape = { kind: "structure", pts: [], center: f.from({ x: 0, y: 60 }), radius: 5 };
    const s = S({ useCamera: false, laneSpacing: 10, bottomAlt: 10, topAlt: 30, standoff: 10 });
    const items = surveyItems(planSurvey(st, s, HOME), s, vehicle("ap-copter"), { takeoff: false, rtl: false });
    const rois = items.filter((i) => i.command === 195);
    expect(rois.map((r) => r.z)).toEqual([10, 20, 30]);
    expect(items[items.length - 1].command).toBe(197);
  });
});

describe("placing in the mission", () => {
  const home: MissionItem = { seq: 0, frame: 0, command: 16, param1: 0, param2: 0, param3: 0, param4: 0, x: HOME.lat, y: HOME.lon, z: 0 };
  const wp = (x: number, y: number): MissionItem => ({ seq: 0, frame: 3, command: 16, param1: 0, param2: 0, param3: 0, param4: 0, ...f.from({ x, y }), z: 30 }) as never;
  const rtl: MissionItem = { seq: 0, frame: 2, command: 20, param1: 0, param2: 0, param3: 0, param4: 0, x: 0, y: 0, z: 0 };
  const shape: SurveyShape = { kind: "grid", pts: rect(100, 60, 0, 100), center: HOME, radius: 5 };

  it("goes before a closing RTL and doesn't add a second one", () => {
    const m = [home, { ...wp(0, 0), x: HOME.lat + 0.0001, y: HOME.lon }, rtl];
    expect(insertion(m, null, []).at).toBe(2);
    const r = placeSurvey(m, shape, S({ takeoffReturn: true }), vehicle("ap-copter"), null, []);
    expect(r.mission.filter((i) => i.command === 20)).toHaveLength(1);
    expect(r.mission[r.mission.length - 1].command).toBe(20);
    // A waypoint flies first: the takeoff goes right after home, not mid-route.
    expect(r.mission[1].command).toBe(22);
    expect(r.mission.filter((i) => i.command === 22)).toHaveLength(1);
    expect(r.mission[r.block.start - 1].command).not.toBe(22);
    expect(JSON.parse(r.block.rows).some((i: { command: number }) => i.command === 22)).toBe(false);
    expect(r.mission.map((i) => i.seq)).toEqual(r.mission.map((_, i) => i));
  });

  it("adds the takeoff when the survey is the first thing flown", () => {
    const r = placeSurvey([home], shape, S({ takeoffReturn: true }), vehicle("ap-copter"), null, []);
    expect(r.mission[1].command).toBe(22);
    expect(r.mission.filter((i) => i.command === 22)).toHaveLength(1);
    // Before an existing waypoint, the survey is still first.
    const m = [home, { ...wp(0, 0), x: HOME.lat + 0.0001, y: HOME.lon }];
    const first = placeSurvey(m, shape, S({ takeoffReturn: true }), vehicle("ap-copter"), null, [0]);
    expect(first.mission[1].command).toBe(22);
    // A positioned setup row (ROI, set home) isn't flown: the survey's takeoff stays its first row.
    const roi = { ...wp(0, 0), command: 195, x: HOME.lat + 0.0001, y: HOME.lon };
    const setup = placeSurvey([home, roi], shape, S({ takeoffReturn: true }), vehicle("ap-copter"), null, []);
    expect(setup.mission[1].command).toBe(195);
    expect(setup.mission[2].command).toBe(22);
    expect(setup.block.start).toBe(2);
  });

  it("a jump keeps pointing at its waypoint when a survey and its takeoff go in before it", () => {
    const at = (y: number) => ({ ...wp(0, 0), ...{ x: f.from({ x: 0, y }).lat, y: HOME.lon } });
    const m = [home, at(10), at(20), { ...wp(0, 0), command: 177, frame: 2, param1: 2, param2: 3, x: 0, y: 0, z: 0 }];
    const s = S({ takeoffReturn: true });
    const r = placeSurvey(m, shape, s, vehicle("ap-copter"), null, [1]);
    const jump = r.mission.find((i) => i.command === 177)!;
    expect(r.mission[jump.param1].x).toBe(m[2].x);
    // Updating it with more rows keeps it there too.
    const wider = placeSurvey(r.mission, shape, { ...s, useCamera: false, laneSpacing: 5 }, vehicle("ap-copter"), r.block, []);
    expect(wider.mission.length).not.toBe(r.mission.length);
    expect(wider.mission[wider.mission.find((i) => i.command === 177)!.param1].x).toBe(m[2].x);
  });

  it("updates its own rows in place, and inserts anew once they were edited", () => {
    const s = S({ takeoffReturn: false, useCamera: false, laneSpacing: 30 });
    const first = placeSurvey([home], shape, s, vehicle("ap-copter"), null, []);
    const n = first.mission.length;
    const wider = placeSurvey(first.mission, shape, { ...s, laneSpacing: 15 }, vehicle("ap-copter"), first.block, []);
    expect(wider.mission.length).toBeGreaterThan(n);
    expect(wider.block.start).toBe(1);
    // Someone edits a survey row: the survey no longer owns those rows.
    const edited = wider.mission.map((it, i) => (i === 3 ? { ...it, z: 99 } : it));
    const again = placeSurvey(edited, shape, s, vehicle("ap-copter"), wider.block, []);
    expect(again.mission.length).toBe(edited.length + (n - 1));
  });
});

// The SITL test (crates/mavcraft-core/tests/ardupilot_sitl_survey.rs) uploads and
// flies these. Regenerate with UPDATE_SURVEY_FIXTURE=1 npx vitest run survey.
describe("SITL fixture", () => {
  it("matches the generator", async () => {
    const home: MissionItem = { seq: 0, frame: 0, command: 16, param1: 0, param2: 0, param3: 0, param4: 0, x: HOME.lat, y: HOME.lon, z: 0 };
    const build = (shape: SurveyShape, s: SurveySettings, id: string) => placeSurvey([home], shape, s, vehicle(id), null, []).mission;
    const fixture = {
      copter_grid: build({ kind: "grid", pts: rect(80, 50, -40, 30), center: HOME, radius: 5 }, S({ alt: 30, angle: 90, speed: 8, sidelap: 50, frontlap: 60, takeoffReturn: true }), "ap-copter"),
      copter_structure: build({ kind: "structure", pts: [], center: f.from({ x: 0, y: 40 }), radius: 4 }, S({ standoff: 8, bottomAlt: 10, topAlt: 20, takeoffReturn: true }), "ap-copter"),
      plane_grid: build({ kind: "grid", pts: rect(600, 300, -300, 200), center: HOME, radius: 5 }, S({ alt: 100, angle: 90, speed: 18, turnaround: 80, autoSpeed: false, takeoffReturn: true }), "ap-plane"),
    };
    const fresh = JSON.parse(JSON.stringify(fixture));
    const env = (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env;
    if (env?.UPDATE_SURVEY_FIXTURE) {
      const fs = (await import(/* @vite-ignore */ "node:" + "fs")) as { writeFileSync: (p: URL, t: string) => void };
      fs.writeFileSync(new URL("./survey.fixture.json", import.meta.url), JSON.stringify(fixture, null, 1) + "\n");
      return;
    }
    expect(committed).toEqual(fresh);
  });
});

describe("roughTime", () => {
  const box = (km: number) => {
    const d = km / 111.32;
    return [{ lat: 0, lon: 0 }, { lat: d, lon: 0 }, { lat: d, lon: d }, { lat: 0, lon: d }];
  };
  const s = { ...SURVEY_DEFAULTS, useCamera: false, laneSpacing: 50, speed: 10 };
  it("is near the plan's own time for an ordinary survey", () => {
    const plan = planSurvey({ ...defaultShape("grid", { lat: 0, lon: 0 }, 1000), pts: box(1) }, s, null);
    const rough = roughTime("grid", box(1), s);
    expect(rough).toBeGreaterThan(plan.stats.time * 0.6);
    expect(rough).toBeLessThan(plan.stats.time * 1.4);
    expect(rough).toBeLessThan(TOO_LONG_S);
  });
  it("tells an area of hundreds of square kilometres apart", () => {
    expect(roughTime("grid", box(18), s)).toBeGreaterThan(TOO_LONG_S);
    expect(roughTime("corridor", [{ lat: 0, lon: 0 }, { lat: 1, lon: 0 }], { ...s, width: 40 })).toBeLessThan(TOO_LONG_S);
  });
});
