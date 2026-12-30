// ArduPilot compass priority order: which compass is first (the one the EKF
// uses), second and third. Read from COMPASS_PRIOn_ID and the detected
// COMPASS_DEV_IDn, written back as COMPASS_PRIOn_ID and COMPASS_USEn.
//
// How ArduPilot (4.1 and later) keeps them:
// - COMPASS_PRIO1_ID..3 hold device ids in priority order. Empty slots are
//   filled at boot with compasses it finds; a change needs a reboot.
// - At boot the calibration of each compass (offsets, orientation, external
//   flag, scale, motor compensation and COMPASS_DEV_IDn) moves to the slot of
//   its priority, so slot n's parameters belong to the PRIOn_ID compass.
//   COMPASS_USEn stays with the slot: the GCS moves it with the compass.
// - A compass in the list that isn't found at boot gets COMPASS_DEV_IDn 0
//   (not saved) and arming fails with "Compass n not found".
// - Compasses found beyond the three slots show in COMPASS_DEV_ID4..8 and
//   are not used.

type Params = Record<string, { value: number } | undefined>;

export type BusType = "unknown" | "i2c" | "spi" | "dronecan" | "sitl" | "msp" | "serial" | "wspi";

const BUS_TYPES: BusType[] = ["unknown", "i2c", "spi", "dronecan", "sitl", "msp", "serial", "wspi"];
const BUS_NAMES: Record<BusType, string> = {
  unknown: "?",
  i2c: "I2C",
  spi: "SPI",
  dronecan: "DroneCAN",
  sitl: "SITL",
  msp: "MSP",
  serial: "Serial",
  wspi: "WSPI",
};

/** ArduPilot's compass driver types (AP_Compass_Backend DevTypes). */
const SENSORS: Record<number, string> = {
  0x01: "HMC5883",
  0x02: "LSM303D",
  0x04: "AK8963",
  0x05: "BMM150",
  0x06: "LSM9DS1",
  0x07: "HMC5883",
  0x08: "LIS3MDL",
  0x09: "AK09916",
  0x0a: "IST8310",
  0x0b: "ICM20948",
  0x0c: "MMC3416",
  0x0d: "QMC5883L",
  0x0e: "MAG3110",
  0x0f: "SITL",
  0x10: "IST8308",
  0x11: "RM3100",
  0x12: "RM3100",
  0x13: "MMC5983",
  0x14: "AK09918",
  0x15: "AK09915",
  0x16: "QMC5883P",
  0x17: "BMM350",
  0x18: "IIS2MDC",
  0x1a: "AF9838",
  0x1b: "AK09940A",
};

export interface CompassDevice {
  id: number;
  bus: BusType;
  /** Which bus of that type (I2C/SPI bus number, CAN driver for DroneCAN). */
  busNum: number;
  /** I2C address, SPI device index, or DroneCAN node id. */
  address: number;
  /** Driver type; for DroneCAN the sensor id on the node. */
  devtype: number;
}

/** Split an ArduPilot device id: bus type (3 bits), bus (5), address (8), device type (8). */
export function decodeDevId(id: number): CompassDevice | null {
  if (!Number.isFinite(id) || id <= 0) return null;
  const n = Math.round(id) >>> 0;
  return {
    id: n,
    bus: BUS_TYPES[n & 0x7],
    busNum: (n >>> 3) & 0x1f,
    address: (n >>> 8) & 0xff,
    devtype: (n >>> 16) & 0xff,
  };
}

/** Sensor chip name, or null when the id doesn't say (DroneCAN, MSP, serial). */
export function sensorName(d: CompassDevice): string | null {
  if (d.bus === "dronecan" || d.bus === "msp" || d.bus === "serial") return null;
  return SENSORS[d.devtype] ?? null;
}

type T = (key: string, opts: Record<string, string | number>) => string;

/** Where it is connected, e.g. "I2C bus 1 · 0x0E", "SPI bus 4 · device 3", "DroneCAN node 125". */
export function busText(d: CompassDevice, t: T): string {
  const k = "setup.compass.prio.bus.";
  const bus = BUS_NAMES[d.bus];
  switch (d.bus) {
    case "i2c":
      return t(`${k}i2c`, { bus, n: d.busNum, addr: `0x${d.address.toString(16).toUpperCase().padStart(2, "0")}` });
    case "dronecan":
      return d.devtype > 1 ? t(`${k}canSensor`, { node: d.address, sensor: d.devtype }) : t(`${k}can`, { node: d.address });
    case "msp":
    case "serial":
      return t(`${k}port`, { bus, n: d.busNum });
    default:
      return t(`${k}other`, { bus, n: d.busNum, dev: d.address });
  }
}

export const SLOTS = 3;
const sfx = (k: number) => (k === 1 ? "" : String(k));
export const prioParam = (k: number) => `COMPASS_PRIO${k}_ID`;
export const useParam = (k: number) => `COMPASS_USE${sfx(k)}`;
export const devIdParam = (k: number) => `COMPASS_DEV_ID${sfx(k)}`;
const externParam = (k: number) => (k === 1 ? "COMPASS_EXTERNAL" : `COMPASS_EXTERN${k}`);
const ofsParam = (k: number, a: string) => `COMPASS_OFS${sfx(k)}_${a}`;

