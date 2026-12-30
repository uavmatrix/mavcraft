import type { TrailPoint } from "./trailLine";
import type { SoundInfo } from "./videoAudio";
import type { GadgetLook } from "./gadgetLook";
import type { GadgetGroup } from "./gadgetGroups";
import type { InstOpts } from "./instruments";
import type { DecoderInUse, VideoSources } from "./videoSink";
import type { ActionButton } from "./actionButtons";
import type { PanelTemplate } from "./panelTemplates";
import type { BarEntry, Group as FlightGroup } from "./flightBar";
import type { TitleStyle } from "./groupTitle";
import { create } from "zustand";
import type { CoordFormat } from "./coords";
import type { ElevationProvider, MapType, TokenId } from "./maps";
import { findSilence, mustPopUp } from "./silence";
import { shownVehicle } from "./shownVehicle";
import { keepInSlim, SLIM } from "./slimToasts";
import { isMuted, popsUp, syncAutopilot, toastSeconds, TOAST_SEVERITY, useMessageLog, useMessagePrefs, type PopupFrom, type Source } from "./messageLog";
import type { AdsbSource, FlightMode, MissionItem, NetStatus, OgnStatus, Param, ParamEdit, SbsStatus, StatusText, Telemetry, TrafficTarget, VehicleProfile, VideoSource } from "./core";
import type { OutputsCfg } from "./outputs";
import { DEFAULT_LABEL_FIELDS, type LabelChoice, type LabelShow } from "./vehicleLabel";
import { DEFAULT_TELE_FIELDS } from "./teleStrip";
import type { IconSize } from "./iconSize";
import type { HudLayout, HudVehicle } from "./hudLayout";

/** Vehicle icons on the map: outline on dark glass (default) or filled silhouette. */
export type VehicleIconStyle = "outline" | "solid";

/** The latest telemetry, updated at up to 30 Hz outside React. The HUD and map
 *  read this directly in their animation loops; React components use `useVehicle`
 *  which is refreshed at 5 Hz. */
/** Counts active-vehicle switches, so work started for one vehicle can tell another took over. */
export const vehicleSwitches = { n: 0 };

export const live: {
  t: Telemetry | null;
  at: number;
  trail: TrailPoint[];
  /** Bumped when `trail` is replaced (a replay jump), so the map redraws it. */
  trailRev: number;
  /** The whole track of a replayed log, drawn faintly under the trail. */
  ghost: [number, number][];
  /** ADS-B targets, threats last (drawn on top). Replaced about twice a second. */
  traffic: TrafficTarget[];
  /** Bumped with every new `traffic`, so the map redraws. */
  trafficRev: number;
  /** A position the Fly map should pan to once (then cleared). */
  panTo: [number, number] | null;
  /** Points the window's map (Fly or Plan) should fit in view once (then cleared). */
  fitTo: [number, number][] | null;
  /** Centre of the Fly map, for starting demo traffic without a vehicle position. */
  mapCenter: [number, number] | null;
  /** Centre of the Plan map: where a new waypoint goes when nothing else gives it a position. */
  planCenter: [number, number] | null;
} = { t: null, at: 0, trail: [], trailRev: 0, ghost: [], traffic: [], trafficRev: 0, panTo: null, fitTo: null, mapCenter: null, planCenter: null };

/** No vehicle any more (its link closed, or it was let go): clear its telemetry and take its icon and trail off the maps. */
export function clearLiveVehicle() {
  live.t = null;
  live.trail = [];
  // The maps take the vehicle off when the trail revision changes with no telemetry (FlyMap.tsx).
  live.trailRev++;
}

export type View = "fly" | "plan" | "setup" | "params" | "tools" | "plugins";
export type DrawerId = "link" | "sim" | "vehicle" | "outputs" | "preflight" | "safety" | "alerts" | "video" | "map" | "status" | "share" | "assistant" | "logs" | "app" | "help";
/** App drawers open from the left rail; flight drawers from the right one. */
export type DrawerSide = "left" | "right";
// Connections opens on the right like the flight drawers, but has no rail tab:
// the connection chip and plug button in the header open it.
export const APP_DRAWERS: DrawerId[] = ["logs", "app", "help"];
export const drawerSide = (d: DrawerId): DrawerSide => (APP_DRAWERS.includes(d) ? "left" : "right");
export type HudMode = "full" | "minimal" | "off";

/** An extra stream tile: position and width in the Fly view (height follows 16:9). */
export interface VideoTile {
  url: string;
  x: number;
  y: number;
  w: number;
}

export type VideoDecoderPref = "auto" | "software" | "hardware";

/** Parts of the HUD that can be hidden from its right-click menu. */
export const HUD_ITEMS = ["heading", "speed", "alt", "connection", "xtrack", "rollpitch", "gps", "battery", "battery2", "ekf", "vibe", "prearm", "aoa", "wind", "clock", "messages"] as const;
export type HudItem = (typeof HUD_ITEMS)[number];

export interface HudPrefs {
  /** Custom sky and ground colours (#rrggbb), null = default. */
  sky: string | null;
  ground: string | null;
  /** Battery cell count for volts per cell: 0 off, -1 guess from the voltage. */
  cells: number;
  /** Status icons: link bars and the home and waypoint bugs on the heading tape. */
  icons: boolean;
  hidden: HudItem[];
  /** Extra telemetry values listed on the HUD (field keys, see fields.ts). */
  user: string[];
  /** What the speed tape shows. */
  speedSource: "ground" | "air";
  /** What the altitude tape shows: above home or above sea level. */
  altRef: "home" | "msl";
}

export const DEFAULT_HUD: HudPrefs = { sky: null, ground: null, cells: 0, icons: true, hidden: [], user: [], speedSource: "ground", altRef: "home" };

/** The HUD preferences with defaults for anything an older save lacks. */
export const hudPrefs = (s: { hud?: Partial<HudPrefs> }): HudPrefs => ({ ...DEFAULT_HUD, ...s.hud });

