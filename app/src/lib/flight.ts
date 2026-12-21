// Balloon and rocket flights: the core's flight tracker (phase, events,
// statistics, landing prediction), polled while a vehicle is connected, the
// user's predictor settings, and the last known flight kept across restarts
// so the payload can still be found after the link or the app is gone.
import { create } from "zustand";
import i18n from "../i18n";
import { core, inTauri, type FlightEvent, type FlightForecast, type FlightKind, type FlightPoint, type FlightPrediction, type FlightSettings, type FlightView, type ForecastRequest, type Release } from "./core";
import { bearingDeg, distanceM } from "./geo";
import { setFieldProfile } from "./fields";
import { definePrefs } from "./prefs";
import { prefs, type UnitPrefs } from "./units";
import type { TrailPoint } from "./trailLine";
import { isolate } from "./bidi";

/** MAV_TYPE values flown as a balloon or rocket. */
export const MAV_TYPE_AIRSHIP = 7;
export const MAV_TYPE_FREE_BALLOON = 8;
export const MAV_TYPE_ROCKET = 9;

export function flightKindOf(mavType: number | undefined): FlightKind {
  return mavType === MAV_TYPE_FREE_BALLOON ? "balloon" : mavType === MAV_TYPE_ROCKET ? "rocket" : "other";
}

/** A balloon or rocket: the HUD, gadgets and Fly view use their wide ranges. */
export const isHighAlt = (mavType: number | undefined) => flightKindOf(mavType) !== "other";

/** The mode the HUD writes: none for a balloon or rocket without modes (its mode is UNKNOWN). */
export const hudMode = (mavType: number | undefined, mode: string) => (isHighAlt(mavType) && mode === "UNKNOWN" ? "" : mode);

/**
 * Whether the top bar shows a flight mode chip. A balloon or rocket mostly
 * has no flight modes (its mode is UNKNOWN): it shows its flight phase there
 * instead. One that flies an autopilot with modes keeps the mode chip.
 */
export function showsModeChip(mavType: number | undefined, mode: string, modeCount: number): boolean {
  return !isHighAlt(mavType) || (modeCount > 0 && mode !== "UNKNOWN");
}

export interface FlightPrefs extends FlightSettings {
  /** The flight card: "auto" shows it for balloons and rockets, "on" for any vehicle. */
  card: "auto" | "on" | "off";
  /** Draw the predicted path and landing area on the map. */
  showPrediction: boolean;
  /** Expected ascent rate, m/s (for the forecast). */
  ascent_rate: number;
  /** How the cutdown button releases the payload. */
  release: Release;
}

export const useFlightPrefs = definePrefs<FlightPrefs>("flight", {
  burst_alt: 30_000,
  descent_rate: 5,
  ground_alt: null,
  card: "auto",
  showPrediction: true,
  ascent_rate: 5,
  release: { kind: "parachute" },
});

/** What the app remembers about the last balloon or rocket flight. */
export interface LastFlight {
  sysid: number;
  kind: FlightKind;
  /** Wall-clock time of the last fix, ms since 1970. */
  at: number;
  last: FlightPoint;
  landed: boolean;
  prediction: { lat: number; lon: number; radius: number } | null;
}

export const useLastFlight = definePrefs<{ flight: LastFlight | null }>("flightLast", { flight: null });

export const useFlight = create<{ view: FlightView | null }>(() => ({ view: null }));

export function settingsOf(p: FlightSettings): FlightSettings {
  return { burst_alt: p.burst_alt, descent_rate: p.descent_rate, ground_alt: p.ground_alt };
}

/** Whether the flight card shows a live flight of this kind of vehicle. */
export function cardShown(card: FlightPrefs["card"], kind: FlightKind): boolean {
  return card === "on" || (card === "auto" && kind !== "other");
}

/** Whether flight tracker events (launch, apogee, landing) pop up for a vehicle of this MAV_TYPE: when its flight card shows. */
export function flightToasts(mavType: number | undefined, card: FlightPrefs["card"] = useFlightPrefs.getState().card): boolean {
  return cardShown(card, flightKindOf(mavType));
}

