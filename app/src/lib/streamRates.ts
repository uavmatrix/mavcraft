// Telemetry stream rates (Mission Planner's "Telemetry rates"): our tuned
// default, custom rates per group, or whatever the vehicle's SRx/MAV_x
// parameters say. Pushed to the core at startup and on every change.
import { invoke } from "@tauri-apps/api/core";
import { inTauri } from "./core";
import { definePrefs } from "./prefs";

export type RateMode = "auto" | "custom" | "vehicle";

export interface StreamRates {
  mode: RateMode;
  attitude: number;
  hud: number;
  position: number;
  status: number;
  rc: number;
  sensors: number;
  extra: number;
}

/** The groups, in the order the drawer lists them. */
export const RATE_GROUPS = ["attitude", "hud", "position", "status", "rc", "sensors", "extra"] as const;

/** What Auto asks for; also where Custom starts. */
export const RATES_AUTO: StreamRates = { mode: "auto", attitude: 30, hud: 20, position: 20, status: 2, rc: 5, sensors: 2, extra: 2 };

/** For slow radios (SiK at 57600 shared with other traffic). */
export const RATES_LOW: Omit<StreamRates, "mode"> = { attitude: 8, hud: 4, position: 3, status: 1, rc: 0, sensors: 0, extra: 1 };

/**
 * For LoRa trackers and other links of a few hundred bytes a second (a
 * balloon or rocket): position and HUD once a second, status every two.
 */
export const RATES_LORA: Omit<StreamRates, "mode"> = { attitude: 1, hud: 1, position: 1, status: 0.5, rc: 0, sensors: 0, extra: 0 };

export const useStreamRates = definePrefs<StreamRates>("rates", RATES_AUTO);

/** Rough MAVLink 2 payload per second for these rates, bytes (to compare choices). */
export function estimateBytes(r: Omit<StreamRates, "mode">): number {
  // Typical framed sizes: ATTITUDE 40, VFR_HUD 32, GLOBAL_POSITION_INT 40,
  // status group ~140 (SYS_STATUS, GPS_RAW_INT, NAV_CONTROLLER_OUTPUT…),
  // RC group ~90, sensors ~60, extra ~110.
  return r.attitude * 40 + r.hud * 32 + r.position * 40 + r.status * 140 + r.rc * 90 + r.sensors * 60 + r.extra * 110;
}

export async function applyStreamRates() {
  if (!inTauri) return;
  const { set: _s, reset: _r, ...rates } = useStreamRates.getState();
  await invoke("gcs_set_stream_rates", { rates });
}

let started = false;
/** Push now and after every change. */
export function startStreamRates() {
  if (started) return;
  started = true;
  void applyStreamRates().catch(() => {});
  useStreamRates.subscribe(() => void applyStreamRates().catch(() => {}));
}
