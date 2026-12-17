import { describe, expect, it } from "vitest";
import { drawerSetupPages, setupPageState, type SetupContext } from "./setupAvailability";
import { SETUP_PAGES } from "./setupPages";

const P = (o: Record<string, number>) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, { value: v }]));

const copter: SetupContext = {
  fw: "ardupilot",
  cls: "copter",
  params: P({ FRAME_CLASS: 1, ATC_RAT_RLL_P: 0.1, MOT_THST_EXPO: 0.65, COMPASS_MOTCT: 0, BATT_MONITOR: 4, SERIAL1_PROTOCOL: 2, SERVO1_FUNCTION: 33, ARSPD_TYPE: 0, RNGFND1_TYPE: 0, FLOW_TYPE: 0, MNT1_TYPE: 0, ADSB_TYPE: 0, OSD_TYPE: 0 }),
};

describe("setupPageState", () => {
  it("gives every page a state, so every page can be listed", () => {
    for (const ctx of [copter, { fw: null, cls: null, params: {} }, { fw: "px4", cls: "copter", params: P({ SYS_AUTOSTART: 4001 }) }] as SetupContext[]) {
      for (const p of SETUP_PAGES) expect(setupPageState(p, ctx).kind).toMatch(/ok|off|noVehicle|unavailable/);
    }
  });

  it("explains vehicle pages without a vehicle, but ground station pages still open", () => {
    const none: SetupContext = { fw: null, cls: null, params: {} };
    expect(setupPageState("battery", none)).toEqual({ kind: "noVehicle" });
    expect(setupPageState("frame", none)).toEqual({ kind: "noVehicle" });
    expect(setupPageState("joystick", none)).toEqual({ kind: "ok" });
    expect(setupPageState("rtk", none)).toEqual({ kind: "ok" });
    expect(setupPageState("tuningNotch", none)).toEqual({ kind: "ok" });
    // Disconnected: parameters stay cached, telemetry goes.
    expect(setupPageState("frame", { fw: null, cls: null, params: copter.params })).toEqual({ kind: "noVehicle" });
  });

  it("isn't Off while a second battery or rangefinder is on", () => {
    const two: SetupContext = { ...copter, params: { ...copter.params, ...P({ BATT_MONITOR: 0, BATT2_MONITOR: 4, RNGFND2_TYPE: 8 }) } };
    expect(setupPageState("battery", two)).toEqual({ kind: "ok" });
    expect(setupPageState("rangefinder", two)).toEqual({ kind: "ok" });
  });

  it("marks hardware that is there but switched off, and the page opens", () => {
    expect(setupPageState("battery", copter)).toEqual({ kind: "ok" });
    expect(setupPageState("rangefinder", copter)).toEqual({ kind: "off" });
    expect(setupPageState("osd", copter)).toEqual({ kind: "off" });
    // A copter can have an airspeed sensor: the page turns it on.
    expect(setupPageState("airspeed", copter)).toEqual({ kind: "off" });
  });

  it("says why a page doesn't apply", () => {
    expect(setupPageState("heliSwash", copter)).toEqual({ kind: "unavailable", why: "heliOnly" });
    expect(setupPageState("sub", copter)).toEqual({ kind: "unavailable", why: "subOnly" });
    expect(setupPageState("can", copter)).toEqual({ kind: "unavailable", why: "noCanPort" });
    expect(setupPageState("remoteid", copter)).toEqual({ kind: "unavailable", why: "notInFirmware" });
    const plane: SetupContext = { fw: "ardupilot", cls: "plane", params: P({ ARSPD_TYPE: 1, COMPASS_MOTCT: 0 }) };
    expect(setupPageState("compassmot", plane)).toEqual({ kind: "unavailable", why: "copterOnly" });
    expect(setupPageState("tuningInitial", plane)).toEqual({ kind: "unavailable", why: "notForVehicle" });
  });

  it("sends PX4 users to their own page where ArduPilot has one PX4 doesn't", () => {
    const px4: SetupContext = { fw: "px4", cls: "copter", params: P({ BAT1_SOURCE: -1, MNT_MODE_IN: 0, EKF2_RNG_CTRL: 0 }) };
    expect(setupPageState("servos", px4)).toEqual({ kind: "unavailable", why: "ardupilotOnly", goto: "motors" });
    expect(setupPageState("osd", px4)).toEqual({ kind: "unavailable", why: "ardupilotOnly" });
    expect(setupPageState("tuningNotch", px4)).toEqual({ kind: "unavailable", why: "ardupilotOnly" });
    expect(setupPageState("battery", px4)).toEqual({ kind: "off" });
    expect(setupPageState("gimbal", px4)).toEqual({ kind: "ok" });
    // EKF fusion off doesn't mean the sensor is off.
    expect(setupPageState("rangefinder", px4)).toEqual({ kind: "ok" });
    expect(setupPageState("transponder", px4)).toEqual({ kind: "unavailable", why: "notInFirmware" });
  });

  it("dims motor test and ESCs on a helicopter and points at rotor setup", () => {
    const heli: SetupContext = { fw: "ardupilot", cls: "copter", params: P({ H_RSC_MODE: 1, H_SW_TYPE: 0, H_COL_MIN: 1250, H_TAIL_TYPE: 0 }) };
    expect(setupPageState("motors", heli)).toEqual({ kind: "unavailable", why: "notOnHeli", goto: "heliRotor" });
    expect(setupPageState("heliSwash", heli)).toEqual({ kind: "ok" });
    expect(setupPageState("tuningInitial", heli)).toEqual({ kind: "unavailable", why: "notOnHeli" });
  });

  it("opens the WiFi module page only once a module was heard", () => {
    const ctx: SetupContext = { fw: "ardupilot", cls: "copter", params: P({ SERIAL1_PROTOCOL: 2 }) };
    expect(setupPageState("wifi", ctx)).toEqual({ kind: "unavailable", why: "noWifiModule" });
    expect(setupPageState("wifi", { ...ctx, wifiBridge: true })).toEqual({ kind: "ok" });
    expect(setupPageState("wifi", { ...ctx, fw: "px4", wifiBridge: true })).toEqual({ kind: "ok" });
  });
});

