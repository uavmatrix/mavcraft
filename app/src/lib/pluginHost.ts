// The broker between MavCraft and UI plugins (host API 1).
//
// A UI plugin's page runs in an <iframe sandbox="allow-scripts"> served by the
// mcplugin: scheme (src-tauri/plugins.rs): an opaque origin with a strict
// content security policy, no Tauri, no network and no way into this window.
// It can only postMessage us. Every message is matched to its frame by
// `event.source` (never by what the message claims), and every call is
// checked against the permissions the pilot agreed to for that plugin.
// Fetches and storage go through Rust, which checks them again.
//
// Plugins get no raw vehicle commands here. A UI plugin with the gated
// `flight.command` permission may submit typed plans (`flight.*`), which go
// only to the command gate and supervisor (src-tauri/plugin_flight.rs,
// crates/mavcraft-agent): Rust checks the plugin and the pilot's grant for
// each vehicle again on every call. Approving, stopping for the pilot and
// granting are the pilot's (lib/pluginFlight.ts), never a plugin's.
import i18n from "../i18n";
import { proposeMission, proposeParams, readMission, readParams } from "./pluginProposals";
import { invoke } from "./vehicleInvoke";
import { live, useApp } from "./store";
import { useFleet, vehicleName } from "./fleet";
import { useUnits } from "./units";
import { installedOf, pluginName, usePlugins, type Manifest, type Permission } from "./plugins";
import { deviceValues } from "./pluginDrivers";
import { startPluginFlight, usePluginFlight, type PluginJob } from "./pluginFlight";
import { geojsonShapes, layerKey } from "./pluginContent";
import { cleanFindings, cleanPreflight, dropPlugin, keepOnly, setFindings, setLiveLayer, setPreflight, usePluginLive } from "./pluginLive";
import { planEvent, planInputs, type PlanEvent } from "./pluginPlan";
import { lastArea, viewKey } from "./flyMapView";

export const API = 1;

/** Telemetry fields a plugin may subscribe to (no links, addresses or ids beyond the system id). */
export const TELEMETRY_FIELDS = [
  "lat",
  "lon",
  "alt_rel",
  "alt_msl",
  "has_position",
  "heading",
  "groundspeed",
  "airspeed",
  "climb",
  "roll",
  "pitch",
  "yaw",
  "throttle",
  "armed",
  "mode",
  "battery_voltage",
  "battery_current",
  "battery_remaining",
  "gps_fix",
  "gps_sats",
  "gps_hdop",
  "press_abs",
] as const;
const FIELDS = new Set<string>(TELEMETRY_FIELDS);

/** Most messages a frame may send in a second, and pop-ups a plugin may show a minute. */
const RATE_PER_S = 60;
const NOTIFY_PER_MIN = 6;
const TELEMETRY_MS = 250;
const MAX_CONFIG_BYTES = 8 << 10;
const MAX_PLAN_BYTES = 32 << 10;
/** Largest GeoJSON a live map layer takes in one set. */
const MAX_LAYER_BYTES = 2 << 20;
/** Quiet time after a plan edit before plugins get the new plan. */
const PLAN_DEBOUNCE_MS = 700;
/** How often the plan's inputs are compared while a plugin watches it (the vehicle's home comes with telemetry). */
const PLAN_POLL_MS = 1000;

export interface FrameCtx {
  pluginId: string;
  /** The plugin's service page (no window), which gets its commands first. */
  service?: boolean;
  gadget: { id: string; instance: string } | null;
  /** The built-in view this gadget is shown in place of (`[[replaces]]`). */
  view?: string;
  /** The gadget's own settings, and how to save them. */
  getConfig?: () => unknown;
  setConfig?: (v: unknown) => void;
}

interface Frame {
  win: Window;
  ctx: FrameCtx;
  subs: Map<string, string[]>;
  window: { start: number; n: number };
  /** The plugin's SDK said hello: it listens for events now. */
  ready: boolean;
  /** Commands picked before that, sent right after the hello answer. */
  queue: Record<string, unknown>[];
  /** It asked for the planned mission (`plan.watch`, plan.check). */
  plan: boolean;
  /**
   * The channel to the document that said hello, made then and handed to it
   * alone. Its secrets (settings) go only this way: if the frame shows
   * another document later, that one can't read them.
   */
  port: MessagePort | null;
}

