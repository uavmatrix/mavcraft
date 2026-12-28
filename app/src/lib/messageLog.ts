// The Messages panel's model: autopilot texts (STATUSTEXT, from every vehicle)
// and the app's own warnings and errors (refused commands, alerts), grouped by
// repeats, with a read mark and a "go to this message" request from pop-ups.
import { create } from "zustand";
import { definePrefs } from "./prefs";
import type { StatusText } from "./core";

export type Level = "critical" | "warning" | "info";
export type Source = "autopilot" | "command" | "alert" | "app";
export type PopupFrom = Level | "off";
export type ToastPos = "top-left" | "top" | "top-right" | "bottom-left" | "bottom" | "bottom-right";
export type TextSize = "s" | "m" | "l" | "xl";

/** A text that doesn't pop up or speak until `until` (see lib/silence.ts). */
export interface Silence {
  /** The text as it was silenced (shown in lists). */
  text: string;
  /** Its vehicle; null silences it from every vehicle. */
  sysid: number | null;
  /** Wall clock, ms. */
  until: number;
  /** Also ends when that vehicle disarms ("this flight"). */
  flight?: boolean;
  /** A safety alarm (failsafe, emergency severity): short silences only while armed. */
  safety?: boolean;
  /** Silenced while its vehicle was disarmed: ends when it arms (safety alarms). */
  untilArmed?: boolean;
}

export const MESSAGE_DEFAULTS = {
  /** App pop-ups (refusals, link, alerts) from this level up. */
  popupFrom: "info" as PopupFrom,
  /** Autopilot texts pop up from this level up (off: only the panel). */
  autopilotPopupFrom: "critical" as PopupFrom,
  position: "bottom" as ToastPos,
  textSize: "m" as TextSize,
  /** Seconds a pop-up stays; 0 keeps it until it is closed. */
  infoSec: 4,
  warnSec: 4,
  critSec: 7,
  /** Fold repeats of the same text into one row with a count. */
  groupRepeats: true,
  /** A repeat joins its row when it comes within this many seconds of the last one. */
  groupWindowSec: 120,
  /** The "Active now" column in the open panel. */
  showActive: true,
  /** Texts that never pop up or speak (still listed, dimmed). */
  muted: [] as string[],
  /** Texts silenced for a while from a pop-up's or row's menu (lib/silence.ts). */
  silenced: [] as Silence[],
};
export type MessagePrefs = typeof MESSAGE_DEFAULTS;
export const useMessagePrefs = definePrefs("messages", MESSAGE_DEFAULTS);

/** MAVLink severity (0 emergency … 7 debug) as the panel's three levels. */
export function levelOf(severity: number): Level {
  return severity <= 3 ? "critical" : severity === 4 ? "warning" : "info";
}

const RANK: Record<PopupFrom, number> = { critical: 3, warning: 4, info: 7, off: -1 };
/** Does a message at `severity` pop up under the `from` setting? */
export function popsUp(severity: number, from: PopupFrom): boolean {
  return severity <= RANK[from];
}

export const TOAST_SEVERITY = { error: 3, warn: 4, info: 6, ok: 6 } as const;

/** One thing that happened: an autopilot text or an app message. */
export interface LogItem {
  id: number;
  severity: number;
  text: string;
  /** Wall clock, ms. */
  at: number;
  source: Source;
  /** The vehicle it came from, where known. */
  sysid: number | null;
  /** Longer explanation (PX4 event description), shown when the row is open. */
  detail?: string;
  /** The text silences match, when the listed text has a vehicle name in front. */
  raw?: string;
  /** Says that its vehicle's link is lost, or that only its satellite link is left; "over" once that link is back (endLinkLoss). */
  linkLoss?: "now" | "satellite" | "over";
  /** Says that its vehicle's battery is low. */
  battery?: true;
  /** Logged while a demo ran: about simulated vehicles, dropped when the demo ends. */
  demo?: true;
}

/** A row: one text, maybe repeated. */
export interface LogRow {
  key: string;
  item: LogItem;
  ids: number[];
  count: number;
  first: number;
  last: number;
  /** Average seconds between repeats (count > 1). */
  every: number | null;
}

export const rowKey = (i: LogItem) => `${i.source}|${i.sysid ?? ""}|${i.severity}|${i.text}`;

