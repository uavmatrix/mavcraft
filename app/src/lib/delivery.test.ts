import { describe, expect, it } from "vitest";
import { renumber } from "./mission";
import type { MissionItem } from "./core";
import {
  fitWinchHolds,
  CMD_DO_GRIPPER,
  CMD_DO_SET_SERVO,
  CMD_DO_WINCH,
  CMD_PAYLOAD_PLACE,
  defaultDelivery,
  deliveryItems,
  deliveryWarnings,
  findDeliveries,
  hoverSeconds,
  methodsFor,
  readiness,
  winchSeconds,
  type Delivery,
} from "./delivery";
import { frameAt, type SurveyVehicle } from "./survey";
import committed from "./delivery.fixture.json";

const copter: SurveyVehicle = { firmware: "ardupilot", family: "multirotor", vtol: false };
const at = { lat: -35.3631, lon: 149.1654 };
const home: MissionItem = { seq: 0, frame: 0, command: 16, autocontinue: true, param1: 0, param2: 0, param3: 0, param4: 0, x: -35.3632, y: 149.1652, z: 0 };
const rows = (d: Delivery) => deliveryItems(d, { frame: 3 }, copter).map((it) => [it.command, it.param1, it.param2, it.param3, it.z]);

describe("vehicles", () => {
  it("only ArduPilot copters deliver", () => {
    expect(methodsFor(copter)).toEqual(["place", "gripper", "winch", "servo"]);
    expect(methodsFor({ firmware: "px4", family: "multirotor", vtol: false })).toEqual([]);
    expect(methodsFor({ firmware: "ardupilot", family: "plane", vtol: true })).toEqual([]);
    expect(methodsFor(null)).toEqual([]);
  });
});

describe("items", () => {
  it("payload place: waypoint overhead, then NAV_PAYLOAD_PLACE with the max descent", () => {
    const d = { ...defaultDelivery(at, "place", 30), maxDescent: 40 };
    expect(rows(d)).toEqual([
      [16, 0, 0, 0, 30],
      [CMD_PAYLOAD_PLACE, 40, 0, 0, 0],
    ]);
  });

  it("gripper: settle hold, release when the settle hold ends, wait, then climb", () => {
    // ArduPilot starts DO rows when the NAV row before them completes (AP_Mission::advance_current_nav_cmd).
    const d = { ...defaultDelivery(at, "gripper", 30), dropAlt: 4, settle: 3, wait: 2.2 };
    expect(rows(d)).toEqual([
      [16, 0, 0, 0, 30],
      [16, 3, 0, 0, 4],
      [CMD_DO_GRIPPER, 1, 0, 0, 0],
      [16, 3, 0, 0, 4], // 2.2 s rounds up: holds are whole seconds
      [16, 0, 0, 0, 30],
    ]);
  });

  it("servo: DO_SET_SERVO to the release PWM, and back after the climb", () => {
    const d = { ...defaultDelivery(at, "servo", 25), dropAlt: 3, servo: { channel: 10, pwm: 2000, closePwm: 1000 } };
    const r = rows(d);
    expect(r[1]).toEqual([16, 3, 0, 0, 3]);
    expect(r[2]).toEqual([CMD_DO_SET_SERVO, 10, 2000, 0, 0]);
    expect(r[4]).toEqual([16, 0, 0, 0, 25]);
    expect(r[5]).toEqual([CMD_DO_SET_SERVO, 10, 1000, 0, 0]);
    expect(rows({ ...d, servo: { ...d.servo, closePwm: null } })).toHaveLength(5);
  });

  it("winch: lower by length, wait (gripper opens), wind the same length back in", () => {
    const d = { ...defaultDelivery(at, "winch", 30), dropAlt: 12, winch: { length: 11, gripper: true }, wait: 4 };
    const t = winchSeconds(11, { rateMax: 1, posP: 1 });
    expect(rows(d)).toEqual([
      [16, 0, 0, 0, 30],
      [16, 3, 0, 0, 12],
      [CMD_DO_WINCH, 1, 1, 11, 0], // starts when the settle hold ends
      [16, t, 0, 0, 12], // line paying out
      [CMD_DO_GRIPPER, 1, 0, 0, 0], // opens once the line is out
      [16, 4, 0, 0, 12],
      [CMD_DO_WINCH, 1, 1, -11, 0], // winds in after the wait
      [16, t, 0, 0, 12],
      [16, 0, 0, 0, 30],
    ]);
  });

  it("Return after adds a closing RTL", () => {
    const r = rows({ ...defaultDelivery(at, "gripper", 30), after: "rtl" });
    expect(r[r.length - 1][0]).toBe(20);
  });

  it("drop height never above the cruise height", () => {
    const r = rows({ ...defaultDelivery(at, "gripper", 20), dropAlt: 50 });
    expect(r[1][4]).toBe(20);
  });
});