const frames = new Set<Frame>();
const notified = new Map<string, number[]>();
let timer: ReturnType<typeof setInterval> | null = null;
let listening = false;

function manifestOf(id: string): Manifest | null {
  const p = installedOf(id);
  return p?.runs ? p.manifest : null;
}

/** The plugin may use `p`: it asks for it, the pilot agreed to it, and it runs. */
export function allowed(id: string, p: Permission): boolean {
  const inst = installedOf(id);
  return !!inst?.runs && !!inst.manifest?.permissions.includes(p) && inst.acked.includes(p);
}

function cssVars(): Record<string, string> {
  if (typeof getComputedStyle === "undefined") return {};
  const cs = getComputedStyle(document.documentElement);
  const out: Record<string, string> = {};
  for (const k of ["--bg", "--panel", "--raised", "--line", "--fg", "--muted", "--dim", "--primary", "--ok", "--warn", "--bad"]) {
    const v = cs.getPropertyValue(k).trim();
    if (v) out[k] = v;
  }
  return out;
}

export function look() {
  return { theme: useApp.getState().settings.theme, vars: cssVars() };
}

function activeVehicle() {
  const v = useFleet.getState().vehicles.find((x) => x.active);
  const t = live.t;
  if (!t) return null;
  return { sysid: t.sysid, name: v ? vehicleName(v.sysid) : `#${t.sysid}`, class: t.class ?? null, firmware: t.firmware ?? null, sim: !!v?.sim };
}

/** Attitude is radians in MavCraft; the SDK promises degrees (yaw 0-360 like heading). */
const DEG = 180 / Math.PI;
const ANGLES: Record<string, (r: number) => number> = {
  roll: (r) => r * DEG,
  pitch: (r) => r * DEG,
  yaw: (r) => (((r * DEG) % 360) + 360) % 360,
};

export function values(fields: string[]) {
  const t = live.t as unknown as Record<string, unknown> | null;
  const out: Record<string, unknown> = {};
  for (const f of fields) {
    const v = t ? (t[f] ?? null) : null;
    out[f] = typeof v === "number" && ANGLES[f] ? ANGLES[f](v) : v;
  }
  return out;
}

/** Every frame gets the look again, once the page has applied it. */
const sendLook = () => setTimeout(() => frames.forEach((x) => post(x, { ev: "look", data: look() })), 50);

function post(f: Frame, msg: Record<string, unknown>, transfer?: Transferable[]) {
  try {
    // The frame's origin is opaque ("null"), so "*" is the only target that
    // reaches it; nothing in the message is more than this plugin may see.
    f.win.postMessage({ mcp: API, ...msg }, "*", transfer);
  } catch (e) {
    // A value that can't be sent must still answer the call, or the plugin waits forever.
    if (typeof msg.re === "number" && msg.ok) post(f, { re: msg.re, ok: false, error: String(e) });
  }
}

/**
 * Settings (with the plugin's secrets) only over the channel of the document
 * that said hello, and only while the frame is still the plugin's: never to
 * whatever the frame's window shows by the time a slow read ends.
 */
function postSecret(f: Frame, msg: Record<string, unknown>) {
  if (!frames.has(f) || !f.port) {
    if (typeof msg.re === "number") post(f, { re: msg.re, ok: false, error: "settings: the page has changed" });
    return;
  }
  try {
    f.port.postMessage({ mcp: API, ...msg });
  } catch (e) {
    if (typeof msg.re === "number" && msg.ok) f.port.postMessage({ mcp: API, re: msg.re, ok: false, error: String(e) });
  }
}

function tick() {
  const vehicle = activeVehicle();
  for (const f of frames) {
    if (!f.subs.size || !allowed(f.ctx.pluginId, "telemetry.read")) continue;
    const all = [...new Set([...f.subs.values()].flat())];
    post(f, { ev: "telemetry", data: { vehicle, values: values(all), devices: deviceValues() } });
  }
}

function ensureTimer() {
  const need = [...frames].some((f) => f.subs.size > 0);
  if (need && !timer) timer = setInterval(tick, TELEMETRY_MS);
  if (!need && timer) {
    clearInterval(timer);
    timer = null;
  }
}

