// Optional hardware setup: battery monitor, servo outputs, airspeed,
// rangefinder, optical flow, gimbal, DroneCAN and compass-motor calibration. Pure
// helpers here (tested); the pages are in views/setup/hardware/.
//
// Sensor type names are ArduPilot's own parameter values (from the parameter
// metadata of ArduPilot 4.6), kept in English like apFunctions.ts.
import type { Firmware, VehicleClass } from "./core";

type Params = Record<string, { value: number } | undefined>;

// ------------------------------------------------------------------ pages

export const HARDWARE_PAGES = ["serial", "battery", "servos", "airspeed", "rangefinder", "flow", "gimbal", "parachute", "sub", "transponder", "remoteid", "osd", "can", "wifi"] as const;
export type HardwarePage = (typeof HARDWARE_PAGES)[number] | "compassmot";

/**
 * Whether a hardware page applies to this vehicle. The pages show only what the
 * firmware has: a parameter that is missing means the firmware was built
 * without that driver (or it is another vehicle type).
 */
export function hardwarePageApplies(
  page: HardwarePage,
  fw: Firmware | null | undefined,
  cls: VehicleClass | null | undefined,
  p: Params,
  /** A WiFi telemetry module was heard on the vehicle (its own component, not a parameter). */
  wifiBridge = false,
): boolean {
  const has = (n: string) => p[n] !== undefined;
  // Any autopilot: the module answers for itself.
  if (page === "wifi") return wifiBridge;
  if (fw === "px4") {
    switch (page) {
      case "battery":
        // PX4 BATn_, or ACFLY's own Bat_ (its heartbeat says PX4).
        return has("BAT1_SOURCE") || has("BAT1_V_DIV") || has("Bat_VoltMKp");
      case "airspeed":
        return cls === "plane" || has("SENS_DPRES_OFF");
      case "rangefinder":
        return has("EKF2_RNG_CTRL");
      case "flow":
        return has("EKF2_OF_CTRL");
      case "gimbal":
        return has("MNT_MODE_IN");
      case "transponder":
        return has("ADSB_ICAO_ID");
      // Parachutes fire on flight termination (output function 401, or a MAVLink parachute).
      case "parachute":
        return has("COM_PARACHUTE");
      case "remoteid":
        return has("COM_ARM_ODID");
      // PX4 doesn't forward CAN frames over MAVLink; its ports are set per
      // driver (SER_*, *_CONFIG), not with SERIALn parameters.
      case "can":
      case "serial":
        return false;
      // PX4 maps outputs on its Actuators page; it has no compassmot or AP_OSD,
      // and no submarine firmware.
      case "sub":
      case "servos":
      case "osd":
      case "compassmot":
        return false;
    }
  }
  if (fw !== "ardupilot") return false;
  switch (page) {
    case "serial":
      return has("SERIAL0_PROTOCOL") || has("SERIAL1_PROTOCOL");
    case "battery":
      return has("BATT_MONITOR");
    case "servos":
      return has("SERVO1_FUNCTION");
    case "airspeed":
      // Planes always; others only once a sensor is set up.
      return has("ARSPD_TYPE") && (cls === "plane" || (p.ARSPD_TYPE?.value ?? 0) > 0);
    case "rangefinder":
      return has("RNGFND1_TYPE");
    case "flow":
      return has("FLOW_TYPE");
    case "gimbal":
      return has("MNT1_TYPE");
    case "sub":
      // ArduSub's joystick buttons, lights and leak probe.
      return cls === "sub" && has("JS_GAIN_DEFAULT");
    case "transponder":
      return has("ADSB_TYPE");
    case "parachute":
      // Copter and Plane (incl. QuadPlane) builds with AP_Parachute.
      return has("CHUTE_ENABLED");
    case "remoteid":
      // Builds with Open Drone ID (SITL, and boards that enable it).
      return has("DID_ENABLE");
    case "osd":
      // Also when OSD_TYPE is 0: the page offers to switch it on.
      return has("OSD_TYPE");
    case "can":
      // Boards with a CAN port; the page itself turns a port on.
      return has("CAN_P1_DRIVER");
    case "compassmot":
      // ArduCopter only (not Plane, Rover or a QuadPlane's lift motors).
      return cls === "copter" && has("COMPASS_MOTCT");
  }
}

