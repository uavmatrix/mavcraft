// Bridge to the Rust core. This is the only file that talks to Tauri, so the
// UI could run on another transport later (the plan's TelemetrySource idea).
import { Channel } from "@tauri-apps/api/core";
import { invoke } from "./vehicleInvoke";
import { rebootSent } from "./rebootWatch";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";

/** iNav and Betaflight boards come over MSP (MavCraft bridges them to MAVLink). */
/** A mode activation range on an iNav/Betaflight board: mode (permanent box id) on while AUX `aux` (0 = channel 5) is in [start_us, end_us]. */
export interface MspModeRange {
  mode: number;
  aux: number;
  start_us: number;
  end_us: number;
  /** Betaflight: the mode this slot is linked to (left to Betaflight Configurator). */
  linked?: number | null;
}
export interface MspInavPort {
  id: number;
  functions: number;
  msp_baud: number;
  gps_baud: number;
  telemetry_baud: number;
  peripheral_baud: number;
}
export interface MspSetting {
  name: string;
  /** null: not in this firmware build. */
  value: string | null;
  /** The names a lookup setting takes, else empty. */
  values: string[];
  min: number | null;
  max: number | null;
}
export interface MspRxSetup {
  settings: MspSetting[];
  /** Entry i: the input channel (0-based) feeding roll, pitch, yaw, throttle, then AUX (Betaflight). */
  map: number[];
  /** Betaflight: the receiver type from its feature bits. */
  rx_type: string | null;
}
/** Active profiles, 0-based. iNav: one config profile; Betaflight: PID and rate profiles apart. */
export interface MspProfiles {
  profile: number;
  profiles: number;
  rate_profile: number | null;
  rate_profiles: number | null;
}
export interface MspTuning extends MspProfiles {
  settings: MspSetting[];
}
/** The board's motor outputs (external range, µs-style also for DShot), for the motors it drives. */
export interface MspMotors {
  outputs: number[];
}
/** One motor's mixer weights (-2..2). Roll > 0: left side, pitch > 0: rear, yaw > 0: spins counter-clockwise. */
export interface MspMotorRule {
  throttle: number;
  roll: number;
  pitch: number;
  yaw: number;
}
export interface MspMixer {
  settings: MspSetting[];
  /** iNav: its rule table; Betaflight: the table of its mixer type (empty for custom types). */
  rules: MspMotorRule[];
  /** iNav: how many rules the board holds. */
  max_motors: number | null;
  /** iNav: the mixer profile (0-based) the rules and settings are from. */
  mixer_profile: number | null;
  /** Betaflight: the mixer type. */
  bf_mode: number | null;
  /** Betaflight: every mixer type (rules empty for custom ones); iNav: standard layouts to start a table from. */
  layouts: MspMixerLayout[];
}
export interface MspMixerLayout {
  id: number;
  name: string;
  rules: MspMotorRule[];
}
export interface MspMixerChange {
  settings: [string, string][];
  rules: MspMotorRule[] | null;
  bf_mode: number | null;
  /** iNav: the mixer profile the page read (refused if the board switched). */
  mixer_profile: number | null;
}
/** An INAV servo: travel in µs (500-2500) and rate in percent (-125..125, negative reverses). */
export interface MspServoConfig {
  min: number;
  max: number;
  middle: number;
  rate: number;
}
/** An INAV servo mixer rule: servo (0-based) driven by an input source at rate percent (-1000..1000, not 0). */
export interface MspServoRule {
  target: number;
  input: number;
  rate: number;
  /** 0 = unlimited, else 10 µs/s per step. */
  speed: number;
  /** Logic condition that enables the rule, -1 for always. */
  condition: number;
}
export interface MspServos {
  configs: MspServoConfig[];
  rules: MspServoRule[];
  max_rules: number;
  mixer_profile: number;
}
export interface MspServoChange {
  configs: [number, MspServoConfig][];
  rules: MspServoRule[] | null;
  mixer_profile: number;
}
/** One INAV OSD layout: item positions (bits 00vb yyyy yyxx xxxx) by item index. */
export interface MspOsd {
  layouts: number;
  layout: number;
  names: string[];
  positions: number[];
  settings: MspSetting[];
}
/** Accelerometer and compass calibration on an INAV or Betaflight board. */
export interface MspCalibration {
  acc: boolean;
  mag: boolean;
  /** INAV: the six positions by the board's index (level, back, noseUp, noseDown, right, left); null on Betaflight. */
  positions: boolean[] | null;
  acc_zero: number[] | null;
  acc_gain: number[] | null;
  mag_zero: number[] | null;
  mag_gain: number[] | null;
  acc_needed: boolean;
  mag_needed: boolean;
  busy: boolean;
  mag_seconds: number;
}
/** What an INAV or Betaflight board runs. */
export interface MspBoard {
  firmware: "inav" | "betaflight";
  version: string;
  target: string;
  board_id: string;
}
export interface MspOsdChange {
  layout: number;
  items: [number, number][];
  settings: [string, string][];
}
export interface MspRxChange {
  settings: [string, string][];
  map: number[] | null;
  rx_type: string | null;
}
export interface MspModeSetup {
  modes: { id: number; name: string }[];
  ranges: MspModeRange[];
}

export type Firmware = "ardupilot" | "px4" | "generic" | "inav" | "betaflight";
export type VehicleClass = "copter" | "plane" | "rover" | "boat" | "sub" | "other";
/** Whether a plane takes off and lands vertically (QuadPlane); "unknown" until its parameters load. */
export type Vtol = "yes" | "no" | "unknown";
/** An autopilot that says it is another in its heartbeat: ACFLY says PX4. */
export type Flavor = "stock" | "acfly";

/**
 * What the generic buttons do on one vehicle, worked out by the core from its
 * heartbeat (and Q_ENABLE). null: the command does not apply to it and the core
 * refuses it. The UI shows and previews from this, never from its own guess.
 */
export interface VehicleCommands {
  /** False while the vehicle type is unknown or unsupported: only disarm is allowed. */
  supported: boolean;
  rtl: string | null;
  land: { type: "mode"; mode: string } | { type: "land_start" } | null;
  hold: string | null;
  mission: string | null;
  takeoff: "guided_nav_takeoff" | "px4_nav_takeoff" | "plane_takeoff_mode" | null;
  /** The vehicle's own TAKEOFF mode, when it has one; does nothing while disarmed. */
  takeoff_mode: string | null;
  aux_functions: boolean;
  /** How follow-me steers this vehicle (`mode`: the mode it is in while following), or null. */
  follow: { method: "position_target" | "reposition"; circles: boolean; mode: string } | null;
  /** How "Orbit here" circles a point (`mode`: the mode it is in while orbiting; `speed`: the speed can be set), or null: ArduCopter has no command for it. */
  orbit: { method: "do_orbit" | "reposition"; mode: string; speed: boolean } | null;
  /** Modes in which Pause stops in place (MAV_CMD_DO_PAUSE_CONTINUE); elsewhere it switches to `hold`. */
  pause_in: string[];
  /** The vehicle also flies to points in its hold mode (PX4), so Hold and Pause stop it there too. */
  holds_in_hold?: boolean;
  /** Change altitude applies (flying vehicles). */
  change_alt: boolean;
  /** Which speed Change speed (DO_CHANGE_SPEED) sets: airspeed on planes, ground speed otherwise; null: none. */
  speed: SpeedType | null;
  /** Modes in which the vehicle acts on Change speed; empty: any mode. */
  speed_modes: string[];
  /** Abort landing (MAV_CMD_DO_GO_AROUND) works while it flies a mission landing item (ArduPlane, QuadPlane). */
  go_around: boolean;
  /** The switch between hover and forward flight is a command of its own (PX4 VTOL). */
  vtol_transition?: boolean;
  /**
   * The radius a fixed-wing circles at when it loiters: `param` in metres
   * (WP_LOITER_RAD, NAV_LOITER_RAD), `direction` when a negative value
   * circles anticlockwise, `hover_modes` where it hovers instead (QuadPlane).
   * Always sent by the core; optional so hand-written fixtures can leave it out.
   */
  loiter_radius?: { param: string; min: number; max: number; direction: boolean; hover_modes: string[] } | null;
}

export type SpeedType = "air" | "ground";

/** The active vehicle's kind, modes and command meanings, read together. */
export interface VehicleProfile {
  kind: { firmware: Firmware; class: VehicleClass; vtol: Vtol; flavor?: Flavor; heli?: boolean };
  modes: FlightMode[];
  commands: VehicleCommands;
}

// ---------------------------------------------------------------- payload

/** A gimbal or camera: the component that answers for it and its id there. */
export interface PartRef {
  comp: number;
  device: number;
}

/** v2: gimbal / camera protocol v2. v1: DO_MOUNT_CONTROL / DO_DIGICAM_CONTROL. */
export type PayloadProtocol = "v2" | "v1";

export interface GimbalView extends PartRef {
  protocol: PayloadProtocol;
  /** Limits in degrees; yaw relative to the nose. */
  pitch_min: number;
  pitch_max: number;
  yaw_min: number;
  yaw_max: number;
  has_pitch: boolean;
  has_yaw: boolean;
  can_retract: boolean;
  can_neutral: boolean;
  /** Can hold its heading relative to north. */
  can_lock: boolean;
  pitch: number | null;
  yaw: number | null;
  locked: boolean;
  retracted: boolean;
  /** System id of another station in control, if any. */
  controller: number | null;
}

export interface CameraView extends PartRef {
  protocol: PayloadProtocol;
  name: string;
  can_photo: boolean;
  can_video: boolean;
  has_modes: boolean;
  can_zoom: boolean;
  can_focus: boolean;
  mode: "image" | "video" | "survey" | null;
  zoom: number | null;
  recording: boolean;
  recording_ms: number;
  images: number;
  /** Settings from the camera's definition file: none, loading, ready or failed. */
  settings: CameraDefStatus;
  /** Its storage (SD cards), when it reports any. */
  storage: CameraStorage[];
  /** Field of view now in degrees, when the camera reports it. */
  hfov: number | null;
  vfov: number | null;
  /** Object tracking it offers: click a spot, draw a box, report the object's ground position. */
  can_track_point: boolean;
  can_track_rect: boolean;
  can_track_geo: boolean;
  tracking: TrackingView;
}

export type TrackKind = "point" | "rectangle";

/** A ground point found from a spot in the video (core video_point.rs). */
export interface VideoPoint {
  lat: number;
  lon: number;
  /** Ground height there, m above sea level. */
  ground_amsl: number;
  /** From the vehicle, along the ground and straight, m. */
  dist_m: number;
  slant_m: number;
  bearing: number;
  pitch: number;
  /** How far the point moves for 1° of gimbal pitch or heading error, m; null when that misses the ground. */
  spread_m: number | null;
  ground_offset_m: number;
}
export type NoVideoPoint = "no_position" | "no_attitude" | "no_terrain" | "below_ground" | "no_ground";
export type VideoPointAnswer = ({ result: "found" } & VideoPoint) | { result: "not_found"; why: NoVideoPoint };

/** Object tracking of one camera (MAVLink camera protocol v2). Picture positions are 0..1 from the top left. */
export interface TrackingView {
  /** Started from this ground station and not stopped since. */
  requested: TrackKind | null;
  /** What the camera reports in its picture (CAMERA_TRACKING_IMAGE_STATUS), while fresh. */
  image: {
    active: boolean;
    error: boolean;
    /** Out of sight, position predicted. */
    coasting: boolean;
    mode: TrackKind | null;
    /** x, y, radius. */
    point: [number, number, number] | null;
    /** Top left x, y, bottom right x, y. */
    rect: [number, number, number, number] | null;
    /** The camera also draws it in its own video. */
    drawn_in_video: boolean;
    age_ms: number;
  } | null;
  /** Where the camera says the object is (CAMERA_TRACKING_GEO_STATUS), while fresh. */
  geo: { active: boolean; lat: number; lon: number; alt: number; h_acc: number | null; dist: number | null; age_ms: number } | null;
}

export type CameraDefStatus = "none" | "loading" | "ready" | "failed";

export interface CameraStorage {
  id: number;
  name: string;
  kind: "sd" | "microsd" | "usb" | "hd" | "other";
  status: "empty" | "unformatted" | "ready" | "not_supported";
  /** MiB. */
  total: number;
  used: number;
  available: number;
}

