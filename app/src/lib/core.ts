// Bridge to the Rust core. This is the only file that talks to Tauri, so the
// UI could run on another transport later (the plan's TelemetrySource idea).
import { Channel, invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";

export type Firmware = "ardupilot" | "px4" | "generic";
export type VehicleClass = "copter" | "plane" | "rover" | "boat" | "sub" | "other";

export interface Telemetry {
  sysid: number;
  compid: number;
  firmware: Firmware | null;
  class: VehicleClass | null;
  mav_type: number;
  armed: boolean;
  custom_mode: number;
  mode: string;
  system_status: number;
  heartbeat_age_ms: number;
  roll: number;
  pitch: number;
  yaw: number;
  rollspeed: number;
  pitchspeed: number;
  yawspeed: number;
  airspeed: number;
  groundspeed: number;
  heading: number;
  throttle: number;
  alt_msl: number;
  climb: number;
  lat: number;
  lon: number;
  alt_rel: number;
  has_position: boolean;
  gps_fix: number;
  gps_sats: number;
  gps_hdop: number;
  battery_voltage: number;
  battery_current: number;
  battery_remaining: number;
  home_lat: number;
  home_lon: number;
  home_alt: number;
  has_home: boolean;
  dist_to_home: number;
  wp_current: number;
  wp_dist: number;
  nav_bearing: number;
  target_bearing: number;
  alt_error: number;
  ekf_flags: number;
  ekf_vel_var: number;
  ekf_pos_var: number;
  ekf_hgt_var: number;
  ekf_compass_var: number;
  vibe_x: number;
  vibe_y: number;
  vibe_z: number;
  sensors_present: number;
  sensors_enabled: number;
  sensors_health: number;
  cpu_load: number;
  rssi: number;
  remrssi: number;
  rc_rssi: number;
  link_msgs_per_s: number;
  link_loss_pct: number;
  seq: number;
}

export interface VideoSource {
  url: string;
  kind: "mavlink" | "udp" | "rtsp";
  from: string | null;
}

export interface StatusText {
  severity: number;
  text: string;
  t_ms: number;
}

export interface Param {
  name: string;
  value: number;
  ptype: number;
  index: number;
}

export interface MissionItem {
  seq: number;
  frame: number;
  command: number;
  current?: boolean;
  autocontinue?: boolean;
  param1: number;
  param2: number;
  param3: number;
  param4: number;
  x: number;
  y: number;
  z: number;
}

export interface FlightMode {
  custom_mode: number;
  name: string;
}

export interface SerialPortInfo {
  name: string;
  description: string;
}

export interface LinkInfo {
  connected: boolean;
  url: string | null;
  demo: boolean;
  vehicle: boolean;
}

export type CoreEvent =
  | { type: "linkOpened"; url: string }
  | { type: "linkClosed"; url: string; reason: string | null }
  | { type: "vehicleFound"; sysid: number; compid: number; firmware: Firmware; class: VehicleClass }
  | { type: "vehicleLost"; sysid: number }
  | ({ type: "statusText" } & StatusText)
  | { type: "paramProgress"; received: number; total: number }
  | { type: "paramsLoaded"; count: number }
  | { type: "paramDefaults" }
  | { type: "paramChanged"; name: string; value: number }
  | { type: "missionProgress"; op: "upload" | "download"; done: number; total: number };

/** Errors from the core carry a code the UI translates (`errors.<code>`). */
export interface CoreError {
  code: string;
  detail?: string | null;
}

export function isCoreError(e: unknown): e is CoreError {
  return typeof e === "object" && e !== null && "code" in e;
}

export const inTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

export const core = {
  serialPorts: () => invoke<SerialPortInfo[]>("serial_ports"),
  connect: (url: string) => invoke<void>("connect", { url }),
  videoDetect: (playing?: string) => invoke<VideoSource[]>("video_detect", { playing }),
  appVersion: () => invoke<{ version: string; git: string }>("app_version"),
  /** Probe UDP 14550, TCP 5760 and USB serial for a vehicle; fall back to listening. */
  autoConnect: (fallback?: string) => invoke<{ url: string; found: boolean }>("auto_connect", { fallback }),
  startDemo: () => invoke<void>("start_demo"),
  disconnect: () => invoke<void>("disconnect"),
  linkInfo: () => invoke<LinkInfo>("link_info"),
  statusMessages: () => invoke<StatusText[]>("status_messages"),
  arm: (arm: boolean, force = false) => invoke<void>("arm", { arm, force }),
  flightModes: () => invoke<FlightMode[]>("flight_modes"),
  setMode: (mode: string) => invoke<void>("set_mode", { mode }),
  takeoff: (alt: number) => invoke<void>("takeoff", { alt }),
  rtl: () => invoke<void>("rtl"),
  land: () => invoke<void>("land"),
  startMission: () => invoke<void>("start_mission"),
  reboot: () => invoke<void>("reboot"),
  params: () => invoke<Param[]>("params"),
  paramDefaults: () => invoke<Record<string, number>>("param_defaults"),
  refreshParams: () => invoke<number>("refresh_params"),
  setParam: (name: string, value: number) => invoke<number>("set_param", { name, value }),
  saveParams: () => invoke<boolean>("save_params"),
  missionDownload: () => invoke<MissionItem[]>("mission_download"),
  missionUpload: (items: MissionItem[]) => invoke<void>("mission_upload", { items }),
  missionClear: () => invoke<void>("mission_clear"),
  missionSave: (items: MissionItem[]) => invoke<boolean>("mission_save", { items }),
  missionLoad: () => invoke<MissionItem[] | null>("mission_load"),
  /** Stop one stream (or all); returns a recording it finished, if any. */
  videoStop: (id?: number) => invoke<string | null>("video_stop", { id }),
  /** Start or stop recording a stream to MP4; returns the file. */
  videoRecord: (id: number, on: boolean) => invoke<string | null>("video_record", { id, on }),
};

export function subscribeTelemetry(onTelemetry: (t: Telemetry) => void) {
  const ch = new Channel<Telemetry>();
  ch.onmessage = onTelemetry;
  return invoke<void>("subscribe_telemetry", { channel: ch });
}

export function onCoreEvent(cb: (e: CoreEvent) => void): Promise<UnlistenFn> {
  return listen<CoreEvent>("core", (e) => cb(e.payload));
}

/** Start a video source; raw binary messages arrive on `onMessage`. */
export function videoStart(url: string, onMessage: (buf: ArrayBuffer) => void) {
  const ch = new Channel<ArrayBuffer | number[]>();
  // Raw bodies normally arrive as ArrayBuffer; older IPC paths send a number array.
  ch.onmessage = (m) => onMessage(m instanceof ArrayBuffer ? m : new Uint8Array(m).buffer);
  return invoke<number>("video_start", { url, channel: ch });
}
