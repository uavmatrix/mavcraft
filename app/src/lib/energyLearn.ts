// Learns each vehicle's average current in flight, so the Plan view's mission
// stats can say how much battery a mission takes. While a vehicle is armed and
// flying, battery current is integrated over time; when it lands, the flight's
// average is blended into what was stored for that vehicle (newer flights
// count more). Short hops (under a minute) are left out: they are mostly
// takeoff and landing.
import type { Telemetry } from "./core";
import { definePrefs } from "./prefs";

export interface LearnedRate {
  /** Average current in flight, amps. */
  amps: number;
  flights: number;
  /** Total time flown behind the average, seconds. */
  seconds: number;
  /** When it was last updated, ms since epoch. */
  at: number;
}

export const useEnergy = definePrefs("missionEnergy", {
  /** Learned average current per vehicle (vehicleKey). */
  learned: {} as Record<string, LearnedRate>,
  /** What the user typed, amps; 0 = use the learned value. */
  manualA: 0,
  /** The stats panel under the Plan toolbar is open. */
  open: false,
});

export const MIN_FLIGHT_S = 60;
/** Weight of the newest flight in the running average. */
const NEW_WEIGHT = 0.4;

export function vehicleKey(t: Pick<Telemetry, "firmware" | "class" | "sysid">): string {
  return `${t.firmware ?? "?"}/${t.class ?? "?"}/${t.sysid}`;
}

/** Armed and above 1 m or moving, as the core's fleet code decides it. */
export function flying(t: Pick<Telemetry, "armed" | "alt_rel" | "groundspeed">): boolean {
  return t.armed && (t.alt_rel > 1 || t.groundspeed > 1);
}

export interface FlightAcc {
  key: string;
  seconds: number;
  /** Amp-seconds. */
  charge: number;
  lastAt: number | null;
}

export function newAcc(key: string): FlightAcc {
  return { key, seconds: 0, charge: 0, lastAt: null };
}

/**
 * One telemetry sample. Returns the flight's average current when a flight
 * long enough to count just ended, else null. `now` is in ms.
 */
export function learnStep(acc: FlightAcc, t: Pick<Telemetry, "armed" | "alt_rel" | "groundspeed" | "battery_current">, now: number): number | null {
  const up = flying(t);
  if (up) {
    if (acc.lastAt !== null) {
      // Gaps over 5 s (lost link) aren't integrated.
      const dt = (now - acc.lastAt) / 1000;
      if (dt > 0 && dt < 5 && t.battery_current > 0) {
        acc.seconds += dt;
        acc.charge += t.battery_current * dt;
      }
    }
    acc.lastAt = now;
    return null;
  }
  const done = acc.seconds >= MIN_FLIGHT_S ? acc.charge / acc.seconds : null;
  acc.seconds = 0;
  acc.charge = 0;
  acc.lastAt = null;
  return done;
}

/** Blend a flight's average into the stored rate. */
export function blend(prev: LearnedRate | undefined, amps: number, seconds: number, at: number): LearnedRate {
  if (!prev) return { amps, flights: 1, seconds, at };
  return { amps: prev.amps * (1 - NEW_WEIGHT) + amps * NEW_WEIGHT, flights: prev.flights + 1, seconds: prev.seconds + seconds, at };
}

let started = false;

/** Watch the active vehicle and learn its rate. Call once from the app. */
export async function startEnergyLearning() {
  if (started) return;
  started = true;
  // Imported here so tests of the pure parts don't load the app store.
  const { useApp } = await import("./store");
  const { useLogs } = await import("./logs");
  let acc: FlightAcc | null = null;
  useApp.subscribe((s, prev) => {
    const t = s.t;
    if (!t || t === prev.t) return;
    // Replays and the demo vehicle aren't real batteries.
    if (s.demo || useLogs.getState().replay) {
      acc = null;
      return;
    }
    const key = vehicleKey(t);
    if (!acc || acc.key !== key) acc = newAcc(key);
    const secs = acc.seconds;
    const amps = learnStep(acc, t, Date.now());
    if (amps !== null) {
      const e = useEnergy.getState();
      e.set({ learned: { ...e.learned, [key]: blend(e.learned[key], amps, secs, Date.now()) } });
    }
  });
}
