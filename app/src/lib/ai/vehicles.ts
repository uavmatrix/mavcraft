// The drones the assistant knows, by the names the user sees in MavCraft:
// every vehicle in the fleet, open links where no vehicle has been heard yet,
// and drones from earlier that aren't connected now (UAVcast drones, renamed
// links, names given in Name and colour). Plain data from lib/fleetDirectory.ts;
// nothing here can reach a vehicle.
import type { Directory } from "../fleetDirectory";

export type VehicleState = "online" | "weak" | "lost" | "no_vehicle_heard" | "not_connected";

export interface AiVehicle {
  /** The name MavCraft shows for it. */
  name: string;
  /** Other names it goes by (link name, UAVcast board name, Name and colour). */
  aliases: string[];
  /** MAVLink system id; null for a drone whose id isn't known (a link not heard from). */
  sysid: number | null;
  state: VehicleState;
  /** The state in words, for the model. */
  status: string;
  /** The one Setup, Parameters, Tools and the HUD show now; parameters and live telemetry are read from it. */
  shown: boolean;
  /** The connection as the Connections drawer shows it. */
  link?: string;
  /** Saved fleets it is in. */
  fleets?: string[];
  firmware?: string | null;
  flavor?: string;
  class?: string | null;
  armed?: boolean;
  airborne?: boolean;
  mode?: string;
  simulator?: boolean;
  /** Only with the telemetry share. */
  battery_pct?: number | null;
  gps_fix?: number;
  gps_sats?: number;
  position?: { lat: number; lon: number; alt_rel_m: number } | null;
}

/** The shown vehicle as the app store has it, for when the fleet list is empty (one vehicle, early in a connection). */
export interface ShownBasics {
  sysid: number;
  firmware: string | null;
  flavor?: string;
  class: string | null;
  armed: boolean;
  mode: string;
}

const STATUS: Record<VehicleState, string> = {
  online: "connected",
  weak: "connected, but not heard for a moment",
  lost: "link lost: in the fleet, but not heard from",
  no_vehicle_heard: "its link is open, but no vehicle has been heard on it",
  not_connected: "known from earlier, not connected now",
};

function stateOf(health: string): VehicleState {
  return health === "lost" ? "lost" : health === "stale" ? "weak" : "online";
}

/** Every drone the user may name, connected ones first. `telemetry`: the user shares live telemetry. */
export function vehicleRows(dir: Directory, shown: ShownBasics | null, telemetry: boolean): AiVehicle[] {
  const fleetsOf = (url: string) => {
    const f = dir.fleets.filter((x) => x.links.includes(url)).map((x) => x.name);
    return f.length ? f : undefined;
  };
  const rows: AiVehicle[] = dir.vehicles.map((v) => {
    const state = stateOf(v.health);
    const secs = Math.round(v.ageMs / 1000);
    return {
      name: v.name,
      aliases: v.aliases,
      sysid: v.sysid,
      state,
      status: state === "online" ? STATUS.online : `${STATUS[state]} (last heard ${secs} s ago)`,
      shown: v.active,
      link: v.linkLabel,
      fleets: fleetsOf(v.link),
      firmware: v.firmware,
      ...(v.flavor && v.flavor !== "stock" ? { flavor: v.flavor } : {}),
      class: v.class,
      armed: v.armed,
      airborne: v.airborne,
      mode: v.mode,
      ...(v.sim ? { simulator: true } : {}),
      ...(telemetry
        ? {
            battery_pct: v.batteryRemaining,
            gps_fix: v.gpsFix,
            gps_sats: v.gpsSats,
            position: v.hasPosition ? { lat: v.lat, lon: v.lon, alt_rel_m: Math.round(v.altRel * 10) / 10 } : null,
          }
        : {}),
    };
  });
  // One vehicle the fleet list hasn't caught up with yet: the shown one still counts.
  if (shown && !rows.some((r) => r.sysid === shown.sysid)) {
    rows.unshift({
      name: dir.vehicleNames[shown.sysid] || `${shown.class ?? "vehicle"} ${shown.sysid}`,
      aliases: [],
      sysid: shown.sysid,
      state: "online",
      status: STATUS.online,
      shown: true,
      firmware: shown.firmware,
      ...(shown.flavor && shown.flavor !== "stock" ? { flavor: shown.flavor } : {}),
      class: shown.class,
      armed: shown.armed,
      mode: shown.mode,
    });
  }
  const linksWithVehicle = new Set(dir.vehicles.map((v) => v.link));
  for (const l of dir.links) {
    if (linksWithVehicle.has(l.url)) continue;
    const state: VehicleState = l.open ? "no_vehicle_heard" : "not_connected";
    rows.push({
      name: l.name || l.label,
      aliases: [l.boardName ?? "", l.name ? l.label : ""].filter((a) => a && a !== (l.name || l.label)),
      sysid: null,
      state,
      status: STATUS[state],
      shown: false,
      link: l.label,
      fleets: fleetsOf(l.url),
    });
  }
  // Names given in Name and colour to system ids not connected now.
  const named = new Set(rows.flatMap((r) => [r.name, ...r.aliases].map(norm)));
  for (const [id, name] of Object.entries(dir.vehicleNames)) {
    const sysid = Number(id);
    if (rows.some((r) => r.sysid === sysid) || named.has(norm(name))) continue;
    rows.push({ name, aliases: [], sysid, state: "not_connected", status: STATUS.not_connected, shown: false });
  }
  for (const r of rows) if (!r.fleets) delete r.fleets;
  return rows;
}

