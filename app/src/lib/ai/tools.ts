// The AI assistant's tools. Every tool either READS a snapshot of the app
// (taken by context.ts before the request) or PROPOSES a change, which only
// becomes a card in the chat. No tool can write a parameter, send MAVLink,
// arm, change mode or upload a mission: the tools get plain data, not the
// app's functions, and this file imports nothing that talks to the vehicle.
// A proposal reaches the vehicle only when the user presses Write in
// MavCraft's own Params page (apply.ts stages it there). tools.test.ts and
// noVehicleAccess.test.ts hold this in place.
import type { Param, StatusText, Telemetry } from "../core";
import { docFor, valueLabel, valueList, bitList, type Doc, type Docs } from "../paramDocs";
import { checkValue } from "../px4";
import { BAUDS, baudRate, isMavlink, PROTOCOLS, portRows, setBits } from "../serialPorts";
import type { DrawerId, Settings } from "../store";
import type { AiShare } from "./settings";

/** Everything a tool may look at, copied out of the stores (context.ts). */
export interface AiContext {
  vehicle: {
    /** Which vehicle on which link (context.vehicleKey); a proposal is bound to it. */
    id: string;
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
  messages: StatusText[];
  telemetry: Telemetry | null;
  settings: Partial<Settings>;
  /** Settings rows the palette knows: drawer, label (in the user's language) and search words. */
  settingsIndex: { drawer: DrawerId; label: string; kw?: string }[];
  share: AiShare;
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
  | { kind: "setting"; key: AppSettingKey; from: unknown; to: string | number | boolean; why: string }
  | { kind: "open"; drawer: DrawerId; label: string };

/** MavCraft's own settings the assistant may suggest (local to this computer, never the vehicle). */
export const APP_SETTINGS = {
  theme: { type: "enum", values: ["dark", "light"], desc: "App colour theme." },
  mapDark: { type: "bool", desc: "Dark map style." },
  mapShadeUncached: { type: "enum", values: ["offline", "always", "never"], desc: "Shade map areas with no stored tiles." },
  takeoffAlt: { type: "number", min: 1, max: 500, desc: "Default takeoff height in metres for the Takeoff button." },
  defaultWpAlt: { type: "number", min: 1, max: 5000, desc: "Height in metres given to new waypoints in Plan." },
  teleStrip: { type: "bool", desc: "Show the telemetry strip (Alt, GS, VS...) on the Fly view." },
  teleSize: { type: "enum", values: ["small", "normal", "large"], desc: "Telemetry strip text size." },
  hudPinned: { type: "bool", desc: "Keep the HUD on the active vehicle when another is picked." },
  videoFollowsActive: { type: "bool", desc: "Main video switches to the active vehicle's camera." },
  videoAuto: { type: "bool", desc: "Find and start video automatically." },
  videoLowLatency: { type: "bool", desc: "Decode video for the lowest delay instead of the smoothest picture." },
  recordFormat: { type: "enum", values: ["mp4", "mov", "mkv"], desc: "Container for new video recordings." },
} as const satisfies Record<string, { type: "enum" | "bool" | "number"; desc: string; values?: readonly string[]; min?: number; max?: number }>;
export type AppSettingKey = keyof typeof APP_SETTINGS;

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

const obj = (properties: Record<string, unknown>, required: string[] = []): ToolDef["input_schema"] => ({ type: "object", properties, required, additionalProperties: false });

export const TOOLS: ToolDef[] = [
  {
    name: "get_vehicle",
    kind: "read",
    needs: "always",
    description: "The connected vehicle: system id, firmware (ardupilot/px4), autopilot flavour, class (copter, plane...), armed state, flight mode, parameter docs release and board. Null when nothing is connected.",
    input_schema: obj({}),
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
    description: "The vehicle's latest messages (STATUSTEXT), newest last, with severity (0 emergency ... 7 debug). PreArm reasons show up here.",
    input_schema: obj({ limit: { type: "integer", minimum: 1, maximum: 80 } }),
  },
  {
    name: "live_telemetry",
    kind: "read",
    needs: "telemetry",
    description: "A snapshot of live telemetry: attitude, speeds, altitude, position, GPS, battery, link quality.",
    input_schema: obj({}),
  },
  {
    name: "find_settings",
    kind: "read",
    needs: "settings",
    description:
      "Search MavCraft's own settings (map, video, alerts, units, HUD, logs...) and say which drawer each lives in. Also lists the app settings you may propose with propose_setting_change and their current values.",
    input_schema: obj({ query: { type: "string" } }, ["query"]),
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
    name: "propose_setting_change",
    kind: "propose",
    needs: "settings",
    description: "Suggest a change to one of MavCraft's own settings (listed by find_settings). Nothing changes until the user presses Apply on the card. These settings stay on this computer; they never reach the vehicle.",
    input_schema: obj({ key: { type: "string", enum: Object.keys(APP_SETTINGS) }, value: { type: ["string", "number", "boolean"] }, why: { type: "string" } }, ["key", "value", "why"]),
  },
  {
    name: "show_setting",
    kind: "propose",
    needs: "always",
    description: "Offer the user a button that opens the drawer where a MavCraft setting lives (label from find_settings). Use when they ask where something is or for settings you cannot propose.",
    input_schema: obj({ label: { type: "string" } }, ["label"]),
  },
];

/** The tools the model is offered: those the user's share switches allow. */
export function toolsFor(share: AiShare): ToolDef[] {
  return TOOLS.filter((t) => t.needs === "always" || share[t.needs]);
}

const MAX_RESULTS = 60;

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

/** Run one tool on the snapshot. Pure: same input and context, same answer. */
export function runTool(name: string, input: Record<string, unknown>, ctx: AiContext): ToolResult {
  const def = TOOLS.find((t) => t.name === name);
  if (!def) return { content: { error: `no tool named ${name}` }, isError: true };
  if (def.needs !== "always" && !ctx.share[def.needs]) return { content: { error: "the user has not shared this with the assistant (App settings > AI assistant)" }, isError: true };
  const docOf = (n: string) => docFor(ctx.docs, n);
  const noVehicle = { content: { error: "no vehicle connected, or its parameters have not loaded yet" }, isError: true };

  switch (name) {
    case "get_vehicle":
      return { content: ctx.vehicle ? { ...ctx.vehicle, paramCount: Object.keys(ctx.params).length, docsLoaded: !!ctx.docs } : null };

    case "find_params": {
      if (!Object.keys(ctx.params).length) return noVehicle;
      const q = upper(input.query).replace(/\s+/g, "_");
      const words = String(input.query ?? "").trim().toLowerCase();
      const limit = Math.min(Number(input.limit) || 30, MAX_RESULTS);
      const names = Object.keys(ctx.params).sort();
      const byName = names.filter((n) => n.toUpperCase().includes(q));
      const byDoc =
        words.length > 2
          ? names.filter((n) => !byName.includes(n) && `${docOf(n)?.s ?? ""} ${docOf(n)?.l ?? ""}`.toLowerCase().includes(words))
          : [];
      const hits = [...byName, ...byDoc];
      return { content: { total: hits.length, params: hits.slice(0, limit).map((n) => brief(n, ctx.params[n], docOf(n))) } };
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
      const limit = Math.min(Number(input.limit) || 30, 80);
      return { content: ctx.messages.slice(-limit).map((m) => ({ severity: m.severity, text: m.text, detail: m.detail })) };
    }

    case "live_telemetry": {
      const t = ctx.telemetry;
      if (!t) return noVehicle;
      const pick = ["armed", "mode", "roll", "pitch", "yaw", "heading", "airspeed", "groundspeed", "climb", "alt_rel", "alt_msl", "lat", "lon", "has_position", "gps_fix", "gps_sats", "gps_hdop", "battery_voltage", "battery_current", "battery_remaining", "link_loss_pct", "throttle"] as const;
      const out: Record<string, unknown> = {};
      for (const k of pick) out[k] = (t as unknown as Record<string, unknown>)[k];
      return { content: out };
    }

    case "find_settings": {
      const words = String(input.query ?? "").toLowerCase().split(/\s+/).filter(Boolean);
      const hit = (s: string) => words.length === 0 || words.some((w) => s.toLowerCase().includes(w));
      const rows = ctx.settingsIndex.filter((e) => hit(`${e.label} ${e.kw ?? ""} ${e.drawer}`)).slice(0, 40);
      const proposable = Object.entries(APP_SETTINGS)
        .filter(([k, d]) => hit(`${k} ${d.desc}`))
        .map(([k, d]) => ({ key: k, ...d, current: ctx.settings[k as AppSettingKey] }));
      return { content: { settings: rows.map((r) => ({ label: r.label, drawer: r.drawer })), canPropose: proposable } };
    }

    case "propose_param_change":
      return proposeParam(input, ctx);

    case "propose_setting_change": {
      const key = String(input.key) as AppSettingKey;
      const d = APP_SETTINGS[key];
      if (!d) return { content: { error: `${key} is not a setting you can propose; use show_setting instead` }, isError: true };
      let v = input.value as string | number | boolean;
      if (d.type === "bool") {
        if (v !== true && v !== false && v !== "true" && v !== "false") return { content: { error: "value must be true or false" }, isError: true };
        v = v === true || v === "true";
      }
      if (d.type === "number") {
        v = Number(v);
        if (!Number.isFinite(v) || v < d.min || v > d.max) return { content: { error: `value must be a number from ${d.min} to ${d.max}` }, isError: true };
      }
      if (d.type === "enum" && !(d.values as readonly string[]).includes(String(v))) return { content: { error: `value must be one of ${d.values.join(", ")}` }, isError: true };
      const proposal: Proposal = { kind: "setting", key, from: ctx.settings[key], to: v, why: String(input.why ?? "") };
      return { content: { shown: true, note: "The user sees a card and decides. Nothing has changed." }, proposal };
    }

    case "show_setting": {
      const label = String(input.label ?? "").trim().toLowerCase();
      const e = ctx.settingsIndex.find((x) => x.label.toLowerCase() === label) ?? ctx.settingsIndex.find((x) => x.label.toLowerCase().includes(label));
      if (!e || !label) return { content: { error: "no setting with that label; call find_settings first" }, isError: true };
      return { content: { shown: true, drawer: e.drawer }, proposal: { kind: "open", drawer: e.drawer, label: e.label } };
    }
  }
  return { content: { error: `no tool named ${name}` }, isError: true };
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
  if (Math.abs(to - p.value) < 1e-9) return { content: { note: `${name} is already ${to}; nothing to change` } };
  return { content: { shown: true, note: "The user sees a card with old and new value. Nothing has been sent to the vehicle; they decide whether to stage and write it." }, proposal };
}
