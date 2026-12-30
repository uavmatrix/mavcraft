// The AI assistant's tools. Every tool either READS a snapshot of the app
// (taken by context.ts before the request) or PROPOSES a change, which only
// becomes a card in the chat. No tool can write a parameter, send MAVLink,
// arm, change mode or upload a mission: the tools get plain data, not the
// app's functions, and this file imports nothing that talks to the vehicle.
// A proposal reaches the vehicle only when the user presses Write in
// MavCraft's own Params page (apply.ts stages it there). tools.test.ts and
// noVehicleAccess.test.ts hold this in place.
import type { Param, Telemetry } from "../core";
import { nameOf, resolveVehicle, type AiVehicle } from "./vehicles";

/** A vehicle's text (STATUSTEXT) and the vehicle it came from. */
export interface AiMessage {
  severity: number;
  text: string;
  detail?: string;
  sysid: number | null;
}
import { alreadyHas } from "../paramEdits";
import { docFor, valueLabel, valueList, bitList, type Doc, type Docs } from "../paramDocs";
import { checkValue } from "../px4";
import { BAUDS, baudRate, isMavlink, PROTOCOLS, portRows, setBits } from "../serialPorts";
import type { MissionItem } from "../core";
import { commandDef } from "../missionCommands";
import type { DrawerId } from "../store";
import type { AiShare } from "./settings";
import { featureById, matchScore, searchFeatures, type Target } from "./knowledge";
import type { SettingRow } from "./settingStores";
import { draftMission, type MissionDraft, type MissionRequest, type PlanContext } from "./missionPlan";
import { matchModes, modeRows } from "./modes";
import { buttonFloor, cleanButton, confirmAtLeast, CONFIRMS, ICONS, COLORS, type ActionButton, type Confirm } from "../actionButtons";
import { acceptsSetServo, isFlightCritical, servoFunctionName } from "../outputs";
import { FIELDS } from "../fields";
import { LOG_TOOLS } from "./logTools";
import { countArg } from "./args";
import { searchTopics, type Autopilot } from "./troubleshoot";

/** Everything a tool may look at, copied out of the stores (context.ts). */
export interface AiContext {
  vehicle: {
    /** Which vehicle on which link (context.vehicleKey); a proposal is bound to it. */
    id: string;
    /** The name MavCraft shows for it. */
    name: string;
    /** Its connection as the Connections drawer shows it. */
    link?: string;
    sysid: number;
    firmware: string | null;
    flavor?: string;
    class: string | null;
    armed: boolean;
    mode: string;
    /** e.g. "Copter-4.6" (ArduPilot docs release). */
    release: string | null;
    board: string | null;
  } | null;
  params: Record<string, Param>;
  defaults: Record<string, number>;
  docs: Docs | null;
  /** Texts from every vehicle, newest last, each with the system id that sent it. */
  messages: AiMessage[];
  /** Every drone the user knows by name: the fleet, open links and drones from earlier (vehicles.ts). */
  vehicles: AiVehicle[];
  /** Each connected drone's link URL by system id: binds a Show card to that drone. Never given to the model. */
  vehicleLinks: Record<number, string>;
  telemetry: Telemetry | null;
  /** MavCraft's own settings the assistant can change, with current values (appSettings.ts; empty without the settings share). */
  appSettings: SettingRow[];
  /** Settings rows the palette knows: drawer, label (in the user's language) and search words. */
  /** `plugin`: a built-in plugin's setting, shown on that plugin's page instead of in `drawer`. */
  settingsIndex: { drawer: DrawerId; label: string; kw?: string; plugin?: string; fold?: string }[];
  /** The active vehicle's flight modes (core profile), with the names the app shows. */
  modes: { name: string; label: string }[];
  /** The Plan view: mission, home, map area (only with the mission share). */
  plan: PlanContext | null;
  /** Control panels open on the Fly view: a new button can go into one of them. */
  panels: { id: string; title: string; buttons: string[] }[];
  /** The shown vehicle's health: arming checks, sensors, EKF, GPS, battery, link (context.ts healthOf). Null without the messages share. */
  health?: AiHealth | null;
  /** The log open in Log review, if any (logs share). */
  reviewLog?: string | null;
  share: AiShare;
}

/** The shown vehicle's state of health, as vehicle_health returns it. */
export interface AiHealth {
  canArm: boolean | null;
  /** Reasons it can't arm (PreArm texts, PX4 health checks), by component. */
  checks: { component: string; level: string; text: string; detail?: string; params?: string[] }[];
  /** PX4: which modes can be armed in. */
  armableModes?: { mode: string; canArm: boolean; current: boolean }[];
  /** SYS_STATUS sensors the autopilot reports unhealthy (or present but off). */
  sensorsBad: string[];
  sensorsOff: string[];
  ekf: { flags: number; velocity: number; posHoriz: number; posVert: number; compass: number } | null;
  vibration: { x: number; y: number; z: number } | null;
  gps: { fix: number; sats: number; hdop: number | null };
  battery: { voltage: number | null; current: number | null; remaining: number | null; cellMin?: number };
  link: { lossPct: number; msgsPerS: number; rssi?: number; remRssi?: number; rcRssi?: number; heartbeatAgeMs?: number; highLatency?: boolean };
  cpuLoad?: number;
  systemStatus?: number;
}

export type Proposal =
  | {
      kind: "param";
      /** The vehicle it was checked against; it can't be staged on another. */
      vehicle: string;
      name: string;
      from: number | null;
      to: number;
      /** Value names, e.g. "57600", when the docs have them. */
      fromLabel?: string;
      toLabel?: string;
      unit?: string;
      desc?: string;
      reboot: boolean;
      why: string;
      warnings: string[];
    }
  | {
      /** One of MavCraft's own settings (appSettings.ts), on this computer only. */
      kind: "setting";
      id: string;
      label: string;
      where: string;
      drawer?: DrawerId;
      from: string | number | boolean | null;
      fromLabel: string;
      to: string | number | boolean;
      toLabel: string;
      why: string;
      /** "now": applied when the answer arrives, with Undo. "apply": waits for the user's Apply (warnings and alarms). */
      change: "now" | "apply";
      /** Set when it was applied as the answer arrived. */
      applied?: boolean;
    }
  /** `fold`: the section the setting is in, where its label isn't unique in the drawer. */
  | { kind: "open"; drawer: DrawerId; label: string; plugin?: string; fold?: string }
  /** Make another connected drone the shown one, on the user's click (like a click in the Fleet panel). */
  | {
      kind: "vehicle";
      sysid: number;
      name: string;
      /** Its link: the card only acts while that drone is still on it, never on another drone that takes its id. */
      link: string;
    }
  /** A page or drawer of the app (knowledge.ts). */
  | { kind: "page"; target: Target; title: string; where: string }
  /** A Control panel button: added to the Fly view only on the user's click, then they review it in its editor. */
  | {
      kind: "button";
      /** The vehicle it was checked against (null: none connected); it is only added while that vehicle is shown. */
      vehicle: string | null;
      button: ActionButton;
      /** What the press sends, in words (English, from the tool's checks). */
      does: string[];
      /** An open panel to add it to, else a new one with this title. */
      into?: { id: string; title: string };
      title?: string;
      why: string;
      warnings: string[];
    }
  /** A drafted mission: becomes unsaved edits in the Plan view on the user's click. */
  | {
      kind: "mission";
      /** The vehicle shown when it was drafted (null: none); it is only put into that vehicle's plan. */
      vehicle: string | null;
      why: string;
      draft: MissionDraft;
      /** The airspace check's findings; checked false (or missing) when it didn't run. */
      airspace?: { conflicts: string[]; near: string[]; checked: boolean };
    };