/** A camera setting's value: a number (bools are 0 and 1) or text. */
export type CameraValue = number | string;

export interface CameraSetting {
  name: string;
  label: string;
  control: "select" | "toggle" | "slider" | "number" | "text";
  /** As the camera last reported it. */
  value: CameraValue | null;
  options: { label: string; value: CameraValue }[];
  min: number | null;
  max: number | null;
  step: number | null;
  decimals: number | null;
  readonly: boolean;
}

export interface CameraSettingsView {
  status: CameraDefStatus;
  error: string | null;
  vendor: string;
  model: string;
  settings: CameraSetting[];
  /** Settings whose value has not arrived yet. */
  waiting: number;
  storage: CameraStorage[];
}

export interface PayloadView {
  sysid: number;
  search: "idle" | "searching" | "done";
  gimbals: GimbalView[];
  cameras: CameraView[];
}

// ---------------------------------------------------------------- proximity

export interface ProximitySector {
  /** Centre, degrees clockwise from the nose. */
  angle: number;
  width: number;
  /** Metres to the nearest obstacle; null: nothing in range (known) or no reading. */
  distance: number | null;
  known: boolean;
}

export type AvoidState = "unavailable" | "off" | "no_data" | "clear" | "caution" | "holding";

export interface ProximityView {
  sysid: number;
  source: "distance_sensor" | "obstacle_distance" | null;
  sectors: ProximitySector[];
  up: number | null;
  down: number | null;
  min_distance: number;
  max_distance: number;
  closest: { angle: number; distance: number } | null;
  age_ms: number | null;
  heading: number;
  avoidance: {
    supported: boolean;
    enabled: boolean;
    margin: number | null;
    behaviour: "slide" | "stop";
    sensor_configured: boolean | null;
    state: AvoidState;
  };
  sensor_healthy: boolean | null;
}

// ---------------------------------------------------------------- batteries

/** What a smart battery says about itself (BATTERY_INFO or SMART_BATTERY_INFO). */
export interface BatteryInfo {
  source: "battery_info" | "smart_battery_info";
  name: string | null;
  serial: string | null;
  manufacture_date: string | null;
  cycles: number | null;
  /** State of health, %. */
  health: number | null;
  design_capacity_mah: number | null;
  full_capacity_mah: number | null;
  cells_in_series: number | null;
  weight_g: number | null;
  cell_min_v: number | null;
  cell_max_v: number | null;
  nominal_v: number | null;
}

export type BatteryChargeState = "unknown" | "ok" | "low" | "critical" | "emergency" | "failed" | "unhealthy" | "charging";

export interface BatteryView {
  id: number;
  compid: number;
  function: "unknown" | "all" | "propulsion" | "avionics" | "payload";
  chemistry: "unknown" | "lipo" | "life" | "lion" | "nimh";
  /** Cell voltages, V; empty when only the pack voltage is known. */
  cells: number[];
  cell_min: number | null;
  cell_max: number | null;
  cell_spread: number | null;
  voltage: number | null;
  current: number | null;
  used_mah: number | null;
  used_wh: number | null;
  remaining: number | null;
  /** Seconds left; `time_left_source` says whether the vehicle or MavCraft worked it out. */
  time_left: number | null;
  time_left_source: "vehicle" | "estimate" | null;
  temperature: number | null;
  charge_state: BatteryChargeState;
  mode: "auto_discharging" | "hot_swap" | null;
  faults: string[];
  capacity_mah: number | null;
  /** Seconds since its last status. */
  age: number;
  info: BatteryInfo | null;
}

export interface BatteriesView {
  sysid: number;
  batteries: BatteryView[];
}

export type Zoom = { type: "step"; value: -1 | 0 | 1 } | { type: "level"; value: number };
export type Focus = { type: "step"; value: -1 | 0 | 1 } | { type: "auto" };

export interface Telemetry {
  sysid: number;
  compid: number;
  firmware: Firmware | null;
  /** "acfly" for an ACFLY flight controller (its heartbeat says PX4). */
  flavor?: Flavor;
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
  /** Velocity north, east and down, m/s (GLOBAL_POSITION_INT). */
  vel_n?: number;
  vel_e?: number;
  vel_d?: number;
  /** Counts position samples: changes when a new GLOBAL_POSITION_INT arrived. */
  pos_seq?: number;
  /** The GPS receiver's own position, fix or not (GPS_RAW_INT). */
  gps_lat: number;
  gps_lon: number;
  has_gps_pos: boolean;
  /** GPS receiver altitude above MSL (m, GPS_RAW_INT) and whether a 3D fix gave it. */
  gps_alt?: number;
  has_gps_alt?: boolean;
  gps_fix: number;
  gps_sats: number;
  gps_hdop: number;
  /** GPS course over ground, degrees. */
  cog: number;
  has_cog: boolean;
  battery_voltage: number;
  battery_current: number;
  battery_remaining: number;
  /** The first battery reports cells one by one: lowest cell and the gap to the highest, V. */
  has_cells: boolean;
  battery_cell_min: number;
  battery_cell_spread: number;
  has_battery_temp: boolean;
  /** °C */
  battery_temp: number;
  /** SCALED_PRESSURE static pressure, hPa; 0 until the vehicle sends it (older cores: missing). */
  press_abs?: number;
  /** Barometer temperature, °C. */
  press_temp?: number;
  /** The first IMU's specific force on the body axes (forward, right, down), g; (0, 0, -1) at rest. Older cores: missing. */
  has_accel?: boolean;
  accel_x?: number;
  accel_y?: number;
  accel_z?: number;
  home_lat: number;
  home_lon: number;
  home_alt: number;
  has_home: boolean;
  dist_to_home: number;
  /** EKF origin (GPS_GLOBAL_ORIGIN); altitude above sea level, m. */
  origin_lat: number;
  origin_lon: number;
  origin_alt: number;
  has_origin: boolean;
  wp_current: number;
  /** The mission item last flown to, and how many were so far (jumps don't count). */
  wp_reached: number;
  wp_reached_count: number;
  /** MAV_CMD of the mission item being flown, 0 = not known. */
  nav_command: number;
  /** The vehicle's id for the plan it holds (MISSION_CURRENT.mission_id), 0 when it sends none. */
  mission_id?: number;
  /** Items in the vehicle's plan without home (MISSION_CURRENT.total), null when not sent. */
  mission_total?: number | null;
  /** MISSION_CURRENT.mission_state: 1 no mission, 2 not started, 3 active, 4 paused, 5 complete; 0 unknown. */
  mission_state?: number;
  wp_dist: number;
  nav_bearing: number;
  target_bearing: number;
  alt_error: number;
  xtrack_error: number;
  has_battery2: boolean;
  battery2_voltage: number;
  battery2_current: number;
  battery2_remaining: number;
  has_aoa: boolean;
  aoa: number;
  ssa: number;
  /** NAV_CONTROLLER_OUTPUT received: nav_bearing and target_bearing are real. */
  has_nav: boolean;
  /** A wind estimate arrived (WIND on ArduPilot, WIND_COV on PX4). */
  has_wind: boolean;
  /** Direction the wind blows from, degrees 0..360. */
  wind_dir: number;
  /** Horizontal wind speed, m/s. */
  wind_speed: number;
  /** The vehicle reports on its EKF (EKF_STATUS_REPORT or ESTIMATOR_STATUS): the ekf_ fields mean something. */
  has_ekf?: boolean;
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
  /** Heard only over a high latency (satellite) link now: values come every few seconds, attitude is old. */
  high_latency: boolean;
  /** HL_FAILURE_FLAG bits from the latest HIGH_LATENCY2. */
  hl_failures: number;
  /** A WiFi telemetry module heard on the vehicle (MavESP8266 or DroneBridge). */
  wifi_bridge?: import("./wifiBridge").BridgeKind | null;
  /** RC input PWM per channel (µs, 0 = no signal). */
  rc: number[];
  rc_count: number;
  /** Servo / motor output PWM per channel (µs). */
  servo: number[];
  /** Relays switched on and relays configured, one bit per instance (RELAY_STATUS). */
  relay_on: number;
  relay_present: number;
  /** ArduSub's own readouts (empty on other vehicles). */
  sub?: SubTelemetry;
  /** Parachute released or refused, from the vehicle's text. */
  chute?: ChuteTelemetry;
  /** Gripper, winch and payload place news (core delivery.rs). */
  delivery?: DeliveryTelemetry;
  seq: number;
}

/** ArduPilot's parachute news (core parachute.rs). */
export interface ChuteTelemetry {
  /** Said "Parachute: Released" and not armed since. */
  released: boolean;
  released_ms: number;
  released_age_ms: number;
  refused: "landed" | "too_low" | null;
  refused_ms: number;
}

/** Gripper, winch and payload place (core delivery.rs). */
export interface DeliveryTelemetry {
  winch: WinchTelemetry | null;
  gripper: "grabbing" | "grabbed" | "releasing" | "released" | null;
  gripper_ms: number;
  place: "landed" | "releasing" | "max_descent" | "abort_gripper_open" | "manual_release" | null;
  place_ms: number;
}

/** The latest WINCH_STATUS. */
export interface WinchTelemetry {
  /** Line out, m. */
  line_m: number;
  /** m/s, positive lowering. */
  speed: number;
  tension: number | null;
  voltage: number | null;
  current: number | null;
  temp: number | null;
  flags: number;
  healthy: boolean;
  at_ms: number;
  age_ms: number;
}

export type WinchCmd = { kind: "relax" } | { kind: "stop" } | { kind: "rate"; mps: number } | { kind: "length"; m: number } | { kind: "wind_in" };

export interface AbortResult {
  mode: string | null;
  winding_in: boolean;
}

/** Where the parachute ground test moved the release. */
export type ChuteOutput = { kind: "servo"; channel: number; on: number; off: number } | { kind: "relay"; instance: number };

/** ArduSub: depth (m, positive down), water, bottom, lights, tilt, gain, leak. */
export interface SubTelemetry {
  depth: number;
  has_depth: boolean;
  /** The depth Depth hold holds, when `has_target`. */
  target_depth: number;
  has_target: boolean;
  /** Distance to the bottom from a downward rangefinder, m. */
  bottom: number;
  has_bottom: boolean;
  bottom_max: number;
  /** Surftrak's range above the bottom, m (0 or less = none). */
  rf_target: number;
  water_temp: number;
  /** Absolute water pressure, bar. */
  water_pressure: number;
  has_water: boolean;
  inside_temp: number;
  has_inside: boolean;
  /** ArduSub's named values (lights, gain, tether) arrive. */
  has_info: boolean;
  cam_tilt: number;
  /** Camera tilt in degrees (down negative), from the mount's own report. */
  cam_pitch: number;
  has_cam_pitch: boolean;
  /** 0..1 */
  lights1: number;
  /** Lights 1 drive an output (no servo on the lights function: false, and the buttons change nothing). */
  has_lights1?: boolean | null;
  lights2: number;
  pilot_gain: number;
  tether_turns: number;
  input_hold: boolean;
  leak: boolean;
  leak_since_ms: number;
  leak_last_ms: number;
  /** Since the probe last reported water, ms. */
  leak_age_ms: number;
}

/** ArduSub joystick-button functions a screen control presses. */
export type SubButton = "lights1_brighter" | "lights1_dimmer" | "lights2_brighter" | "lights2_dimmer" | "gain_inc" | "gain_dec" | "mount_center" | "input_hold_set";

export interface VideoSource {
  url: string;
  /** "uavcast": a camera over the UAVcast direct link; `from` is its number.
   *  "capture": a USB capture device or webcam (found by the UI, not the core). */
  kind: "mavlink" | "udp" | "rtsp" | "uavcast" | "capture";
  from: string | null;
}

export interface StatusText {
  severity: number;
  text: string;
  t_ms: number;
  /** How long ago it came, for a text loaded from the core's list instead of just received. */
  age_ms?: number;
  /** Longer explanation (decoded PX4 events carry one). */
  detail?: string;
  /** A text from another vehicle in the fleet: who sent it and its own words (`text` carries the vehicle's name). */
  from?: { sysid: number; text: string };
}

