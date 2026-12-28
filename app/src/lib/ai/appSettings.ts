// MavCraft's own settings that the assistant can read and change: what each
// one is called in the app (i18n keys, so the model sees the user's words),
// where it lives, its current value and every allowed value with its label.
// These settings stay on this computer; none of them reaches the vehicle.
//
// Most changes apply at once and the chat card offers Undo. Settings that
// decide whether the operator hears or sees a warning (`safety`) never change
// without the user pressing Apply on the card.
//
// Plain data: the stores are read and written in settingStores.ts. Nothing
// that can move the vehicle belongs here either: showing or hiding the
// on-screen joystick, or its throttle spring, changes what it sends while it
// is in control, so those stay with the user.
import type { DrawerId } from "../store";

export type StoreId = "app" | "messages" | "alerts" | "units" | "display" | "language" | "planner";
export type SettingValue = string | number | boolean;

export interface SettingDef {
  /** Stable id the model passes to change_setting, e.g. "messages.position". */
  id: string;
  store: StoreId;
  /** Field in that store. */
  key: string;
  /** i18n key of the row label, as shown in the drawer. */
  label: string;
  /** i18n key of the section (fold) it sits in. */
  section?: string;
  /** Drawer it lives in (opened by the card's Show button). */
  drawer?: DrawerId;
  /** Where it is when it isn't in a drawer (English). */
  where?: string;
  type: "enum" | "bool" | "number";
  /** Allowed values; `l` is an i18n key, or literal text after "=". */
  options?: { v: string | number; l: string }[];
  min?: number;
  max?: number;
  unit?: string;
  /** What it does, for the model (English). */
  note?: string;
  /** Search words: what users call it ("alarms", "notifications", "toasts"). */
  kw?: string;
  /** Decides whether warnings are seen or heard: changed only by the user's Apply. */
  safety?: boolean;
}

const opts = (prefix: string, values: readonly (string | number)[]) => values.map((v) => ({ v, l: `${prefix}${v}` }));
const lit = (values: readonly (string | number)[], fmt: (v: string | number) => string = String) => values.map((v) => ({ v, l: `=${fmt(v)}` }));
const secs = (values: number[]) => values.map((v) => ({ v, l: v === 0 ? "messages.settingsPane.untilClosed" : `=${v} s` }));

/** Words people use for the pop-up messages (Mission Planner calls them alarms or warnings). */
const POPUP_WORDS = "alarm alarms alert alerts warning warnings error errors notification notifications toast toasts popup popups pop-up message messages banner";
const SAY = "voice speak spoken speech announce callout audio sound";