// ---------------------------------------------------------------- battery

/** ArduPilot BATT_MONITOR values worth offering; others still show by number. */
export const BATT_MONITORS: [number, string][] = [
  [0, "Disabled"],
  [3, "Analog Voltage Only"],
  [4, "Analog Voltage and Current"],
  [7, "SMBus-Generic"],
  [8, "DroneCAN-BatteryInfo"],
  [9, "ESC"],
  [10, "Sum Of Selected Monitors"],
  [16, "SMBus-Maxell"],
  [20, "MPPT"],
  [21, "INA2XX"],
  [25, "Synthetic Current and Analog Voltage"],
  [26, "INA239_SPI"],
  [29, "Scripting"],
];

/** Analog monitors: the ones with a voltage divider and current scale to calibrate. */
export const isAnalogMonitor = (v: number | undefined) => v === 3 || v === 4 || v === 25;

/**
 * Battery sensors to pick from, like Mission Planner's "Sensor" list, plus
 * newer modules. Every number is copied from the source named beside it and
 * checked by hardware.test.ts; nothing here is a guess.
 *
 * - Analog modules (`voltMult` + `ampPerVolt`) set MONITOR 4 and the two
 *   scales; with PX4 the same numbers go to BATn_V_DIV / BATn_A_PER_V (same
 *   meaning: volts at the pin × factor).
 * - Digital modules set only the monitor type (and `extra` params).
 *
 * MP = Mission Planner GCSViews/ConfigurationView/ConfigBatteryMonitoring.cs
 * (github.com/ArduPilot/MissionPlanner, master Dec 2026). MP works the
 * AttoPilot and 3DR numbers out in C# floats and writes them as .NET
 * Framework float.ToString() (7 digits): the values below are the strings it
 * writes, and its own "which sensor is this" check compares against them
 * (ConfigBatteryMonitoring.cs lines 64-99). `mpIndex` is the entry's place in
 * MP's list.
 */
export interface BattSensor {
  id: string;
  name: string;
  /** Where the numbers come from. */
  source: string;
  /** Mission Planner's sensor index (0 = Other), when MP lists it. */
  mpIndex?: number;
  /** BATTn_MONITOR to set. Analog presets use 4 (voltage and current). */
  monitor: number;
  voltMult?: number;
  ampPerVolt?: number;
  /** BATTn_AMP_OFFSET, V; only when the maker publishes one. */
  ampOffset?: number;
  /** More parameters to set, without the BATTn_ prefix. */
  extra?: Record<string, number>;
  /** The spec MP derives its numbers from: full scale and sensor sensitivity. */
  mpFormula?: { maxVolt: number; mvPerVolt: number; maxAmps: number; mvPerAmp: number };
}

