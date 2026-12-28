// The always-on label above each vehicle on the Fly map: which values it can
// show, how they read, and where each label goes so that labels in a fleet
// never sit on top of each other or on another vehicle's icon.
import type { TFunction } from "i18next";
import type { Firmware, NamedValue, VehicleClass, VehicleCommands } from "./core";
import { waypointFlown } from "./missionProgress";
import { fmtValue } from "./fields";
import { staleAge } from "./staleness";
import { fmtDist, fmtNum, prefs, unitOf } from "./units";
import { modeLabel } from "./modeName";
import { isolate } from "./bidi";

/** Values a label can show. Kept to what every vehicle in a fleet reports. */
export const LABEL_FIELDS = ["name", "mode", "armed", "alt", "speed", "climb", "battery", "voltage", "gps", "home", "wp", "link"] as const;
export type LabelField = (typeof LABEL_FIELDS)[number];
export type LabelShow = "off" | "fleet" | "always";

export const DEFAULT_LABEL_FIELDS: LabelField[] = ["name", "mode", "battery", "alt"];

/** A value a Lua script sends by name, `nv:batt_temp`; shown after the fixed fields. */
export type NamedLabel = `nv:${string}`;
export type LabelChoice = LabelField | NamedLabel;
export const NV = "nv:";
export const namedLabel = (name: string): NamedLabel => `nv:${name}`;
export const isNamedLabel = (f: string): f is NamedLabel => f.startsWith(NV) && f.length > NV.length;

/** What a label reads; the active vehicle's telemetry and a fleet entry both fit. */
export interface LabelSource {
  sysid: number;
  mode: string;
  armed: boolean;
  alt_rel: number;
  groundspeed: number;
  climb: number;
  battery_remaining: number;
  battery_voltage: number;
  gps_fix: number;
  gps_sats: number;
  has_home: boolean;
  dist_to_home: number;
  wp_current: number;
  wp_dist: number;
  mission_state?: number;
  link_loss_pct: number;
  /** Fleet entries only. */
  health?: string;
  age_ms?: number;
  /** Its mode names, from the fleet list. */
  commands?: Pick<VehicleCommands, "mission">;
  /** Values scripts send by name. */
  named?: NamedValue[];
  /** Names the mode the vehicle's own way (a sub's Depth hold). */
  firmware?: Firmware | null;
  class?: VehicleClass | null;
}

export type Tone = "" | "warn" | "crit" | "ok" | "nolink" | "never";
export interface LabelPart {
  f: LabelChoice;
  text: string;
  tone: Tone;
}

/** Fields in their fixed reading order, then named values as picked; unknown ones dropped. */
export function orderFields(fields: readonly string[]): LabelChoice[] {
  const named = [...new Set(fields.filter(isNamedLabel))];
  return [...LABEL_FIELDS.filter((f) => fields.includes(f)), ...named];
}

/**
 * How long a vehicle has been silent, ms, or undefined while its data is live.
 * Infinity: no heartbeat heard yet. The active vehicle's comes from the HUD's
 * watchdog (`noLinkMs`); a fleet entry's from its link health.
 */
export function noLinkAge(v: LabelSource, noLinkMs?: number): number | undefined {
  if (noLinkMs !== undefined) return noLinkMs;
  return v.health === "stale" || v.health === "lost" ? (v.age_ms ?? 0) : undefined;
}

/**
 * The label's values (without the name, which is drawn on its own). With no
 * link, the old values would pass for live ones, so the label says how long
 * the vehicle has been silent instead.
 */
export function labelParts(v: LabelSource, fields: readonly string[], t: TFunction, noLinkMs?: number): LabelPart[] {
  const u = prefs();
  const out: LabelPart[] = [];
  const silent = noLinkAge(v, noLinkMs);
  if (silent !== undefined) {
    const age = staleAge(silent, t("hud.staleAge", { s: "\u0001" }));
    return [age ? { f: "link", text: `${t("vehicleLabel.noLink")} ${age}`, tone: "nolink" } : { f: "link", text: t("hud.staleNever"), tone: "never" }];
  }
  for (const f of orderFields(fields)) {
    if (isNamedLabel(f)) {
      // Only while the vehicle sends it: an old value would read as live.
      const name = f.slice(NV.length);
      const nv = v.named?.find((n) => n.name === name);
      if (nv) out.push({ f, text: `${name} ${fmtValue(nv.value, -1)}`, tone: "" });
      continue;
    }
    switch (f) {
      case "mode":
        if (v.mode) out.push({ f, text: modeLabel(v.mode, v), tone: "" });
        break;
      case "armed":
        out.push({ f, text: t(v.armed ? "vehicleLabel.armedShort" : "vehicleLabel.disarmedShort"), tone: v.armed ? "warn" : "" });
        break;
      case "alt":
        out.push({ f, text: `${fmtNum("alt", v.alt_rel, 0, u)} ${unitOf("alt", u)}`, tone: "" });
        break;
      case "speed":
        out.push({ f, text: `${fmtNum("speed", v.groundspeed, 1, u)} ${unitOf("speed", u)}`, tone: "" });
        break;
      case "climb": {
        const c = fmtNum("vspeed", v.climb, 1, u);
        out.push({ f, text: `${v.climb > 0.05 ? "↑" : v.climb < -0.05 ? "↓" : ""}${c.replace("-", "")} ${unitOf("vspeed", u)}`, tone: "" });
        break;
      }
      case "battery":
        if (v.battery_remaining >= 0) out.push({ f, text: isolate(`${v.battery_remaining}%`), tone: batteryTone(v.battery_remaining) });
        else if (!fields.includes("voltage")) out.push({ f, text: isolate(`${v.battery_voltage.toFixed(1)} V`), tone: "" });
        break;
      case "voltage":
        out.push({ f, text: isolate(`${v.battery_voltage.toFixed(1)} V`), tone: "" });
        break;
      case "gps":
        out.push({ f, text: v.gps_fix < 2 ? t("vehicleLabel.noFix") : t("vehicleLabel.sats", { n: v.gps_sats }), tone: v.gps_fix < 3 ? "crit" : v.gps_sats < 8 ? "warn" : "" });
        break;
      case "home":
        if (v.has_home) out.push({ f, text: `⌂ ${fmtDist(v.dist_to_home, u)}`, tone: "" });
        break;
      case "wp":
        {
          const wp = waypointFlown(v, v.commands?.mission);
          if (wp !== null) out.push({ f, text: `WP${wp} ${fmtDist(v.wp_dist, u)}`, tone: "" });
        }
        break;
      case "link":
        out.push({ f, text: v.health === "stale" ? t("vehicleLabel.stale") : `${t("vehicleLabel.link")} ${(100 - v.link_loss_pct).toFixed(0)}%`, tone: v.health === "stale" || v.link_loss_pct >= 20 ? "crit" : v.link_loss_pct >= 5 ? "warn" : "" });
        break;
    }
  }
  return out;
}