/** Tap to aim on one stream: the vehicle, gimbal and camera it shows, and its field of view. */
export interface TapAimBinding {
  sysid: number;
  /** null: the vehicle's first gimbal / camera, picked at the first tap. */
  gimbal: { comp: number; device: number } | null;
  camera: { comp: number; device: number } | null;
  /** Horizontal field of view, degrees; null: the camera's own, else 70°. */
  fov: number | null;
  /** What a click on the video does: aim the gimbal (default), track an object, or find the spot on the map. */
  tool?: "aim" | "track" | "locate";
}

export interface Settings {
  theme: "dark" | "light";
  /** A plugin's colour theme over `theme` ("plugin/theme"); used only while that plugin runs. */
  pluginTheme?: string | null;
  lastLink: string;
  videoUrl: string;
  videoAutoStart: boolean;
  hudOverVideo: HudMode;
  /** Map provider id (see lib/maps.ts), or "imported:<set id>". */
  mapProvider: string;
  mapType: MapType;
  /** Dark map: the provider's dark style, or darkened street maps. Independent of the app theme. */
  mapDark: boolean;
  elevationProvider: ElevationProvider;
  /** Answer ArduPilot's terrain requests with ground heights from the elevation tiles. */
  terrainServe: boolean;
  mapTokens: Record<TokenId, string>;
  mapboxAccount: string;
  mapboxStyle: string;
  /** Custom tile server, with {z} or {zoom}, {x} and {y}. */
  customTileUrl: string;
  customTileAttribution: string;
  /** Browsing tile cache limits, MB. Offline sets don't count. */
  tileCacheDiskMb: number;
  tileCacheMemMb: number;
  /** Shade map areas with no stored tiles: only while offline, always, or never. */
  mapShadeUncached: "offline" | "always" | "never";
  takeoffAlt: number;
  defaultWpAlt: number;
  /** The same for a submarine: a depth, 0 or lower. */
  subWpAlt: number;
  logOpen: boolean;
  /** Height of the open log strip, px. */
  logH: number;
  /** Opt-in gauge and text overlays on the Fly view. */
  gadgets: GadgetCfg[];
  /** Gadgets kept together in one box with an optional title (lib/gadgetGroups.ts). */
  gadgetGroups: GadgetGroup[];
  /** Look given to new gadgets ("Apply to all gadgets" sets it). */
  gadgetLook?: GadgetLook;
  /** Find and start video automatically. */
  videoAuto: boolean;
  recentVideo: string[];
  /** Extra video streams shown as tiles over the Fly view (the main stream is `videoUrl`). */
  videoTiles: VideoTile[];
  /** Minimized views, kept across restarts: "mainPanel", "hudPanel", "fleetPanel", "telemetry" or a tile's stream URL. */
  minimized: string[];
  /** Which view fills the main area, kept across restarts. */
  mainView: "map" | "video";
  /** HUD look and content, set from its right-click menu. */
  hud: HudPrefs;
  /** HUD layouts per vehicle type (lib/hudLayout.ts); a type without one uses the default layout. */
  hudLayouts?: Partial<Record<HudVehicle, HudLayout>>;
  /**
   * The HUD stays on the active vehicle when another one is picked on the map
   * or in Fleet (lib/fleet.ts `select`). Off: one click makes a vehicle active,
   * so the HUD, drawers and flight buttons follow the pick together.
   */
  hudPinned: boolean;
  /** The main video switches to the active vehicle's camera when another vehicle becomes active (lib/videoFollow.ts). */
  videoFollowsActive: boolean;
  /** Most video streams playing at once, over every window together (lib/video.ts maxStreams, 1..12). */
  videoMaxStreams: number;
  /** Cameras already shown once on their own as a card when they turned up (lib/video.ts),
   *  kept across restarts so one the user closed stays closed. Newest first. */
  videoAutoShown: string[];
  /** Which video decoder WebCodecs should use: automatic, forced software or forced GPU. */
  videoDecoder: VideoDecoderPref;
  /** Decode for the lowest delay (skips late frames) instead of the smoothest picture. */
  videoLowLatency: boolean;
  /** A stream in its own window shows the HUD over it (off: just the video; the eye button or H turns it on). */
  videoWindowHud: boolean;
  /** Per stream (by URL): its own window shows the HUD over it. Set when the Fly panel pops out with its HUD;
   *  missing = `videoWindowHud`. Kept so a window restored on start looks as it did. */
  videoWindowHudFor: Record<string, boolean>;
  /** Display aspect ratio (width / height) per stream URL; missing = from the stream. */
  videoAspect: Record<string, number>;
  /** Streams (by URL) that show the live stats overlay: fps, resolution, bitrate, loss and so on. Off by default. */
  videoStats: string[];
  /** Streams (by URL) with their sound on. Off by default, so no stream starts making noise by itself. */
  videoAudio: string[];
  /** Volume of video sound, 0..1. */
  videoVolume: number;
  /** Streams (by URL) where a click aims a gimbal at that spot, and which vehicle, gimbal and camera they show. Off by default. */
  videoTapAim: Record<string, TapAimBinding>;
  /** For a UDP stream that several senders push to: the sender to show, by stream URL. */
  videoSource: Record<string, string>;
  /** Names the user gave streams ("Belly cam"), by stream URL. */
  videoNames: Record<string, string>;
  /** The vehicle a stream comes from, by stream URL, when the user said so (0: none). Otherwise it is worked out (lib/videoOwner.ts). */
  videoVehicle: Record<string, number>;
  /** Container for new recordings. */
  recordFormat: "mp4" | "mov" | "mkv";
  /** Delete the oldest recordings when they use more than `recordMaxGB`. */
  recordAutoDelete: boolean;
  recordMaxGB: number;
  /** Telemetry card on the Fly map: position (null = default) and minimized. */
  teleCard: { x: number; y: number } | null;
  /** Show the telemetry strip (Alt, GS, VS…) on the Fly view. On by default; hide it in the Map drawer. */
  /** Fly opens on the Start screen while no drone is connected. */
  startScreen: boolean;
  teleStrip: boolean;
  /** Which values the strip shows, in order (see lib/teleStrip.ts). */
  teleFields: string[];
  /** Text size of the telemetry strip. */
  teleSize: "small" | "normal" | "large";
  /** Last screen position of the gadget board window. */
  gadgetBoardPos: { x: number; y: number } | null;
  /** Saved gadget boards ("cockpits") with their layout and window size. */
  cockpits: Cockpit[];
  /** The cockpit the open board was loaded from or saved as. */
  activeCockpit: string | null;
  /** Saved control panels, to add again from the + Gadget menu. */
  panelTemplates: PanelTemplate[];
  /** The Fly view's main video/HUD panel: position and width (null = top left, 380 px). */
  mainPanel: { x: number; y: number; w: number } | null;
  /**
   * The standalone HUD panel (HUD overlay off): position, width and height (null = under the
   * main panel). Its height is free; saves from before had none and keep their old shape.
   */
  hudPanel: { x: number; y: number; w: number; h?: number } | null;
  /** The Fly view's Fleet card: position and width (null = top left, settled clear of the panels). */
  fleetPanel: { x: number; y: number; w: number } | null;
  planOpen: boolean;
  /** What stands under the Plan map: the route's "height" over the ground, or the "table" with every value of every row. */
  planMode: "height" | "table";
  /** Height of what stands under the Plan map, px. */
  profileH: number;
  planH: number;
  /** Cruise speed for ETA, m/s. */
  planSpeed: number;
  /** MAV_FRAME for new waypoints (3 relative, 0 absolute, 10 terrain). */
  defaultFrame: number;
  /** Most recent first, at most 5. */
  recentLinks: string[];
  /** UAVcast drones reached by Connect ID, with the name the user gave each. */
  /** `name`: what the user called it here. `boardName`: what the drone calls itself (UAVcast board name), last heard.
   *  `brand`: the brand of the drone's software ("UAVcast", "Acme"), last heard. */
  uavcastDrones: { id: string; name: string; boardName?: string; brand?: string }[];
  /** Names the user gave other links (UDP, TCP, serial), by link URL. UAVcast drones keep theirs in uavcastDrones. */
  linkNames: Record<string, string>;
  /** Links (by URL) the user marked as high latency (satellite modem, slow fallback): commands only, HIGH_LATENCY2 telemetry. */
  highLatencyLinks: string[];
  /** Camera URLs a direct link has used (local ports), so old ones are not offered as recent. */
  linkVideoUrls: string[];
  /** Which drone and camera (0-based) each of those local URLs was, newest first. */
  linkVideoCams: LinkCam[];
  /** Where direct link cameras were shown (Fly panel, cards, own windows) when their link
   *  closed or the app quit, to show them there again on the drone's new local ports. */
  linkVideoRestore: LinkCamPlace[];
  /** Which way the Connect section opens: nearby links or UAVcast by Connect ID. */
  connectTab: "nearby" | "uavcast";
  /** Connect automatically on startup (auto-detect, or the last link). */
  autoConnect: boolean;
  /** Look for app updates in the background (never installs on its own). */
  updateCheck: boolean;
  updateChannel: "stable" | "beta";
  /** Draw what the proximity sensors see around the vehicle on the Fly map. */
  proximityMap: boolean;
  /** Draw ADS-B traffic on the map. */
  adsbShow: boolean;
  /** Callsign and altitude next to each aircraft. */
  adsbLabels: boolean;
  /** Where traffic comes from, besides the vehicle's own ADSB_VEHICLE: an SBS-1
   * (BaseStation) server such as dump1090, or a free internet aggregator. */
  adsbSource: AdsbSource;
  adsbHost: string;
  adsbPort: number;
  /** Internet source: radius around the vehicle (or the map centre), km. */
  adsbRadiusKm: number;
  /** Gliders, paragliders and other FLARM/OGN/FANET traffic from the Open Glider Network, besides any ADS-B source. */
  ognOn: boolean;
  /** Radius around the vehicle (or the map centre), km. */
  ognRadiusKm: number;
  /** Registrations and competition numbers, where the owner allows it. */
  ognNames: boolean;
  /** Proximity warning volume, m (horizontal and vertical). */
  adsbWarnDist: number;
  adsbWarnAlt: number;
  /** Advisory volume, m. */
  adsbAdvDist: number;
  adsbAdvAlt: number;
  /** On-screen joystick over the Fly view. */
  virtualSticks: boolean;
  /** The on-screen throttle springs back to centre (otherwise it stays where it is left). */
  virtualThrottleCentre: boolean;
  /** On-screen stick size: 0.8 small, 1 normal, 1.25 large. */
  virtualStickScale: number;
  /** On-screen stick opacity, 0.35 to 1. */
  virtualStickOpacity: number;
  /**
   * View only on this device: the core sends nothing that changes the vehicle
   * and action buttons are greyed out. On a plain UDP/TCP link only this app
   * enforces it, the vehicle does not.
   */
  viewOnly: boolean;
  /** MAVLink system ID we send with (1 to 255). */
  gcsSysid: number;
  /** Send the GCS heartbeat. */
  gcsHeartbeat: boolean;
  /** Forward all vehicle traffic over UDP to `mavForwardHost`. */
  mavForward: boolean;
  /** host:port the forwarded traffic goes to. */
  mavForwardHost: string;
  /** Send every vehicle as Cursor-on-Target (TAK) to `cotTarget`. */
  cotOut: boolean;
  /** host:port for CoT; the TAK multicast group by default. */
  cotTarget: string;
  /** Callsign prefix: "UAV" gives UAV-1, UAV-2... by system id. */
  cotCallsign: string;
  /** f friendly, n neutral, u unknown. */
  cotAffiliation: "f" | "n" | "u";
  /** Paired vehicles by system id; only these join the fleet and get commands. */
  paired: number[];
  /** Names and colours the user gave vehicles, by system id. */
  vehicleMeta: Record<string, { name?: string; color?: string; iconSize?: IconSize; sim?: boolean }>;
  /** Saved selections of vehicles. */
  groups: { id: string; name: string; members: number[] }[];
  /** Group RTL: lowest return altitude and the step between vehicles, m. */
  rtlBase: number;
  rtlStep: number;
  /** Group takeoff: extra altitude per vehicle, m (0 = all the same). */
  takeoffStep: number;
  /** Group takeoff / mission start: seconds between vehicles (0 = together). */
  startGap: number;
  /** Direction lines on the vehicle marker (map). */
  hlTurn: boolean;
  /** Hover a vehicle on the map for mode, altitude, speed, battery and GPS. */
  hlTooltip: boolean;
  /** Wind arrow and speed beside the active vehicle on the map. */
  mapWind: boolean;
  /** Vehicle icons on the map: coloured outline on dark glass, or filled silhouette. */
  vehicleIconStyle: VehicleIconStyle;
  /** Size of vehicle icons on the map, unless the vehicle has its own (vehicleMeta). */
  vehicleIconSize: IconSize;
  /** Label above each vehicle on the map: never, with a fleet (or a named vehicle), or always. */
  vehicleLabel: LabelShow;
  /** What the label shows, in LABEL_FIELDS order, then script values (`nv:name`). */
  vehicleLabelFields: LabelChoice[];
  hlHeading: boolean;
  hlNav: boolean;
  hlTarget: boolean;
  hlCog: boolean;
  /** Line length on screen, px. */
  hlLength: number;
  /** The small key naming each direction line's colour, on the map. Off by default (was hlLegend, on). */
  hlLegendShow: boolean;
  /** Which other fleet vehicles get the lines too. */
  hlFleet: "off" | "selected" | "all";
  /** Width of the right-side (flight) drawers, px (shared by every one of them). */
  drawerWidth: number;
  /** Width of the left-side (app) drawers, px. */
  appDrawerWidth: number;
  /** Servo/relay names and PWM limits per vehicle, by system id. */
  outputs: Record<string, OutputsCfg>;
  /** Servo/Relay drawer: list motor and control-surface outputs too. */
  outputsShowAll: boolean;
  /** Plan map: the cursor info box (distances, bearing, position, ground). */
  cursorInfo: boolean;
  /** Where the box sits: next to the cursor, or in a corner of the map. */
  cursorInfoPos: "follow" | "tl" | "tr" | "bl" | "br";
  /** How positions are written on the map readouts. */
  coordFormat: CoordFormat;
}