describe("plane and QuadPlane pages", () => {
  const P = (o: Record<string, number>) => Object.fromEntries(Object.entries(o).map(([k, value]) => [k, { value }]));
  it("opens the VTOL pages on a QuadPlane, and offers Q_ENABLE on a plain plane", () => {
    const quad = { fw: "ardupilot" as const, cls: "plane" as const, params: P({ Q_ENABLE: 1, QWIK_ENABLE: 0 }) };
    const plain = { fw: "ardupilot" as const, cls: "plane" as const, params: P({ Q_ENABLE: 0 }) };
    for (const page of ["vtol", "loopRate", "firstHover", "quicktune", "rtl"] as const) expect(setupPageState(page, quad)).toEqual({ kind: "ok" });
    expect(setupPageState("firstHover", plain)).toEqual({ kind: "unavailable", why: "quadPlaneOnly", enable: { param: "Q_ENABLE", value: 1, reboot: true } });
    expect(setupPageState("vtol", plain)).toEqual({ kind: "ok" });
    expect(setupPageState("quicktune", { ...quad, params: P({ Q_ENABLE: 1 }) })).toEqual({ kind: "unavailable", why: "notInFirmware" });
    const copterCtx = { fw: "ardupilot" as const, cls: "copter" as const, params: P({ FRAME_CLASS: 1 }) };
    expect(setupPageState("loopRate", copterCtx)).toEqual({ kind: "unavailable", why: "planeOnly" });
    expect(setupPageState("rtl", copterCtx)).toEqual({ kind: "unavailable", why: "planeOnly" });
    expect(setupPageState("rtl", { fw: "px4", cls: "plane", params: P({ SYS_AUTOSTART: 1 }) })).toEqual({ kind: "unavailable", why: "ardupilotOnly" });
  });

  it("opens the pages built for iNav and Betaflight, and explains the rest", () => {
    for (const fw of ["inav", "betaflight"] as const) {
      const ctx = { fw, cls: "copter" as const, params: P({}) };
      expect(setupPageState("modes", ctx)).toEqual({ kind: "ok" });
      expect(setupPageState("serial", ctx)).toEqual({ kind: "ok" });
      expect(setupPageState("radio", ctx)).toEqual({ kind: "ok" });
      expect(setupPageState("tuning", ctx)).toEqual({ kind: "ok" });
      expect(setupPageState("motors", ctx)).toEqual({ kind: "ok" });
      expect(setupPageState("frame", ctx)).toEqual({ kind: "ok" });
      expect(setupPageState("accel", ctx)).toEqual({ kind: "ok" });
      expect(setupPageState("compass", ctx)).toEqual({ kind: "ok" });
      expect(setupPageState("compassmot", ctx)).toEqual({ kind: "unavailable", why: "mspBoard" });
      for (const page of ["servos", "osd"] as const) expect(setupPageState(page, ctx)).toEqual(fw === "inav" ? { kind: "ok" } : { kind: "unavailable", why: "bfUntested" });
    }
  });
});

