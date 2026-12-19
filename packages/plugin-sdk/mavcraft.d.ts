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
  on(ev: "look" | "lang" | "config", cb: (data: unknown) => void): () => void;
  telemetry: { subscribe(fields: string[], cb: (u: TelemetryUpdate) => void): () => void };
  vehicles(): Promise<Array<{ sysid: number; name: string; class: string | null; firmware: string | null; armed: boolean; sim: boolean; active: boolean; lat: number | null; lon: number | null }>>;
  net: { fetch(url: string): Promise<FetchResult> };
  storage: { get<T = Record<string, unknown>>(): Promise<T>; set(value: unknown): Promise<void> };
  params: {
    get(names: string[]): Promise<Record<string, number | null>>;
    propose(values: Record<string, number>, note?: string): Promise<{ id: number; changes: number }>;
  };
  mission: {
    get(): Promise<MissionItem[]>;
    propose(items: Array<Partial<MissionItem> & { command: number; lat: number; lon: number; alt: number }>, note?: string): Promise<{ id: number; items: number }>;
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