export interface ToolDef {
  name: string;
  description: string;
  /** read: looks at the snapshot. propose: makes a card the user may act on. Nothing else exists. */
  kind: "read" | "propose";
  /** The share switch it needs ("always": vehicle basics and opening settings). */
  needs: keyof AiShare | "always";
  input_schema: { type: "object"; properties: Record<string, unknown>; required: string[]; additionalProperties: false };
}

export interface ToolResult {
  /** JSON given back to the model. */
  content: unknown;
  isError?: boolean;
  proposal?: Proposal;
}

/** What a drafted point may do besides flying there (missionPlan.ts PointActions). */
const POINT_ACTIONS = {
  hold_s: { type: "number", description: "Seconds to wait at the point (copters)." },
  servo: { type: "object", description: "Set a servo when the point is reached (ArduPilot DO_SET_SERVO), e.g. a payload release.", properties: { channel: { type: "integer" }, pwm: { type: "integer" } }, required: ["channel", "pwm"] },
};

const obj = (properties: Record<string, unknown>, required: string[] = []): ToolDef["input_schema"] => ({ type: "object", properties, required, additionalProperties: false });

export const TOOLS: ToolDef[] = [
  {
    name: "vehicle_health",
    description:
      "The shown vehicle's health now: can it arm and every reason it can't (ArduPilot PreArm texts, PX4 health and arming checks with the modes it may arm in), sensors the autopilot reports unhealthy, EKF variances and flags, vibration, GPS fix/satellites/HDOP, battery, link quality (loss %, messages per second, RSSI). Call it for 'why won't it arm', 'is it OK to fly', 'what's wrong with my drone' and before any diagnosis of the live vehicle.",
    kind: "read",
    needs: "messages",
    input_schema: { type: "object", properties: {}, required: [], additionalProperties: false },
  },
  {
    name: "changed_params",
    description: "Parameters on the shown vehicle that differ from their defaults (what the user or a setup changed), optionally only names containing some text. Good for 'what did I change', reviewing a setup, or comparing with a failing log.",
    kind: "read",
    needs: "params",
    input_schema: { type: "object", properties: { query: { type: "string" }, limit: { type: "integer" } }, required: [], additionalProperties: false },
  },
  {
    name: "troubleshoot",
    description:
      "Expert troubleshooting notes for a problem, from ArduPilot/PX4 documentation and field experience: usual causes (most likely first), what to check in MavCraft, live and in a log, the parameters involved, the fix, and pages to open. Covers: won't arm / PreArm and arming errors, compass, accel/gyro, GPS, EKF, vibration, crash investigation, unexpected RTL/Land/failsafes, battery, brownout, thrust loss/motor/ESC, flips on takeoff, toilet bowling, altitude problems, tuning/oscillation, RC, telemetry link, video, logging, missions, planes/VTOL, ACFLY. Call it with the user's words or the autopilot's message text before explaining a problem.",
    kind: "read",
    needs: "always",
    input_schema: { type: "object", properties: { query: { type: "string", description: "The problem in the user's words, or the autopilot's message text." } }, required: ["query"], additionalProperties: false },
  },
  {
    name: "list_vehicles",
    kind: "read",
    needs: "always",
    description:
      "Every drone the user knows in MavCraft, by the names the app shows: each vehicle in the fleet (name, other names such as the connection name or UAVcast board name, system id, connection, state, which one is shown, armed, mode, type), open connections where no vehicle has been heard, and drones from earlier that are not connected now (saved UAVcast drones, renamed connections, saved fleets). Call it whenever the user names a drone or asks about 'my drones'.",
    input_schema: obj({}),
  },
  {
    name: "get_vehicle",
    kind: "read",
    needs: "always",
    description:
      "One vehicle: name, system id, connection, state (connected, link lost, not connected), firmware (ardupilot/px4), autopilot flavour, class (copter, plane...), armed state, flight mode. Without `vehicle`: the shown vehicle (the one Setup, Parameters, Tools and the HUD show), with its parameter docs release. `vehicle`: the name the user used (any case), or a system id.",
    input_schema: obj({ vehicle: { type: "string", description: "The drone's name as the user said it (e.g. 'Egeland', 'DF3'), or its system id." } }),
  },
  {
    name: "find_params",
    kind: "read",
    needs: "params",
    description:
      "Search the vehicle's parameters by name (prefix or part, e.g. SERIAL0_, BATT, FS_THR) or by words in their documentation (e.g. 'battery failsafe'). Returns name, current value, value name, unit and short description. Use before proposing a change.",
    input_schema: obj({ query: { type: "string" }, limit: { type: "integer", minimum: 1, maximum: 60 } }, ["query"]),
  },
  {
    name: "param_details",
    kind: "read",
    needs: "params",
    description: "Full documentation of one parameter: description, unit, range, allowed values or bits, whether a reboot is needed, read-only, current and default value.",
    input_schema: obj({ name: { type: "string" } }, ["name"]),
  },
  {
    name: "serial_ports",
    kind: "read",
    needs: "params",
    description: "ArduPilot serial ports: SERIALn protocol, baud (code and rate) and options, as on Setup > Serial ports. SERIAL0 is normally the USB port.",
    input_schema: obj({}),
  },
  {
    name: "recent_messages",
    kind: "read",
    needs: "messages",
    description:
      "The latest messages (STATUSTEXT) from the drones, newest last, each with the vehicle's name and system id and its severity (0 emergency ... 7 debug). PreArm reasons show up here. Pass `vehicle` (name or system id) to get only that drone's messages, e.g. when the user asks why one drone won't arm.",
    input_schema: obj({ vehicle: { type: "string" }, limit: { type: "integer", minimum: 1, maximum: 80 } }),
  },
  {
    name: "live_telemetry",
    kind: "read",
    needs: "telemetry",
    description: "A snapshot of live telemetry: attitude (degrees), speeds, altitude (alt_rel is above home), position, GPS (gps_fix 3 is a 3D fix, 5 and 6 RTK), battery, link quality.",
    input_schema: obj({}),
  },
  {
    name: "find_settings",
    kind: "read",
    needs: "always",
    description:
      "Search everything in MavCraft: its pages and features (Setup pages such as Flight modes and Joystick, Tools pages, drawers, Fly view gadgets and buttons, Plan view tools) with where they are and how they are used step by step, plus MavCraft's own settings. Each setting comes with its id, exact label, full path, current value and EVERY allowed value with the label the app shows, so you never guess an option name. Use it for every 'how do I / where is / can MavCraft / change / move / turn on' question before answering; never say MavCraft lacks something without searching.",
    input_schema: obj({ query: { type: "string", description: "A few keywords, e.g. 'joystick button mode', 'survey grid', 'battery failsafe'." } }, ["query"]),
  },
  {
    name: "vehicle_modes",
    kind: "read",
    needs: "always",
    description:
      "The connected vehicle's own flight modes (ArduPilot, PX4 or ACFLY names, as the app shows them) with what each does, and, given a word such as 'cruise' or 'position hold', which of its modes that means. ACFLY: also the MFunc_Bt1AFn value that puts a mode on the mode switch. Use before naming a mode.",
    input_schema: obj({ query: { type: "string", description: "Optional: the mode the user asked for, in their words." } }),
  },
  {
    name: "propose_param_change",
    kind: "propose",
    needs: "params",
    description:
      "Suggest a new value for one vehicle parameter. This does NOT change anything: it shows the user a card with old and new value, and the change reaches the vehicle only if the user stages it in the Params page and presses Write. Give the value exactly as stored (e.g. SERIAL0_BAUD 57 for 57600). Call once per parameter.",
    input_schema: obj({ name: { type: "string" }, value: { type: "number" }, why: { type: "string", description: "One short sentence for the card." } }, ["name", "value", "why"]),
  },
  {
    name: "change_setting",
    kind: "propose",
    needs: "settings",
    description:
      "Change one of MavCraft's own settings (id and allowed values from find_settings). These live on this computer and never reach the vehicle. Settings marked change 'now' are changed at once and the user gets a card with Undo; those marked 'apply' (they decide whether warnings are seen or heard) wait for the user to press Apply on the card. Use it whenever the user asks to change, move, show, hide, turn on or off something that is one of these settings, instead of giving manual steps. Call once per setting.",
    input_schema: obj(
      {
        id: { type: "string", description: "The setting's id from find_settings, e.g. messages.position." },
        value: { type: ["string", "number", "boolean"], description: "One of its option values (e.g. 'top'), true/false, or a number in its range." },
        why: { type: "string", description: "One short sentence for the card." },
      },
      ["id", "value", "why"],
    ),
  },
  {
    name: "show_setting",
    kind: "propose",
    needs: "always",
    description: "Offer the user a button that opens the drawer where a MavCraft setting lives and highlights it (label from find_settings). Use when they ask where something is, or for settings change_setting can't change (keys, hosts, lists).",
    input_schema: obj({ label: { type: "string" } }, ["label"]),
  },
  {
    name: "open_page",
    kind: "propose",
    needs: "always",
    description: "Give the user a button that opens a MavCraft page or drawer (id from find_settings, e.g. setup.joystick, setup.modes, view.plan). Use it with every how-to answer that points to a page.",
    input_schema: obj({ id: { type: "string" } }, ["id"]),
  },  {
    name: "show_vehicle",
    kind: "propose",
    needs: "always",
    description:
      "Offer a button that makes another connected drone the shown one in MavCraft (the HUD, Setup, Parameters and Tools then show it), exactly like clicking it in the Fleet panel: its parameters load, MavCraft asks it for full-rate telemetry, and a log stream running from the shown drone stops. It arms, commands and changes nothing on a drone. Parameters, parameter docs and live telemetry are read only from the shown drone: use this when the user asks about the parameters or setup of a drone that isn't shown.",
    input_schema: obj({ vehicle: { type: "string", description: "The drone's name or system id." } }, ["vehicle"]),
  },

  {
    name: "propose_button",
    kind: "propose",
    needs: "always",
    description:
      "Prepare a button for the Fly view's Control panel gadget (e.g. 'Drop load' that sets servo 10 to its release PWM, a relay, a flight mode, Return, Land, Take photo). This does NOT add it by itself: the user sees a card with the button and presses 'Add to Fly view'; MavCraft then puts it in a Control panel on the Fly view (a new one, or the panel given in `panel`) and opens its editor so they can check it. Pressing the button later sends the command, with its confirmation. Servo and relay buttons work on ArduPilot only. For a payload drop use type servo with the release PWM and a toggle back to the closed PWM, and confirm 'hold' or 'slide'. Call once per button.",
    input_schema: obj(
      {
        label: { type: "string", description: "Short text on the button, e.g. 'Drop load'." },
        action: {
          type: "object",
          description: "What a press sends. type servo: channel 1-16 and pwm 800-2200. relay: instance 0-15 (Relay 1 is 0) and state on/off/toggle. mode: mode (the vehicle's own name from vehicle_modes). takeoff: alt m. speed: speed m/s. Others: rtl, land, hold, mission, camera.",
          properties: {
            type: { type: "string", enum: ["servo", "relay", "mode", "rtl", "land", "hold", "mission", "takeoff", "speed", "camera"] },
            channel: { type: "integer" },
            pwm: { type: "integer" },
            instance: { type: "integer" },
            state: { type: "string", enum: ["on", "off", "toggle"] },
            mode: { type: "string" },
            alt: { type: "number" },
            speed: { type: "number" },
          },
          required: ["type"],
        },
        toggle_back: {
          type: "object",
          description: "Optional second action every other press (e.g. the servo's closed PWM to reload), with its own label.",
          properties: { pwm: { type: "integer" }, state: { type: "string", enum: ["on", "off"] }, mode: { type: "string" }, label: { type: "string" } },
        },
        confirm: { type: "string", enum: CONFIRMS, description: "none, click (second click), hold (press and hold) or slide. Never below what MavCraft requires for the action." },
        color: { type: "string", enum: Object.keys(COLORS) },
        icon: { type: "string", enum: [...ICONS] },
        panel: { type: "string", description: "Id of an open Control panel (from find_settings' panels) to add it to; leave out for a new panel." },
        panel_title: { type: "string", description: "Heading for a new panel, e.g. 'Payload'." },
        why: { type: "string", description: "One short sentence for the card." },
      },
      ["label", "action", "why"],
    ),
  },
  {
    name: "plan_context",
    kind: "read",
    needs: "mission",
    description: "The Plan view: the mission being edited (rows with command, position, height), home, the area the map shows (centre and width), the vehicle's position if shared, the vehicle the plan is for, and default waypoint height. Read it before drafting a mission.",
    input_schema: obj({}),
  },
  {
    name: "propose_mission",
    kind: "propose",
    needs: "mission",
    description:
      "Draft mission rows: waypoints (lat/lon, or metres north/east of a centre, or N points on a circle around it) or a survey (grid over an area, corridor along a line, structure scan around a point) built with MavCraft's survey tool. Centre: 'map' (what the Plan map shows), 'home', 'vehicle', or {lat, lon}. Nothing is sent: the user sees a card with the route, time, distance and airspace check and presses 'Put in Plan', which adds the rows as unsaved edits in the Plan view; they move points there and press Write themselves. Takeoff and return are added when the mission has none. A point can carry hold_s (wait there) and servo {channel, pwm}: a DO_SET_SERVO row right after it, which ArduPilot runs once the vehicle reaches the point, e.g. to drop a load at a specific place. Call once per request.",
    input_schema: obj(
      {
        center: { description: "'map', 'home', 'vehicle' or {lat, lon}.", anyOf: [{ type: "string", enum: ["map", "home", "vehicle"] }, { type: "object", properties: { lat: { type: "number" }, lon: { type: "number" } }, required: ["lat", "lon"] }] },
        waypoints: { type: "array", items: { type: "object", properties: { lat: { type: "number" }, lon: { type: "number" }, alt: { type: "number" }, ...POINT_ACTIONS }, required: ["lat", "lon"] } },
        offsets: { type: "array", description: "Points as metres from the centre.", items: { type: "object", properties: { north_m: { type: "number" }, east_m: { type: "number" }, alt: { type: "number" }, ...POINT_ACTIONS }, required: ["north_m", "east_m"] } },
        circle: { type: "object", properties: { radius_m: { type: "number" }, count: { type: "integer" }, start_bearing_deg: { type: "number" }, counter_clockwise: { type: "boolean" } }, required: ["radius_m", "count"] },
        survey: {
          type: "object",
          properties: {
            kind: { type: "string", enum: ["grid", "corridor", "structure"] },
            polygon: { type: "array", items: { type: "object", properties: { lat: { type: "number" }, lon: { type: "number" } }, required: ["lat", "lon"] } },
            polygon_offsets: { type: "array", items: { type: "object", properties: { north_m: { type: "number" }, east_m: { type: "number" } }, required: ["north_m", "east_m"] } },
            size_m: { type: "number", description: "Square side (grid) or line length (corridor) when no polygon is known; the user drags the corners onto the real area." },
            radius_m: { type: "number" },
            standoff_m: { type: "number" },
            bottom_alt: { type: "number" },
            top_alt: { type: "number" },
            corridor_width_m: { type: "number" },
            angle_deg: { type: "number" },
            frontlap: { type: "number" },
            sidelap: { type: "number" },
            speed: { type: "number" },
          },
          required: ["kind"],
        },
        alt: { type: "number", description: "Metres above home; default is the app's waypoint height." },
        replace: { type: "boolean", description: "Start a new mission instead of adding to the one being edited." },
        takeoff: { type: "boolean" },
        rtl: { type: "boolean" },
        why: { type: "string", description: "One short sentence for the card." },
      },
      ["why"],
    ),
  },
];