export const DEFAULT_SETTINGS: Settings = {
  theme: "dark",
  lastLink: "udpin:0.0.0.0:14550",
  videoUrl: "udp://0.0.0.0:5600",
  videoAutoStart: false,
  hudOverVideo: "full",
  mapProvider: "osm",
  mapType: "street",
  mapDark: false,
  elevationProvider: "terrain-tiles",
  terrainServe: true,
  mapTokens: { mapbox: "", esri: "", maptiler: "", vworld: "" },
  mapboxAccount: "",
  mapboxStyle: "",
  customTileUrl: "",
  customTileAttribution: "",
  tileCacheDiskMb: 1024,
  tileCacheMemMb: 128,
  mapShadeUncached: "offline",
  takeoffAlt: 10,
  defaultWpAlt: 30,
  subWpAlt: 0,
  logOpen: true,
  logH: 132,
  gadgets: [],
  gadgetGroups: [],
  videoAuto: true,
  recentVideo: [],
  videoTiles: [],
  minimized: [],
  mainView: "map",
  hud: DEFAULT_HUD,
  videoDecoder: "auto",
  videoLowLatency: true,
  videoWindowHud: false,
  videoWindowHudFor: {},
  videoAspect: {},
  videoNames: {},
  videoVehicle: {},
  videoStats: [],
  videoAudio: [],
  videoVolume: 1,
  videoTapAim: {},
  videoSource: {},
  recordFormat: "mp4",
  recordAutoDelete: false,
  recordMaxGB: 20,
  teleCard: null,
  startScreen: true,
  teleStrip: true,
  teleFields: DEFAULT_TELE_FIELDS,
  teleSize: "normal",
  gadgetBoardPos: null,
  cockpits: [],
  activeCockpit: null,
  panelTemplates: [],
  mainPanel: null,
  hudPanel: null,
  fleetPanel: null,
  hudPinned: false,
  videoFollowsActive: true,
  videoMaxStreams: 6,
  videoAutoShown: [],
  planOpen: true,
  planMode: "height",
  profileH: 260,
  planH: 300,
  planSpeed: 10,
  defaultFrame: 3,
  recentLinks: [],
  uavcastDrones: [],
  linkNames: {},
  highLatencyLinks: [],
  linkVideoUrls: [],
  linkVideoCams: [],
  linkVideoRestore: [],
  connectTab: "nearby",
  autoConnect: true,
  updateCheck: true,
  updateChannel: "stable",
  proximityMap: true,
  adsbShow: true,
  adsbLabels: true,
  adsbSource: "off",
  adsbHost: "127.0.0.1",
  adsbPort: 30003,
  adsbRadiusKm: 50,
  ognOn: false,
  ognRadiusKm: 60,
  ognNames: true,
  adsbWarnDist: 1000,
  adsbWarnAlt: 150,
  adsbAdvDist: 3000,
  adsbAdvAlt: 300,
  virtualSticks: false,
  virtualThrottleCentre: true,
  virtualStickScale: 1,
  virtualStickOpacity: 1,
  viewOnly: false,
  gcsSysid: 255,
  gcsHeartbeat: true,
  mavForward: false,
  mavForwardHost: "localhost:14445",
  cotOut: false,
  cotTarget: "239.2.3.1:6969",
  cotCallsign: "UAV",
  cotAffiliation: "f",
  paired: [],
  vehicleMeta: {},
  groups: [],
  rtlBase: 30,
  rtlStep: 5,
  takeoffStep: 3,
  startGap: 0,
  hlTurn: true,
  hlTooltip: true,
  mapWind: true,
  vehicleIconStyle: "outline",
  vehicleIconSize: "m",
  vehicleLabel: "fleet",
  vehicleLabelFields: DEFAULT_LABEL_FIELDS,
  hlHeading: true,
  hlNav: true,
  hlTarget: true,
  hlCog: true,
  hlLength: 110,
  hlLegendShow: false,
  hlFleet: "selected",
  drawerWidth: 340,
  appDrawerWidth: 340,
  outputs: {},
  outputsShowAll: false,
  cursorInfo: true,
  cursorInfoPos: "follow",
  coordFormat: "dec",
};

