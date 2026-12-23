// Plans for the simulator tests, made with what the Plan view itself runs when
// the map is clicked and its Add menu, landing tool and fence tools are used.
// ArduPilot and PX4 SITL fly them as Write sends them
// (crates/mavcraft-core/tests/{ardupilot,px4}_sitl_plans.rs).
// UPDATE_PLAN_FLIGHTS=1 npx vitest run src/lib/planFlights.test.ts writes the
// fixture again after a change to what Plan makes.
import { beforeEach, expect, it } from "vitest";
import type { MissionItem, Telemetry, VehicleProfile } from "./core";
import { fenceToItems, rallyToItems, useGeo } from "./geofence";
import { commitLanding, startLanding, useLanding } from "./landingState";
import { CMD } from "./mission";
import { setItemAlt, withCommandRow, withTakeoffRow } from "./missionEdit";
import { homeItem } from "./homeItem";
import { addWaypointAt } from "./planClick";
import committed from "./planFlights.fixture.json";
import { live, useApp } from "./store";
import { SURVEY_DEFAULTS, frameAt } from "./survey";
import { placeSurvey, currentVehicle } from "./surveyState";

/** ArduPilot SITL's usual home (CMAC); high up, so a sea-level height taken for a relative one shows. */
const HOME = { lat: -35.363261, lon: 149.16523, alt: 584 };
const f = frameAt(HOME);
/** Metres east and north of home. */
const at = (x: number, y: number) => f.from({ x, y });

function connect(firmware: "ardupilot" | "px4", cls: "copter" | "plane" | "rover", vtol: "yes" | "no" = "no") {
  const t = { firmware, class: cls, has_home: true, home_lat: HOME.lat, home_lon: HOME.lon, home_alt: HOME.alt, lat: HOME.lat, lon: HOME.lon } as Telemetry;
  live.t = t;
  useApp.getState().set({ mission: [], t, vehicleSeen: true, profile: { kind: { firmware, class: cls, vtol }, modes: [], commands: {} } as unknown as VehicleProfile });
}

const mission = () => useApp.getState().mission;
const put = (m: MissionItem[]) => useApp.getState().set({ mission: m });
const click = (x: number, y: number, z?: number) => {
  const p = at(x, y);
  addWaypointAt(p.lat, p.lon);
  if (z !== undefined) setItemAlt(mission().length - 1, z);
};
/** Add › command at the end, then its fields typed in. */
const add = (command: number, fields: Partial<MissionItem> = {}) => {
  const m = withCommandRow(mission().length ? mission() : [homeItem()], Math.max(1, mission().length), command);
  put(m.map((it, i) => (i === m.length - 1 ? { ...it, ...fields } : it)));
};
const takeoff = (z: number) => {
  useApp.setState((s) => ({ settings: { ...s.settings, takeoffAlt: z } }));
  put(withTakeoffRow(mission().length ? mission() : [homeItem()]));
};
const place = (x: number, y: number) => ({ x: at(x, y).lat, y: at(x, y).lon });

/** Heights from home and from sea level, a speed, a stop, a camera target beside the route, and a landing away from home. */
function tour() {
  click(0, 60, 20);
  add(CMD.DO_CHANGE_SPEED, { param2: 3 });
  click(60, 60, 20);
  add(CMD.NAV_LOITER_TIME, { param1: 8, z: 20 });
  add(195, place(200, 200)); // DO_SET_ROI_LOCATION
  click(60, -20);
  put(mission().map((it, i, m) => (i === m.length - 1 ? { ...it, frame: 0, z: HOME.alt + 30 } : it)));
  add(197); // DO_SET_ROI_NONE
  add(CMD.NAV_LAND, { ...place(-40, -20), z: 0 });
  // The takeoff goes in last: it becomes row 1 whenever it is added.
  takeoff(15);
}

/** Twice round a corner, then Return. */
function jumpAndReturn() {
  takeoff(15);
  click(50, 0, 15);
  click(50, 50, 15);
  add(CMD.DO_JUMP, { param1: 2, param2: 1 });
  add(CMD.NAV_RETURN_TO_LAUNCH);
}

/** Out of the 160 x 160 m area below. */
function outside() {
  takeoff(15);
  click(150, 0, 15);
  add(CMD.NAV_RETURN_TO_LAUNCH);
}

/** Out and back round the field, then the landing tool's own pattern. */
function andLand(kind: "takeoff" | "vtolTakeoff") {
  if (kind === "takeoff") takeoff(40);
  else add(84, { z: 30 });
  click(0, 600, 50);
  click(450, 700, 50);
  startLanding(currentVehicle().v, at(0, 100));
  commitLanding();
}

function drive() {
  click(0, 40);
  add(CMD.DO_CHANGE_SPEED, { param2: 2 });
  click(40, 40);
  click(40, 0);
  add(CMD.NAV_RETURN_TO_LAUNCH);
}

const rect = (w: number, h: number, x0: number, y0: number) => [at(x0, y0), at(x0 + w, y0), at(x0 + w, y0 + h), at(x0, y0 + h)];
function survey() {
  const s = { ...SURVEY_DEFAULTS, alt: 30, angle: 90, speed: 8, sidelap: 50, frontlap: 60, takeoffReturn: true };
  put(placeSurvey([homeItem()], { kind: "grid", pts: rect(80, 50, -40, 30), center: at(0, 0), radius: 5 }, s, currentVehicle().v!, null, []).mission);
}

function made(connected: () => void, build: () => void) {
  connected();
  useLanding.getState().set({ pattern: null, block: null });
  build();
  return mission();
}

beforeEach(() => useGeo.getState().set({ layer: "mission", zones: [], ret: null, rally: [] }));

it("the plans flown in SITL are what the Plan view makes", async () => {
  const copter = () => connect("ardupilot", "copter");
  const px4 = () => connect("px4", "copter");
  const fixture = {
    ap_copter_tour: made(copter, tour),
    ap_copter_jump: made(copter, jumpAndReturn),
    ap_copter_out: made(copter, outside),
    ap_plane: made(() => connect("ardupilot", "plane"), () => andLand("takeoff")),
    ap_quadplane: made(() => connect("ardupilot", "plane", "yes"), () => andLand("vtolTakeoff")),
    ap_rover: made(() => connect("ardupilot", "rover"), drive),
    px4_copter_tour: made(px4, tour),
    px4_copter_jump: made(px4, jumpAndReturn),
    px4_copter_out: made(px4, outside),
    px4_copter_survey: made(px4, survey),
    px4_plane: made(() => connect("px4", "plane"), () => andLand("takeoff")),
    px4_vtol: made(() => connect("px4", "plane", "yes"), () => andLand("vtolTakeoff")),
    // A 160 x 160 m keep-in area round home with a keep-out circle in its north.
    fence: fenceToItems([
      { kind: "polygon", inclusion: true, points: rect(160, 160, -80, -80), radius: 0 },
      { kind: "circle", inclusion: false, points: [at(0, 60)], radius: 15 },
    ]),
    rally: rallyToItems([{ ...at(40, 0), alt: 20 }]),
  };
  const fresh = JSON.parse(JSON.stringify(fixture));
  const env = (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env;
  if (env?.UPDATE_PLAN_FLIGHTS) {
    const fs = (await import(/* @vite-ignore */ "node:" + "fs")) as { writeFileSync: (p: URL, t: string) => void };
    fs.writeFileSync(new URL("./planFlights.fixture.json", import.meta.url), JSON.stringify(fixture, null, 1) + "\n");
    return;
  }
  expect(committed).toEqual(fresh);
});
