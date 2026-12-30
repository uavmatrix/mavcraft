// What the assistant knows about MavCraft itself: every page, drawer and
// feature, where it is and how it is used. find_settings searches this
// together with the settings index, so "how do I ..." questions get the real
// path and a button that opens the page (open_page). Written in English; the
// model answers in the user's language.
//
// knowledge.test.ts fails when a Setup page, Tools page or drawer has no
// entry here, so a new page can't be missed.
import type { DrawerId, View } from "../store";
import type { SetupPage } from "../setupPages";
import type { ToolsPage } from "../tools";

/** Where a button on an answer takes the user. */
export type Target =
  | { view: "setup"; page?: SetupPage }
  | { view: "tools"; page?: ToolsPage }
  | { view: Exclude<View, "setup" | "tools"> }
  | { drawer: DrawerId };

export interface Feature {
  id: string;
  title: string;
  /** How to get there, as the user sees it. */
  where: string;
  /** What it does and how to use it: the steps the assistant may repeat. */
  how: string;
  /** Extra search words (synonyms, other GCS names). */
  kw?: string;
  /** The page or drawer open_page opens. */
  open?: Target;
  /** Only for these firmwares (else for all). */
  fw?: ("ardupilot" | "px4" | "acfly")[];
}

const setup = (page: SetupPage): Target => ({ view: "setup", page });
const tools = (page: ToolsPage): Target => ({ view: "tools", page });
const drawer = (d: DrawerId): Target => ({ drawer: d });

