// Remote ID (Open Drone ID): the operator's saved setup, which the core sends
// once a second to every vehicle with Remote ID (operator location, operator
// id, description, and the aircraft id per vehicle), the top bar chip's state,
// and the pure helpers the chip and the Setup page use. The core checks the
// ids again before it sends them; these copies give instant feedback while
// typing.
import { create } from "zustand";
import { core, inTauri } from "./core";
import { parseMeasureText, parseNumberText } from "./numberText";
import { definePrefs } from "./prefs";

export type Region = "faa" | "eu" | "other";
export type LocationSource = "live" | "takeoff" | "fixed";
export type IdProblem = "too_long" | "bad_chars" | "format" | "checksum";
export type LocationProblem = "no_fix" | "stale" | "no_home" | "not_set";
export type RidLevel = "off" | "ok" | "warn" | "error";

export interface BasicId {
  sysid: number;
  /** 1 serial number, 2 CAA registration, 3 UTM assigned UUID, 4 specific session id. */
  id_type: number;
  /** Aircraft type, 0 to 15 (MAV_ODID_UA_TYPE). */
  ua_type: number;
  uas_id: string;
}

/** What the core takes (`remote_id::Settings`). */
export interface RidSettings {
  enabled: boolean;
  region: Region;
  location: LocationSource;
  fixed: { lat: number; lon: number; alt: number | null } | null;
  operator_id: string;
  self_id: string;
  eu_category: number;
  eu_class: number;
  basic_ids: BasicId[];
}

export interface RemoteIdView {
  sysid: number;
  level: RidLevel;
  fitted: boolean;
  enabled: boolean;
  params: { enable: number | null; mav_port: number | null; can_driver: number | null; enforce: boolean; px4_arm: number | null } | null;
  arm_status: { good: boolean; error: string; age_ms: number; stale: boolean } | null;
  location: { source: LocationSource; lat: number | null; lon: number | null; alt: number | null; problem: LocationProblem | null } | null;
  operator_id: string | null;
  operator_id_problem: IdProblem | null;
  basic_id: BasicId | null;
  basic_id_problem: IdProblem | null;
  self_id: string;
  sent_age_ms: number | null;
  vehicle_says: string | null;
  suggested_ua_type: number;
}

// ------------------------------------------------------------------ prefs

/** A first guess at the rules from the computer's time zone; the operator can change it. */
export function regionFromTimeZone(tz: string | undefined): Region {
  if (!tz) return "other";
  if (tz.startsWith("Europe/")) return "eu";
  if (/^(America\/(New_York|Chicago|Denver|Phoenix|Los_Angeles|Anchorage|Detroit|Boise|Indiana|Kentucky|North_Dakota|Juneau|Sitka|Nome|Adak|Menominee|Metlakatla|Yakutat|Puerto_Rico)|Pacific\/Honolulu|US\/)/.test(tz)) return "faa";
  return "other";
}

const zone = (() => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone;
  } catch {
    return undefined;
  }
})();

export const useRidPrefs = definePrefs("remoteId", {
  /** Send to vehicles with Remote ID. Vehicles without it get nothing. */
  enabled: true,
  region: regionFromTimeZone(zone) as Region,
  location: "live" as LocationSource,
  /** Fixed operator location; NaN when not set. */
  fixedLat: NaN,
  fixedLon: NaN,
  /** Metres above sea level; NaN when unknown. */
  fixedAlt: NaN,
  operatorId: "",
  selfId: "",
  euCategory: 0,
  euClass: 0,
  basicIds: [] as BasicId[],
});

type Prefs = ReturnType<typeof useRidPrefs.getState>;

const num = (v: number) => typeof v === "number" && Number.isFinite(v);

/** The point as typed (decimal point or comma), or which part of it is wrong. No altitude is NaN. */
export function typedPoint(lat: string, lon: string, alt: string): { fixedLat: number; fixedLon: number; fixedAlt: number } | "point" | "alt" {
  const fixedLat = parseNumberText(lat);
  const fixedLon = parseNumberText(lon);
  if (fixedLat === null || fixedLon === null || !validLatLon(fixedLat, fixedLon)) return "point";
  const fixedAlt = alt.trim() === "" ? NaN : parseMeasureText(alt);
  return fixedAlt === null ? "alt" : { fixedLat, fixedLon, fixedAlt };
}

/** The core's settings from the saved prefs. */
export function settingsFrom(p: Omit<Prefs, "set" | "reset">): RidSettings {
  const fixed = num(p.fixedLat) && num(p.fixedLon) && validLatLon(p.fixedLat, p.fixedLon) ? { lat: p.fixedLat, lon: p.fixedLon, alt: num(p.fixedAlt) ? p.fixedAlt : null } : null;
  return {
    enabled: p.enabled,
    region: p.region,
    location: p.location,
    fixed,
    operator_id: p.operatorId,
    self_id: p.selfId,
    eu_category: p.euCategory,
    eu_class: p.euClass,
    basic_ids: Array.isArray(p.basicIds) ? p.basicIds : [],
  };
}

