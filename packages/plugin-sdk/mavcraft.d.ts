// Types for the MavCraft plugin SDK (host API 1): window.mavcraft.
export interface PluginInfo {
  api: number;
  plugin: { id: string; name: string; version: string };
  /** Set when the page is shown as a gadget. */
  gadget: { id: string; instance: string; config: unknown } | null;
  /** True on the plugin's service page (`service` in plugin.toml): no window, runs while the plugin is on. */
  service: boolean;
  /**
   * Set when the gadget is shown full size in place of a built-in view
   * (`[[replaces]]` in plugin.toml, with the `ui.replace` permission); the
   * page URL also has `?view=<view>`. MavCraft draws a bar above it and its
   * safety layer over it.
   */
  view: "fly" | "plan" | "setup" | "params" | "tools" | null;
  /** MavCraft's language code ("en", "nb", "de" ...). */
  lang: string;
  look: { theme: "dark" | "light"; vars: Record<string, string> };
  /** The pilot's units, e.g. dist "m" | "ft", alt "m" | "ft", speed "m/s" | "km/h" | "kn" | "mph", vspeed "m/s" | "ft/min", temp "C" | "F". */
  units: { dist: string; alt: string; speed: string; vspeed: string; temp: string };
}
export interface TelemetryUpdate {
  vehicle: { sysid: number; name: string; class: string | null; firmware: string | null; sim: boolean } | null;
  values: Record<string, number | string | boolean | null>;
  /** Values of running driver plugins, by `<plugin id>/<value id>` (numbers or text). */
  devices?: Record<string, number | string | null>;
}
/** A `[[commands]]` entry the pilot picked; `at` from a map's menu, `vehicle` from a vehicle's menu. */
export interface CommandEvent {
  id: string;
  at: { lat: number; lon: number } | null;
  vehicle: number | null;
}
/** A plan item as plugins see it; `command` is the MAV_CMD number, `frame` 0 sea level, 3 above home, 10 above terrain. */
export interface MissionItem {
  command: number;
  frame: number;
  lat: number;
  lon: number;
  alt: number;
  params: [number, number, number, number];
}
/** A typed flight intent, as the command gate takes it (see docs/plugins.md, "Flying the drone"). */
export type FlightIntent =
  | { intent: "takeoff"; alt_m: number }
  | { intent: "goto"; lat: number; lon: number; alt_m: number }
  | { intent: "change_alt"; alt_m: number }
  | { intent: "change_speed"; m_s: number }
  | { intent: "orbit"; lat: number; lon: number; radius_m: number; alt_m?: number; clockwise?: boolean }
  | { intent: "hold" }
  | { intent: "pause" }
  | { intent: "resume" }
  | { intent: "start_mission" }
  | { intent: "return_home" }
  | { intent: "land" }
  | { intent: "disarm" };