/** Settings saved by older versions: the single tile URL became a provider. */
export function migrateSettings(s: Settings & { tileUrl?: string; tileAttribution?: string; adsbSbs?: boolean; hlLegend?: boolean }): Settings {
  // hlLegend (on by default) became hlLegendShow (off by default): drop the old saved value.
  const { tileUrl, tileAttribution, adsbSbs, hlLegend: _hlLegend, ...r } = s;
  const rest = { ...r, mapTokens: { ...DEFAULT_SETTINGS.mapTokens, ...r.mapTokens } };
  // The SBS on/off switch became a source picker.
  if (adsbSbs && rest.adsbSource === "off") rest.adsbSource = "sbs";
  if (!tileUrl) return rest;
  if (tileUrl.includes("opentopomap")) return { ...rest, mapProvider: "opentopomap", mapType: "terrain" };
  if (tileUrl.includes("tile.openstreetmap.org")) return rest;
  return { ...rest, mapProvider: "custom", mapType: "custom", customTileUrl: tileUrl, customTileAttribution: tileAttribution ?? "" };
}

/** The settings saved right now, as any window last wrote them. */
export function savedSettings(): Partial<Settings> {
  try {
    const raw = localStorage.getItem("mavcraft.settings");
    return raw ? migrateSaved(JSON.parse(raw) as Partial<Settings>) : {};
  } catch {
    return {};
  }
}

