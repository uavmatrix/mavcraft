// Tools › Link Doctor: what to check (a serial port, UDP port or TCP address),
// the core's report, and how its findings are ordered and acted on. The checks
// themselves run in the core (crates/mavcraft-core/src/link_doctor).
import i18n from "../i18n";
import { create } from "zustand";
import { listen } from "@tauri-apps/api/event";
import { invoke } from "./vehicleInvoke";
import { inTauri } from "./core";
import { errorText } from "./actions";
import { isMobile } from "./platform";
import { openTools } from "./tools";

export type DoctorKind = "serial" | "udp" | "tcp" | "udpout";

export type DoctorTarget =
  | { kind: "serial"; port: string; baud: number | null }
  | { kind: "udp"; port: number }
  | { kind: "tcp"; host: string; port: number }
  | { kind: "udpout"; host: string; port: number };

export type Level = "ok" | "info" | "warn" | "error";
export type Protocol = "mavlink" | "msp" | "nmea" | "ubx" | "crsf" | "text" | "unknown" | "silent";

export interface Finding {
  code: string;
  level: Level;
  args: Record<string, string>;
}

export interface Attempt {
  baud: number | null;
  ms: number;
  protocol: Protocol;
  bytes: number;
  frames: number;
  poked: boolean;
}

export interface DoctorDevice {
  name: string;
  kind: "autopilot" | "bootloader" | "stmVcp" | "adapter" | "gps" | "esp" | "bluetooth" | "other";
  vid: number | null;
  pid: number | null;
  product: string;
  manufacturer: string;
  chip: string | null;
}

export interface Traffic {
  bytes: number;
  mavV1: number;
  mavV2: number;
  mavBadCrc: number;
  mavSigned: number;
  mavSignedOk: number;
  heartbeats: { sysid: number; compid: number; mavType: number; autopilot: number; count: number; signed: boolean }[];
  senders: Record<string, number>;
  msp: number;
  mspVariant: string | null;
  nmea: number;
  nmeaKinds: string[];
  ubx: number;
  crsf: number;
  text: string | null;
}

export interface DoctorReport {
  target: DoctorTarget;
  device: DoctorDevice | null;
  ports: string[];
  attempts: Attempt[];
  findings: Finding[];
  connect: string | null;
  traffic: Traffic | null;
  senders: { addr: string; packets: number }[];
  localIp: string | null;
  sik: { baud: number; banner: string; netid: number | null; remote: boolean; rssi: number | null; remoteRssi: number | null } | null;
  tookMs: number;
  cancelled: boolean;
}

export interface DoctorProgress {
  step: "open" | "baud" | "sik" | "listen" | "connect";
  baud: number | null;
}

export const doctorCore = {
  run: (target: DoctorTarget, pause: boolean) => invoke<DoctorReport>("doctor_run", { target, pause }),
  cancel: () => invoke<void>("doctor_cancel"),
};

/** Worst first; inside a level, as the core found them. */
const RANK: Record<Level, number> = { error: 0, warn: 1, ok: 2, info: 3 };

export function sortFindings(f: Finding[]): Finding[] {
  return f
    .map((x, i) => [x, i] as const)
    .sort((a, b) => RANK[a[0].level] - RANK[b[0].level] || a[1] - b[1])
    .map(([x]) => x);
}

export type Verdict = "works" | "problem" | "nothing" | "cancelled";

/** One word for the whole report: a link to connect, a problem to fix, or nothing heard. */
export function verdict(r: DoctorReport): Verdict {
  if (r.cancelled) return "cancelled";
  const bad = r.findings.some((f) => f.level === "error");
  if (r.connect && !bad) return "works";
  if (r.findings.length === 0) return "nothing";
  return "problem";
}

/** What a finding's button does, if it has one. */
export type DoctorAction = "signing" | "groundId" | "yourPosition" | "radio" | "firmware" | "pauseAndTest";

const ACTIONS: Record<string, DoctorAction> = {
  signedNoKey: "signing",
  signedWrongKey: "signing",
  unsignedRejected: "signing",
  sameIdAsGcs: "groundId",
  otherGcsSameId: "groundId",
  isNmea: "yourPosition",
  sikNoRemote: "radio",
  sikNoData: "radio",
  inBootloader: "firmware",
  usedByMavcraft: "pauseAndTest",
};

export function actionFor(code: string): DoctorAction | null {
  return ACTIONS[code] ?? null;
}

