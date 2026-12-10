// Battery panel: every battery of the active vehicle as the core reports it
// (polled while a panel shows it, and once a second for the logbook), the
// pure helpers the panel draws with, and the local battery logbook kept by
// serial number. The core decodes the messages and works out time left; this
// file only turns them into colours and words, and remembers packs.
import { create } from "zustand";
import { core, inTauri, type BatteriesView, type BatteryView } from "./core";
import { definePrefs } from "./prefs";

/** How often the panel refreshes, ms (BATTERY_STATUS comes once a second). */
export const POLL_MS = 1000;
/** Default gadget size, px. */
export const BATTERY_SIZE = { w: 300, h: 220 };
/** Cell spread that needs a look, and one that is bad, V. */
export const SPREAD_WARN = 0.1;
export const SPREAD_BAD = 0.2;
/** Battery temperature that needs a look, and one that is bad, °C. */
export const TEMP_WARN = 50;
export const TEMP_BAD = 60;

interface BatteryStore {
  view: BatteriesView | null;
}

export const useBatteries = create<BatteryStore>(() => ({ view: null }));

let users = 0;
let timer: ReturnType<typeof setInterval> | null = null;

async function poll() {
  try {
    const view = await core.batteries();
    const prev = useBatteries.getState().view;
    if (!prev || JSON.stringify(prev) !== JSON.stringify(view)) useBatteries.setState({ view });
  } catch {
    // No core (browser preview) or the link went away: keep the last view.
  }
}

