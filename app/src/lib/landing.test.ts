import { describe, expect, it } from "vitest";
import committed from "./landing.fixture.json";
import type { MissionItem } from "./core";
import { PLAN_VEHICLES, frameAt, type LatLon, type SurveyVehicle } from "./survey";
import {
  CMD_DO_LAND_START,
  CMD_LOITER_TO_ALT,
  CMD_VTOL_LAND,
  LANDING_SETTINGS,
  cameraStops,
  defaultPattern,
  findLanding,
  finalForSlope,
  fitPx4,
  landingGeometry,
  landingItems,
  landingKindsFor,
  landingWarnings,
  steeperThanPx4,
  withLoiterAt,
  type LandingPattern,
} from "./landing";
import { changeLandingKind, landingInsertion, placeLanding, useLanding } from "./landingState";
import { useApp } from "./store";
import { useSurveyPrefs } from "./surveyState";

// ArduPilot SITL's default home (CMAC), used by the SITL test too.
const HOME: LatLon = { lat: -35.363261, lon: 149.16523 };
const f = frameAt(HOME);
const at = (x: number, y: number) => f.from({ x, y });
const vehicle = (id: string): SurveyVehicle => PLAN_VEHICLES.find((p) => p.id === id)!.v;
const S = LANDING_SETTINGS;

const home: MissionItem = { seq: 0, frame: 0, command: 16, param1: 0, param2: 0, param3: 0, param4: 0, x: HOME.lat, y: HOME.lon, z: 0 };
const wp = (x: number, y: number, z = 50): MissionItem => ({ seq: 0, frame: 3, command: 16, param1: 0, param2: 0, param3: 0, param4: 0, x: at(x, y).lat, y: at(x, y).lon, z });
const cmd = (command: number, p1 = 0, z = 0, frame = 2): MissionItem => ({ seq: 0, frame, command, param1: p1, param2: 0, param3: 0, param4: 0, x: 0, y: 0, z });

/** Southbound into home, from 400 m north. */
const south = (p: Partial<LandingPattern> = {}): LandingPattern => ({ ...defaultPattern("fixedwing", HOME, 180), ...p });

describe("vehicles", () => {
  it("offers landings to planes only, VTOL landings to known VTOLs", () => {
    expect(landingKindsFor(vehicle("ap-copter"))).toEqual([]);
    expect(landingKindsFor(vehicle("ap-rover"))).toEqual([]);
    expect(landingKindsFor(null)).toEqual([]);
    expect(landingKindsFor(vehicle("ap-plane"))).toEqual(["fixedwing"]);
    expect(landingKindsFor(vehicle("px4-vtol"))).toEqual(["vtol", "fixedwing"]);
    // VTOL not known yet (parameters loading): no vertical landing is offered.
    expect(landingKindsFor({ firmware: "ardupilot", family: "plane", vtol: null })).toEqual(["fixedwing"]);
  });
});

describe("geometry", () => {
  it("puts the loiter beside the final so its tangent lines up with the runway", () => {
    const g = landingGeometry(south());
    const exit = f.to(g.exit);
    const c = f.to(g.loiter);
    // Southbound: the final starts 400 m north of touchdown.
    expect(exit.x).toBeCloseTo(0, 3);
    expect(exit.y).toBeCloseTo(400, 3);
    // Clockwise means right turns: the centre is on the right of a southbound track, west.
    expect(c.x).toBeCloseTo(-80, 3);
    expect(c.y).toBeCloseTo(400, 3);
    expect(f.to(landingGeometry(south({ ccw: true })).loiter).x).toBeCloseTo(80, 3);
    // The exit is on the circle, and the final is tangent to it there.
    expect(Math.hypot(exit.x - c.x, exit.y - c.y)).toBeCloseTo(80, 3);
    expect(g.slope).toBeCloseTo((Math.atan(40 / 400) * 180) / Math.PI, 6);
    expect(g.loiterDist).toBeCloseTo(Math.hypot(80, 400), 3);
  });

  it("swings the final around touchdown when the loiter is dragged", () => {
    for (const ccw of [false, true]) {
      for (const heading of [0, 37, 180, 271.5]) {
        const p = south({ heading, final: 523, ccw });
        const back = withLoiterAt({ ...p, heading: 0, final: 100 }, landingGeometry(p).loiter);
        expect(back.heading).toBeCloseTo(heading, 0);
        expect(back.final).toBeCloseTo(523, 0);
      }
    }
    // Dragged onto the touchdown point: the final keeps a minimum length.
    expect(withLoiterAt(south(), HOME).final).toBeGreaterThan(0);
    // Without a loiter the handle is the start of the final.
    const straight = withLoiterAt(south({ loiter: false }), at(300, 0));
    expect(straight.heading).toBeCloseTo(270, 3);
    expect(straight.final).toBe(300);
  });

  it("works out the final length for a glide slope", () => {
    const p = south({ approachAlt: 50, landAlt: 0 });
    const g = landingGeometry({ ...p, final: finalForSlope(p, 4) });
    expect(g.slope).toBeCloseTo(4, 1);
  });

  it("warns about finals planes can't fly", () => {
    expect(landingWarnings(south())).toEqual([]);
    expect(landingWarnings(south({ final: 150 }))).toContain("steep");
    expect(landingWarnings(south({ final: 2000 }))).toContain("shallow");
    expect(landingWarnings({ ...defaultPattern("vtol", HOME, 0), final: 80 })).toContain("shortVtol");
    expect(landingWarnings(south({ approachAlt: 10, final: 150 }))).toContain("lowLoiter");
  });

  it("starts a final PX4 takes: no steeper than FW_LND_ANG", () => {
    const p = defaultPattern("fixedwing", HOME, 0);
    expect(steeperThanPx4(p)).toBe(true); // 5.7° against PX4's 5°
    expect(fitPx4(p).final).toBe(480);
    expect(steeperThanPx4(fitPx4(p))).toBe(false);
    // A vehicle set to 7° takes it as it is; a VTOL comes down straight.
    expect(fitPx4(p, 7)).toEqual(p);
    const vtol = defaultPattern("vtol", HOME, 0);
    expect(fitPx4(vtol)).toEqual(vtol);
  });

  it("fits the pattern as it is after a change of kind, offline to PX4's default", () => {
    useSurveyPrefs.getState().set({ planFor: "px4-vtol" });
    // Left from a vehicle that isn't connected any more.
    useApp.setState({ params: { FW_LND_ANG: { name: "FW_LND_ANG", value: 7 } } as never });
    useLanding.getState().set({ pattern: { ...defaultPattern("vtol", HOME, 0), approachAlt: 80 } });
    changeLandingKind("fixedwing");
    const p = useLanding.getState().pattern!;
    expect(p.approachAlt).toBe(80);
    expect(p.final).toBe(960);
    expect(steeperThanPx4(p)).toBe(false);
  });
});