class Refused extends Error {}
const need = (id: string, p: Permission) => {
  if (!allowed(id, p)) throw new Refused(`needs the ${p} permission`);
};
/** Flight calls: the permission, and only from a UI plugin's own pages. */
const needFlight = (id: string, m: Manifest) => {
  need(id, "flight.command");
  if (m.kind !== "ui") throw new Refused("only UI plugins fly through the broker");
};
const jobId = (v: unknown) => {
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0) throw new Refused("bad job id");
  return v;
};

async function handle(f: Frame, call: string, args: Record<string, unknown> | null): Promise<unknown> {
  const id = f.ctx.pluginId;
  const m = manifestOf(id);
  if (!m) throw new Refused("plugin off");
  const a = args ?? {};
  switch (call) {
    case "hello":
      // A second hello comes from another document in the same frame: it gets nothing more.
      if (f.ready || f.port) {
        drop(f);
        throw new Refused("the frame's page changed");
      }
      return {
        api: API,
        plugin: { id: m.id, name: pluginName(m), version: m.version },
        gadget: f.ctx.gadget ? { ...f.ctx.gadget, config: f.ctx.getConfig?.() ?? {} } : null,
        service: !!f.ctx.service,
        view: f.ctx.view ?? null,
        lang: i18n.language,
        look: look(),
        // The prefs store also holds its setters, which can't be posted: the data only.
        units: (({ dist, alt, speed, vspeed, temp }) => ({ dist, alt, speed, vspeed, temp }))(useUnits.getState()),
      };
    case "telemetry.subscribe": {
      need(id, "telemetry.read");
      const fields = Array.isArray(a.fields) ? (a.fields as unknown[]).filter((x): x is string => typeof x === "string" && FIELDS.has(x)) : [];
      const key = String(a.key ?? "");
      if (!key || f.subs.size >= 8) throw new Refused("bad subscription");
      f.subs.set(key, fields);
      ensureTimer();
      tick();
      return { fields };
    }
    case "telemetry.unsubscribe":
      f.subs.delete(String(a.key ?? ""));
      ensureTimer();
      return null;
    case "vehicles":
      need(id, "telemetry.read");
      return useFleet.getState().vehicles.map((v) => ({
        sysid: v.sysid,
        name: vehicleName(v.sysid),
        class: v.class ?? null,
        firmware: v.firmware ?? null,
        armed: v.armed,
        sim: v.sim,
        active: v.active,
        lat: v.has_position ? v.lat : null,
        lon: v.has_position ? v.lon : null,
      }));
    case "net.fetch":
      need(id, "net");
      return invoke("plugin_fetch", {
        id,
        url: String(a.url ?? ""),
        method: typeof a.method === "string" ? a.method : null,
        body: typeof a.body === "string" ? a.body : null,
        contentType: typeof a.contentType === "string" ? a.contentType : null,
      });
    case "settings.get":
      // Its own [[settings]] as the pilot set them; no permission (they're the plugin's own).
      return settingsFor(id);
    case "storage.get":
      need(id, "storage");
      return invoke("plugin_storage", { id, value: null });
    case "storage.set":
      need(id, "storage");
      await invoke("plugin_storage", { id, value: a.value ?? {} });
      return null;
    case "notify": {
      need(id, "notify");
      const now = Date.now();
      const recent = (notified.get(id) ?? []).filter((t) => now - t < 60_000);
      if (recent.length >= NOTIFY_PER_MIN) throw new Refused("too many pop-ups");
      notified.set(id, [...recent, now]);
      const level = ["info", "ok", "warn", "error"].includes(String(a.level)) ? (a.level as "info" | "ok" | "warn" | "error") : "info";
      const text = String(a.text ?? "").replace(/\s+/g, " ").trim().slice(0, 200);
      if (text) useApp.getState().toast(level, `${pluginName(m)}: ${text}`);
      return null;
    }
    case "gadget.config":
      need(id, "gadget");
      if (!f.ctx.gadget) throw new Refused("not a gadget");
      return f.ctx.getConfig?.() ?? {};
    case "gadget.setConfig": {
      need(id, "gadget");
      if (!f.ctx.gadget || !f.ctx.setConfig) throw new Refused("not a gadget");
      const json = JSON.stringify(a.value ?? {});
      if (json.length > MAX_CONFIG_BYTES) throw new Refused("more than 8 KB");
      f.ctx.setConfig(JSON.parse(json));
      return null;
    }
    case "map.set":
    case "map.clear": {
      need(id, "map.layer");
      const l = (m.map_layers ?? []).find((x) => x.live && x.id === String(a.layer ?? ""));
      if (!l) throw new Refused("not one of its live map layers");
      if (call === "map.clear") {
        setLiveLayer(layerKey(m, l), []);
        return { shapes: 0 };
      }
      const json = JSON.stringify(a.geojson ?? null);
      // Bytes as sent (UTF-8), not string length: descriptions in other scripts weigh more.
      if (json.length > MAX_LAYER_BYTES || utf8Bytes(json) > MAX_LAYER_BYTES) throw new Refused("GeoJSON larger than 2 MB");
      const shapes = geojsonShapes(JSON.parse(json));
      setLiveLayer(layerKey(m, l), shapes);
      return { shapes: shapes.length };
    }
    case "map.view": {
      // Where the pilot is looking: the centre and zoom of the main window's map as the shown
      // renderer (2D or 3D, Fly or Plan) last left it, or null before a map has shown.
      need(id, "map.layer");
      const a = lastArea(viewKey(false));
      if (!a) return null;
      return { lat: a.center[0], lon: a.center[1], zoom: a.zoom };
    }
    case "plan.watch":
      need(id, "plan.check");
      f.plan = true;
      void sendPlan([f]);
      return null;
    case "plan.report": {
      need(id, "plan.check");
      const key = String(a.key ?? "");
      // Findings for a plan that has changed since are dropped: a newer one is on its way.
      // None are taken while no plan is current (one is being worked out, or there is none).
      const now = usePluginLive.getState().planKey;
      if (!key || !now || key !== now) return { current: false };
      setFindings(id, key, cleanFindings(a.findings));
      return { current: true };
    }
    case "preflight.set":
      need(id, "preflight.item");
      setPreflight(id, cleanPreflight(a.item));
      return null;
    case "params.get":
      need(id, "params.propose");
      return readParams(a.names);
    case "params.propose":
      need(id, "params.propose");
      return proposeParams(id, pluginName(m), a.values, a.note);
    case "mission.get":
      need(id, "mission.propose");
      return readMission();
    case "mission.propose":
      need(id, "mission.propose");
      return proposeMission(id, pluginName(m), a.items, a.note);
    case "flight.vehicles":
      needFlight(id, m);
      return invoke("plugin_flight_vehicles", { plugin: id });
    case "flight.run": {
      needFlight(id, m);
      const plan = a.plan;
      if (!plan || typeof plan !== "object" || Array.isArray(plan)) throw new Refused("not a plan");
      const json = JSON.stringify(plan);
      if (json.length > MAX_PLAN_BYTES) throw new Refused("plan larger than 32 KB");
      return invoke("plugin_flight_run", { plugin: id, plan: JSON.parse(json) });
    }
    case "flight.job":
      needFlight(id, m);
      return invoke("plugin_flight_job", { plugin: id, id: jobId(a.id) });
    case "flight.abort":
      needFlight(id, m);
      return invoke("plugin_flight_abort", { plugin: id, id: jobId(a.id) });
    default:
      throw new Refused(`unknown call ${call}`);
  }
}