export interface FlightStep {
  do: FlightIntent;
  /** Seconds to stay after the step is done (the supervisor keeps checking). */
  then_wait_s?: number;
  /** What must happen, and what must never happen, during the step (as in the Agent MCP's plan tool); the recipe's defaults when left out. */
  expect?: unknown[];
  never?: unknown[];
}
export interface FlightPlan {
  purpose?: string;
  /** System ids or the pilot's names for the drones. */
  vehicles: Array<number | string>;
  steps: FlightStep[];
  /** Tightens the pilot's limits for this plan; never loosens them. */
  envelope?: { max_alt_m?: number; max_radius_m?: number; max_speed_m_s?: number; min_battery_pct?: number; max_tilt_deg?: number };
  /** What the supervisor does when a limit breaks: hold (default), return home or land. */
  on_violation?: "hold" | "return_home" | "land";
  on_failure?: "isolate" | "hold_all";
}
export type FlightLevel = "read" | "supervised" | "autonomous";
export interface FlightVehicle {
  sysid: number;
  name: string | null;
  /** What the pilot granted this plugin: read (see only), supervised (each job asks), autonomous. */
  level: FlightLevel;
  simulator: boolean | null;
  vehicle: string;
  in_job: number | null;
  state: Record<string, unknown>;
  /** Intents the gate would take now, and why the others not. */
  intents_now: string[];
  not_now: Record<string, string>;
}
export interface FlightFleet {
  vehicles: FlightVehicle[];
  limits: { maxAltM: number; maxRadiusM: number; maxSpeedMS: number; minBatteryPct: number; maxTiltDeg: number; maxJobS: number };
  /** True for a plugin loaded from a folder (unverified): it may only ever fly simulators. */
  simulators_only: boolean;
  real_vehicles_allowed: boolean;
}
export type FlightJobStatus = "awaiting_approval" | "running" | "done" | "failed" | "aborted" | "overridden" | "rejected" | "expired";
export interface FlightJob {
  id: number;
  status: FlightJobStatus;
  /** "plugin:<your id>". */
  source: string;
  purpose?: string;
  created_ms: number;
  vehicles: Array<{ sysid: number; label: string; state: "pending" | "running" | "done" | "failed" | "overridden" | "lost"; detail?: string }>;
  step: number;
  steps: string[];
  events: Array<{ seq: number; t_ms: number; sysid?: number; code: string; text: string }>;
  result?: string;
  version: number;
}
export interface FlightRefusal {
  /** 1-based step; 0 for the plan as a whole. */
  step: number;
  code: string;
  sysid?: number;
  message: string;
}
export type FlightRunResult = { ok: true; job: FlightJob } | { ok: false; refused: { ok: false; refusals: FlightRefusal[]; needs_approval: boolean } };
export interface FetchResult {
  status: number;
  ok: boolean;
  contentType: string;
  text(): Promise<string>;
  json<T = unknown>(): Promise<T>;
}
export interface MavCraft {
  api: 1;
  ready: Promise<PluginInfo>;
  readonly info: PluginInfo | null;
  on(ev: "command", cb: (cmd: CommandEvent) => void): () => void;
  /** One of this plugin's flight jobs changed (needs flight.command). */
  on(ev: "job", cb: (job: FlightJob) => void): () => void;
  /** The plan in the Plan view (after plan.watch()); null when there is none. */
  on(ev: "plan", cb: (plan: PlanEvent | null) => void): () => void;
  on(ev: "look" | "lang" | "config", cb: (data: unknown) => void): () => void;
  /** The pilot changed one of its [[settings]]: every value, by id. */
  on(ev: "settings", cb: (values: Record<string, boolean | number | string>) => void): () => void;
  telemetry: { subscribe(fields: string[], cb: (u: TelemetryUpdate) => void): () => void };
  vehicles(): Promise<Array<{ sysid: number; name: string; class: string | null; firmware: string | null; armed: boolean; sim: boolean; active: boolean; lat: number | null; lon: number | null }>>;
  net: {
    fetch(url: string, opts?: { method?: "GET" | "POST"; body?: string; contentType?: "application/x-www-form-urlencoded" | "application/json" }): Promise<FetchResult>;
  };
  /** Its [[settings]] (plugin.toml) as the pilot set them on its page. No permission. */
  settings: { get(): Promise<Record<string, boolean | number | string>> };
  /** Its live [[map_layers]] (live = true). Needs map.layer. */
  map: {
    set(layer: string, geojson: unknown): Promise<{ shapes: number }>;
    clear(layer: string): Promise<{ shapes: number }>;
    /** The middle of the main map and its zoom, or null before a map has shown. */
    view(): Promise<{ lat: number; lon: number; zoom: number; bounds: { north: number; south: number; east: number; west: number } } | null>;
  };
  /** Check the plan in the Plan view. Needs plan.check. */
  plan: {
    watch(): Promise<null>;
    report(key: string, findings: PlanFinding[]): Promise<{ current: boolean }>;
  };
  /** Its automatic Preflight item. Needs preflight.item. */
  preflight: { set(item: PreflightItem | null): Promise<null> };
  storage: { get<T = Record<string, unknown>>(): Promise<T>; set(value: unknown): Promise<void> };
  params: {
    get(names: string[]): Promise<Record<string, number | null>>;
    propose(values: Record<string, number>, note?: string): Promise<{ id: number; changes: number }>;
  };
  mission: {
    get(): Promise<MissionItem[]>;
    propose(items: Array<Partial<MissionItem> & { command: number; lat: number; lon: number; alt: number }>, note?: string): Promise<{ id: number; items: number }>;
  };
  /**
   * Fly the drone through MavCraft's command gate and supervisor. Needs
   * flight.command and the pilot's grant per drone; simulators only.
   */
  flight: {
    vehicles(): Promise<FlightFleet>;
    run(plan: FlightPlan): Promise<FlightRunResult>;
    job(id: number): Promise<FlightJob | null>;
    abort(id: number): Promise<boolean>;
  };
  notify(text: string, level?: "info" | "ok" | "warn" | "error"): Promise<void>;
  gadget: { config<T = Record<string, unknown>>(): Promise<T>; setConfig(value: unknown): Promise<void> };
  t(table: Record<string, Record<string, string>>, key: string, vars?: Record<string, string | number>): string;
}
declare global {
  interface Window {
    mavcraft: MavCraft;
  }
}

/** plugin.toml `[[replaces]]`: a built-in view one of your gadgets can stand in for. */
export interface ReplaceDef {
  view: "fly" | "plan" | "setup" | "params" | "tools";
  /** One of your `[[gadgets]]`. */
  gadget: string;
  name?: string;
}
/** plugin.toml `[[themes]]`: colours, and optionally a style sheet for the whole app. */
export interface ThemeDef {
  id: string;
  name: string;
  base: "dark" | "light";
  colors?: Record<string, string>;
  /** A .css file in the plugin (at most 64 KB; no @import, no escapes; url() only to data: images and fonts or your own files). */
  css?: string;
}

export interface PlanPoint {
  /** Seconds from the start. */
  t: number;
  lat: number;
  lon: number;
  /** Metres above sea level, null when home's height is unknown. */
  amsl: number | null;
  /** Metres above the ground under it, null when no elevation is known there. */
  agl: number | null;
}

export interface PlanEvent {
  /** Pass it back with plan.report. */
  key: string;
  /** Rows with a position (home first), as planned. */
  items: { seq: number; command: number; frame: number; lat: number; lon: number; alt: number }[];
  /** The route as flown, at most 400 points. */
  path: PlanPoint[];
  /** Seconds from start to end, null when it can't be timed. */
  duration: number | null;
  /** When the flight would start (ms since 1970): now. */
  start: number;
}

export interface PlanFinding {
  level: "block" | "caution" | "info";
  text: string;
  detail?: string;
  at?: { lat: number; lon: number } | null;
}

export interface PreflightItem {
  level: "ok" | "bad" | "unknown";
  value: string;
  detail?: string;
}