export const BATT_SENSORS: BattSensor[] = [
  // MP index 1-4: worked out from the sensor's spec (lines 370-423).
  {
    id: "atto45",
    name: "AttoPilot 45A",
    source: "MP",
    mpIndex: 1,
    monitor: 4,
    voltMult: 4.127115,
    ampPerVolt: 13.6612,
    mpFormula: { maxVolt: 13.6, mvPerVolt: 242.3, maxAmps: 44.7, mvPerAmp: 73.2 },
  },
  {
    id: "atto90",
    name: "AttoPilot 90A",
    source: "MP",
    mpIndex: 2,
    monitor: 4,
    voltMult: 15.70105,
    ampPerVolt: 27.3224,
    mpFormula: { maxVolt: 50, mvPerVolt: 63.69, maxAmps: 89.4, mvPerAmp: 36.6 },
  },
  {
    id: "atto180",
    name: "AttoPilot 180A",
    source: "MP",
    mpIndex: 3,
    monitor: 4,
    voltMult: 15.70105,
    ampPerVolt: 54.64481,
    mpFormula: { maxVolt: 50, mvPerVolt: 63.69, maxAmps: 178.8, mvPerAmp: 18.3 },
  },
  {
    id: "3dr",
    name: "3DR Power Module",
    source: "MP",
    mpIndex: 4,
    monitor: 4,
    voltMult: 10.10101,
    ampPerVolt: 18.0018,
    mpFormula: { maxVolt: 50, mvPerVolt: 99, maxAmps: 90, mvPerAmp: 55.55 },
  },
  // MP index 5-9: fixed numbers (lines 424-448).
  { id: "3dr4in1", name: "3DR 4 in 1 ESC", source: "MP", mpIndex: 5, monitor: 4, voltMult: 12.02, ampPerVolt: 17 },
  { id: "3drhv", name: "3DR HV Power Module APM", source: "MP", mpIndex: 6, monitor: 4, voltMult: 12.02, ampPerVolt: 24 },
  { id: "cubehv", name: "Cube HV Power Module", source: "MP", mpIndex: 7, monitor: 4, voltMult: 12.02, ampPerVolt: 39.877 },
  // Also the ArduPilot wiki, common-hv-pm.rst: BATT_VOLT_MULT 18, BATT_AMP_PERVLT 24.
  { id: "cuavhv", name: "CUAV HV PM", source: "MP, ArduPilot wiki common-hv-pm", mpIndex: 8, monitor: 4, voltMult: 18, ampPerVolt: 24 },
  // Holybro: same scale on all their analog modules (PM02, PM06, PM07).
  {
    id: "holybro",
    name: "Holybro Power Module (PM02 / PM06 / PM07, analog)",
    source: "MP",
    mpIndex: 9,
    monitor: 4,
    voltMult: 18.182,
    ampPerVolt: 36.364,
  },
  // Newer than MP's list. ArduPilot wiki common-smartap-pdb.rst.
  {
    id: "smartap",
    name: "SmartAP PDB",
    source: "ArduPilot wiki common-smartap-pdb",
    monitor: 4,
    voltMult: 18.4615,
    ampPerVolt: 37.23,
    ampOffset: 0.63,
  },
  // Digital (I2C) modules. ArduPilot wiki common-ark-power-modules.rst:
  // BATTx_MONITOR = INA2XX (21), BATTx_SHUNT = 0.0001.
  { id: "arkpab", name: "ARK 12S PAB Power Module (I2C)", source: "ArduPilot wiki common-ark-power-modules", monitor: 21, extra: { SHUNT: 0.0001 } },
  // DroneCAN power modules and smart batteries report on their own:
  // BATTx_MONITOR = 8 (wiki common-can-pmu.rst, common-csky-gan-pmu.rst).
  // The CAN port must be on (CAN_Pn_DRIVER), see Setup > CAN.
  { id: "dronecan", name: "DroneCAN power module / smart battery (CUAV CAN PMU, CSKY, Holybro PM08-CAN, Matek CAN-L4-BM)", source: "ArduPilot wiki common-can-pmu", monitor: 8 },
];

/** Analog sensors only (they have scales to set). */
export const analogSensors = () => BATT_SENSORS.filter((s) => s.voltMult !== undefined);

/** Two scale factors match after the float32 round trip through the vehicle. */
const sameScale = (a: number | undefined, b: number | undefined) => a !== undefined && b !== undefined && Math.abs(a - b) <= Math.max(1e-6, Math.abs(b) * 2e-6);

/**
 * The analog sensor whose scales the monitor has now, or undefined (Other).
 * `ampPerVolt` undefined = voltage only (MONITOR 3): matches on the divider.
 */
export function matchSensor(voltMult: number | undefined, ampPerVolt: number | undefined): BattSensor | undefined {
  return analogSensors().find((s) => sameScale(voltMult, s.voltMult) && (ampPerVolt === undefined || sameScale(ampPerVolt, s.ampPerVolt)));
}

/**
 * The parameters a sensor preset writes for monitor `pre` (BATT, BATT2 …).
 * An analog preset always writes the offset too (0 when the maker gives
 * none), so switching away from one with an offset doesn't leave it behind.
 */