describe("mission items", () => {
  it("lands an ArduPilot plane: DO_LAND_START, loiter down, land", () => {
    const items = landingItems(south(), S, vehicle("ap-plane"), [home]);
    expect(items.map((i) => i.command)).toEqual([CMD_DO_LAND_START, CMD_LOITER_TO_ALT, 21]);
    const [start, loiter, land] = items;
    const g = landingGeometry(south());
    // DO_LAND_START carries the loiter's position: ArduPilot picks the nearest one.
    expect([start.x, start.y]).toEqual([g.loiter.lat, g.loiter.lon]);
    // Clockwise radius 80, tracked from the exit point; ArduPilot always leaves on heading (param1 0).
    expect([loiter.param1, loiter.param2, loiter.param4, loiter.z]).toEqual([0, 80, 1, 40]);
    expect([land.x, land.y, land.z, land.frame]).toEqual([HOME.lat, HOME.lon, 0, 3]);
    expect(landingItems(south({ ccw: true }), S, vehicle("ap-plane"), [home])[1].param2).toBe(-80);
  });

  it("gives PX4 the leave-on-heading flag and the VTOL approach altitude", () => {
    const fw = landingItems(south(), S, vehicle("px4-plane"), [home]);
    expect(fw[1].param1).toBe(1);
    const vt = landingItems({ ...south(), kind: "vtol" }, S, vehicle("px4-vtol"), [home]);
    expect(vt[2]).toMatchObject({ command: CMD_VTOL_LAND, param1: 0, param3: 40, z: 0 });
    const ap = landingItems({ ...south(), kind: "vtol" }, S, vehicle("ap-quadplane"), [home]);
    expect(ap[2]).toMatchObject({ command: CMD_VTOL_LAND, param3: 0, z: 0 });
  });

  it("flies straight to the final without the loiter", () => {
    const items = landingItems(south({ loiter: false }), S, vehicle("ap-plane"), [home]);
    expect(items[1].command).toBe(16);
    expect(f.to({ lat: items[1].x, lon: items[1].y }).y).toBeCloseTo(400, 3);
  });

  it("never gives PX4 the terrain frame", () => {
    expect(landingItems(south(), { ...S, frame: 10 }, vehicle("px4-plane"), [home]).every((i) => i.frame === 3)).toBe(true);
    expect(landingItems(south(), { ...S, frame: 10 }, vehicle("ap-plane"), [home])[2].frame).toBe(10);
  });

  it("stops only the camera commands the mission started", () => {
    expect(cameraStops([home, wp(0, 100)])).toEqual([]);
    const trig = { ...cmd(206), param1: 12 };
    expect(cameraStops([home, trig]).map((i) => [i.command, i.param1])).toEqual([[206, 0]]);
    expect(cameraStops([home, cmd(2000), cmd(2500)]).map((i) => i.command)).toEqual([2001, 2501]);
    const items = landingItems(south(), S, vehicle("ap-plane"), [home, trig]);
    expect(items.map((i) => i.command)).toEqual([CMD_DO_LAND_START, 206, CMD_LOITER_TO_ALT, 21]);
    expect(landingItems(south(), { ...S, stopCamera: false }, vehicle("ap-plane"), [home, trig])).toHaveLength(3);
  });
});