/** The tools the model is offered: those the user's share switches allow. */
export function toolsFor(share: AiShare): ToolDef[] {
  return [...TOOLS, ...LOG_TOOLS].filter((t) => t.needs === "always" || share[t.needs]);
}

const MAX_RESULTS = 60;

/** What live_telemetry reads, by its key in FIELDS. */
const LIVE_FIELDS = ["roll", "pitch", "heading", "airspeed", "groundspeed", "climb", "alt_rel", "alt_msl", "throttle", "gps_sats", "gps_hdop", "battery_voltage", "battery_current", "battery_remaining", "link_loss"];

function brief(name: string, p: Param | undefined, doc: Doc | undefined) {
  return {
    name,
    value: p?.value ?? null,
    valueName: p && doc ? valueLabel(doc, p.value) : undefined,
    unit: doc?.u,
    desc: doc?.s,
  };
}

/** Allowed values of an enum parameter, with SERIALn_BAUD's codes when docs are missing. */
function allowedValues(name: string, doc: Doc | undefined): { v: number; label: string }[] {
  const list = valueList(doc);
  if (list.length) return list;
  if (/^SERIAL\d+_BAUD$/.test(name)) return BAUDS.map(([v, r]) => ({ v, label: String(r) }));
  return [];
}

/** The parameter's stored spelling: exact, else in any case (ACFLY uses mixed case). */
function paramName(ctx: AiContext, raw: unknown): string {
  const s = String(raw ?? "").trim();
  if (ctx.params[s]) return s;
  const u = s.toUpperCase();
  if (ctx.params[u]) return u;
  return Object.keys(ctx.params).find((n) => n.toUpperCase() === u) ?? u;
}