/** Rows, newest first. Repeats join their row while they come within `windowMs` of its last one. */
export function groupRows(items: LogItem[], group: boolean, windowMs: number): LogRow[] {
  const sorted = [...items].sort((a, b) => a.at - b.at || a.id - b.id);
  const open = new Map<string, LogRow>();
  const rows: LogRow[] = [];
  for (const it of sorted) {
    const k = rowKey(it);
    const r = group ? open.get(k) : undefined;
    if (r && it.at - r.last <= windowMs) {
      r.ids.push(it.id);
      r.count++;
      r.last = it.at;
      r.item = it;
      r.every = (r.last - r.first) / 1000 / (r.count - 1);
      continue;
    }
    const row: LogRow = { key: `${k}|${it.id}`, item: it, ids: [it.id], count: 1, first: it.at, last: it.at, every: null };
    rows.push(row);
    open.set(k, row);
  }
  return rows.sort((a, b) => b.last - a.last || b.item.id - a.item.id);
}

/**
 * Warnings and errors that look current: within the last 30 s, or a repeat
 * that has not missed two of its beats yet. A "PreArm: ..." refusal is over
 * once its vehicle is armed (`armed` lists those vehicles' system ids), and a
 * lost link once its vehicle was heard again. `linkShown` is the vehicle whose
 * lost link is shown live beside these rows, so not once more here, and
 * `batteryShown` the one whose low battery is. `lost` lists the vehicles still
 * lost: their message stays current that long.
 */
export function activeRows(rows: LogRow[], now: number, armed: ReadonlySet<number> = new Set(), linkShown: number | null = null, batteryShown: number | null = null, lost: ReadonlySet<number> = new Set()): LogRow[] {
  return rows.filter((r) => {
    if (r.item.severity > 4) return false;
    if (r.item.sysid !== null && armed.has(r.item.sysid) && r.item.text.startsWith("PreArm")) return false;
    if (r.item.linkLoss === "over" || (r.item.linkLoss && r.item.sysid === linkShown)) return false;
    if (r.item.linkLoss === "now" && r.item.sysid !== null && lost.has(r.item.sysid)) return true;
    if (r.item.battery && r.item.sysid === batteryShown) return false;
    const hold = Math.max(30_000, r.every ? r.every * 2000 + 2000 : 0);
    return now - r.last <= hold;
  });
}

// ---- items from the autopilot (the app store's `messages`) ----

let nextId = 0;
const ids = new WeakMap<StatusText, LogItem>();

/**
 * The log item for an autopilot text. The core stamps texts in ms since the
 * link opened; fleet texts carry the wall clock. `offset` turns the first into
 * the second, unless the core said how old the text is; `sysid` is the active
 * vehicle when the text came, or null while that isn't known yet: the item gets
 * it as soon as it is.
 */
export function autopilotItem(m: StatusText, offset: number, sysid: number | null, now = Date.now()): LogItem {
  let it = ids.get(m);
  if (!it) {
    const wall = m.t_ms > 1e12 ? m.t_ms : m.age_ms !== undefined ? now - m.age_ms : m.t_ms + offset;
    it = { id: ++nextId, severity: m.severity, text: m.from ? m.from.text : m.text, at: wall, source: "autopilot", sysid: m.from ? m.from.sysid : sysid, ...(m.detail ? { detail: m.detail } : {}) };
    ids.set(m, it);
  } else if (it.sysid === null && sysid !== null) {
    it = { ...it, sysid };
    ids.set(m, it);
  }
  return it;
}

const cameAt = new WeakMap<StatusText, number>();

/**
 * When a text came, on the `performance.now()` clock: now for one just
 * received, earlier for one loaded from the core's list (after a switch to
 * another vehicle, or in a window opened later), so old news isn't shown as new.
 */
export function textCameAt(m: StatusText, now = performance.now()): number {
  let at = cameAt.get(m);
  if (at === undefined) cameAt.set(m, (at = now - (m.age_ms ?? 0)));
  return at;
}

/** `next` replaces `old` (a richer copy of the same news): keep its log id and time. */
export function carryLogItem(old: StatusText, next: StatusText) {
  const it = ids.get(old);
  if (it) ids.set(next, { ...it, severity: next.severity, text: next.text, ...(next.detail ? { detail: next.detail } : {}) });
}

/** The log item of an autopilot text, once the log has seen it. */
export const logItemFor = (m: StatusText): LogItem | undefined => ids.get(m);
const hasItem = (m: StatusText) => ids.has(m);