/** Findings whose "how to fix" depends on the computer's system. */
const OS_FIX = new Set(["portMissing", "noPorts", "permissionDenied", "portBusy"]);

/** The i18n key of a finding's fix text (some have one per system: windows, linux, macos). */
export function fixKey(f: Finding): string {
  if (!OS_FIX.has(f.code)) return `doctor.f.${f.code}.fix`;
  const os = f.args.os === "windows" || f.args.os === "macos" ? f.args.os : "linux";
  return `doctor.f.${f.code}.fix_${os}`;
}

/** The target for a link URL (as the Connections drawer stores them). UAVcast links: null. */
export function targetFromUrl(url: string): DoctorTarget | null {
  const u = url.replace(/^msp:/, "");
  let m = u.match(/^serial:(.+):(\d+)$/);
  if (m) return { kind: "serial", port: m[1], baud: Number(m[2]) };
  m = u.match(/^(?:udpin|udp):(?:.*:)?(\d+)$/);
  if (m) return { kind: "udp", port: Number(m[1]) };
  m = u.match(/^(?:tcpout|tcp):(.+):(\d+)$/);
  if (m) return { kind: "tcp", host: m[1], port: Number(m[2]) };
  m = u.match(/^udpout:(.+):(\d+)$/);
  if (m) return { kind: "udpout", host: m[1], port: Number(m[2]) };
  return null;
}

/** MAV_TYPE numbers as people say them ("ArduPilot quadcopter"): keys of
 * `doctor.mavType`, or an abbreviation every language writes the same. */
const MAV_TYPES: Record<number, string> = {
  0: "generic",
  1: "plane",
  2: "quadcopter",
  3: "coaxialHeli",
  4: "helicopter",
  5: "antennaTracker",
  6: "groundStation",
  7: "airship",
  8: "balloon",
  9: "rocket",
  10: "rover",
  11: "boat",
  12: "submarine",
  13: "hexacopter",
  14: "octocopter",
  15: "tricopter",
  16: "flappingWing",
  17: "kite",
  18: "companion",
  26: "gimbal",
  28: "parafoil",
  29: "dodecacopter",
  30: "camera",
  31: "chargingStation",
  33: "servo",
  34: "openDroneId",
  35: "decacopter",
  36: "battery",
  37: "parachute",
  38: "log",
  42: "winch",
  43: "multirotor",
  44: "illuminator",
  45: "spacecraft",
};
const MAV_TYPE_ABBR: Record<number, string> = { 27: "ADS-B", 32: "FLARM", 39: "OSD", 40: "IMU", 41: "GPS" };
const AUTOPILOTS: Record<number, string> = { 0: "Generic", 3: "ArduPilot", 4: "OpenPilot", 12: "PX4", 13: "SmartAP", 14: "AirRails", 18: "Reflex" };

/** The vehicle kind in the user's language ("quadcopter", "VTOL", "type 99"). */
export function mavTypeName(type: number): string {
  if (type >= 19 && type <= 25) return "VTOL";
  const abbr = MAV_TYPE_ABBR[type];
  if (abbr) return abbr;
  const key = MAV_TYPES[type];
  return key ? i18n.t(`doctor.mavType.${key}`) : i18n.t("doctor.mavType.other", { n: type });
}

export function vehicleName(type: number, autopilot: number): string {
  const kind = mavTypeName(type);
  // "Generic" is no autopilot's name: leave it out.
  const ap = autopilot === 0 ? undefined : AUTOPILOTS[autopilot];
  return ap ? `${ap} ${kind}` : kind;
}

/** "1209:5741" */
export function usbId(d: DoctorDevice): string {
  const h = (n: number) => n.toString(16).padStart(4, "0");
  return d.vid != null && d.pid != null ? `${h(d.vid)}:${h(d.pid)}` : "";
}

