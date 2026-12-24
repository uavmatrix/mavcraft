// Flight logbook and maintenance: the core logs every flight by itself
// (arm to disarm, per aircraft by its flight controller serial) and keeps
// parts, service intervals and maintenance records in logbook.json. This
// module fetches it, sends changes, and works out totals and what is due.
import { create } from "zustand";
import { invoke } from "./vehicleInvoke";
import { inTauri, onCoreEvent } from "./core";

export type NightRule = "civil" | "part107";
export type Light = "day" | "night" | "mixed";

export interface LatLon {
  lat: number;
  lon: number;
}

export interface Flight {
  id: string;
  aircraft: string;
  sysid: number;
  pilot: string;
  armMs: number;
  disarmMs: number;
  takeoffMs: number;
  landingMs: number;
  airS: number;
  takeoff: LatLon | null;
  landing: LatLon | null;
  maxAltM: number;
  maxDistM: number;
  distanceM: number;
  maxSpeed: number;
  gapS: number;
  ended: "disarmed" | "linkLost";
  tlog: string | null;
  site: string;
  vlos: string;
  authorisation: string;
  activity: string;
  remarks: string;
  occurrence: string;
  simulated: boolean;
  manual: boolean;
}

export interface Part {
  id: string;
  name: string;
  kind: PartKind;
  serial: string;
  everyHours: number | null;
  everyFlights: number | null;
  everyDays: number | null;
  sinceMs: number;
  sinceAirS: number;
  sinceFlights: number;
  /** When it was fitted, with the aircraft's totals then (set by the core). */
  fittedMs?: number;
  fittedAirS?: number;
  fittedFlights?: number;
  /** Taken off the aircraft; kept because maintenance records name it. */
  removed?: boolean;
}

/**
 * Keep an edited copy while the book refreshes: take `fresh` only while the
 * copy is unchanged from what was last taken (`prev`) or is what was saved
 * (`sent`: the core fills in ids and dates), so typing isn't lost.
 */
export function keepDraft<T>(draft: T, prev: T, fresh: T, sent?: T): T {
  const d = JSON.stringify(draft);
  return d === JSON.stringify(prev) || (sent !== undefined && d === JSON.stringify(sent)) ? fresh : draft;
}

/** The parts on the aircraft now (not the removed ones kept for old records). */
export function fittedParts(a: Aircraft): Part[] {
  return a.parts.filter((p) => !p.removed);
}

export const PART_KINDS = ["airframe", "motor", "propeller", "esc", "battery", "gimbal", "camera", "sensor", "other"] as const;
export type PartKind = (typeof PART_KINDS)[number];

export interface Aircraft {
  key: string;
  name: string;
  firmware: string;
  class: string;
  mavType: number;
  fcSerial: string;
  model: string;
  serial: string;
  registration: string;
  baseAirS: number;
  baseFlights: number;
  firstSeenMs: number;
  lastSysid: number;
  retired: boolean;
  simulated: boolean;
  parts: Part[];
}

export const RECORD_ACTIONS = ["inspection", "service", "replacement", "repair", "modification", "defect", "rectification", "configuration"] as const;
export type RecordAction = (typeof RECORD_ACTIONS)[number];

export interface MaintRecord {
  id: string;
  aircraft: string;
  part: string;
  ms: number;
  action: RecordAction;
  text: string;
  by: string;
  airS: number;
  flights: number;
}

export interface Pilot {
  name: string;
  licence: string;
}

export interface Site {
  id: string;
  name: string;
  lat: number;
  lon: number;
  radiusM: number;
}

export interface Settings {
  nightRule: NightRule;
  keepSimulated: boolean;
  operator: string;
  operatorId: string;
}

export interface LogbookData {
  version: number;
  pilot: string;
  pilots: Pilot[];
  aircraft: Record<string, Aircraft>;
  flights: Flight[];
  records: MaintRecord[];
  sites: Site[];
  settings: Settings;
}

export interface LogbookView {
  data: LogbookData;
  path: string | null;
  error: string | null;
  /** Aircraft key of each fleet vehicle now, by system id. */
  fleet: Record<string, string>;
  /** Vehicles still being asked for their serial: their key in `fleet` may change. */
  asking: number[];
  /** Vehicles that never answered again after a gap: their key in `fleet` may be another vehicle's. */
  unsure: number[];
  /** Vehicles flying now: airborne seconds so far, by system id. */
  flying: Record<string, number>;
  /** Day/night of each flight under the night rule, by flight id. */
  light: Record<string, Light>;
  /** Share (0 to 1) of each flight's take-off to landing that was night, by flight id. */
  night: Record<string, number>;
}

export type Op =
  | { op: "setPilot"; name: string }
  | { op: "savePilots"; pilots: Pilot[] }
  | { op: "renamePilot"; from: string; to: string }
  | { op: "saveFlight"; flight: Flight }
  | { op: "deleteFlight"; id: string }
  | { op: "saveAircraft"; aircraft: Aircraft }
  | { op: "deleteAircraft"; key: string }
  | { op: "saveRecord"; record: MaintRecord }
  | { op: "deleteRecord"; id: string }
  | { op: "saveSites"; sites: Site[] }
  | { op: "saveSettings"; settings: Settings };

