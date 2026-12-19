// The Status view: every value the vehicle reports, by area, like Mission
// Planner's Status tab. Three kinds of rows:
// - values from the telemetry snapshot (STATUS_FIELDS, plus the gadget FIELDS),
// - raw MAVLink fields we know the meaning of (knownMav: a battery cell, an IMU
//   axis), shown with a name, a unit and a scale,
// - every other numeric MAVLink field, under "MAVLink", as MESSAGE.field.
// Numeric rows are gadget fields too, so any of them can be pinned.
// Only `import type` from ./fields: fields.ts imports this module.
import type { Telemetry } from "./core";
import type { Field } from "./fields";
import { heartbeatAge } from "./staleness";
import { wrap360 } from "./angles";
import { autopilotLabel } from "./acfly";
import { driverMsgValue, driverValues } from "./driverKeys";

export const GROUPS = ["flight", "attitude", "nav", "gps", "battery", "power", "rcin", "rcout", "esc", "imu", "sensors", "ekf", "link", "system", "script", "plugin", "mavlink"] as const;
export type StatusGroup = (typeof GROUPS)[number];

const DEG = 180 / Math.PI;
type Def = Omit<Field, "min" | "max" | "bad"> & Partial<Pick<Field, "min" | "max" | "bad">>;
const def = (d: Def): Field => ({ min: 0, max: 100, bad: "none", ...d });

// ---------------------------------------------------------------- telemetry values

/** Telemetry values beyond the gadget FIELDS. Labels live under status.f. */
const L = (k: string, o?: Record<string, unknown>): [string, Record<string, unknown>?] => [`status.f.${k}`, o];

const rcIn = Array.from({ length: 18 }, (_, i) =>
  def({ key: `rc_in${i + 1}`, label: L("rcIn", { n: i + 1 }), unit: "µs", decimals: 0, min: 800, max: 2200, get: (t) => t.rc[i] ?? NaN }),
);
const rcOut = Array.from({ length: 16 }, (_, i) =>
  def({ key: `servo${i + 1}`, label: L("servo", { n: i + 1 }), unit: "µs", decimals: 0, min: 800, max: 2200, get: (t) => t.servo[i] ?? NaN }),
);