export const FEATURES: Feature[] = [
  // ------------------------------------------------------------ views
  { id: "view.fly", title: "Fly view", where: "Fly in the left sidebar", open: { view: "fly" }, how: "The map with the vehicles, the HUD and video panel, gadgets, the Fleet card and the flight controls. Right-click the map for Fly to here, Take off, Orbit here, Point camera here and more.", kw: "map hud main screen" },
  { id: "view.plan", title: "Plan view (missions)", where: "Plan in the left sidebar", open: { view: "plan" }, how: "Build missions: click the map to add waypoints, drag them, edit rows in the mission list, add survey grids, corridors and structure scans, landing patterns, geofences and rally points. Read loads the vehicle's mission, Write uploads yours, and the eraser removes the plan the vehicle holds (disarmed only). Mission stats (time, distance, battery) and the airspace check chip sit in the toolbar.", kw: "mission waypoint waypoints route upload write read download erase clear plan flight path" },
  { id: "view.params", title: "Parameters", where: "Params in the left sidebar", open: { view: "params" }, how: "Every parameter with its documentation. Search by name or words, edit values (they turn orange as unsaved edits), then press Write. Load/save .param files and compare with a file.", kw: "parameters param full list write save load compare file" },
  { id: "view.setup", title: "Setup", where: "Setup in the left sidebar", open: { view: "setup" }, how: "Vehicle setup pages grouped as Vehicle (frame, flight modes), Sensors, Radio (radio, joystick), Motors, Safety (failsafe, arming), Optional hardware and Tuning. A first-run setup wizard can walk through them.", kw: "configure configuration wizard" },
  { id: "view.tools", title: "Tools", where: "Tools in the left sidebar", open: { view: "tools" }, how: "Files (MAVFTP), Logs, Log review, Scripts, Firmware, Telemetry radio, Inspector, Shell, Vehicle tools and App log.", kw: "utilities" },

  // ------------------------------------------------------------ setup pages
  { id: "setup.frame", title: "Frame / airframe", where: "Setup › Vehicle › Frame", open: setup("frame"), how: "Pick the frame class and type (ArduPilot) or the airframe (PX4) and the board orientation. A reboot applies it.", kw: "frame airframe quad hexa x plus orientation" },
  { id: "setup.modes", title: "Flight modes (mode switch)", where: "Setup › Vehicle › Flight modes", open: setup("modes"), how: "Choose the RC channel of the mode switch and the flight mode for each switch position. On ACFLY: the mode for each of the six switch positions after arming (MFunc_Bt1AF1..6). The current position is highlighted live.", kw: "flight mode switch channel position fltmode rc transmitter assign" },
  { id: "setup.accel", title: "Accelerometer calibration", where: "Setup › Sensors › Accelerometer", open: setup("accel"), how: "Six-position calibration and level horizon. Follow the pictures, press Next for each position. Cancel at any time.", kw: "accel calibrate level imu" },
  { id: "setup.compass", title: "Compass calibration and priority", where: "Setup › Sensors › Compass", open: setup("compass"), how: "Onboard compass calibration (rotate the vehicle until the bars fill), compass priority order (drag to reorder, Use/Remove), orientation.", kw: "compass mag magnetometer calibrate priority order" },
  { id: "setup.compassmot", title: "Compass/motor interference", where: "Setup › Sensors › Compass/motor", open: setup("compassmot"), how: "Measures compass interference against throttle or current (compassmot). Props off.", fw: ["ardupilot"] },
  { id: "setup.radio", title: "Radio calibration", where: "Setup › Radio › Radio", open: setup("radio"), how: "Live RC channel bars and calibration: press Calibrate, move all sticks and switches to their ends, centre, then Done.", kw: "rc transmitter calibrate channels sticks receiver" },
  {
    id: "setup.joystick",
    title: "Joystick / gamepad (axes and button actions)",
    where: "Setup › Radio › Joystick",
    open: setup("joystick"),
    how:
      "Fly with a joystick, gamepad, flight stick or USB RC transmitter plugged into this computer. 1) Choose the device at the top (settings are saved per device). 2) Axes: map each axis to a channel, reverse, expo, deadzone. 3) Buttons: press each button once so its row shows up, then pick its Action: Mode (then pick the flight mode from this vehicle's list), Arm, Disarm, Return to launch, Land, Start mission, Relay / Relay toggle / Relay cycle, Servo / Servo while held / Servo cycle, Take photo, Gimbal mode / centre / straight down / retract, Start/stop video, Zoom in/out, Stop joystick. 'Hold' sets how long the button must be held (arm and disarm need 1 s by default). Hat and axis directions can be bound with 'Bind hat or axis direction'. 4) Output: Auto, RC override (ArduPilot) or MANUAL_CONTROL (PX4, ArduSub); a mode to switch to if the joystick is unplugged. 5) Press Start sending: buttons act only while sending. Throttle must be low/centred to start; an armed vehicle needs slide-to-confirm. On ArduPilot MAV_GCS_SYSID / SYSID_MYGCS must be 255; on PX4 COM_RC_IN_MODE must allow joystick input (the page offers a fix).",
    kw: "joystick gamepad controller xbox playstation ps4 ps5 flight stick hotas throttle button buttons map mapping bind assign action trigger mode switch rc override manual control usb transmitter",
  },
  { id: "fly.vjoy", title: "On-screen joystick", where: "Fly view: right-click the map › Show on-screen joystick (or Setup › Radio › Joystick, listed as a device)", open: setup("joystick"), how: "Two touch/mouse sticks over the Fly view. Right-click it for stick mode 1-4, throttle centred or low, size, opacity and Configure (opens its Joystick page, where its buttons can get actions too).", kw: "virtual joystick touch sticks on-screen tablet" },
  { id: "setup.motors", title: "Motor test", where: "Setup › Motors › Motor test", open: setup("motors"), how: "Spin each motor (props off) at a set throttle and time, in order or one by one, to check order and direction.", kw: "motor test spin order direction" },
  { id: "setup.esc", title: "ESCs", where: "Setup › Motors › ESCs", open: setup("esc"), how: "ESC protocol (PWM, OneShot, DShot), output range, spin levels and ESC calibration. On a QuadPlane: the lift motors' Q_M_ settings and Q_ESC_CAL steps.", kw: "esc dshot calibrate q_m_pwm_type spin" },
  { id: "setup.vtol", title: "VTOL (QuadPlane)", where: "Setup › VTOL › VTOL", open: setup("vtol"), how: "Turn on VTOL lift motors on a plane (Q_ENABLE, then reboot).", fw: ["ardupilot"], kw: "quadplane vtol q_enable vertical takeoff tiltrotor tailsitter" },
  { id: "setup.loopRate", title: "Loop rate", where: "Setup › VTOL › Loop rate", open: setup("loopRate"), how: "SCHED_LOOP_RATE for a QuadPlane: at least 100 Hz to arm, 300 Hz default.", fw: ["ardupilot"], kw: "sched_loop_rate loop rate hz quadplane" },
  { id: "setup.firstHover", title: "First hover", where: "Setup › VTOL › First hover", open: setup("firstHover"), how: "First-flight values (Q_A_THR_MIX_MAN 0.1, Q_M_THST_HOVER 0.25) and the first hover checklist in QSTABILIZE.", fw: ["ardupilot"], kw: "first flight hover quadplane qstabilize thst_hover" },
  { id: "setup.quicktune", title: "VTOL Quicktune", where: "Setup › VTOL › VTOL Quicktune", open: setup("quicktune"), how: "Turn on the built-in VTOL Quicktune (QWIK_*), pick its RC switch (RCx_OPTION 181) and the tuning flight steps.", fw: ["ardupilot"], kw: "quicktune qwik tune vtol pid" },
  { id: "setup.surfaces", title: "Control surfaces", where: "Setup › Motors › Control surfaces", open: setup("surfaces"), how: "Check a plane on the bench, propellers removed: in FBWA the surfaces work against a tilt of the airframe, the sticks read the right way (RCn_REVERSED), then trims and travel in MANUAL, and tilt rotor ends. Reverse a surface with SERVOn_REVERSED.", fw: ["ardupilot"], kw: "control surface aileron elevator rudder elevon v-tail vtail reversed wrong way direction trim servo tilt rotor" },
  { id: "setup.planeAutotune", title: "Plane autotune", where: "Setup › Tuning › Plane autotune", open: setup("planeAutotune"), how: "Set AUTOTUNE_LEVEL and AUTOTUNE_AXES, give AUTOTUNE a mode switch position or an RC switch (RCx_OPTION 107), and follow the tuning flight steps.", fw: ["ardupilot"], kw: "autotune plane fixed wing tune pid roll pitch level" },
  { id: "setup.rtl", title: "Return altitude", where: "Setup › Safety › Return altitude", open: setup("rtl"), how: "Plane RTL altitude (RTL_ALTITUDE, or ALT_HOLD_RTL in cm on older firmware) and the QuadPlane Q_RTL_MODE / Q_RTL_ALT.", fw: ["ardupilot"], kw: "rtl return altitude home q_rtl_mode" },
  { id: "setup.failsafe", title: "Failsafe", where: "Setup › Safety › Failsafe", open: setup("failsafe"), how: "What the vehicle does on RC loss, telemetry loss, low battery and EKF failure. On ACFLY: RC-loss action (hover or return home), return speed and climb height, battery voltages for warning/return/land, and the fence.", kw: "failsafe rc loss battery low return rtl gcs telemetry fence" },
  { id: "setup.arming", title: "Arming checks", where: "Setup › Safety › Arming", open: setup("arming"), how: "Which pre-arm checks run, disarm delay, max angle and speeds. On ACFLY: the MFunc_Configs arming rules as switches.", kw: "arming prearm checks disarm delay" },
  { id: "setup.rtk", title: "RTK corrections", where: "Setup › Optional hardware › RTK corrections", open: setup("rtk"), how: "Send RTK corrections to the vehicle from an NTRIP caster (host, port, mountpoint, user, password kept in the keychain) or a serial u-blox base with survey-in.", kw: "rtk ntrip rtcm base gnss" },
  { id: "setup.tracker", title: "Antenna tracker", where: "Setup › Optional hardware › Antenna tracker (also the tracker row under Ground in the fleet list)", open: setup("tracker"), how: "An ArduPilot AntennaTracker on any link is found by its heartbeat. The page shows where it points, the drone it follows (SYSID_TARGET), Track (AUTO) / Stop, Place at my position, and sets up pan and tilt: servo output, min/max/trim PWM, reverse, yaw range, pitch limits, sweep time, gains, and a confirmed test move. With no tracker it explains how to connect one.", kw: "antenna tracker pan tilt servo directional" },
  { id: "setup.serial", title: "Serial ports", where: "Setup › Optional hardware › Serial ports", open: setup("serial"), how: "Each SERIALn port's protocol, baud and options with the board's connector names; shows which port carries this link.", fw: ["ardupilot"] },
  { id: "setup.battery", title: "Battery monitor", where: "Setup › Optional hardware › Battery monitor", open: setup("battery"), how: "Monitor type, capacity, voltage and current calibration from a measured value." },
  { id: "setup.servos", title: "Servo outputs", where: "Setup › Optional hardware › Servo outputs", open: setup("servos"), how: "Function, min/trim/max and reverse for every output, with live PWM. On a plane: a warning when one motor is on two outputs, safe 1400-1600 travel for the first power-up, tilt rotor / tailsitter / bicopter settings." },
  { id: "setup.airspeed", title: "Airspeed sensor", where: "Setup › Optional hardware › Airspeed", open: setup("airspeed"), how: "Sensor type and calibration." },
  { id: "setup.rangefinder", title: "Rangefinder", where: "Setup › Optional hardware › Rangefinder", open: setup("rangefinder"), how: "Rangefinder type, orientation and limits with a live reading." },
  { id: "setup.flow", title: "Optical flow", where: "Setup › Optional hardware › Optical flow", open: setup("flow"), how: "Optical flow sensor setup and calibration." },
  { id: "setup.gimbal", title: "Gimbal", where: "Setup › Optional hardware › Gimbal", open: setup("gimbal"), how: "Mount type, angle limits and RC channels for the gimbal." },
  { id: "setup.parachute", title: "Parachute", where: "Setup › Optional hardware › Parachute", open: setup("parachute"), how: "ArduPilot CHUTE_*: on/off, servo or relay release output, rest/release PWM, minimum altitude, delay, critical sink rate, options, RC switch and a disarmed ground test. PX4: the Parachute output and flight termination triggers. In flight, the Flight controls Parachute button releases it behind a slide." },
  { id: "setup.sub", title: "Sub (ArduSub)", where: "Setup › Optional hardware › Sub", open: setup("sub"), how: "Lights, gain, camera tilt and leak detector setup for ArduSub." },
  { id: "setup.transponder", title: "ADS-B transponder", where: "Setup › Optional hardware › ADS-B transponder", open: setup("transponder"), how: "Transponder setup (ICAO, callsign, squawk). The top bar shows a squawk chip while it runs." },
  { id: "setup.remoteid", title: "Remote ID", where: "Setup › Optional hardware › Remote ID", open: setup("remoteid"), how: "Operator ID, serial numbers and operator location source for Remote ID broadcast; the top bar shows a RID chip." },
  { id: "setup.wifi", title: "WiFi module", where: "Setup › Optional hardware › WiFi module (only when one is found)", open: setup("wifi"), how: "ESP8266/ESP32 WiFi telemetry modules (MavESP8266): network name, password, channel, serial baud, or join an existing WiFi with a fixed address; Save restarts the module and the link through it drops. DroneBridge for ESP32 is shown, set up in its own web page." },
  { id: "setup.osd", title: "OSD layout", where: "Setup › Optional hardware › OSD", open: setup("osd"), how: "Drag OSD items onto up to four screens for FPV goggles." },
  { id: "setup.can", title: "DroneCAN", where: "Setup › Optional hardware › DroneCAN", open: setup("can"), how: "List DroneCAN nodes, edit their parameters and update their firmware through CAN forwarding." },
  { id: "setup.heliSwash", title: "Helicopter swashplate", where: "Setup › Helicopter › Swashplate", open: setup("heliSwash"), how: "Traditional heli swashplate type, servos and collective range.", fw: ["ardupilot"] },
  { id: "setup.heliRotor", title: "Helicopter rotor speed", where: "Setup › Helicopter › Rotor speed", open: setup("heliRotor"), how: "Rotor speed control (RSC) mode, ramp and governor.", fw: ["ardupilot"] },
  { id: "setup.heliTail", title: "Helicopter tail rotor", where: "Setup › Helicopter › Tail rotor", open: setup("heliTail"), how: "Tail type (servo, DDFP) and gyro settings.", fw: ["ardupilot"] },
  { id: "setup.tuningInitial", title: "Initial tune calculator", where: "Setup › Tuning › Initial tune", open: setup("tuningInitial"), how: "Enter prop size and battery cells; it computes filters, accel limits, expo and battery settings to stage." },
  { id: "setup.tuning", title: "Basic tuning", where: "Setup › Tuning › Basic tuning", open: setup("tuning"), how: "Responsiveness, rate PIDs and filters with sliders." },
  { id: "setup.tuningExt", title: "Extended tuning", where: "Setup › Tuning › Extended tuning", open: setup("tuningExt"), how: "Every PID gain per axis." },
  { id: "setup.tuningGraph", title: "Live tuning graph", where: "Setup › Tuning › Tuning graph", open: setup("tuningGraph"), how: "Live target vs actual rates and attitudes while you tune." },
  { id: "setup.tuningNotch", title: "Harmonic notch from a log", where: "Setup › Tuning › Notch filter", open: setup("tuningNotch"), how: "Open a .bin log, see the FFT and set the harmonic notch filter from it.", fw: ["ardupilot"] },

  // ------------------------------------------------------------ tools pages
  { id: "tools.files", title: "Files (MAVFTP)", where: "Tools › Files", open: tools("files"), how: "Browse the vehicle's SD card, upload, download, delete." },
  { id: "tools.logs", title: "Logs", where: "Tools › Logs (also the Logs drawer on the left rail)", open: tools("logs"), how: "Recorded telemetry logs (.tlog) and downloaded onboard logs (.bin/.ulg) as a table or cards; download from the vehicle under On the vehicle; recording Always / Only when armed / Off and auto-delete after N days." },
  { id: "tools.review", title: "Log review", where: "Tools › Logs › open a log", open: tools("logs"), how: "Graphs of any log message, a flight report, KML/GPX export, geotag photos, and .tlog replay." },
  { id: "tools.scripts", title: "Lua scripts", where: "Tools › Scripts", open: tools("scripts"), how: "Upload, edit and restart ArduPilot Lua scripts and applets.", fw: ["ardupilot"] },
  { id: "tools.firmware", title: "Firmware install", where: "Tools › Firmware", open: tools("firmware"), how: "Install ArduPilot or PX4 over USB, including DFU mode for blank boards and bootloader updates.", kw: "firmware update upgrade flash install flight controller autopilot board version" },
  { id: "tools.doctor", title: "Link Doctor", where: "Tools › Link Doctor", open: tools("doctor"), how: "Checks a serial port, UDP port or TCP address and says why it doesn't connect: missing/busy port or driver, wrong baud (it scans all), MSP/GPS/CRSF instead of MAVLink, no heartbeat, a SiK radio that can't hear the drone, two vehicles on one system ID, signing key, firewall; offers Connect with the settings that work." },
  { id: "tools.radio", title: "Telemetry radio (SiK)", where: "Tools › Telemetry radio", open: tools("radio"), how: "Read and write SiK radio settings (NetID, air speed, power) on both ends with rollback, and update radio firmware." },
  { id: "tools.inspector", title: "MAVLink inspector", where: "Tools › Inspector", open: tools("inspector"), how: "Every MAVLink message and field, rates, grouped per sender; Show GCS for messages this app sends." },
  { id: "tools.shell", title: "MAVLink shell", where: "Tools › Shell", open: tools("shell"), how: "Vehicle console (nsh on PX4) or serial passthrough over MAVLink." },
  { id: "tools.vehicle", title: "Vehicle tools", where: "Tools › Vehicle", open: tools("vehicle"), how: "Reboot, reboot to bootloader, safety switch, sensor grid, chip ids, barometer/QNH, u-center TCP bridge, CoT to TAK, remote DataFlash log, anonymise logs." },
  { id: "tools.logbook", title: "Logbook", where: "Tools › Logbook", open: tools("logbook"), how: "Flight logbook filled from every take-off and landing, per drone and per pilot, with day/night, site and linked telemetry log; parts with service intervals (hours, flights, days) and maintenance records; pilot logbook PDF, technical log PDF and CSV exports.", kw: "logbook flight log pilot hours maintenance service due parts motors props records easa part 107 technical log export" },
  { id: "tools.applog", title: "App log", where: "Tools › App log", open: tools("applog"), how: "MavCraft's own log with filters and export, for troubleshooting; Detailed logging and a diagnostics bundle." },

  // ------------------------------------------------------------ drawers
  { id: "drawer.link", title: "Connections", where: "The connection chip / plug button in the top bar", open: drawer("link"), how: "Add links (UDP, TCP, serial/USB, UAVcast direct link by connect ID), rename them, save fleets, reconnect last links on start. Advanced holds the ground station's system ID, MAVLink forwarding, the telemetry rates asked for and MAVLink signing.", kw: "connect connection link udp tcp serial usb com port baud add drone fleet telemetry stream rates signing sign key system id forward" },
  { id: "drawer.sim", title: "Simulator", where: "The Simulator button in the top bar and on the start screen while nothing is connected (while simulators run, the simulator badge in the top bar)", open: drawer("sim"), how: "Start ArduPilot SITL vehicles (copter, plane, rover, ...) at a home pin, several at once; Plan › Fly in simulator.", kw: "sitl simulation simulate test" },
  { id: "drawer.vehicle", title: "Vehicle drawer (actions and modes)", where: "Right rail › Vehicle", open: drawer("vehicle"), how: "Arm/disarm, take off (default height), flight mode buttons, Return, Land, change speed, abort landing, sensor health.", kw: "arm disarm takeoff mode change mode buttons rtl land" },
  { id: "drawer.outputs", title: "Outputs (servo/relay)", where: "Right rail › Outputs", open: drawer("outputs"), how: "Set servos, toggle relays and aux functions from the GCS.", kw: "servo relay aux switch output gripper" },
  { id: "drawer.preflight", title: "Preflight checklist", where: "Right rail › Preflight", open: drawer("preflight"), how: "Automatic and manual checks before arming, with a warning on arm if incomplete.", kw: "checklist preflight" },
  { id: "drawer.safety", title: "Safety drawer", where: "Right rail › Safety", open: drawer("safety"), how: "Quick failsafe, geofence and return settings for the active vehicle.", kw: "safety geofence failsafe" },
  { id: "drawer.alerts", title: "Messages and alerts", where: "Right rail › Messages and alerts", open: drawer("alerts"), how: "Voice and beep alerts, battery/link thresholds, pop-up settings, silenced messages, and user warning rules (custom value conditions that speak or beep).", kw: "voice speech warning alert alarm messages popups" },
  { id: "drawer.video", title: "Video", where: "Right rail › Video", open: drawer("video"), how: "Video sources (RTSP, RTP/UDP, MPEG-TS, USB capture), up to 3 streams, recording, decoding, HUD overlay, HUD output streaming.", kw: "video camera stream rtsp record" },
  { id: "drawer.map", title: "Map", where: "Right rail › Map", open: drawer("map"), how: "Map provider, dark map, offline maps, airspace and airports, labels above vehicles, heading lines, 3D view, telemetry strip, ADS-B traffic.", kw: "map satellite offline cache airspace 3d labels" },
  { id: "drawer.status", title: "Status", where: "Right rail › Status", open: drawer("status"), how: "Every live value (Mission Planner Status tab) and the Batteries tab; right-click a value to add it as a gadget.", kw: "status values battery" },
  { id: "drawer.share", title: "Share", where: "Right rail › Share", open: drawer("share"), how: "A read-only link others can open in a browser to watch the flight.", kw: "share link watch" },
  { id: "drawer.assistant", title: "AI assistant", where: "Right rail › Assistant", open: drawer("assistant"), how: "This assistant. It can read flight logs on this computer, the vehicle's health and MavCraft's own log to explain crashes, failsafes, arming problems and vibration. Its Settings tab (top of the drawer) holds on/off, provider, model, API key and what it may read." },
  { id: "drawer.logs", title: "Logs drawer", where: "Left rail › Logs", open: drawer("logs"), how: "Telemetry recording settings and quick access to logs." },
  { id: "drawer.app", title: "App settings", where: "Left rail › App", open: drawer("app"), how: "Theme, language, units, interface size, updates, plugins and other app-wide settings.", kw: "settings preferences units language theme update" },
  { id: "drawer.help", title: "Help", where: "Left rail › Help", open: drawer("help"), how: "Documentation links, keyboard shortcuts, diagnostics." },

  // ------------------------------------------------------------ Fly features
  { id: "fly.gadgets", title: "Gadgets (gauges and readouts)", where: "Fly view › Gadget button in the toolbar, or right-click a value in Status", open: { view: "fly" }, how: "Add a dial, readout, bar, sparkline or buttons gadget for any MavCraft value or any MAVLink field the vehicle sends (search e.g. servo3). Drag to move, right-click for Edit, style, lock, duplicate, open in its own window. Gadgets can be arranged on a gadget board and saved as cockpits.", kw: "gauge dial readout widget quick values custom display add value" },
  { id: "fly.actionButtons", title: "Control panel buttons gadget", where: "Fly view › Gadget › Control panel", open: { view: "fly" }, how: "A gadget with your own buttons: mode changes, relays, servos (e.g. a payload drop on servo 10 with a toggle back to reload), commands, sequences, with confirm (click, hold, slide) and 'off when' rules. Add one: Fly view toolbar › Gadget › Control panel, then right-click it › Add button and pick the action. The assistant can prepare a button (propose_button) for the user to add with one click. Servo and relay buttons work on ArduPilot only. To do it at a place in a mission instead, use a DO_SET_SERVO row after that waypoint in Plan.", kw: "custom buttons panel action button mode button control panel drop load payload release servo relay gripper channel" },
  { id: "fly.flightControls", title: "Flight controls gadget", where: "Fly view, upper right", open: { view: "fly" }, how: "Pause/Continue, Change altitude, Change speed, Loiter radius and other in-flight buttons with live values.", kw: "pause continue change altitude speed" },
  { id: "fly.mapMenu", title: "Map right-click menu", where: "Fly view: right-click the map", open: { view: "fly" }, how: "Fly to here, Fly to here at altitude, Fly to coordinates, Take off, Orbit here (PX4 and planes; not on ArduPilot copters, whose Circle mode takes climb and descent from the throttle stick), Point camera here, Take picture, gimbal, Set home, measure distance.", kw: "fly to guided goto orbit circle roi point camera right click" },
  { id: "fly.hud", title: "HUD and video panel", where: "Fly view, top left panel", open: { view: "fly" }, how: "Double-click to swap with the map; right-click › Edit HUD layout to move/resize HUD elements; pop it out into its own window.", kw: "hud artificial horizon attitude layout swap" },
  { id: "fly.fleet", title: "Fleet card and formation", where: "Fly view › Fleet card", open: { view: "fly" }, how: "All connected vehicles; click one to make it active. Formation flight with leader and wingmen; send one plan to several vehicles from Plan.", kw: "swarm fleet multiple drones formation" },
  { id: "fly.palette", title: "Command palette", where: "Ctrl+K (Cmd+K on macOS)", how: "Search and jump to any page, setting, command or parameter.", kw: "search shortcut ctrl k" },

  // ------------------------------------------------------------ Plan features
  { id: "plan.waypoints", title: "Add waypoints", where: "Plan view: click the map", open: { view: "plan" }, how: "Each click adds a waypoint at the default height (Map drawer › Planning). Drag to move, select rows to edit command and height, drag rows to reorder. Write sends the mission to the vehicle.", kw: "waypoint add mission click" },
  { id: "plan.survey", title: "Survey grid / corridor / structure scan", where: "Plan view › Survey in the toolbar", open: { view: "plan" }, how: "Draw or import an area, choose camera, height or GSD, overlaps and angle; Insert puts the survey rows into the mission and they stay editable (Update).", kw: "survey grid mapping photogrammetry area field polygon corridor structure scan camera overlap gsd" },
  { id: "plan.landing", title: "Landing pattern (plane/VTOL)", where: "Plan view › Landing", open: { view: "plan" }, how: "Approach, glide slope and landing point for planes and VTOL." },
  { id: "plan.delivery", title: "Package delivery (gripper, winch, servo, payload place)", where: "Plan view › Delivery", open: { view: "plan" }, how: "ArduPilot copters: drop a delivery point; MavCraft writes the rows to fly there, come down (payload place to the ground, or hover at a drop height), release with the gripper (DO_GRIPPER), the winch (DO_WINCH lowers and winds back in) or a free servo output (DO_SET_SERVO), wait, climb, then carry on or return. Checks GRIP_*, WINCH_* and the output functions. In flight the Package delivery gadget (Fly view › Gadget), or the Delivery button in Flight controls, has Release (hold), Close, winch Lower/Stop/Wind in with live line length, and Abort drop.", kw: "delivery drop package parcel gripper winch release hook payload place cargo" },
  { id: "plan.geofence", title: "Geofence and rally points", where: "Plan view › Fence / Rally layer", open: { view: "plan" }, how: "Draw inclusion/exclusion polygons and circles and rally points, then write them to the vehicle.", kw: "fence geofence rally" },
  { id: "plan.import", title: "Import KML/SHP/.plan/.mission", where: "Plan view › Import", open: { view: "plan" }, how: "Import KML/KMZ, shapefiles, QGC .plan, .waypoints and Mission Planner .mission as missions, survey areas or fences." },
  { id: "plan.library", title: "Mission library (saved missions per site)", where: "Plan view › Library", open: { view: "plan" }, how: "Save the plan by name under a site (logbook sites offered, the one it lies in picked), then search, open, rename, move or delete saved missions, nearest first. Stored as QGC .plan files in the Missions folder beside Logs in Documents, one folder per site.", kw: "library saved missions site favourite reuse open save name folder" },
  { id: "plan.stats", title: "Mission stats", where: "Plan view toolbar (time · distance · battery)", open: { view: "plan" }, how: "Flight time by phase, distance, battery left at landing, photos, height over ground." },
  { id: "plan.airspace", title: "Airspace check", where: "Plan view toolbar chip", open: { view: "plan" }, how: "Checks the mission against airspace and airport rings shown on the map." },
  { id: "plan.offline", title: "Cache this mission (offline maps)", where: "Plan view › Cache this mission", open: { view: "plan" }, how: "Downloads map and terrain tiles around the mission for flying without internet." },
];