/** The report as plain text, for "Copy report" (support questions, forums). */
export function reportText(r: DoctorReport, title: (f: Finding) => string): string {
  const lines: string[] = [];
  const t = r.target;
  lines.push(
    t.kind === "serial" ? `Serial ${t.port}${t.baud ? ` @ ${t.baud}` : ""}` : t.kind === "udp" ? `UDP listen ${t.port}` : `${t.kind.toUpperCase()} ${t.host}:${t.port}`,
  );
  if (r.device) lines.push(`Device: ${r.device.kind} ${usbId(r.device)} ${r.device.product} ${r.device.chip ?? ""}`.trim());
  for (const a of r.attempts) lines.push(`  ${a.baud ?? "-"}: ${a.protocol}, ${a.bytes} bytes, ${a.frames} frames${a.poked ? ", poked" : ""}`);
  for (const f of sortFindings(r.findings)) lines.push(`[${f.level}] ${title(f)}`);
  if (r.connect) lines.push(`Connect: ${r.connect}`);
  if (r.sik) lines.push(`SiK: ${r.sik.banner} NetID ${r.sik.netid ?? "?"} remote ${r.sik.remote ? "yes" : "no"}`);
  for (const s of r.senders) lines.push(`Sender ${s.addr}: ${s.packets} packets`);
  lines.push(`Took ${(r.tookMs / 1000).toFixed(1)} s`);
  return lines.join("\n");
}

// ------------------------------------------------------------------ state

export interface DoctorForm {
  kind: DoctorKind;
  port: string;
  /** "" scans every rate. */
  baud: string;
  udpPort: string;
  host: string;
  tcpPort: string;
}

interface DoctorStore {
  form: DoctorForm;
  running: boolean;
  progress: DoctorProgress | null;
  startedAt: number;
  report: DoctorReport | null;
  error: string | null;
  set: (p: Partial<DoctorStore>) => void;
  setForm: (p: Partial<DoctorForm>) => void;
}

export const useDoctor = create<DoctorStore>((set) => ({
  form: { kind: isMobile ? "udp" : "serial", port: "", baud: "", udpPort: "14550", host: "127.0.0.1", tcpPort: "5760" },
  running: false,
  progress: null,
  startedAt: 0,
  report: null,
  error: null,
  set: (p) => set(p),
  // A report belongs to the target it checked: its buttons (close that
  // link and check, Connect) must not act on an edited form.
  setForm: (p) => set((s) => ({ form: { ...s.form, ...p }, report: s.running ? s.report : null, error: null })),
}));

/** The target the form describes, or null while it isn't complete. */
export function formTarget(f: DoctorForm): DoctorTarget | null {
  const num = (s: string) => {
    const n = Number(s);
    return Number.isInteger(n) && n > 0 && n < 65536 ? n : null;
  };
  if (f.kind === "serial") return f.port ? { kind: "serial", port: f.port, baud: f.baud ? Number(f.baud) : null } : null;
  if (f.kind === "udp") {
    const p = num(f.udpPort);
    return p ? { kind: "udp", port: p } : null;
  }
  const p = num(f.tcpPort);
  return p && f.host.trim() ? { kind: f.kind, host: f.host.trim(), port: p } : null;
}

/** The form for a target (to check a link from the Connections drawer). */
export function formFor(t: DoctorTarget, base: DoctorForm): DoctorForm {
  if (t.kind === "serial") return { ...base, kind: "serial", port: t.port, baud: t.baud ? String(t.baud) : "" };
  if (t.kind === "udp") return { ...base, kind: "udp", udpPort: String(t.port) };
  return { ...base, kind: t.kind, host: t.host, tcpPort: String(t.port) };
}

let listening = false;

/** Run the checks on what the form says. `pause`: close MavCraft's own link on that port for the test. */
export async function runDoctor(pause = false) {
  const s = useDoctor.getState();
  const target = formTarget(s.form);
  if (!target || s.running) return;
  // Running before the first await, so a second click can't start another.
  s.set({ running: true, progress: null, report: null, error: null, startedAt: Date.now() });
  try {
    if (!listening && inTauri) {
      listening = true;
      await listen<DoctorProgress>("link-doctor", (e) => useDoctor.getState().set({ progress: e.payload }));
    }
    const report = await doctorCore.run(target, pause);
    useDoctor.getState().set({ report });
  } catch (e) {
    useDoctor.getState().set({ error: errorText(e) });
  } finally {
    useDoctor.getState().set({ running: false, progress: null });
  }
}

export function cancelDoctor() {
  void doctorCore.cancel().catch(() => {});
}

/** Open Tools › Link Doctor, set to `url`'s port or address, and run it. */
export function openLinkDoctor(url?: string, autoRun = true) {
  const t = url ? targetFromUrl(url) : null;
  const s = useDoctor.getState();
  if (t && !s.running) s.set({ form: formFor(t, s.form), report: null, error: null });
  void openTools("doctor");
  if (t && autoRun) void runDoctor();
}
