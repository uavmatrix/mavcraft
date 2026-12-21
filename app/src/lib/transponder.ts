// ADS-B transponder (ADS-B out): the top bar squawk chip's state, polled from
// the core while the vehicle has a transponder set up, and the pure helpers the
// chip and the Setup page use. What the driver accepts comes from the core
// (`controllable`); the UI never guesses it.
import { create } from "zustand";
import { core, inTauri, type Firmware } from "./core";

export type XpdrMode = "standby" | "on" | "alt";
export type Emergency = "none" | "general" | "lifeguard" | "minimum_fuel" | "no_comm" | "unlawful_interference" | "downed";
export type XpdrKind = "none" | "off" | "uavionix_mavlink" | "sagetech" | "uavionix_ucp" | "sagetech_mxs" | "unknown";

export interface XpdrControl {
  /** Four octal digits read as a decimal number: 7000 is code 7000. */
  squawk: number;
  mode: XpdrMode;
  emergency: Emergency;
  ident: boolean;
}

export interface XpdrStatus {
  age_ms: number;
  stale: boolean;
  squawk: number;
  mode: XpdrMode | null;
  state: number;
  ident: boolean;
  on_ground: boolean;
  interrogated: boolean;
  nic: number;
  nacp: number;
  temp_c: number;
  fault: number;
  flight_id: string;
}

export interface XpdrHealth {
  age_ms: number;
  stale: boolean;
  ok: boolean;
  tx_fail: boolean;
  rx_fail: boolean;
}

export interface TransponderView {
  sysid: number;
  kind: XpdrKind;
  controllable: boolean;
  status: XpdrStatus | null;
  health: XpdrHealth | null;
  commanded: { control: XpdrControl; age_ms: number } | null;
  ident_active: boolean;
}

type Params = Record<string, { value: number } | undefined>;

// ------------------------------------------------------------------ codes

/** Four digits 0 to 7. */
export function validSquawk(code: number): boolean {
  if (!Number.isInteger(code) || code < 0 || code > 7777) return false;
  return String(code)
    .split("")
    .every((d) => Number(d) <= 7);
}

export const fmtSquawk = (code: number) => String(Math.max(0, Math.round(code))).padStart(4, "0");

/** Squawks that tell ATC there is an emergency. */
export const EMERGENCY_SQUAWKS: Record<number, Emergency> = { 7500: "unlawful_interference", 7600: "no_comm", 7700: "general" };

/**
 * The squawk that goes with an emergency status. Lifeguard, minimum fuel and
 * downed aircraft are sent as an ADS-B status only and keep the squawk.
 */
export function squawkFor(e: Emergency): number | null {
  if (e === "general") return 7700;
  if (e === "no_comm") return 7600;
  if (e === "unlawful_interference") return 7500;
  return null;
}

export const EMERGENCIES: Emergency[] = ["general", "no_comm", "minimum_fuel", "lifeguard", "downed", "unlawful_interference"];

/** Conspicuity codes offered as one-click buttons (VFR US / VFR Europe). */
export const VFR_CODES = [1200, 7000] as const;

/** True for a squawk that is not one of the emergency codes. */
const normalSquawk = (code: number | null | undefined): code is number => code !== null && code !== undefined && !(code in EMERGENCY_SQUAWKS);

// The squawk each vehicle had before its emergency, by system id. Kept here and
// not in the popover, which closes on any click beside it.
const beforeEmergency = new Map<number, number>();

/** An emergency code is about to replace `shown`: keep it to go back to. */
export function rememberSquawk(sysid: number, shown: number | null): void {
  if (normalSquawk(shown)) beforeEmergency.set(sysid, shown);
}

/** The vehicle went back to a normal squawk: the kept one no longer applies. */
export const forgetSquawk = (sysid: number) => void beforeEmergency.delete(sysid);

/** Drop the codes of vehicles that are gone: another one can come with the same id. */
export function keepSquawksOf(present: ReadonlySet<number>): void {
  for (const id of beforeEmergency.keys()) if (!present.has(id)) beforeEmergency.delete(id);
}