function upper(s: unknown): string {
  return String(s ?? "")
    .trim()
    .toUpperCase();
}

/** The drones the user may mean, by name, with their state: for "no such drone" answers. */
function knownNames(ctx: AiContext) {
  return ctx.vehicles.map((v) => ({ name: v.name, ...(v.aliases.length ? { aliases: v.aliases } : {}), sysid: v.sysid, state: v.status }));
}

/** Run one tool on the snapshot. Pure: same input and context, same answer. */
export function runTool(name: string, input: Record<string, unknown>, ctx: AiContext): ToolResult {
  const def = TOOLS.find((t) => t.name === name);
  if (!def) return { content: { error: `no tool named ${name}` }, isError: true };
  if (def.needs !== "always" && !ctx.share[def.needs]) return { content: { error: "the user has not shared this with the assistant (App settings > AI assistant)" }, isError: true };
  const docOf = (n: string) => docFor(ctx.docs, n);
  const noVehicle = { content: { error: "no vehicle connected, or its parameters have not loaded yet" }, isError: true };

  switch (name) {
    case "vehicle_health": {
      if (!ctx.vehicle) return { content: { error: "no vehicle is shown; list_vehicles tells whether any is connected", known: knownNames(ctx) }, isError: true };
      if (!ctx.health) return { content: { error: "the vehicle's health isn't known yet (no status heard)" }, isError: true };
      const h = ctx.health;
      return {
        content: {
          vehicle: ctx.vehicle.name,
          armed: ctx.vehicle.armed,
          mode: ctx.vehicle.mode,
          ...h,
          notes: [
            h.canArm === null ? "The autopilot hasn't said whether it can arm (older firmware or no pre-arm bit); go by the checks and messages." : undefined,
            ctx.vehicle.firmware === "ardupilot" ? "ArduPilot repeats each failing PreArm text every 30 s while disarmed; texts older than 40 s are dropped." : undefined,
            h.ekf ? "EKF variances are test ratios: under 0.5 good, 0.5-0.8 marginal, over 0.8 the EKF is close to rejecting that sensor." : undefined,
            h.vibration ? "Vibration m/s/s: under 15 good, over 30 a problem, over 60 bad." : undefined,
          ].filter(Boolean),
        },
      };
    }

    case "changed_params": {
      if (!Object.keys(ctx.params).length) return noVehicle;
      if (!Object.keys(ctx.defaults).length) return { content: { error: "this vehicle didn't report its default values, so changes can't be told apart; use find_params" }, isError: true };
      const q = upper(input.query);
      const limit = countArg(input.limit, 80, 200);
      const changed = Object.keys(ctx.params)
        .sort()
        .filter((n) => (!q || n.toUpperCase().includes(q)) && ctx.defaults[n] !== undefined && Math.abs(ctx.params[n].value - ctx.defaults[n]) > 1e-6 * Math.max(1, Math.abs(ctx.defaults[n])));
      // Calibration values always differ: listed apart, by count.
      const cal = changed.filter((n) => docOf(n)?.cal || /(_OFS|OFFS|_DIA|_ODI|_SCAL|_MOT[XYZ]|_ID\d*$|_DEVID|CAL_|_ORIENT_?)/.test(n));
      const rest = changed.filter((n) => !cal.includes(n));
      return {
        content: {
          vehicle: ctx.vehicle?.name,
          changed: rest.length,
          params: rest.slice(0, limit).map((n) => ({ ...brief(n, ctx.params[n], docOf(n)), default: ctx.defaults[n], defaultName: valueLabel(docOf(n), ctx.defaults[n]) })),
          calibrationAndIds: cal.length,
        },
      };
    }

    case "troubleshoot": {
      const ap: Autopilot | null = ctx.vehicle?.flavor === "acfly" ? "acfly" : ctx.vehicle?.firmware === "px4" ? "px4" : ctx.vehicle?.firmware === "ardupilot" ? "ardupilot" : null;
      const topics = searchTopics(String(input.query ?? ""), ap, 3);
      if (!topics.length) return { content: { topics: [], note: "No notes for that; answer from your own ArduPilot/PX4 knowledge, and check the vehicle (vehicle_health, recent_messages) or a log (read_log) for evidence." } };
      return {
        content: {
          autopilot: ap,
          topics: topics.map((t) => ({
            title: t.title,
            causes: t.causes,
            check: t.check,
            fix: t.fix,
            params: t.params?.filter((p) => !Object.keys(ctx.params).length || Object.keys(ctx.params).some((n) => n.toUpperCase().startsWith(p.toUpperCase().replace(/N_|N$/, "")))),
            pages: (t.pages ?? []).filter((id) => featureById(id)?.open).map((id) => ({ id, title: featureById(id)!.title })),
          })),
          note: "General notes: confirm with this vehicle's own messages, parameters or log before naming the cause. Offer open_page for a page that fixes it.",
        },
      };
    }

    case "list_vehicles": {
      const connected = ctx.vehicles.filter((v) => v.sysid !== null && v.state !== "not_connected" && v.state !== "no_vehicle_heard");
      return {
        content: {
          shown: ctx.vehicle?.name ?? null,
          connected: connected.length,
          vehicles: ctx.vehicles,
          note: "Parameters and live telemetry are read from the shown vehicle only.",
        },
      };
    }

    case "get_vehicle": {
      const shownRow = () => (ctx.vehicle ? ctx.vehicles.find((v) => v.sysid === ctx.vehicle!.sysid) : undefined);
      const shown = () => (ctx.vehicle ? { ...shownRow(), ...ctx.vehicle, shown: true, paramCount: Object.keys(ctx.params).length, docsLoaded: !!ctx.docs } : null);
      const q = String(input.vehicle ?? "").trim();
      if (!q) return { content: shown() ?? { error: "no vehicle connected", known: knownNames(ctx) } };
      const r = resolveVehicle(ctx.vehicles, q);
      if ("ambiguous" in r) return { content: { error: `more than one drone matches "${q}"; ask the user which one`, matches: r.ambiguous } };
      if ("none" in r) return { content: { error: `no drone called "${q}" is known to MavCraft (not connected now, and not saved from earlier)`, known: knownNames(ctx) }, isError: true };
      const v = r.vehicle;
      if (ctx.vehicle && v.sysid === ctx.vehicle.sysid && v.shown) return { content: shown() };
      if (v.state === "not_connected") return { content: { ...v, note: `${v.name} is not connected now. Say so plainly; the user connects it from the Connections drawer.` } };
      if (v.state === "no_vehicle_heard") return { content: { ...v, note: `The connection to ${v.name} is open, but no vehicle has been heard on it: the drone may be off, or its flight controller is not talking to it.` } };
      return {
        content: {
          ...v,
          note: `${v.name} is connected but not the shown vehicle (${ctx.vehicle?.name ?? "none"}). recent_messages with vehicle "${v.name}" gives its texts; its parameters and live telemetry are only read once it is shown: offer show_vehicle.`,
        },
      };
    }

    case "show_vehicle": {
      const q = String(input.vehicle ?? "").trim();
      const r = resolveVehicle(ctx.vehicles, q);
      if ("ambiguous" in r) return { content: { error: `more than one drone matches "${q}"`, matches: r.ambiguous.map((v) => v.name) }, isError: true };
      if ("none" in r) return { content: { error: `no drone called "${q}"`, known: knownNames(ctx) }, isError: true };
      const v = r.vehicle;
      if (v.shown) return { content: { shown: true, note: `${v.name} is already the shown vehicle.` } };
      if (v.sysid === null || v.state === "not_connected" || v.state === "no_vehicle_heard") return { content: { error: `${v.name} is not connected (${v.status}), so it can't be shown` }, isError: true };
      const link = ctx.vehicleLinks[v.sysid];
      if (!link) return { content: { error: `${v.name} is not connected, so it can't be shown` }, isError: true };
      return { content: { card: true, note: `The card's button shows ${v.name}, like clicking it in the Fleet panel (a log stream from the shown drone would stop). It arms, commands and changes nothing on a drone.` }, proposal: { kind: "vehicle", sysid: v.sysid, name: v.name, link } };
    }

    case "find_params": {
      if (!Object.keys(ctx.params).length) return noVehicle;
      const q = upper(input.query).replace(/\s+/g, "_");
      const words = String(input.query ?? "").trim().toLowerCase();
      const limit = countArg(input.limit, 30, MAX_RESULTS);
      const names = Object.keys(ctx.params).sort();
      const byName = names.filter((n) => n.toUpperCase().includes(q));
      const byDoc =
        words.length > 2
          ? names.filter((n) => !byName.includes(n) && `${docOf(n)?.s ?? ""} ${docOf(n)?.l ?? ""}`.toLowerCase().includes(words))
          : [];
      const hits = [...byName, ...byDoc];
      return { content: { vehicle: ctx.vehicle?.name, total: hits.length, params: hits.slice(0, limit).map((n) => brief(n, ctx.params[n], docOf(n))) } };
    }

    case "param_details": {
      const n = paramName(ctx, input.name);
      const p = ctx.params[n];
      if (!p) return { content: { error: `${n} is not a parameter on this vehicle` }, isError: true };
      const doc = docOf(n);
      return {
        content: {
          name: n,
          value: p.value,
          valueName: valueLabel(doc, p.value),
          default: ctx.defaults[n],
          desc: doc?.s,
          details: doc?.l,
          unit: doc?.u,
          min: doc?.min,
          max: doc?.max,
          increment: doc?.inc,
          values: allowedValues(n, doc),
          bits: bitList(doc),
          rebootRequired: !!doc?.r,
          readOnly: !!doc?.ro,
          calibration: !!doc?.cal,
          otherReleaseName: doc?.via,
          integer: p.ptype !== 9 && p.ptype !== 10,
        },
      };
    }

    case "serial_ports": {
      const rows = portRows(ctx.params);
      if (!rows.length) return { content: { error: "no SERIALn parameters (not ArduPilot, or parameters not loaded)" }, isError: true };
      return {
        content: rows.map((r) => {
          const pdoc = docOf(`SERIAL${r.n}_PROTOCOL`);
          return {
            port: `SERIAL${r.n}`,
            protocol: r.protocol,
            protocolName: valueLabel(pdoc, r.protocol) ?? PROTOCOLS.find(([v]) => v === r.protocol)?.[1],
            baudCode: r.baud,
            baudRate: r.baud === undefined ? undefined : baudRate(r.baud),
            options: r.options,
            optionNames: r.options ? setBits(r.options) : [],
            note: r.n === 0 ? "normally the USB port" : undefined,
          };
        }),
      };
    }

    case "recent_messages": {
      const limit = countArg(input.limit, 30, 80);
      const q = String(input.vehicle ?? "").trim();
      let list = ctx.messages;
      let about: string | undefined;
      if (q) {
        const r = resolveVehicle(ctx.vehicles, q);
        if ("ambiguous" in r) return { content: { error: `more than one drone matches "${q}"`, matches: r.ambiguous.map((v) => v.name) }, isError: true };
        if ("none" in r) return { content: { error: `no drone called "${q}"`, known: knownNames(ctx) }, isError: true };
        const v = r.vehicle;
        if (v.sysid === null || v.state === "not_connected") return { content: { vehicle: v.name, state: v.status, messages: [], note: `${v.name} is not connected now, so there are no messages from it.` } };
        list = list.filter((m) => m.sysid === v.sysid);
        about = v.name;
      }
      const messages = list.slice(-limit).map((m) => ({ vehicle: nameOf(ctx.vehicles, m.sysid), sysid: m.sysid, severity: m.severity, text: m.text, ...(m.detail ? { detail: m.detail } : {}) }));
      return { content: about ? { vehicle: about, messages } : messages };
    }

    case "live_telemetry": {
      const t = ctx.telemetry;
      if (!t) return noVehicle;
      const out: Record<string, unknown> = { vehicle: ctx.vehicle?.name, armed: t.armed, mode: t.mode };
      // The gadgets' own fields: attitude in degrees (the link has radians), each value with its unit, and an unknown one said to be unknown.
      for (const k of LIVE_FIELDS) {
        const f = FIELDS.find((x) => x.key === k)!;
        // The core has 0 V and an HDOP of 99.99 for "not sent": no reading, not a flat battery or a bad fix.
        const none = (k === "gps_hdop" && t.gps_hdop >= 99) || ((k === "battery_voltage" || k === "battery_current") && !t.battery_voltage);
        const v = none ? NaN : f.get(t);
        out[k] = Number.isFinite(v) ? `${+v.toFixed(Math.max(1, f.decimals))}${f.unit && ` ${f.unit}`}` : "unknown";
      }
      out.position = t.has_position ? { lat: t.lat, lon: t.lon } : "unknown";
      out.gps_fix = t.gps_fix;
      return { content: out };
    }

    case "find_settings": {
      const query = String(input.query ?? "");
      const flavour = ctx.vehicle?.flavor === "acfly" ? "acfly" : ctx.vehicle?.firmware === "px4" ? "px4" : ctx.vehicle?.firmware === "ardupilot" ? "ardupilot" : null;
      const features = searchFeatures(query, flavour, 6).map((f) => ({ id: f.id, title: f.title, where: f.where, how: f.how, canOpen: !!f.open, onlyFor: f.fw }));
      const panels = ctx.panels.length ? ctx.panels : undefined;
      if (!ctx.share.settings) return { content: { features, panels, settings: "not shared: the user turned off settings in the Assistant's Settings tab" } };
      const settings = searchSettings(query, ctx.appSettings, 8).map(({ kw: _kw, drawer: _d, ...r }) => r);
      const changeable = new Set(settings.map((r) => r.label.toLowerCase()));
      const otherSettings = ctx.settingsIndex
        .map((e) => ({ e, s: matchScore(query, e.label, `${e.kw ?? ""} ${e.drawer}`) }))
        .filter((x) => x.s > 0 && !changeable.has(x.e.label.toLowerCase()))
        .sort((a, b) => b.s - a.s)
        .slice(0, 8)
        .map(({ e }) => ({ label: e.label, drawer: e.drawer }));
      return {
        content: {
          features,
          panels,
          settings,
          otherSettings,
          howToChange: settings.length
            ? "To change one of 'settings', call change_setting with its id and one of its option values. Name settings and options exactly by the labels given. 'otherSettings' can't be changed by you: offer show_setting."
            : undefined,
        },
      };
    }

    case "vehicle_modes": {
      if (!ctx.vehicle) return { content: { error: "no vehicle connected; modes depend on the vehicle" }, isError: true };
      if (!ctx.modes.length) return { content: { error: "this vehicle's modes are not known (unknown autopilot)" }, isError: true };
      const acfly = ctx.vehicle.flavor === "acfly";
      const rows = modeRows(ctx.modes, acfly, ctx.vehicle.class);
      const q = String(input.query ?? "").trim();
      const m = q ? matchModes(q, rows) : null;
      return {
        content: {
          autopilot: acfly ? "ACFLY (says PX4 in its heartbeat; own modes and parameters)" : ctx.vehicle.firmware,
          current: ctx.vehicle.mode,
          modes: rows,
          ...(m ? { asked: q, exact: m.exact?.name ?? null, closest: m.exact ? [] : m.likely.map((r) => r.name), note: m.exact ? undefined : `This vehicle has no mode called "${q}". Say so, and offer the closest modes by what they do.` } : {}),
          ...(acfly ? { modeSwitch: "ACFLY's RC mode switch: Setup > Flight modes sets MFunc_Bt1AF1..6 (six positions of channel 5, after arming)." } : {}),
        },
      };
    }

    case "plan_context": {
      const pc = ctx.plan;
      if (!pc) return { content: { error: "the Plan view is not available" }, isError: true };
      return {
        content: {
          for: pc.for,
          home: pc.home,
          vehicle: pc.vehicle ?? "not shared",
          map: pc.map,
          defaultAlt: pc.defaultAlt,
          missionRows: pc.mission.length,
          mission: pc.mission.slice(0, 80).map(rowBrief),
        },
      };
    }

    case "propose_mission": {
      if (!ctx.plan) return { content: { error: "the Plan view is not available" }, isError: true };
      const req = input as MissionRequest;
      // A servo at a waypoint: the same output checks as a button.
      const hints: string[] = [];
      const outWarn = new Set<string>();
      for (const pt of [...(req.waypoints ?? []), ...(req.offsets ?? [])]) {
        const ch = pt.servo?.channel;
        if (!Number.isInteger(ch)) continue;
        const fn = ctx.params[`SERVO${ch}_FUNCTION`]?.value;
        if (fn !== undefined && isFlightCritical(fn)) return { content: { error: `SERVO${ch}_FUNCTION is ${fn} (${servoFunctionName(fn)}): ArduPilot drives that output for flight. Never put a servo action on it; ask which output the release servo is wired to` }, isError: true };
        if (fn !== undefined && !acceptsSetServo(fn)) {
          outWarn.add("servoInUse");
          hints.push(`SERVO${ch}_FUNCTION is ${fn} (${servoFunctionName(fn)}), so ArduPilot refuses DO_SET_SERVO on it. If this output is the release servo, also call propose_param_change SERVO${ch}_FUNCTION 0 (Disabled).`);
        } else if (fn === undefined) outWarn.add(ctx.share.params && ctx.vehicle ? "servoUnknown" : "servoNotChecked");
      }
      const d = draftMission(req, ctx.plan);
      if ("error" in d) return { content: { error: d.error }, isError: true };
      d.warnings.push(...outWarn);
      return {
        content: { shown: true, note: "The user sees a card and decides. Nothing has been sent; 'Put in Plan' makes these unsaved edits they review and Write themselves.", added: d.added, summary: d.summary, warnings: d.warnings, ...(hints.length ? { hints } : {}) },
        proposal: { kind: "mission", vehicle: ctx.vehicle?.id ?? null, why: String(input.why ?? ""), draft: d },
      };
    }

    case "open_page": {
      const f = featureById(String(input.id ?? ""));
      if (!f?.open) return { content: { error: "no page with that id; call find_settings first" }, isError: true };
      return {
        content: { shown: true, where: f.where, note: "Only a button that opens this page. Nothing was added or changed: say the button opens it, never that you added or set something up." },
        proposal: { kind: "page", target: f.open, title: f.title, where: f.where },
      };
    }

    case "propose_param_change":
      return proposeParam(input, ctx);

    case "propose_button":
      return proposeButton(input, ctx);

    case "change_setting": {
      const row = ctx.appSettings.find((r) => r.id === String(input.id ?? "").trim());
      if (!row) return { content: { error: `no setting with id ${String(input.id)}; call find_settings and use an id it lists (otherSettings can only be shown with show_setting)` }, isError: true };
      const v = checkSetting(row, input.value);
      if ("error" in v) return { content: { error: v.error }, isError: true };
      const toLabel = row.options?.find((o) => o.value === v.value)?.label ?? (typeof v.value === "boolean" ? (v.value ? "On" : "Off") : row.unit ? `${v.value} ${row.unit}` : String(v.value));
      if (row.value === v.value) return { content: { unchanged: true, note: `${row.label} is already ${toLabel}. Say so; nothing to change.`, where: row.where } };
      const proposal: Proposal = {
        kind: "setting",
        id: row.id,
        label: row.label,
        where: row.where,
        drawer: row.drawer as DrawerId | undefined,
        from: row.value,
        fromLabel: row.valueLabel,
        to: v.value,
        toLabel,
        why: String(input.why ?? ""),
        change: row.change,
      };
      return {
        content:
          row.change === "apply"
            ? { shown: true, waitsForApply: true, from: row.valueLabel, to: toLabel, where: row.where, note: "This setting decides whether warnings are seen or heard, so it changes only when the user presses Apply on the card. Say that in one sentence." }
            : { shown: true, from: row.valueLabel, to: toLabel, where: row.where, note: "The user presses Apply on the card." },
        proposal,
      };
    }

    case "show_setting": {
      const label = String(input.label ?? "").trim().toLowerCase();
      const e = ctx.settingsIndex.find((x) => x.label.toLowerCase() === label) ?? ctx.settingsIndex.find((x) => x.label.toLowerCase().includes(label));
      if (!e || !label) return { content: { error: "no setting with that label; call find_settings first" }, isError: true };
      if (e.plugin) return { content: { shown: true, pluginPage: e.plugin }, proposal: { kind: "open", drawer: e.drawer, label: e.label, plugin: e.plugin } };
      return { content: { shown: true, drawer: e.drawer }, proposal: { kind: "open", drawer: e.drawer, label: e.label, ...(e.fold ? { fold: e.fold } : {}) } };
    }
  }
  return { content: { error: `no tool named ${name}` }, isError: true };
}

