// Whether each Setup page can be used on the connected vehicle, and if not,
// why. Every page is always listed (so people know the feature exists); this
// decides how it looks in the list and what opens: the page itself, or an
// explainer that says what the page is for and what it needs.
import type { Firmware, VehicleClass } from "./core";
import { BATT_MAX, battPrefix, HARDWARE_PAGES, hardwarePageApplies, type HardwarePage } from "./hardware";
import { HELI_PAGES, heliFrame, heliPageApplies, type HeliPage } from "./heli";
import { tunePrefix } from "./initialTune";
import { SETUP_PAGES, VTOL_PAGES, type SetupPage } from "./setupPages";

type Params = Record<string, { value: number } | undefined>;

/** Why a page can't be used here. Each has a short list hint and a longer explanation. */
export type Unavailable =
  /** ArduPilot has it, PX4 doesn't. */
  | "ardupilotOnly"
  /** Traditional helicopters only (ArduCopter heli firmware). */
  | "heliOnly"
  /** Helicopter firmware has no such thing (motor test, ESC calibration). */
  | "notOnHeli"
  /** ArduCopter only. */
  | "copterOnly"
  /** ArduSub only. */
  | "subOnly"
  /** ArduPlane only. */
  | "planeOnly"
  /** ArduPlane with VTOL lift motors (Q_ENABLE on). */
  | "quadPlaneOnly"
  /** The board has no CAN port. */
  | "noCanPort"
  /** No WiFi telemetry module (ESP8266/ESP32) was heard on the vehicle. */
  | "noWifiModule"
  /** The firmware was built without this driver. */
  | "notInFirmware"
  /** Anything else that doesn't apply to this kind of vehicle. */
  | "notForVehicle"
  /** An INAV or Betaflight board (over MSP): these pages set up ArduPilot and PX4. */
  | "mspBoard"
  /** A page MavCraft sets up on INAV only: Betaflight's SITL is built without it, so it couldn't be tested. */
  | "bfUntested";

/** One parameter write that switches a feature on, offered on the explainer. */
export interface EnableStep {
  param: string;
  value: number;
  /** The autopilot needs a reboot before the page's parameters appear. */
  reboot: boolean;
}

export type PageState =
  | { kind: "ok" }
  /** Usable, but the hardware is switched off; the page itself turns it on. */
  | { kind: "off" }
  /** No vehicle (or its parameters haven't loaded yet). */
  | { kind: "noVehicle" }
  | { kind: "unavailable"; why: Unavailable; enable?: EnableStep; goto?: SetupPage };

export interface SetupContext {
  fw: Firmware | null | undefined;
  cls: VehicleClass | null | undefined;
  params: Params;
  /** A WiFi telemetry module was heard on the vehicle (its own component). */
  wifiBridge?: boolean;
}

const isHardware = (p: SetupPage): p is HardwarePage => p === "compassmot" || (HARDWARE_PAGES as readonly string[]).includes(p);
const isHeli = (p: SetupPage): p is HeliPage => (HELI_PAGES as readonly string[]).includes(p);

/** Pages that work without a vehicle: they set up something on the ground station. */
const GROUND_PAGES: SetupPage[] = ["joystick", "rtk", "tracker"];

/**
 * The parameter that says whether a hardware page's device is switched on, and
 * the value that means off. Only drivers with a plain "none/disabled" value.
 */