export interface Param {
  name: string;
  value: number;
  ptype: number;
  index: number;
}

/** A parameter changed from here on this drone (the core's `param_edits::ParamEdit`). */
export interface ParamEdit {
  /** Before the first change from here. */
  old: number;
  /** As last written from here. */
  value: number;
  atMs: number;
  /** Written by a calibration, not picked by the user. */
  calibration?: boolean;
}

/** A mission rebuilt to resume part way (the core's `mission_resume::Resumed`). */
export interface Resumed {
  items: MissionItem[];
  from: number;
  resume_at: number;
  has_takeoff: boolean;
  skipped: number;
  carried: number;
  dropped_jumps: number;
  fingerprint: string;
  /** Read back and matched; false when only the upload's acknowledgement confirms it. */
  verified: boolean;
}

/** Which list a mission transfer is about: the flight plan, the geofence or the rally points. */
export type MissionKind = "mission" | "fence" | "rally";

/** What a write left on the vehicle. */
export interface MissionWritten {
  /** Items written, home included. */
  count: number;
  /** The vehicle's id for the plan (MISSION_ACK opaque_id), 0 when it sends none. */
  mission_id: number;
}

export interface MissionItem {
  seq: number;
  frame: number;
  command: number;
  current?: boolean;
  autocontinue?: boolean;
  // A parameter that isn't set (NaN in MAVLink, null in a .plan: the yaw of
  // every waypoint QGroundControl makes) comes from the core as null.
  param1: number;
  param2: number;
  param3: number;
  param4: number;
  x: number;
  y: number;
  z: number;
}

/** One failing PX4 health or arming check (decoded from its events). */
export interface HealthCheck {
  kind: "arming" | "health";
  /** 0 emergency … 7 debug. */
  severity: number;
  text: string;
  description: string;
  params: string[];
  /** Health component it is about ("magnetometer", "gps"…). */
  component: string | null;
  /** Mode groups it affects: bit n = group n. */
  modes: number;
}

export interface HealthComponent {
  name: string;
  label: string;
  present: boolean;
  error: boolean;
  warning: boolean;
  arming_error: boolean;
  arming_warning: boolean;
}

export interface HealthModeGroup {
  index: number;
  name: string;
  label: string;
  can_arm: boolean;
  can_run: boolean;
  /** HEARTBEAT custom modes in this group. */
  custom_modes: number[];
}

export interface HealthStatus {
  sysid: number;
  /** Where the events metadata came from: the vehicle (MAVFTP) or the bundled PX4 file. */
  metadata: "none" | "loading" | "vehicle" | "bundled" | "failed";
  report: { checks: HealthCheck[]; components: HealthComponent[]; modes: HealthModeGroup[] } | null;
  lost: number;
}

/** A vehicle's own parameter metadata (PX4 serves it over MAVFTP). */
export interface VehicleParamMeta {
  /** Firmware version from AUTOPILOT_VERSION, e.g. "1.16.0". */
  version: string | null;
  crc: number | null;
  /** JSON object: parameter name to `ParamMeta` (lib/px4.ts). */
  params: string;
}

export interface FlightMode {
  custom_mode: number;
  name: string;
}

export interface SerialPortInfo {
  name: string;
  description: string;
  /** A flight controller's own USB port, the one it talks MAVLink on. */
  autopilot: boolean;
}

/** ADS-B proximity level, lowest first. */
export type Threat = "none" | "advisory" | "warning";

/** One ADS-B aircraft. Units are SI: m, m/s, degrees. */
export interface TrafficTarget {
  /** ICAO address, 6 hex digits. */
  icao: string;
  /** Empty when unknown. */
  callsign: string;
  lat: number;
  lon: number;
  /** m MSL. */
  alt: number | null;
  /** Pressure altitude, m, when the source reports it: what flight trackers show. Equal to `alt` when it is all there is. */
  alt_baro: number | null;
  track: number | null;
  speed: number | null;
  climb: number | null;
  squawk: number | null;
  on_ground: boolean;
  /** ADSB_EMITTER_TYPE (7 = rotorcraft). */
  emitter: number;
  /** "demo" is made-up traffic from Show demo, never real. */
  /** "internet" is delayed aggregator data, for awareness only. */
  /** "ogn" is FLARM and other glider trackers from the Open Glider Network, delayed too. */
  source: "sbs" | "vehicle" | "demo" | "internet" | "ogn";
  age_ms: number;
  /** From our vehicle (null without a position). */
  dist: number | null;
  dalt: number | null;
  bearing: number | null;
  /** Seconds to the closest point of approach, when closing. */
  tcpa: number | null;
  threat: Threat;
}

export type SbsStatus = (
  | { state: "off" }
  | { state: "connecting"; endpoint: string }
  | { state: "connected"; endpoint: string }
  | { state: "error"; endpoint: string; error: string; retry_s: number }
) & { messages: number };

// ---------------------------------------------------------------- DroneCAN

/** A node parameter value (the core's `dronecan::codec::Value`). */
export type CanValue =
  | { type: "empty" }
  | { type: "int"; value: number }
  | { type: "real"; value: number }
  | { type: "bool"; value: boolean }
  | { type: "text"; value: string };
export interface CanParam {
  name: string;
  value: CanValue;
  default: CanValue;
  max: CanValue;
  min: CanValue;
}
export type CanRole =
  | "autopilot" | "gnss" | "compass" | "baro" | "airspeed" | "esc" | "servo" | "battery" | "rangefinder"
  | "flow" | "imu" | "led" | "safety" | "buzzer" | "adsb" | "rc" | "efi" | "gimbal";
export interface CanNodeStatus {
  uptime_sec: number;
  /** 0 OK, 1 warning, 2 error, 3 critical. */
  health: number;
  /** 0 operational, 1 initialisation, 2 maintenance, 3 software update, 7 offline. */
  mode: number;
  sub_mode: number;
  vendor_status: number;
}
export interface CanNodeInfo {
  status: CanNodeStatus;
  sw_major: number;
  sw_minor: number;
  vcs_commit: number | null;
  image_crc: number | null;
  hw_major: number;
  hw_minor: number;
  unique_id: string;
  name: string;
}
export interface CanNode {
  /** 0-based CAN interface. */
  bus: number;
  id: number;
  status: CanNodeStatus;
  info: CanNodeInfo | null;
  online: boolean;
  age_ms: number;
  roles: CanRole[];
  rate: number;
}
export interface CanTrafficRow {
  seq: number;
  t_ms: number;
  bus: number;
  source: number;
  dest: number | null;
  kind: "msg" | "req" | "resp";
  type_id: number;
  name: string | null;
  frames: number;
  data: string;
}
export type CanFwState = "idle" | "starting" | "waiting" | "sending" | "finishing" | "done" | "failed";
export interface CanFwStatus {
  state: CanFwState;
  bus: number;
  node: number;
  sent: number;
  size: number;
  error: string | null;
}
export interface CanState {
  open: boolean;
  our_node: number;
  watching: number | null;
  buses: { bus: number; rate: number }[];
  nodes: CanNode[];
  traffic: CanTrafficRow[];
  firmware: CanFwStatus;
  /** "rejected" or "no_answer" when the autopilot didn't start forwarding. */
  error: string | null;
}

/** Where RTK corrections come from (the core's `rtk::Source`). The NTRIP password is never here: the app keeps it in the OS keychain. */
export type RtkBase =
  | { mode: "keep" }
  | { mode: "surveyIn"; minDurationS: number; accuracyM: number }
  | { mode: "fixed"; lat: number; lon: number; heightM: number; accuracyM: number };
export type RtkSource =
  | { kind: "ntrip"; host: string; port: number; mountpoint: string; username: string; version: "1" | "2"; sendPosition: boolean }
  | { kind: "serial"; port: string; baud: number; base: RtkBase };
export type RtkErrorCode = "connect" | "unauthorized" | "mountpoint" | "caster" | "closed" | "noData" | "noPosition" | "serial" | "internal";
export type Constellation = "gps" | "glonass" | "galileo" | "sbas" | "qzss" | "beidou" | "navic";
export interface RtkStatus {
  state: "off" | "connecting" | "waiting" | "streaming" | "error";
  attempt?: number;
  code?: RtkErrorCode;
  detail?: string;
  retryS?: number;
  source: string | null;
  bytes: number;
  rateBps: number;
  ageMs: number | null;
  frames: number;
  crcErrors: number;
  tooLong: number;
  messages: { msgType: number; count: number; rateHz: number; ageMs: number }[];
  satellites: { constellation: Constellation; count: number }[];
  station: { stationId: number; lat: number; lon: number; height: number } | null;
  surveyIn: { active: boolean; valid: boolean; durationS: number; accuracyM: number; observations: number } | null;
  baseConfigured: boolean | null;
  ggaSent: number;
  /** Connected to a caster that wants the vehicle's position, and no vehicle has one yet. */
  waitingForPosition: boolean;
  links: number;
}
/** One mountpoint from a caster's sourcetable. */
export interface Mountpoint {
  name: string;
  identifier: string;
  format: string;
  details: string;
  navSystem: string;
  network: string;
  country: string;
  lat: number;
  lon: number;
  /** Wants the rover's position (GGA). */
  nmea: boolean;
  /** A network (VRS) solution. */
  networkSolution: boolean;
  auth: string;
  fee: boolean;
  bitrate: number;
}

/** Internet traffic providers (the core's `adsb_net::Provider`). */
export type NetProvider = "airplanesLive" | "adsbFi" | "adsbLol";
/** Where traffic comes from, besides the vehicle. */
export type AdsbSource = "off" | "sbs" | NetProvider;

export interface NetConfig {
  provider: NetProvider;
  radius_nm: number;
  interval_s: number;
}

export type NetStatus = (
  | { state: "off" }
  | { state: "noCentre"; provider: NetProvider }
  | { state: "ok"; provider: NetProvider; aircraft: number }
  | { state: "error"; provider: NetProvider; error: string; retry_s: number }
  | { state: "limited"; provider: NetProvider; retry_s: number }
  /** 401/403, with the provider's own reason when it gave one. */
  | { state: "refused"; provider: NetProvider; code: number; needs_key: boolean; key_sent: boolean; message: string | null; retry_s: number }
) & {
  requests: number;
  /** The picked provider refused us; the state is from its free fallback. */
  fallback_from: NetRefusal | null;
};

export interface NetRefusal {
  provider: NetProvider;
  code: number;
  needs_key: boolean;
  key_sent: boolean;
  message: string | null;
}

/** The Open Glider Network feed (the core's `ogn::Status`). */
export type OgnStatus = (
  | { state: "off" }
  | { state: "noCentre" }
  | { state: "connecting" }
  | { state: "connected"; aircraft: number; messages: number }
  | { state: "error"; error: string; retry_s: number }
) & { ddb: number; hidden: number };

export interface OgnConfig {
  radius_km: number;
  names: boolean;
}

export interface TrafficFrame {
  targets: TrafficTarget[];
  sbs: SbsStatus;
  net: NetStatus;
  ogn: OgnStatus;
  /** Demo traffic is running. */
  demo: boolean;
}

