// ArduPilot device ids: the 32-bit numbers in INS_ACC_ID, INS_GYR_ID,
// COMPASS_DEV_ID, BARO1_DEVID, ARSPD_DEVID and friends. Each packs the bus
// type (3 bits), bus number (5), address (8) and a driver type (8) whose
// meaning depends on the sensor class. Mission Planner's "decode HWIDs".

import { busText, decodeDevId, sensorName as compassName, type CompassDevice } from "./compassPriority";

export type SensorClass = "imu" | "compass" | "baro" | "airspeed";

/** AP_InertialSensor driver types. */
const IMU: Record<number, string> = {
  0x09: "BMI160",
  0x10: "L3G4200D",
  0x11: "LSM303D",
  0x12: "BMA180",
  0x13: "MPU6000",
  0x16: "MPU9250",
  0x17: "IIS328DQ",
  0x18: "LSM9DS1",
  0x21: "MPU6000",
  0x22: "L3GD20",
  0x24: "MPU9250",
  0x25: "I3G4250D",
  0x26: "LSM9DS1",
  0x27: "ICM20789",
  0x28: "ICM20689",
  0x29: "BMI055",
  0x2a: "SITL",
  0x2b: "BMI088",
  0x2c: "ICM20948",
  0x2d: "ICM20648",
  0x2e: "ICM20649",
  0x2f: "ICM20602",
  0x30: "ICM20601",
  0x31: "ADIS1647x",
  0x32: "Serial",
  0x33: "ICM40609",
  0x34: "ICM42688",
  0x35: "ICM42605",
  0x36: "ICM40605",
  0x37: "IIM42652",
  0x38: "BMI270",
  0x39: "BMI085",
  0x3a: "ICM42670",
  0x3b: "ICM45686",
  0x3c: "SCHA63T",
  0x3d: "IIM42653",
  0x3e: "LSM6DSV16X",
  0x3f: "ASM330",
  0x40: "ADIS16607",
  0x41: "SCH16T",
  0x42: "LSM6DSV32X",
  0x43: "LSM6DSK320X",
  0x44: "ICM56686",
};

/** AP_Baro driver types. */
const BARO: Record<number, string> = {
  0x01: "SITL",
  0x02: "BMP085",
  0x03: "BMP280",
  0x04: "BMP388",
  0x05: "DPS280",
  0x06: "DPS310",
  0x07: "FBM320",
  0x08: "ICM20789",
  0x09: "KellerLD",
  0x0a: "LPS2xH",
  0x0b: "MS5611",
  0x0c: "SPL06",
  0x0d: "DroneCAN",
  0x0e: "MSP",
  0x0f: "ICP101xx",
  0x10: "ICP201xx",
  0x11: "MS5607",
  0x12: "MS5837-30BA",
  0x13: "MS5637",
  0x14: "BMP390",
  0x15: "BMP581",
  0x16: "SPA06",
  0x17: "AUAV",
  0x18: "MS5837-02BA",
};

/** AP_Airspeed driver types. */
const AIRSPEED: Record<number, string> = {
  0x01: "SITL",
  0x02: "MS4525",
  0x03: "MS5525",
  0x04: "DLVR",
  0x05: "MSP",
  0x06: "SDP3x",
  0x07: "DroneCAN",
  0x08: "Analog",
  0x09: "NMEA",
  0x0a: "ASP5033",
  0x0b: "AUAV",
  0x0c: "Scripting",
};

/** Which sensor class a parameter holds a device id for, or null when it isn't one. */
export function devIdClass(param: string): SensorClass | null {
  if (/^INS\d?_(ACC|GYR)\d?_ID$/.test(param)) return "imu";
  if (/^COMPASS_(DEV_ID\d?|PRIO\d_ID)$/.test(param)) return "compass";
  if (/^BARO\d?_DEVID$/.test(param)) return "baro";
  if (/^ARSPD\d?_DEVID$/.test(param)) return "airspeed";
  return null;
}

/** The chip a device id names, or null when the id doesn't say (DroneCAN, MSP, serial, unknown). */
export function chipName(d: CompassDevice, cls: SensorClass): string | null {
  if (cls === "compass") return compassName(d);
  if (d.bus === "dronecan" || d.bus === "msp") return null;
  const table = cls === "imu" ? IMU : cls === "baro" ? BARO : AIRSPEED;
  return table[d.devtype] ?? null;
}

type T = (key: string, opts: Record<string, string | number>) => string;

/** A whole number from 1 to 2^32−1: anything else is not a device id. */
export function validDevId(id: number): boolean {
  return Number.isInteger(id) && id > 0 && id <= 0xffffffff;
}

/** "SPI bus 1 · device 2 · ICM42688", or null for 0 (no sensor) and non-id values. */
export function describeDevId(id: number, cls: SensorClass, t: T): string | null {
  if (!validDevId(id)) return null;
  const d = decodeDevId(id);
  if (!d) return null;
  const chip = chipName(d, cls);
  const where = busText(d, t);
  return chip ? `${where} · ${chip}` : where;
}

export interface DevIdRow {
  param: string;
  cls: SensorClass;
  id: number;
  text: string;
}

/** Every non-zero device id parameter in `params`, sorted by class then name. */
export function devIdRows(params: Record<string, { value: number } | undefined>, t: T): DevIdRow[] {
  const order: SensorClass[] = ["imu", "compass", "baro", "airspeed"];
  const rows: DevIdRow[] = [];
  for (const [param, p] of Object.entries(params)) {
    const cls = devIdClass(param);
    if (!cls || !p || cls === "compass" && param.includes("PRIO")) continue;
    const text = describeDevId(p.value, cls, t);
    if (text) rows.push({ param, cls, id: Math.round(p.value) >>> 0, text });
  }
  return rows.sort((a, b) => order.indexOf(a.cls) - order.indexOf(b.cls) || a.param.localeCompare(b.param, undefined, { numeric: true }));
}