export function sensorWrites(s: BattSensor, pre: string, voltageOnly = false): [string, number][] {
  const out: [string, number][] = [[`${pre}_MONITOR`, voltageOnly && s.voltMult !== undefined ? 3 : s.monitor]];
  if (s.voltMult !== undefined) out.push([`${pre}_VOLT_MULT`, s.voltMult]);
  if (s.ampPerVolt !== undefined && !voltageOnly) {
    out.push([`${pre}_AMP_PERVLT`, s.ampPerVolt]);
    out.push([`${pre}_AMP_OFFSET`, s.ampOffset ?? 0]);
  }
  for (const [k, v] of Object.entries(s.extra ?? {})) out.push([`${pre}_${k}`, v]);
  return out;
}

/**
 * Split a preset's writes into what can be written now and what must wait:
 * ArduPilot only creates a monitor's type-specific parameters (scales, pins,
 * SHUNT) at boot once MONITOR is set, so for a monitor that is off or of
 * another type those come after a reboot.
 */
export function splitWrites(writes: [string, number][], has: (name: string) => boolean): { now: [string, number][]; later: [string, number][] } {
  const now: [string, number][] = [];
  const later: [string, number][] = [];
  for (const w of writes) (w[0].endsWith("_MONITOR") || has(w[0]) ? now : later).push(w);
  return { now, later };
}

/**
 * Mission Planner's "HW Ver" list: the analog pins of a board's power
 * connector (MP ConfigBatteryMonitoring.cs CMB_apmversion_SelectedIndexChanged,
 * lines 493-567; labels from ConfigBatteryMonitoring.resx). Index = MP's.
 * ArduPilot firmware already defaults the pins for the board it was built
 * for, so this is only needed when they were changed or for a 2nd port.
 */
export const BATT_BOARDS: { mpIndex: number; name: string; voltPin: number; currPin: number }[] = [
  { mpIndex: 0, name: "CUAV V5 / Pixhawk4 or APM1", voltPin: 0, currPin: 1 },
  { mpIndex: 1, name: "APM2 - 2.5 non 3DR", voltPin: 1, currPin: 2 },
  { mpIndex: 2, name: "APM2.5+ / ZealotF427 - 3DR Power Module", voltPin: 13, currPin: 12 },
  { mpIndex: 3, name: "PX4", voltPin: 100, currPin: 101 },
  { mpIndex: 4, name: "The Cube or Pixhawk", voltPin: 2, currPin: 3 },
  { mpIndex: 5, name: "VR Brain 4.5 - 5", voltPin: 10, currPin: 11 },
  { mpIndex: 6, name: "VR Micro Brain 5", voltPin: 10, currPin: -1 },
  { mpIndex: 7, name: "VR Brain 4", voltPin: 6, currPin: 7 },
  { mpIndex: 8, name: "Cube Orange", voltPin: 14, currPin: 15 },
  { mpIndex: 9, name: "Durandal / ZealotH743", voltPin: 16, currPin: 17 },
  { mpIndex: 10, name: "Pixhawk 6C / Pix32 v6", voltPin: 8, currPin: 4 },
];

/** The board whose pins the monitor uses now (first match), or undefined. */
export const matchBoard = (voltPin: number | undefined, currPin: number | undefined) =>
  BATT_BOARDS.find((b) => b.voltPin === voltPin && (currPin === undefined || b.currPin === currPin));

/**
 * Monitors ArduPilot can have: BATT, BATT2 … BATT9, then BATTA … BATTG
 * (AP_BattMonitor.cpp; 9 instances in 4.6, 16 from 4.7). The page lists the
 * ones whose parameters the vehicle sends.
 */
export const BATT_MAX = 16;

/** Parameter prefix of battery monitor `n` (1-based): BATT, BATT2 … BATT9, BATTA … BATTG. */
export const battPrefix = (n: number) => (n <= 1 ? "BATT" : n <= 9 ? `BATT${n}` : `BATT${String.fromCharCode(55 + n)}`);