export type FlightKind = "balloon" | "rocket" | "other";
export type FlightPhase = "ground" | "ascent" | "float" | "descent" | "landed";
export type FlightEventKind = "launch" | "burst" | "apogee" | "float" | "landing";
/** A point of a flight: `t` is seconds since launch (vehicle time), `alt` m MSL. */
export interface FlightPoint {
  lat: number;
  lon: number;
  alt: number;
  t: number;
}
export interface FlightEvent {
  kind: FlightEventKind;
  at: FlightPoint;
}
export interface FlightSettings {
  /** Expected burst altitude, m MSL. */
  burst_alt: number;
  /** Descent rate under the parachute at sea level, m/s. */
  descent_rate: number;
  /** Ground altitude at the landing area, m MSL; null = the launch site's. */
  ground_alt: number | null;
}
export interface FlightPrediction {
  lat: number;
  lon: number;
  alt: number;
  time_to_land: number;
  radius: number;
  path: [number, number, number][];
  from_burst: boolean;
  burst_alt: number | null;
  if_cut_now: boolean;
  descent_rate: number;
  wind_bands: number;
}
/** What Tawhiri (SondeHub) is asked for: a launch and the balloon's numbers. */
export interface ForecastRequest {
  lat: number;
  lon: number;
  /** Launch altitude, m MSL. */
  alt: number;
  /** Launch time, Unix seconds. */
  launch_time: number;
  ascent_rate: number;
  burst_alt: number;
  descent_rate: number;
}
/** A flight from forecast winds. */
export interface FlightForecast {
  request: ForecastRequest;
  /** [lat, lon, alt, seconds after launch], up then down. */
  path: [number, number, number, number][];
  burst: [number, number, number];
  landing: [number, number, number];
  flight_time: number;
  dataset: string;
}
/** How a payload is cut down or its parachute released. */
export type Release = { kind: "parachute" } | { kind: "servo"; channel: number; pwm: number } | { kind: "relay"; instance: number };
export interface FlightView {
  sysid: number;
  kind: FlightKind;
  phase: FlightPhase;
  events: FlightEvent[];
  launch: FlightPoint | null;
  last: FlightPoint | null;
  last_age: number | null;
  flight_time: number | null;
  climb: number;
  speed: number;
  mach: number;
  g: number | null;
  max_alt: number | null;
  max_climb: number;
  max_sink: number;
  max_speed: number;
  max_mach: number;
  max_g: number | null;
  ascent_rate: number | null;
  downrange: number | null;
  prediction: FlightPrediction | null;
  settings: FlightSettings;
  forecast: FlightForecast | null;
}

export interface TrafficAlert {
  icao: string;
  callsign: string;
  threat: Threat;
  dist: number | null;
  dalt: number | null;
  demo: boolean;
  /** From an internet source: delayed, for awareness only. */
  internet: boolean;
}

export interface Proximity {
  warn_dist: number;
  warn_alt: number;
  adv_dist: number;
  adv_alt: number;
  lookahead_s: number;
}

export interface LinkInfo {
  connected: boolean;
  url: string | null;
  /** Every open link; the first is `url`. */
  links: string[];
  /** The open links that are the app's own simulators (demo, built-in simulator). */
  simLinks?: string[];
  demo: boolean;
  vehicle: boolean;
}

export type LinkHealth = "ok" | "stale" | "lost";

/** A link marked high latency (satellite), with what went over it this session. */
export interface HighLatencyLink {
  url: string;
  open: boolean;
  rx_bytes: number;
  tx_bytes: number;
  rx_msgs: number;
  tx_msgs: number;
  /** Messages kept off the link (streams, downloads). */
  held: number;
  rx_age_ms: number | null;
  hl2_age_ms: number | null;
  /** The vehicle is sending HIGH_LATENCY2 on it. */
  active: boolean;
}

/** A value a Lua script or companion computer sends by name. */
export interface NamedValue {
  name: string;
  value: number;
  /** Sent as NAMED_VALUE_INT. */
  int?: boolean;
}

/** One vehicle of the fleet, about 4 times a second. */
export interface FleetVehicle {
  sysid: number;
  compid: number;
  firmware: Firmware;
  /** "acfly" for an ACFLY flight controller (its heartbeat says PX4). */
  flavor?: Flavor;
  class: VehicleClass;
  vtol: Vtol;
  /** HEARTBEAT type (MAV_TYPE): picks the frame's map icon. */
  mav_type: number;
  commands: VehicleCommands;
  /** ArduPlane's own takeoff height (TKOFF_ALT, m), when its parameters were loaded while it was active. */
  takeoff_alt?: number | null;
  active: boolean;
  link: string;
  /** A built-in simulator (its link is pinned to it). */
  sim?: boolean;
  /** On one of the app's own simulator links (built-in simulator or demo mode): not a real drone. */
  on_sim_link?: boolean;
  health: LinkHealth;
  /** Heard only over a high latency (satellite) link now. */
  high_latency: boolean;
  age_ms: number;
  mode: string;
  armed: boolean;
  airborne: boolean;
  lat: number;
  lon: number;
  has_position: boolean;
  /** The GPS receiver's own position, fix or not (GPS_RAW_INT). */
  gps_lat: number;
  gps_lon: number;
  has_gps_pos: boolean;
  alt_rel: number;
  /** Altitude above mean sea level (m). */
  alt_msl: number;
  heading: number;
  groundspeed: number;
  /** Airspeed (VFR_HUD), m/s. */
  airspeed: number;
  climb: number;
  battery_remaining: number;
  battery_voltage: number;
  gps_fix: number;
  gps_sats: number;
  home_lat: number;
  home_lon: number;
  /** Home above sea level, m. */
  home_alt: number;
  has_home: boolean;
  dist_to_home: number;
  /** EKF origin (GPS_GLOBAL_ORIGIN); altitude above sea level, m. */
  origin_lat: number;
  origin_lon: number;
  origin_alt: number;
  has_origin: boolean;
  wp_current: number;
  /** MISSION_CURRENT.mission_state: 5 = flown to the end; 0 unknown. */
  mission_state: number;
  /** How a VTOL flies now (MAV_VTOL_STATE): 1 changing to forward flight, 2 to hover, 3 hovering, 4 forward flight; 0 for anything else. */
  vtol_state?: number;
  wp_dist: number;
  nav_bearing: number;
  target_bearing: number;
  has_nav: boolean;
  cog: number;
  has_cog: boolean;
  /** Bank angle, radians. */
  roll: number;
  link_loss_pct: number;
  warning: string | null;
  /** Paused in its mission by Pause and still paused: Continue resumes it. */
  paused: "command" | "mode" | null;
  /** Values its scripts send by name (NAMED_VALUE_FLOAT/INT), heard in the last few seconds. Left out when none. */
  named?: NamedValue[];
}

export type FleetAction =
  | { kind: "arm" }
  | { kind: "disarm" }
  | { kind: "takeoff"; alt: number; alts?: [number, number][] }
  | { kind: "mode"; mode: string }
  | { kind: "rtl"; alts?: [number, number][] }
  | { kind: "land" }
  | { kind: "startMission" }
  | { kind: "hold" }
  | { kind: "pause" }
  | { kind: "continue" }
  | { kind: "changeAlt"; alt: number }
  | { kind: "flyTo"; lat: number; lon: number; alt: number; points?: [number, number, number, number][] }
  | { kind: "orbit"; lat: number; lon: number; radius: number; clockwise: boolean; speed: number; alt: number | null; adjust?: boolean }
  /** Heights above each vehicle's home, m (`alt` for one without an entry in `alts`). */
  | { kind: "roi"; lat: number; lon: number; alt: number; alts?: [number, number][]; aims?: [number, number][] }
  | { kind: "roiNone" }
  | { kind: "triggerCamera" }
  | { kind: "setHome"; lat: number; lon: number; alt: number | null }
  /** Home where the vehicle is now. */
  | { kind: "setHomeCurrent" }
  | { kind: "setOrigin"; lat: number; lon: number; alt: number | null }
  | { kind: "gimbal"; pitch: number; yaw: number }
  | { kind: "missionCurrent"; seq: number }
  | { kind: "jumpTag"; tag: number }
  /** Cruise speed now, m/s (ground speed or airspeed per vehicle, `VehicleCommands.speed`). */
  | { kind: "changeSpeed"; speed: number }
  | { kind: "vtolTransition"; forward: boolean }
  /** Each vehicle's own flight plan (home first), by sysid. */
  | { kind: "uploadMission"; missions: [number, MissionItem[]][] }
  /** Take off if needed (to `alt`, or the vehicle's entry in `alts`), then fly the mission. */
  | { kind: "flyMission"; alt: number; alts?: [number, number][] }
  /** Loiter radius, m, negative for anticlockwise; `exact` writes it as is (putting an old value back). */
  | { kind: "loiterRadius"; radius: number; exact?: boolean };

export type FleetStep =
  | { step: "started" }
  | { step: "sending"; what: string; attempt: number }
  | { step: "waiting"; what: string }
  | { step: "param"; name: string; from: number | null; to: number }
  | { step: "note"; code: string }
  | { step: "done" }
  | { step: "skipped"; reason: string }
  | { step: "failed"; reason: string; detail: string | null };

export type FleetJobEvent = { job: number; sysid: number } & FleetStep;

export interface PairCandidate {
  sysid: number;
  firmware: Firmware;
  class: VehicleClass;
  link: string;
  age_ms: number;
  /** Its system id is free in the fleet, so it can be added as it is. */
  can_add: boolean;
  /** A vehicle in the fleet already uses this system id (on another link). */
  clash: boolean;
  /** Armed: its system id can't be changed now. */
  armed: boolean;
  /** Heard on a UAVcast direct link (the link reaches only this drone). */
  direct: boolean;
}

/** New vehicles heard that are not in the fleet: each waits for the user to add it. */
export interface PairingState {
  candidates: PairCandidate[];
  /** The lowest id free to give a vehicle on a clash (none in the fleet, remembered or heard uses it); 0 when none is. */
  free_sysid: number;
  /** Every id a vehicle can't be given now. */
  taken_sysids: number[];
  /** Links on which a fleet vehicle is heard as well, beside its own. */
  second_links: { sysid: number; link: string }[];
}

export type ForgetOutcome = { kind: "closedLink"; url: string } | { kind: "muted" };

export type CoreEvent =
  | { type: "logbookChanged" }
  | { type: "linkOpened"; url: string }
  | { type: "linkAdded"; url: string }
  | { type: "linkRemoved"; url: string; reason: string | null }
  | { type: "fleetJoined"; sysid: number; firmware: Firmware; class: VehicleClass; link: string }
  | { type: "fleetLeft"; sysid: number }
  | { type: "fleetLink"; sysid: number; health: LinkHealth; age_ms: number }
  | { type: "fleetStatusText"; sysid: number; severity: number; text: string }
  | { type: "fleetPaired"; sysid: number; firmware: Firmware; class: VehicleClass; link: string; remember: boolean }
  | { type: "fleetUnpaired"; sysid: number }
  | { type: "pairingChanged" }
  | { type: "sameVehicleTwoLinks"; sysid: number; used: string; ignored: string }
  | { type: "activeVehicle"; sysid: number; compid: number; firmware: Firmware; class: VehicleClass }
  | ({ type: "fleetJob" } & FleetJobEvent)
  | { type: "linkClosed"; url: string; reason: string | null }
  | { type: "linkReconnecting"; url: string; reason: string; attempt: number }
  | { type: "linkRestored"; url: string }
  | { type: "vehicleFound"; sysid: number; compid: number; firmware: Firmware; class: VehicleClass }
  /** `gone`: the vehicle left on purpose (its link closed, forgotten) and none took its place. */
  | { type: "vehicleLost"; sysid: number; gone: boolean }
  | ({ type: "statusText" } & StatusText)
  /** An earlier text was replaced by a richer copy of the same news (PX4 event after its STATUSTEXT). */
  | { type: "statusTextUpdated"; old_text: string; message: StatusText }
  | ({ type: "healthChecks" } & HealthStatus)
  | { type: "paramProgress"; received: number; total: number }
  | { type: "paramsLoaded"; sysid: number; count: number }
  | { type: "vehicleRestarted"; sysid: number }
  | { type: "paramDefaults" }
  | { type: "paramEdits" }
  | { type: "paramChanged"; name: string; value: number }
  | { type: "missionProgress"; kind?: MissionKind; op: "upload" | "download"; done: number; total: number }
  | { type: "accelCalPos"; pos: number }
  | ({ type: "magCalProgress" } & MagProgress)
  | ({ type: "magCalReport" } & MagReport)
  | ({ type: "compassMot" } & CompassMotStatus)
  | ({ type: "px4Cal" } & Px4CalStep)
  | ({ type: "trafficAlert" } & TrafficAlert)
  | { type: "flightEvent"; sysid: number; event: FlightEvent }
  | { type: "formationChanged" };

/** Compass-motor calibration status (ArduCopter COMPASSMOT_STATUS). */
export interface CompassMotStatus {
  /** Pilot throttle, 0..100 %. */
  throttle_pct: number;
  /** Amps; 0 without a current sensor. */
  current: number;
  /** Interference, % of the Earth's field. */
  interference_pct: number;
  /** mG per amp (or per full throttle without a current sensor). */
  compensation: [number, number, number];
}

export type AccelCalKind = "full" | "level" | "simple";