export type CompassState =
  /** Found, in the priority list. */
  | "ok"
  /** In the priority list but not found at boot. */
  | "missing"
  /** Found but beyond the three slots: not used. */
  | "spare";

export interface CompassEntry {
  id: number;
  dev: CompassDevice;
  state: CompassState;
  /** Use for yaw. Spares get on (ArduPilot's default), for when they move up. */
  use: boolean;
  /** Mounted outside the autopilot, when the vehicle says (slot params only). */
  external: boolean | null;
  /** Calibrated: offsets not all zero. Null when unknown. */
  calibrated: boolean | null;
}

export interface CompassOrder {
  entries: CompassEntry[];
  /** The list changed since boot and a reboot hasn't applied it yet. */
  rebootNeeded: boolean;
}

const val = (p: Params, n: string) => p[n]?.value;

/** The compass list in priority order, then the spares; null when the vehicle has no priority list (PX4, ArduPilot before 4.1). */
export function compassOrder(p: Params): CompassOrder | null {
  if (val(p, prioParam(1)) === undefined) return null;
  // The slot each detected compass's calibration sits in now.
  const slotOf = new Map<number, number>();
  for (let k = 1; k <= SLOTS; k++) {
    const id = val(p, devIdParam(k)) ?? 0;
    if (id > 0 && !slotOf.has(id)) slotOf.set(id, k);
  }
  const extras: number[] = [];
  for (let k = 4; k <= 8; k++) {
    const id = val(p, `COMPASS_DEV_ID${k}`) ?? 0;
    if (id > 0 && !slotOf.has(id) && !extras.includes(id)) extras.push(id);
  }
  const found = (id: number) => slotOf.has(id) || extras.includes(id);

  const entries: CompassEntry[] = [];
  const listed = new Set<number>();
  let rebootNeeded = false;
  for (let k = 1; k <= SLOTS; k++) {
    const id = val(p, prioParam(k)) ?? 0;
    const dev = decodeDevId(id);
    if (!dev || listed.has(dev.id)) continue;
    listed.add(dev.id);
    const slot = slotOf.get(dev.id);
    // Found, but its calibration is still in another slot: reordered since boot.
    if (found(dev.id) && slot !== k) rebootNeeded = true;
    entries.push({
      id: dev.id,
      dev,
      state: found(dev.id) ? "ok" : "missing",
      use: (val(p, useParam(k)) ?? 1) !== 0,
      ...slotInfo(p, slot),
    });
  }
  for (const id of [...slotOf.keys(), ...extras]) {
    if (listed.has(id)) continue;
    listed.add(id);
    const dev = decodeDevId(id)!;
    entries.push({ id, dev, state: "spare", use: true, ...slotInfo(p, slotOf.get(id)) });
  }
  return { entries, rebootNeeded };
}

function slotInfo(p: Params, slot: number | undefined): Pick<CompassEntry, "external" | "calibrated"> {
  if (slot === undefined) return { external: null, calibrated: null };
  const ext = val(p, externParam(slot));
  const ofs = ["X", "Y", "Z"].map((a) => val(p, ofsParam(slot, a)));
  return {
    external: ext === undefined ? null : ext !== 0,
    calibrated: ofs.some((v) => v === undefined) ? null : ofs.some((v) => v !== 0),
  };
}

/** A row the user ordered: the first three are the priority list. */
export interface OrderedCompass {
  id: number;
  use: boolean;
}

/**
 * The parameter writes for a new order (only those that change). The first
 * three become PRIO1..3 with their Use switches; empty slots are written 0,
 * which ArduPilot fills with any other compass it finds at boot.
 */
export function priorityWrites(p: Params, order: OrderedCompass[]): [string, number][] {
  const writes: [string, number][] = [];
  const seen = new Set<number>();
  const top = order.filter((c) => c.id > 0 && !seen.has(c.id) && seen.add(c.id)).slice(0, SLOTS);
  for (let k = 1; k <= SLOTS; k++) {
    const c = top[k - 1];
    const id = c?.id ?? 0;
    if (val(p, prioParam(k)) !== undefined && val(p, prioParam(k)) !== id) writes.push([prioParam(k), id]);
    if (c) {
      const use = c.use ? 1 : 0;
      if (val(p, useParam(k)) !== undefined && val(p, useParam(k)) !== use) writes.push([useParam(k), use]);
    }
  }
  return writes;
}

/** Whether these writes wait for a reboot: the order does, the Use switches ArduPilot follows at once. */
export const needsReboot = (writes: readonly (readonly [string, number])[]) => writes.some(([name]) => name.startsWith("COMPASS_PRIO"));

/** Move one row from `from` to `to` (both indexes in the list). */
export function moveEntry<T>(list: T[], from: number, to: number): T[] {
  if (from === to || from < 0 || from >= list.length) return list;
  const out = list.slice();
  const [it] = out.splice(from, 1);
  out.splice(Math.max(0, Math.min(out.length, to)), 0, it);
  return out;
}

/** The row under height `y`, the nearest one when it is above or below them all. */
export function rowAt(rows: { top: number; bottom: number }[], y: number): number {
  const i = rows.findIndex((r) => y < r.bottom);
  return i < 0 ? rows.length - 1 : i;
}