export const STATUS_FIELDS: Field[] = [
  def({ key: "yaw", label: L("yaw"), unit: "°", decimals: 1, max: 360, wrap: true, get: (t) => wrap360(t.yaw * DEG) }),
  def({ key: "rollspeed", label: L("rollRate"), unit: "°/s", decimals: 1, min: -180, max: 180, get: (t) => t.rollspeed * DEG }),
  def({ key: "pitchspeed", label: L("pitchRate"), unit: "°/s", decimals: 1, min: -180, max: 180, get: (t) => t.pitchspeed * DEG }),
  def({ key: "yawspeed", label: L("yawRate"), unit: "°/s", decimals: 1, min: -180, max: 180, get: (t) => t.yawspeed * DEG }),
  def({ key: "aoa", label: L("aoa"), unit: "°", decimals: 1, min: -20, max: 20, get: (t) => t.aoa }),
  def({ key: "ssa", label: L("ssa"), unit: "°", decimals: 1, min: -20, max: 20, get: (t) => t.ssa }),
  def({ key: "lat", label: L("lat"), unit: "°", decimals: 7, min: -90, max: 90, get: (t) => (t.has_position ? t.lat : NaN) }),
  def({ key: "lon", label: L("lon"), unit: "°", decimals: 7, min: -180, max: 180, get: (t) => (t.has_position ? t.lon : NaN) }),
  def({ key: "cog", label: L("cog"), unit: "°", decimals: 0, max: 360, wrap: true, get: (t) => (t.has_cog ? wrap360(t.cog) : NaN) }),
  def({ key: "wp_current", label: L("wpCurrent"), unit: "", decimals: 0, get: (t) => t.wp_current }),
  def({ key: "nav_bearing", label: L("navBearing"), unit: "°", decimals: 0, max: 360, wrap: true, get: (t) => (t.has_nav ? wrap360(t.nav_bearing) : NaN) }),
  def({ key: "target_bearing", label: L("targetBearing"), unit: "°", decimals: 0, max: 360, wrap: true, get: (t) => (t.has_nav ? wrap360(t.target_bearing) : NaN) }),
  def({ key: "alt_error", label: L("altError"), unit: "m", dim: "alt", decimals: 1, min: -20, max: 20, get: (t) => (t.has_nav ? t.alt_error : NaN) }),
  def({ key: "xtrack_error", label: L("xtrackError"), unit: "m", dim: "dist", decimals: 1, min: -50, max: 50, get: (t) => (t.has_nav ? t.xtrack_error : NaN) }),
  def({ key: "home_alt", label: L("homeAlt"), unit: "m", dim: "alt", decimals: 1, max: 3000, get: (t) => (t.has_home ? t.home_alt : NaN) }),
  def({ key: "battery_cell_min", label: L("cellMin"), unit: "V", decimals: 3, min: 3, max: 4.4, bad: "low", warn: 3.5, crit: 3.3, get: (t) => (t.has_cells ? t.battery_cell_min : NaN) }),
  def({ key: "battery_cell_spread", label: L("cellSpread"), unit: "V", decimals: 3, min: 0, max: 0.5, bad: "high", warn: 0.1, crit: 0.2, get: (t) => (t.has_cells ? t.battery_cell_spread : NaN) }),
  def({ key: "battery_temp", label: L("batTemp"), unit: "°C", dim: "temp", decimals: 1, min: -10, max: 80, bad: "high", warn: 50, crit: 60, get: (t) => (t.has_battery_temp ? t.battery_temp : NaN) }),
  def({ key: "battery2_voltage", label: L("bat2Voltage"), unit: "V", decimals: 2, min: 10, max: 26, bad: "low", get: (t) => (t.has_battery2 ? t.battery2_voltage : NaN) }),
  def({ key: "battery2_current", label: L("bat2Current"), unit: "A", decimals: 1, bad: "high", get: (t) => (t.has_battery2 ? t.battery2_current : NaN) }),
  def({ key: "battery2_remaining", label: L("bat2Remaining"), unit: "%", decimals: 0, bad: "low", warn: 30, crit: 15, get: (t) => (t.has_battery2 && t.battery2_remaining >= 0 ? t.battery2_remaining : NaN) }),
  def({ key: "vibe_x", label: L("vibe", { axis: "X" }), unit: "m/s²", decimals: 1, max: 90, bad: "high", warn: 30, crit: 60, get: (t) => t.vibe_x }),
  def({ key: "vibe_y", label: L("vibe", { axis: "Y" }), unit: "m/s²", decimals: 1, max: 90, bad: "high", warn: 30, crit: 60, get: (t) => t.vibe_y }),
  def({ key: "vibe_z", label: L("vibe", { axis: "Z" }), unit: "m/s²", decimals: 1, max: 90, bad: "high", warn: 30, crit: 60, get: (t) => t.vibe_z }),
  def({ key: "ekf_vel", label: L("ekfVel"), unit: "", decimals: 2, max: 1, bad: "high", warn: 0.5, crit: 0.8, get: (t) => t.ekf_vel_var }),
  def({ key: "ekf_pos", label: L("ekfPos"), unit: "", decimals: 2, max: 1, bad: "high", warn: 0.5, crit: 0.8, get: (t) => t.ekf_pos_var }),
  def({ key: "ekf_hgt", label: L("ekfHgt"), unit: "", decimals: 2, max: 1, bad: "high", warn: 0.5, crit: 0.8, get: (t) => t.ekf_hgt_var }),
  def({ key: "ekf_compass", label: L("ekfCompass"), unit: "", decimals: 2, max: 1, bad: "high", warn: 0.5, crit: 0.8, get: (t) => t.ekf_compass_var }),
  def({ key: "remrssi", label: L("remrssi"), unit: "", decimals: 0, max: 254, bad: "low", get: (t) => (t.remrssi === 255 ? NaN : t.remrssi) }),
  def({ key: "rc_rssi", label: L("rcRssi"), unit: "", decimals: 0, max: 254, bad: "low", get: (t) => (t.rc_rssi === 255 ? NaN : t.rc_rssi) }),
  def({ key: "link_rate", label: L("linkRate"), unit: "/s", decimals: 0, max: 200, get: (t) => t.link_msgs_per_s }),
  def({ key: "heartbeat_age", label: L("heartbeatAge"), unit: "s", decimals: 1, max: 5, bad: "high", warn: 2, crit: 4, get: (t) => (heartbeatAge(t) ?? NaN) / 1000 }),
  def({ key: "g_load", label: L("gLoad"), unit: "g", decimals: 2, min: -2, max: 6, bad: "both", warn: 2.5, crit: 3.5, get: (t) => (t.has_accel ? -(t.accel_z ?? NaN) : NaN) }),
  def({ key: "accel_lat", label: L("accelLat"), unit: "g", decimals: 2, min: -1, max: 1, get: (t) => (t.has_accel ? (t.accel_y ?? NaN) : NaN) }),
  def({ key: "cpu_load", label: L("cpuLoad"), unit: "%", decimals: 1, bad: "high", warn: 80, crit: 95, get: (t) => t.cpu_load }),
  ...rcIn,
  ...rcOut,
];