export const logbookApi = {
  get: () => invoke<LogbookView>("logbook_get"),
  apply: (op: Op) => invoke<void>("logbook_apply", { op }),
  /** `pdf`: `text` is one byte per character. Returns the file written, or null when cancelled. */
  export: (name: string, pdf: boolean, text: string) => invoke<string | null>("logbook_export", { name, pdf, text }),
};

interface LogbookStore {
  view: LogbookView | null;
  set: (v: LogbookView) => void;
}

export const useLogbook = create<LogbookStore>((set) => ({ view: null, set: (view) => set({ view }) }));

export async function refreshLogbook(): Promise<void> {
  if (!inTauri) return;
  try {
    useLogbook.getState().set(await logbookApi.get());
  } catch {
    /* the next change event tries again */
  }
}

/** Apply a change; the core sends logbookChanged, which refreshes the view. */
export async function applyLogbook(op: Op): Promise<void> {
  await logbookApi.apply(op);
  await refreshLogbook();
}

let started = false;
/** Keep the view current: on changes, and every 10 s while something flies (the live airborne time). */
export function startLogbook(): void {
  if (started || !inTauri) return;
  started = true;
  void refreshLogbook();
  void onCoreEvent((e) => {
    if (e.type === "logbookChanged") void refreshLogbook();
  });
  setInterval(() => void refreshLogbook(), 10_000);
}

// ------------------------------------------------------------------ numbers

/** Flights that count: not simulated. */
export const counted = (f: Flight) => !f.simulated;

export interface Totals {
  flights: number;
  airS: number;
  lastMs: number | null;
}

/** An aircraft's totals: its flights here plus what it had before the logbook. */
export function aircraftTotals(d: LogbookData, key: string): Totals {
  const a = d.aircraft[key];
  let flights = a?.baseFlights ?? 0;
  let airS = a?.baseAirS ?? 0;
  let lastMs: number | null = null;
  for (const f of d.flights) {
    if (f.aircraft !== key || !counted(f)) continue;
    flights++;
    airS += f.airS;
    lastMs = Math.max(lastMs ?? 0, f.landingMs);
  }
  return { flights, airS, lastMs };
}

/** Night seconds of a flight: its air time times the night share of its take-off to landing. */
export const nightOf = (night: Record<string, number>, f: Flight): number => f.airS * (night[f.id] ?? 0);

/** Every pilot to filter by: the listed ones, and names only old flights have. */
export function pilotNames(d: LogbookData): string[] {
  return [...new Set([...d.pilots.map((p) => p.name), ...d.flights.map((f) => f.pilot)])].filter(Boolean);
}

/** A pilot's totals over the logbook (by name), with night time. */
export function pilotTotals(d: LogbookData, night: Record<string, number>, name: string): Totals & { nightS: number } {
  let flights = 0;
  let airS = 0;
  let nightS = 0;
  let lastMs: number | null = null;
  for (const f of d.flights) {
    if (f.pilot !== name || !counted(f)) continue;
    flights++;
    airS += f.airS;
    nightS += nightOf(night, f);
    lastMs = Math.max(lastMs ?? 0, f.landingMs);
  }
  return { flights, airS, nightS, lastMs };
}

export type Due = "ok" | "soon" | "due" | "none";

export interface PartStatus {
  due: Due;
  /** Used since the last service. */
  hours: number;
  flights: number;
  days: number;
  /** The most used share of any interval (1 = due). */
  share: number;
  /** Which interval decides it. */
  by: "hours" | "flights" | "days" | null;
}

/** "Soon" from this share of an interval on. */
export const SOON = 0.9;

/** How far a part is into its service interval. */
export function partStatus(p: Part, totals: Totals, nowMs: number): PartStatus {
  const hours = Math.max(0, totals.airS - p.sinceAirS) / 3600;
  const flights = Math.max(0, totals.flights - p.sinceFlights);
  const days = Math.max(0, nowMs - p.sinceMs) / 86_400_000;
  const shares: [PartStatus["by"], number][] = [];
  if (p.everyHours && p.everyHours > 0) shares.push(["hours", hours / p.everyHours]);
  if (p.everyFlights && p.everyFlights > 0) shares.push(["flights", flights / p.everyFlights]);
  if (p.everyDays && p.everyDays > 0) shares.push(["days", days / p.everyDays]);
  if (shares.length === 0) return { due: "none", hours, flights, days, share: 0, by: null };
  const [by, share] = shares.reduce((a, b) => (b[1] > a[1] ? b : a));
  const due: Due = share >= 1 ? "due" : share >= SOON ? "soon" : "ok";
  return { due, hours, flights, days, share, by };
}

