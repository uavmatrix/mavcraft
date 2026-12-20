// RTK corrections: the saved settings, and the small pure helpers the RTK
// Setup page and the top bar chip use (labels, fix kinds, distances).
import type { TFunction } from "i18next";
import { create } from "zustand";
import { core, type LinkHealth, type Mountpoint, type RtkBase, type RtkSource, type RtkStatus } from "./core";
import { definePrefs } from "./prefs";
import { distanceM } from "./geo";

export const useRtkPrefs = definePrefs("rtk", {
  kind: "ntrip" as "ntrip" | "serial",
  host: "",
  port: 2101,
  username: "",
  mountpoint: "",
  version: "2" as "1" | "2",
  sendPosition: true,
  serialPort: "",
  baud: 115200,
  baseMode: "surveyIn" as RtkBase["mode"],
  surveyMinS: 120,
  surveyAccM: 2,
  fixedLat: 0,
  fixedLon: 0,
  fixedHeightM: 0,
  fixedAccM: 0.05,
});

type Prefs = ReturnType<typeof useRtkPrefs.getState>;

/** The core's source for the saved settings, or null when something needed is missing. */
export function sourceFrom(p: Omit<Prefs, "set" | "reset">): RtkSource | null {
  if (p.kind === "ntrip") {
    const host = p.host.trim();
    const mountpoint = p.mountpoint.trim().replace(/^\//, "");
    if (!host || !mountpoint || !(p.port > 0 && p.port < 65536)) return null;
    return { kind: "ntrip", host, port: p.port, mountpoint, username: p.username.trim(), version: p.version, sendPosition: p.sendPosition };
  }
  if (!p.serialPort) return null;
  const base: RtkBase =
    p.baseMode === "surveyIn"
      ? { mode: "surveyIn", minDurationS: Math.max(1, Math.round(p.surveyMinS)), accuracyM: Math.max(0.01, p.surveyAccM) }
      : p.baseMode === "fixed"
        ? { mode: "fixed", lat: p.fixedLat, lon: p.fixedLon, heightM: p.fixedHeightM, accuracyM: Math.max(0.001, p.fixedAccM) }
        : { mode: "keep" };
  if (base.mode === "fixed" && (Math.abs(base.lat) > 90 || Math.abs(base.lon) > 180 || (base.lat === 0 && base.lon === 0))) return null;
  return { kind: "serial", port: p.serialPort, baud: p.baud, base };
}

/** GPS fix as the RTK panel groups it (MAVLink GPS_FIX_TYPE). */
export type FixKind = "none" | "fix" | "dgps" | "float" | "fixed";
export function fixKind(fixType: number): FixKind {
  if (fixType >= 6) return "fixed";
  if (fixType === 5) return "float";
  if (fixType === 4) return "dgps";
  if (fixType >= 2) return "fix";
  return "none";
}

/** What an RTCM message type is, as an i18n key under `rtk.msg.` (MSM keys take the constellation). */
export function rtcmKind(type: number): { key: string; gnss?: string; msm?: number } {
  if (type >= 1071 && type <= 1137 && type % 10 >= 1 && type % 10 <= 7) {
    const gnss = ["gps", "glonass", "galileo", "sbas", "qzss", "beidou", "navic"][Math.floor(type / 10) - 107];
    return { key: "msm", gnss, msm: type % 10 };
  }
  const known: Record<number, string> = {
    1005: "station",
    1006: "station",
    1007: "antenna",
    1008: "antenna",
    1033: "receiver",
    1019: "ephGps",
    1020: "ephGlonass",
    1042: "ephBeidou",
    1044: "ephQzss",
    1045: "ephGalileo",
    1046: "ephGalileo",
    1230: "bias",
    4072: "ublox",
  };
  return { key: known[type] ?? "other" };
}

/** Bytes per second as people read it. */
export function rateText(bps: number): string {
  if (bps >= 1000) return `${(bps / 1000).toFixed(1)} kB/s`;
  return `${Math.round(bps)} B/s`;
}

/** Mountpoints nearest first (by `from`), the rest by name. */
export function sortMountpoints(list: Mountpoint[], from: [number, number] | null): (Mountpoint & { distM: number | null })[] {
  const out = list.map((m) => ({
    ...m,
    distM: from && (m.lat !== 0 || m.lon !== 0) ? distanceM(from[0], from[1], m.lat, m.lon) : null,
  }));
  out.sort((a, b) => (a.distM ?? Infinity) - (b.distM ?? Infinity) || a.name.localeCompare(b.name));
  return out;
}

/** A vehicle's row in the RTK panel: its fix, or "lost" while its link is down
 *  (the last fix it reported is old news then). */
export function vehicleFix(v: { gps_fix: number; health: LinkHealth }): FixKind | "lost" {
  return v.health === "lost" ? "lost" : fixKind(v.gps_fix);
}

/** Vehicles in RTK fixed, of all vehicles: one whose link is lost doesn't count as fixed. */
export function fixedCount(vehicles: { gps_fix: number; health: LinkHealth }[]): { fixed: number; count: number } {
  return { fixed: vehicles.filter((v) => vehicleFix(v) === "fixed").length, count: vehicles.length };
}

/** Corrections are flowing but stale (nothing for 5 s). */
export function isStale(s: RtkStatus): boolean {
  return s.state === "streaming" && (s.ageMs ?? Infinity) > 5000;
}

/** What the top bar chip shows while corrections run; null when they are off. */
export interface RtkChipView {
  tone: "ok" | "warn" | "bad";
  /** fix: the active vehicle's fix and the rate; rate: no vehicle, just the rate. */
  kind: "fix" | "rate" | "connecting" | "waiting" | "stale" | "error";
  fix?: FixKind;
  rate?: string;
  staleS?: number;
}

/** The top bar chip for this status and the active vehicle's GPS fix type (null without a vehicle). */
export function rtkChip(s: RtkStatus | null, fixType: number | null): RtkChipView | null {
  if (!s || s.state === "off") return null;
  if (s.state === "error") return { tone: "bad", kind: "error" };
  if (s.state === "connecting" || s.state === "waiting") return { tone: "warn", kind: s.state };
  if (isStale(s)) return { tone: "bad", kind: "stale", staleS: Math.round((s.ageMs ?? 0) / 1000) };
  const rate = rateText(s.rateBps);
  if (fixType === null) return { tone: "ok", kind: "rate", rate };
  const fix = fixKind(fixType);
  return { tone: fix === "fixed" ? "ok" : fix === "none" ? "bad" : "warn", kind: "fix", fix, rate };
}

/** The status line for the RTK panel (key and values for `t`). */
export function rtkStateText(t: TFunction, s: RtkStatus): string {
  if (s.state === "error") return t(`rtk.error.${s.code}`, { retry: s.retryS ?? 0 });
  if (s.state === "waiting" && s.waitingForPosition) return t("rtk.state.waitingPosition");
  if (isStale(s)) return t("rtk.state.stale", { s: Math.round((s.ageMs ?? 0) / 1000) });
  return t(`rtk.state.${s.state}`);
}

/** The RTK status, refreshed once a second while something shows it. */
export const useRtk = create<{ status: RtkStatus | null; watchers: number }>(() => ({ status: null, watchers: 0 }));
let timer: ReturnType<typeof setInterval> | undefined;

async function poll() {
  try {
    useRtk.setState({ status: await core.rtkStatus() });
  } catch {
    /* not in the app (tests, browser preview) */
  }
}

/** Start polling; returns the function that stops it. */
export function watchRtk(): () => void {
  useRtk.setState((s) => ({ watchers: s.watchers + 1 }));
  if (!timer) {
    void poll();
    timer = setInterval(() => void poll(), 1000);
  }
  return () => {
    useRtk.setState((s) => ({ watchers: s.watchers - 1 }));
    if (useRtk.getState().watchers <= 0 && timer) {
      clearInterval(timer);
      timer = undefined;
    }
  };
}

/** Refresh now (after start or stop). */
export const refreshRtk = poll;
