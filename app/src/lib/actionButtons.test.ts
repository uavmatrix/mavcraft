import { describe, expect, it } from "vitest";
import type { Firmware, Telemetry, VehicleClass, VehicleCommands, VehicleProfile, Vtol } from "./core";
import {
  availability,
  buttonAvailability,
  buttonFloor,
  isLit,
  isSpecific,
  keyName,
  nextAction,
  pressActions,
  pressConfirm,
  reportsDone,
  reservedKey,
  toggleOn,
  cleanButton,
  effectiveConfirm,
  floorConfirm,
  isActive,
  kindKey,
  minConfirm,
  needsRemap,
  newAction,
  relayTarget,
  safetyAction,
  starterButtons,
  type ActionButton,
  type ButtonAction,
  type ButtonCtx,
} from "./actionButtons";
import { askFor } from "./safety";
// Written by the core's own tests from its per-vehicle tables (autopilot.rs).
import table from "./vehicleCommands.fixture.json";

function profile(firmware: Firmware, cls: VehicleClass, vtol: Vtol = "no"): VehicleProfile {
  const row = table.find((r) => r.firmware === firmware && r.class === cls && r.vtol === vtol);
  if (!row) throw new Error(`no fixture for ${firmware}/${cls}/${vtol}`);
  return { kind: { firmware, class: cls, vtol }, commands: row.commands as VehicleCommands, modes: row.modes.map((name, i) => ({ name, custom_mode: i })) };
}

const COPTER = profile("ardupilot", "copter");
const PLANE = profile("ardupilot", "plane");
const QUADPLANE = profile("ardupilot", "plane", "yes");
const PLANE_LOADING = profile("ardupilot", "plane", "unknown");
const ROVER = profile("ardupilot", "rover");
const SUB = profile("ardupilot", "sub");
const PX4_COPTER = profile("px4", "copter");
const PX4_ROVER = profile("px4", "rover");
const UNKNOWN = profile("generic", "copter");

/** SERVOn_FUNCTION: 9 is a gripper (28), 1 is motor 1 (33), 10 is an RC passthrough (51). */
const FN: Record<number, number> = { 1: 33, 9: 28, 10: 51 };

function ctx(p: VehicleProfile | null, armed = false, servoFn: (ch: number) => number | undefined = (ch) => FN[ch]): ButtonCtx {
  return { seen: true, profile: p, armed, servoFn };
}

const ok = (a: ButtonAction, c: ButtonCtx, bound?: string) => availability(a, c, bound);
const why = (a: ButtonAction, c: ButtonCtx, bound?: string) => {
  const r = availability(a, c, bound);
  return r.ok ? "ok" : r.why;
};

const ALL: ButtonAction[] = [
  { type: "rtl" },
  { type: "land" },
  { type: "hold" },
  { type: "mission" },
  { type: "takeoff", alt: 10 },
  { type: "arm" },
  { type: "disarm" },
  { type: "mode", mode: "LOITER" },
  { type: "servo", channel: 9, pwm: 1900 },
  { type: "relay", instance: 0, state: "toggle" },
  { type: "aux", fn: 19, position: 2 },
  { type: "camera" },
  { type: "speed", speed: 8 },
];