/** Which area each telemetry value belongs to (the gadget FIELDS included). */
const TELE_GROUP: Record<string, StatusGroup> = {
  airspeed: "flight", groundspeed: "flight", alt_rel: "flight", alt_msl: "flight", climb: "flight", heading: "flight", throttle: "flight",
  roll: "attitude", pitch: "attitude", yaw: "attitude", rollspeed: "attitude", pitchspeed: "attitude", yawspeed: "attitude", aoa: "attitude", ssa: "attitude", g_load: "attitude", accel_lat: "attitude",
  dist_to_home: "nav", wp_current: "nav", wp_dist: "nav", nav_bearing: "nav", target_bearing: "nav", alt_error: "nav", xtrack_error: "nav", home_alt: "nav",
  lat: "gps", lon: "gps", gps_sats: "gps", gps_hdop: "gps", cog: "gps",
  battery_voltage: "battery", battery_current: "battery", battery_remaining: "battery",
  battery2_voltage: "battery", battery2_current: "battery", battery2_remaining: "battery",
  battery_cell_min: "battery", battery_cell_spread: "battery", battery_temp: "battery",
  vibration: "ekf", vibe_x: "ekf", vibe_y: "ekf", vibe_z: "ekf", ekf_vel: "ekf", ekf_pos: "ekf", ekf_hgt: "ekf", ekf_compass: "ekf",
  rssi: "link", remrssi: "link", rc_rssi: "rcin", link_loss: "link", link_rate: "link", heartbeat_age: "link",
  cpu_load: "system",
};

/** The Status area a telemetry value belongs to, if it is listed there. */
export function statusGroupOf(key: string): StatusGroup | undefined {
  return TELE_GROUP[key] ?? (key.startsWith("rc_in") ? "rcin" : key.startsWith("servo") ? "rcout" : undefined);
}

/** Telemetry values that only make sense on some vehicles. */
function teleShown(key: string, t: Telemetry): boolean {
  if (key.startsWith("rc_in")) return +key.slice(5) <= Math.max(t.rc_count, t.rc.filter((v) => v > 0).length);
  if (key.startsWith("servo")) return t.servo[+key.slice(5) - 1] > 0;
  if (key.startsWith("battery2")) return t.has_battery2;
  if (key === "battery_cell_min" || key === "battery_cell_spread") return t.has_cells;
  if (key === "battery_temp") return t.has_battery_temp;
  if (key === "aoa" || key === "ssa") return t.has_aoa;
  if (key === "g_load" || key === "accel_lat") return !!t.has_accel;
  if (key === "airspeed") return t.class !== "copter" || t.airspeed > 0;
  return true;
}

// ---------------------------------------------------------------- text values

export interface TextRow {
  key: string;
  group: StatusGroup;
  label: [string, Record<string, unknown>?];
  text: (t: Telemetry, tr: Tr) => string;
}
export type Tr = (k: string, o?: Record<string, unknown>) => string;

const STATES = ["uninit", "boot", "calibrating", "standby", "active", "critical", "emergency", "poweroff", "terminating"];
const EKF_BITS = ["attitude", "velHoriz", "velVert", "posHorizRel", "posHorizAbs", "posVertAbs", "posVertAgl", "constPosMode", "predPosHorizRel", "predPosHorizAbs", "uninitialized"];