/** One step of a PX4 calibration, parsed by the core from `[cal]` texts. */
export type Px4CalStep =
  | { kind: "started"; sensor: string }
  | { kind: "pending"; sides: string[] }
  | { kind: "detected"; side: string }
  | { kind: "sideProgress"; side: string; pct: number }
  | { kind: "sideDone"; side: string }
  | { kind: "sideAlready"; side: string }
  | { kind: "progress"; pct: number }
  | { kind: "holdStill" }
  | { kind: "connectBattery" }
  | { kind: "batteryConnected" }
  | { kind: "done"; sensor: string }
  | { kind: "failed"; reason: string }
  | { kind: "cancelled" }
  | { kind: "info"; text: string };

export type Px4CalKind = "gyro" | "mag" | "baro" | "accel" | "level" | "accel_quick" | "airspeed" | "esc";

export interface MagProgress {
  compass_id: number;
  pct: number;
  /** MAG_CAL_STATUS: 1 waiting, 2 step one, 3 step two, 4 success, 5+ failed. */
  status: number;
  attempt: number;
  /** 80 sphere sectors as 10 bytes. */
  mask: number[];
  direction: [number, number, number];
}

export interface MagReport {
  compass_id: number;
  status: number;
  fitness: number;
  offsets: [number, number, number];
  diag: [number, number, number];
  offdiag: [number, number, number];
  autosaved: boolean;
}

export interface RcChannelCal {
  ch: number;
  min: number;
  max: number;
  trim: number;
}

/** Errors from the core carry a code the UI translates (`errors.<code>`). */
export interface CoreError {
  code: string;
  detail?: string | string[] | null;
}

export type UpdateChannel = "stable" | "beta";

export interface UpdateInfo {
  version: string;
  current: string;
  notes: string;
  date: string | null;
}

export function isCoreError(e: unknown): e is CoreError {
  return typeof e === "object" && e !== null && "code" in e;
}

export const inTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

export interface LatLon {
  lat: number;
  lon: number;
}
/** A geofence as a QGC .plan stores it. */
export interface PlanFence {
  polygons: { inclusion: boolean; points: LatLon[] }[];
  /** `home`: the circle is around home, wherever that is; the position is where home was when saved (0, 0: not known). */
  circles: { inclusion: boolean; lat: number; lon: number; radius: number; home?: boolean }[];
  /** Where a plane goes when it breaks the fence, instead of home. `alt` is only kept for the file. */
  ret?: LatLon & { alt?: number };
}
export interface RallyPoint {
  lat: number;
  lon: number;
  /** Metres, in `frame`. */
  alt: number;
  /** MAV_FRAME of `alt`: 0 above sea level, 10 above the ground. Not set: above home. */
  frame?: number | null;
  /** Ground there, metres above sea level: for saving a point above the ground. */
  ground?: number | null;
}
export interface PlanFile {
  mission: MissionItem[];
  fence: PlanFence;
  rally: RallyPoint[];
  /** Complex items without stored waypoints that were left out. */
  skipped: number;
  /** A .plan: without a fence or rally points it says that there are none. Other mission files can't say. */
  whole?: boolean;
}
export interface GeoFeature {
  name: string;
  shape: "point" | "line" | "polygon";
  points: { lat: number; lon: number; alt: number | null }[];
  /** Holes of a polygon. */
  holes?: { lat: number; lon: number; alt: number | null }[][];
}
export type Opened = { kind: "mission"; name: string; file: PlanFile } | { kind: "shapes"; name: string; features: GeoFeature[] };

// ---------------------------------------------------------------- follow-me and trackers

export type GroundSource =
  | { kind: "serial"; port: string; baud: number }
  | { kind: "tcp"; host: string; port: number }
  | { kind: "udp"; port: number }
  | { kind: "device" };
export type FixQuality = "none" | "fix2d" | "fix3d" | "dgps" | "rtkFloat" | "rtkFixed" | "estimated";
export interface GroundFix {
  lat: number;
  lon: number;
  altMsl: number | null;
  quality: FixQuality;
  sats: number | null;
  hdop: number | null;
  /** Metres, from the computer's location service. */
  accuracy: number | null;
  /** m/s over ground. */
  speed: number;
  /** Degrees true; null while standing still. */
  course: number | null;
  ageMs: number;
}
export interface GroundStatus {
  state: "off" | "connecting" | "waiting" | "ok" | "error";
  attempt?: number;
  code?: "connect" | "read" | "noData" | "internal";
  detail?: string;
  retryS?: number;
  source: GroundSource | null;
  fix: GroundFix | null;
  sentences: number;
  badChecksum: number;
}
export type Placement = "above" | "behind" | "ahead" | "left" | "right";
export interface FollowSettings {
  placement: Placement;
  /** Metres from you (not for "above"). */
  distance: number;
  /** Metres above the vehicle's home. */
  height: number;
  faceMe: boolean;
  /** Seconds without your position before the vehicle holds. */
  lostAfter: number;
}
export type FollowStop =
  | { reason: "user" }
  | { reason: "modeChanged"; mode: string }
  /** Another command took over (`command`: a FleetAction kind). */
  | { reason: "otherCommand"; command: string }
  | { reason: "disarmed" }
  | { reason: "positionLost"; hold: string | null }
  | { reason: "tooFar"; hold: string | null }
  | { reason: "vehicleLost" }
  | { reason: "vehicleChanged" }
  | { reason: "error"; detail: string };
export type FollowStatus = (
  | { state: "off" }
  | { state: "starting" }
  | { state: "following" }
  | ({ state: "stopped" } & FollowStop)
) & {
  sysid: number | null;
  settings: FollowSettings | null;
  target: { lat: number; lon: number; height: number; yaw: number | null } | null;
  /** Metres from the vehicle to you. */
  distance: number | null;
  sent: number;
};
export interface TrackerView {
  sysid: number;
  compid: number;
  link: string;
  ageMs: number;
  lost: boolean;
  mode: string;
  armed: boolean;
  yaw: number | null;
  pitch: number | null;
  wantBearing: number | null;
  wantPitch: number | null;
  distance: number | null;
  yawError: number | null;
  pitchError: number | null;
  hasPosition: boolean;
  lat: number;
  lon: number;
  /** The vehicle it is fed. */
  target: number | null;
  /** Picked by the user (else it follows the active vehicle). */
  targetChosen: boolean;
  forwarded: number;
  forwardAgeMs: number | null;
  /** PWM on outputs 1..16 (SERVO_OUTPUT_RAW); empty when the tracker doesn't say. */
  servoOut: number[];
  /** Settings written that it uses only after a restart. */
  waiting: string[];
}
export type FormationShape = "vee" | "lineAbreast" | "column" | "echelonRight" | "echelonLeft" | "diamond" | "box" | "circle";
export interface FormationSettings {
  shape: FormationShape;
  /** Metres between neighbouring slots. */
  gap: number;
  /** Metres between altitude layers: wingman n flies n steps above the leader. */
  altStep: number;
}
export type FormationLeave =
  | { reason: "otherCommand"; command: string }
  | { reason: "notFlying" | "cantFollow" | "noPosition" | "disarmed" | "vehicleLost" | "vehicleChanged" | "removed" | "leadsFormation" }
  | { reason: "joinedOther"; leader: number }
  | { reason: "tooFar"; metres: number }
  | { reason: "modeChanged"; mode: string }
  | { reason: "slotJumped"; hold: string | null }
  | { reason: "error"; detail: string };
export type FormationWing = ({ state: "joining" } | { state: "inSlot" } | ({ state: "dropped" } & FormationLeave)) & {
  sysid: number;
  slot: number;
  target: { lat: number; lon: number; height: number; yaw: number | null } | null;
  offBy: number | null;
};
export type FormationStop = { reason: "user" | "leaderLost" | "leaderDisarmed" | "leaderChanged" | "noWingmen" };
export type FormationStatus = ({ state: "off" } | { state: "running"; waiting: boolean } | ({ state: "stopped" } & FormationStop)) & {
  leader: number | null;
  settings: FormationSettings | null;
  wingmen: FormationWing[];
  sent: number;
};
export interface FollowOverview {
  ground: GroundStatus;
  follow: FollowStatus;
  trackers: TrackerView[];
}

/** One UAVcast direct link, as the core reports it (see mavcraft-core uavlink.rs). */
export interface UavLink {
  id: string;
  state: "connecting" | "connected";
  path: "direct" | "relay" | null;
  rttMs: number | null;
  rxBytes: number;
  txBytes: number;
  telemetryActive: boolean;
  videoActive: boolean;
  access: "pending" | "granted" | "denied";
  viewOnly: boolean;
  /** While pending: the six-digit code UAVcast shows next to this request. */
  approvalCode: string | null;
  dashboardUrl: string | null;
  /** The board name the drone's owner set in UAVcast ("DF1"), once it arrives. */
  droneName: string | null;
  /** The brand of the drone's software ("UAVcast", "Acme"), once it arrives. Older drones never send it. */
  brandName: string | null;
  /** Video source URL per camera, in order. */
  videoUrls: string[];
  /** Per camera: its video is arriving. */
  camerasActive: boolean[];
  error: string | null;
}

/**
 * The AI assistant's only calls into the app shell: one request to the
 * language model provider the user picked, the models it offers, and the
 * user's own API key (saved in the OS keychain, never read back). None of
 * them reach the vehicle; lib/ai only imports this, never `core`
 * (lib/ai/noVehicleAccess.test.ts checks it).
 */
export const aiCore = {
  chat: (provider: string, baseUrl: string, body: unknown) => invoke<unknown>("ai_chat", { provider, baseUrl, body }),
  models: (provider: string, baseUrl: string) => invoke<string[]>("ai_models", { provider, baseUrl }),
  keySaved: (provider: string) => invoke<boolean>("ai_key_saved", { provider }),
  keySet: (provider: string, value: string) => invoke<"keychain" | "session">("ai_key_set", { provider, value }),
  /** Flight logs on this computer (recorded and downloaded), newest first: names and sizes only. */
  logLibrary: () => invoke<AiLogFile[]>("logs_library"),
  /** The Logs page's summary of a log (report verdict, flight time); cached by the shell. */
  logSummary: (path: string) => invoke<unknown>("review_summary", { path }),
  /** A whole log summed up for a diagnosis (no positions), read from the file. */
  logDigest: (path: string) => invoke<unknown>("ai_log_digest", { path }),
  /** A closer look at a log file: fields, a field's values, a moment, events, parameters. */
  logQuery: (path: string, query: Record<string, unknown> & { what: "fields" | "stats" | "window" | "events" | "params" }) => invoke<unknown>("ai_log_query", { path, query }),
  /** The app's own newest log lines (already scrubbed of passwords and tokens). */
  appLog: (limit: number) => invoke<string[]>("diag_recent", { limit }),
};

/** A log in the library, as the assistant sees it. */
export interface AiLogFile {
  path: string;
  name: string;
  kind: "tlog" | "bin" | "ulg";
  size: number;
  modified_us: number;
  start_us: number;
  duration_s: number;
}