/** Keys only older versions wrote; migrateSettings turns them into today's settings. */
const LEGACY_KEYS = ["tileUrl", "tileAttribution", "adsbSbs", "hlLegend"];

/**
 * Saved settings as they are migrated on load. Without this, the next save
 * merged the raw keys back: the old keys stayed in storage, so the migration ran
 * again on every start (SBS came back after picking Off), and the raw values
 * undid what it had set (a custom tile URL lost its provider).
 */
export function migrateSaved(raw: Partial<Settings>): Partial<Settings> {
  if (!LEGACY_KEYS.some((k) => k in raw)) return raw;
  const m = migrateSettings({ ...DEFAULT_SETTINGS, ...raw } as Settings) as unknown as Record<string, unknown>;
  const d = DEFAULT_SETTINGS as unknown as Record<string, unknown>;
  // Keys the save had, and keys the migration set; not every default.
  return Object.fromEntries(Object.entries(m).filter(([k, v]) => k in raw || v !== d[k])) as Partial<Settings>;
}

function loadSettings(): Settings {
  try {
    const raw = localStorage.getItem("mavcraft.settings");
    if (raw) return migrateSettings({ ...DEFAULT_SETTINGS, ...JSON.parse(raw) });
  } catch {
    /* storage unavailable */
  }
  return DEFAULT_SETTINGS;
}

export type GadgetKind = "dial" | "readout" | "bar" | "spark" | "buttons" | "quick" | "payload" | "delivery" | "proximity" | "battery" | "dive" | "flight" | "weather" | "attitude" | "gauge" | "compass" | "turn" | "clock" | "plugin";

/** A direct link camera by its drone and number (0-based), and the local URL it played on. */
export interface LinkCam {
  url: string;
  id: string;
  n: number;
}

/** Where a direct link camera was shown: the Fly panel ("main"), a card (its spot, size and whether minimized) or its own window. */
export interface LinkCamPlace {
  id: string;
  n: number;
  place: "main" | "tile" | "window";
  x?: number;
  y?: number;
  w?: number;
  min?: boolean;
  /** A window: with the HUD over the video. */
  hud?: boolean;
}

export interface GadgetCfg {
  id: string;
  kind: GadgetKind;
  field: string;
  /** A plugin gadget: "<plugin id>/<gadget id>" (kind "plugin"). */
  plugin?: string;
  /** A plugin gadget's own settings, which the plugin reads and saves (8 KB at most). */
  pluginCfg?: unknown;
  x: number;
  y: number;
  w: number;
  h: number;
  min?: number;
  max?: number;
  warn?: number;
  crit?: number;
  /** Graph: seconds of history shown (default 30). */
  span?: number;
  /** Set while the gadget sits on the gadget board window ("map": the map window), not the Fly view. */
  board?: string;
  /** Where it was on the Fly view before it was popped out, to return it there. */
  home?: { x: number; y: number };
  /** Where it was in the map window the last time it was there. */
  mapAt?: { x: number; y: number };
  /** A map window gadget shown on the Fly view while the map is docked: it goes back to the map window when that pops out. */
  fromMap?: boolean;
  /** Position and size are fixed: no dragging or resizing. */
  locked?: boolean;
  /** Control panel ("buttons"): its action buttons, in order. */
  buttons?: ActionButton[];
  /** Control panel: columns (absent: up to 3). Flight controls: columns when `flow` is "grid" (absent: 2). */
  cols?: number;
  /** Flight controls: how its buttons are laid out (absent: "row"). */
  flow?: "row" | "column" | "grid";
  /** Control panel and Flight controls: a small heading. */
  title?: string;
  /**
   * Flight controls ("flight"): this gadget's own button lists, per kind of
   * vehicle (a missing kind has none). Absent: the gadget uses the shared
   * lists in the flightBar prefs, as the first Flight controls gadget does.
   */
  flightLayouts?: Partial<Record<FlightGroup, BarEntry[]>>;
  /** Flight controls and groups: how the title is drawn (default "inline"). */
  titleStyle?: TitleStyle;
  /** Flight controls and groups: the title's colour (an ACCENTS key; default the theme colour). */
  titleColor?: string;
  /** Control panel: the template it was opened from or saved as. */
  template?: string;
  /** Quick values ("quick"): the values shown, in order (gadget field keys). */
  fields?: string[];
  /** Proximity radar: north up instead of nose up. Its fixed range is `max`. */
  northUp?: boolean;
  /** Background, text, colour and scale look (lib/gadgetLook.ts). */
  look?: GadgetLook;
  /** Round instruments (attitude, gauge, compass, turn, clock): their options (lib/instruments.ts). */
  inst?: InstOpts;
  /** Control panel: its own width/height from before set button sizes fitted it, given back when they are cleared. */
  fitFrom?: { w?: number; h?: number };
}

export interface Cockpit {
  id: string;
  name: string;
  /** Inner window size, CSS px. */
  w: number;
  h: number;
  gadgets: GadgetCfg[];
  /** Its gadget groups (lib/gadgetGroups.ts), without a board. */
  groups?: GadgetGroup[];
}