export const validLatLon = (lat: number, lon: number) => lat >= -90 && lat <= 90 && lon >= -180 && lon <= 180 && !(lat === 0 && lon === 0);

/** The FAA wants the operator's live position; other places allow takeoff or a fixed point. */
export const effectiveLocation = (region: Region, location: LocationSource): LocationSource => (region === "faa" ? "live" : location);

/** Replace (or add) one vehicle's aircraft id; an empty id removes it. */
export function withBasicId(list: BasicId[], b: BasicId): BasicId[] {
  const rest = list.filter((x) => x.sysid !== b.sysid);
  return b.uas_id.trim() ? [...rest, { ...b, uas_id: b.uas_id.trim() }].sort((a, c) => a.sysid - c.sysid) : rest;
}

let pushing = false;

/** Hand the saved setup to the core now and on every change (main window). */
export function startRemoteIdBridge(): () => void {
  if (pushing || !inTauri) return () => {};
  pushing = true;
  const push = () => void core.remoteIdConfigure(settingsFrom(useRidPrefs.getState())).catch(() => {});
  push();
  const unsub = useRidPrefs.subscribe(push);
  return () => {
    unsub();
    pushing = false;
  };
}

// ------------------------------------------------------------------ ids

const BASE36 = "0123456789abcdefghijklmnopqrstuvwxyz";

/** Luhn mod 36 check character, as EU operator registration numbers use. */
export function luhn36(s: string): string | null {
  let factor = 2;
  let sum = 0;
  for (const c of [...s].reverse()) {
    const i = BASE36.indexOf(c);
    if (i < 0) return null;
    const v = i * factor;
    factor = factor === 2 ? 1 : 2;
    sum += Math.floor(v / 36) + (v % 36);
  }
  return BASE36[(36 - (sum % 36)) % 36];
}

const printable = (s: string) => /^[\x21-\x7e]*$/.test(s);

/**
 * An EU-format operator number split into its 16 public and 3 secret
 * characters, in canonical case (country in capitals, the rest lower case),
 * or null. EU and UK ("GBR") numbers share the format: the country, 12
 * characters and a check character, then the 3 secret characters, typed with
 * "-", a space or nothing in between.
 */
function euStyleParts(s: string): { pub: string; secret: string } | null {
  const m = /^([A-Za-z]{3})([0-9A-Za-z]{13})[- ]?([0-9A-Za-z]{3})$/.exec(s);
  if (!m) return null;
  return { pub: m[1].toUpperCase() + m[2].toLowerCase(), secret: m[3].toLowerCase() };
}

/**
 * Loosely shaped like an EU/UK number with (part of) its secret part: country
 * letters, about 13 characters, then "-" or a space and a few more, or 3
 * letters and 14 to 17 letters/digits run together.
 */
function looksEuStyle(s: string): boolean {
  if (!/^[A-Za-z]{3}/.test(s)) return false;
  const i = s.search(/[- ]/);
  if (i >= 0) return i >= 15 && i <= 17 && s.length - i - 1 >= 1 && s.length - i - 1 <= 5;
  return /^[A-Za-z]{3}[0-9A-Za-z]{14,17}$/.test(s);
}

/**
 * What is wrong with an operator id as typed, or null. An EU or UK number's 3
 * secret characters are checked but never broadcast, whatever region is
 * picked and however the number was typed.
 */
export function operatorIdProblem(region: Region, typed: string): IdProblem | null {
  const s = typed.trim();
  if (!s) return null;
  const eu = euStyleParts(s);
  if (eu) return luhn36(eu.pub.slice(3, 15) + eu.secret) === eu.pub[15] ? null : "checksum";
  // Shaped like an EU/UK number but malformed: sending it as typed could
  // give away all or part of the secret.
  if (looksEuStyle(s)) return "format";
  if (!printable(s)) return "bad_chars";
  if (region === "eu") return "format";
  return s.length > 20 ? "too_long" : null;
}

/** The part of an operator id that is broadcast. */
export function operatorIdBroadcast(region: Region, typed: string): string | null {
  const s = typed.trim();
  if (!s || operatorIdProblem(region, s)) return null;
  return euStyleParts(s)?.pub ?? s;
}

/**
 * What is wrong with an aircraft id, or null. A serial number (type 1) is the
 * ANSI/CTA-2063-A form: 4-character manufacturer code, one length character
 * (1-9, A-F for 10-15), then that many characters, without O and I.
 */