/** Settings that best match a question, best first. */
export function searchSettings(query: string, rows: SettingRow[], limit: number): SettingRow[] {
  return rows
    .map((r) => ({ r, s: matchScore(query, r.label, `${r.where} ${r.note ?? ""} ${r.kw}`) }))
    .filter((x) => x.s > 0)
    .sort((a, b) => b.s - a.s)
    .slice(0, limit)
    .map((x) => x.r);
}

/** A value for a setting: an option's value or its label, true/false/on/off, or a number in range. */
export function checkSetting(row: SettingRow, raw: unknown): { value: string | number | boolean } | { error: string } {
  const s = String(raw).trim().toLowerCase();
  // The row's own option values and labels first (labels are in the user's language: "Ein", "Aus").
  const o = row.options?.find((x) => x.value === raw || String(x.value).toLowerCase() === s) ?? row.options?.find((x) => x.label.toLowerCase() === s);
  if (o) return { value: o.value };
  if (row.type === "bool") {
    if (["true", "on", "yes"].includes(s)) return { value: true };
    if (["false", "off", "no"].includes(s)) return { value: false };
    return { error: `value must be true or false${row.options ? ` (${row.options.map((x) => x.label).join(" / ")})` : ""}` };
  }
  if (row.type === "enum") return { error: `value must be one of: ${(row.options ?? []).map((x) => `${JSON.stringify(x.value)} (${x.label})`).join(", ")}` };
  // A plain number, optionally followed by the setting's own unit ("20", "20 m", "2,5 V").
  let n = Number.NaN;
  if (typeof raw === "number") n = raw;
  else if (typeof raw === "string") {
    const m = raw.trim().match(/^([+-]?\d+(?:[.,]\d+)?)\s*(\S*)$/);
    if (m && (!m[2] || m[2].toLowerCase() === (row.unit ?? "").toLowerCase())) n = Number(m[1].replace(",", "."));
  }
  const range = `a number from ${row.min} to ${row.max}${row.unit ? ` ${row.unit}` : ""}`;
  if (!Number.isFinite(n) || (row.min !== undefined && n < row.min) || (row.max !== undefined && n > row.max)) return { error: `value must be ${range}` };
  return { value: n };
}