describe("availability: what a button may do on each vehicle", () => {
  it("is all off with no vehicle on the link", () => {
    for (const a of ALL) expect(why(a, { ...ctx(COPTER), seen: false })).toBe("noVehicle");
  });

  it("waits for the vehicle type before anything but disarm", () => {
    for (const a of ALL.filter((x) => x.type !== "disarm")) expect(why(a, ctx(null))).toBe("loading");
    expect(why({ type: "disarm" }, ctx(null, true))).toBe("ok");
  });

  it("allows only disarm on an unknown or unsupported vehicle", () => {
    for (const p of [UNKNOWN, profile("ardupilot", "other"), profile("px4", "sub")]) {
      for (const a of ALL) {
        const r = why(a, ctx(p, true), "generic/copter");
        expect(r, `${a.type} on ${kindKey(p)}`).toBe(a.type === "disarm" ? "ok" : "unsupported");
      }
    }
  });

  it("offers the flight commands the core lists per vehicle", () => {
    expect(why({ type: "takeoff", alt: 10 }, ctx(COPTER))).toBe("ok");
    expect(why({ type: "takeoff", alt: 10 }, ctx(PLANE))).toBe("ok");
    expect(why({ type: "takeoff", alt: 10 }, ctx(QUADPLANE))).toBe("ok");
    expect(why({ type: "takeoff", alt: 10 }, ctx(ROVER))).toBe("notOnVehicle");
    expect(why({ type: "takeoff", alt: 10 }, ctx(PX4_COPTER))).toBe("ok");
    expect(why({ type: "land" }, ctx(PX4_ROVER))).toBe("notOnVehicle");
    expect(why({ type: "rtl" }, ctx(SUB))).toBe("ok");
  });

  it("waits for Q_ENABLE before land, takeoff or any vehicle-specific button on a plane", () => {
    expect(why({ type: "land" }, ctx(PLANE_LOADING))).toBe("vtolUnknown");
    expect(why({ type: "takeoff", alt: 10 }, ctx(PLANE_LOADING))).toBe("vtolUnknown");
    expect(why({ type: "mode", mode: "LOITER" }, ctx(PLANE_LOADING), "ardupilot/plane")).toBe("vtolUnknown");
    expect(why({ type: "rtl" }, ctx(PLANE_LOADING))).toBe("ok");
  });

  it("arms only a disarmed vehicle and disarms only an armed one", () => {
    expect(why({ type: "arm" }, ctx(COPTER, true))).toBe("alreadyArmed");
    expect(why({ type: "disarm" }, ctx(COPTER, false))).toBe("notArmed");
    expect(ok({ type: "arm" }, ctx(COPTER)).ok).toBe(true);
  });

  it("changes speed only on an armed vehicle that takes it, with a sane speed", () => {
    const sp = { type: "speed", speed: 8 } as const;
    expect(why(sp, ctx(COPTER, false))).toBe("notArmed");
    expect(ok(sp, ctx(COPTER, true)).ok).toBe(true);
    expect(ok(sp, ctx(PLANE, true)).ok).toBe(true);
    expect(ok(sp, ctx(PX4_ROVER, true)).ok).toBe(true);
    expect(why(sp, ctx(SUB, true))).toBe("notOnVehicle");
    expect(why(sp, ctx(UNKNOWN, true))).toBe("unsupported");
    expect(why({ type: "speed", speed: 0 }, ctx(COPTER, true))).toBe("badSpeed");
    expect(why({ type: "speed", speed: 500 }, ctx(COPTER, true))).toBe("badSpeed");
    expect(cleanButton({ action: { type: "speed", speed: 12.5 } }, "z")).toEqual({ id: "z", action: { type: "speed", speed: 12.5 } });
    // Its own size is kept, cleaned.
    expect(cleanButton({ action: { type: "rtl" }, size: { cols: 2, icon: 20, bad: 1 } }, "s")).toEqual({ id: "s", action: { type: "rtl" }, size: { cols: 2, icon: 20 } });
    expect(cleanButton({ action: { type: "rtl" }, size: { cols: 1 } }, "s")).toEqual({ id: "s", action: { type: "rtl" } });
    expect(cleanButton({ action: { type: "speed", speed: -1 } }, "z")).toBeNull();
  });

  it("refuses silly takeoff altitudes", () => {
    expect(why({ type: "takeoff", alt: 0 }, ctx(COPTER))).toBe("badAlt");
    expect(why({ type: "takeoff", alt: 5000 }, ctx(COPTER))).toBe("badAlt");
  });
});