export interface Toast {
  id: number;
  kind: "info" | "ok" | "warn" | "error";
  text: string;
  /** Shown again while still up: how many times in all. */
  count: number;
  /** Its row in the Messages panel (a click opens it there). */
  item?: number;
  /** For its right-click menu (silence): the text as it is matched, its vehicle and MAVLink severity. */
  raw: string;
  sysid: number | null;
  severity: number;
  /** An autopilot text (its pop-ups follow the autopilot setting). */
  autopilot?: boolean;
  /** Texts folded into one card (one vehicle's "PreArm: …" checks): its key and heading. */
  group?: string;
  title?: string;
  /** The card's texts in arrival order; one that stops repeating drops out. */
  lines?: ToastLine[];
  /** Last seen, ms (a repeat refreshes it in place). */
  at?: number;
  /** One button on the card, such as Undo; it closes the card. */
  action?: ToastAction;
  /** Its producer marked it a safety alarm (link lost, battery, alert rules), whatever its severity or words. */
  alarm?: boolean;
}

export interface ToastAction {
  label: string;
  run: () => void;
}
/** A pop-up with a button stays at least this long, s: time to read it and get there. */
const TOAST_ACTION_SEC = 10;

/** One text inside a grouped pop-up. */
export interface ToastLine {
  text: string;
  raw: string;
  item?: number;
  severity: number;
  /** Last seen, ms. */
  at: number;
}

/** A grouped text not sent again for this long is no longer current (ArduPilot repeats failing checks every 30 s). */
export const TOAST_LINE_TTL = 40_000;
/** Pop-ups kept, newest last; the Fly view shows the last TOAST_VISIBLE of them and "+N more". */
const TOAST_KEEP = 8;
export const TOAST_VISIBLE = 3;
const KIND_OF = (sev: number): Toast["kind"] => (sev <= 3 ? "error" : sev === 4 ? "warn" : "info");

export interface ToastOptions {
  /** Its message in the log already (an autopilot text); otherwise warnings and errors are logged here. */
  item?: number;
  source?: Source;
  sysid?: number | null;
  /** The pop-up setting to apply instead of the app one (autopilot texts have their own). */
  popupFrom?: PopupFrom;
  /** The text that mutes and silences match, when the pop-up shows it differently (a fleet vehicle's name in front). */
  raw?: string;
  /** MAVLink severity, when finer than the kind (an autopilot emergency vs error). */
  severity?: number;
  /** Fold into one card with other texts of this key: the card's heading and this text's line. */
  group?: { key: string; title: string; line: string };
  /** A safety alarm whatever its words or language (battery, link lost, alert rules): shown in the slim Fleet/Messages windows too. */
  alarm?: boolean;
  /** Says that `sysid`'s link is lost: no longer current once that vehicle is heard again ("satellite": on its main link). */
  linkLoss?: boolean | "satellite";
  /** Says that `sysid`'s battery is low: Messages shows the battery as it is now instead while it stays low. */
  battery?: boolean;
  /** One button on the card, such as Undo. Not for grouped cards. */
  action?: ToastAction;
}

export interface AppStore {
  // link
  connected: boolean;
  videoSources: VideoSource[];
  videoDetecting: boolean;
  /** Right-click menu for the HUD / video, at screen coordinates. */
  videoMenu: { x: number; y: number; url?: string } | null;
  /** Streams that more than one sender pushes to (UDP), by URL: who sends, who is shown. */
  videoSenders: Record<string, VideoSources>;
  /** What each playing stream's view knows about its sound (has any, playing, problem), by URL; for the sound buttons. */
  videoSound: Record<string, SoundInfo>;
  /** The decoder each playing stream in this window really uses, by URL (Video drawer > Decoding, stats card). */
  videoDecoders: Record<string, DecoderInUse>;
  /** Streams being recorded, by URL: when it started and the file. */
  recording: Record<string, { since: number; path: string }>;
  /** Streams other windows are recording (shared by lib/windowBridge.ts). */
  recordingElsewhere: Record<string, { since: number; path: string }>;
  /** Streams showing in their own window. */
  detached: string[];
  /** "Add camera view" popover, at screen coordinates. */
  addCamera: { x: number; y: number } | null;
  /** The HUD is open in its own window, so the HUD in this window steps aside. */
  hudDetached: boolean;
  /** Windows showing the HUD (by label) that stopped answering: the HUD shows here again (lib/hudGuard.ts). */
  hudStale: string[];
  /** The Fly map is open in its own window, so the Fly view shows video or the HUD in its place. */
  mapDetached: boolean;
  /** Found cameras the user waved away this session (not offered again). */
  videoDismissed: string[];
  /** e.g. "0.1.0" and the build's short git hash. */
  version: { version: string; git: string } | null;
  /** Auto-detect is probing links. */
  searching: boolean;
  linkUrl: string | null;
  demo: boolean;
  vehicleSeen: boolean;
  vehicleLost: boolean;
  /** What is on screen is older than STALE_MS (no telemetry reaching the UI, or no heartbeat). */
  telemetryStale: boolean;
  /** The link failed and is being reopened (the vehicle and its data are kept). */
  reconnecting: { url: string; attempt: number } | null;
  // vehicle
  t: Telemetry | null;
  /** The active vehicle's modes (from `profile`; empty while its type is unknown or changing). */
  modes: FlightMode[];
  /** The active vehicle's kind, modes and command meanings, as the core reads them. */
  profile: VehicleProfile | null;
  /** The HUD layout editor, open over this window: the edited HUD's shape and whether it sits over video. */
  hudEdit: { aspect: number; transparent: boolean } | null;
  messages: StatusText[];
  // params
  params: Record<string, Param>;
  /** Firmware defaults by name, where the vehicle reports them. */
  paramDefaults: Record<string, number>;
  /** Parameters written since connecting. */
  paramsChanged: Record<string, true>;
  /** What was changed from here on this drone, now or in an earlier session. */
  paramEdits: Record<string, ParamEdit>;
  paramProgress: { received: number; total: number } | null;
  /** The vehicle whose parameters `params` holds; null until they are all here. */
  paramsOf: number | null;
  // mission (editor copy; item 0 is home for ArduPilot)
  mission: MissionItem[];
  missionDirty: boolean;
  missionProgress: { op: string; done: number; total: number } | null;
  selectedWp: number | null;
  paramFilter: string;
  /** The open page in the Setup view. */
  setupPage: string;
  // UI
  view: View;
  /** The open flight drawer (right rail). */
  drawer: DrawerId | null;
  drawerPinned: boolean;
  /** The open app drawer (left rail): Connections, Logs, App or Help. */
  appDrawer: DrawerId | null;
  appDrawerPinned: boolean;
  paletteOpen: boolean;
  /** The keyboard shortcuts dialog (opened by ?, the Help drawer or the palette). */
  shortcutsOpen: boolean;
  videoState: string;
  /** The last recording stopped on an error; cleared when a recording starts. */
  recordFailed: boolean;
  videoDetail: string | null;
  toasts: Toast[];
  settings: Settings;
  /** ADS-B: the SBS client, how many aircraft, and the most urgent threat. */
  sbs: SbsStatus | null;
  /** The internet traffic source. */
  net: NetStatus | null;
  /** The Open Glider Network feed. */
  ogn: OgnStatus | null;
  trafficCount: number;
  trafficThreat: TrafficTarget | null;
  /** The aircraft picked on the map (ICAO) and its latest data, for the details panel. */
  trafficSel: string | null;
  trafficSelTarget: TrafficTarget | null;
  /** Demo traffic is running (from the core). */
  trafficDemo: boolean;

