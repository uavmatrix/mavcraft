// The SYS_STATUS sensor grid: for each MAV_SYS_STATUS_SENSOR bit, whether the
// autopilot has that sensor or function (present), uses it (enabled) and
// considers it healthy. Mission Planner shows this on its hidden temp screen.

/** Bit and i18n key, in MAVLink order. Bit 31 only flags the extended field. */
export const SENSOR_BITS: readonly (readonly [number, string])[] = [
  [0x1, "gyro"],
  [0x2, "accel"],
  [0x4, "mag"],
  [0x8, "absPressure"],
  [0x10, "diffPressure"],
  [0x20, "gps"],
  [0x40, "opticalFlow"],
  [0x80, "visionPosition"],
  [0x100, "laserPosition"],
  [0x200, "groundTruth"],
  [0x400, "rateControl"],
  [0x800, "attitude"],
  [0x1000, "yawPosition"],
  [0x2000, "altitudeControl"],
  [0x4000, "xyControl"],
  [0x8000, "motors"],
  [0x10000, "rc"],
  [0x20000, "gyro2"],
  [0x40000, "accel2"],
  [0x80000, "mag2"],
  [0x100000, "geofence"],
  [0x200000, "ahrs"],
  [0x400000, "terrain"],
  [0x800000, "reverseMotor"],
  [0x1000000, "logging"],
  [0x2000000, "battery"],
  [0x4000000, "proximity"],
  [0x8000000, "satcom"],
  [0x10000000, "prearm"],
  [0x20000000, "avoidance"],
  [0x40000000, "propulsion"],
];

export type SensorState = "ok" | "bad" | "off" | "absent";

export interface SensorRow {
  bit: number;
  key: string;
  present: boolean;
  enabled: boolean;
  healthy: boolean;
  state: SensorState;
}

/** One row per bit; `state` is what to colour it: absent, off (present, not used), bad or ok. */
export function sensorRows(present: number, enabled: number, health: number): SensorRow[] {
  return SENSOR_BITS.map(([bit, key]) => {
    const p = (present & bit) !== 0;
    const e = (enabled & bit) !== 0;
    const h = (health & bit) !== 0;
    const state: SensorState = !p ? "absent" : !e ? "off" : h ? "ok" : "bad";
    return { bit, key, present: p, enabled: e, healthy: h, state };
  });
}