const OFF: Partial<Record<Firmware, Partial<Record<HardwarePage, [string, number][]>>>> = {
  ardupilot: {
    // Off only when every battery monitor the vehicle has is off.
    battery: Array.from({ length: BATT_MAX }, (_, i): [string, number] => [`${battPrefix(i + 1)}_MONITOR`, 0]),
    airspeed: [["ARSPD_TYPE", 0]],
    rangefinder: [1, 2, 3, 4, 5, 6, 7, 8, 9].map((n): [string, number] => [`RNGFND${n}_TYPE`, 0]),
    flow: [["FLOW_TYPE", 0]],
    gimbal: [["MNT1_TYPE", 0]],
    parachute: [["CHUTE_ENABLED", 0]],
    transponder: [["ADSB_TYPE", 0]],
    remoteid: [["DID_ENABLE", 0]],
    osd: [["OSD_TYPE", 0]],
    // Off only when no CAN port has a driver.
    can: [
      ["CAN_P1_DRIVER", 0],
      ["CAN_P2_DRIVER", 0],
    ],
  },
  px4: {
    battery: [
      ["BAT1_SOURCE", -1],
      ["BAT2_SOURCE", -1],
      ["BAT3_SOURCE", -1],
    ],
    gimbal: [["MNT_MODE_IN", -1]],
    // PX4's rangefinder and flow switches (EKF2_RNG_CTRL, EKF2_OF_CTRL) say
    // whether the EKF uses the sensor, not whether its driver runs: no Off.
  },
};

/** True when every listed switch the vehicle has is at its off value. */
function switchedOff(page: HardwarePage, fw: Firmware | null | undefined, p: Params): boolean {
  const list = fw ? OFF[fw]?.[page] : undefined;
  if (!list) return false;
  const present = list.filter(([n]) => p[n] !== undefined);
  return present.length > 0 && present.every(([n, off]) => p[n]!.value === off);
}

/** Setup pages built for iNav and Betaflight boards (over MSP). */
export const MSP_PAGES: SetupPage[] = ["frame", "modes", "accel", "compass", "serial", "radio", "tuning", "motors", "servos", "osd"];
/** MSP pages for INAV boards only. */
const INAV_ONLY: SetupPage[] = ["servos", "osd"];

/** What a Setup page is on this vehicle. */
export function setupPageState(page: SetupPage, { fw, cls, params, wifiBridge = false }: SetupContext): PageState {
  if (GROUND_PAGES.includes(page)) return { kind: "ok" };
  if (fw === "betaflight" && INAV_ONLY.includes(page)) return { kind: "unavailable", why: "bfUntested" };
  if (fw === "inav" || fw === "betaflight") return MSP_PAGES.includes(page) ? { kind: "ok" } : { kind: "unavailable", why: "mspBoard" };
  // The notch page reads ArduPilot logs, with or without a vehicle.
  if (page === "tuningNotch") return fw === "px4" ? { kind: "unavailable", why: "ardupilotOnly" } : { kind: "ok" };
  // After a disconnect the parameters stay cached but the telemetry (and firmware) goes.
  if (!fw || Object.keys(params).length === 0) return { kind: "noVehicle" };
  const heli = heliFrame(fw, params);

  if (isHeli(page)) {
    if (!heli) return { kind: "unavailable", why: "heliOnly" };
    return heliPageApplies(page, fw, params) ? { kind: "ok" } : { kind: "unavailable", why: "notForVehicle" };
  }
  // Heli firmware has no motor test or ESC calibration ("Disabled on heli").
  if (heli && (page === "motors" || page === "esc")) return { kind: "unavailable", why: "notOnHeli", goto: "heliRotor" };
  if (page === "tuningInitial") {
    if (tunePrefix(params, fw)) return { kind: "ok" };
    return { kind: "unavailable", why: fw === "px4" ? "ardupilotOnly" : heli ? "notOnHeli" : "notForVehicle" };
  }
  if (page === "vtol" || page === "rtl") return fw === "ardupilot" && cls === "plane" ? { kind: "ok" } : { kind: "unavailable", why: fw === "px4" ? "ardupilotOnly" : "planeOnly" };
  if ((VTOL_PAGES as readonly string[]).includes(page)) {
    if (fw !== "ardupilot") return { kind: "unavailable", why: "ardupilotOnly" };
    if (cls !== "plane") return { kind: "unavailable", why: "planeOnly" };
    // Q_ENABLE hides every other Q_ parameter until it is on and the autopilot restarts.
    if (!((params.Q_ENABLE?.value ?? 0) > 0)) return { kind: "unavailable", why: "quadPlaneOnly", ...(params.Q_ENABLE !== undefined ? { enable: { param: "Q_ENABLE", value: 1, reboot: true } } : {}) };
    // Some small boards are built without the built-in Quicktune.
    if (page === "quicktune" && params.QWIK_ENABLE === undefined) return { kind: "unavailable", why: "notInFirmware" };
    return { kind: "ok" };
  }
  if (!isHardware(page)) return { kind: "ok" };

  // Airspeed on a copter or rover: the sensor is optional, the page turns it on.
  const applies = hardwarePageApplies(page, fw, cls, params, wifiBridge) || (page === "airspeed" && fw === "ardupilot" && params.ARSPD_TYPE !== undefined);
  if (applies) return switchedOff(page, fw, params) ? { kind: "off" } : { kind: "ok" };
  const why = whyNot(page, fw, cls, params);
  const goto = setupPageGoto(page, fw);
  return goto ? { kind: "unavailable", why, goto } : { kind: "unavailable", why };
}