/** Names of the EKF status flags that are set (EKF_STATUS_REPORT.flags). */
export function ekfFlagNames(flags: number): string[] {
  return EKF_BITS.filter((_, i) => flags & (1 << i));
}

export const TEXT_ROWS: TextRow[] = [
  { key: "txt:mode", group: "flight", label: L("mode"), text: (t) => t.mode || "—" },
  { key: "txt:armed", group: "flight", label: L("armed"), text: (t, tr) => tr(t.armed ? "status.armedYes" : "status.armedNo") },
  { key: "txt:state", group: "system", label: L("systemStatus"), text: (t, tr) => tr(`status.state.${STATES[t.system_status] ?? "uninit"}`) },
  { key: "txt:fix", group: "gps", label: L("gpsFix"), text: (t, tr) => (tr("gps.fix", { returnObjects: true }) as unknown as string[])[t.gps_fix] ?? String(t.gps_fix) },
  {
    key: "txt:home",
    group: "nav",
    label: L("home"),
    text: (t) => (t.has_home ? `${t.home_lat.toFixed(7)}, ${t.home_lon.toFixed(7)}` : "—"),
  },
  {
    key: "txt:ekf",
    group: "ekf",
    label: L("ekfFlags"),
    text: (t, tr) => {
      const on = ekfFlagNames(t.ekf_flags);
      return on.length ? on.map((n) => tr(`status.ekf.${n}`)).join(", ") : "—";
    },
  },
  { key: "txt:firmware", group: "system", label: L("firmware"), text: (t) => autopilotLabel(t.firmware, t.flavor) },
  { key: "txt:class", group: "system", label: L("vehicleClass"), text: (t, tr) => (t.class ? tr(`vehicleClass.${t.class}`) : "—") },
  { key: "txt:ids", group: "system", label: L("ids"), text: (t) => `${t.sysid} / ${t.compid}` },
  {
    key: "txt:sensors",
    group: "system",
    label: L("sensorsUnhealthy"),
    text: (t) => {
      const bad = t.sensors_present & t.sensors_enabled & ~t.sensors_health;
      return bad ? `0x${(bad >>> 0).toString(16).toUpperCase()}` : "0";
    },
  },
];

// ---------------------------------------------------------------- known MAVLink fields

/** What a known raw field means. `group` places it in the Status view. */
export type Known = Pick<Field, "unit" | "decimals"> & Partial<Pick<Field, "label" | "dim" | "scale" | "invalid" | "min" | "max" | "bad" | "warn" | "crit" | "wrap">> & { group: StatusGroup };

const k = (group: StatusGroup, label: string, unit: string, o: Partial<Known> & { vars?: Record<string, unknown> } = {}): Known => {
  const { vars, ...rest } = o;
  return { group, label: L(label, vars), unit, decimals: -1, ...rest };
};
const U16 = [65535];
const I16 = [32767];

/** IMU messages and their number: RAW_IMU and SCALED_IMU are the first IMU. */
const IMUS: Record<string, number> = { RAW_IMU: 1, SCALED_IMU: 1, SCALED_IMU2: 2, SCALED_IMU3: 3, HIGHRES_IMU: 1 };
const BAROS: Record<string, number> = { SCALED_PRESSURE: 1, SCALED_PRESSURE2: 2, SCALED_PRESSURE3: 3 };
const ESCS: Record<string, number> = { ESC_TELEMETRY_1_TO_4: 0, ESC_TELEMETRY_5_TO_8: 4, ESC_TELEMETRY_9_TO_12: 8, ESC_TELEMETRY_13_TO_16: 12, ESC_TELEMETRY_17_TO_20: 16, ESC_TELEMETRY_21_TO_24: 20, ESC_TELEMETRY_25_TO_28: 24, ESC_TELEMETRY_29_TO_32: 28 };