/** Remember a balloon or rocket flight's last position (no more than every 5 s, or at once on landing). */
export function remember(v: FlightView, now: number, prev: LastFlight | null): LastFlight | null {
  if (v.kind === "other" || !v.last || v.phase === "ground") return prev;
  const landed = v.phase === "landed";
  if (prev && prev.sysid === v.sysid && !landed && now - prev.at < 5000 && prev.landed === landed) return prev;
  const age = v.last_age ?? 0;
  return {
    sysid: v.sysid,
    kind: v.kind,
    at: now - age * 1000,
    last: v.last,
    landed,
    prediction: v.prediction ? { lat: v.prediction.lat, lon: v.prediction.lon, radius: v.prediction.radius } : prev?.prediction ?? null,
  };
}

let started = false;

/** Poll the core's flight tracker: once a second, 4 times a second for a rocket in flight. */
export function startFlightBridge(): () => void {
  if (started || !inTauri) return () => {};
  started = true;
  let stop = false;
  void core.flightSettings(settingsOf(useFlightPrefs.getState())).catch(() => {});
  const unsub = useFlightPrefs.subscribe((s, p) => {
    if (s.burst_alt !== p.burst_alt || s.descent_rate !== p.descent_rate || s.ground_alt !== p.ground_alt) {
      void core.flightSettings(settingsOf(s)).catch(() => {});
    }
  });
  const loop = async () => {
    while (!stop) {
      let fast = false;
      try {
        const v = await core.flightStatus();
        useFlight.setState({ view: v });
        setFieldProfile(v.kind === "other" ? "default" : "highAlt");
        const last = useLastFlight.getState();
        const next = remember(v, Date.now(), last.flight);
        if (next !== last.flight) last.set({ flight: next });
        fast = v.kind === "rocket" && (v.phase === "ascent" || v.phase === "descent");
      } catch {
        /* not connected yet */
      }
      await new Promise((r) => setTimeout(r, fast ? 250 : 1000));
    }
  };
  void loop();
  return () => {
    stop = true;
    unsub();
    started = false;
  };
}

/** Altitude for flight read-outs: "31.24 km" / "850 m", or feet with thousands grouped. */
export function fmtAltitude(m: number, u: UnitPrefs = prefs()): string {
  if (!isFinite(m)) return "—";
  if (u.alt === "ft") return `${Math.round(m / 0.3048).toLocaleString("en-US")} ft`;
  return Math.abs(m) >= 10_000 ? isolate(`${(m / 1000).toFixed(2)} km`) : isolate(`${Math.round(m)} m`);
}