describe("vehicle-specific buttons are tied to the vehicle they were set up on", () => {
  const loiter: ButtonAction = { type: "mode", mode: "LOITER" };

  it("needs setting up when made without a vehicle", () => {
    expect(why(loiter, ctx(COPTER))).toBe("unbound");
    expect(needsRemap(ok(loiter, ctx(COPTER)))).toBe(true);
  });

  it("works on the kind it was set up for", () => {
    expect(why(loiter, ctx(COPTER), "ardupilot/copter")).toBe("ok");
    expect(why(loiter, ctx(PLANE), "ardupilot/plane")).toBe("ok");
    expect(why(loiter, ctx(QUADPLANE), "ardupilot/plane/vtol")).toBe("ok");
  });

  it("turns off on another vehicle kind even when a mode of that name exists there", () => {
    // Copter LOITER holds position; Plane LOITER circles. Same name, different meaning.
    const r = ok(loiter, ctx(PLANE), "ardupilot/copter");
    expect(r).toEqual({ ok: false, why: "otherVehicle", vars: { was: "ardupilot/copter", now: "ardupilot/plane" } });
    expect(needsRemap(r)).toBe(true);
    // A plane that turns out to be a QuadPlane is another kind too.
    expect(why(loiter, ctx(QUADPLANE), "ardupilot/plane")).toBe("otherVehicle");
    expect(why(loiter, ctx(PX4_COPTER), "ardupilot/copter")).toBe("otherVehicle");
  });

  it("does so for servos, relays and aux functions too", () => {
    for (const a of ALL.filter((x) => ["servo", "relay", "aux"].includes(x.type))) {
      expect(why(a, ctx(COPTER), "ardupilot/copter"), a.type).toBe("ok");
      expect(why(a, ctx(ROVER), "ardupilot/copter"), a.type).toBe("otherVehicle");
    }
  });

  it("follows the vehicle when the type changes mid-session on the same link", () => {
    const b: ActionButton = { id: "x", action: { type: "mode", mode: "BRAKE" }, for: "ardupilot/copter" };
    // Copter: fine. Profile dropped while the new one loads: off. Rover now: needs remap.
    expect(why(b.action, ctx(COPTER), b.for)).toBe("ok");
    expect(why(b.action, ctx(null), b.for)).toBe("loading");
    expect(why(b.action, ctx(ROVER), b.for)).toBe("otherVehicle");
    // Back to a copter (reconnect, same sysid): works again without touching it.
    expect(why(b.action, ctx(COPTER), b.for)).toBe("ok");
  });

  it("shows a mode the vehicle doesn't have as needing a remap", () => {
    expect(why({ type: "mode", mode: "QLOITER" }, ctx(PLANE), "ardupilot/plane")).toBe("modeMissing");
    expect(why({ type: "mode", mode: "QLOITER" }, ctx(QUADPLANE), "ardupilot/plane/vtol")).toBe("ok");
  });

  it("never sets a servo whose function is unknown or driven by the autopilot", () => {
    const c = ctx(COPTER, false, () => undefined);
    expect(why({ type: "servo", channel: 9, pwm: 1900 }, c, "ardupilot/copter")).toBe("servoUnknown");
    expect(needsRemap(ok({ type: "servo", channel: 9, pwm: 1900 }, c, "ardupilot/copter"))).toBe(false);
    expect(why({ type: "servo", channel: 1, pwm: 1900 }, ctx(COPTER), "ardupilot/copter")).toBe("servoInUse");
    expect(why({ type: "servo", channel: 10, pwm: 1500 }, ctx(COPTER), "ardupilot/copter")).toBe("ok");
  });

  it("keeps servos and relays to ArduPilot, aux functions to the vehicle's own list", () => {
    expect(why({ type: "servo", channel: 9, pwm: 1900 }, ctx(PX4_COPTER), "px4/copter")).toBe("apOnly");
    expect(why({ type: "relay", instance: 0, state: "on" }, ctx(PX4_COPTER), "px4/copter")).toBe("apOnly");
    expect(why({ type: "aux", fn: 19, position: 2 }, ctx(PX4_COPTER), "px4/copter")).toBe("auxMissing");
    // Gripper (19) is a Copter and Rover function, not a Plane one.
    expect(why({ type: "aux", fn: 19, position: 2 }, ctx(PLANE), "ardupilot/plane")).toBe("auxMissing");
    expect(why({ type: "aux", fn: 0, position: 2 }, ctx(COPTER), "ardupilot/copter")).toBe("auxMissing");
  });

  it("names every vehicle kind in the fixture", () => {
    for (const r of table) {
      const k = kindKey(profile(r.firmware as Firmware, r.class as VehicleClass, r.vtol as Vtol));
      if (r.class === "plane" && r.vtol === "unknown") expect(k).toBeNull();
      else expect(k).toMatch(/^(ardupilot|px4|generic)\/\w+(\/vtol)?$/);
    }
  });
});