function rowBrief(it: MissionItem) {
  const def = commandDef(it.command);
  // 0,0 is "no position"; a single 0 (equator, prime meridian) is a real coordinate.
  const pos = (def?.pos || def?.alt || !def) && (it.x !== 0 || it.y !== 0);
  return { seq: it.seq, cmd: def?.name ?? it.command, lat: pos ? it.x : undefined, lon: pos ? it.y : undefined, alt: it.z, frame: it.frame };
}

function proposeParam(input: Record<string, unknown>, ctx: AiContext): ToolResult {
  const name = paramName(ctx, input.name);
  const p = ctx.params[name];
  if (!p || !ctx.vehicle) return { content: { error: `${name} is not a parameter on this vehicle; use find_params` }, isError: true };
  // Without the vehicle's parameter documentation the value can't be checked
  // (range, options, read-only), so nothing is proposed until it has loaded.
  if (!ctx.docs && (ctx.vehicle.firmware === "ardupilot" || ctx.vehicle.firmware === "px4"))
    return { content: { error: "the parameter documentation for this vehicle has not loaded yet, so the value can't be checked; ask the user to try again in a moment" }, isError: true };
  const doc = docFor(ctx.docs, name);
  // ACFLY: only parameters whose meaning and limits are known (acflyDocs.ts).
  if (ctx.vehicle.flavor === "acfly" && !doc) return { content: { error: `MavCraft has no documentation for the ACFLY parameter ${name}, so it can't check a value; explain what you know and let the user change it in Params` }, isError: true };
  const to = typeof input.value === "string" && input.value.trim() === "" ? NaN : Number(input.value);
  if (!Number.isFinite(to)) return { content: { error: "value must be a number" }, isError: true };
  // The parameter's own MAVLink type says whole numbers, with or without docs.
  if (p.ptype !== 9 && p.ptype !== 10 && !Number.isInteger(to)) return { content: { error: `${name} takes whole numbers` }, isError: true };
  if (doc?.ro) return { content: { error: `${name} is read-only; the vehicle refuses writes` }, isError: true };
  const allowed = allowedValues(name, doc);
  if (allowed.length && !doc?.b && !allowed.some((o) => Math.abs(o.v - to) < 1e-6)) {
    // Rates or names given instead of the stored code: say which codes exist.
    const close = [...allowed].sort((a, b) => Math.abs(Number(a.label) - to) - Math.abs(Number(b.label) - to))[0];
    return {
      content: {
        error: `${to} is not an allowed value of ${name}`,
        allowed: allowed.slice(0, 60),
        hint: Number.isFinite(Number(close?.label)) ? `closest by name: ${close.v} (${close.label})` : undefined,
      },
      isError: true,
    };
  }
  const bad = checkValue(doc, to, p.ptype);
  if (bad) return { content: { error: bad === "integer" ? `${name} takes whole numbers` : `${name} must be between ${doc?.min ?? "-inf"} and ${doc?.max ?? "inf"}` }, isError: true };

  const warnings: string[] = [];
  if (ctx.vehicle?.armed) warnings.push("armed");
  if (doc?.cal) warnings.push("calibration");
  const m = /^SERIAL(\d+)_(BAUD|PROTOCOL)$/.exec(name);
  if (m && m[1] === "0") warnings.push("usbPort");
  if (m && m[2] === "PROTOCOL" && isMavlink(p.value) && !isMavlink(to)) warnings.push("mavlinkOff");
  const proposal: Proposal = {
    kind: "param",
    vehicle: ctx.vehicle.id,
    name,
    from: p.value,
    to,
    fromLabel: valueLabel(doc, p.value) ?? (m?.[2] === "BAUD" ? String(baudRate(p.value)) : undefined),
    toLabel: valueLabel(doc, to) ?? (m?.[2] === "BAUD" ? String(baudRate(to)) : undefined),
    unit: doc?.u,
    desc: doc?.s,
    reboot: !!doc?.r || !!m,
    why: String(input.why ?? ""),
    warnings,
  };
  if (alreadyHas(p.value, to)) return { content: { note: `${name} is already ${to}; nothing to change` } };
  return { content: { shown: true, note: "The user sees a card with old and new value. Nothing has been sent to the vehicle; they decide whether to stage and write it." }, proposal };
}