/** Monitor numbers (1-based) the firmware has parameters for. */
export function battInstances(p: Params): number[] {
  const out: number[] = [];
  for (let n = 1; n <= BATT_MAX; n++) if (p[`${battPrefix(n)}_MONITOR`] !== undefined) out.push(n);
  return out;
}

/** Monitors in use (MONITOR > 0), always with monitor 1 first. */
export function battInUse(p: Params): number[] {
  return battInstances(p).filter((n) => n === 1 || (p[`${battPrefix(n)}_MONITOR`]?.value ?? 0) > 0);
}

/** PX4 battery instances (BAT1_ … BAT3_) the firmware has. */
export function px4BatInstances(p: Params): number[] {
  return [1, 2, 3].filter((n) => p[`BAT${n}_SOURCE`] !== undefined || p[`BAT${n}_V_DIV`] !== undefined);
}

/**
 * A new current offset that makes the monitor read 0 A with nothing drawing
 * current. ArduPilot (AP_BattMonitor_Analog) and PX4 both work out
 * current = (pin volts − offset) × amps-per-volt, so a reading of `reported`
 * amps at no load means the offset is `reported / ampPerVolt` too low.
 * Refuses without a scale, or when the correction is too big to be an offset.
 */
export function zeroOffset(oldOffset: number | undefined, ampPerVolt: number | undefined, reported: number): ScaleCheck {
  if (oldOffset === undefined || ampPerVolt === undefined || !isFinite(ampPerVolt) || ampPerVolt <= 0) return { ok: false, why: "badInput" };
  if (!isFinite(reported)) return { ok: false, why: "noReading" };
  const step = reported / ampPerVolt;
  // A correction over 0.5 V is a wrong pin or a load, not an offset (the
  // offset itself may be larger: SmartAP's is 0.63 V).
  if (Math.abs(step) > 0.5) return { ok: false, why: "tooFar" };
  return { ok: true, value: +(oldOffset + step).toPrecision(6) };
}

/**
 * ACFLY's charge curve: Bat_VoltP0 … P10 are the pack voltages, relative to
 * Bat_STVoltage, at 0, 10 … 100 % (ctrl_Main.cpp get_MainBatteryRMPercent).
 * They must rise, or the percentage divides by zero / runs backwards.
 */
export function acflyCurveError(points: (number | undefined)[]): number | null {
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1];
    const b = points[i];
    if (a !== undefined && b !== undefined && !(b > a)) return i;
  }
  return null;
}

/** ACFLY's charge left, %, for a pack voltage (same maths as the firmware). */
export function acflyPercent(volt: number, st: number, points: number[]): number {
  if (points.length !== 11) return NaN;
  if (volt > st + points[10]) return 100;
  for (let i = 10; i >= 1; i--) {
    const p1 = st + points[i - 1];
    if (volt > p1) {
      const p2 = st + points[i];
      return (i - 1) * 10 + (10 * (volt - p1)) / (p2 - p1);
    }
  }
  return 0;
}

export type ScaleCheck = { ok: true; value: number } | { ok: false; why: "noReading" | "badInput" | "tooFar" };

/**
 * A new scale factor from a reading the vehicle reports and the same quantity
 * measured with a meter. Both voltage (VOLT_MULT, PX4 V_DIV) and current
 * (AMP_PERVLT, PX4 A_PER_V) scale linearly with their factor, so the new
 * factor is old × measured / reported. Refuses when the vehicle reads
 * (almost) nothing, and when the change would be more than 2×: that is a
 * wrong pin or sensor type, not a calibration.
 */
export function rescale(old: number | undefined, reported: number, measured: number, minReading: number): ScaleCheck {
  if (!isFinite(measured) || measured <= 0 || old === undefined || !isFinite(old) || old <= 0) return { ok: false, why: "badInput" };
  if (!isFinite(reported) || reported < minReading) return { ok: false, why: "noReading" };
  const ratio = measured / reported;
  if (ratio > 2 || ratio < 0.5) return { ok: false, why: "tooFar" };
  return { ok: true, value: +(old * ratio).toPrecision(6) };
}