/** Keep the battery view fresh while something shows it. Returns the stop. */
export function watchBatteries(): () => void {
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

export type Tone = "ok" | "warn" | "bad" | "dim";

/** How even the cells are. */
export function spreadTone(spread: number | null): Tone {
  if (spread === null) return "dim";
  if (spread >= SPREAD_BAD) return "bad";
  if (spread >= SPREAD_WARN) return "warn";
  return "ok";
}

/**
 * One cell against its pack: low cells and the weak one stand out. `floor`
 * is the battery's own discharge minimum when it says, else 3.3 V (LiPo).
 */
export function cellTone(v: number, b: Pick<BatteryView, "cell_min" | "cell_spread" | "info" | "chemistry">): Tone {
  const floor = b.info?.cell_min_v ?? chemistryFloor(b.chemistry);
  if (v <= floor) return "bad";
  if (v <= floor + 0.2) return "warn";
  if (b.cell_min !== null && v === b.cell_min && (b.cell_spread ?? 0) >= SPREAD_WARN) return "warn";
  return "ok";
}

/** Lowest safe cell voltage under load by chemistry, V. */
export function chemistryFloor(c: BatteryView["chemistry"]): number {
  switch (c) {
    case "life":
      return 2.8;
    case "lion":
      return 3.0;
    case "nimh":
      return 1.0;
    default:
      return 3.3;
  }
}

/** Full and empty cell voltages for the cell bars, V. */
export function cellRange(b: Pick<BatteryView, "info" | "chemistry">): [number, number] {
  const lo = b.info?.cell_min_v ?? chemistryFloor(b.chemistry);
  const hi = b.info?.cell_max_v ?? (b.chemistry === "life" ? 3.65 : b.chemistry === "nimh" ? 1.45 : b.chemistry === "lion" ? 4.2 : 4.2);
  return hi > lo ? [lo, hi] : [3.3, 4.2];
}

/** 0..1 along the cell bar. */
export function cellFill(v: number, range: [number, number]): number {
  return Math.max(0, Math.min(1, (v - range[0]) / (range[1] - range[0])));
}

export function tempTone(c: number | null): Tone {
  if (c === null) return "dim";
  if (c >= TEMP_BAD || c <= -10) return "bad";
  if (c >= TEMP_WARN || c <= 0) return "warn";
  return "ok";
}

export function chargeTone(s: BatteryView["charge_state"]): Tone {
  switch (s) {
    case "ok":
    case "charging":
      return "ok";
    case "low":
      return "warn";
    case "critical":
    case "emergency":
    case "failed":
    case "unhealthy":
      return "bad";
    default:
      return "dim";
  }
}

/** The worst of a battery's tones, for its header dot and the gadget's summary. */
export function batteryTone(b: BatteryView): Tone {
  const tones = [b.faults.length ? "bad" : "ok", chargeTone(b.charge_state), spreadTone(b.cell_spread), tempTone(b.temperature)] as Tone[];
  if (tones.includes("bad")) return "bad";
  if (tones.includes("warn")) return "warn";
  return "ok";
}

/** "m:ss", or "h:mm:ss" past an hour. */
export function fmtTimeLeft(s: number | null): string {
  if (s === null || !Number.isFinite(s) || s < 0) return "—";
  const t = Math.round(s);
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const sec = t % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return h > 0 ? `${h}:${pad(m)}:${pad(sec)}` : `${m}:${pad(sec)}`;
}

/** "Tattu_Plus 16000" to "Tattu Plus 16000" (manufacturer and product are joined by "_"). */
export function packName(b: Pick<BatteryView, "info">): string | null {
  const n = b.info?.name;
  return n ? n.replace(/_/g, " ") : null;
}

// ---------------------------------------------------------------- logbook

/** What the logbook remembers about one pack, by serial number. */
export interface PackLog {
  serial: string;
  name: string | null;
  /** ms since 1970. */
  firstSeen: number;
  lastSeen: number;
  lastFlown: number | null;
  /** Flights flown with it here (armed, then disarmed). */
  flights: number;
  /** The battery's own count, last reported. */
  cycles: number | null;
  health: number | null;
  /** Worst cell spread seen in flight, V. */
  worstSpread: number | null;
  /** Lowest cell seen in flight, V. */
  lowestCell: number | null;
  /** Hottest seen in flight, °C. */
  maxTemp: number | null;
  /** Used in the last flight, mAh. */
  lastUsedMah: number | null;
}

export const useBatteryLog = definePrefs("batteryLog", { packs: {} as Record<string, PackLog> });

const worse = (a: number | null, b: number | null, pick: (x: number, y: number) => number) => (a === null ? b : b === null ? a : pick(a, b));

/**
 * The logbook entry after one battery sample. Only packs with a serial
 * number are kept. While `armed`, the in-flight worsts are updated.
 */
export function notePack(prev: PackLog | undefined, b: BatteryView, armed: boolean, now: number): PackLog | null {
  const serial = b.info?.serial;
  if (!serial) return null;
  const e: PackLog = prev ?? {
    serial,
    name: null,
    firstSeen: now,
    lastSeen: now,
    lastFlown: null,
    flights: 0,
    cycles: null,
    health: null,
    worstSpread: null,
    lowestCell: null,
    maxTemp: null,
    lastUsedMah: null,
  };
  const next: PackLog = {
    ...e,
    name: packName(b) ?? e.name,
    lastSeen: now,
    cycles: b.info?.cycles ?? e.cycles,
    health: b.info?.health ?? e.health,
  };
  if (armed) {
    next.worstSpread = worse(e.worstSpread, b.cell_spread, Math.max);
    next.lowestCell = worse(e.lowestCell, b.cell_min, Math.min);
    next.maxTemp = worse(e.maxTemp, b.temperature, Math.max);
    if (b.used_mah !== null) next.lastUsedMah = b.used_mah;
  }
  return next;
}

/** A flight with this pack has ended. */
export function endFlight(e: PackLog, now: number): PackLog {
  return { ...e, flights: e.flights + 1, lastFlown: now };
}

/** Worth saving: something other than "still here" changed, or a minute went by. */
export function meaningful(prev: PackLog, next: PackLog): boolean {
  if (next.lastSeen - prev.lastSeen >= 60_000) return true;
  return JSON.stringify({ ...prev, lastSeen: 0 }) !== JSON.stringify({ ...next, lastSeen: 0 });
}

/** Logbook rows, most recently seen first. */
export function logRows(packs: Record<string, PackLog>): PackLog[] {
  return Object.values(packs).sort((a, b) => b.lastSeen - a.lastSeen);
}

/**
 * Feed the logbook once a second in the main window: every pack the vehicle
 * reports is noted, and a disarm counts a flight for each pack flown. Quiet
 * while a log is replayed (`replaying`).
 */
export function startBatteryLog(armedNow: () => boolean | null, replaying: () => boolean): () => void {
  if (!inTauri) return () => {};
  const stop = watchBatteries();
  const flown = new Set<string>();
  let wasArmed = false;
  const tick = () => {
    const view = useBatteries.getState().view;
    const armed = armedNow();
    if (armed === null || replaying() || !view) return;
    const now = Date.now();
    const log = useBatteryLog.getState();
    let packs = log.packs;
    let changed = false;
    for (const b of view.batteries) {
      const serial = b.info?.serial;
      if (!serial) continue;
      const prev = packs[serial];
      const e = notePack(prev, b, armed, now);
      if (!e) continue;
      if (armed) flown.add(serial);
      if (prev && !meaningful(prev, e)) continue;
      packs = { ...packs, [serial]: e };
      changed = true;
    }
    if (wasArmed && !armed) {
      for (const s of flown) if (packs[s]) packs = { ...packs, [s]: endFlight(packs[s], now) };
      changed = changed || flown.size > 0;
      flown.clear();
    }
    wasArmed = armed;
    if (changed) log.set({ packs });
  };
  const id = setInterval(tick, POLL_MS);
  return () => {
    clearInterval(id);
    stop();
  };
}