/** Letters accents can't be taken off (Norwegian ø and æ, German ß...). */
const FOLD: Record<string, string> = { ø: "o", æ: "ae", œ: "oe", ß: "ss", đ: "d", ł: "l", ı: "i" };

/** Lower case, no accents, single spaces, no quotes. */
export function norm(s: string): string {
  return s
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[øæœßđłı]/g, (c) => FOLD[c])
    .replace(/["'`«»“”‘’]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

export type Resolved = { vehicle: AiVehicle } | { ambiguous: AiVehicle[] } | { none: true };

const CONNECTED: VehicleState[] = ["online", "weak", "lost"];

/** Prefer one connected drone over remembered ones with the same name. */
function pick(hits: AiVehicle[]): Resolved | null {
  if (hits.length === 0) return null;
  if (hits.length === 1) return { vehicle: hits[0] };
  const live = hits.filter((h) => CONNECTED.includes(h.state));
  if (live.length === 1) return { vehicle: live[0] };
  return { ambiguous: hits };
}

/**
 * The drone the user means: a name or alias (any case, accents ignored), a
 * system id ("4", "#4", "system 4", "copter 4"), else the only name that
 * contains the words (or is contained in them).
 */
export function resolveVehicle(rows: AiVehicle[], query: string): Resolved {
  const q = norm(query);
  if (!q) return { none: true };
  const names = (r: AiVehicle) => [r.name, ...r.aliases].map(norm).filter(Boolean);
  const exact = pick(rows.filter((r) => names(r).includes(q)));
  if (exact) return exact;
  // A system id asked for: that id or nothing (never system 40 for "4").
  const id = /^(?:(?:system|sysid|sys|id|vehicle|drone|copter|multicopter|plane|rover|boat|sub|helicopter|heli|vtol|quadplane)\s*)?#?\s*(\d{1,3})$/.exec(q);
  if (id) return pick(rows.filter((r) => r.sysid === Number(id[1]))) ?? { none: true };
  const part = pick(rows.filter((r) => names(r).some((n) => n.length >= 3 && (within(n, q, false) || within(q, n, true)))));
  return part ?? { none: true };
}

const alnum = (c: string | undefined) => !!c && /[\p{L}\p{N}]/u.test(c);
const digit = (c: string | undefined) => !!c && /\d/.test(c);

/**
 * `needle` in `hay` starting at a word: "dav" in "david pi5", "egeland" in
 * "the egeland drone". A number never runs on ("df1" is not in "df10"), and
 * with `whole` the needle must end a word too.
 */
function within(hay: string, needle: string, whole: boolean): boolean {
  for (let i = hay.indexOf(needle); i >= 0; i = hay.indexOf(needle, i + 1)) {
    const end = i + needle.length;
    if (alnum(hay[i - 1])) continue;
    if (whole ? alnum(hay[end]) : digit(needle[needle.length - 1]) && digit(hay[end])) continue;
    return true;
  }
  return false;
}

/** The name to show for a system id (messages, results): the fleet's name, else "system N". */
export function nameOf(rows: AiVehicle[], sysid: number | null): string {
  if (sysid === null) return "unknown vehicle";
  return rows.find((r) => r.sysid === sysid)?.name ?? `system ${sysid}`;
}