// ----------------------------------------------------------------- servos

/** Output channels the vehicle has (SERVOn_FUNCTION present), 1-based. */
export function servoChannels(p: Params): number[] {
  const out: number[] = [];
  for (let n = 1; n <= 32; n++) if (p[`SERVO${n}_FUNCTION`] !== undefined) out.push(n);
  return out;
}

/** Outputs (1-based) whose SERVOn_FUNCTION is `fn`. */
export function outputsWith(p: Params, fn: number): number[] {
  return servoChannels(p).filter((n) => p[`SERVO${n}_FUNCTION`]?.value === fn);
}

/** Position of `v` µs on a bar from `lo` to `hi`, 0..100. */
export function barPct(v: number, lo = 800, hi = 2200): number {
  if (!isFinite(v) || hi <= lo) return 0;
  return Math.max(0, Math.min(100, ((v - lo) / (hi - lo)) * 100));
}

/** Why min/trim/max can't be written as given, or null when they can. */
export function servoRangeError(min: number, trim: number, max: number): "order" | "range" | null {
  if (![min, trim, max].every((v) => Number.isInteger(v) && v >= 500 && v <= 2500)) return "range";
  if (!(min < max && trim >= min && trim <= max)) return "order";
  return null;
}

// --------------------------------------------------------------- sensors

export const AIRSPEED_TYPES: [number, string][] = [
  [0, "None"],
  [1, "I2C-MS4525D0"],
  [2, "Analog"],
  [3, "I2C-MS5525"],
  [4, "I2C-MS5525 (0x76)"],
  [5, "I2C-MS5525 (0x77)"],
  [6, "I2C-SDP3X"],
  [7, "I2C-DLVR-5in"],
  [8, "DroneCAN"],
  [9, "I2C-DLVR-10in"],
  [10, "I2C-DLVR-20in"],
  [11, "I2C-DLVR-30in"],
  [12, "I2C-DLVR-60in"],
  [13, "NMEA water speed"],
  [14, "MSP"],
  [15, "ASP5033"],
  [16, "ExternalAHRS"],
  [100, "SITL"],
];

export const RANGEFINDER_TYPES: [number, string][] = [
  [0, "None"],
  [1, "Analog"],
  [2, "MaxbotixI2C"],
  [3, "LidarLite-I2C"],
  [5, "PWM"],
  [7, "LightWareI2C"],
  [8, "LightWareSerial"],
  [10, "MAVLink"],
  [11, "USD1_Serial"],
  [12, "LeddarOne"],
  [13, "MaxbotixSerial"],
  [14, "TeraRangerI2C"],
  [15, "LidarLiteV3-I2C"],
  [16, "VL53L0X or VL53L1X"],
  [17, "NMEA"],
  [18, "WASP-LRF"],
  [19, "BenewakeTF02"],
  [20, "Benewake-Serial"],
  [21, "LidarLightV3HP"],
  [22, "PWM"],
  [23, "BlueRoboticsPing"],
  [24, "DroneCAN"],
  [25, "BenewakeTFminiPlus-I2C"],
  [26, "LanbaoPSK-CM8JL65-CC5"],
  [27, "BenewakeTF03"],
  [28, "VL53L1X-ShortRange"],
  [29, "LeddarVu8-Serial"],
  [30, "HC-SR04"],
  [31, "GYUS42v2"],
  [32, "MSP"],
  [33, "USD1_CAN"],
  [34, "Benewake_CAN"],
  [35, "TeraRangerSerial"],
  [36, "Lua_Scripting"],
  [37, "NoopLoop_TOFSense"],
  [38, "NoopLoop_TOFSense_CAN"],
  [39, "NRA24_CAN"],
  [40, "NoopLoop_TOFSenseF_I2C"],
  [41, "JRE_Serial"],
  [42, "Ainstein_LR_D1"],
  [43, "RDS02UF"],
  [44, "HexsoonRadar"],
  [100, "SITL"],
];