describe("confirmation", () => {
  const fns = (ch: number) => FN[ch];

  it("always slides to arm or disarm, whatever the button asks for", () => {
    for (const type of ["arm", "disarm"] as const) {
      expect(floorConfirm({ type })).toBe("slide");
      expect(effectiveConfirm({ action: { type }, confirm: undefined }, { armed: true, servoFn: fns })).toBe("slide");
      expect(effectiveConfirm({ action: { type }, confirm: "click" }, { armed: false, servoFn: fns })).toBe("slide");
    }
  });

  it("asks twice for takeoff and mission start", () => {
    expect(minConfirm({ type: "takeoff", alt: 10 }, { armed: false, servoFn: fns })).toBe("click");
    expect(minConfirm({ type: "mission" }, { armed: true, servoFn: fns })).toBe("click");
  });

  it("never slows down return, land and hold", () => {
    for (const type of ["rtl", "land", "hold"] as const) expect(minConfirm({ type }, { armed: true, servoFn: fns })).toBe("none");
  });

  it("raises a mode change while armed, unless it is a safe mode", () => {
    expect(minConfirm({ type: "mode", mode: "ACRO" }, { armed: false, servoFn: fns })).toBe("none");
    expect(minConfirm({ type: "mode", mode: "ACRO" }, { armed: true, servoFn: fns })).toBe("click");
    expect(minConfirm({ type: "mode", mode: "LOITER" }, { armed: true, servoFn: fns })).toBe("none");
    expect(minConfirm({ type: "mode", mode: "TERMINATION" }, { armed: false, servoFn: fns })).toBe("slide");
  });

  it("slides for motor and control-surface outputs and dangerous aux functions", () => {
    expect(minConfirm({ type: "servo", channel: 1, pwm: 1500 }, { armed: false, servoFn: fns })).toBe("slide");
    expect(minConfirm({ type: "servo", channel: 9, pwm: 1500 }, { armed: false, servoFn: fns })).toBe("none");
    expect(minConfirm({ type: "servo", channel: 9, pwm: 1500 }, { armed: true, servoFn: fns })).toBe("click");
    expect(minConfirm({ type: "aux", fn: 31, position: 2 }, { armed: false, servoFn: fns })).toBe("slide"); // motor e-stop
    expect(minConfirm({ type: "aux", fn: 153, position: 2 }, { armed: false, servoFn: fns })).toBe("slide"); // arm/disarm
    expect(minConfirm({ type: "aux", fn: 19, position: 2 }, { armed: true, servoFn: fns })).toBe("click");
  });

  it("keeps a stronger confirmation the user asked for", () => {
    expect(effectiveConfirm({ action: { type: "rtl" }, confirm: "slide" }, { armed: false, servoFn: fns })).toBe("slide");
    expect(effectiveConfirm({ action: { type: "camera" }, confirm: "click" }, { armed: false, servoFn: fns })).toBe("click");
  });
});

describe("safety rules for each press", () => {
  const c = ctx(COPTER, true);

  it("lets the guard ask with the right question", () => {
    expect(askFor(safetyAction({ type: "rtl" }, c), true)).toBeNull();
    expect(askFor(safetyAction({ type: "hold" }, c), true)).toBeNull();
    expect(askFor(safetyAction({ type: "camera" }, c), true)).toBeNull();
    expect(askFor(safetyAction({ type: "arm" }, c), false)?.key).toBe("arm");
    expect(askFor(safetyAction({ type: "disarm" }, c), true)).toMatchObject({ key: "disarm", danger: true });
    expect(askFor(safetyAction({ type: "mode", mode: "ACRO" }, c), true)?.key).toBe("modeArmed");
    expect(askFor(safetyAction({ type: "servo", channel: 1, pwm: 1500 }, c), false)).toMatchObject({ key: "outputCritical", danger: true });
    expect(askFor(safetyAction({ type: "servo", channel: 9, pwm: 1900 }, c), true)?.key).toBe("outputArmed");
    expect(askFor(safetyAction({ type: "servo", channel: 9, pwm: 1900 }, c), false)).toBeNull();
    expect(askFor(safetyAction({ type: "aux", fn: 31, position: 2 }, c), false)).toMatchObject({ key: "auxDanger", danger: true });
    expect(askFor(safetyAction({ type: "relay", instance: 2, state: "on" }, c), true)?.key).toBe("outputArmed");
  });

  it("toggles a relay from its reported state", () => {
    const a = { type: "relay", instance: 2, state: "toggle" } as const;
    expect(relayTarget(a, 0)).toBe(true);
    expect(relayTarget(a, 0b100)).toBe(false);
    expect(relayTarget({ ...a, state: "off" }, 0)).toBe(false);
  });
});

