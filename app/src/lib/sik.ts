// SiK telemetry radios (3DR, Holybro, RFD900): the bridge to the core's
// command-mode session, the page's store, and the pure helpers that turn the
// page's edits into a write and its review list. The safety checks (ranges,
// both radios matching, write order and rollback) are in mavcraft-core's
// `sik` module; this file only prepares what the user sees.
import { invoke } from "./vehicleInvoke";
import { listen } from "@tauri-apps/api/event";
import { create } from "zustand";
import { inTauri } from "./core";
import { definePrefs } from "./prefs";

export interface Register {
  bank: string;
  index: number;
  name: string;
  value: number;
}

export interface RadioInfo {
  banner: string;
  board: number | null;
  band: number | null;
  registers: Register[];
  hasKey: boolean;
}

export type SpecKind = { kind: "number"; min: number; max: number } | { kind: "bool" } | { kind: "choice"; values: number[] };

export type Spec = SpecKind & { mustMatch: boolean; readOnly: boolean; unit: string };

export interface Limits {
  maxTxPower: number;
  /** Allowed frequency range in kHz for the band. */
  freqKhz: [number, number] | null;
}

export interface Radios {
  port: string;
  baud: number;
  local: RadioInfo;
  remote: RadioInfo | null;
  paused: string | null;
  specs: Record<string, Spec>;
  localLimits: Limits;
  remoteLimits: Limits | null;
}

export interface LinkReport {
  rssi: number;
  remrssi: number;
  noise: number;
  remnoise: number;
  packets: number;
  rxerrors: number;
  fixed: number;
  txbuf: number | null;
  temperature: number | null;
}

export type RadioStatus = LinkReport & { url: string };

/** The report of the radio on `link`. A replayed log's reports come from no link. */
export const reportFor = (all: RadioStatus[], link: string | null): RadioStatus | null => all.find((x) => x.url === link) ?? all.find((x) => !x.url) ?? null;

export interface Changes {
  local: Record<string, number>;
  remote: Record<string, number>;
  allowMismatch?: boolean;
  key?: string;
}

export type WriteStep = "writeAir" | "writeGround" | "reboot" | "waitLink" | "restore";
export type FlashProgress =
  | { stage: "bootloader" | "erase" | "reboot" }
  | { stage: "program" | "verify"; done: number; total: number };

export type SikEvent = { kind: "step"; step: WriteStep } | { kind: "flash"; progress: FlashProgress };

/** The pretend port of the simulated radios (Demo mode). */
export const DEMO_PORT = "demo";

/** The port the radio page offers first: the one picked last time if it is
 *  still there, else the vehicle link's port, else in Demo mode the demo
 *  radios (a computer's built-in serial port is no radio), else the first port. */
export function defaultRadioPort(saved: string, ports: string[], linkPort: string | null, demo: boolean): string {
  if (saved && (ports.includes(saved) || (saved === DEMO_PORT && demo))) return saved;
  if (linkPort) return linkPort;
  if (demo) return DEMO_PORT;
  return ports[0] ?? "";
}

export const sik = {
  open: (port: string, baud: number) => invoke<Radios>("sik_open", { port, baud }),
  read: () => invoke<Radios>("sik_read"),
  report: () => invoke<LinkReport | null>("sik_report"),
  write: (changes: Changes) => invoke<Radios>("sik_write", { changes }),
  flash: (file?: string) => invoke<Radios>("sik_flash", { file }),
  pickFile: () => invoke<string | null>("sik_pick_file"),
  cancel: () => invoke<void>("sik_cancel"),
  close: () => invoke<void>("sik_close"),
  radioStatus: () => invoke<RadioStatus[]>("radio_status"),
};

export const useSikPrefs = definePrefs("sik", { port: "", baud: 57600 });

/** Settings both radios must share, in the order the page lists them. */
export const LINK_ORDER = ["NETID", "AIR_SPEED", "MIN_FREQ", "MAX_FREQ", "NUM_CHANNELS", "ECC", "MAX_WINDOW", "MANCHESTER", "ENCRYPTION_LEVEL"];
/** Settings each radio has its own value for. */
export const PER_RADIO_ORDER = ["TXPOWER", "SERIAL_SPEED", "MAVLINK", "OPPRESEND", "RTSCTS", "DUTY_CYCLE", "LBT_RSSI", "ANT_MODE"];

/** One live sample for the graphs, in dBm. */
export interface Sample {
  t: number;
  rssi: number;
  remrssi: number;
  noise: number;
  remnoise: number;
}

export const HISTORY = 120;

/** The page's working copy: edits to link settings go to both radios. */
export interface Draft {
  link: Record<string, number>;
  local: Record<string, number>;
  remote: Record<string, number>;
  key?: string;
}

export const emptyDraft = (): Draft => ({ link: {}, local: {}, remote: {} });

interface SikStore {
  radios: Radios | null;
  busy: "open" | "read" | "write" | "flash" | "close" | null;
  step: WriteStep | null;
  flash: FlashProgress | null;
  draft: Draft;
  reviewing: boolean;
  /** Last live report (ATI7 in setup, RADIO_STATUS otherwise). */
  report: LinkReport | null;
  history: Sample[];
  set: (p: Partial<SikStore>) => void;
}