export interface DueItem {
  aircraft: Aircraft;
  part: Part;
  status: PartStatus;
}

/** Parts that are due or soon due, worst first, of aircraft still in use. */
export function dueParts(d: LogbookData, nowMs: number, only?: string): DueItem[] {
  const out: DueItem[] = [];
  for (const a of Object.values(d.aircraft)) {
    if (a.retired || a.simulated || (only && a.key !== only)) continue;
    const totals = aircraftTotals(d, a.key);
    for (const p of fittedParts(a)) {
      const status = partStatus(p, totals, nowMs);
      if (status.due === "due" || status.due === "soon") out.push({ aircraft: a, part: p, status });
    }
  }
  return out.sort((x, y) => y.status.share - x.status.share);
}

/** Both times of a flight added by hand are filled in, landing after take-off. */
export const flightTimesOk = (f: Pick<Flight, "takeoffMs" | "landingMs">): boolean =>
  Number.isFinite(f.takeoffMs) && Number.isFinite(f.landingMs) && f.landingMs > f.takeoffMs;

/** "h:mm" for flight time. */
export function fmtHours(s: number): string {
  const m = Math.round(Math.max(0, s) / 60);
  return `${Math.floor(m / 60)}:${String(m % 60).padStart(2, "0")}`;
}

/** "m:ss", or "h:mm:ss" past an hour, for one flight. */
export function fmtDuration(s: number): string {
  const t = Math.round(Math.max(0, s));
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const ss = String(t % 60).padStart(2, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
}

/** A short form of the flight controller serial for names: its last 6 digits. */
export const shortSerial = (s: string) => (s.length > 6 ? s.slice(-6) : s).toUpperCase();

/** What to call an aircraft: the user's name, else its type and serial or system id. */
export function aircraftName(a: Aircraft | undefined, typeName: (cls: string) => string): string {
  if (!a) return "?";
  if (a.name.trim()) return a.name.trim();
  const type = typeName(a.class || "other");
  if (a.fcSerial) return `${type} ${shortSerial(a.fcSerial)}`;
  return `${type} #${a.lastSysid}`;
}

/** Flights in a period, for one aircraft and/or pilot, newest first unless `oldestFirst`. */
export function selectFlights(
  d: LogbookData,
  f: { aircraft?: string; pilot?: string; fromMs?: number; toMs?: number; simulated?: boolean; q?: string },
  oldestFirst = false,
): Flight[] {
  const q = f.q?.trim().toLowerCase();
  const out = d.flights.filter(
    (x) =>
      (!f.aircraft || x.aircraft === f.aircraft) &&
      (!f.pilot || x.pilot === f.pilot) &&
      (f.fromMs === undefined || x.takeoffMs >= f.fromMs) &&
      (f.toMs === undefined || x.takeoffMs < f.toMs) &&
      (f.simulated || !x.simulated) &&
      (!q || [x.site, x.remarks, x.activity, x.occurrence, x.pilot, x.authorisation].some((s) => s.toLowerCase().includes(q))),
  );
  return oldestFirst ? out : out.slice().reverse();
}

/** An empty part for the editor. */
export function newPart(kind: PartKind, nowMs: number, totals: Totals): Part {
  return {
    id: "",
    name: "",
    kind,
    serial: "",
    everyHours: null,
    everyFlights: null,
    everyDays: null,
    sinceMs: nowMs,
    sinceAirS: totals.airS,
    sinceFlights: totals.flights,
  };
}

/** A service interval in flights or days as typed: whole, or null for none. */
export function wholeInterval(text: string): number | null {
  const n = Math.floor(Number(text));
  return text.trim() === "" || !Number.isFinite(n) ? null : Math.min(100_000, Math.max(0, n));
}

/** What the preflight checklist shows about maintenance for one vehicle. */
export interface MaintenanceCheck {
  /** The vehicle has an aircraft in the logbook. */
  known: boolean;
  /** Parts due or soon due: the user's name for the part (may be empty) and its kind. */
  due: { name: string; kind: PartKind; due: "due" | "soon" }[];
}

/** Maintenance due on the aircraft a fleet vehicle (system id) is. */
export function maintenanceFor(view: LogbookView | null, sysid: number | undefined, nowMs: number): MaintenanceCheck | null {
  if (!view || !sysid) return null;
  const key = view.fleet[String(sysid)];
  const a = key ? view.data.aircraft[key] : undefined;
  if (!a) return { known: false, due: [] };
  return {
    known: true,
    due: dueParts(view.data, nowMs, key).map((d) => ({ name: d.part.name.trim(), kind: d.part.kind, due: d.status.due as "due" | "soon" })),
  };
}

/** A vehicle flying now whose flight won't be logged: a simulator, while simulated flights aren't kept. */
export function simNotLogged(view: LogbookView, sysid: string | number): boolean {
  return !!view.fleet[String(sysid)]?.startsWith("sim:") && !view.data.settings.keepSimulated;
}