/** "1:02:05" or "4:07". */
export function fmtDuration(s: number): string {
  if (!isFinite(s) || s < 0) return "—";
  const t = Math.round(s);
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const sec = String(t % 60).padStart(2, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${sec}` : `${m}:${sec}`;
}

/** "T+1:02:05" for a time since launch (negative before). */
export const fmtFlightTime = (t: number) => (t < 0 ? `T-${fmtDuration(-t)}` : `T+${fmtDuration(t)}`);

export const fmtLatLon = (lat: number, lon: number) => `${lat.toFixed(5)}, ${lon.toFixed(5)}`;

/** A web map link that opens on any phone or computer. */
export const mapsUrl = (lat: number, lon: number) => `https://www.google.com/maps/search/?api=1&query=${lat.toFixed(6)},${lon.toFixed(6)}`;

/** Distance and bearing from you (the ground station's position) to a spot. */
export function fromYou(you: { lat: number; lon: number } | null, to: { lat: number; lon: number } | null): { dist: number; bearing: number } | null {
  if (!you || !to) return null;
  return { dist: distanceM(you.lat, you.lon, to.lat, to.lon), bearing: bearingDeg(you.lat, you.lon, to.lat, to.lon) };
}

/** Compass point for a bearing ("NE"). */
export function compass(b: number): string {
  const pts = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"];
  return pts[Math.round((((b % 360) + 360) % 360) / 45) % 8];
}

/** Where to go: the landing if seen, else the prediction, else the last fix. */
export function recoveryTarget(v: FlightView | null, last: LastFlight | null): { lat: number; lon: number; what: "landed" | "predicted" | "last" } | null {
  if (v && v.kind !== "other" && v.last && v.phase !== "ground") {
    if (v.phase === "landed") return { lat: v.last.lat, lon: v.last.lon, what: "landed" };
    if (v.prediction) return { lat: v.prediction.lat, lon: v.prediction.lon, what: "predicted" };
    return { lat: v.last.lat, lon: v.last.lon, what: "last" };
  }
  if (!last) return null;
  if (last.landed) return { lat: last.last.lat, lon: last.last.lon, what: "landed" };
  if (last.prediction) return { lat: last.prediction.lat, lon: last.prediction.lon, what: "predicted" };
  return { lat: last.last.lat, lon: last.last.lon, what: "last" };
}

/** A short description of what the prediction assumes. */
export function predictionNote(p: FlightPrediction): string {
  if (p.if_cut_now) return i18n.t("flight.pred.ifCut");
  if (p.from_burst && p.burst_alt !== null) return i18n.t("flight.pred.fromBurst", { alt: fmtAltitude(p.burst_alt) });
  return i18n.t("flight.pred.descent");
}

// ----- HUD scaling -----------------------------------------------------------

const NICE = [1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000];

/**
 * Tape tick spacing [minor, major] for a value changing at `rate` per second.
 * The tape shows 5 majors; it keeps at least ~6 s of change in view, so a
 * balloon falling at 40 m/s or a rocket at 250 m/s doesn't blur the tape.
 * `base` is the normal [minor, major].
 */
export function tapeSteps(rate: number, base: [number, number]): [number, number] {
  const want = (Math.abs(rate) * 6) / 5;
  if (!isFinite(want) || want <= base[1]) return base;
  const major = NICE.find((n) => n >= want) ?? NICE[NICE.length - 1];
  return [major / 2, major];
}

/** Full scale of the HUD climb bar: 5, or the next of 10/20/50/100/200/500 that holds the rate. */
export function climbRange(climb: number): number {
  const a = Math.abs(climb);
  if (!isFinite(a) || a <= 5) return 5;
  return [10, 20, 50, 100, 200, 500].find((n) => n >= a) ?? 500;
}

// ----- map ---------------------------------------------------------------------

/** What the layer draws, worked out apart from Leaflet (tested). */
export interface FlightDrawing {
  path: [number, number][];
  /** The forecast flight (before launch, and for comparison after). */
  forecast: { path: [number, number][]; landing: { lat: number; lon: number; title: string } } | null;
  target: { lat: number; lon: number; what: "landed" | "predicted" | "last"; radius: number; title: string } | null;
  events: { kind: FlightEvent["kind"]; lat: number; lon: number; title: string }[];
}

export function flightDrawing(v: FlightView | null, last: LastFlight | null, showPrediction: boolean): FlightDrawing {
  const live = v && v.kind !== "other" && v.last && v.phase !== "ground" ? v : null;
  const out: FlightDrawing = { path: [], forecast: null, target: null, events: [] };
  const f = v?.forecast ?? null;
  if (showPrediction && f) out.forecast = forecastDrawing(f);
  if (!live && !last) return out;
  const p = live?.prediction ?? null;
  if (showPrediction && p) out.path = p.path.map(([lat, lon]) => [lat, lon]);
  const tgt = recoveryTarget(live, live ? null : last);
  if (tgt && (showPrediction || tgt.what !== "predicted")) {
    const radius = tgt.what === "predicted" ? (p?.radius ?? last?.prediction?.radius ?? 0) : 0;
    const title =
      tgt.what === "predicted" && p
        ? i18n.t("flight.map.predicted", { time: fmtDuration(p.time_to_land) })
        : i18n.t(`flight.map.${tgt.what}`);
    out.target = { ...tgt, radius, title };
  }
  for (const e of live?.events ?? []) {
    out.events.push({ kind: e.kind, lat: e.at.lat, lon: e.at.lon, title: `${i18n.t(`flight.event.${e.kind}`)} · ${fmtAltitude(e.at.alt)} · ${fmtFlightTime(e.at.t)}` });
  }
  return out;
}


/** Points that frame the whole flight: the track so far, the prediction and you. */
export function flightExtent(trail: TrailPoint[], d: FlightDrawing, you: { lat: number; lon: number } | null): [number, number][] {
  const pts: [number, number][] = [...trail.map((p): [number, number] => [p[0], p[1]]), ...d.path, ...(d.forecast?.path ?? []), ...d.events.map((e): [number, number] => [e.lat, e.lon])];
  if (d.target) pts.push([d.target.lat, d.target.lon]);
  if (you) pts.push([you.lat, you.lon]);
  return pts;
}

function forecastDrawing(f: FlightForecast): NonNullable<FlightDrawing["forecast"]> {
  const [lat, lon] = f.landing;
  return {
    path: f.path.map(([la, lo]) => [la, lo]),
    landing: { lat, lon, title: i18n.t("flight.forecast.mapLanding", { time: fmtDuration(f.flight_time) }) },
  };
}

// ----- forecast ------------------------------------------------------------------

/** Where the forecast flight starts. */
export type LaunchSite = "vehicle" | "you";

/**
 * The forecast request for a launch at `site` (the vehicle on the pad, or
 * your position) at `launchTime` (Unix s), with the card's numbers. Null
 * without a position there.
 */
export function forecastRequest(
  site: LaunchSite,
  v: FlightView | null,
  you: { lat: number; lon: number; altMsl?: number | null } | null,
  launchTime: number,
  p: Pick<FlightPrefs, "ascent_rate" | "burst_alt" | "descent_rate">,
): ForecastRequest | null {
  const at = site === "vehicle" ? (v?.last ? { ...v.last, altMsl: v.last.alt } : null) : you;
  if (!at) return null;
  return {
    lat: at.lat,
    lon: at.lon,
    alt: at.altMsl ?? 0,
    launch_time: Math.round(launchTime),
    ascent_rate: p.ascent_rate,
    burst_alt: p.burst_alt,
    descent_rate: p.descent_rate,
  };
}

/** A datetime-local input's value ("2026-12-05T14:30") as Unix seconds, or null. */
export function parseLaunchTime(local: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(local)) return null;
  const ms = new Date(local).getTime();
  return Number.isFinite(ms) ? ms / 1000 : null;
}

/** Unix seconds as a datetime-local input's value, in local time. */
export function launchTimeInput(unix: number): string {
  const d = new Date(unix * 1000);
  const z = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())}T${z(d.getHours())}:${z(d.getMinutes())}`;
}

// ----- cutdown -------------------------------------------------------------------

/** Whether the card offers the cutdown: a live flight on its way up or floating (or on the pad, to test). */
export function canCutDown(v: FlightView | null): boolean {
  return !!v && v.kind !== "other" && v.phase !== "descent" && v.phase !== "landed";
}

/** A release setting that is sure to be sent (the core refuses the rest). */
export function validRelease(r: Release): boolean {
  if (r.kind === "servo") return Number.isInteger(r.channel) && r.channel >= 1 && r.channel <= 16 && r.pwm >= 500 && r.pwm <= 2500;
  if (r.kind === "relay") return Number.isInteger(r.instance) && r.instance >= 0 && r.instance < 16;
  return true;
}

// ----- GPS model -----------------------------------------------------------------

/** u-blox dynamic models ArduPilot can set (GPS_NAVFILTER) that work in the air: <1 g, <2 g, <4 g. */
export const AIRBORNE_NAVFILTER = [6, 7, 8];

/**
 * Why the GPS may give up high or fast: u-blox receivers stop reporting a
 * position above 12 km or 100 m/s unless set to an airborne model. Null when
 * fine or unknown (not ArduPilot, or parameters not loaded).
 */
export function gpsModelWarning(kind: FlightKind, firmware: string | null | undefined, navfilter: number | undefined): "notAirborne" | "rocketG" | null {
  if (kind === "other" || firmware !== "ardupilot" || navfilter === undefined) return null;
  const m = Math.round(navfilter);
  if (!AIRBORNE_NAVFILTER.includes(m)) return "notAirborne";
  if (kind === "rocket" && m !== 8) return "rocketG";
  return null;
}
