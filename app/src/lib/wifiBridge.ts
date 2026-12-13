// WiFi telemetry modules (ESP8266/ESP32 with MavESP8266, DroneBridge for
// ESP32): the types the core sends and pure helpers for the Setup page. The
// core checks and writes the settings (mavcraft-core wifi_bridge.rs); the
// checks here only mark fields while typing.

export type BridgeKind = "mav_esp" | "drone_bridge";
export type WifiMode = "ap" | "client";

export interface WifiSettings {
  mode: WifiMode;
  ap_ssid: string;
  ap_password: string;
  channel: number;
  baud: number;
  sta_ssid: string;
  sta_password: string;
  /** Dotted addresses; all three empty = the network hands one out (DHCP). */
  sta_ip: string;
  sta_gateway: string;
  sta_subnet: string;
}

export interface DroneBridgeInfo {
  mode: number | null;
  channel: number | null;
  baud: number | null;
}

export interface WifiBridgeView {
  sysid: number;
  kind: BridgeKind | null;
  heard_ms: number | null;
  loaded: boolean;
  settings: WifiSettings | null;
  ip: string | null;
  version: string | null;
  gcs_port: number | null;
  local_port: number | null;
  lost_vehicle_pct: number | null;
  lost_gcs_pct: number | null;
  restarting: boolean;
  dronebridge: DroneBridgeInfo | null;
}

export interface WifiWriteResult {
  written: string[];
  restarted: boolean;
}

/** Same limits as the core: 15 characters kept, WPA2 needs 8 or none. */
export const MAX_TEXT = 15;
export const MIN_PASSWORD = 8;
/** Mission Planner's lists. A value the module already has outside them is kept as an option. */
export const CHANNELS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
export const BAUDS = [1200, 2400, 4800, 9600, 19200, 38400, 57600, 115200, 921600];

/** The list with `current` added in order, when it isn't in it. */
export function withCurrent(list: number[], current: number): number[] {
  return list.includes(current) ? list : [...list, current].sort((a, b) => a - b);
}
/** DroneBridge's own web page, in its access point mode. */
export const DRONEBRIDGE_URL = "http://192.168.2.1";

export type Field = keyof WifiSettings;
export type FieldError = "required" | "tooLong" | "ascii" | "passwordShort" | "ip" | "ipPartial";

const printable = (s: string) => /^[\x20-\x7e]*$/.test(s);

function textError(s: string, required: boolean): FieldError | null {
  if (required && s.trim() === "") return "required";
  if (!printable(s)) return "ascii";
  if (s.length > MAX_TEXT) return "tooLong";
  return null;
}

function passwordError(s: string): FieldError | null {
  if (s === "") return null;
  if (!printable(s)) return "ascii";
  if (s.length > MAX_TEXT) return "tooLong";
  if (s.length < MIN_PASSWORD) return "passwordShort";
  return null;
}

export function validIp(s: string): boolean {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s.trim());
  return !!m && m.slice(1).every((o) => Number(o) <= 255 && String(Number(o)) === o);
}

/** What is wrong with each field, if anything. */
export function fieldErrors(s: WifiSettings): Partial<Record<Field, FieldError>> {
  const out: Partial<Record<Field, FieldError>> = {};
  const put = (f: Field, e: FieldError | null) => {
    if (e) out[f] = e;
  };
  put("ap_ssid", textError(s.ap_ssid, true));
  put("ap_password", passwordError(s.ap_password));
  const client = s.mode === "client";
  put("sta_ssid", textError(s.sta_ssid, client));
  put("sta_password", client ? passwordError(s.sta_password) : textError(s.sta_password, false));
  const ips: Field[] = ["sta_ip", "sta_gateway", "sta_subnet"];
  for (const f of ips) {
    const v = (s[f] as string).trim();
    if (v !== "" && !validIp(v)) out[f] = "ip";
  }
  const set = ips.filter((f) => (s[f] as string).trim() !== "");
  if (set.length > 0 && set.length < 3) for (const f of ips) if ((s[f] as string).trim() === "" && !out[f]) out[f] = "ipPartial";
  return out;
}

/** Fields that differ, in page order. */
export function changedFields(a: WifiSettings, b: WifiSettings): Field[] {
  const order: Field[] = ["mode", "ap_ssid", "ap_password", "channel", "sta_ssid", "sta_password", "sta_ip", "sta_gateway", "sta_subnet", "baud"];
  // Names and passwords are compared exactly (a trailing space is a change);
  // only addresses are trimmed.
  const ip = new Set<Field>(["sta_ip", "sta_gateway", "sta_subnet"]);
  return order.filter((f) => (ip.has(f) ? String(a[f]).trim() !== String(b[f]).trim() : a[f] !== b[f]));
}

/**
 * Why the link through the module will need attention after the restart:
 * `network` when the computer has to join another network (or find the
 * module on one), `baud` when the flight controller's port must match.
 */
export function afterRestart(a: WifiSettings, b: WifiSettings): ("network" | "baud")[] {
  const out: ("network" | "baud")[] = [];
  const net: Field[] = b.mode === "client" ? ["mode", "sta_ssid", "sta_password", "sta_ip"] : ["mode", "ap_ssid", "ap_password", "channel"];
  if (net.some((f) => a[f] !== b[f])) out.push("network");
  if (a.baud !== b.baud) out.push("baud");
  return out;
}

/** "ab••••••" style mask for showing a password in the review. */
export function maskPassword(s: string): string {
  return s === "" ? "" : "•".repeat(s.length);
}