describe("Vehicle drawer Setup shortcuts", () => {
  const P = (o: Record<string, number>) => Object.fromEntries(Object.entries(o).map(([k, value]) => [k, { value }]));
  const common = ["frame", "modes", "accel", "compass", "radio", "joystick", "motors", "esc", "arming", "tuningInitial", "tuning", "tuningExt", "tuningGraph", "tuningNotch"];

  it("lists the pages every vehicle has before a vehicle is known", () => {
    expect(drawerSetupPages({ fw: null, cls: null, params: {} })).toEqual(common);
  });

  it("gives a helicopter its rotor pages instead of motor test and ESCs", () => {
    const pages = drawerSetupPages({ fw: "ardupilot", cls: "copter", params: P({ H_RSC_MODE: 1, H_SW_TYPE: 0, H_COL_MIN: 1250, H_TAIL_TYPE: 0 }) });
    expect(pages).toEqual(expect.arrayContaining(["heliSwash", "heliRotor", "heliTail", "frame", "radio"]));
    for (const p of ["motors", "esc", "tuningInitial", "vtol", "rtl", "sub"]) expect(pages).not.toContain(p);
  });

  it("keeps motor test on a multicopter and leaves out other vehicles' pages", () => {
    const pages = drawerSetupPages({ fw: "ardupilot", cls: "copter", params: P({ FRAME_CLASS: 1, ATC_RAT_RLL_P: 0.1, MOT_THST_EXPO: 0.65 }) });
    expect(pages).toEqual(common);
  });

  it("adds the QuadPlane pages and the return altitude on a QuadPlane", () => {
    const pages = drawerSetupPages({ fw: "ardupilot", cls: "plane", params: P({ Q_ENABLE: 1, QWIK_ENABLE: 0 }) });
    expect(pages).toEqual(expect.arrayContaining(["vtol", "loopRate", "firstHover", "quicktune", "rtl"]));
    expect(pages).not.toContain("heliRotor");
    // A plain plane gets the VTOL question (where QuadPlane is switched on), not the hover pages.
    const plain = drawerSetupPages({ fw: "ardupilot", cls: "plane", params: P({ Q_ENABLE: 0 }) });
    expect(plain).toContain("vtol");
    expect(plain).not.toContain("firstHover");
    expect(plain).not.toContain("tuningInitial");
  });

  it("gives a sub its button page and a rover nothing that flies", () => {
    expect(drawerSetupPages({ fw: "ardupilot", cls: "sub", params: P({ JS_GAIN_DEFAULT: 0.5, FRAME_CONFIG: 1 }) })).toContain("sub");
    const rover = drawerSetupPages({ fw: "ardupilot", cls: "rover", params: P({ FRAME_CLASS: 1, CRUISE_SPEED: 2 }) });
    for (const p of ["tuningInitial", "vtol", "rtl", "heliRotor", "sub"]) expect(rover).not.toContain(p);
    expect(rover).toContain("motors");
  });
});