/** Its settings as the plugin reads them, secrets included (its own). */
async function settingsFor(id: string) {
  return (await invoke<{ values: Record<string, unknown> }>("plugin_settings_get", { id, reveal: true })).values;
}

const utf8 = typeof TextEncoder !== "undefined" ? new TextEncoder() : null;
const utf8Bytes = (s: string) => (utf8 ? utf8.encode(s).length : s.length * 3);

// The plan plugins check. Every change to what it depends on (rows, home,
// speeds) is a new revision: findings for the one before are refused at once,
// one build per revision is shared by every frame that watches, and only the
// latest revision's plan is ever sent.
let planTimer: ReturnType<typeof setTimeout> | null = null;
let planRev = 0;
/** What the plan was built from last (planInputs), to notice changes. */
let planSeen = "";
let building: { rev: number; p: Promise<PlanEvent | null> } | null = null;
let published: { rev: number; ev: PlanEvent | null } | null = null;

function buildPlan(): Promise<PlanEvent | null> {
  if (building?.rev !== planRev) {
    planSeen = planInputs();
    building = { rev: planRev, p: planEvent().catch(() => null) };
  }
  return building.p;
}

/** The plan now, to the frames that watch it (all that do and may, by default). */
async function sendPlan(to?: Frame[]) {
  const watching = () => (to ?? [...frames]).filter((x) => frames.has(x) && x.plan && allowed(x.ctx.pluginId, "plan.check"));
  if (!watching().length) return;
  const rev = planRev;
  const ev = published?.rev === rev ? published.ev : await buildPlan();
  // Changed while it was worked out: the newer revision's own send follows.
  if (rev !== planRev) return;
  if (published?.rev !== rev) {
    published = { rev, ev };
    usePluginLive.setState({ planKey: ev?.key ?? "" });
  }
  for (const x of watching()) post(x, { ev: "plan", data: ev });
}

