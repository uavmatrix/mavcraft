// Parameter files and comparing one with the vehicle. Pure, so it is tested
// without a vehicle; the Params view does the reading and writing.
//
// Reads the three formats in use: Mission Planner's "NAME,VALUE", ArduPilot's
// "NAME VALUE" (defaults files, SITL) and QGroundControl's tab-separated
// "sysid compid NAME VALUE type". A file from the other ArduPilot release
// (RTL_ALT in cm for a 4.7 vehicle with RTL_ALT_M in m) is matched and
// converted through the rename table.
import { resolveParam } from "./paramNames";
import type { Doc, Docs } from "./paramDocs";
import { docFor } from "./paramDocs";

export interface ParamFile {
  /** Values by name, in file order. Later lines win. */
  values: Map<string, number>;
  /** 1-based line numbers that could not be read. */
  bad: number[];
}

const NAME = /^[A-Za-z][A-Za-z0-9_]{0,15}$/;

/** Read a parameter file in any of the usual formats. */
export function parseParamFile(text: string): ParamFile {
  const values = new Map<string, number>();
  const spelled = new Map<string, string>();
  const bad: number[] = [];
  text.split(/\r?\n/).forEach((raw, i) => {
    const line = raw.replace(/(^|\s)#.*$/, "").trim();
    if (!line) return;
    const parts = line.split(/[,\s]+/).filter(Boolean);
    // PX4's checksum of its list, in files saved before it was kept out of the list: no setting.
    if (parts[0] === "_HASH_CHECK" || parts[2] === "_HASH_CHECK") return;
    let name: string | undefined;
    let value: string | undefined;
    if (parts.length >= 4 && /^\d+$/.test(parts[0]) && /^\d+$/.test(parts[1]) && NAME.test(parts[2])) {
      [, , name, value] = parts; // QGroundControl
    } else if (parts.length >= 2 && NAME.test(parts[0])) {
      [name, value] = parts;
    }
    const v = value === undefined ? NaN : Number(value);
    if (!name || value === undefined || value.trim() === "" || !Number.isFinite(v)) {
      bad.push(i + 1);
      return;
    }
    // Kept as written: ACFLY's names are mixed case (diffParams matches any
    // case). The last line for a name wins, in whatever case it is written.
    const key = name.toUpperCase();
    const before = spelled.get(key);
    if (before !== undefined) values.delete(before);
    spelled.set(key, name);
    values.set(name, v);
  });
  return { values, bad };
}

/** One value per line in Mission Planner's format, which every ground station reads. */
export function formatParamFile(values: Iterable<[string, number]>): string {
  const fmt = (v: number) => (Number.isInteger(v) ? String(v) : String(Number(v.toPrecision(9))));
  return [...values].map(([n, v]) => `${n},${fmt(v)}\n`).join("");
}

/**
 * Equal as far as an f32 can tell, which is how values travel. Whole numbers
 * match exactly: in a large bitmask such as LOG_BITMASK 1 is a setting, not rounding.
 */
export const sameValue = (a: number, b: number) =>
  Number.isInteger(a) && Number.isInteger(b) ? Math.fround(a) === Math.fround(b) : Math.abs(a - b) <= 1e-6 * Math.max(1, Math.abs(a), Math.abs(b));

export type DiffStatus = "changed" | "same" | "fileOnly" | "vehicleOnly";

/** Why a changed value is left unticked at first. */
export type Hold = "readOnly" | "identity" | "calibration" | "learned" | "volatile";

export interface DiffRow {
  /** The vehicle's name for it (the file's name when the vehicle lacks it). */
  name: string;
  /** The name in the file, when the vehicle uses the other release's name. */
  fileName?: string;
  /** The file's value in the vehicle's unit (undefined: vehicle only). */
  file?: number;
  /** The file's value as written in the file, when it had to be converted. */
  fileRaw?: number;
  vehicle?: number;
  status: DiffStatus;
  hold?: Hold;
}

/** Counters and ids that change on their own or are fixed by the hardware. */
const VOLATILE =
  /^(STAT_|STAT\d|FORMAT_VERSION$|SYS_NUM_RESETS$|SYSID_SW_|LOG_LASTFILE$|CMD_INDEX$|SYS_PARAM_VER$|LND_FLIGHT_T_|COM_FLIGHT_UUID$|COM_MODE\d+_HASH$)/;
/** Values the vehicle measures or learns where it is: ground pressure and temperature, magnetic declination. */
const LEARNED = /^(GND_ABS_PRESS|GND_TEMP$|BARO\d?_GND_PRESS$|BARO_GND_TEMP$|EKF2_MAG_DECL$)/;
const READ_ONLY = /(_DEVID|_DEV_ID\d*|_DEVID\d*)$/;
/**
 * How many mission items, fence points and rally points ArduPilot has stored.
 * Not settings: FENCE_TOTAL written as 0 deletes the stored fence, and a
 * higher RALLY_TOTAL brings deleted rally points back.
 */
const STORED_COUNT = /^(MIS|CMD|WP|FENCE|RALLY)_TOTAL$/;

/** Whether `name` counts what is stored on the vehicle, so only an upload should change it. */
export const isStoredCount = (name: string) => STORED_COUNT.test(name);
/** The system ID, as ArduPilot (up to 4.6, from 4.7), PX4 and ACFLY name it. */
const SYSTEM_ID = /^(SYSID_THISMAV|MAV_SYSID|MAV_SYS_ID|Lk_SysId)$/;

/**
 * `list` with the vehicle's own ID last. ArduPilot 4.7 answers under the new
 * ID as soon as it is written, so nothing written to the old one after that
 * would arrive.
 */
export function idLast<T>(list: T[], nameOf: (x: T) => string): T[] {
  const isId = (x: T) => SYSTEM_ID.test(nameOf(x));
  return [...list.filter((x) => !isId(x)), ...list.filter(isId)];
}
/** One vehicle's calibration results: right for that vehicle only. */
const CALIBRATION =
  /^(INS_ACC\d?(OFFS|SCAL)|INS_GYR\d?OFFS|INS_ACC\d?_CALTEMP|INS_GYR\d?_CALTEMP|INS_TCAL\d?_|COMPASS_(OFS|DIA|ODI|MOT|SCALE)|AHRS_TRIM_|ARSPD\d?_OFFSET|RC\d+_(MIN|MAX|TRIM)$|CAL_(ACC|GYRO|MAG|BARO)\d_|SENS_BOARD_[XY]_OFF|SENS_DPRES_OFF$|ASPD_SCALE_\d$|TC_)/;

/** Which sensors the board found and how they sit: it sets these itself, or a calibration does. */
const SENSOR = /^(INS\d?_(ACC|GYR)\d?_ID|COMPASS_(PRIO\d_ID|EXTERN(AL|\d)|ORIENT\d?|DEC)|GPS\d?_CAN_NODEID\d?|BARO_FIELD_ELV|RC_CHAN_CNT)$/;

/** From a calibration or the sensors, rather than a setting: compass, level, device ids, ground pressure. */
export function fromSensors(name: string, doc?: Doc): boolean {
  return !!doc?.cal || CALIBRATION.test(name) || LEARNED.test(name) || READ_ONLY.test(name) || SENSOR.test(name);
}

/** Why a parameter shouldn't be copied from another vehicle by default. */
export function holdFor(name: string, doc?: Doc): Hold | undefined {
  if (doc?.ro || READ_ONLY.test(name) || isStoredCount(name)) return "readOnly";
  // Copied to another vehicle it makes two with one ID.
  if (SYSTEM_ID.test(name)) return "identity";
  // PX4 marks its calibration results volatile too: they read as calibration.
  if (LEARNED.test(name)) return "learned";
  if ((doc?.vol && !CALIBRATION.test(name)) || VOLATILE.test(name)) return "volatile";
  if (doc?.cal || CALIBRATION.test(name)) return "calibration";
  return undefined;
}

/**
 * Compare a file with the vehicle. Rows come sorted by name; `changed` rows
 * first is up to the view.
 */
export function diffParams(file: Map<string, number>, vehicle: Record<string, { value: number } | undefined>, docs?: Docs | null, firmware?: string | null): DiffRow[] {
  const rows: DiffRow[] = [];
  const matched = new Set<string>();
  // Names match in any case: a hand-written "rtl_alt" is RTL_ALT, and ACFLY's
  // names are mixed case ("Sf_SfRtMode").
  const byUpper = new Map<string, string>();
  for (const name of Object.keys(vehicle)) byUpper.set(name.toUpperCase(), name);
  for (const [fileName, raw] of file) {
    const exact = byUpper.get(fileName.toUpperCase());
    const r = resolveParam(vehicle, exact ?? fileName.toUpperCase(), firmware);
    if (!r) {
      rows.push({
        name: fileName,
        file: raw,
        status: "fileOnly",
        hold: holdFor(fileName, docFor(docs, fileName)),
      });
      continue;
    }
    const value = r.alias ? r.alias.toPartner(raw) : raw;
    const cur = vehicle[r.name]!.value;
    matched.add(r.name);
    rows.push({
      name: r.name,
      fileName: r.alias ? fileName : undefined,
      file: value,
      fileRaw: r.alias ? raw : undefined,
      vehicle: cur,
      status: sameValue(value, cur) ? "same" : "changed",
      hold: holdFor(r.name, docFor(docs, r.name)),
    });
  }
  for (const [name, p] of Object.entries(vehicle)) {
    if (p && !matched.has(name)) rows.push({ name, vehicle: p.value, status: "vehicleOnly" });
  }
  // A file can name both releases' names for one parameter; keep the last.
  const seen = new Map<string, DiffRow>();
  for (const r of rows) if (!(r.status === "vehicleOnly" && seen.has(r.name))) seen.set(r.name, r);
  return [...seen.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** The rows ticked at first: every changed value that isn't held back. */
export function defaultPicks(rows: DiffRow[], includeHeld = false): Set<string> {
  return new Set(rows.filter((r) => r.status === "changed" && (includeHeld ? r.hold !== "readOnly" && r.hold !== "identity" : !r.hold)).map((r) => r.name));
}

/** The rows of `now` with a value to write that were only in the file in `before`: the vehicle has them since. */
export function nowThere(before: DiffRow[], now: DiffRow[]): DiffRow[] {
  const missing = new Set(before.flatMap((r) => (r.status === "fileOnly" ? [r.name.toUpperCase()] : [])));
  return now.filter((r) => r.status === "changed" && missing.has((r.fileName ?? r.name).toUpperCase()));
}

export interface DiffCounts {
  changed: number;
  same: number;
  fileOnly: number;
  vehicleOnly: number;
}

export function countDiff(rows: DiffRow[]): DiffCounts {
  const c: DiffCounts = { changed: 0, same: 0, fileOnly: 0, vehicleOnly: 0 };
  for (const r of rows) c[r.status]++;
  return c;
}