const FIXED: Record<string, Record<string, Known>> = {
  AHRS2: {
    roll: k("attitude", "ahrs2Roll", "°", { scale: DEG, decimals: 1 }),
    pitch: k("attitude", "ahrs2Pitch", "°", { scale: DEG, decimals: 1 }),
    yaw: k("attitude", "ahrs2Yaw", "°", { scale: DEG, decimals: 1, max: 360, wrap: true }),
    altitude: k("attitude", "ahrs2Alt", "m", { dim: "alt", decimals: 1 }),
    lat: k("attitude", "ahrs2Lat", "°", { scale: 1e-7, decimals: 7 }),
    lng: k("attitude", "ahrs2Lng", "°", { scale: 1e-7, decimals: 7 }),
  },
  WIND: {
    direction: k("nav", "windDir", "°", { decimals: 0, max: 360, wrap: true }),
    speed: k("nav", "windSpeed", "m/s", { dim: "speed", decimals: 1 }),
    speed_z: k("nav", "windZ", "m/s", { dim: "vspeed", decimals: 1 }),
  },
  NAV_CONTROLLER_OUTPUT: {
    nav_roll: k("nav", "navRoll", "°", { decimals: 1 }),
    nav_pitch: k("nav", "navPitch", "°", { decimals: 1 }),
    aspd_error: k("nav", "aspdError", "m/s", { dim: "speed", decimals: 1 }),
  },
  TERRAIN_REPORT: {
    terrain_height: k("nav", "terrainHeight", "m", { dim: "alt", decimals: 1 }),
    current_height: k("nav", "terrainClearance", "m", { dim: "alt", decimals: 1 }),
    pending: k("nav", "terrainPending", "", { decimals: 0 }),
    loaded: k("nav", "terrainLoaded", "", { decimals: 0 }),
  },
  GPS_RAW_INT: {
    epv: k("gps", "vdop", "", { scale: 0.01, decimals: 2, invalid: U16 }),
    vel: k("gps", "gpsSpeed", "m/s", { scale: 0.01, dim: "speed", decimals: 1, invalid: U16 }),
    alt: k("gps", "gpsAlt", "m", { scale: 0.001, dim: "alt", decimals: 1 }),
    h_acc: k("gps", "hAcc", "m", { scale: 0.001, decimals: 2, invalid: [0] }),
    v_acc: k("gps", "vAcc", "m", { scale: 0.001, decimals: 2, invalid: [0] }),
    vel_acc: k("gps", "velAcc", "m/s", { scale: 0.001, decimals: 2, invalid: [0] }),
    yaw: k("gps", "gpsYaw", "°", { scale: 0.01, decimals: 1, invalid: [0, 65535], max: 360, wrap: true }),
  },
  GPS2_RAW: {
    fix_type: k("gps", "gps2Fix", "", { decimals: 0 }),
    satellites_visible: k("gps", "gps2Sats", "", { decimals: 0, invalid: [255] }),
    eph: k("gps", "gps2Hdop", "", { scale: 0.01, decimals: 2, invalid: U16 }),
    lat: k("gps", "gps2Lat", "°", { scale: 1e-7, decimals: 7 }),
    lon: k("gps", "gps2Lon", "°", { scale: 1e-7, decimals: 7 }),
    alt: k("gps", "gps2Alt", "m", { scale: 0.001, dim: "alt", decimals: 1 }),
  },
  POWER_STATUS: {
    Vcc: k("power", "boardVcc", "V", { scale: 0.001, decimals: 2 }),
    Vservo: k("power", "servoRail", "V", { scale: 0.001, decimals: 2 }),
  },
  HWSTATUS: {
    Vcc: k("power", "hwVcc", "V", { scale: 0.001, decimals: 2 }),
    I2Cerr: k("system", "i2cErrors", "", { decimals: 0 }),
  },
  MEMINFO: {
    freemem: k("system", "freeMem", "B", { decimals: 0 }),
    freemem32: k("system", "freeMem32", "B", { decimals: 0, invalid: [0] }),
  },
  SYSTEM_TIME: { time_boot_ms: k("system", "uptime", "s", { scale: 0.001, decimals: 0 }) },
  SYS_STATUS: {
    errors_comm: k("link", "commErrors", "", { decimals: 0 }),
    drop_rate_comm: k("link", "dropRate", "%", { scale: 0.01, decimals: 1 }),
  },
  RADIO_STATUS: {
    rssi: k("link", "radioRssi", "", { decimals: 0, invalid: [255] }),
    remrssi: k("link", "radioRemRssi", "", { decimals: 0, invalid: [255] }),
    noise: k("link", "radioNoise", "", { decimals: 0 }),
    remnoise: k("link", "radioRemNoise", "", { decimals: 0 }),
    txbuf: k("link", "radioTxbuf", "%", { decimals: 0 }),
    rxerrors: k("link", "radioRxErrors", "", { decimals: 0 }),
    fixed: k("link", "radioFixed", "", { decimals: 0 }),
  },
  RANGEFINDER: {
    distance: k("sensors", "rangefinder", "m", { dim: "dist", decimals: 2 }),
    voltage: k("sensors", "rangefinderV", "V", { decimals: 2 }),
  },
  DISTANCE_SENSOR: { current_distance: k("sensors", "distanceSensor", "m", { scale: 0.01, dim: "dist", decimals: 2 }) },
  VIBRATION: {
    clipping_0: k("ekf", "clipping", "", { vars: { n: 1 }, decimals: 0 }),
    clipping_1: k("ekf", "clipping", "", { vars: { n: 2 }, decimals: 0 }),
    clipping_2: k("ekf", "clipping", "", { vars: { n: 3 }, decimals: 0 }),
  },
  EKF_STATUS_REPORT: {
    terrain_alt_variance: k("ekf", "ekfTerrain", "", { decimals: 2 }),
    airspeed_variance: k("ekf", "ekfAirspeed", "", { decimals: 2 }),
  },
  RPM: {
    rpm1: k("sensors", "rpm", "rpm", { vars: { n: 1 }, decimals: 0, max: 3000, invalid: [-1] }),
    rpm2: k("sensors", "rpm", "rpm", { vars: { n: 2 }, decimals: 0, max: 3000, invalid: [-1] }),
  },
  EFI_STATUS: {
    rpm: k("sensors", "engineRpm", "rpm", { decimals: 0, max: 8000 }),
    fuel_flow: k("sensors", "fuelFlow", "cm³/min", { decimals: 1 }),
    fuel_consumed: k("sensors", "fuelUsed", "cm³", { decimals: 0 }),
    cylinder_head_temperature: k("sensors", "chtTemp", "°C", { dim: "temp", decimals: 0, max: 250 }),
    throttle_position: k("sensors", "efiThrottle", "%", { decimals: 0 }),
  },
  AIRSPEED: { temperature: k("sensors", "airspeedTemp", "°C", { scale: 0.01, dim: "temp", decimals: 1 }) },
};