export const useSik = create<SikStore>((set) => ({
  radios: null,
  busy: null,
  step: null,
  flash: null,
  draft: emptyDraft(),
  reviewing: false,
  report: null,
  history: [],
  set: (p) => set(p),
}));

let pages = 0;
/** The radio page is on screen. The returned function ends that: leaving the
 *  page gives the port back to the MAVLink link. */
export function sikPageShown(): () => void {
  pages += 1;
  return () => {
    pages -= 1;
    if (pages > 0 || !useSik.getState().radios) return;
    useSik.getState().set({ radios: null, draft: emptyDraft(), reviewing: false });
    void sik.close().catch(() => {});
  };
}

/** Open a setup session. When the page was left meanwhile it is closed again:
 *  nothing else would, and the vehicle link on that port stays paused. */
export async function openRadios(port: string, baud: number): Promise<void> {
  const radios = await sik.open(port, baud);
  if (pages > 0) useSik.getState().set({ radios, draft: emptyDraft(), reviewing: false, history: [], report: null });
  else await sik.close();
}

/** Show what a read, write or firmware update found, unless leaving the page
 *  has closed the session since. */
export function keepRadios(radios: Radios, more: Partial<SikStore> = {}) {
  if (useSik.getState().radios) useSik.getState().set({ radios, ...more });
}

let started = false;
/** Follow write and firmware progress from the core. */
export async function startSikBridge() {
  if (started || !inTauri) return;
  started = true;
  await listen<SikEvent>("sik", ({ payload: e }) => {
    if (e.kind === "step") useSik.getState().set({ step: e.step });
    else useSik.getState().set({ flash: e.progress });
  });
}

/** SiK RSSI (0..255) to dBm, from the SiK documentation. */
export function dbm(raw: number): number {
  return raw / 1.9 - 127;
}

/** Add a report to the graph history (two minutes at one sample a second). */
export function pushSample(history: Sample[], r: LinkReport, t: number): Sample[] {
  const s: Sample = { t, rssi: dbm(r.rssi), remrssi: dbm(r.remrssi), noise: dbm(r.noise), remnoise: dbm(r.remnoise) };
  const out = history.length >= HISTORY ? history.slice(history.length - HISTORY + 1) : history.slice();
  out.push(s);
  return out;
}

export function regValue(info: RadioInfo | null | undefined, name: string): number | undefined {
  return info?.registers.find((r) => r.name === name)?.value;
}

/** Link settings in page order (known ones first, then any other must-match ones). */
export function linkFields(r: Radios): string[] {
  const names = new Set(r.local.registers.map((x) => x.name));
  const extra = [...names].filter((n) => r.specs[n]?.mustMatch && !LINK_ORDER.includes(n));
  return [...LINK_ORDER.filter((n) => names.has(n)), ...extra];
}

/** Per-radio settings in page order; registers the core doesn't know go last. */
export function perRadioFields(r: Radios): string[] {
  const names = new Set([...r.local.registers, ...(r.remote?.registers ?? [])].map((x) => x.name));
  const known = PER_RADIO_ORDER.filter((n) => names.has(n));
  const other = [...names].filter((n) => !r.specs[n]?.mustMatch && !r.specs[n]?.readOnly && !PER_RADIO_ORDER.includes(n) && !LINK_ORDER.includes(n) && n !== "FORMAT");
  return [...known, ...other];
}

/** The value a field shows: the draft's, else the radio's. */
export function shown(r: Radios, d: Draft, side: "local" | "remote", name: string): number | undefined {
  const spec = r.specs[name];
  if (spec?.mustMatch && name in d.link) return d.link[name];
  if (name in d[side]) return d[side][name];
  return regValue(side === "local" ? r.local : r.remote, name);
}

/** Per-radio settings the two radios have different values for (not counting edits). */
export function differing(r: Radios): string[] {
  if (!r.remote) return [];
  return perRadioFields(r).filter((n) => {
    const a = regValue(r.local, n);
    const b = regValue(r.remote, n);
    return a !== undefined && b !== undefined && a !== b;
  });
}

/** Draft that gives the air radio the ground radio's per-radio values. The
 * serial speed is left alone: the air radio's must match the autopilot port. */
export function groundOnBoth(r: Radios, d: Draft): Draft {
  const remote = { ...d.remote };
  for (const n of differing(r)) {
    if (n === "SERIAL_SPEED") continue;
    const v = regValue(r.local, n);
    if (v !== undefined) remote[n] = v;
  }
  return { ...d, remote };
}

/** One line of the review panel. */
export interface ReviewRow {
  name: string;
  side: "both" | "ground" | "air";
  from: number;
  to: number;
  /** For "both": the air radio's old value when it differs from the ground's. */
  fromAir?: number;
}