export function uasIdProblem(idType: number, id: string): IdProblem | null {
  if (!id || idType < 1 || idType > 4) return "format";
  if (id.length > 20) return "too_long";
  if (!printable(id)) return "bad_chars";
  if (idType === 1) {
    if (!/^[0-9A-HJ-NP-Z]+$/.test(id) || id.length < 6) return "format";
    const n = parseInt(id[4], 16);
    if (!(n > 0) || id.length !== 5 + n) return "format";
  }
  return null;
}

/** The description as broadcast: printable ASCII, up to 23 characters. */
export const cleanSelfId = (s: string) => s.trim().replace(/[^\x20-\x7e]/g, "").slice(0, 23);

export const ID_TYPES = [1, 2, 3, 4] as const;
/** Aircraft types in the order people look for them. */
export const UA_TYPES = [2, 1, 4, 6, 8, 9, 10, 12, 11, 7, 3, 5, 13, 14, 15, 0] as const;
export const EU_CATEGORIES = [0, 1, 2, 3] as const;
export const EU_CLASSES = [0, 1, 2, 3, 4, 5, 6, 7] as const;

// ------------------------------------------------------------------ checks

export type CheckTone = "ok" | "warn" | "bad";

export interface Check {
  /** i18n key under `remoteId.check.` */
  id: "transmitter" | "location" | "operator" | "aircraft" | "sending";
  tone: CheckTone;
  /** i18n key under `remoteId.why.`, and its variables. */
  why: string;
  vars?: Record<string, unknown>;
}

/** The checklist the chip's popover and the Setup page show. */
export function checks(v: RemoteIdView): Check[] {
  const out: Check[] = [];
  const a = v.arm_status;
  out.push(
    !a
      ? { id: "transmitter", tone: "bad", why: "noTransmitter" }
      : a.stale
        ? { id: "transmitter", tone: "bad", why: "transmitterQuiet" }
        : a.good
          ? { id: "transmitter", tone: "ok", why: "goodToArm" }
          : { id: "transmitter", tone: "bad", why: "transmitterSays", vars: { error: a.error || "?" } },
  );
  const l = v.location;
  out.push(!l ? { id: "location", tone: "bad", why: "no_fix" } : l.problem ? { id: "location", tone: "bad", why: l.problem } : { id: "location", tone: "ok", why: `src.${l.source}` });
  out.push(
    v.operator_id_problem
      ? { id: "operator", tone: "bad", why: `id.${v.operator_id_problem}` }
      : v.operator_id
        ? { id: "operator", tone: "ok", why: "value", vars: { value: v.operator_id } }
        : { id: "operator", tone: "warn", why: "notSet" },
  );
  out.push(
    v.basic_id_problem
      ? { id: "aircraft", tone: "warn", why: `id.${v.basic_id_problem}` }
      : v.basic_id
        ? { id: "aircraft", tone: "ok", why: "value", vars: { value: v.basic_id.uas_id } }
        : { id: "aircraft", tone: "warn", why: "fromTransmitter" },
  );
  out.push(
    !v.enabled
      ? { id: "sending", tone: "bad", why: "sendingOff" }
      : v.sent_age_ms !== null && v.sent_age_ms <= 4000
        ? { id: "sending", tone: "ok", why: "sendingOk" }
        : { id: "sending", tone: "bad", why: "notSending" },
  );
  return out;
}

export interface ChipState {
  show: boolean;
  tone: "ok" | "warn" | "bad";
  /** The first problem, as a Check, for the tooltip. */
  first: Check | null;
}

export function chipState(v: RemoteIdView | null): ChipState {
  if (!v || !v.fitted || v.level === "off") return { show: false, tone: "ok", first: null };
  const c = checks(v);
  const first = c.find((x) => x.tone === "bad") ?? c.find((x) => x.tone === "warn") ?? null;
  return { show: true, tone: v.level === "error" ? "bad" : v.level === "warn" ? "warn" : "ok", first };
}

// ------------------------------------------------------------------ poll

export const useRemoteId = create<{ view: RemoteIdView | null }>(() => ({ view: null }));

export const POLL_MS = 1000;

let users = 0;
let timer: ReturnType<typeof setInterval> | null = null;

async function poll() {
  try {
    const view = await core.remoteId();
    const prev = useRemoteId.getState().view;
    if (!prev || JSON.stringify(prev) !== JSON.stringify(view)) useRemoteId.setState({ view });
  } catch {
    // No core (browser preview) or the link went away: keep the last view.
  }
}

/** Keep the Remote ID state fresh while something shows it. Returns the stop. */
export function watchRemoteId(): () => void {
  users++;
  if (!timer && inTauri) {
    void poll();
    timer = setInterval(() => void poll(), POLL_MS);
  }
  return () => {
    users--;
    if (users <= 0 && timer) {
      clearInterval(timer);
      timer = null;
      users = 0;
    }
  };
}

export const refreshRemoteId = () => void poll();