/** RNGFNDn_ORIENT values (MAV_SENSOR_ORIENTATION) offered; i18n keys under hardware.orient. */
export const RANGEFINDER_ORIENTS = [25, 0, 1, 2, 3, 4, 5, 6, 7, 24] as const;

/** Rangefinder types read from an analog pin (need PIN, SCALING, OFFSET). */
export const isAnalogRangefinder = (v: number | undefined) => v === 1;
/** Types on I2C that take an address. */
export const I2C_RANGEFINDERS = new Set([2, 3, 7, 14, 15, 16, 21, 25, 28, 31, 40]);

export const FLOW_TYPES: [number, string][] = [
  [0, "None"],
  [1, "PX4Flow"],
  [2, "Pixart"],
  [3, "Bebop"],
  [4, "CXOF"],
  [5, "MAVLink"],
  [6, "DroneCAN"],
  [7, "MSP"],
  [8, "UPFLOW"],
];

export const MOUNT_TYPES: [number, string][] = [
  [0, "None"],
  [1, "Servo"],
  [2, "3DR Solo"],
  [3, "Alexmos Serial"],
  [4, "SToRM32 MAVLink"],
  [5, "SToRM32 Serial"],
  [6, "Gremsy"],
  [7, "BrushlessPWM"],
  [8, "Siyi"],
  [9, "Scripting"],
  [10, "Xacti"],
  [11, "Viewpro"],
  [12, "Topotek"],
  [13, "CADDX"],
];

/** Mount types driven by autopilot outputs (SERVOn_FUNCTION 6/7/8). */
export const isPwmMount = (v: number | undefined) => v === 1 || v === 7;

/** Mount 1 axes: output function (SERVOn_FUNCTION) and RC input option (RCn_OPTION). */
export const MOUNT_AXES = [
  { axis: "roll", servoFn: 8, rcOption: 212 },
  { axis: "pitch", servoFn: 7, rcOption: 213 },
  { axis: "yaw", servoFn: 6, rcOption: 214 },
] as const;

/** The first numbered parameter `<prefix>n<suffix>` whose value is `v`, or 0. */
export function channelWith(p: Params, prefix: string, suffix: string, v: number, max = 32): number {
  for (let n = 1; n <= max; n++) if (p[`${prefix}${n}${suffix}`]?.value === v) return n;
  return 0;
}

/**
 * The writes that move value `v` to channel `to` (0 = none): every other
 * channel holding it is cleared to 0 first, so one function has one channel.
 */
export function moveAssignment(p: Params, prefix: string, suffix: string, v: number, to: number, max = 32): [string, number][] {
  const out: [string, number][] = [];
  for (let n = 1; n <= max; n++) {
    const name = `${prefix}${n}${suffix}`;
    if (n !== to && p[name]?.value === v) out.push([name, 0]);
  }
  if (to > 0 && p[`${prefix}${to}${suffix}`] !== undefined && p[`${prefix}${to}${suffix}`]!.value !== v) out.push([`${prefix}${to}${suffix}`, v]);
  return out;
}

// ----------------------------------------------------------- optical flow

export interface FlowSample {
  /** Flow sensor rate about one axis, rad/s (OPTICAL_FLOW.flow_rate_x/y). */
  flow: number;
  /** The sensor's body rate about the same axis, rad/s (flow_rate − flow_comp_m). */
  body: number;
}

export interface FlowFit {
  /** Flow rate ÷ body rate (1 = calibrated). */
  ratio: number;
  /** Correlation between the two, 0..1; low means noisy or not rotated enough. */
  r: number;
  n: number;
}

/** Rotation slower than this (rad/s) says nothing about the scale. */
const MIN_BODY_RATE = 0.2;

/**
 * Least-squares fit of flow rate against body rate through the origin, using
 * only samples where the vehicle was really rotating. A negative ratio means
 * the sensor's yaw orientation is wrong, not its scale. Null until there are
 * enough samples.
 */
