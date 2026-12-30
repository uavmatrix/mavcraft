// Troubleshooting knowledge for the assistant: the problems pilots ask about
// (won't arm, crash, unexpected RTL, vibration, toilet bowling, link loss...)
// with their usual causes, what to look at in MavCraft and in a log, the
// parameters involved and the fix. Written for ArduPilot 4.5-4.7 and PX4
// 1.14-1.16 from their documentation; the assistant must still check the
// vehicle's own parameters and log before blaming one cause.
//
// English only: it is reference text for the model, which answers in the
// user's language.
import { matchScore } from "./knowledge";

export type Autopilot = "ardupilot" | "px4" | "acfly" | "any";

export interface Topic {
  id: string;
  title: string;
  /** Words users and the autopilot use for it. */
  kw: string;
  for: Autopilot[];
  /** Usual causes, most likely first. */
  causes: string[];
  /** What to look at: MavCraft pages, live values, log fields (tools in brackets). */
  check: string[];
  fix: string[];
  params?: string[];
  /** knowledge.ts feature ids for open_page. */
  pages?: string[];
}

export const TOPICS: Topic[] = [
  {
    id: "wont-arm",
    title: "Vehicle won't arm",
    kw: "arm arming refuse denied prearm pre-arm preflight fail can't cannot won't start motors",
    for: ["any"],
    causes: [
      "A pre-arm check fails: the autopilot says which (ArduPilot 'PreArm: ...' every 30 s while disarmed and on each arm attempt; PX4 'Preflight Fail: ...' / 'Arming denied: ...' and its health report).",
      "The flight mode can't be armed in (ArduPilot: AUTO, GUIDED, LOITER, RTL need a position estimate; PX4: Position/Mission need GPS, Hold needs position).",
      "Throttle not low, or the RC isn't calibrated / not received.",
      "Safety switch not pressed (BRD_SAFETY_DEFLT), or a motor interlock / emergency stop switch on (heli: interlock must be off to arm).",
      "Battery below the arming voltage (BATT_ARM_VOLT, BATT_ARM_MAH) or failsafe already active.",
    ],
    check: [
      "vehicle_health: the current reasons (PreArm texts / PX4 checks) and unhealthy sensors.",
      "recent_messages for the drone: the exact PreArm or Arming denied text.",
      "MavCraft: the top bar 'Can't arm' chip and Preflight drawer > Autopilot checks list every reason with the Setup page that fixes it.",
    ],
    fix: [
      "Fix the reason the autopilot names (look up that text with troubleshoot). Arm in a mode that doesn't need a position estimate (ArduPilot Stabilize / Alt hold; PX4 Stabilized or Altitude, not Hold, which holds position) to test motors, if the vehicle supports it (vehicle_modes).",
      "Don't disable arming checks (ARMING_CHECK / ARMING_SKIPCHK, PX4 CBRK_*) to get airborne: they protect the aircraft.",
    ],
    params: ["ARMING_CHECK", "ARMING_SKIPCHK", "BRD_SAFETY_DEFLT", "BATT_ARM_VOLT", "COM_ARM_WO_GPS", "COM_PREARM_MODE"],
    pages: ["drawer.preflight"],
  },
  {
    id: "compass",
    title: "Compass errors (not calibrated, inconsistent, offsets too high, field)",
    kw: "compass mag magnetometer inconsistent offsets calibrate calibration heading yaw 'compasses inconsistent' 'mag field' interference",
    for: ["ardupilot", "px4"],
    causes: [
      "Not calibrated, or calibrated on another frame / near metal.",
      "Compasses inconsistent: one compass mounted with the wrong orientation (COMPASS_ORIENTn), or magnetic interference from power wires, motors, battery, ESCs near the flight controller's internal compass.",
      "Offsets too high (COMPASS_OFSn_* > 600 on ArduPilot): strong fixed interference.",
      "Indoors / near steel (rebar floors, cars): field strength wrong.",
    ],
    check: [
      "Setup > Compass: each compass, orientation, priority, which are used.",
      "Live: heading vs the real nose direction; log MAG.MagX/Y/Z per instance and the report's 'compass' check (field change with throttle = interference).",
    ],
    fix: [
      "Calibrate outside away from metal (Setup > Compass). When an external GPS/compass is fitted and the internal one is the problem, first find which priority slot holds which compass (Setup > Compass shows each device, internal or external, in priority order). COMPASS_USE/USE2/USE3 belong to priority slots 1/2/3, not to a fixed device, so set Use off for the slot holding the internal compass there. Moving a compass last in priority does not stop it being used.",
      "Twist power wires, move the GPS mast up and away from power. Run compassmot (Setup > Sensors > Compass/motor) when the field changes with throttle.",
    ],
    params: ["COMPASS_USE", "COMPASS_ORIENT", "COMPASS_OFS_X", "COMPASS_PRIO1_ID", "CAL_MAG0_ROT", "EKF2_MAG_TYPE"],
    pages: ["setup.compass", "setup.compassmot"],
  },
  {
    id: "accel-gyro",
    title: "Accelerometer / gyro errors (not calibrated, inconsistent, still calibrating)",
    kw: "accel accelerometer gyro inconsistent '3d accel' calibrate level 'gyros not calibrated' 'accels inconsistent' imu ins",
    for: ["ardupilot", "px4"],
    causes: [
      "3D accel calibration never done or done on a different board orientation (AHRS_ORIENTATION).",
      "Gyros calibrate at boot: the vehicle moved while powering up.",
      "Accels/gyros inconsistent: temperature drift (board just powered in the cold), a damaged IMU, or heavy vibration.",
    ],
    check: ["Setup > Accelerometer; the report's 'vibration' check; log IMU.AccX..Z per instance, IMU.T (temperature)."],
    fix: ["Recalibrate (Setup > Accelerometer, all 6 sides), keep still at power-up, let the board warm up; reboot after a calibration. Persistent inconsistency on a still board points to a failing IMU."],
    params: ["INS_ACC_ID", "INS_ACCOFFS_X", "AHRS_ORIENTATION", "INS_GYR_CAL", "SENS_BOARD_ROT"],
    pages: ["setup.accel"],
  },
  {
    id: "gps",
    title: "GPS: no fix, too few satellites, high HDOP, glitch",
    kw: "gps fix 3d satellites sats hdop glitch 'need position estimate' 'gps and ahrs differ' 'bad gps' rtk position jump toilet",
    for: ["any"],
    causes: [
      "Waiting for a fix: cold start takes minutes; indoors or under cover never.",
      "HDOP above GPS_HDOP_GOOD (default 1.4) or fewer than 6 satellites blocks arming in GPS modes.",
      "Interference from video transmitters, USB 3 ports, cameras, SD cards near the GPS antenna (sats drop when the VTX/camera turns on).",
      "Glitch: position jumps (multipath near buildings/trees); EKF rejects GPS and the vehicle may fall back to Land/Alt hold.",
    ],
    check: ["vehicle_health: fix type, satellites, HDOP.", "Log: GPS.NSats, GPS.HDop, GPS.Status, ERR GPS glitch events (read_log 'gps' check)."],
    fix: ["Wait outside with a clear sky, raise the GPS mast, shield or move the VTX/camera, use GNSS with more constellations (GPS_GNSS_MODE). Fly in a non-GPS mode until it's fixed."],
    params: ["GPS_HDOP_GOOD", "GPS_TYPE", "GPS_GNSS_MODE", "GPS1_TYPE", "EK3_SRC1_POSXY"],
    pages: [],
  },
  {
    id: "ekf",
    title: "EKF / AHRS errors and EKF failsafe",
    kw: "ekf ekf3 ekf2 ahrs variance 'ekf failsafe' 'bad ahrs' 'ekf primary changed' 'yaw reset' estimator 'waiting for' innovation 'position estimate' lane",
    for: ["ardupilot", "px4"],
    causes: [
      "The estimate disagrees with a sensor: GPS glitch, compass interference, high vibration (clipping corrupts the accelerometer), barometer disturbed by prop wash or sun.",
      "EKF3 'waiting for GPS config data' / 'not using configured AHRS type': GPS not ready yet.",
      "EKF variance (ERR EKFCHECK 2) triggers the EKF failsafe (FS_EKF_ACTION, default Land) when two of compass/velocity/position variances pass FS_EKF_THRESH.",
      "Lane switch (EKF_PRIMARY): one IMU disagreed with the others.",
    ],
    check: ["read_log: ekf vitals (XKF4 SV/SP/SH/SM; above 1.0 the sensor is rejected) and the 'ekf' check, then log_moment at the failsafe.", "Live: EKF flags and variances in vehicle_health."],
    fix: ["Fix the sensor the largest test ratio points to: SV/SP = GPS or vibration, SH = baro/vibration Z, SM = compass. Don't raise FS_EKF_THRESH to hide it."],
    params: ["FS_EKF_ACTION", "FS_EKF_THRESH", "EK3_ENABLE", "AHRS_EKF_TYPE", "EKF2_GPS_CHECK", "COM_ARM_EKF_POS"],
  },
  {
    id: "vibration",
    title: "High vibration / clipping",
    kw: "vibration vibe vibes clipping clip shake jello 'high vibration' 'vibration compensation' accel noise props balance mount",
    for: ["any"],
    causes: [
      "Unbalanced or damaged props, a bent motor shaft or bell, loose arms or frame.",
      "Flight controller hard-mounted to the frame, or wires pulling on it.",
      "Resonance of the frame near the motor frequency.",
    ],
    check: [
      "read_log: vibe_x/y/z (ArduPilot VIBE in m/s/s: under 15 good, 30 is the warning line, over 60 bad) and clipping counts (any clipping is bad); PX4 accel_vibration_metric over ~4.9 is high.",
      "Is it one axis (Z: props/motor balance; X/Y: frame flex) and does it rise with throttle? log_values VIBE.VibeZ against CTUN.ThO.",
    ],
    fix: [
      "Balance or replace props, check motors spin freely, tighten the frame, soft-mount the flight controller (gel or foam), keep wires loose.",
      "Then set up the harmonic notch from a log (Setup > Tuning > Notch filter) to clean the gyros. ArduPilot 4.x switches to vibration compensation (ERR FAILSAFE_VIBE) when it sees high vibration: it is a warning, not a cure.",
    ],
    params: ["INS_HNTCH_ENABLE", "INS_HNTCH_FREQ", "INS_GYRO_FILTER", "INS_ACCEL_FILTER", "FS_VIBE_ENABLE", "IMU_GYRO_CUTOFF"],
    pages: ["setup.tuningNotch"],
  },
  {
    id: "crash",
    title: "Why did it crash? (crash investigation)",
    kw: "crash crashed fell fall flipped flip dropped 'lost control' 'loss of control' tumble 'fell out of the sky' died 'shut off' disarmed in flight",
    for: ["any"],
    causes: [
      "Mechanical/power: a motor, ESC or prop failed (one motor output pegged at maximum while the others drop: thrust loss, ERR THRUST_LOSS_CHECK), battery sagged or connector came loose, a brownout (board voltage dip, log ends in the air).",
      "Control: bad tune or filters (attitude doesn't follow its target, oscillation growing), high vibration, wrong motor order/direction or frame type (flips on takeoff).",
      "Navigation: GPS glitch or compass interference making it fly away in Loiter/Auto, EKF failsafe.",
      "Pilot / mode: disarmed in the air (switch or throttle-down disarm), flew into an obstacle, mode change to one the pilot didn't expect, failsafe Land/RTL into an obstacle.",
    ],
    check: [
      "read_log (prefer the onboard .bin/.ulg): 'ending' says how the log ended; look at events in the last 15 s, ERR CRASH_CHECK / THRUST_LOSS, the report.",
      "log_moment at a few seconds before the end: attitude vs desired (attitudeTracking), motor outputs (one at max?), battery voltage and current, board Vcc, altitude and sink rate, vibration, mode.",
      "A desired attitude that stays level while the actual one tips = loss of thrust on one side; desired tipping first = the pilot or navigation asked for it.",
    ],
    fix: ["Say what the evidence shows and how sure it is; name the log fields. Don't guess when the log doesn't show it; ask for the onboard log if only a telemetry log is there."],
    pages: ["tools.logs", "tools.review"],
  },
  {
    id: "unexpected-rtl",
    title: "Unexpected RTL, Land or mode change (failsafes)",
    kw: "rtl return land landed itself 'mode change' failsafe 'radio failsafe' 'gcs failsafe' 'battery failsafe' fence 'went home' 'came back' 'started landing' smartrtl",
    for: ["any"],
    causes: [
      "RC failsafe: signal lost or throttle below FS_THR_VALUE (ArduPilot FS_THR_ENABLE; PX4 NAV_RCL_ACT, COM_RC_LOSS_T).",
      "Battery failsafe: voltage under BATT_LOW_VOLT for BATT_LOW_TIMER s (under load sag counts) or capacity under BATT_LOW_MAH -> BATT_FS_LOW_ACT; critical level BATT_FS_CRT_ACT. PX4: COM_LOW_BAT_ACT, BAT_LOW_THR.",
      "GCS failsafe: telemetry lost with FS_GCS_ENABLE on (PX4 NAV_DLL_ACT, COM_DL_LOSS_T).",
      "EKF failsafe (Land), fence breach (FENCE_ACTION), mission end (RTL as last item), terrain failsafe.",
    ],
    check: ["read_log: events show ERR FAILSAFE_RADIO/BATT/GCS/EKFINAV/FENCE and the mode spans; ArduPilot MODE.Rsn gives the reason of each change (log_values MODE Rsn).", "log_params 'FS_' and 'BATT_' for the actions set."],
    fix: ["Explain which failsafe fired and why (from the event and the value that crossed the threshold); suggest fixing the cause (antennas, battery size, thresholds) rather than disabling the failsafe."],
    params: ["FS_THR_ENABLE", "FS_THR_VALUE", "FS_GCS_ENABLE", "BATT_FS_LOW_ACT", "BATT_LOW_VOLT", "BATT_LOW_TIMER", "FENCE_ACTION", "NAV_RCL_ACT", "NAV_DLL_ACT", "COM_LOW_BAT_ACT"],
    pages: ["setup.failsafe"],
  },
  {
    id: "battery",
    title: "Battery: low voltage, sag, short flight time, wrong readings",
    kw: "battery voltage sag low capacity mah current 'flight time' percentage wrong reading 'battery monitor' cells lipo li-ion",
    for: ["any"],
    causes: [
      "Voltage sag under load: old pack, too small C rating, too heavy aircraft (hover throttle high).",
      "Battery monitor not calibrated (BATT_VOLT_MULT, BATT_AMP_PERVLT) so voltage, current and mAh are wrong.",
      "Failsafe thresholds set for another cell count.",
    ],
    check: ["read_log: battery_v min and sag vs current, battery_used, flight time, hover_throttle; Status drawer > Batteries live."],
    fix: ["Calibrate the monitor against a meter (Setup > Battery monitor), set thresholds per cell (Li-ion ~3.0-3.3 V/cell low, LiPo ~3.5 V/cell low under load), use a fresher/larger pack."],
    params: ["BATT_MONITOR", "BATT_VOLT_MULT", "BATT_AMP_PERVLT", "BATT_CAPACITY", "BATT_LOW_VOLT", "BAT1_N_CELLS", "BAT1_V_DIV", "BAT1_A_PER_V"],
    pages: ["setup.battery"],
  },
  {
    id: "power-brownout",
    title: "Brownout / flight controller rebooted or log stops in the air",
    kw: "brownout reboot rebooted reset 'power loss' 'board voltage' vcc 'servo rail' 'log stopped' 'log ends' 'internal error' watchdog",
    for: ["ardupilot", "px4"],
    causes: [
      "Board supply dipped (power module/BEC overloaded by servos, a short, loose connector).",
      "Battery connector came loose or the main lead broke in a crash.",
      "Watchdog / internal error (firmware or hardware fault) - the next log starts with a watchdog message.",
    ],
    check: ["read_log: board_vcc min (ArduPilot POWR.Vcc below ~4.6 V is a problem), 'power' check (while armed, against BRD_VBUS_MIN), 'servoRail' check (POWR.VServo against BRD_VSERVO_MIN), 'ending' (log stops while armed in the air)."],
    fix: ["Power servos from a separate BEC, check connectors and the power module rating; look at the next log's first texts for watchdog reports."],
    params: ["BRD_VBUS_MIN", "BRD_VSERVO_MIN", "BRD_PWM_VOLT_SEL"],
  },
  {
    id: "thrust",
    title: "Thrust loss, underpowered, motor or ESC failure",
    kw: "thrust loss motor failure esc desync 'motor stopped' underpowered overweight 'hover throttle' 'yaw imbalance' 'potential thrust loss' saturation",
    for: ["ardupilot", "px4"],
    causes: [
      "A motor/ESC/prop failing: its output climbs to maximum while the vehicle still tilts that way.",
      "Overweight: hover throttle above ~0.6-0.7 leaves no headroom (MOT_THST_HOVER, CTUN.ThH).",
      "ESC desync at sudden throttle changes; wrong ESC protocol or calibration.",
      "Yaw imbalance: motors tilted or one spinning harder all the time (ArduPilot warns 'Yaw imbalance').",
    ],
    check: ["read_log: outputs (mean per motor, time at maximum), hover_throttle, ERR THRUST_LOSS_CHECK; log_values RCOU.Cn or ESC.RPM around the problem."],
    fix: ["Swap the suspect motor/ESC/prop, check the arm is straight, reduce weight or use bigger props/motors/battery, calibrate ESCs (Setup > Motors > ESCs), Motor test page to check order and direction."],
    params: ["MOT_THST_HOVER", "MOT_SPIN_MIN", "MOT_PWM_TYPE", "MOT_BAT_VOLT_MAX", "SERVO_BLH_AUTO"],
    pages: ["setup.motors", "setup.esc"],
  },
  {
    id: "flips-takeoff",
    title: "Flips over on takeoff",
    kw: "flips flip takeoff 'tips over' 'won't take off' 'motor order' 'motor direction' props reversed 'frame type' yaws",
    for: ["ardupilot", "px4"],
    causes: ["Motor order or spin direction wrong, props on the wrong motors or upside down, wrong frame class/type (FRAME_CLASS/FRAME_TYPE, PX4 airframe), board orientation wrong (AHRS_ORIENTATION)."],
    check: ["Motor test page: each motor in order spins the right one, right direction. Setup > Frame. Live roll/pitch match the vehicle when tilted by hand."],
    fix: ["Fix order/direction (or reverse in the ESC/Servo output setup), fit props by their marking, set the frame, set board orientation and recalibrate accels."],
    params: ["FRAME_CLASS", "FRAME_TYPE", "AHRS_ORIENTATION", "SERVOn_FUNCTION", "SYS_AUTOSTART"],
    pages: ["setup.motors", "setup.frame"],
  },
  {
    id: "toilet-bowl",
    title: "Toilet bowling / circling in Loiter or Position mode, flies away",
    kw: "toilet bowl bowling circling circles spiral flyaway 'fly away' drift loiter position hold wanders",
    for: ["any"],
    causes: ["Compass heading wrong: interference from power wires (changes with throttle), wrong compass orientation, the GPS/compass mounted turned, or poor calibration.", "GPS glitches or a weak fix."],
    check: ["read_log 'compass' check (field change with throttle), heading vs GPS course in a straight line, GPS sats/HDOP; EKF SM (compass test ratio)."],
    fix: ["Recalibrate the compass outdoors, fix orientation, move the GPS/compass away from power, compassmot; switch to Alt hold / Position-less mode and land if it happens."],
    params: ["COMPASS_ORIENT", "COMPASS_USE", "COMPASS_MOTCT"],
    pages: ["setup.compass", "setup.compassmot"],
  },
  {
    id: "altitude",
    title: "Altitude problems: climbs or drops by itself, bad altitude hold",
    kw: "altitude climbs drops 'alt hold' 'altitude hold' baro barometer 'shoots up' sinks 'gains altitude' height rangefinder terrain",
    for: ["any"],
    causes: [
      "Vibration in Z (clipping) - the classic cause of a vehicle shooting up.",
      "Barometer disturbed by prop wash, wind or sunlight (no foam over it).",
      "Hover throttle learned wrong, or the vehicle is at its thrust limit.",
    ],
    check: ["read_log: vibe_z and clipping, ekf_hgt, alt vs desired (log_values CTUN DAlt and Alt), throttle_out at the time."],
    fix: ["Fix vibration first, put open-cell foam over the baro and shield it from light and airflow."],
    params: ["MOT_THST_HOVER", "PSC_ACCZ_P", "EK3_SRC1_POSZ", "EKF2_HGT_REF"],
  },
  {
    id: "tuning",
    title: "Oscillation, wobble, sluggish or poor attitude control (tuning)",
    kw: "tune tuning oscillation oscillates wobble wobbles jitter shaky twitchy sluggish pid gains autotune 'rate controller' filter 'p gain' overshoot quicktune",
    for: ["ardupilot", "px4"],
    causes: ["Default gains on a frame that needs others (big or small props), filters set too high or too low, vibration feeding the D term, a too high or too low hover throttle."],
    check: ["read_log: attitudeTracking (RMS error of desired vs actual roll/pitch; under ~2 deg good), vibration; log_values RATE.R/RDes or PIDR.P/D (ArduPilot), rate_ctrl_status / vehicle_rates_setpoint (PX4)."],
    fix: [
      "Start with Setup > Tuning > Initial tune (from prop size and cells: filters, accel limits), set up the harmonic notch, then AutoTune (ArduPilot AUTOTUNE mode or Quicktune Lua) or PX4's autotune.",
      "Oscillation at high throttle or fast moves: lower the rate P/D; slow wobbles: P too low or I too high. Change in small steps (10-20 %).",
    ],
    params: ["ATC_RAT_RLL_P", "ATC_RAT_RLL_D", "ATC_RAT_PIT_P", "ATC_ANG_RLL_P", "INS_GYRO_FILTER", "MC_ROLLRATE_P", "MC_ROLLRATE_D", "IMU_GYRO_CUTOFF"],
    pages: ["setup.tuning", "setup.tuningInitial", "setup.tuningNotch"],
  },
  {
    id: "rc",
    title: "RC / radio: not calibrated, not found, failsafe, wrong channels",
    kw: "rc radio transmitter receiver 'rc not calibrated' 'rc not found' 'throttle too high' channels sbus crsf elrs 'rc failsafe' sticks reversed mode switch",
    for: ["any"],
    causes: ["Receiver not bound / wrong protocol, RC calibration not done, channel order (RCMAP_*), throttle failsafe value too high for the receiver's failsafe output, mode switch on a channel MavCraft/the autopilot doesn't use."],
    check: ["Setup > Radio: live bars move with the sticks, ranges; vehicle_health rc; log RCIN.Cn and ERR FAILSAFE_RADIO, RSSI."],
    fix: ["Calibrate in Setup > Radio, set the receiver's failsafe to 'no pulses' (or below FS_THR_VALUE), set the flight-mode channel (FLTMODE_CH) in Setup > Flight modes."],
    params: ["RCMAP_THROTTLE", "FS_THR_VALUE", "FLTMODE_CH", "RC_PROTOCOLS", "RSSI_TYPE", "COM_RC_IN_MODE"],
    pages: ["setup.radio", "setup.modes"],
  },
  {
    id: "link",
    title: "Telemetry link drops, high packet loss, can't connect",
    kw: "telemetry link lost connection 'no heartbeat' 'packet loss' 'link lost' disconnect connect connecting 'won't connect' sik radio baud port udp tcp serial 'no vehicle'",
    for: ["any"],
    causes: [
      "Wrong port or baud rate (SERIALn_BAUD on the vehicle vs the connection), SERIALn_PROTOCOL not MAVLink, another program holding the serial port or UDP 14550.",
      "Radio range/antennas, both radios not on the same settings (SiK: NETID, air speed, ECC).",
      "Too much data for the link (stream rates SRn_* / MAVn_* too high for a slow radio).",
      "Network: firewall blocks UDP, the drone sends to another IP, Wi-Fi power saving.",
    ],
    check: ["app_log 'link' / 'serial' / 'udp' lines; vehicle_health link loss % and messages per second; list_vehicles shows each link's state."],
    fix: ["Run Tools > Link Doctor on the port or address: it finds the baud rate and protocol, a busy port, a radio that can't hear the drone, ID clashes and signing. Match baud and protocol (serial_ports), close other ground stations, use Tools > Telemetry radio to read both radios, lower stream rates (Connections drawer > Advanced > Telemetry rates)."],
    params: ["SERIAL1_PROTOCOL", "SERIAL1_BAUD", "SR1_POSITION", "MAV_0_RATE"],
    pages: ["tools.doctor", "tools.radio", "setup.serial", "tools.applog"],
  },
  {
    id: "video",
    title: "Video not showing, freezing or lagging in MavCraft",
    kw: "video camera stream black freeze frozen lag latency delay rtsp udp rtp h264 h265 decoder 'no video' stutter",
    for: ["any"],
    causes: ["Wrong URL/port, the sender pushes to another IP, firewall blocks UDP, a codec the decoder doesn't take, the hardware decoder failing, network loss (keyframes lost)."],
    check: ["app_log 'video' lines (decoder errors, which decoder is used, stream start/stop); the stream's stats overlay (fps, bitrate, loss)."],
    fix: ["Check the URL in the Video drawer, allow MavCraft through the firewall, try the software decoder, lower bitrate/keyframe interval on the sender."],
    pages: ["drawer.video", "tools.applog"],
  },
  {
    id: "logging",
    title: "Logs: no logs, logging failed, how to get logs",
    kw: "log logs logging 'logging failed' 'no sd card' 'no io heartbeat' download 'dataflash' bin ulg tlog 'where are logs' record",
    for: ["any"],
    causes: ["No SD card / SD card full or slow (ArduPilot 'Logging failed' blocks arming), LOG_BACKEND_TYPE 0, logs only while armed (LOG_DISARMED 0 is normal)."],
    check: ["list_logs for what is on this computer; the Logs page > On the vehicle lists the vehicle's own logs."],
    fix: ["Download onboard logs on the Logs page > On the vehicle (not while armed), then ask about them. Replace a slow SD card."],
    params: ["LOG_BACKEND_TYPE", "LOG_DISARMED", "LOG_BITMASK", "SDLOG_MODE", "SDLOG_PROFILE"],
    pages: ["tools.logs"],
  },
  {
    id: "mission",
    title: "Mission won't start, skips or stops",
    kw: "mission auto 'won't start' 'doesn't start' skip waypoint 'stops at' 'mission end' takeoff 'auto mode' upload 'mission failed'",
    for: ["any"],
    causes: ["Copter in AUTO on the ground needs a TAKEOFF item first and throttle raised (or AUTO_OPTIONS to allow arming in AUTO); PX4 needs a takeoff/landing per MIS_TKO_LAND_REQ.", "Mission not uploaded, or a waypoint beyond the fence or too far from home (PX4 MIS_DIST_1WP).", "A DO command waiting (delay, condition)."],
    check: ["plan_context; recent_messages for 'Mission' texts; in a log, events and the mode spans, CMD messages (log_events 'Mission')."],
    fix: ["Add a takeoff item, write the mission (Plan > Write), start with the Start mission button."],
    params: ["AUTO_OPTIONS", "MIS_TKO_LAND_REQ", "MIS_DIST_1WP", "WP_RADIUS"],
    pages: ["view.plan"],
  },
  {
    id: "plane",
    title: "Plane problems: stalls, won't hold altitude/speed, airspeed sensor, takeoff",
    kw: "plane stall airspeed arspd pitot 'airspeed sensor' tecs 'loses altitude' 'won't climb' 'hand launch' takeoff fbwa cruise vtol quadplane transition",
    for: ["ardupilot", "px4"],
    causes: ["Airspeed sensor not calibrated / blocked / bad (ARSPD_* errors, ratio), CG too far back, trim, TECS limits (pitch, climb rate) above what the plane can do, QuadPlane transition too slow (Q_ASSIST_SPEED)."],
    check: ["read_log: airspeed vs groundspeed, pitch, throttle_out; log_values TECS.h/hdem, CTUN.NavPitch/Pitch."],
    fix: ["Calibrate airspeed (preflight cal on the ground, then ARSPD_AUTOCAL in flight), AUTOTUNE mode for roll/pitch, set TECS limits to what the plane does, trim in FBWA."],
    params: ["ARSPD_TYPE", "ARSPD_RATIO", "ARSPD_USE", "TECS_CLMB_MAX", "THR_MAX", "Q_ASSIST_SPEED", "TRIM_THROTTLE", "AIRSPEED_CRUISE"],
    pages: ["setup.airspeed", "setup.tuning"],
  },
  {
    id: "acfly",
    title: "ACFLY flight controllers",
    kw: "acfly acfly's 'says px4' params sf_ mfunc bat_ modes",
    for: ["acfly"],
    causes: ["ACFLY reports PX4 in its heartbeat but has its own parameters (Sf_*, MFunc_*, Bat_*) and position sub modes; PX4 or ArduPilot parameter names don't exist on it."],
    check: ["vehicle_modes, find_params with ACFLY names, MavCraft's ACFLY Setup pages."],
    fix: ["Use MavCraft's ACFLY Setup pages; ACFLY accepts any written value, so MavCraft checks writes for it."],
  },
];

/** Topics that best match a question, best first. */
export function searchTopics(query: string, autopilot: Autopilot | null, limit = 3): Topic[] {
  // "PreArm: <reason>": the reason says what it is about, not the prefix.
  const q = query.replace(/^\s*(PreArm|Arm|Preflight Fail|Arming denied)\s*:\s*(?=\S)/i, "");
  return TOPICS.filter((t) => !autopilot || t.for.includes("any") || t.for.includes(autopilot) || autopilot === "any")
    // Title and keywords first; the causes only break ties.
    .map((t) => ({ t, s: matchScore(q, t.title, `${t.kw} ${(t.params ?? []).join(" ")}`) + 0.25 * matchScore(q, "", t.causes.join(" ")) }))
    .filter((x) => x.s > 0)
    .sort((a, b) => b.s - a.s)
    .slice(0, limit)
    .map((x) => x.t);
}