/**
 * The squawk to go back to when an emergency ends: the shown one (an emergency
 * without its own code keeps it), the one from before, the parameter, else VFR.
 */
export function squawkAfterEmergency(sysid: number, shown: number | null, param: number | undefined): number {
  if (normalSquawk(shown)) return shown;
  const before = beforeEmergency.get(sysid);
  if (before !== undefined) return before;
  return normalSquawk(param) ? param : VFR_CODES[1];
}

/**
 * Type a digit into a squawk being entered. `entry` holds the digits typed
 * so far (0 to 4); typing past four starts again. Digits 8 and 9 are ignored.
 */
export function typeDigit(entry: string, d: string): string {
  if (!/^[0-7]$/.test(d)) return entry;
  return entry.length >= 4 ? d : entry + d;
}

// ------------------------------------------------------------------ chip

export type ChipTone = "ok" | "warn" | "bad" | "off";

export interface ChipState {
  /** Show the chip at all. */
  show: boolean;
  squawk: number | null;
  mode: XpdrMode | null;
  tone: ChipTone;
  /** Short reason for a warn/bad tone, as an i18n key under `transponder.why.`. */
  why: string | null;
  /** The numbers come from the transponder (true) or what was sent / the parameter. */
  reported: boolean;
}

/** Mode from ADSB_RF_SELECT for drivers without live control: bit 1 is transmit. */
export function paramMode(params: Params): XpdrMode | null {
  const rf = params.ADSB_RF_SELECT?.value;
  if (rf === undefined) return null;
  return (rf & 2) !== 0 ? "alt" : "standby";
}

/** Fault bits worth an amber chip, by i18n key. */
export function faultKeys(fault: number): string[] {
  const out: string[] = [];
  if (fault & 64) out.push("txFail");
  if (fault & 32) out.push("gpsUnavail");
  if (fault & 16) out.push("gpsNoPos");
  if (fault & 128) out.push("maintenance");
  return out;
}

/** What the top bar chip shows. */
export function chipState(v: TransponderView | null, params: Params, fw: Firmware | null | undefined): ChipState {
  const hidden: ChipState = { show: false, squawk: null, mode: null, tone: "off", why: null, reported: false };
  if (fw !== "ardupilot") return hidden;
  const type = params.ADSB_TYPE?.value;
  if (!type) return hidden;
  // RF_SELECT without Rx: the driver turns the transponder off.
  if (!v || v.kind === "none" || v.kind === "off") return hidden;
  const fresh = v.status && !v.status.stale ? v.status : null;
  if (v.controllable) {
    const cmd = v.commanded?.control ?? null;
    const known = reportedState(v);
    const squawk = known?.squawk ?? cmd?.squawk ?? params.ADSB_SQUAWK?.value ?? null;
    const mode = known ? known.mode : (cmd?.mode ?? null);
    const reported = !!known;
    const emergency = cmd && cmd.emergency !== "none";
    const faults = fresh ? faultKeys(fresh.fault) : [];
    if (emergency || (squawk !== null && squawk in EMERGENCY_SQUAWKS)) return { show: true, squawk, mode, tone: "bad", why: "emergency", reported };
    if (v.status && !fresh) return { show: true, squawk, mode, tone: "warn", why: "stale", reported };
    if (!fresh) return { show: true, squawk, mode, tone: "warn", why: "noStatus", reported };
    if (faults.length) return { show: true, squawk, mode, tone: "warn", why: faults[0], reported };
    if (mode === "standby") return { show: true, squawk, mode, tone: "off", why: "standby", reported };
    return { show: true, squawk, mode, tone: "ok", why: null, reported };
  }
  // uAvionix MAVLink / Sagetech: squawk and transmit come from parameters.
  const sq = params.ADSB_SQUAWK?.value;
  const squawk = sq === undefined ? null : sq;
  const mode = paramMode(params);
  const h = v.health && !v.health.stale ? v.health : null;
  if (squawk !== null && squawk in EMERGENCY_SQUAWKS) return { show: true, squawk, mode, tone: "bad", why: "emergency", reported: false };
  if (h && (h.tx_fail || h.rx_fail)) return { show: true, squawk, mode, tone: "warn", why: h.tx_fail ? "txFail" : "rxFail", reported: false };
  if (mode === "standby") return { show: true, squawk, mode, tone: "off", why: "txOff", reported: false };
  if (v.kind === "uavionix_mavlink" && !h) return { show: true, squawk, mode, tone: "warn", why: "noHealth", reported: false };
  return { show: true, squawk, mode, tone: "ok", why: null, reported: false };
}