const num = (v: unknown) => (typeof v === "string" && v.trim() !== "" ? Number(v) : v);

/** The action as the button stores it, from the model's flat object. */
function rawAction(a: Record<string, unknown>): Record<string, unknown> {
  const type = String(a.type ?? "");
  switch (type) {
    case "servo":
      return { type, channel: num(a.channel), pwm: num(a.pwm) };
    case "relay":
      return { type, instance: num(a.instance), state: a.state ?? "toggle" };
    case "mode":
      return { type, mode: String(a.mode ?? "").trim().toUpperCase() };
    case "takeoff":
      return { type, alt: num(a.alt) };
    case "speed":
      return { type, speed: num(a.speed) };
    default:
      return { type };
  }
}

/** One line on what an action sends, for the card and the model. */
function actionWords(a: ActionButton["action"], fnName: (ch: number) => string | null): string {
  switch (a.type) {
    case "servo": {
      const fn = fnName(a.channel);
      return `Servo ${a.channel}${fn ? ` (${fn})` : ""} → ${a.pwm} µs`;
    }
    case "relay":
      return `Relay ${a.instance + 1} ${a.state}`;
    case "mode":
      return `Mode ${a.mode}`;
    case "takeoff":
      return `Take off to ${a.alt} m`;
    case "speed":
      return `Speed ${a.speed} m/s`;
    case "rtl":
      return "Return to launch";
    case "camera":
      return "Take a photo";
    default:
      return a.type.charAt(0).toUpperCase() + a.type.slice(1);
  }
}

