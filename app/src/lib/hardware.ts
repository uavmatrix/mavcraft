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
        return has("BAT1_SOURCE") || has("BAT1_V_DIV");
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
 * Analog power modules with published scale factors. Only modules whose maker
 * (or the ArduPilot wiki) publishes both numbers are listed; anything else is
 * calibrated against a meter below.
 */
export const POWER_MODULES: {
  id: string;
  name: string;
  voltMult: number;
  ampPerVolt: number;
}[] = [
  // Holybro: "all analog power modules except PM08" (docs.holybro.com).
  {
    id: "holybro",
    name: "Holybro PM02 / PM06 / PM07 (analog)",
    voltMult: 18.182,
    ampPerVolt: 36.364,
  },
  // ArduPilot wiki, CUAV HV PM page.
  { id: "cuavhv", name: "CUAV HV PM", voltMult: 18, ampPerVolt: 24 },
];

/** Parameter prefix of battery monitor `n` (1-based): BATT, BATT2 … BATT9. */
export const battPrefix = (n: number) => (n <= 1 ? "BATT" : `BATT${n}`);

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
