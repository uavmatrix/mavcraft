// Telemetry values a gadget can show. `bad` says which direction is dangerous:
// "low" (battery), "high" (vibration), or "both" (attitude).
import type { Telemetry } from "./core";

export interface Field {
  key: string;
  unit: string;
  decimals: number;
  min: number;
  max: number;
  bad: "low" | "high" | "both" | "none";
  warn?: number;
  crit?: number;
  get: (t: Telemetry) => number;
}

export const FIELDS: Field[] = [
  { key: "airspeed", unit: "m/s", decimals: 1, min: 0, max: 40, bad: "high", warn: 28, crit: 34, get: (t) => t.airspeed },
  { key: "groundspeed", unit: "m/s", decimals: 1, min: 0, max: 40, bad: "high", warn: 28, crit: 34, get: (t) => t.groundspeed },
  { key: "alt_rel", unit: "m", decimals: 1, min: 0, max: 150, bad: "high", warn: 110, crit: 120, get: (t) => t.alt_rel },
  { key: "alt_msl", unit: "m", decimals: 0, min: 0, max: 3000, bad: "none", get: (t) => t.alt_msl },
  { key: "climb", unit: "m/s", decimals: 1, min: -10, max: 10, bad: "both", warn: 5, crit: 8, get: (t) => t.climb },
  { key: "heading", unit: "°", decimals: 0, min: 0, max: 360, bad: "none", get: (t) => t.heading },
  { key: "throttle", unit: "%", decimals: 0, min: 0, max: 100, bad: "high", warn: 80, crit: 95, get: (t) => t.throttle },
  { key: "battery_voltage", unit: "V", decimals: 2, min: 10, max: 26, bad: "low", get: (t) => t.battery_voltage },
  { key: "battery_remaining", unit: "%", decimals: 0, min: 0, max: 100, bad: "low", warn: 30, crit: 15, get: (t) => t.battery_remaining },
  { key: "battery_current", unit: "A", decimals: 1, min: 0, max: 100, bad: "high", warn: 60, crit: 80, get: (t) => t.battery_current },
  { key: "dist_to_home", unit: "m", decimals: 0, min: 0, max: 2000, bad: "high", warn: 1000, crit: 1500, get: (t) => t.dist_to_home },
  { key: "wp_dist", unit: "m", decimals: 0, min: 0, max: 1000, bad: "none", get: (t) => t.wp_dist },
  { key: "roll", unit: "°", decimals: 0, min: -60, max: 60, bad: "both", warn: 35, crit: 45, get: (t) => (t.roll * 180) / Math.PI },
  { key: "pitch", unit: "°", decimals: 0, min: -60, max: 60, bad: "both", warn: 30, crit: 40, get: (t) => (t.pitch * 180) / Math.PI },
  { key: "gps_sats", unit: "", decimals: 0, min: 0, max: 30, bad: "low", warn: 10, crit: 6, get: (t) => t.gps_sats },
  { key: "gps_hdop", unit: "", decimals: 2, min: 0, max: 5, bad: "high", warn: 1.5, crit: 2.5, get: (t) => t.gps_hdop },
  { key: "vibration", unit: "m/s²", decimals: 1, min: 0, max: 90, bad: "high", warn: 30, crit: 60, get: (t) => Math.max(t.vibe_x, t.vibe_y, t.vibe_z) },
  { key: "rssi", unit: "", decimals: 0, min: 0, max: 255, bad: "low", get: (t) => t.rssi },
  { key: "link_loss", unit: "%", decimals: 1, min: 0, max: 100, bad: "high", warn: 5, crit: 20, get: (t) => t.link_loss_pct },
];

const BY_KEY = new Map(FIELDS.map((f) => [f.key, f]));
export const field = (k: string) => BY_KEY.get(k) ?? FIELDS[0];

export type Level = "ok" | "warn" | "crit";

/** Colour level of a value against thresholds; `bad` decides the direction. */
export function level(v: number, bad: Field["bad"], warn?: number, crit?: number): Level {
  if (!isFinite(v) || bad === "none") return "ok";
  const over = (x?: number) => x !== undefined && (bad === "high" ? v >= x : bad === "low" ? v <= x : Math.abs(v) >= x);
  if (over(crit)) return "crit";
  if (over(warn)) return "warn";
  return "ok";
}