export const core = {
  uavlinkInfo: () => invoke<{ links: UavLink[] }>("uavlink_info"),
  uavlinkMyId: () => invoke<string>("uavlink_my_id"),
  uavlinkOpenDashboard: (id: string, title?: string) => invoke<void>("uavlink_open_dashboard", { id, title }),
  /** A `uavcast-link:` deep link waiting since launch, or null. The shell holds it until the UI asks. */
  uavlinkTakePendingLink: () => invoke<string | null>("uavlink_take_pending_link"),
  serialPorts: () => invoke<SerialPortInfo[]>("serial_ports"),
  /** `adopt`: the user picked this link for a vehicle, so the first vehicle heard there joins the fleet by itself. */
  /** `onlySysid`: a built-in simulator's link, where only that vehicle may ever join. */
  connect: (url: string, adopt = false, onlySysid?: number) => invoke<void>("connect", { url, adopt, onlySysid }),
  videoDetect: (playing?: string) => invoke<VideoSource[]>("video_detect", { playing }),
  appVersion: () => invoke<{ version: string; git: string }>("app_version"),
  /** Open an https or mailto link outside the app. */
  openUrl: (url: string) => invoke<void>("open_url", { url }),
  /** False for builds without an update key (dev builds, forks). */
  updateSupported: () => invoke<boolean>("update_supported"),
  /** Ask the Store for a newer version; null when up to date. */
  updateCheck: (channel: UpdateChannel) => invoke<UpdateInfo | null>("update_check", { channel }),
  /** Download and verify the found update. */
  updateDownload: (onProgress: (p: { done: number; total: number | null }) => void) => {
    const progress = new Channel<{ done: number; total: number | null }>();
    progress.onmessage = onProgress;
    return invoke<void>("update_download", { progress });
  },
  /** Install the downloaded update and restart. Refused while armed. */
  updateInstallNow: () => invoke<void>("update_install_now"),
  /** Probe UDP 14550, TCP 5760 and USB serial for a vehicle; fall back to listening. */
  autoConnect: (fallback?: string) => invoke<{ url: string; found: boolean; superseded?: boolean }>("auto_connect", { fallback }),
  startDemo: () => invoke<void>("start_demo"),
  /** Demo mode: a simulated swarm that flies on its own. `listen` is watched for a real vehicle meanwhile. */
  startDemoMode: (listen?: string) => invoke<void>("start_demo_mode", { listen }),
  // fleet
  /** `layout` and `spacing` (m) place the swarm on the ground; default a line 12 m apart. */
  startDemoFleet: (count: number, layout: "line" | "grid" | "circle" = "line", spacing = 12) => invoke<void>("start_demo_fleet", { count, layout, spacing }),
  // balloon and rocket flights
  flightStatus: () => invoke<FlightView>("flight_status"),
  flightSettings: (settings: FlightSettings) => invoke<void>("flight_settings", { settings }),
  flightReset: () => invoke<void>("flight_reset"),
  /** A flight from forecast winds (SondeHub Tawhiri); the prediction then uses those winds. */
  flightForecast: (request: ForecastRequest) => invoke<FlightForecast>("flight_forecast", { request }),
  flightClearForecast: () => invoke<void>("flight_clear_forecast"),
  /** Cut down the payload or release its parachute. Ask first (SlideToConfirm). */
  flightRelease: (release: Release) => invoke<void>("flight_release", { release }),
  /** A simulated balloon or rocket flight, `speed` flight seconds per second. */
  startDemoFlight: (kind: FlightKind, speed: number) => invoke<void>("start_demo_flight", { kind, speed }),
  /** `adopt`: added for a vehicle (Add vehicle), so the first vehicle heard there joins the fleet by itself; any later new one waits to be added. */
  /** `onlySysid`: a built-in simulator's link, where only that vehicle may ever join. */
  addLink: (url: string, adopt = false, onlySysid?: number) => invoke<void>("add_link", { url, adopt, onlySysid }),
  removeLink: (url: string) => invoke<void>("remove_link", { url }),
  fleetList: () => invoke<FleetVehicle[]>("fleet_list"),
  setActive: (sysid: number) => invoke<void>("set_active", { sysid }),
  /** Keep `sysid` active while a calibration or motor test runs on it; renew within 6 s. */
  /** `owner`: whose lease this is (window and what holds it); each is renewed and released on its own. */
  lockActive: (sysid: number, what: string, owner: string) => invoke<void>("lock_active", { sysid, what, owner }),
  unlockActive: (sysid: number, owner: string) => invoke<void>("unlock_active", { sysid, owner }),
  activeLock: () => invoke<{ sysid: number; what: string } | null>("active_lock"),
  fleetModes: (sysid: number) => invoke<FlightMode[]>("fleet_modes", { sysid }),
  /** Returns the job id; progress arrives as `fleetJob` events. */
  /** `gap`: seconds between vehicles, in `targets` order (spaced start). */
  fleetRun: (action: FleetAction, targets: number[], gap?: number) => invoke<number>("fleet_run", gap ? { action, targets, gap } : { action, targets }),
  /** The cameras of `sysids` are being aimed at a place that needs a lookup first: each vehicle's aim, for the "roi" action. */
  aimBegin: (sysids: number[]) => invoke<number[]>("aim_begin", { sysids }),
  /** Each camera's newest aim: another one than `aimBegin` gave means it was aimed again, from any window or the joystick. */
  latestAims: (sysids: number[]) => invoke<number[]>("latest_aims", { sysids }),
  fleetForget: (sysid: number) => invoke<ForgetOutcome>("fleet_forget", { sysid }),
  setPaired: (sysids: number[]) => invoke<void>("set_paired", { sysids }),
  pairingState: () => invoke<PairingState>("pairing_state"),
  pairAdd: (sysid: number, link: string) => invoke<void>("pair_add", { sysid, link }),
  pairReassign: (sysid: number, link: string, newSysid: number) => invoke<number>("pair_reassign", { sysid, link, newSysid }),
  /** Fix a system id clash on a UAVcast direct link, without the Pair window. Refused while that drone is armed. */
  linkReassign: (sysid: number, link: string, newSysid: number) => invoke<number>("link_reassign", { sysid, link, newSysid }),
  /** Put the drone on `link` in the fleet in place of the vehicle with the same id. */
  pairSwap: (sysid: number, link: string) => invoke<void>("pair_swap", { sysid, link }),
  /** The fleet's vehicle on `link` now speaks as `newSysid` (changed by hand): move it. */
  pairMoved: (sysid: number, link: string, newSysid: number) => invoke<void>("pair_moved", { sysid, link, newSysid }),
  unpair: (sysid: number) => invoke<void>("unpair", { sysid }),
  disconnect: () => invoke<void>("disconnect"),
  linkInfo: () => invoke<LinkInfo>("link_info"),
  setHighLatencyLinks: (urls: string[]) => invoke<void>("set_high_latency_links", { urls }),
  highLatencyLinks: () => invoke<HighLatencyLink[]>("high_latency_links"),
  resetHighLatencyCounters: (url: string) => invoke<void>("reset_high_latency_counters", { url }),
  statusMessages: () => invoke<StatusText[]>("status_messages"),
  healthStatus: () => invoke<HealthStatus>("health_status"),
  runPrearmChecks: () => invoke<void>("run_prearm_checks"),
  /** The vehicle's own parameter metadata; `expect` names the vehicle it is for. */
  vehicleParamMeta: (expect: number) => invoke<VehicleParamMeta>("vehicle_param_meta", { expect }),
  arm: (arm: boolean, force = false) => invoke<void>("arm", { arm, force }),
  flightModes: () => invoke<FlightMode[]>("flight_modes"),
  vehicleProfile: () => invoke<VehicleProfile>("vehicle_profile"),
  setMode: (mode: string) => invoke<void>("set_mode", { mode }),
  takeoff: (alt: number) => invoke<void>("takeoff", { alt }),
  /** Arm if needed, then take off: the one slide for a disarmed vehicle. */
  armAndTakeoff: (alt: number) => invoke<void>("arm_and_takeoff", { alt }),
  /** Arm if needed, then start the mission. */
  armAndStartMission: () => invoke<void>("arm_and_start_mission"),
  rtl: () => invoke<void>("rtl"),
  land: () => invoke<void>("land"),
  /** Abort landing: climb to `climbTo` m above home (0 = the landing's own abort altitude) and fly it again. */
  goAround: (climbTo = 0) => invoke<void>("go_around", { climbTo }),
  startMission: () => invoke<void>("start_mission"),
  reboot: () => {
    const sent = invoke<void>("reboot");
    rebootSent(sent);
    return sent;
  },
  params: () => invoke<Param[]>("params"),
  paramDefaults: () => invoke<Record<string, number>>("param_defaults"),
  paramEdits: () => invoke<{ sysid: number; edits: Record<string, ParamEdit> }>("param_edits"),
  refreshParams: () => invoke<number>("refresh_params"),
  /** Read a few parameters by name: the ones a feature adds once switched on. */
  readParams: (names: string[]) => invoke<Param[]>("read_params", { names }),
  /** The vehicle whose complete parameters the core holds now, if any. */
  paramsOwner: () => invoke<number | null>("params_owner"),
  /** `expect`: the drone it is for, when a batch must stay on the drone it started on (default: the one shown). */
  setParam: (name: string, value: number, expect?: number | null) => invoke<number>("set_param", { name, value, ...(expect === undefined ? {} : { expect }) }),
  /** Save the vehicle's parameters (only `names`, when given) to a .param file. */
  saveParams: (names?: string[]) => invoke<boolean>("save_params", { names: names ?? null }),
  /** Pick a parameter file: [file name, text], or null when cancelled. */
  paramFileOpen: () => invoke<[string, string] | null>("param_file_open"),
  /** ArduPilot parameter docs for the active vehicle; null on PX4 or an unknown vehicle. */
  paramDocs: () => invoke<{ key: string; source: "online" | "cache" | "bundled"; params: string } | null>("param_docs"),
  jsonSave: (name: string, text: string) => invoke<boolean>("json_save", { name, text }),
  jsonOpen: () => invoke<string | null>("json_open"),
  /** Pick a fleet file: its path (to save back to) and text, or null when cancelled. */
  fleetFileOpen: () => invoke<{ path: string; text: string } | null>("fleet_file_open"),
  /** Save a fleet file through a dialog that starts at `path` when given; the file written, or null. */
  fleetFileSaveAs: (name: string, path: string | null, text: string) => invoke<string | null>("fleet_file_save_as", { name, path, text }),
  /** Overwrite the fleet file at `path` (must already be a fleet file) without a dialog. */
  fleetFileWrite: (path: string, text: string) => invoke<void>("fleet_file_write", { path, text }),
  missionDownload: (kind: MissionKind = "mission") => invoke<MissionItem[]>("mission_download", { kind }),
  missionUpload: (items: MissionItem[], kind: MissionKind = "mission") => invoke<MissionWritten>("mission_upload", { items, kind }),
  /** `expect`: the vehicle it is for (refused if another is active). The flight plan only goes while disarmed. */
  missionClear: (kind: MissionKind = "mission", expect?: number) => invoke<void>("mission_clear", { kind, ...(expect === undefined ? {} : { expect }) }),
  /** Rebuild the vehicle's mission to resume at item `from` and upload it (disarmed only). */
  missionResume: (from: number, expect: string | null) => invoke<Resumed>("mission_resume", { from, expect }),
  /** Fingerprint of a mission read from a vehicle (home left out), to tell whether it is still the same mission. */
  missionFingerprint: (items: MissionItem[]) => invoke<string>("mission_fingerprint", { items }),
  /** In the air: make item `seq` current and switch to the mission mode. */
  missionContinueAt: (seq: number) => invoke<void>("mission_continue_at", { seq }),
  /** Start the mission now, from the ground too (ArduPilot: AUTO + MISSION_START). */
  missionStartNow: () => invoke<void>("mission_start_now"),
  missionSave: (items: MissionItem[], kind: MissionKind = "mission") => invoke<boolean>("mission_save", { items, kind }),
  missionLoad: () => invoke<MissionItem[] | null>("mission_load"),
  /** Pick a mission (.plan, .waypoints, .mission) or GIS file (KML, KMZ, shapefile) and read it. */
  planOpen: () => invoke<Opened | null>("plan_open"),
  /** Read a mission file opened with the app (Explorer, Finder, "Open with"). */
  planOpenPath: (path: string) => invoke<Opened>("plan_open_path", { path }),
  /** Windows: open Settings › Default apps on this app's page; false elsewhere. */
  openDefaultAppsSettings: () => invoke<boolean>("open_default_apps_settings"),
  /** Save as QGC .plan (with fence and rally) or .waypoints, by the extension picked. Null: cancelled; true: saved without the fence and rally points, which a .waypoints file has no room for. */
  planSave: (items: MissionItem[], fence?: PlanFence, rally?: RallyPoint[], vehicle?: { autopilot: number; mav_type: number }) =>
    invoke<boolean | null>("plan_save", { items, fence, rally, vehicle }),
  /** Stop one stream (or all); returns a recording it finished, if any. */
  videoStop: (id?: number) => invoke<string | null>("video_stop", { id }),
  /** Show another sender on a UDP stream's port (from its sources notice); null for the first. */
  videoSource: (id: number, source: string | null) => invoke<void>("video_source", { id, source }),
  /** Turn a running stream's sound on or off. */
  videoAudio: (id: number, on: boolean) => invoke<void>("video_audio", { id, on }),
  /** Start or stop recording a stream to MP4; returns the file. */
  videoRecord: (id: number, on: boolean, format?: string, maxMb?: number | null) =>
    invoke<string | null>("video_record", { id, on, format, maxMb }),
  // setup and calibration
  accelCalStart: (kind: AccelCalKind) => invoke<void>("accel_cal_start", { kind }),
  accelCalNext: (pos: number) => invoke<void>("accel_cal_next", { pos }),
  accelCalCancel: () => invoke<void>("accel_cal_cancel"),
  gyroCal: () => invoke<void>("gyro_cal"),
  baroCal: () => invoke<void>("baro_cal"),
  magCalStart: (mask: number, autosave: boolean) => invoke<void>("mag_cal_start", { mask, autosave }),
  magCalCancel: (mask = 0) => invoke<void>("mag_cal_cancel", { mask }),
  magCalAccept: (mask = 0) => invoke<void>("mag_cal_accept", { mask }),
  magCalFixedYaw: (yaw: number) => invoke<void>("mag_cal_fixed_yaw", { yaw }),
  /** ArduCopter compassmot: the vehicle runs its motors from the pilot's throttle. Ask first (guard). */
  compassMotStart: () => invoke<void>("compassmot_start"),
  compassMotStop: () => invoke<void>("compassmot_stop"),
  motorTest: (motor: number, pct: number, seconds: number, count = 1) =>
    invoke<void>("motor_test", { motor, pct, seconds, count }),
  motorTestStop: (motors: number) => invoke<void>("motor_test_stop", { motors }),
  /** ArduRover / boat motor test: output 1 throttle, 2 steering, 3 throttle left, 4 throttle right; pct -100..100. */
  /** `expect`: the vehicle it is for (refused if another is active). */
  ugvMotorTest: (output: number, pct: number, seconds: number, expect?: number) =>
    invoke<void>("ugv_motor_test", { output, pct, seconds, ...(expect !== undefined ? { expect } : {}) }),
  /** Ends a rover motor test started here (the rover disarms); does nothing when none runs. */
  ugvMotorTestStop: (expect?: number) => invoke<void>("ugv_motor_test_stop", expect !== undefined ? { expect } : {}),
  /** `expect`: the drone the ranges were captured on (default: the one shown). */
  rcCalSave: (channels: RcChannelCal[], expect?: number) => invoke<number>("rc_cal_save", { channels, ...(expect !== undefined ? { expect } : {}) }),
  escCalArm: () => invoke<void>("esc_cal_arm"),
  setParams: (values: [string, number][], expect?: number | null) => invoke<number>("set_params", { values, ...(expect === undefined ? {} : { expect }) }),
  setMessageRate: (id: number, hz: number) => invoke<void>("set_message_rate", { id, hz }),
  // PX4 setup
  startDemoPx4: () => invoke<void>("start_demo_px4"),
  px4CalStart: (kind: Px4CalKind) => invoke<void>("px4_cal_start", { kind }),
  px4CalCancel: () => invoke<void>("px4_cal_cancel"),
  px4SetAirframe: (id: number, reboot: boolean) => invoke<void>("px4_set_airframe", { id, reboot }),
  /** `fn` is a MAVLink actuator function: motor n = n, servo n = 32 + n. */
  actuatorTest: (fn: number, value: number, seconds: number) => invoke<void>("actuator_test", { function: fn, value, seconds }),
  actuatorTestStop: (count: number) => invoke<void>("actuator_test_stop", { count }),
  /** End the test on these output functions (servo n is 32 + n); NaN is made in the core. */
  actuatorTestRelease: (functions: number[]) => invoke<void>("actuator_test_release", { functions }),
  // servo, relay and aux functions
  /** Output `channel` is 1-based. */
  setServo: (channel: number, pwm: number) => invoke<void>("set_servo", { channel, pwm }),
  /** Parachute on/off for now, or release it (ArduPilot). Release only behind a slide. */
  /** `expect`: refused unless this vehicle is still the active one (default: the one this window shows). */
  parachute: (action: "enable" | "disable" | "release", expect?: number) => invoke<void>("parachute", expect === undefined ? { action } : { action, expect }),
  /** Move the parachute release output and back while disarmed (no release through the autopilot). */
  parachuteTest: (holdMs: number) => invoke<ChuteOutput>("parachute_test", { holdMs }),
  /** Open or close the gripper (ArduPilot GRIP_*). A release only behind a hold. `expect`: the vehicle confirmed for. */
  gripper: (action: "release" | "grab", expect?: number) => invoke<void>("gripper", expect === undefined ? { action } : { action, expect }),
  /** Drive the winch (ArduCopter WINCH_*). */
  winch: (cmd: WinchCmd, expect?: number) => invoke<void>("winch", expect === undefined ? { cmd } : { cmd, expect }),
  /** Abort a drop: leave the mission for the hold mode and wind the winch line in. */
  abortDelivery: (expect?: number) => invoke<AbortResult>("abort_delivery", expect === undefined ? {} : { expect }),
  /** PX4 offboard actuator `index` (1..6) to `value` in -1..1 (MAV_CMD_DO_SET_ACTUATOR). */
  setActuator: (index: number, value: number) => invoke<void>("set_actuator", { index, value }),
  /** `instance` is 0-based, as ArduPilot numbers relays. */
  setRelay: (instance: number, on: boolean) => invoke<void>("set_relay", { instance, on }),
  /** `position`: 0 low, 1 middle, 2 high. */
  auxFunction: (fn: number, position: 0 | 1 | 2) => invoke<void>("aux_function", { function: fn, position }),
  // Gimbal and camera
  /** The active vehicle's gimbals and cameras; the first call starts looking for them. */
  /** Press the sub's button for a screen control; returns the button number. */
  subButton: (button: SubButton) => invoke<number>("sub_button", { button }),
  subButtonMap: () => invoke<[SubButton, number | null][]>("sub_button_map"),
  subMapButtons: () => invoke<[number, SubButton][]>("sub_map_buttons"),
  /** The depth Depth hold holds, m (ALT_HOLD only; about a metre from the sub at a time). */
  subSetDepth: (depth: number) => invoke<void>("sub_set_depth", { depth }),
  payload: () => invoke<PayloadView>("payload_state"),
  payloadSearch: () => invoke<void>("payload_search"),
  /** Proximity sectors and avoidance; while polled the vehicle sends them at 5 Hz. */
  proximity: () => invoke<ProximityView>("proximity_state"),
  batteries: () => invoke<BatteriesView>("batteries"),
  /** `wait`: confirmed by the vehicle (a button); else sent at once (a slider being dragged). */
  gimbalPoint: (part: PartRef, pitch: number, yaw: number, lock: boolean, wait: boolean) => invoke<void>("gimbal_point", { part, pitch, yaw, lock, wait }),
  /** Point the gimbal at a spot in its picture: x, y -1..1 (right, down positive), field of view in degrees. */
  gimbalAimImage: (part: PartRef, x: number, y: number, hfov: number, vfov: number) => invoke<void>("gimbal_aim_image", { part, x, y, hfov, vfov }),
  /** Track the object at x, y (0..1 from the top left); radius 0..1 of the picture's width. `expect`: the video's drone. */
  cameraTrackPoint: (expect: number, part: PartRef, x: number, y: number, radius: number) => invoke<void>("camera_track_point", { expect, part, x, y, radius }),
  /** Track the object inside a box: two opposite corners, 0..1 from the top left. `expect`: the video's drone. */
  cameraTrackRect: (expect: number, part: PartRef, x0: number, y0: number, x1: number, y1: number) => invoke<void>("camera_track_rect", { expect, part, x0, y0, x1, y1 }),
  cameraStopTracking: (expect: number, part: PartRef) => invoke<void>("camera_stop_tracking", { expect, part }),
  /** The ground point at spot x, y (-1..1 from the centre, right and down positive) of gimbal `part`'s picture; field of view in degrees. `expect`: the video's drone (refused if another is active). */
  videoPoint: (expect: number, part: PartRef, x: number, y: number, hfov: number, vfov: number) => invoke<VideoPointAnswer>("video_point", { expect, part, x, y, hfov, vfov }),
  /** Degrees per second, pitch up and yaw right positive; 0, 0 stops. `expect`: the gimbal's vehicle (refused if another is active; the core then stops this one itself). */
  gimbalRate: (expect: number, part: PartRef, pitch: number, yaw: number) => invoke<void>("gimbal_rate", { expect, part, pitch, yaw }),
  gimbalMode: (part: PartRef, mode: "retract" | "neutral") => invoke<void>("gimbal_mode", { part, mode }),
  gimbalTakeControl: (part: PartRef) => invoke<void>("gimbal_take_control", { part }),
  cameraPhoto: (part: PartRef) => invoke<void>("camera_photo", { part }),
  cameraVideo: (part: PartRef, start: boolean) => invoke<void>("camera_video", { part, start }),
  cameraZoom: (expect: number, part: PartRef, zoom: Zoom) => invoke<void>("camera_zoom", { expect, part, zoom }),
  cameraFocus: (expect: number, part: PartRef, focus: Focus) => invoke<void>("camera_focus", { expect, part, focus }),
  cameraMode: (part: PartRef, mode: "image" | "video") => invoke<void>("camera_mode", { part, mode }),
  // Serial ports: which SERIALn carries this link (ArduPilot)
  serialPortsGcs: () => invoke<import("./serialPorts").GcsPorts>("serial_ports_gcs"),
  /** Settings from the camera's definition file, with its values and storage. */
  cameraSettings: (part: PartRef) => invoke<CameraSettingsView>("camera_settings", { part }),
  /** Change a setting; resolves with the value the camera confirmed. */
  cameraSet: (part: PartRef, name: string, value: CameraValue) => invoke<CameraValue>("camera_set", { part, name, value }),
  cameraResetSettings: (part: PartRef) => invoke<void>("camera_reset_settings", { part }),
  /** Erase a storage of the camera (everything on it). */
  cameraFormat: (part: PartRef, storage: number) => invoke<void>("camera_format", { part, storage }),
  // ADS-B transponder (ADS-B out)
  transponder: () => invoke<import("./transponder").TransponderView>("transponder_state"),
  /** The whole state each time: squawk, mode and emergency; `ident` presses IDENT. */
  transponderControl: (control: import("./transponder").XpdrControl) => invoke<void>("transponder_control", { control }),
  /** Send the callsign with the transponder's setup (kept until the autopilot reboots). */
  transponderCallsign: (callsign: string) => invoke<string>("transponder_callsign", { callsign }),
  // WiFi telemetry module (MavESP8266, DroneBridge)
  wifiBridge: () => invoke<import("./wifiBridge").WifiBridgeView>("wifi_bridge_state"),
  /** Read every setting from the module. */
  wifiBridgeRead: () => invoke<import("./wifiBridge").WifiBridgeView>("wifi_bridge_read"),
  /** Write what changed, save, and restart the module (the link through it drops). */
  wifiBridgeWrite: (settings: import("./wifiBridge").WifiSettings) => invoke<import("./wifiBridge").WifiWriteResult>("wifi_bridge_write", { settings }),
  /** Back to the firmware's defaults, saved, and restart. */
  wifiBridgeReset: () => invoke<void>("wifi_bridge_reset"),
  // Remote ID
  remoteId: () => invoke<import("./remoteId").RemoteIdView>("remote_id_state"),
  /** The operator's Remote ID setup; the core sends it to vehicles with Remote ID once a second. */
  remoteIdConfigure: (settings: import("./remoteId").RidSettings) => invoke<void>("remote_id_configure", { settings }),
  // ADS-B
  /** Connect to an SBS-1 server (dump1090 port 30003), or disconnect. Reconnects on its own. */
  adsbSbs: (enabled: boolean, host: string, port: number) => invoke<void>("adsb_sbs", { enabled, host, port }),
  /** Demo traffic around the vehicle, or around lat/lon when it has no position. Refused while armed. */
  adsbDemo: (on: boolean, lat = 0, lon = 0) => invoke<void>("adsb_demo", { on, lat, lon }),
  /** Poll an internet aggregator around the vehicle (or the map centre), or stop it (null). */
  adsbNet: (cfg: NetConfig | null) => invoke<void>("adsb_net", { cfg }),
  /** Where the internet source looks while the vehicle has no position. */
  adsbHasKey: () => invoke<boolean>("adsb_has_key"),
  adsbSetKey: (key: string) => invoke<"keychain" | "session">("adsb_set_key", { key }),
  adsbNetCentre: (lat: number, lon: number) => invoke<void>("adsb_net_centre", { lat, lon }),
  adsbProximity: (proximity: Proximity) => invoke<void>("adsb_proximity", { proximity }),
  /** Glider traffic from the Open Glider Network, or off (null). */
  ognFeed: (cfg: OgnConfig | null) => invoke<void>("ogn_feed", { cfg }),
  // Weather
  weatherBrief: (lat: number, lon: number) => invoke<import("./weather").Briefing>("weather_brief", { lat, lon }),
  weatherWind: (bbox: [number, number, number, number], level: string, density: number) => invoke<import("./weather").WindGrid>("weather_wind", { bbox, level, density }),
  weatherRadar: () => invoke<import("./weather").RadarFrame[]>("weather_radar"),
  weatherHasKey: () => invoke<boolean>("weather_has_key"),
  weatherSetKey: (key: string) => invoke<"keychain" | "session">("weather_set_key", { key }),
  // Your position, follow-me, antenna trackers
  followOverview: () => invoke<FollowOverview>("follow_overview"),
  /** Read your position from `source`, or stop (null). Reconnects on its own. */
  groundSource: (source: GroundSource | null) => invoke<void>("ground_source", { source }),
  groundPush: (position: { lat: number; lon: number; altMsl?: number | null; accuracy?: number | null; speed?: number | null; course?: number | null }) =>
    invoke<void>("ground_push", { position }),
  /** Switches the vehicle to its follow mode: only through guard(). */
  followStart: (sysid: number, settings: FollowSettings) => invoke<void>("follow_start", { sysid, settings }),
  followStop: () => invoke<void>("follow_stop"),
  followSettings: (settings: FollowSettings) => invoke<void>("follow_settings", { settings }),
  /** Every formation, running or stopped (until dismissed). */
  formationList: () => invoke<FormationStatus[]>("formation_list"),
  /** Switches the wingmen to their follow mode: only from a confirm control. */
  formationStart: (leader: number, wingmen: number[], settings: FormationSettings) => invoke<FormationStatus>("formation_start", { leader, wingmen, settings }),
  /** Stop the formation `leader` leads; no leader stops them all. */
  formationStop: (leader?: number) => invoke<void>("formation_stop", { leader: leader ?? null }),
  formationSettings: (leader: number, settings: FormationSettings) => invoke<void>("formation_settings", { leader, settings }),
  formationRemove: (leader: number, sysid: number) => invoke<void>("formation_remove", { leader, sysid }),
  formationDismiss: (leader: number) => invoke<void>("formation_dismiss", { leader }),
  trackerSetTarget: (sysid: number, target: number | null) => invoke<void>("tracker_set_target", { sysid, target }),
  trackerMode: (sysid: number, mode: "AUTO" | "STOP") => invoke<void>("tracker_mode", { sysid, mode }),
  /** Stops it first (it refuses while armed); it starts in its own start mode, usually AUTO. */
  trackerRestart: (sysid: number) => invoke<void>("tracker_restart", { sysid }),
  trackerSetPosition: (sysid: number, lat: number, lon: number, alt: number) => invoke<void>("tracker_set_position", { sysid, lat, lon, alt }),
  /** Parameters of any fleet vehicle, read over its own link now. Names it doesn't have or didn't answer for are left out. */
  vehicleParams: (sysid: number, names: string[]) => invoke<Record<string, number>>("vehicle_params", { sysid, names }),
  trackerReadParams: (sysid: number, names: string[]) => invoke<Record<string, number>>("tracker_read_params", { sysid, names }),
  trackerSetParam: (sysid: number, name: string, value: number) => invoke<number>("tracker_set_param", { sysid, name, value }),
  trackerTestServo: (sysid: number, axis: "yaw" | "pitch", pwm: number) => invoke<void>("tracker_test_servo", { sysid, axis, pwm }),
  // RTK corrections
  /** Send corrections from `source` to every vehicle, or stop (null). Reconnects on its own. */
  canOpen: (buses: number[]) => invoke<void>("can_open", { buses }),
  canClose: () => invoke<void>("can_close"),
  canState: (since: number) => invoke<CanState>("can_state", { since }),
  canCapture: (on: boolean) => invoke<void>("can_capture", { on }),
  canFocus: (bus: number | null) => invoke<void>("can_focus", { bus }),
  canParams: (bus: number, node: number) => invoke<CanParam[]>("can_params", { bus, node }),
  /** `expect`: the drone the node is on. Node ids repeat between drones. */
  canSetParam: (expect: number | null, bus: number, node: number, name: string, value: CanValue) => invoke<CanParam>("can_set_param", { expect, bus, node, name, value }),
  canSaveParams: (bus: number, node: number, erase: boolean) => invoke<void>("can_save_params", { bus, node, erase }),
  canRestart: (bus: number, node: number) => invoke<void>("can_restart", { bus, node }),
  /** iNav/Betaflight (MSP): flight modes and mode activation ranges. */
  mspModes: () => invoke<MspModeSetup>("msp_modes"),
  mspSetModeRange: (slot: number, range: MspModeRange) => invoke<void>("msp_set_mode_range", { slot, range }),
  /** iNav/Betaflight: save the board's settings to its flash. */
  mspSave: () => invoke<void>("msp_save"),
  mspInavPorts: () => invoke<MspInavPort[]>("msp_inav_ports"),
  /** Write ports, save, and read them all back, on one board. */
  mspApplyInavPorts: (ports: MspInavPort[]) => invoke<MspInavPort[]>("msp_apply_inav_ports", { ports }),
  mspSettings: (names: string[]) => invoke<MspSetting[]>("msp_settings", { names }),
  /** Set settings, save, and read `names` back, on one board. */
  mspApplySettings: (changes: [string, string][], names: string[]) => invoke<MspSetting[]>("msp_apply_settings", { changes, names }),
  mspReceiver: (names: string[]) => invoke<MspRxSetup>("msp_receiver", { names }),
  /** Write receiver changes, save, and read the page back, on one board. */
  mspApplyReceiver: (change: MspRxChange, names: string[]) => invoke<MspRxSetup>("msp_apply_receiver", { change, names }),
  mspTuning: (names: string[]) => invoke<MspTuning>("msp_tuning", { names }),
  /** Switch the active profile (rate: Betaflight's rate profile), save, read the page back. */
  mspSelectProfile: (rate: boolean, index: number, names: string[]) => invoke<MspTuning>("msp_select_profile", { rate, index, names }),
  /** Write into the profiles the page showed (refused if the board switched), save, read back. */
  mspApplyTuning: (changes: [string, string][], names: string[], profiles: MspProfiles) => invoke<MspTuning>("msp_apply_tuning", { changes, names, profiles }),
  mspMotors: () => invoke<MspMotors>("msp_motors"),
  /** Spin motors: percent (0-100) of the way from each stop value to full. Lasts about a second unless sent again. */
  mspMotorTest: (stop: number[], percent: number[]) => invoke<void>("msp_motor_test", { stop, percent }),
  mspMotorStop: (stop: number[]) => invoke<MspMotors>("msp_motor_stop", { stop }),
  mspOsd: (layout: number, names: string[]) => invoke<MspOsd>("msp_osd", { layout, names }),
  /** Move, show or hide items in one layout and set OSD settings, save, read back. */
  mspApplyOsd: (change: MspOsdChange, names: string[]) => invoke<MspOsd>("msp_apply_osd", { change, names }),
  mspBoardInfo: () => invoke<MspBoard>("msp_board_info"),
  /** Restart the board into its ROM bootloader (DFU mode); the link to it ends. */
  mspRebootDfu: () => invoke<void>("msp_reboot_dfu"),
  mspCalibration: () => invoke<MspCalibration>("msp_calibration"),
  /** Take an accelerometer reading (INAV: whichever side is down) or start the compass calibration. */
  mspCalibrate: (sensor: "acc" | "mag") => invoke<MspCalibration>("msp_calibrate", { sensor }),
  mspServos: () => invoke<MspServos>("msp_servos"),
  mspServoOutputs: () => invoke<number[]>("msp_servo_outputs"),
  /** Write servo settings and rules (in the mixer profile the page read), save, read back. */
  mspApplyServos: (change: MspServoChange) => invoke<MspServos>("msp_apply_servos", { change }),
  mspMixer: (names: string[]) => invoke<MspMixer>("msp_mixer", { names }),
  /** Write Frame changes, save, read back. Takes effect after the board restarts. */
  mspApplyMixer: (change: MspMixerChange, names: string[]) => invoke<MspMixer>("msp_apply_mixer", { change, names }),
  /** Pick a node firmware image: [path, file name, bytes], or null when cancelled. */
  canFirmwarePick: () => invoke<[string, string, number] | null>("can_firmware_pick"),
  canFirmware: (bus: number, node: number, path: string) => invoke<void>("can_firmware", { bus, node, path }),
  canFirmwareCancel: () => invoke<void>("can_firmware_cancel"),
  rtkStart: (source: RtkSource | null) => invoke<void>("rtk_start", { source }),
  rtkStatus: () => invoke<RtkStatus>("rtk_status"),
  /** Answer the vehicles' terrain requests from the elevation tiles, or stop. */
  terrainServe: (on: boolean) => invoke<void>("terrain_serve", { on }),
  terrainStatus: () => invoke<import("./terrain").TerrainStatus>("terrain_status"),
  /** Store the caster password in the OS keychain (empty deletes it). */
  rtkSetPassword: (host: string, port: number, username: string, password: string) =>
    invoke<"keychain" | "session">("rtk_set_password", { host, port, username, password }),
  /** Where the caster password is kept: the OS keychain, this session only, or null when none is saved. */
  rtkHasPassword: (host: string, port: number, username: string) => invoke<"keychain" | "session" | null>("rtk_has_password", { host, port, username }),
  rtkSourcetable: (host: string, port: number, username: string, version: "1" | "2") =>
    invoke<Mountpoint[]>("rtk_sourcetable", { host, port, username, version }),
};