describe("lit buttons", () => {
  it("lights the button for the mode the vehicle is in, per vehicle", () => {
    expect(isActive({ type: "hold" }, COPTER, "BRAKE", true, 0)).toBe(true);
    expect(isActive({ type: "hold" }, ROVER, "HOLD", true, 0)).toBe(true);
    expect(isActive({ type: "hold" }, COPTER, "LOITER", true, 0)).toBe(false);
    expect(isActive({ type: "land" }, QUADPLANE, "QLAND", true, 0)).toBe(true);
    expect(isActive({ type: "land" }, PLANE, "LAND", true, 0)).toBe(false);
    expect(isActive({ type: "mode", mode: "AUTO" }, COPTER, "AUTO", true, 0)).toBe(true);
    expect(isActive({ type: "relay", instance: 1, state: "toggle" }, COPTER, undefined, false, 0b10)).toBe(true);
  });
});

describe("stored buttons", () => {
  it("keeps good buttons and drops anything else", () => {
    expect(cleanButton({ id: "a", action: { type: "rtl" }, label: "Home", icon: "home", color: "#12abef", confirm: "slide" }, "z")).toEqual({
      id: "a",
      action: { type: "rtl" },
      label: "Home",
      icon: "home",
      color: "#12abef",
      confirm: "slide",
    });
    expect(cleanButton({ action: { type: "rtl" }, icon: "nope", color: "red;x", confirm: "none", for: "ardupilot/copter" }, "z")).toEqual({ id: "z", action: { type: "rtl" } });
    expect(cleanButton({ action: { type: "launchMissiles" } }, "z")).toBeNull();
    expect(cleanButton({ action: { type: "servo", channel: 99, pwm: 1500 } }, "z")).toBeNull();
    expect(cleanButton({ action: { type: "servo", channel: 9, pwm: 5000 } }, "z")).toBeNull();
    expect(cleanButton({ action: { type: "mode", mode: "rtl; drop" } }, "z")).toBeNull();
    expect(cleanButton(null, "z")).toBeNull();
  });

  it("keeps the vehicle kind of vehicle-specific buttons only", () => {
    expect(cleanButton({ action: { type: "mode", mode: "LOITER" }, for: "ardupilot/plane/vtol" }, "z")?.for).toBe("ardupilot/plane/vtol");
    expect(cleanButton({ action: { type: "mode", mode: "LOITER" }, for: "something" }, "z")?.for).toBeUndefined();
  });

  it("starts a panel with commands that need no setting up", () => {
    for (const b of starterButtons()) expect(why(b.action, ctx(COPTER, b.action.type === "disarm"), b.for)).toBe("ok");
    expect(new Set(starterButtons().map((b) => b.id)).size).toBe(6);
  });

  it("makes a valid action of every type", () => {
    for (const a of ALL) expect(cleanButton({ action: newAction(a.type) }, "z")).not.toBeNull();
  });
});