function planChanged() {
  planRev++;
  published = null;
  if (usePluginLive.getState().planKey) usePluginLive.setState({ planKey: "" });
  if (planTimer) clearTimeout(planTimer);
  planTimer = setTimeout(() => {
    planTimer = null;
    void sendPlan();
  }, PLAN_DEBOUNCE_MS);
}

/** While a plugin watches the plan: has anything it depends on changed? */
function checkPlan() {
  if (![...frames].some((f) => f.plan)) return;
  if (planInputs() !== planSeen) planChanged();
}

/** The frame no longer speaks for its plugin (its page changed): it gets nothing more. */
function drop(f: Frame) {
  if (!frames.has(f)) return;
  frames.delete(f);
  f.port?.close();
  f.port = null;
  afterFrameGone(f);
}

/** The plugin's last frame here is gone: what it showed (map, findings, preflight) goes with it. */
function afterFrameGone(f: Frame) {
  ensureTimer();
  if (![...frames].some((x) => x.ctx.pluginId === f.ctx.pluginId)) dropPlugin(f.ctx.pluginId);
}

function markReady(f: Frame) {
  if (f.ready) return;
  f.ready = true;
  for (const q of f.queue.splice(0)) post(f, q);
}

function onMessage(e: MessageEvent) {
  let f: Frame | undefined;
  for (const x of frames) if (x.win === e.source) f = x;
  if (!f) return;
  const m = e.data as { mcp?: number; id?: number; call?: string; args?: Record<string, unknown> | null } | null;
  if (!m || m.mcp !== API || typeof m.id !== "number" || typeof m.call !== "string") return;
  const now = Date.now();
  if (now - f.window.start > 1000) f.window = { start: now, n: 0 };
  // Over the limit: refuse at once, so the plugin's call ends now with the
  // reason instead of waiting out the SDK's 30 s and blaming MavCraft.
  if (++f.window.n > RATE_PER_S) {
    post(f, { re: m.id, ok: false, error: `too many calls: at most ${RATE_PER_S} a second` });
    return;
  }
  const frame = f;
  const call = m.call;
  handle(frame, call, m.args && typeof m.args === "object" ? m.args : null).then(
    (value) => {
      if (call === "settings.get") return postSecret(frame, { re: m.id, ok: true, value: value ?? null });
      if (call === "hello") {
        // The channel for its secrets goes to this document only (see Frame.port).
        const ch = typeof MessageChannel !== "undefined" ? new MessageChannel() : null;
        frame.port = ch?.port1 ?? null;
        post(frame, { re: m.id, ok: true, value: value ?? null }, ch ? [ch.port2] : undefined);
        markReady(frame);
        return;
      }
      post(frame, { re: m.id, ok: true, value: value ?? null });
    },
    (err) => post(frame, { re: m.id, ok: false, error: err instanceof Error ? err.message : typeof err === "object" && err && "detail" in err ? String((err as { detail?: string }).detail) : String(err) }),
  );
}

/** What a command was picked on: the place on a map, or a vehicle. */
export interface CommandContext {
  at?: { lat: number; lon: number } | null;
  vehicle?: number | null;
}

/**
 * Hand a picked command to the plugin's code: its service page when it has
 * one running, otherwise each of its gadgets that is shown. Returns how many
 * frames got it (0: nothing of the plugin runs to take it).
 */