/** The write the draft makes, and its review rows. Only real changes count. */
export function plan(r: Radios, d: Draft): { changes: Changes; rows: ReviewRow[] } {
  const changes: Changes = { local: {}, remote: {} };
  const rows: ReviewRow[] = [];
  for (const [name, to] of Object.entries(d.link)) {
    const a = regValue(r.local, name);
    const b = regValue(r.remote, name);
    const localChanges = a !== undefined && a !== to;
    const remoteChanges = b !== undefined && b !== to;
    if (!localChanges && !remoteChanges) continue;
    if (a !== undefined) changes.local[name] = to;
    if (b !== undefined) changes.remote[name] = to;
    rows.push({ name, side: r.remote ? "both" : "ground", from: a ?? b ?? to, to, fromAir: b !== undefined && b !== a ? b : undefined });
  }
  for (const side of ["local", "remote"] as const) {
    const info = side === "local" ? r.local : r.remote;
    for (const [name, to] of Object.entries(d[side])) {
      const from = regValue(info, name);
      if (from === undefined || from === to) continue;
      changes[side][name] = to;
      rows.push({ name, side: side === "local" ? "ground" : "air", from, to });
    }
  }
  if (d.key) {
    changes.key = d.key;
    rows.push({ name: "KEY", side: r.remote ? "both" : "ground", from: 0, to: 0 });
  }
  return { changes, rows };
}

/** Things to tell the user about a write before it happens (i18n keys under sik.warn.). */
export function warnings(r: Radios, rows: ReviewRow[]): string[] {
  const out: string[] = [];
  const row = (n: string) => rows.find((x) => x.name === n);
  const air = row("AIR_SPEED");
  if (air && air.to > air.from) out.push("airSpeedUp");
  for (const x of rows.filter((x) => x.name === "TXPOWER" && x.to < x.from)) out.push(x.side === "air" ? "txDownAir" : "txDownGround");
  if (rows.some((x) => x.name === "SERIAL_SPEED" && x.side === "air")) out.push("airSerial");
  if (rows.some((x) => x.name === "SERIAL_SPEED" && x.side === "ground")) out.push("groundSerial");
  if (rows.some((x) => x.name === "MAVLINK" && x.to === 0)) out.push("rawFraming");
  if (rows.some((x) => x.name === "MIN_FREQ" || x.name === "MAX_FREQ" || x.name === "NUM_CHANNELS")) out.push("regional");
  if (!r.remote && rows.some((x) => r.specs[x.name]?.mustMatch || x.name === "KEY")) out.push("groundOnly");
  return [...new Set(out)];
}

/** How a value reads: frequencies in MHz, serial speeds in baud, on/off… Returns
 * [text, i18n key or null]: a key means the text is a translation key. */
export function formatValue(name: string, v: number, spec?: Spec): { text: string; key?: string } {
  // On/off settings (ECC, OPPRESEND, MANCHESTER, RTSCTS) read as words, as in their editors.
  if (spec?.kind === "bool" && (v === 0 || v === 1)) return { text: "", key: v ? "sik.on" : "sik.off" };
  switch (name) {
    case "MIN_FREQ":
    case "MAX_FREQ":
      return { text: (v / 1000).toFixed(3) };
    case "SERIAL_SPEED":
      return { text: String(serialBaud(v)) };
    case "AIR_SPEED":
      // The list and the review show the unit; the bare number reads like a baud rate.
      return { text: `${v} kbps` };
    case "MAVLINK":
      return { text: "", key: `sik.mavlink.${v === 0 ? "raw" : v === 2 ? "lowLatency" : "mavlink"}` };
    case "ENCRYPTION_LEVEL":
      return v === 0 ? { text: "", key: "sik.off" } : { text: v === 1 ? "AES-128" : v === 2 ? "AES-192" : "AES-256" };
    default:
      return { text: String(v) };
  }
}

/** SERIAL_SPEED code (kbaud) to baud. */
export function serialBaud(code: number): number {
  const map: Record<number, number> = { 1: 1200, 2: 2400, 4: 4800, 9: 9600, 19: 19200, 38: 38400, 57: 57600, 115: 115200, 230: 230400, 460: 460800, 1000: 1000000 };
  return map[code] ?? code * 1000;
}

/** Board ids as the core names them. */
export function boardName(info: RadioInfo): string {
  const names: Record<number, string> = { 0x4e: "HM-TRP", 0x4d: "RF50", 0x42: "RFD900", 0x43: "RFD900A", 0x81: "RFD900U", 0x82: "RFD900P" };
  if (info.board !== null && names[info.board]) return names[info.board];
  return info.banner.split(" on ")[1]?.trim() ?? "";
}

/** Firmware version from the banner ("SiK 2.0 on HM-TRP" → "SiK 2.0"). */
export function firmwareOf(info: RadioInfo): string {
  return info.banner.split(" on ")[0]?.trim() ?? info.banner;
}

/** The SiK bootloader serves these boards; the RFD900x family has its own. */
export function canFlash(info: RadioInfo): boolean {
  return info.board !== null && [0x4e, 0x4d, 0x42, 0x43, 0x81, 0x82].includes(info.board);
}

/** A key is 32 hex digits. */
export function validKey(k: string): boolean {
  return /^[0-9a-fA-F]{32}$/.test(k);
}