export function fitFlow(samples: FlowSample[], minSamples = 20): FlowFit | null {
  const use = samples.filter((s) => isFinite(s.flow) && isFinite(s.body) && Math.abs(s.body) >= MIN_BODY_RATE);
  if (use.length < minSamples) return null;
  let fb = 0;
  let bb = 0;
  let ff = 0;
  for (const s of use) {
    fb += s.flow * s.body;
    bb += s.body * s.body;
    ff += s.flow * s.flow;
  }
  if (bb === 0 || ff === 0) return null;
  return {
    ratio: fb / bb,
    r: Math.abs(fb) / Math.sqrt(bb * ff),
    n: use.length,
  };
}

/**
 * The new FLOW_FxSCALER for a measured ratio. ArduPilot multiplies the raw
 * flow by (1 + scaler / 1000), so the scale factor divides by the ratio. Null
 * when the result is outside the parameter's ±800 range.
 */
export function flowScaler(old: number, ratio: number): number | null {
  if (!(ratio > 0) || !isFinite(old)) return null;
  const next = Math.round((1000 + old) / ratio - 1000);
  return next >= -800 && next <= 800 ? next : null;
}

// ------------------------------------------------------------- compassmot

/**
 * ArduPilot's guidance for compass-motor interference: up to 30 % is fine,
 * 31–60 % is a grey zone, above 60 % move the compass away from power wiring.
 */
export function interferenceGrade(pct: number): "good" | "ok" | "poor" {
  if (pct <= 30) return "good";
  if (pct <= 60) return "ok";
  return "poor";
}

export type CompassMotResult = "ok" | "failed" | null;

/** The outcome from ArduCopter's status text at the end, or null for any other text. */
export function compassMotOutcome(text: string): CompassMotResult {
  if (/^Calibration successful/i.test(text)) return "ok";
  if (/^Failed$/i.test(text.trim())) return "failed";
  return null;
}

// ------------------------------------------------------------ transponder

/** ArduPilot ADSB_TYPE: the ADS-B driver. */
export const ADSB_TYPES: [number, string][] = [
  [0, "Disabled"],
  [1, "uAvionix-MAVLink (ping)"],
  [2, "Sagetech"],
  [3, "uAvionix-UCP"],
  [4, "Sagetech MX Series"],
];

/** ADSB_EMIT_TYPE values (ADSB_EMITTER_TYPE); names are translated by value. */
export const EMITTER_TYPES: [number][] = [[0], [1], [2], [3], [4], [5], [6], [7], [9], [10], [11], [12], [14], [15], [17], [18], [19]];

/** ADSB_LEN_WIDTH: aircraft length and width class, metres (DO-282B table 2-35). */
export const LEN_WIDTHS: [number, string][] = [
  [0, ""],
  [1, "L ≤ 15 m, W ≤ 23 m"],
  [2, "L ≤ 25 m, W ≤ 28.5 m"],
  [3, "L ≤ 25 m, W ≤ 34 m"],
  [4, "L ≤ 35 m, W ≤ 33 m"],
  [5, "L ≤ 35 m, W ≤ 38 m"],
  [6, "L ≤ 45 m, W ≤ 39.5 m"],
  [7, "L ≤ 45 m, W ≤ 45 m"],
  [8, "L ≤ 55 m, W ≤ 45 m"],
  [9, "L ≤ 55 m, W ≤ 52 m"],
  [10, "L ≤ 65 m, W ≤ 59.5 m"],
  [11, "L ≤ 65 m, W ≤ 67 m"],
  [12, "L ≤ 75 m, W ≤ 72.5 m"],
  [13, "L ≤ 75 m, W ≤ 80 m"],
  [14, "L ≤ 85 m, W ≤ 80 m"],
  [15, "L ≤ 85 m, W ≤ 90 m"],
];

/** ADSB_OFFSET_LAT: GPS antenna offset from the centre line, metres (1-3 left, 4 centre, 5-7 right). */
export const OFFSET_LATS: [number, number][] = [
  [0, 0],
  [1, 2],
  [2, 4],
  [3, 6],
  [4, 0],
  [5, 2],
  [6, 4],
  [7, 6],
];