export function batteryTone(pct: number): Tone {
  return pct <= 15 ? "crit" : pct <= 30 ? "warn" : "";
}

// ------------------------------------------------------------------ placement

export type Spot = "above" | "below" | "right" | "left";
export interface LabelBox {
  id: number;
  /** The vehicle on screen, px. */
  x: number;
  y: number;
  /** Full and name-only size, px. */
  w: number;
  h: number;
  wCompact: number;
  /** Lower goes first and keeps the best spot. */
  prio: number;
  /** The vehicle icon's radius, px (scales with the icon size); ICON_R when left out. */
  r?: number;
}
export interface Placed {
  spot: Spot;
  compact: boolean;
  hidden: boolean;
  /** Top-left of the label relative to the vehicle, px. */
  dx: number;
  dy: number;
}

/** Half the vehicle icon, px, plus a little air. */
export const ICON_R = 19;
const GAP = 2;

interface Rect {
  l: number;
  t: number;
  r: number;
  b: number;
}
const hit = (a: Rect, b: Rect) => a.l < b.r && b.l < a.r && a.t < b.b && b.t < a.b;

function offset(spot: Spot, w: number, h: number, R: number): [number, number] {
  switch (spot) {
    case "above":
      return [-w / 2, -R - GAP - h];
    case "below":
      return [-w / 2, R + GAP];
    case "right":
      return [R + GAP, -h / 2];
    case "left":
      return [-R - GAP - w, -h / 2];
  }
}

const SPOTS: Spot[] = ["above", "below", "right", "left"];

/**
 * Give each label a spot: above its vehicle when there is room, else below,
 * right or left, else just the name, else nothing. Labels never cover another
 * label or any vehicle icon. Higher priority (the active vehicle, then the
 * selected ones) is placed first; the first label always shows. With `view`,
 * labels also stay inside the map.
 */
export function placeLabels(boxes: LabelBox[], view?: { w: number; h: number }): Map<number, Placed> {
  const icons: Rect[] = boxes.map((b) => {
    const R = b.r ?? ICON_R;
    return { l: b.x - R + 2, t: b.y - R + 2, r: b.x + R - 2, b: b.y + R - 2 };
  });
  const taken: Rect[] = [];
  const out = new Map<number, Placed>();
  const sorted = [...boxes].sort((a, b) => a.prio - b.prio || a.id - b.id);
  // Off the map's edge counts as taken, so a label near the edge flips inwards.
  const inView = (r: Rect) => !view || (r.l >= 0 && r.t >= 0 && r.r <= view.w && r.b <= view.h);
  const free = (r: Rect) => inView(r) && !taken.some((x) => hit(x, r)) && !icons.some((x) => hit(x, r));
  const rect = (b: LabelBox, spot: Spot, w: number) => {
    const [dx, dy] = offset(spot, w, b.h, b.r ?? ICON_R);
    return { dx, dy, r: { l: b.x + dx, t: b.y + dy, r: b.x + dx + w, b: b.y + dy + b.h } };
  };
  for (const [i, b] of sorted.entries()) {
    let placed: Placed | null = null;
    search: for (const compact of [false, true]) {
      for (const spot of SPOTS) {
        const c = rect(b, spot, compact ? b.wCompact : b.w);
        if (!free(c.r)) continue;
        taken.push(c.r);
        placed = { spot, compact, hidden: false, dx: c.dx, dy: c.dy };
        break search;
      }
    }
    if (!placed && i === 0) {
      // The first label (the active vehicle) always shows, in full, above.
      const c = rect(b, "above", b.w);
      taken.push(c.r);
      placed = { spot: "above", compact: false, hidden: false, dx: c.dx, dy: c.dy };
    }
    out.set(b.id, placed ?? { spot: "above", compact: true, hidden: true, dx: 0, dy: 0 });
  }
  return out;
}