describe("winch timing", () => {
  it("matches the ArduCopter position law (rate × P, capped) with margin", () => {
    // 10 m at 1 m/s, P 1: 9 s at full rate, then ln(1/0.02) ≈ 3.9 s tail → ×1.2 + 3 = 18.5 → 19.
    expect(winchSeconds(10, { rateMax: 1, posP: 1 })).toBe(19);
    // Faster winch, shorter time.
    expect(winchSeconds(10, { rateMax: 2, posP: 1 })).toBeLessThan(19);
    expect(winchSeconds(0, { rateMax: 1, posP: 1 })).toBe(1);
  });

  it("a very slow winch gets the whole payout time (no floor on the rate)", () => {
    // 10 m at 0.01 m/s needs over 1000 s.
    expect(winchSeconds(10, { rateMax: 0.01, posP: 1 })).toBeGreaterThan(1000);
  });

  it("a winch delivery planned for another winch gets holds for this one before upload", () => {
    const d = { ...defaultDelivery(at, "winch", 30), dropAlt: 12, winch: { length: 10, gripper: true } };
    const g = { ...defaultDelivery({ lat: at.lat + 0.001, lon: at.lon }, "gripper", 30) };
    const planned = renumber([home, ...deliveryItems(d, { frame: 3 }, copter), ...deliveryItems(g, { frame: 3 }, copter)]);
    const slow = { rateMax: 0.2, posP: 1 };
    const fit = fitWinchHolds(planned, slow);
    expect(fit.changed).toBe(1);
    const want = renumber([home, ...deliveryItems(d, { frame: 3 }, copter, slow), ...deliveryItems(g, { frame: 3 }, copter)]);
    expect(fit.mission).toEqual(want);
    // Holds long enough for 10 m at 0.2 m/s; already fitted: nothing changes.
    expect(fit.mission[4].param1).toBeGreaterThanOrEqual(50);
    expect(fitWinchHolds(fit.mission, slow)).toEqual({ mission: fit.mission, changed: 0 });
  });

  it("hover time adds settle, both winch legs and the wait", () => {
    const d = { ...defaultDelivery(at, "winch", 30), settle: 3, wait: 3, winch: { length: 10, gripper: false } };
    expect(hoverSeconds(d)).toBe(3 + 19 + 19 + 3);
    expect(hoverSeconds(defaultDelivery(at, "place", 30))).toBeNull();
  });
});

describe("readiness from parameters", () => {
  const d = defaultDelivery(at, "gripper", 30);
  it("gripper needs GRIP_ENABLE and an output set to Gripper", () => {
    expect(readiness("gripper", d, { GRIP_ENABLE: 0 })).toMatchObject({ ok: false, why: "gripperOff" });
    // On, but of no type: ArduPilot accepts the commands and moves nothing.
    expect(readiness("gripper", d, { GRIP_ENABLE: 1, GRIP_TYPE: 0, SERVO8_FUNCTION: 28 })).toMatchObject({ ok: false, why: "gripperOff" });
    expect(readiness("gripper", d, { GRIP_ENABLE: 1, GRIP_TYPE: 1, SERVO8_FUNCTION: 0 })).toMatchObject({ ok: false, why: "gripperNoOutput" });
    expect(readiness("place", d, { GRIP_ENABLE: 1, GRIP_TYPE: 1, SERVO8_FUNCTION: 28 })).toEqual({ ok: true });
  });
  it("winch needs WINCH_TYPE and (PWM) an output set to Winch", () => {
    expect(readiness("winch", d, { WINCH_TYPE: 0 })).toMatchObject({ why: "winchOff" });
    expect(readiness("winch", d, { WINCH_TYPE: 1, SERVO9_FUNCTION: 0 })).toMatchObject({ why: "winchNoOutput" });
    expect(readiness("winch", d, { WINCH_TYPE: 1, SERVO9_FUNCTION: 88 })).toEqual({ ok: true });
    expect(readiness("winch", { ...d, winch: { length: 5, gripper: true } }, { WINCH_TYPE: 1, SERVO9_FUNCTION: 88, GRIP_ENABLE: 0 })).toMatchObject({ why: "gripperOff" });
  });
  it("servo output must be free (function 0)", () => {
    const s = { ...d, servo: { channel: 9, pwm: 1900, closePwm: null } };
    expect(readiness("servo", s, { SERVO9_FUNCTION: 33 })).toMatchObject({ why: "servoInUse", n: 9, fn: 33 });
    expect(readiness("servo", s, { SERVO9_FUNCTION: 0 })).toEqual({ ok: true });
    expect(readiness("servo", s, { SERVO1_FUNCTION: 33 })).toMatchObject({ why: "servoMissing" });
    expect(readiness("servo", s, {})).toMatchObject({ why: "noParams" });
  });
});