/** ADS-B traffic, about twice a second. */
export function subscribeTraffic(onFrame: (f: TrafficFrame) => void) {
  const ch = new Channel<TrafficFrame>();
  ch.onmessage = onFrame;
  return invoke<void>("subscribe_traffic", { channel: ch });
}

export function subscribeTelemetry(onTelemetry: (t: Telemetry) => void) {
  const ch = new Channel<Telemetry>();
  ch.onmessage = onTelemetry;
  return invoke<void>("subscribe_telemetry", { channel: ch });
}

export function subscribeFleet(onFleet: (f: FleetVehicle[]) => void) {
  const ch = new Channel<FleetVehicle[]>();
  ch.onmessage = onFleet;
  return invoke<void>("subscribe_fleet", { channel: ch });
}

/** Demo mode ended because a real vehicle was heard on `url` (the app is now connected there). */
export interface DemoEnded {
  reason: "vehicle";
  url: string;
  error: string | null;
}

export function onDemoEnded(cb: (e: DemoEnded) => void): Promise<UnlistenFn> {
  return listen<DemoEnded>("demo-ended", (e) => cb(e.payload));
}

export function onCoreEvent(cb: (e: CoreEvent) => void): Promise<UnlistenFn> {
  return listen<CoreEvent>("core", (e) => cb(e.payload));
}

/** Start a video source; raw binary messages arrive on `onMessage`. `source`
 *  picks the sender to show when several push to a UDP stream's port. `max`
 *  is the most streams at once (the setting); the core stops the oldest past it.
 *  `audio` starts it with its sound on (see `core.videoAudio`). */
export function videoStart(url: string, onMessage: (buf: ArrayBuffer) => void, source?: string | null, max?: number, audio?: boolean) {
  const ch = new Channel<ArrayBuffer | number[]>();
  // Raw bodies normally arrive as ArrayBuffer; older IPC paths send a number array.
  ch.onmessage = (m) => onMessage(m instanceof ArrayBuffer ? m : new Uint8Array(m).buffer);
  return invoke<number>("video_start", { url, channel: ch, source: source ?? null, max: max ?? null, audio: audio ?? false });
}