describe("placing and reading back", () => {
  it("takes the place of a closing Return", () => {
    const m = [home, wp(0, 500), cmd(20)];
    expect(landingInsertion(m, null)).toEqual({ at: 2, remove: 1, replacesReturn: true });
    const r = placeLanding(m, south(), S, vehicle("ap-plane"), null);
    expect(r.replacesReturn).toBe(true);
    expect(r.mission.map((i) => i.command)).toEqual([16, 16, CMD_DO_LAND_START, CMD_LOITER_TO_ALT, 21]);
    expect(r.mission.map((i) => i.seq)).toEqual([0, 1, 2, 3, 4]);
  });

  it("updates its own rows in place, and adds anew once they were edited", () => {
    const first = placeLanding([home, wp(0, 500)], south(), S, vehicle("ap-plane"), null);
    const moved = placeLanding(first.mission, south({ heading: 90 }), S, vehicle("ap-plane"), first.block);
    expect(moved.mission).toHaveLength(first.mission.length);
    expect(moved.mission[3].x).not.toBe(first.mission[3].x);
    const edited = moved.mission.map((it, i) => (i === 3 ? { ...it, z: 99 } : it));
    expect(placeLanding(edited, south(), S, vehicle("ap-plane"), moved.block).mission).toHaveLength(edited.length + 3);
  });

  it("finds a landing pattern in a downloaded mission", () => {
    for (const p of [south(), south({ heading: 63, final: 512, radius: 120, ccw: true, approachAlt: 55, landAlt: 2 }), { ...south({ heading: 300 }), kind: "vtol" as const }, south({ loiter: false, heading: 10 })]) {
      const v = vehicle(p.kind === "vtol" ? "ap-quadplane" : "ap-plane");
      const m = placeLanding([home, wp(0, 500), { ...cmd(206), param1: 10 }], p, S, v, null).mission;
      const found = findLanding(m)!;
      expect(found.start).toBe(3);
      expect(found.count).toBe(m.length - 3);
      expect(found.stopCamera).toBe(true);
      expect(found.pattern.kind).toBe(p.kind);
      expect(found.pattern.heading).toBeCloseTo(p.heading, 0);
      expect(found.pattern.final).toBeCloseTo(p.final, 0);
      expect(found.pattern.ccw).toBe(p.loiter && p.ccw);
      expect(found.pattern.approachAlt).toBe(p.approachAlt);
      expect(found.pattern.landAlt).toBe(p.kind === "vtol" ? 0 : p.landAlt);
    }
    // A loiter before LAND without DO_LAND_START is still a pattern.
    const bare = [home, wp(0, 500), ...landingItems(south(), S, vehicle("ap-plane"), [home]).slice(1)];
    expect(findLanding(bare)).toMatchObject({ start: 2, count: 2 });
    expect(findLanding([home, wp(0, 500), { ...wp(0, 0), command: 21 }])).toBeNull();
    expect(findLanding([home, wp(0, 500), cmd(20)])).toBeNull();
  });
});

// The SITL test (crates/mavcraft-core/tests/ardupilot_sitl_landing.rs) uploads
// and flies these. Regenerate with UPDATE_LANDING_FIXTURE=1 npx vitest run landing.
describe("SITL fixture", () => {
  it("matches the generator", async () => {
    // A plane: takeoff north, out and back, then lands southbound on home from 400 m.
    const plane = placeLanding(
      [home, { ...cmd(22, 15, 40, 3) }, wp(0, 500), wp(450, 800)],
      south({ approachAlt: 40, final: 400, radius: 80 }),
      S,
      vehicle("ap-plane"),
      null,
    ).mission;
    // A QuadPlane: vertical takeoff, a loop, then a VTOL landing 150 m east of home, westbound.
    const quadplane = placeLanding(
      [home, { ...cmd(84, 0, 30, 3) }, wp(0, 450), wp(500, 500)],
      { ...defaultPattern("vtol", at(150, 0), 270), approachAlt: 35, final: 300, radius: 80 },
      S,
      vehicle("ap-quadplane"),
      null,
    ).mission;
    const fixture = { plane, quadplane };
    const fresh = JSON.parse(JSON.stringify(fixture));
    const env = (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env;
    if (env?.UPDATE_LANDING_FIXTURE) {
      const fs = (await import(/* @vite-ignore */ "node:" + "fs")) as { writeFileSync: (p: URL, t: string) => void };
      fs.writeFileSync(new URL("./landing.fixture.json", import.meta.url), JSON.stringify(fixture, null, 1) + "\n");
      return;
    }
    expect(committed).toEqual(fresh);
  });
});