describe("warnings", () => {
  it("flags a line shorter than the hover height", () => {
    expect(deliveryWarnings({ ...defaultDelivery(at, "winch", 30), dropAlt: 15, winch: { length: 8, gripper: false } })).toContain("lineShort");
  });
});

describe("finding deliveries in a mission", () => {
  for (const method of ["place", "gripper", "servo", "winch"] as const) {
    for (const after of ["continue", "rtl"] as const) {
      it(`round-trips ${method} (${after})`, () => {
        const d: Delivery = { ...defaultDelivery(at, method, 30), dropAlt: 6, settle: 2, wait: 5, after, winch: { length: 7, gripper: true } };
        const wp = { ...home, seq: 1, frame: 3, x: -35.36, y: 149.16, z: 30 };
        const mission = renumber([home, wp, ...deliveryItems(d, { frame: 3 }, copter), wp]);
        const found = findDeliveries(mission);
        expect(found).toHaveLength(1);
        expect(found[0].start).toBe(2);
        expect(found[0].delivery.method).toBe(method);
        expect(found[0].delivery.after).toBe(after);
        expect(deliveryItems(found[0].delivery, { frame: 3 }, copter)).toEqual(deliveryItems(d, { frame: 3 }, copter));
      });
    }
  }

  it("reads DO rows that came back in frame 0, and finds two in a row", () => {
    const a = deliveryItems(defaultDelivery(at, "gripper", 30), { frame: 3 }, copter);
    const b = deliveryItems(defaultDelivery({ lat: -35.362, lon: 149.166 }, "winch", 30), { frame: 3 }, copter);
    const back = [...a, ...b].map((it) => (it.frame === 2 ? { ...it, frame: 0 } : it));
    expect(findDeliveries(renumber([home, ...back])).map((f) => f.delivery.method)).toEqual(["gripper", "winch"]);
  });

  it("ignores a user's own waypoints at one spot", () => {
    const wp = { ...home, frame: 3, x: -35.36, y: 149.16, z: 30 };
    expect(findDeliveries(renumber([home, wp, { ...wp, z: 5 }, wp]))).toEqual([]);
  });
});

// The SITL test (crates/mavcraft-core/tests/ardupilot_sitl_delivery.rs) uploads
// and flies these. Regenerate with UPDATE_DELIVERY_FIXTURE=1 npx vitest run delivery.
describe("SITL fixture", () => {
  it("matches the generator", async () => {
    const HOME = { lat: -35.363261, lon: 149.16523 };
    const f = frameAt(HOME);
    const takeoff: MissionItem = { seq: 1, frame: 3, command: 22, autocontinue: true, param1: 0, param2: 0, param3: 0, param4: 0, x: 0, y: 0, z: 20 };
    const h: MissionItem = { ...home, x: HOME.lat, y: HOME.lon };
    const s = { frame: 3 };
    const w = { rateMax: 1, posP: 1 };
    const place = { ...defaultDelivery(f.from({ x: 0, y: 30 }), "place", 20), maxDescent: 30 };
    const grip = { ...defaultDelivery(f.from({ x: 30, y: 0 }), "gripper", 20), dropAlt: 5, settle: 3, wait: 2 };
    const winch = { ...defaultDelivery(f.from({ x: 0, y: -30 }), "winch", 20), dropAlt: 10, settle: 2, wait: 2, winch: { length: 6, gripper: true } };
    const servo = { ...defaultDelivery(f.from({ x: -30, y: 0 }), "servo", 20), dropAlt: 5, settle: 2, wait: 2, servo: { channel: 10, pwm: 1900, closePwm: 1100 }, after: "rtl" as const };
    // Abort test: a winch drop with a long line, stopped half way.
    const abort = { ...defaultDelivery(f.from({ x: 20, y: 20 }), "winch", 20), dropAlt: 15, settle: 1, wait: 2, winch: { length: 12, gripper: false }, after: "rtl" as const };
    const fixture = {
      points: { place: place.at, gripper: grip.at, winch: winch.at, servo: servo.at, abort: abort.at },
      all: renumber([h, takeoff, ...[place, grip, winch, servo].flatMap((d) => deliveryItems(d, s, copter, w))]),
      abort: renumber([h, takeoff, ...deliveryItems(abort, s, copter, w)]),
    };
    const fresh = JSON.parse(JSON.stringify(fixture));
    const env = (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env;
    if (env?.UPDATE_DELIVERY_FIXTURE) {
      const fs = (await import(/* @vite-ignore */ "node:" + "fs")) as { writeFileSync: (p: URL, t: string) => void };
      fs.writeFileSync(new URL("./delivery.fixture.json", import.meta.url), JSON.stringify(fixture, null, 1) + "\n");
      return;
    }
    expect(committed).toEqual(fresh);
  });
});