interface LogState {
  /** Autopilot texts as items, in the order of `useApp.messages`. */
  autopilot: LogItem[];
  /** The app's own messages. */
  app: LogItem[];
  /** Items at or before this time count as read. */
  readAt: number;
  /** A pop-up asked for this item; the panel opens on it. */
  focus: { id: number; n: number } | null;
  add: (p: Omit<LogItem, "id" | "at"> & { at?: number }) => LogItem;
  markRead: () => void;
  goTo: (id: number) => void;
}

let focusN = 0;
let mirroring = false;

/**
 * The popped-out Messages window shows the main window's log as it is
 * (lib/messageLogSync.ts): same items, ids and times. It keeps no items of its
 * own, so nothing is listed twice and a pop-up's id names the same row in both.
 */
export function mirrorMainLog() {
  mirroring = true;
}
export const useMessageLog = create<LogState>((set, get) => ({
  autopilot: [],
  app: [],
  readAt: Date.now(),
  focus: null,
  add: (p) => {
    const it: LogItem = { ...p, id: ++nextId, at: p.at ?? Date.now(), ...(demoLogging ? { demo: true as const } : {}) };
    if (mirroring) return it;
    set({ app: [...get().app.slice(-199), it] });
    return it;
  },
  markRead: () => set({ readAt: Date.now() }),
  goTo: (id) => set({ focus: { id, n: ++focusN } }),
}));

/**
 * `sysid` is heard again: its "link lost" messages stay listed, but are no
 * longer current. Heard over satellite it is still off its main link: those
 * messages (`"satellite"`) end when it is back on that one.
 */
export function endLinkLoss(sysid: number, what: "now" | "satellite" = "now") {
  const app = useMessageLog.getState().app;
  if (mirroring || !app.some((i) => i.linkLoss === what && i.sysid === sysid)) return;
  useMessageLog.setState({ app: app.map((i) => (i.linkLoss === what && i.sysid === sysid ? { ...i, linkLoss: "over" as const } : i)) });
}

/** A demo is running: the app's messages from now on are about simulated vehicles (lib/demo.ts). */
let demoLogging = false;
export function setDemoLogging(on: boolean) {
  demoLogging = on;
}

/**
 * The demo ended: drop the app's own messages it caused (simulated traffic
 * warnings, refusals), so none is left as a current problem under "Active
 * now" or in the counts. Messages from before or after it stay.
 */
export function dropDemoItems() {
  if (mirroring) return;
  const app = useMessageLog.getState().app;
  const kept = app.filter((i) => !i.demo);
  if (kept.length !== app.length) useMessageLog.setState({ app: kept });
}

/** Keep `autopilot` in step with the app store's messages (call with every change). */
export function syncAutopilot(messages: StatusText[], sysid: number | null, now = Date.now()) {
  if (mirroring) return;
  // The newest text not seen yet arrived now; older ones in the same batch keep their spacing.
  let newest = -Infinity;
  for (const m of messages) if (!hasItem(m) && m.t_ms < 1e12) newest = Math.max(newest, m.t_ms);
  const offset = isFinite(newest) ? now - newest : 0;
  useMessageLog.setState({ autopilot: messages.map((m) => autopilotItem(m, offset, sysid, now)) });
}

/**
 * Another vehicle behind `sysid` (a plane swapped for a copter on the same
 * port and id): the texts that came from the old one, which the active
 * vehicle's carry no `from` and would be listed under the new one's name.
 * `active` is the system id of the active vehicle.
 */
export function dropVehicleTexts(messages: StatusText[], sysid: number, active: number): StatusText[] {
  const kept = messages.filter((m) => (m.from ? m.from.sysid !== sysid : active !== sysid));
  return kept.length === messages.length ? messages : kept;
}

/** Mute or unmute a text (it no longer pops up or speaks). */
export function setMuted(text: string, on: boolean) {
  const p = useMessagePrefs.getState();
  const muted = p.muted.filter((x) => x !== text);
  p.set({ muted: on ? [...muted, text] : muted });
}

export const isMuted = (text: string) => useMessagePrefs.getState().muted.includes(text);

/** Seconds a pop-up of this kind stays (0: until closed). */
export function toastSeconds(kind: "info" | "ok" | "warn" | "error"): number {
  const p = useMessagePrefs.getState();
  return kind === "error" ? p.critSec : kind === "warn" ? p.warnSec : p.infoSec;
}