  set: (p: Partial<AppStore>) => void;
  setSettings: (p: Partial<Settings>) => void;
  toast: (kind: Toast["kind"], text: string, o?: ToastOptions) => void;
  dismissToast: (id: number) => void;
  /** Take texts out of the pop-ups (a grouped card keeps its other lines). */
  dropToastLines: (match: (raw: string, sysid: number | null) => boolean) => void;
  /** Open a drawer on its own side, or close it if it is already open. */
  openDrawer: (d: DrawerId) => void;
  /** Open a drawer on its own side (no toggle). */
  showDrawer: (d: DrawerId) => void;
  /** Close the unpinned drawers on both sides (when leaving for another view). */
  closeUnpinnedDrawers: () => void;
}

/**
 * The active vehicle's telemetry, or null while none has been heard: the core
 * streams an empty state then (id 0, every value 0), which reads like a
 * vehicle at 0 V with no GPS. A lost vehicle keeps its last values.
 */
export const heardTelemetry = (s: Pick<AppStore, "connected" | "vehicleSeen" | "t">) => (s.connected && s.vehicleSeen ? s.t : null);

let toastId = 0;
const toastTimers = new Map<number, ReturnType<typeof setTimeout>>();
const pruneTimers = new Map<number, ReturnType<typeof setTimeout>>();

/** A grouped card after its lines changed: kind, severity and the text its menu silences follow the lines left. */
function withLines(x: Toast, lines: ToastLine[]): Toast {
  const worst = Math.min(...lines.map((l) => l.severity));
  const last = lines.reduce((a, b) => (b.at >= a.at ? b : a));
  return { ...x, lines, kind: KIND_OF(worst), severity: worst, raw: last.raw, item: last.item };
}

/** Drop a grouped card's lines when they stop repeating, even if nothing else arrives (pop-ups that stay until closed too). */
function pruneLater(id: number) {
  clearTimeout(pruneTimers.get(id));
  const x = useApp.getState().toasts.find((y) => y.id === id);
  if (!x?.lines?.length) return;
  const due = Math.min(...x.lines.map((l) => l.at)) + TOAST_LINE_TTL - Date.now();
  pruneTimers.set(
    id,
    setTimeout(() => {
      pruneTimers.delete(id);
      const s = useApp.getState();
      const cur = s.toasts.find((y) => y.id === id);
      if (!cur?.lines) return;
      const now = Date.now();
      const lines = cur.lines.filter((l) => now - l.at < TOAST_LINE_TTL);
      if (!lines.length) return s.dismissToast(id);
      if (lines.length !== cur.lines.length) useApp.setState({ toasts: s.toasts.map((y) => (y.id === id ? withLines(y, lines) : y)) });
      pruneLater(id);
    }, Math.max(0, due) + 50),
  );
}