export function sendCommand(pluginId: string, command: string, ctx: CommandContext = {}): number {
  const mine = [...frames].filter((f) => f.ctx.pluginId === pluginId);
  const service = mine.filter((f) => f.ctx.service);
  const to = service.length ? service : mine;
  const data = { id: command, at: ctx.at ?? null, vehicle: ctx.vehicle ?? null };
  for (const f of to) {
    if (f.ready) post(f, { ev: "command", data });
    // Still loading: kept until its SDK says hello, so the command isn't lost.
    else if (f.queue.length < 16) f.queue.push({ ev: "command", data });
  }
  return to.length;
}

/** Job versions each frame was last sent, so each change goes out once. */
const sentJobs = new Map<string, number>();

/** A plugin's own job changed: tell its frames (no other plugin's). */
export function forwardJobs(jobs: PluginJob[]) {
  for (const { plugin, job } of jobs) {
    const k = `${plugin}#${job.id}`;
    if ((sentJobs.get(k) ?? -1) >= job.version) continue;
    sentJobs.set(k, job.version);
    if (!allowed(plugin, "flight.command")) continue;
    for (const f of frames) if (f.ctx.pluginId === plugin) post(f, { ev: "job", data: job });
  }
  if (sentJobs.size > 500) for (const k of [...sentJobs.keys()].slice(0, 250)) sentJobs.delete(k);
}

/** A plugin frame is shown: let it talk to us. Returns the function that ends it. */
export function registerFrame(win: Window, ctx: FrameCtx): () => void {
  if (!listening) {
    listening = true;
    window.addEventListener("message", onMessage);
    // Theme and language follow MavCraft's.
    useApp.subscribe((s, p) => {
      if (s.settings.theme !== p.settings.theme || s.settings.pluginTheme !== p.settings.pluginTheme) sendLook();
    });
    i18n.on("languageChanged", (lang) => frames.forEach((x) => post(x, { ev: "lang", data: lang })));
    // The pilot changed one of a plugin's settings: its frames hear of it (no other plugin's).
    void import("@tauri-apps/api/event")
      .then(({ listen }) =>
        listen<{ id: string; values: Record<string, unknown> }>("plugin-settings", (e) => {
          const mine = [...frames].filter((f) => f.ctx.pluginId === e.payload.id && manifestOf(f.ctx.pluginId));
          // The event leaves secrets out: read them again for the plugin's own frames.
          if (mine.length) void settingsFor(e.payload.id).then((values) => mine.forEach((f) => postSecret(f, { ev: "settings", data: values })), () => {});
        }),
      )
      .catch(() => {});
    // Job changes reach a plugin's frames in any window (pop-outs too).
    startPluginFlight();
    usePluginFlight.subscribe((s, p) => {
      if (s.jobs !== p.jobs) forwardJobs(s.jobs);
    });
    usePlugins.subscribe((s, p) => {
      // The theme's plugin stopped, updated or came back: the look changed with it.
      if (s.state !== p.state && useApp.getState().settings.pluginTheme) sendLook();
      // A plugin switched off loses its telemetry at once, and its map shapes, findings and preflight item.
      for (const x of frames) if (!installedOf(x.ctx.pluginId)?.runs) x.subs.clear();
      keepOnly(new Set((s.state?.installed ?? []).filter((i) => i.runs).map((i) => i.id)));
      ensureTimer();
    });
    // The plan changed: plugins that check it get it again once editing pauses.
    // Its home comes with telemetry (not a store change), so it is looked at every second too.
    useApp.subscribe((s, p) => {
      if (s.mission !== p.mission || s.settings !== p.settings || s.params !== p.params || s.vehicleSeen !== p.vehicleSeen) checkPlan();
    });
    setInterval(checkPlan, PLAN_POLL_MS);
  }
  const f: Frame = { win, ctx, subs: new Map(), window: { start: 0, n: 0 }, ready: false, queue: [], plan: false, port: null };
  frames.add(f);
  return () => drop(f);
}

/** Tell a gadget frame its settings changed (from another window, an import...). */
export function pushConfig(win: Window, config: unknown) {
  for (const f of frames) if (f.win === win) post(f, { ev: "config", data: config });
}

/** Test hook. */
export const _test = {
  frames,
  handle,
  onMessage,
  planChanged,
  sentJobs,
  /** As if the frame's SDK said hello. */
  ready: (win: Window) => [...frames].filter((f) => f.win === win).forEach(markReady),
};