/** IMU axes: accel, gyro and mag in the message's own units (mG, mrad/s, mgauss; SI for HIGHRES_IMU). */
function imuField(msg: string, f: string): Known | undefined {
  const n = IMUS[msg];
  if (!n) return;
  const hi = msg === "HIGHRES_IMU";
  const m = /^([xyz])(acc|gyro|mag)$/.exec(f);
  if (m) {
    const axis = m[1].toUpperCase();
    const [label, unit] = m[2] === "acc" ? ["imuAccel", hi ? "m/s²" : "mG"] : m[2] === "gyro" ? ["imuGyro", hi ? "rad/s" : "mrad/s"] : ["imuMag", hi ? "G" : "mG"];
    return k("imu", label, unit, { vars: { n, axis }, decimals: hi ? 3 : 0 });
  }
  if (hi && f === "temperature") return k("imu", "imuTemp", "°C", { vars: { n }, dim: "temp", decimals: 1 });
  if (f === "temperature") return k("imu", "imuTemp", "°C", { vars: { n }, scale: 0.01, dim: "temp", decimals: 1, invalid: [0] });
  if (hi && f === "abs_pressure") return k("sensors", "baroPress", "hPa", { vars: { n }, decimals: 2 });
}

/** Battery n (BATTERY_STATUS, BATTERY_STATUS#2 …): cells, current, use, temperature. */
function batteryField(msg: string, f: string): Known | undefined {
  const b = /^BATTERY_STATUS(?:#(\d))?$/.exec(msg);
  if (!b) return;
  const n = b[1] ? +b[1] : 1;
  const cell = /^voltages(_ext)?\[(\d+)\]$/.exec(f);
  if (cell) {
    const c = +cell[2] + (cell[1] ? 11 : 1);
    // Unused cells read UINT16_MAX; extension cells read 0 when unused.
    return k("battery", "cell", "V", { vars: { n, c }, scale: 0.001, decimals: 3, invalid: cell[1] ? [0, 65535] : [65535, 65534], min: 3, max: 4.4, bad: "low", warn: 3.5, crit: 3.3 });
  }
  switch (f) {
    case "current_battery":
      return k("battery", "batCurrent", "A", { vars: { n }, scale: 0.01, decimals: 1, invalid: [-1] });
    case "current_consumed":
      return k("battery", "batUsed", "mAh", { vars: { n }, decimals: 0, invalid: [-1] });
    case "energy_consumed":
      // hJ to Wh
      return k("battery", "batEnergy", "Wh", { vars: { n }, scale: 1 / 36, decimals: 1, invalid: [-1] });
    case "temperature":
      return k("battery", "batTemp", "°C", { vars: { n }, scale: 0.01, dim: "temp", decimals: 1, invalid: I16 });
    case "battery_remaining":
      return k("battery", "batRemaining", "%", { vars: { n }, decimals: 0, invalid: [-1], bad: "low", warn: 30, crit: 15 });
    case "time_remaining":
      return k("battery", "batTime", "s", { vars: { n }, decimals: 0, invalid: [0] });
  }
}

function escField(msg: string, f: string): Known | undefined {
  const base = ESCS[msg];
  if (base === undefined) return;
  const m = /^(rpm|voltage|current|temperature|totalcurrent)\[(\d)\]$/.exec(f);
  if (!m) return;
  const n = base + +m[2] + 1;
  switch (m[1]) {
    case "rpm":
      return k("esc", "escRpm", "rpm", { vars: { n }, decimals: 0 });
    case "voltage":
      return k("esc", "escVoltage", "V", { vars: { n }, scale: 0.01, decimals: 2 });
    case "current":
      return k("esc", "escCurrent", "A", { vars: { n }, scale: 0.01, decimals: 1 });
    case "temperature":
      return k("esc", "escTemp", "°C", { vars: { n }, dim: "temp", decimals: 0 });
    default:
      return k("esc", "escUsed", "mAh", { vars: { n }, decimals: 0 });
  }
}

function baroField(msg: string, f: string): Known | undefined {
  const n = BAROS[msg];
  if (!n) return;
  if (f === "press_abs") return k("sensors", "baroPress", "hPa", { vars: { n }, decimals: 2 });
  if (f === "press_diff") return k("sensors", "baroDiff", "hPa", { vars: { n }, decimals: 3 });
  if (f === "temperature") return k("sensors", "baroTemp", "°C", { vars: { n }, scale: 0.01, dim: "temp", decimals: 1 });
}

/**
 * A value a Lua script (or a companion computer) sends by name: NAMED_VALUE_FLOAT
 * or NAMED_VALUE_INT, kept by the core as `NAMED_VALUE_FLOAT#name`. Shown by
 * its name, like Mission Planner's `MAV_name` items.
 */
function namedField(msg: string, f: string): Known | undefined {
  const name = namedValueName(msg);
  if (name === undefined || f !== "value") return;
  return k("script", "named", "", { vars: { name } });
}

const NAMED_RE = /^NAMED_VALUE_(?:FLOAT|INT)#(.+)$/;
/** The name in a named value's message key (`NAMED_VALUE_FLOAT#batt_temp` → `batt_temp`). */
export function namedValueName(msg: string): string | undefined {
  return NAMED_RE.exec(msg)?.[1];
}
/** The gadget key of a named value. */
export const namedValueKey = (name: string, int = false) => `mav:NAMED_VALUE_${int ? "INT" : "FLOAT"}#${name}.value`;

/**
 * A number a driver plugin publishes (`PLUGIN#<plugin>/<value>`): its name
 * and unit from the plugin's manifest, under "Plugin values". Not cached:
 * the names arrive with the plugin list.
 */
function driverField(path: string): Known | undefined {
  if (!path.endsWith(".value")) return;
  const id = driverMsgValue(path.slice(0, -".value".length));
  if (id === undefined) return;
  const d = driverValues.get(id);
  if (!d) return { group: "plugin", unit: "", decimals: -1 };
  return { group: "plugin", label: ["plugins.driver.valueLabel", { name: d.name, plugin: d.pluginName }], unit: d.unit, decimals: -1 };
}

const cache = new Map<string, Known | null>();

/** The meaning of a raw `MESSAGE.field`, or undefined for one we don't name. */
export function knownMav(path: string): Known | undefined {
  const driver = driverField(path);
  if (driver) return driver;
  let r = cache.get(path);
  if (r === undefined) {
    // At the last dot: a named value's name may hold one.
    const dot = path.lastIndexOf(".");
    const msg = path.slice(0, dot);
    const f = path.slice(dot + 1);
    r = namedField(msg, f) ?? FIXED[msg]?.[f] ?? imuField(msg, f) ?? batteryField(msg, f) ?? escField(msg, f) ?? baroField(msg, f) ?? null;
    cache.set(path, r);
  }
  return r ?? undefined;
}

// ---------------------------------------------------------------- rows

export interface StatusRow {
  /** Gadget field key (`mav:` for raw ones) or `txt:` for text rows. */
  key: string;
  group: StatusGroup;
  /** Raw source, `MESSAGE.field`, for the tooltip and search. */
  src?: string;
  /** Lowercase text the search runs over. */
  hay: string;
}

/** What the Status view gets from the vehicle each refresh. */
export interface Snapshot {
  t: Telemetry | null;
  /** [message name, its numeric fields] in the core's order. */
  msgs: { name: string; fields: [string, number][] }[];
}

/** A signature of which rows exist; the list is rebuilt only when it changes. */
export function shapeOf(s: Snapshot): string {
  const t = s.t;
  const tele = t ? [t.has_battery2, t.has_cells, t.has_battery_temp, t.has_aoa, t.class, t.rc_count, t.rc.filter((v) => v > 0).length, t.servo.filter((v) => v > 0).length].join() : "-";
  return tele + "|" + s.msgs.map((m) => `${m.name}:${m.fields.length}`).join();
}

/**
 * Every row for a snapshot, grouped in GROUPS order. `label(key)` names a row;
 * `groupName` names a group (both for the search text).
 */
export function buildRows(s: Snapshot, label: (key: string) => string, groupName: (g: StatusGroup) => string, teleFields: Field[]): StatusRow[] {
  const by = new Map<StatusGroup, StatusRow[]>(GROUPS.map((g) => [g, []]));
  const add = (key: string, group: StatusGroup, src?: string) =>
    by.get(group)!.push({ key, group, src, hay: `${label(key)} ${src ?? ""} ${key} ${groupName(group)}`.toLowerCase() });
  if (s.t) {
    for (const r of TEXT_ROWS) add(r.key, r.group);
    for (const f of teleFields) {
      const g = TELE_GROUP[f.key] ?? (f.key.startsWith("rc_in") ? "rcin" : f.key.startsWith("servo") ? "rcout" : undefined);
      if (g && teleShown(f.key, s.t)) add(f.key, g);
    }
  }
  for (const m of s.msgs) {
    for (const [f] of m.fields) {
      const path = `${m.name}.${f}`;
      const known = knownMav(path);
      add(`mav:${path}`, known?.group ?? "mavlink", path);
    }
  }
  return GROUPS.flatMap((g) => by.get(g)!);
}

/** Rows that match every search term (AND), and only pinned ones when asked. */
export function filterRows(rows: StatusRow[], q: string, pinnedOnly: boolean, pinned: Set<string>): StatusRow[] {
  const terms = q.trim().toLowerCase().split(/\s+/).filter(Boolean);
  return rows.filter((r) => (!pinnedOnly || pinned.has(r.key)) && terms.every((t) => r.hay.includes(t)));
}

/** A raw-field lookup for one snapshot: `MESSAGE.field` to value. */
export function rawValues(s: Snapshot): Map<string, number> {
  const m = new Map<string, number>();
  for (const msg of s.msgs) for (const [f, v] of msg.fields) m.set(`${msg.name}.${f}`, v);
  return m;
}