describe("feedback, toggles, sequences and rules", () => {
  const servo = Array.from({ length: 16 }, () => 0);
  const tele = (over: Partial<Telemetry> = {}) => ({ armed: false, mode: "LOITER", servo, relay_on: 0, relay_present: 0, ...over }) as unknown as Telemetry;
  const at = (pwm: number) => tele({ servo: servo.map((v, i) => (i === 8 ? pwm : v)) });
  const release: ActionButton = {
    id: "r",
    action: { type: "servo", channel: 9, pwm: 1900 },
    toggle: { action: { type: "servo", channel: 9, pwm: 1100 }, label: "Close" },
    for: "ardupilot/copter",
  };

  it("lights a servo button when the output reports its PWM", () => {
    const b: ActionButton = { id: "s", action: { type: "servo", channel: 9, pwm: 1900 }, for: "ardupilot/copter" };
    expect(isLit(b, COPTER, at(1900))).toBe(true);
    expect(isLit(b, COPTER, at(1910))).toBe(true);
    expect(isLit(b, COPTER, at(1100))).toBe(false);
    expect(isLit(b, COPTER, tele())).toBe(false);
  });

  it("lights on its own rule instead, when it has one", () => {
    const b: ActionButton = { id: "c", action: { type: "camera" }, litWhen: { v: "servo:9", op: "gt", x: 1500 } };
    expect(isLit(b, COPTER, at(1900))).toBe(true);
    expect(isLit(b, COPTER, at(1100))).toBe(false);
  });

  it("toggles on what the vehicle reports", () => {
    // Closed: the press releases.
    expect(nextAction(release, toggleOn(release, COPTER, at(1100), undefined)).action).toEqual(release.action);
    // Released: the press closes, whatever the last press was.
    expect(nextAction(release, toggleOn(release, COPTER, at(1900), false))).toEqual({ action: release.toggle!.action, second: true });
    // In between (not at 1900): release.
    expect(toggleOn(release, COPTER, at(1500), true)).toBe(false);
  });

  it("toggles on the last press when the vehicle reports nothing", () => {
    const aux: ActionButton = { id: "a", action: { type: "aux", fn: 19, position: 2 }, toggle: { action: { type: "aux", fn: 19, position: 0 } }, for: "ardupilot/copter" };
    expect(toggleOn(aux, COPTER, tele(), undefined)).toBe(false);
    expect(toggleOn(aux, COPTER, tele(), true)).toBe(true);
    expect(reportsDone(aux.action, COPTER, tele())).toBeUndefined();
  });

  it("reports relays, arming and modes", () => {
    expect(reportsDone({ type: "relay", instance: 1, state: "on" }, COPTER, tele({ relay_on: 0b10, relay_present: 0b10 }))).toBe(true);
    expect(reportsDone({ type: "relay", instance: 1, state: "off" }, COPTER, tele({ relay_on: 0b10, relay_present: 0b10 }))).toBe(false);
    // A relay the vehicle doesn't have: unknown, not off.
    expect(reportsDone({ type: "relay", instance: 2, state: "on" }, COPTER, tele({ relay_present: 0b10 }))).toBeUndefined();
    expect(reportsDone({ type: "disarm" }, COPTER, tele())).toBe(true);
    expect(reportsDone({ type: "mode", mode: "LOITER" }, COPTER, tele())).toBe(true);
  });

  it("is off while a rule holds or can't be read, and says which", () => {
    const b: ActionButton = { ...release, offWhen: [{ v: "armed", op: "eq", x: 0 }] };
    const av = buttonAvailability(b, ctx(COPTER), tele(), false);
    expect(av).toEqual({ ok: false, why: "rule", vars: { cond: { v: "armed", op: "eq", x: 0 } } });
    expect(buttonAvailability(b, ctx(COPTER, true), tele({ armed: true }), false).ok).toBe(true);
    const unknown: ActionButton = { ...release, offWhen: [{ v: "servo:3", op: "gt", x: 1500 }] };
    expect(buttonAvailability(unknown, ctx(COPTER), tele(), false)).toMatchObject({ ok: false, why: "ruleUnknown" });
    // Rules never turn into "remap me".
    expect(needsRemap(av)).toBe(false);
  });

  it("lets Disarm through a rule whose value is unknown, but not one that holds", () => {
    const d = (rule: ActionButton["offWhen"]): ActionButton => ({ id: "d", action: { type: "disarm" }, offWhen: rule });
    expect(buttonAvailability(d([{ v: "servo:3", op: "gt", x: 1500 }]), ctx(COPTER, true), tele({ armed: true }), false).ok).toBe(true);
    expect(buttonAvailability(d([{ v: "alt_rel", op: "gt", x: 2 }]), ctx(COPTER, true), tele({ armed: true, alt_rel: 30 } as Partial<Telemetry>), false).ok).toBe(false);
  });

  it("checks both halves of a toggle, so a half-fitting button asks to be remapped", () => {
    const motor: ActionButton = { ...release, toggle: { action: { type: "servo", channel: 1, pwm: 1100 } } };
    // Next press is the gripper, but the other half is a motor output.
    expect(needsRemap(buttonAvailability(motor, ctx(COPTER), at(1100), false))).toBe(true);
  });

  it("needs every step of a sequence to fit, and asks for the strongest confirmation", () => {
    const drop: ActionButton = {
      id: "d",
      action: { type: "servo", channel: 9, pwm: 1900 },
      steps: [
        { action: { type: "servo", channel: 9, pwm: 1100 }, wait: 2 },
        { action: { type: "mode", mode: "RTL" }, wait: 1 },
      ],
      for: "ardupilot/copter",
    };
    expect(pressActions(drop, false)).toHaveLength(3);
    expect(buttonAvailability(drop, ctx(COPTER), at(1100), false).ok).toBe(true);
    expect(pressConfirm(drop, ctx(COPTER), false)).toBe("none");
    expect(pressConfirm(drop, ctx(COPTER, true), false)).toBe("click");
    const bad = { ...drop, steps: [{ action: { type: "servo", channel: 1, pwm: 1100 } as ButtonAction, wait: 1 }] };
    expect(buttonAvailability(bad, ctx(COPTER), at(1100), false).ok).toBe(false);
    // A sequence that arms needs a slide; hold doesn't cover it.
    expect(buttonFloor({ action: { type: "camera" }, steps: [{ action: { type: "arm" }, wait: 0 }] })).toBe("slide");
    expect(effectiveConfirm({ action: { type: "arm" }, confirm: "hold" }, ctx(COPTER))).toBe("slide");
    expect(effectiveConfirm({ action: { type: "camera" }, confirm: "hold" }, ctx(COPTER))).toBe("hold");
  });

  it("lets Arm, wait, Disarm start: a later step's arming state is checked when it is sent", () => {
    const b: ActionButton = { id: "ad", action: { type: "arm" }, steps: [{ action: { type: "disarm" }, wait: 5 }] };
    expect(buttonAvailability(b, ctx(COPTER), tele(), false).ok).toBe(true);
    // The first step's own state still counts.
    expect(buttonAvailability(b, ctx(COPTER, true), tele({ armed: true }), false)).toMatchObject({ ok: false, why: "alreadyArmed" });
  });

  it("binds a button to the vehicle when any of its actions is vehicle-specific", () => {
    expect(isSpecific({ action: { type: "camera" }, steps: [{ action: { type: "servo", channel: 9, pwm: 1100 }, wait: 1 }] })).toBe(true);
    expect(isSpecific({ action: { type: "rtl" }, toggle: { action: { type: "land" } } })).toBe(false);
  });

  it("stores toggles, sequences, rules and keys, and drops bad ones", () => {
    const b = cleanButton(
      {
        action: { type: "servo", channel: 9, pwm: 1900 },
        toggle: { action: { type: "servo", channel: 9, pwm: 1100 }, label: "Close" },
        steps: [{ action: { type: "rtl" }, wait: 1 }],
        litWhen: { v: "servo:9", op: "gt", x: 1800 },
        offWhen: [{ v: "armed", op: "eq", x: 0 }, { v: "bad key!", op: "gt", x: 1 }],
        key: "Shift+R",
        confirm: "hold",
        for: "ardupilot/copter",
      },
      "z",
    );
    expect(b).toEqual({
      id: "z",
      action: { type: "servo", channel: 9, pwm: 1900 },
      toggle: { action: { type: "servo", channel: 9, pwm: 1100 }, label: "Close" },
      litWhen: { v: "servo:9", op: "gt", x: 1800 },
      offWhen: [{ v: "armed", op: "eq", x: 0 }],
      key: "Shift+R",
      confirm: "hold",
      for: "ardupilot/copter",
    });
    const seq = cleanButton({ action: { type: "rtl" }, steps: [{ action: { type: "servo", channel: 9, pwm: 1100 }, wait: 2.25 }, { action: { type: "rtl" }, wait: 999 }], for: "ardupilot/copter" }, "z");
    expect(seq?.steps).toEqual([{ action: { type: "servo", channel: 9, pwm: 1100 }, wait: 2.3 }]);
    expect(seq?.for).toBe("ardupilot/copter");
    // Keys the app already uses are refused.
    for (const key of ["H", "V", "1", "F11", "Ctrl+K", "F"]) expect(cleanButton({ action: { type: "rtl" }, key }, "z")?.key).toBeUndefined();
  });

  it("names keys the same on any layout", () => {
    const ev = (key: string, code: string, m: Partial<{ ctrlKey: boolean; altKey: boolean; shiftKey: boolean; metaKey: boolean }> = {}) => ({ key, code, ctrlKey: false, altKey: false, shiftKey: false, metaKey: false, ...m });
    expect(keyName(ev("r", "KeyR"))).toBe("R");
    expect(keyName(ev("!", "Digit1", { shiftKey: true }))).toBe("Shift+1");
    expect(keyName(ev("F5", "F5", { ctrlKey: true }))).toBe("Ctrl+F5");
    expect(keyName(ev("Enter", "Enter"))).toBeNull();
    expect(keyName(ev("r", "KeyR", { metaKey: true }))).toBeNull();
    expect(reservedKey("Shift+H")).toBe(true);
    expect(reservedKey("Alt+H")).toBe(false);
    expect(reservedKey("G")).toBe(false);
    expect(reservedKey("H")).toBe(true);
  });
});
