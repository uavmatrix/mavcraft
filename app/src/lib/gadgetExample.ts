// Example values for the pictures in the + Gadget menu: what a gadget looks
// like in flight, for when no drone is connected or it doesn't send what the
// gadget shows. Only the pictures read these (ExampleValues); a gadget on the
// Fly view never does.
import { createContext } from "react";
import type { BatteryView, PayloadView, ProximityView, Telemetry } from "./core";
import type { Field } from "./fields";
import { sampleTelemetry } from "./hudLayout";
import type { Briefing, Hour } from "./weather";

/** True inside a picture that shows example values. */
export const ExampleValues = createContext(false);

export const EXAMPLE_T: Telemetry = {
  ...sampleTelemetry(0),
  armed: true,
  mode: "AUTO",
  roll: 0.21,
  pitch: 0.09,
  yaw: 1.08,
  pitchspeed: 0,
  yawspeed: 0.05,
  heading: 62,
  airspeed: 14.2,
  groundspeed: 13.6,
  throttle: 58,
  alt_msl: 241,
  alt_rel: 86,
  climb: 1.8,
  dist_to_home: 214,
  has_nav: true,
  battery_voltage: 15.4,
  battery_remaining: 72,
  battery_current: 18.3,
  has_accel: true,
  accel_x: 0.1,
  accel_y: 0.03,
  accel_z: -1.2,
};

/** Seconds armed on the clock's flight timer. */
export const EXAMPLE_ARMED_S = 512;

/** A field's example value in the shown units; one without telemetry (a raw MAVLink field) sits at 60 % of its scale. */
export function exampleValue(f: Field): number {
  const v = f.key.startsWith("mav:") ? NaN : f.get(EXAMPLE_T);
  return Number.isFinite(v) ? v : f.min + (f.max - f.min) * 0.6;
}

/** The example value moving gently, for a graph; `s` is the time in seconds. */
export function exampleWave(f: Field, s: number): number {
  const base = exampleValue(f);
  const swing = Math.max(Math.abs(base) * 0.15, (f.max - f.min) * 0.03);
  return base + swing * (0.7 * Math.sin(s * 0.9) + 0.3 * Math.sin(s * 2.3));
}

export const EXAMPLE_BATTERIES: BatteryView[] = [
  {
    id: 0,
    compid: 1,
    function: "all",
    chemistry: "lipo",
    cells: [3.86, 3.85, 3.86, 3.84],
    cell_min: 3.84,
    cell_max: 3.86,
    cell_spread: 0.02,
    voltage: 15.41,
    current: 18.3,
    used_mah: 1460,
    used_wh: 22,
    remaining: 72,
    time_left: 738,
    time_left_source: "estimate",
    temperature: 31,
    charge_state: "ok",
    mode: null,
    faults: [],
    capacity_mah: 5200,
    age: 0,
    info: null,
  },
];

const near = [2.6, 6.1, null, null, null, 9.5, 7.4, 5];

export const EXAMPLE_PROXIMITY: ProximityView = {
  sysid: 1,
  source: "obstacle_distance",
  sectors: near.map((distance, i) => ({ angle: i * 45, width: 45, distance, known: true })),
  up: null,
  down: null,
  min_distance: 0.3,
  max_distance: 12,
  closest: { angle: 0, distance: 2.6 },
  age_ms: 0,
  heading: 62,
  avoidance: { supported: true, enabled: true, margin: 3, behaviour: "stop", sensor_configured: true, state: "caution" },
  sensor_healthy: true,
};

export const EXAMPLE_PAYLOAD: PayloadView = {
  sysid: 1,
  search: "done",
  gimbals: [
    {
      comp: 154,
      device: 1,
      protocol: "v2",
      pitch_min: -90,
      pitch_max: 20,
      yaw_min: -180,
      yaw_max: 180,
      has_pitch: true,
      has_yaw: true,
      can_retract: true,
      can_neutral: true,
      can_lock: true,
      pitch: -35,
      yaw: 20,
      locked: false,
      retracted: false,
      controller: null,
    },
  ],
  cameras: [
    {
      comp: 100,
      device: 0,
      protocol: "v2",
      name: "",
      can_photo: true,
      can_video: true,
      has_modes: true,
      can_zoom: true,
      can_focus: false,
      mode: "image",
      zoom: 25,
      recording: false,
      recording_ms: 0,
      images: 128,
      settings: "none",
      storage: [],
      hfov: null,
      vfov: null,
      can_track_point: false,
      can_track_rect: false,
      can_track_geo: false,
      tracking: { requested: null, image: null, geo: null },
    },
  ],
};

/** Dry, light wind and a little stronger by the hour, from the hour `now` (unix s) is in. */
export function exampleBrief(now: number): Briefing {
  const t0 = Math.floor(now / 3600) * 3600;
  const surface = Array.from(
    { length: 12 },
    (_, i): Hour => ({
      t: t0 + i * 3600,
      temp: 14,
      feels: 13,
      wind: 3.2 + i * 0.3,
      wind_from: 250,
      gust: 4.8 + i * 0.4,
      rain: 0,
      rain_prob: 5,
      thunder_prob: 0,
      thunder: false,
      cloud: 35,
      cloud_low: 10,
      fog: 0,
      humidity: 62,
      dew_point: 6,
      pressure: 1016,
      symbol: "partlycloudy_day",
    }),
  );
  return { lat: 0, lon: 0, surface, surface_error: null, aloft: { lat: 0, lon: 0, elevation: 0, times: [], levels: [], gust: [] }, aloft_error: null, kp: { now: 2, max24: 3, max24_t: t0, series: [] }, kp_error: null };
}