/**
 * The squawk and mode the transponder reports, when it does: a UCP transponder
 * fills them in; ArduPilot's Sagetech MX driver reports only faults.
 */
export function reportedState(v: TransponderView | null): XpdrStatus | null {
  if (!v || v.kind !== "uavionix_ucp") return null;
  return v.status && !v.status.stale ? v.status : null;
}

/**
 * The full control state to send when one thing changes: what the transponder
 * reports, else what was last sent. `null` when neither is known yet and the
 * change does not give both squawk and mode.
 */
export function nextControl(v: TransponderView | null, change: Partial<XpdrControl>, params: Params = {}): XpdrControl | null {
  const known = reportedState(v);
  const cmd = v?.commanded?.control ?? null;
  // The MX driver keeps ADSB_SQUAWK and its operating squawk in step.
  const squawk = change.squawk ?? known?.squawk ?? cmd?.squawk ?? (v?.kind === "sagetech_mxs" ? params.ADSB_SQUAWK?.value : undefined);
  const mode = change.mode ?? known?.mode ?? cmd?.mode;
  if (squawk === undefined || mode === undefined || mode === null) return null;
  return { squawk, mode, emergency: change.emergency ?? cmd?.emergency ?? "none", ident: change.ident ?? false };
}

// ---------------------------------------------------------------- ICAO address

/** ICAO 24-bit address as six hex digits. */
export const fmtIcao = (n: number) => (n >>> 0).toString(16).toUpperCase().padStart(6, "0");

/** Parse six hex digits (an optional 0x); null when it is not a usable address. */
export function parseIcao(s: string): number | null {
  const m = s.trim().replace(/^0x/i, "");
  if (!/^[0-9a-f]{1,6}$/i.test(m)) return null;
  const n = parseInt(m, 16);
  return n > 0 && n < 0xffffff ? n : null;
}

/**
 * A random address for testing. Real aircraft get theirs from the aviation
 * authority with the registration. Avoids 0 and all-ones, which mean "none".
 */
export function randomIcao(rand: () => number = Math.random): number {
  for (;;) {
    const n = Math.floor(rand() * 0x1000000);
    if (n > 0 && n < 0xffffff) return n;
  }
}

/** ArduPilot builds the callsign from "ARDU" and the address' last four hex digits. */
export const defaultCallsign = (icao: number) => `ARDU${fmtIcao(icao).slice(2)}`;

// ------------------------------------------------------------------ poll

interface XpdrStore {
  view: TransponderView | null;
}

export const useTransponder = create<XpdrStore>(() => ({ view: null }));

/** Refresh rate while the chip is shown; the vehicle reports about once a second. */
export const POLL_MS = 1000;

let users = 0;
let timer: ReturnType<typeof setInterval> | null = null;

async function poll() {
  try {
    const view = await core.transponder();
    const prev = useTransponder.getState().view;
    if (!prev || JSON.stringify(prev) !== JSON.stringify(view)) useTransponder.setState({ view });
  } catch {
    // No core (browser preview) or the link went away: keep the last view.
  }
}

/** Keep the transponder state fresh while something shows it. Returns the stop. */
export function watchTransponder(): () => void {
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

/** Poll once now (after a change, so the chip catches up quickly). */
export const refreshTransponder = () => void poll();