export const useApp = create<AppStore>((set, get) => ({
  connected: false,
  videoSources: [],
  videoDetecting: false,
  videoMenu: null,
  videoSenders: {},
  videoSound: {},
  videoDecoders: {},
  recording: {},
  recordingElsewhere: {},
  detached: [],
  addCamera: null,
  hudDetached: false,
  hudStale: [],
  mapDetached: false,
  videoDismissed: [],
  version: null,
  searching: false,
  linkUrl: null,
  demo: false,
  vehicleSeen: false,
  vehicleLost: false,
  telemetryStale: false,
  reconnecting: null,
  t: null,
  modes: [],
  profile: null,
  hudEdit: null,
  messages: [],
  params: {},
  paramDefaults: {},
  paramsChanged: {},
  paramEdits: {},
  paramProgress: null,
  paramsOf: null,
  mission: [],
  missionDirty: false,
  missionProgress: null,
  selectedWp: null,
  paramFilter: "",
  setupPage: "frame",
  view: "fly",
  drawer: null,
  drawerPinned: false,
  appDrawer: null,
  appDrawerPinned: false,
  paletteOpen: false,
  shortcutsOpen: false,
  videoState: "video.off",
  recordFailed: false,
  videoDetail: null,
  toasts: [],
  settings: loadSettings(),
  sbs: null,
  net: null,
  ogn: null,
  trafficCount: 0,
  trafficThreat: null,
  trafficSel: null,
  trafficSelTarget: null,
  trafficDemo: false,

  set: (p) => set(p),
  setSettings: (p) => {
    // Merge onto what is saved now, from any window: a window with an older copy
    // then only writes the keys it changes, and cannot bring back what was closed.
    const settings = { ...get().settings, ...savedSettings(), ...p };
    try {
      localStorage.setItem("mavcraft.settings", JSON.stringify(settings));
    } catch {
      /* ignore */
    }
    set({ settings });
  },
  toast: (kind, text, o) => {
    const severity = o?.severity ?? TOAST_SEVERITY[kind];
    // Warnings and errors go to the Messages panel too, so a pop-up can open its row.
    let item = o?.item;
    if (item === undefined && severity <= 4) item = useMessageLog.getState().add({ severity, text, source: o?.source ?? "app", sysid: o?.sysid ?? null, ...(o?.raw && o.raw !== text ? { raw: o.raw } : {}), ...(o?.linkLoss ? { linkLoss: o.linkLoss === "satellite" ? o.linkLoss : ("now" as const) } : {}), ...(o?.battery ? { battery: true as const } : {}) }).id;
    const prefs = useMessagePrefs.getState();
    const raw = o?.raw ?? text;
    const sysid = o?.sysid ?? null;
    // Pop-ups turned off or below the level: listed above only. A safety alarm
    // from an armed vehicle pops up whatever the setting (never hidden in flight).
    const pops = popsUp(severity, o?.popupFrom ?? prefs.popupFrom) || mustPopUp(severity, raw, sysid);
    // Silenced for a while: listed above, but no pop-up.
    if (!pops || isMuted(raw) || findSilence(raw, sysid)) return;
    // The Fleet and Messages windows: only alarms, in a strip under their rows (lib/slimToasts.ts).
    if (SLIM && !keepInSlim(severity, raw, o?.source, o?.alarm)) return;
    // Not grouped in the slim windows: each alarm sorts, opens and closes on its own there.
    const g = SLIM ? undefined : o?.group;
    // The same text (or group) while it is still up: update it instead of stacking a copy.
    // Not one with a button: each button does its own thing.
    const same = g ? get().toasts.find((x) => x.group === g.key) : o?.action ? undefined : get().toasts.find((x) => !x.group && !x.action && x.kind === kind && x.text === text);
    const id = same ? same.id : ++toastId;
    let next: Toast;
    if (g) {
      // One card per vehicle and kind of text: a repeat refreshes its line in
      // place, a new text adds a line, a text not repeated lately drops out.
      const now = Date.now();
      const line: ToastLine = { text: g.line, raw, item, severity, at: now };
      const old = (same?.lines ?? []).filter((l) => l.raw === raw || now - l.at < TOAST_LINE_TTL);
      const at = old.findIndex((l) => l.raw === raw);
      const lines = at >= 0 ? old.map((l, i) => (i === at ? line : l)) : [...old, line];
      const worst = Math.min(...lines.map((l) => l.severity));
      next = { id, kind: KIND_OF(worst), text: g.title || g.line, count: (same?.count ?? 0) + 1, item, raw, sysid, severity: worst, group: g.key, title: g.title, lines, at: now, ...(o?.source === "autopilot" ? { autopilot: true } : {}), ...(o?.alarm || same?.alarm ? { alarm: true } : {}) };
    } else {
      next = { id, kind, text, count: same ? same.count + 1 : 1, item: item ?? same?.item, raw, sysid, severity, at: Date.now(), ...(o?.source === "autopilot" ? { autopilot: true } : {}), ...(o?.alarm ? { alarm: true } : {}), ...(o?.action ? { action: o.action } : {}) };
    }
    // A group that gains a text or gets worse comes to the front of the stack again
    // (a repeat keeps its place, so the stack doesn't shuffle every 30 s).
    const promote = !!same && !!g && (next.lines!.length > (same.lines?.length ?? 0) || next.severity < same.severity || !same.lines?.some((l) => l.raw === raw));
    set({ toasts: same && !promote ? get().toasts.map((x) => (x.id === id ? next : x)) : [...get().toasts.filter((x) => x.id !== id).slice(1 - TOAST_KEEP), next] });
    if (g) pruneLater(id);
    clearTimeout(toastTimers.get(id));
    // 0 keeps every pop-up until it is closed.
    const base = toastSeconds(next.kind);
    const secs = base > 0 && next.action ? Math.max(base, TOAST_ACTION_SEC) : base;
    if (secs > 0) toastTimers.set(id, setTimeout(() => get().dismissToast(id), secs * 1000));
  },
  dropToastLines: (match) => {
    for (const x of get().toasts) {
      if (!x.lines) {
        if (match(x.raw, x.sysid)) get().dismissToast(x.id);
        continue;
      }
      const lines = x.lines.filter((l) => !match(l.raw, x.sysid));
      if (lines.length === x.lines.length) continue;
      if (!lines.length) get().dismissToast(x.id);
      else set({ toasts: get().toasts.map((y) => (y.id === x.id ? withLines(y, lines) : y)) });
    }
  },
  dismissToast: (id) => {
    clearTimeout(toastTimers.get(id));
    toastTimers.delete(id);
    clearTimeout(pruneTimers.get(id));
    pruneTimers.delete(id);
    set({ toasts: get().toasts.filter((t) => t.id !== id) });
  },
  openDrawer: (d) => {
    if (drawerSide(d) === "left") set({ appDrawer: get().appDrawer === d ? null : d });
    else set({ drawer: get().drawer === d ? null : d });
  },
  showDrawer: (d) => set(drawerSide(d) === "left" ? { appDrawer: d } : { drawer: d }),
  closeUnpinnedDrawers: () => {
    const s = get();
    set({ drawer: s.drawerPinned ? s.drawer : null, appDrawer: s.appDrawerPinned ? s.appDrawer : null });
  },
}));

// The Messages panel lists every autopilot text as it comes.
useApp.subscribe((s, prev) => {
  // Id 0 is no vehicle (telemetry not filled in yet): never list "Vehicle 0". Texts often come
  // before the telemetry, after a switch and at the start: the fleet list knows the vehicle by then
  // (and a late frame may still be the previous one's), or they get it with the first telemetry.
  if (s.messages !== prev.messages || (s.t?.sysid && !prev.t?.sysid)) syncAutopilot(s.messages, shownVehicle() ?? (s.t?.sysid || null));
});

export const useVehicle = <T,>(sel: (t: Telemetry) => T, fallback: T): T =>
  useApp((s) => (s.t ? sel(s.t) : fallback));

// Settings are shared by every window (Fly view, gadget board, video windows):
// pick up what another window saved, so no window overwrites it with a stale copy.
if (typeof window !== "undefined") {
  window.addEventListener("storage", (e) => {
    if (e.key !== "mavcraft.settings" || !e.newValue) return;
    try {
      useApp.setState({ settings: { ...useApp.getState().settings, ...JSON.parse(e.newValue) } });
    } catch {
      /* ignore */
    }
  });
}