export const SETTING_DEFS: SettingDef[] = [
  // ------------------------------------------------------------ pop-up messages (Messages and alerts drawer)
  {
    id: "messages.position",
    store: "messages",
    key: "position",
    label: "messages.settingsPane.position",
    section: "messages.settingsPane.popups",
    drawer: "alerts",
    type: "enum",
    options: opts("messages.settingsPane.pos.", ["top-left", "top", "top-right", "bottom-left", "bottom", "bottom-right"]),
    note: "Where on the window pop-up messages (warnings, errors, refused commands, autopilot alarms) appear.",
    kw: `${POPUP_WORDS} position place location corner where move show appear top bottom left right centre center screen window side`,
  },
  {
    id: "messages.textSize",
    store: "messages",
    key: "textSize",
    label: "messages.settingsPane.textSize",
    section: "messages.settingsPane.popups",
    drawer: "alerts",
    type: "enum",
    options: lit(["s", "m", "l", "xl"], (v) => String(v).toUpperCase()),
    note: "Text size of pop-up messages and the Messages panel.",
    kw: `${POPUP_WORDS} text font size bigger larger smaller small big readable`,
  },
  {
    id: "messages.popupFrom",
    store: "messages",
    key: "popupFrom",
    label: "messages.settingsPane.popupFrom",
    section: "messages.settingsPane.popups",
    drawer: "alerts",
    type: "enum",
    options: opts("messages.settingsPane.from.", ["info", "warning", "critical", "off"]),
    note: "The lowest level of the app's own messages (refused commands, link changes, alerts) that pops up. Lower levels still go to the Messages panel.",
    kw: `${POPUP_WORDS} level severity fewer less more only critical hide show`,
    safety: true,
  },
  {
    id: "messages.autopilotPopupFrom",
    store: "messages",
    key: "autopilotPopupFrom",
    label: "messages.settingsPane.autopilotFrom",
    section: "messages.settingsPane.popups",
    drawer: "alerts",
    type: "enum",
    options: opts("messages.settingsPane.from.", ["info", "warning", "critical", "off"]),
    note: "The lowest level of the vehicle's own texts (STATUSTEXT, PreArm reasons) that pops up.",
    kw: `${POPUP_WORDS} autopilot vehicle statustext prearm level severity`,
    safety: true,
  },
  { id: "messages.infoSec", store: "messages", key: "infoSec", label: "messages.settingsPane.infoFor", section: "messages.settingsPane.popups", drawer: "alerts", type: "enum", options: secs([2, 4, 7, 10, 15, 30, 0]), note: "How long an info pop-up stays.", kw: `${POPUP_WORDS} duration time stay long seconds` },
  { id: "messages.warnSec", store: "messages", key: "warnSec", label: "messages.settingsPane.warnFor", section: "messages.settingsPane.popups", drawer: "alerts", type: "enum", options: secs([2, 4, 7, 10, 15, 30, 0]), note: "How long a warning pop-up stays.", kw: `${POPUP_WORDS} duration time stay long seconds` },
  { id: "messages.critSec", store: "messages", key: "critSec", label: "messages.settingsPane.critFor", section: "messages.settingsPane.popups", drawer: "alerts", type: "enum", options: secs([2, 4, 7, 10, 15, 30, 0]), note: "How long an error pop-up stays.", kw: `${POPUP_WORDS} duration time stay long seconds critical` },
  { id: "messages.groupRepeats", store: "messages", key: "groupRepeats", label: "messages.settingsPane.group", section: "messages.settingsPane.panel", drawer: "alerts", type: "bool", note: "The same text again joins its row with a count.", kw: "messages panel repeat duplicate spam group count" },
  { id: "messages.showActive", store: "messages", key: "showActive", label: "messages.settingsPane.active", section: "messages.settingsPane.panel", drawer: "alerts", type: "bool", note: "The Active now column of the open Messages panel.", kw: "messages panel active now column" },

  // ------------------------------------------------------------ voice and thresholds (Messages and alerts drawer)
  { id: "alerts.speech", store: "alerts", key: "speech", label: "alerts.speech", section: "alerts.voice", drawer: "alerts", type: "bool", note: "Speak alerts aloud.", kw: `${SAY} mute silence quiet alarm alarms`, safety: true },
  { id: "alerts.natural", store: "alerts", key: "natural", label: "alerts.naturalVoice", section: "alerts.voice", drawer: "alerts", type: "bool", note: "Speak with the recorded voice Ava (the Voice picker's Ava entries) instead of the system voice; lines Ava has no clips for use the system voice.", kw: `${SAY} human recorded ava natural` },
  { id: "alerts.beep", store: "alerts", key: "beep", label: "alerts.beep", section: "alerts.voice", drawer: "alerts", type: "bool", note: "A tone with every warning, a double tone with critical ones.", kw: "beep tone sound alarm alarms mute", safety: true },
  { id: "alerts.volume", store: "alerts", key: "volume", label: "alerts.volume", section: "alerts.voice", drawer: "alerts", type: "number", min: 0, max: 1, note: "Voice volume, 0 to 1 (0.9 = 90 %).", kw: `${SAY} volume loud louder quiet quieter`, safety: true },
  { id: "alerts.rate", store: "alerts", key: "rate", label: "alerts.rate", section: "alerts.voice", drawer: "alerts", type: "number", min: 0.5, max: 2, note: "Speaking rate, 0.5 to 2 (1 = normal).", kw: `${SAY} rate fast faster slow slower speed` },
  { id: "alerts.sayMode", store: "alerts", key: "sayMode", label: "alerts.sayMode", section: "alerts.announce", drawer: "alerts", type: "bool", kw: `${SAY} mode change`, safety: true },
  { id: "alerts.sayArm", store: "alerts", key: "sayArm", label: "alerts.sayArm", section: "alerts.announce", drawer: "alerts", type: "bool", kw: `${SAY} arm armed disarmed`, safety: true },
  { id: "alerts.sayWaypoint", store: "alerts", key: "sayWaypoint", label: "alerts.sayWaypoint", section: "alerts.announce", drawer: "alerts", type: "bool", kw: `${SAY} waypoint reached`, safety: true },
  { id: "alerts.sayBattery", store: "alerts", key: "sayBattery", label: "alerts.sayBattery", section: "alerts.announce", drawer: "alerts", type: "bool", kw: `${SAY} battery low alarm`, safety: true },
  { id: "alerts.sayLink", store: "alerts", key: "sayLink", label: "alerts.sayLink", section: "alerts.announce", drawer: "alerts", type: "bool", kw: `${SAY} link lost telemetry`, safety: true },
  { id: "alerts.sayGps", store: "alerts", key: "sayGps", label: "alerts.sayGps", section: "alerts.announce", drawer: "alerts", type: "bool", kw: `${SAY} gps fix lost`, safety: true },
  { id: "alerts.sayCritical", store: "alerts", key: "sayCritical", label: "alerts.sayCritical", section: "alerts.announce", drawer: "alerts", type: "bool", kw: `${SAY} autopilot messages statustext`, safety: true },
  { id: "alerts.sayTraffic", store: "alerts", key: "sayTraffic", label: "alerts.sayTraffic", section: "alerts.announce", drawer: "alerts", type: "bool", kw: `${SAY} adsb traffic aircraft`, safety: true },
  {
    id: "alerts.altCallout",
    store: "alerts",
    key: "altCallout",
    label: "alerts.altCallout",
    section: "alerts.announce",
    drawer: "alerts",
    type: "number",
    min: 0,
    max: 1000,
    note: "Speak the altitude every N altitude units (the user's altitude unit) while armed; 0 = off.",
    kw: `${SAY} altitude height callout every`,
  },
  { id: "alerts.readoutEvery", store: "alerts", key: "readoutEvery", label: "alerts.readoutEvery", section: "alerts.announce", drawer: "alerts", type: "number", min: 0, max: 3600, unit: "s", note: "Speak altitude, speed and battery every N seconds while armed; 0 = off.", kw: `${SAY} status readout periodic every seconds` },
  { id: "alerts.battLowPct", store: "alerts", key: "battLowPct", label: "alerts.battLowPct", section: "alerts.thresholds", drawer: "alerts", type: "number", min: 0, max: 100, unit: "%", note: "Battery warning at this % remaining; 0 = off.", kw: "battery low warning alarm percent remaining threshold", safety: true },
  { id: "alerts.battCritPct", store: "alerts", key: "battCritPct", label: "alerts.battCritPct", section: "alerts.thresholds", drawer: "alerts", type: "number", min: 0, max: 100, unit: "%", note: "Battery critical at this % remaining; 0 = off.", kw: "battery critical alarm percent remaining threshold", safety: true },
  { id: "alerts.battLowV", store: "alerts", key: "battLowV", label: "alerts.battLowV", section: "alerts.thresholds", drawer: "alerts", type: "number", min: 0, max: 100, unit: "V", note: "Battery warning at this pack voltage; 0 = off.", kw: "battery low voltage volts warning alarm threshold", safety: true },
  { id: "alerts.battCritV", store: "alerts", key: "battCritV", label: "alerts.battCritV", section: "alerts.thresholds", drawer: "alerts", type: "number", min: 0, max: 100, unit: "V", note: "Battery critical at this pack voltage; 0 = off.", kw: "battery critical voltage volts alarm threshold", safety: true },
  { id: "alerts.cellSpreadV", store: "alerts", key: "cellSpreadV", label: "alerts.cellSpreadV", section: "alerts.thresholds", drawer: "alerts", type: "number", min: 0, max: 2, unit: "V", note: "Warn when cells drift this far apart; 0 = off.", kw: "cell spread imbalance battery warning", safety: true },
  { id: "alerts.rssiLow", store: "alerts", key: "rssiLow", label: "alerts.rssiLow", section: "alerts.thresholds", drawer: "alerts", type: "number", min: 0, max: 100, unit: "%", note: "Radio signal warning; 0 = off.", kw: "rssi radio signal low warning", safety: true },
  { id: "alerts.linkLossPct", store: "alerts", key: "linkLossPct", label: "alerts.linkLossPct", section: "alerts.thresholds", drawer: "alerts", type: "number", min: 0, max: 100, unit: "%", note: "Warn when this % of packets is lost; 0 = off.", kw: "link packet loss telemetry warning", safety: true },
  { id: "alerts.altMax", store: "alerts", key: "altMax", label: "alerts.altMax", section: "alerts.thresholds", drawer: "alerts", type: "number", min: 0, max: 10000, unit: "m", note: "Warn above this height over home, in metres (the drawer shows the user's unit); 0 = off.", kw: "altitude height limit max warning", safety: true },
  { id: "alerts.distMax", store: "alerts", key: "distMax", label: "alerts.distMax", section: "alerts.thresholds", drawer: "alerts", type: "number", min: 0, max: 100000, unit: "m", note: "Warn beyond this distance from home, in metres (the drawer shows the user's unit); 0 = off.", kw: "distance range home limit max warning", safety: true },

  // ------------------------------------------------------------ App drawer
  { id: "app.theme", store: "app", key: "theme", label: "app.theme", section: "app.appearance", drawer: "app", type: "enum", options: opts("app.themes.", ["dark", "light"]), note: "App colour theme.", kw: "theme dark light mode colours colors night day bright" },
  { id: "app.language", store: "language", key: "code", label: "app.language", section: "app.appearance", drawer: "app", type: "enum", note: "The app's language.", kw: "language translate translation english german spanish french chinese japanese" },
  { id: "display.scale", store: "display", key: "scale", label: "display.scale", section: "app.appearance", drawer: "app", type: "enum", options: lit([0.8, 0.9, 1, 1.1, 1.25, 1.5], (v) => `${Math.round(Number(v) * 100)} %`), note: "Size of everything in every window (Ctrl + and Ctrl - too).", kw: "interface size ui scale zoom bigger larger smaller text font everything readable" },
  { id: "units.dist", store: "units", key: "dist", label: "units.dist", section: "units.title", drawer: "app", type: "enum", options: opts("units.names.", ["m", "ft"]), note: "Horizontal distances.", kw: "units metric imperial feet metres meters distance" },
  { id: "units.alt", store: "units", key: "alt", label: "units.alt", section: "units.title", drawer: "app", type: "enum", options: opts("units.names.", ["m", "ft"]), note: "Altitudes and heights.", kw: "units metric imperial feet metres meters altitude height aviation" },
  { id: "units.speed", store: "units", key: "speed", label: "units.speed", section: "units.title", drawer: "app", type: "enum", options: opts("units.names.", ["m/s", "km/h", "mph", "kn"]), note: "Air and ground speed.", kw: "units metric imperial speed knots kmh mph kilometres miles aviation" },
  { id: "units.vspeed", store: "units", key: "vspeed", label: "units.vspeed", section: "units.title", drawer: "app", type: "enum", options: opts("units.names.", ["m/s", "ft/min"]), note: "Climb rate.", kw: "units metric imperial climb vertical speed aviation" },
  { id: "units.temp", store: "units", key: "temp", label: "units.temp", section: "units.title", drawer: "app", type: "enum", options: opts("units.names.", ["C", "F"]), note: "Temperature.", kw: "units metric imperial temperature celsius fahrenheit" },
  { id: "app.updateCheck", store: "app", key: "updateCheck", label: "updates.auto", section: "updates.title", drawer: "app", type: "bool", note: "Look for app updates in the background (never installs on its own).", kw: "update updates check" },

  // ------------------------------------------------------------ Map drawer
  {
    id: "map.provider",
    store: "app",
    key: "mapProvider",
    label: "map.provider",
    section: "map.base",
    drawer: "map",
    type: "enum",
    note: "Where map tiles come from. Each option lists the map types it offers; only providers that are ready (no key needed, or the user's key saved) are listed.",
    kw: "map provider source tiles satellite aerial imagery osm esri usgs mapbox maptiler",
  },
  {
    id: "map.type",
    store: "app",
    key: "mapType",
    label: "map.type",
    section: "map.base",
    drawer: "map",
    type: "enum",
    note: "Base map style. Only the types the current provider offers are listed: for another (e.g. satellite), change map.provider first to one that offers it.",
    kw: "map satellite aerial imagery street hybrid terrain topo",
  },
  { id: "map.dark", store: "app", key: "mapDark", label: "map.dark", section: "map.base", drawer: "map", type: "bool", note: "Dark map style (separate from the app theme).", kw: "map dark night" },
  { id: "map.shadeUncached", store: "app", key: "mapShadeUncached", label: "map.offline.shade", section: "map.offline.title", drawer: "map", type: "enum", options: opts("map.offline.shadeWhen.", ["offline", "always", "never"]), note: "Hatch map areas with no stored tiles.", kw: "offline cache hatch shade uncached tiles" },
  { id: "map.teleStrip", store: "app", key: "teleStrip", label: "map.teleStripShow", section: "map.teleStrip", drawer: "map", type: "bool", note: "The telemetry strip (Alt, GS, VS, heading...) on the Fly view.", kw: "telemetry strip readout bar values alt gs vs show hide" },
  { id: "map.teleSize", store: "app", key: "teleSize", label: "tele.size", section: "map.teleStrip", drawer: "map", type: "enum", options: opts("tele.size_", ["small", "normal", "large"]), note: "Text size of the telemetry strip.", kw: "telemetry strip text size bigger larger smaller font" },
  { id: "map.heading", store: "app", key: "hlHeading", label: "map.lines.heading", section: "map.lines.title", drawer: "map", type: "bool", note: "Red line: where the nose points.", kw: "direction heading line yaw nose" },
  { id: "map.navLine", store: "app", key: "hlNav", label: "map.lines.nav", section: "map.lines.title", drawer: "map", type: "bool", note: "Green line: the heading the autopilot wants.", kw: "direction nav bearing line" },
  { id: "map.targetLine", store: "app", key: "hlTarget", label: "map.lines.target", section: "map.lines.title", drawer: "map", type: "bool", note: "Orange line: bearing to the current waypoint.", kw: "direction waypoint target bearing line" },
  { id: "map.courseLine", store: "app", key: "hlCog", label: "map.lines.cog", section: "map.lines.title", drawer: "map", type: "bool", note: "Black line: GPS course over ground.", kw: "direction course cog gps line" },
  { id: "map.turnLine", store: "app", key: "hlTurn", label: "map.lines.turn", section: "map.lines.title", drawer: "map", type: "bool", note: "Cyan arc: the turn it flies at its current speed and bank.", kw: "direction turn radius arc line" },
  { id: "map.linesLegend", store: "app", key: "hlLegendShow", label: "map.lines.legend", section: "map.lines.title", drawer: "map", type: "bool", note: "The small key naming each line colour.", kw: "direction lines legend key colours" },
  { id: "map.linesFleet", store: "app", key: "hlFleet", label: "map.lines.fleet", section: "map.lines.title", drawer: "map", type: "enum", options: opts("map.lines.fleetModes.", ["off", "selected", "all"]), note: "Draw the lines on other fleet vehicles too.", kw: "direction lines other vehicles fleet" },
  { id: "map.hoverDetails", store: "app", key: "hlTooltip", label: "map.lines.tooltip", section: "map.lines.title", drawer: "map", type: "bool", note: "Hover a vehicle for mode, altitude, speed, battery and GPS.", kw: "hover tooltip vehicle details" },
  { id: "map.wind", store: "app", key: "mapWind", label: "map.lines.wind", section: "map.lines.title", drawer: "map", type: "bool", note: "Wind arrow and speed beside the vehicle.", kw: "wind arrow speed direction" },
  { id: "map.iconStyle", store: "app", key: "vehicleIconStyle", label: "map.lines.iconStyle", section: "map.lines.title", drawer: "map", type: "enum", options: opts("map.lines.iconStyles.", ["outline", "solid"]), kw: "vehicle icon drone marker style" },
  { id: "map.iconSize", store: "app", key: "vehicleIconSize", label: "map.lines.iconSize", section: "map.lines.title", drawer: "map", type: "enum", options: opts("map.lines.iconSizes.", ["s", "m", "l", "xl"]), kw: "vehicle icon drone marker size bigger larger smaller" },
  { id: "map.vehicleLabel", store: "app", key: "vehicleLabel", label: "vehicleLabel.show", section: "vehicleLabel.title", drawer: "map", type: "enum", options: opts("vehicleLabel.modes.", ["off", "fleet", "always"]), note: "Label above each vehicle on the map.", kw: "vehicle label name tag above icon" },
  { id: "map.adsbShow", store: "app", key: "adsbShow", label: "adsb.show", section: "adsb.title", drawer: "map", type: "bool", note: "ADS-B traffic on the map.", kw: "adsb traffic aircraft planes show hide" },
  { id: "map.adsbLabels", store: "app", key: "adsbLabels", label: "adsb.labels", section: "adsb.title", drawer: "map", type: "bool", kw: "adsb traffic callsign altitude labels" },
  { id: "map.proximity", store: "app", key: "proximityMap", label: "proximity.onMap", drawer: "map", type: "bool", note: "What the proximity sensors see, drawn around the vehicle.", kw: "proximity radar obstacle lidar map" },
  { id: "map.cursorInfo", store: "app", key: "cursorInfo", label: "cursorInfo.title", drawer: "map", type: "bool", note: "Plan map: the box with distance, bearing and position under the cursor.", kw: "cursor info box distance bearing position mouse" },
  { id: "map.cursorInfoPos", store: "app", key: "cursorInfoPos", label: "cursorInfo.position", section: "cursorInfo.title", drawer: "map", type: "enum", options: opts("cursorInfo.positions.", ["follow", "tl", "tr", "bl", "br"]), kw: "cursor info box position corner move" },
  { id: "map.defaultAlt", store: "app", key: "defaultWpAlt", label: "map.defaultAlt", section: "map.planning", drawer: "map", type: "number", min: 1, max: 5000, unit: "m", note: "Height given to new waypoints in Plan, metres.", kw: "default waypoint altitude height plan new" },
  { id: "planner.spline", store: "planner", key: "spline", label: "planner.spline", section: "map.planning", drawer: "map", type: "bool", note: "New waypoints are spline waypoints (ArduCopter, Rover).", kw: "spline waypoint smooth curve plan" },
  { id: "planner.holdS", store: "planner", key: "holdS", label: "planner.holdS", section: "map.planning", drawer: "map", type: "number", min: 0, max: 3600, unit: "s", note: "Hold at each new waypoint, seconds.", kw: "hold delay wait waypoint plan" },
  { id: "planner.acceptRadius", store: "planner", key: "acceptRadius", label: "planner.acceptRadius", section: "map.planning", drawer: "map", type: "number", min: 0, max: 1000, unit: "m", note: "Acceptance radius for new waypoints; 0 = the vehicle's default.", kw: "acceptance radius waypoint plan" },

  // ------------------------------------------------------------ Vehicle drawer
  { id: "vehicle.takeoffAlt", store: "app", key: "takeoffAlt", label: "actions.takeoffAlt", drawer: "vehicle", type: "number", min: 1, max: 500, unit: "m", note: "Height the Takeoff button climbs to, metres. Not for a fixed-wing ArduPlane: that climbs to its own TKOFF_ALT.", kw: "takeoff take off altitude height default button" },

  // ------------------------------------------------------------ Video drawer
  { id: "video.auto", store: "app", key: "videoAuto", label: "video.autoStart", section: "video.source", drawer: "video", type: "bool", note: "Find and start video automatically.", kw: "video camera auto start automatic find" },
  { id: "video.hudOverlay", store: "app", key: "hudOverVideo", label: "video.hudOverlay", section: "video.display", drawer: "video", type: "enum", options: opts("video.hud.", ["full", "minimal", "off"]), note: "HUD drawn over the video.", kw: "hud overlay video artificial horizon" },
  { id: "video.mainView", store: "app", key: "mainView", label: "video.mainView", section: "video.display", drawer: "video", type: "enum", options: opts("video.main.", ["map", "video"]), note: "What fills the main area of the Fly view.", kw: "main view big video map swap fullscreen large" },
  { id: "video.followActive", store: "app", key: "videoFollowsActive", label: "video.followActive", section: "video.display", drawer: "video", type: "bool", note: "Main video switches to the active vehicle's camera.", kw: "video follow active vehicle camera switch" },
  { id: "video.maxStreams", store: "app", key: "videoMaxStreams", label: "video.maxStreamsSetting", section: "video.display", drawer: "video", type: "number", min: 1, max: 12, note: "Most video cards playing at once in the main window (default 6). Pop-out video windows have no limit.", kw: "video streams cameras limit how many max" },
  { id: "video.decoder", store: "app", key: "videoDecoder", label: "video.decoderPriority", section: "video.decoding", drawer: "video", type: "enum", options: opts("video.decoder.", ["auto", "software", "hardware"]), kw: "video decoder hardware software gpu stutter" },
  { id: "video.lowLatency", store: "app", key: "videoLowLatency", label: "video.lowLatency", section: "video.decoding", drawer: "video", type: "bool", note: "Lowest delay instead of the smoothest picture.", kw: "video latency delay lag smooth" },
  { id: "video.recordFormat", store: "app", key: "recordFormat", label: "video.recordFormat", section: "video.storage", drawer: "video", type: "enum", options: lit(["mp4", "mov", "mkv"], (v) => String(v).toUpperCase()), kw: "record recording format mp4 mkv mov" },
  { id: "video.recordAutoDelete", store: "app", key: "recordAutoDelete", label: "video.autoDelete", section: "video.storage", drawer: "video", type: "bool", note: "Delete the oldest recordings above the size limit.", kw: "record recording delete storage space" },
  { id: "video.recordMaxGB", store: "app", key: "recordMaxGB", label: "video.maxStorage", section: "video.storage", drawer: "video", type: "number", min: 1, max: 10000, unit: "GB", kw: "record recording storage size limit" },

  // ------------------------------------------------------------ Fly view
  { id: "fly.virtualStickScale", store: "app", key: "virtualStickScale", label: "vjoy.size", section: "vjoy.title", where: "Fly view: right-click the on-screen joystick", type: "enum", options: [{ v: 0.8, l: "vjoy.sizeS" }, { v: 1, l: "vjoy.sizeM" }, { v: 1.25, l: "vjoy.sizeL" }], kw: "on screen joystick size bigger smaller" },
  { id: "fly.hudPinned", store: "app", key: "hudPinned", label: "ai.setting.hudPinned", where: "Fly view › Fleet card: the pin on a vehicle", type: "bool", note: "Keep the HUD on the active vehicle when another is picked on the map or in Fleet.", kw: "hud pin pinned follow vehicle fleet" },
];

export const settingDef = (id: string): SettingDef | undefined => SETTING_DEFS.find((d) => d.id === id);