const norm = (s: string) =>
  s
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^\p{L}\p{N}\s]/gu, " ");

/** Word stems that differ only by plural or verb ending match each other. */
const stem = (w: string) => w.replace(/(ings?|ed|es|s)$/, "");

/** Score how well `text` answers `query`: matched query words, title words count double. */
export function matchScore(query: string, title: string, text: string): number {
  const words = norm(query)
    .split(/\s+/)
    .filter((w) => w.length > 1 && !STOP.has(w))
    .map(stem);
  if (!words.length) return 0;
  const t = new Set(norm(title).split(/\s+/).map(stem));
  const all = new Set(norm(`${title} ${text}`).split(/\s+/).map(stem));
  let s = 0;
  for (const w of words) {
    if (t.has(w)) s += 2;
    else if (all.has(w)) s += 1;
    else if (w.length > 3 && [...all].some((x) => x.startsWith(w))) s += 0.5;
  }
  return s;
}

const STOP = new Set(["how", "can", "do", "does", "the", "a", "an", "to", "on", "in", "of", "for", "my", "i", "is", "it", "set", "and", "or", "with", "what", "where", "which", "use", "make", "get", "this", "that", "from", "me", "you", "want", "where's", "there"]);

/** The features that best answer a question, best first. */
export function searchFeatures(query: string, flavour: "ardupilot" | "px4" | "acfly" | null, limit = 6): Feature[] {
  return FEATURES.map((f) => ({ f, s: matchScore(query, f.title, `${f.where} ${f.how} ${f.kw ?? ""}`) * (f.fw && flavour && !f.fw.includes(flavour) ? 0.3 : 1) }))
    .filter((x) => x.s > 0)
    .sort((a, b) => b.s - a.s)
    .slice(0, limit)
    .map((x) => x.f);
}

export function featureById(id: string): Feature | undefined {
  return FEATURES.find((f) => f.id === id);
}