function proposeButton(input: Record<string, unknown>, ctx: AiContext): ToolResult {
  const err = (error: string, extra: Record<string, unknown> = {}): ToolResult => ({ content: { error, ...extra }, isError: true });
  const a = (input.action ?? {}) as Record<string, unknown>;
  const action = rawAction(a);
  const back = input.toggle_back && typeof input.toggle_back === "object" ? (input.toggle_back as Record<string, unknown>) : null;
  let toggle: Record<string, unknown> | undefined;
  if (back) {
    const second = action.type === "servo" ? { ...action, pwm: num(back.pwm) } : action.type === "relay" ? { ...action, state: back.state } : action.type === "mode" ? { type: "mode", mode: String(back.mode ?? "").trim().toUpperCase() } : null;
    if (!second) return err("toggle_back works with servo (pwm), relay (state) or mode (mode) buttons");
    toggle = { action: second, label: back.label };
  }
  const label = String(input.label ?? "").trim();
  if (!label) return err("give the button a label");
  const isOutput = action.type === "servo" || action.type === "relay";
  const asked: Confirm = (CONFIRMS as string[]).includes(String(input.confirm)) ? (input.confirm as Confirm) : "none";
  // A payload release (servo, relay) is always deliberate: at least press and hold.
  const wanted: Confirm = isOutput && !confirmAtLeast(asked, "hold") ? "hold" : asked;
  const cleaned = cleanButton({ action, label, toggle, confirm: wanted, color: input.color, icon: input.icon }, "ai");
  // Never shown below what the action itself always needs (takeoff and mission: a second click; arming: a slide).
  const floor = cleaned ? buttonFloor(cleaned) : "none";
  const b = cleaned && !confirmAtLeast(wanted, floor) ? { ...cleaned, confirm: floor } : cleaned;
  if (!b) return err("that is not a valid button: servo needs channel 1-16 and pwm 800-2200, relay instance 0-15 and state on/off/toggle, mode an upper-case mode name, takeoff alt 0-1000 m");
  if (toggle && !b.toggle) return err("toggle_back is not valid: servo pwm 800-2200, relay state on/off, or a mode name");

  const v = ctx.vehicle;
  const warnings: string[] = [];
  const hints: string[] = [];
  if (isOutput && v && v.firmware !== "ardupilot")
    return err(`servo and relay buttons work on ArduPilot only; this vehicle is ${v.flavor === "acfly" ? "ACFLY" : (v.firmware ?? "unknown")}. Say so; on PX4 a payload is released through its own actuator/gripper setup, not a GCS servo command`);
  for (const act of [b.action, ...(b.toggle ? [b.toggle.action] : [])]) {
    if (act.type === "mode" && v && ctx.modes.length && !ctx.modes.some((m) => m.name === act.mode))
      return err(`this vehicle has no mode ${act.mode}; call vehicle_modes`, { modes: ctx.modes.map((m) => m.name) });
  }
  const fnOf = (ch: number): number | undefined => ctx.params[`SERVO${ch}_FUNCTION`]?.value;
  if (b.action.type === "servo") {
    const ch = b.action.channel;
    const fn = fnOf(ch);
    if (fn !== undefined && isFlightCritical(fn)) return err(`SERVO${ch}_FUNCTION is ${fn} (${servoFunctionName(fn)}): ArduPilot drives that output for flight. Never put a button on it; ask which output the release servo is wired to`);
    if (fn !== undefined && !acceptsSetServo(fn)) {
      warnings.push("servoInUse");
      hints.push(`SERVO${ch}_FUNCTION is ${fn} (${servoFunctionName(fn)}), so ArduPilot refuses to set servo ${ch} by command. If this output is the release servo, also call propose_param_change SERVO${ch}_FUNCTION 0 (Disabled), which lets the button drive it.`);
    } else if (fn === undefined && v?.firmware === "ardupilot") {
      warnings.push(ctx.share.params ? "servoUnknown" : "notChecked");
    }
  }
  if (isOutput && !v) warnings.push("noVehicle");
  let into: { id: string; title: string } | undefined;
  if (input.panel !== undefined && input.panel !== "" && input.panel !== "new") {
    const p = ctx.panels.find((x) => x.id === String(input.panel) || x.title.toLowerCase() === String(input.panel).toLowerCase());
    if (!p) return err("no open Control panel with that id; leave panel out for a new one", { panels: ctx.panels });
    into = { id: p.id, title: p.title };
  }
  const title = into ? undefined : String(input.panel_title ?? "").trim().slice(0, 40) || undefined;
  const fnName = (ch: number) => servoFunctionName(fnOf(ch));
  const does = [actionWords(b.action, fnName), ...(b.toggle ? [`Next press: ${actionWords(b.toggle.action, fnName)}${b.toggle.label ? ` (${b.toggle.label})` : ""}`] : [])];
  const proposal: Proposal = { kind: "button", vehicle: v?.id ?? null, button: b, does, ...(into ? { into } : {}), ...(title ? { title } : {}), why: String(input.why ?? ""), warnings };
  return {
    content: {
      shown: true,
      note: "Nothing is added yet. The user sees a card with this button and presses 'Add to Fly view'; then it appears in a Control panel on the Fly view with its editor open to check. Say it is ready on the card for them to add, never that you added it. Nothing is sent to the vehicle until they press the button itself.",
      button: { label: b.label, confirm: b.confirm ?? "none", does, confirmNote: "the lowest it asks for; being armed or the output's function can ask for more" },
      panel: into ? into.title : `new panel${title ? ` "${title}"` : ""}`,
      warnings,
      ...(hints.length ? { hints } : {}),
    },
    proposal,
  };
}