function whyNot(page: HardwarePage, fw: Firmware | null | undefined, cls: VehicleClass | null | undefined, p: Params): Unavailable {
  if (page === "wifi") return "noWifiModule";
  if (page === "sub" && cls !== "sub") return "subOnly";
  // AP_Parachute is in ArduCopter and ArduPlane only.
  if (page === "parachute" && fw === "ardupilot" && cls !== "copter" && cls !== "plane") return "notForVehicle";
  if (page === "compassmot" && (fw !== "ardupilot" || cls !== "copter")) return fw === "px4" ? "ardupilotOnly" : "copterOnly";
  if (fw === "px4") {
    if (page === "serial" || page === "can" || page === "servos" || page === "osd") return "ardupilotOnly";
    return "notInFirmware";
  }
  if (fw !== "ardupilot") return "notForVehicle";
  if (page === "can" && p.CAN_P1_DRIVER === undefined) return "noCanPort";
  return "notInFirmware";
}

/** PX4 maps outputs on its Actuators page (the Motors page id). */
export function setupPageGoto(page: SetupPage, fw: Firmware | null | undefined): SetupPage | undefined {
  if (fw === "px4" && page === "servos") return "motors";
  return undefined;
}

/** Usable: the page itself opens. */
export const pageUsable = (s: PageState) => s.kind === "ok" || s.kind === "off";

/** Pages every vehicle has: the Vehicle drawer's shortcuts before a vehicle is known. Failsafe sits in its own drawer. */
const COMMON_DRAWER_PAGES = SETUP_PAGES.filter((p) => !isHardware(p) && !isHeli(p) && !(VTOL_PAGES as readonly string[]).includes(p) && !["failsafe", "rtl", "rtk", "tracker"].includes(p));
/** Pages only some vehicles have that still belong among the shortcuts: helicopter rotor setup, QuadPlane, the plane's return altitude, the sub's buttons. */
const VEHICLE_DRAWER_PAGES: SetupPage[] = [...HELI_PAGES, ...VTOL_PAGES, "rtl", "sub"];

/**
 * The Setup shortcuts in the Vehicle drawer, by the same rules as the Setup
 * page list: the vehicle's own pages (swashplate, rotor and tail on a heli;
 * QuadPlane pages on a plane) join, and pages it can't use (motor test and
 * ESCs on a heli, Initial tune on a rover) drop out. Without a vehicle: the
 * pages every vehicle has.
 */
export function drawerSetupPages(ctx: SetupContext): SetupPage[] {
  const pages = SETUP_PAGES.filter((p) => COMMON_DRAWER_PAGES.includes(p) || VEHICLE_DRAWER_PAGES.includes(p));
  const known = !!ctx.fw && Object.keys(ctx.params).length > 0;
  if (!known) return pages.filter((p) => COMMON_DRAWER_PAGES.includes(p));
  return pages.filter((p) => setupPageState(p, ctx).kind !== "unavailable");
}
