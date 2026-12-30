// Preflight checklist: automatic checks evaluated live from telemetry, and
// manual items the operator ticks. One editable list per vehicle type. Ticks
// are not saved: they reset when the vehicle disarms after a flight and when a
// new link opens.
import { onSavedElsewhere } from "./prefs";
import { onOtherLink } from "./fleet";
import { setFold } from "./folds";
import { create } from "zustand";
import { invoke } from "./vehicleInvoke";
import i18n from "../i18n";
import type { FlightMode, HealthStatus, Param, StatusText, Telemetry } from "./core";
import { fromPx4, useHealth } from "./autopilotChecks";
import { heardTelemetry, useApp, vehicleSwitches } from "./store";
import { useMissionCache, type MissionCache } from "./missionCache";
import { useNet } from "./offline";
import { maintenanceFor, useLogbook, type MaintenanceCheck } from "./logbook";
import { prefs as unitPrefs, toDisplay, unitOf, type UnitPrefs } from "./units";
import { usePluginLive, type PluginPreflight } from "./pluginLive";
import { pluginManifest, pluginName, runningManifests, usePlugins, type PluginsState } from "./plugins";
import { isolate } from "./bidi";
import { useLogs, type LogStatus } from "./logs";
import { DISK_WARN, formatBytes } from "./tabState";

const runningIds = (st: PluginsState | null) => new Set(runningManifests(st).map((m) => m.id));

export type Profile = "copter" | "plane" | "vtol" | "rover";
export const PROFILES: Profile[] = ["copter", "plane", "vtol", "rover"];

export type AutoCheck = "gps" | "sats" | "hdop" | "link" | "battV" | "battPct" | "mode" | "alt" | "ekf" | "prearm" | "rc" | "mapCache" | "maintenance" | "disk";
export const AUTO_CHECKS: AutoCheck[] = ["gps", "sats", "hdop", "link", "battV", "battPct", "mode", "alt", "ekf", "prearm", "rc", "mapCache", "maintenance", "disk"];

export interface ChecklistItem {
  id: string;
  kind: "auto" | "manual";
  /** Automatic checks: which one. */
  check?: AutoCheck;
  /** Limit for the check; unset = the default (or, for battery voltage, from the vehicle's parameters). */
  threshold?: number;
  /** Text the operator wrote. Built-in items use `key` so they follow the language. */
  label?: string;
  key?: string;
}

export type Level = "ok" | "bad" | "unknown";

export interface CheckResult {
  level: Level;
  /** Current value, ready to show. */
  value: string;
  /** The rule, e.g. "≥ 3D". */
  rule: string;
  /** Extra detail, e.g. the last PreArm message. */
  detail?: string;
}

/** Defaults and units of each automatic check's threshold. Checks without one take no threshold. */
export const THRESHOLDS: Partial<Record<AutoCheck, { def: number; unit: string; step: number; min: number; max: number }>> = {
  gps: { def: 3, unit: "", step: 1, min: 2, max: 6 },
  sats: { def: 6, unit: "", step: 1, min: 0, max: 40 },
  hdop: { def: 2, unit: "", step: 0.1, min: 0.5, max: 10 },
  link: { def: 70, unit: "%", step: 5, min: 0, max: 100 },
  battV: { def: 0, unit: "V", step: 0.1, min: 0, max: 100 },
  battPct: { def: 50, unit: "%", step: 5, min: 0, max: 100 },
  alt: { def: 5, unit: "m", step: 1, min: 1, max: 100 },
  ekf: { def: 0.5, unit: "", step: 0.05, min: 0.1, max: 1 },
  disk: { def: DISK_WARN / 1024 ** 3, unit: "GB", step: 0.5, min: 0.5, max: 500 },
};

// ---------------------------------------------------------------- defaults

const auto = (check: AutoCheck): ChecklistItem => ({ id: `a.${check}`, kind: "auto", check });
const manual = (key: string): ChecklistItem => ({ id: `m.${key}`, kind: "manual", key: `preflight.item.${key}` });
const COMMON_AUTO: AutoCheck[] = [...AUTO_CHECKS];

const DEFAULT_MANUAL: Record<Profile, string[]> = {
  copter: ["props", "motors", "frame", "battery", "gpsMast", "payload", "area"],
  plane: ["wings", "linkages", "servosInput", "servosAttitude", "cg", "prop", "pitot", "battery", "area"],
  vtol: ["liftProps", "prop", "wings", "linkages", "servosAttitude", "cg", "pitot", "battery", "area"],
  rover: ["wheels", "steering", "battery", "payload", "area"],
};

export function defaultItems(p: Profile): ChecklistItem[] {
  const autos = COMMON_AUTO.filter((c) => !(p === "rover" && c === "alt"));
  return [...autos.map(auto), ...DEFAULT_MANUAL[p].map(manual)];
}

// ---------------------------------------------------------------- settings

export interface PreflightSettings {
  /** Edited lists by profile; missing = the defaults. */
  lists: Partial<Record<Profile, ChecklistItem[]>>;
  /** Ask before arming when items are not passed (never blocks). */
  warnOnArm: boolean;
}

const KEY = "mavcraft.preflight";

function load(): PreflightSettings {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw) return { lists: {}, warnOnArm: true, ...JSON.parse(raw) };
  } catch {
    /* storage unavailable */
  }
  return { lists: {}, warnOnArm: true };
}

interface PreflightStore {
  settings: PreflightSettings;
  /** Profile picked by hand this session; null = from the vehicle. */
  override: Profile | null;
  /** Ticked manual items, by item id. */
  ticked: Record<string, true>;
  editing: boolean;
  /** An arm request waiting for "arm anyway". */
  armPrompt: boolean;
  set: (p: Partial<PreflightStore>) => void;
  save: (p: Partial<PreflightSettings>) => void;
}

export const usePreflight = create<PreflightStore>((set, get) => ({
  settings: load(),
  override: null,
  ticked: {},
  editing: false,
  armPrompt: false,
  set: (p) => set(p),
  save: (p) => {
    const settings = { ...get().settings, ...p };
    try {
      localStorage.setItem(KEY, JSON.stringify(settings));
    } catch {
      /* ignore */
    }
    set({ settings });
  },
}));

// Checklists edited in one window show in the others.
onSavedElsewhere(KEY, () => usePreflight.setState({ settings: load() }));

export function itemsFor(p: Profile, s: PreflightSettings = usePreflight.getState().settings): ChecklistItem[] {
  return s.lists[p] ?? defaultItems(p);
}

export function setItems(p: Profile, items: ChecklistItem[]) {
  const s = usePreflight.getState();
  s.save({ lists: { ...s.settings.lists, [p]: items } });
}

export function resetItems(p: Profile) {
  const s = usePreflight.getState();
  const lists = { ...s.settings.lists };
  delete lists[p];
  s.save({ lists });
}

export function moveItem(items: ChecklistItem[], from: number, to: number): ChecklistItem[] {
  if (to < 0 || to >= items.length || from === to) return items;
  const out = items.slice();
  const [it] = out.splice(from, 1);
  out.splice(to, 0, it);
  return out;
}

export function itemLabel(it: ChecklistItem): string {
  if (it.label) return it.label;
  if (it.key) return i18n.t(it.key);
  return it.check ? i18n.t(`preflight.check.${it.check}`) : "";
}

// ---------------------------------------------------------------- profile

/** The checklist profile for a vehicle: VTOL MAV_TYPEs and QuadPlanes are VTOL, boats use the rover list. */
export function profileOf(t: Telemetry | null, params: Record<string, Param>): Profile {
  if (!t) return "copter";
  if (t.mav_type >= 19 && t.mav_type <= 25) return "vtol";
  if (t.class === "plane") return (params.Q_ENABLE?.value ?? 0) > 0 ? "vtol" : "plane";
  if (t.class === "rover" || t.class === "boat") return "rover";
  return "copter";
}

// ---------------------------------------------------------------- checks

const SENSOR_RC = 0x10000;
const SENSOR_PREARM = 0x10000000;
const PREARM_RE = /^(PreArm|Preflight Fail|Arm:|Arming denied)/i;
/** ArduPilot repeats failing PreArm messages every 30 s while disarmed. */
const PREARM_FRESH_MS = 40_000;

/** Arrival time (performance.now()) of the newest pre-arm failure message. */
let lastPrearm: { text: string; at: number } | null = null;
/** The messages already looked at. The list is capped (oldest dropped) and its newest can be replaced, so neither a count nor a position says what is new. */
let seen = new Set<StatusText>();

/** Note pre-arm failures as they arrive (the messages list carries link time, not wall time). */
export function notePrearmMessages(messages: StatusText[], now = performance.now()) {
  for (const m of messages) if (!seen.has(m) && PREARM_RE.test(m.text)) lastPrearm = { text: m.text, at: now };
  seen = new Set(messages);
}

/** The newest pre-arm failure message, while it is still fresh. */
export const freshPrearm = (now = performance.now()): string | null => (lastPrearm && now - lastPrearm.at < PREARM_FRESH_MS ? lastPrearm.text : null);

export function resetPrearm() {
  lastPrearm = null;
  seen = new Set();
}

const FIX = ["—", "—", "2D", "3D", "DGPS", "RTK float", "RTK fixed"];
const fixName = (f: number) => FIX[f] ?? String(f);

export interface CheckContext {
  params: Record<string, Param>;
  linkAgeOk: boolean;
  now?: number;
  /** PX4's own arming verdict for the mode it is in (health and arming events), and its first reason. */
  px4Arm?: { canArm: boolean; detail?: string } | null;
  /** How much of the mission's map and elevation is stored. */
  mapCache?: MissionCache;
  /** Internet reachable (tile servers answer). */
  online?: boolean;
  /** Service items due on this aircraft (from the logbook). */
  maintenance?: MaintenanceCheck | null;
  /** The telemetry log: whether it is on, its last failure and the room left for it. */
  logs?: Pick<LogStatus, "enabled" | "error" | "free_bytes"> | null;
  /** Display units (default: the user's). */
  units?: UnitPrefs;
  /** Automatic items that running plugins add (`preflight.item`), after the list's own. */
  plugins?: PluginRow[];
}

/** A running plugin's automatic item, with the plugin's name as its label. */
export interface PluginRow extends PluginPreflight {
  id: string;
  label: string;
}

/** Plugin items for the checklist: running plugins only, sorted by name. */
export function pluginRows(items: Record<string, PluginPreflight>, running: Set<string>): PluginRow[] {
  return Object.entries(items)
    .filter(([id]) => running.has(id))
    .map(([id, it]) => ({ ...it, id, label: pluginName(pluginManifest(id)) }))
    .sort((a, b) => a.label.localeCompare(b.label));
}

const pct = (v: number) => isolate(`${Math.floor(v * 100)} %`);

/** Map and elevation stored for the mission's area. Not cached only fails while offline: online, the map still loads. */
function mapCheck(c: MissionCache | undefined, online: boolean): CheckResult {
  const tr = (k: string, o?: Record<string, unknown>) => i18n.t(k, { ...o });
  if (!c || c.level === "none") return { level: "unknown", value: tr("preflight.value.noMission"), rule: "" };
  if (c.level === "cached") return { level: "ok", value: tr("preflight.value.cached"), rule: "" };
  const parts = [c.map !== null ? tr("preflight.value.mapShare", { pct: pct(c.map) }) : "", c.elevation !== null ? tr("preflight.value.terrainShare", { pct: pct(c.elevation) }) : ""];
  const least = Math.min(c.map ?? 1, c.elevation ?? 1);
  const detail = `${parts.filter(Boolean).join(" · ")}. ${tr(c.mapNotAllowed ? "preflight.mapCacheBrowsed" : "preflight.mapCacheHow")}`;
  return { level: online ? "unknown" : "bad", value: tr("preflight.value.stored", { pct: pct(least) }), rule: "", detail };
}

/**
 * Parts due for service on this aircraft. Shown amber, never red: it never
 * stops or questions an arm, it is a reminder (the logbook owns the details).
 */
function maintenanceCheck(m: MaintenanceCheck | null | undefined): CheckResult {
  const tr = (k: string, o?: Record<string, unknown>) => i18n.t(k, { ...o });
  if (!m || !m.known) return { level: "unknown", value: "—", rule: "", detail: tr("preflight.maintenanceUnknown") };
  if (m.due.length === 0) return { level: "ok", value: tr("preflight.value.nothingDue"), rule: "" };
  const due = m.due.filter((d) => d.due === "due");
  const names = (due.length ? due : m.due).map((d) => d.name || tr(`logbook.partKind.${d.kind}`));
  return {
    level: "unknown",
    value: tr(due.length ? "preflight.value.serviceDue" : "preflight.value.serviceSoon", { count: names.length }),
    rule: "",
    detail: names.join(", "),
  };
}

/** Room on the disk for this flight's log. A log that already failed to write fails it too. */
function diskCheck(l: CheckContext["logs"], minGB: number): CheckResult {
  const tr = (k: string, o?: Record<string, unknown>) => i18n.t(k, { ...o });
  if (l?.error) return { level: "bad", value: tr("preflight.value.logStopped"), rule: "", detail: l.error };
  if (l && !l.enabled) return { level: "unknown", value: tr("preflight.value.logOff"), rule: "" };
  if (!l || l.free_bytes === null) return { level: "unknown", value: "—", rule: "" };
  const ok = l.free_bytes >= minGB * 1024 ** 3;
  return { level: ok ? "ok" : "bad", value: tr("preflight.value.free", { size: formatBytes(l.free_bytes) }), rule: isolate(`≥ ${minGB} GB`), detail: ok ? undefined : tr("preflight.diskHow") };
}

export function evaluate(check: AutoCheck, t: Telemetry | null, threshold: number | undefined, ctx: CheckContext): CheckResult {
  const tr = (k: string, o?: Record<string, unknown>) => i18n.t(k, { ...o });
  const lim = threshold ?? THRESHOLDS[check]?.def ?? 0;
  if (check === "mapCache") return mapCheck(ctx.mapCache, ctx.online ?? true);
  if (check === "maintenance") return maintenanceCheck(ctx.maintenance);
  if (check === "disk") return diskCheck(ctx.logs, lim);
  if (!t) return { level: "unknown", value: "—", rule: "" };
  switch (check) {
    case "gps":
      return { level: t.gps_fix >= lim ? "ok" : "bad", value: fixName(t.gps_fix), rule: `≥ ${fixName(lim)}` };
    case "sats":
      return { level: t.gps_sats >= lim ? "ok" : "bad", value: tr("preflight.value.sats", { n: t.gps_sats }), rule: `≥ ${lim}` };
    case "hdop": {
      const h = t.gps_hdop;
      if (!(h > 0) || h >= 99) return { level: t.gps_fix >= 2 ? "unknown" : "bad", value: "—", rule: `≤ ${lim}` };
      return { level: h <= lim ? "ok" : "bad", value: h.toFixed(2), rule: `≤ ${lim}` };
    }
    case "link": {
      const q = Math.max(0, Math.min(100, Math.round(100 - t.link_loss_pct)));
      const ok = ctx.linkAgeOk && q >= lim;
      const rssi = t.rssi > 0 && t.rssi < 255 ? ` · RSSI ${t.rssi}` : "";
      return { level: ok ? "ok" : "bad", value: `${ctx.linkAgeOk ? q : 0}%${rssi}`, rule: isolate(`≥ ${lim}%`) };
    }
    case "battV": {
      const v = t.battery_voltage;
      let min = threshold ?? 0;
      let source = "";
      if (!min) {
        const arm = ctx.params.BATT_ARM_VOLT?.value ?? 0;
        const low = ctx.params.BATT_LOW_VOLT?.value ?? 0;
        min = arm > 0 ? arm : low;
        source = arm > 0 ? "BATT_ARM_VOLT" : low > 0 ? "BATT_LOW_VOLT" : "";
      }
      if (!(v > 0.5)) return { level: "bad", value: "0 V", rule: min ? isolate(`> ${min.toFixed(1)} V`) : "> 0 V" };
      return { level: v > min ? "ok" : "bad", value: isolate(`${v.toFixed(2)} V`), rule: min ? isolate(`> ${min.toFixed(1)} V`) : "> 0 V", detail: source || undefined };
    }
    case "battPct": {
      const r = t.battery_remaining;
      if (r < 0) return { level: "unknown", value: "—", rule: isolate(`≥ ${lim}%`), detail: tr("preflight.noBattPct") };
      return { level: r >= lim ? "ok" : "bad", value: isolate(`${r}%`), rule: isolate(`≥ ${lim}%`) };
    }
    case "mode": {
      const known = !!t.mode && !/^(unknown|mode \d+|\d+)$/i.test(t.mode);
      return { level: known ? "ok" : "bad", value: t.mode || tr("preflight.value.unknown"), rule: tr("preflight.rule.known") };
    }
    case "alt": {
      // The limit is kept in metres; both are shown in the user's altitude unit.
      const a = t.alt_rel;
      const u = ctx.units ?? unitPrefs();
      const unit = unitOf("alt", u);
      const shownLim = +toDisplay("alt", lim, u).toFixed(1);
      return { level: Math.abs(a) < lim ? "ok" : "bad", value: `${toDisplay("alt", a, u).toFixed(1)} ${unit}`, rule: `< ${shownLim} ${unit}` };
    }
    case "ekf": {
      const worst = Math.max(t.ekf_vel_var, t.ekf_pos_var, t.ekf_hgt_var, t.ekf_compass_var);
      if (!t.ekf_flags && worst === 0) return { level: "unknown", value: "—", rule: `< ${lim}`, detail: tr("preflight.noEkf") };
      return { level: worst < lim ? "ok" : "bad", value: worst.toFixed(2), rule: `< ${lim}` };
    }
    case "prearm": {
      const now = ctx.now ?? performance.now();
      const fresh = lastPrearm && now - lastPrearm.at < PREARM_FRESH_MS ? lastPrearm.text : undefined;
      // PX4 with a health and arming report: its own verdict, for the mode it is in.
      if (ctx.px4Arm) {
        const ok = ctx.px4Arm.canArm;
        return { level: ok ? "ok" : "bad", value: tr(ok ? "preflight.value.passed" : "preflight.value.failing"), rule: "", detail: ok ? undefined : ctx.px4Arm.detail };
      }
      if (t.sensors_present & SENSOR_PREARM) {
        const ok = (t.sensors_health & SENSOR_PREARM) !== 0;
        return { level: ok ? "ok" : "bad", value: tr(ok ? "preflight.value.passed" : "preflight.value.failing"), rule: "", detail: ok ? undefined : fresh };
      }
      // No pre-arm bit (PX4, older firmware): go by recent PreArm / Preflight Fail messages.
      if (fresh) return { level: "bad", value: tr("preflight.value.failing"), rule: "", detail: fresh };
      return { level: "unknown", value: tr("preflight.value.noReport"), rule: "" };
    }
    case "rc": {
      const hasRc = t.rc_count > 0 && t.rc.some((v) => v > 800);
      if (t.sensors_present & SENSOR_RC) {
        const ok = (t.sensors_health & SENSOR_RC) !== 0;
        return { level: ok ? "ok" : "bad", value: tr(ok ? "preflight.value.rcOk" : "preflight.value.rcFailsafe"), rule: "" };
      }
      return { level: hasRc ? "ok" : "bad", value: tr(hasRc ? "preflight.value.rcOk" : "preflight.value.noRc"), rule: "" };
    }
  }
}

export interface ItemState {
  item: ChecklistItem;
  label: string;
  /** Automatic checks only. */
  result?: CheckResult;
  passed: boolean;
  /** Set when a running plugin adds this item (its id). */
  plugin?: string;
}

export interface ChecklistState {
  profile: Profile;
  rows: ItemState[];
  passed: number;
  total: number;
  /** Labels of the items that are not passed. */
  failing: string[];
  complete: boolean;
}

export function computeChecklist(
  profile: Profile,
  items: ChecklistItem[],
  t: Telemetry | null,
  ticked: Record<string, true>,
  ctx: CheckContext,
): ChecklistState {
  const rows = items.map((item): ItemState => {
    const label = itemLabel(item);
    if (item.kind === "auto" && item.check) {
      const result = evaluate(item.check, t, item.threshold, ctx);
      // "No report" counts as passed: some autopilots never send it; the row shows it amber.
      // Without a vehicle nothing was checked at all.
      return { item, label, result, passed: !!t && result.level !== "bad" };
    }
    return { item, label, passed: !!ticked[item.id] };
  });
  for (const p of ctx.plugins ?? []) {
    const result: CheckResult = { level: p.level, value: p.value, rule: "", ...(p.detail ? { detail: p.detail } : {}) };
    rows.push({ item: { id: `plugin:${p.id}`, kind: "auto", label: p.label }, label: p.label, result, passed: p.level !== "bad", plugin: p.id });
  }
  const failing = rows.filter((r) => !r.passed).map((r) => r.label);
  const passed = rows.length - failing.length;
  return { profile, rows, passed, total: rows.length, failing, complete: rows.length > 0 && failing.length === 0 };
}

// ---------------------------------------------------------------- live

/** The checklist for the connected vehicle, refreshed with the 5 Hz telemetry. */
export function useChecklist(): ChecklistState {
  const t = useApp(heardTelemetry);
  const params = useApp((s) => s.params);
  const modes = useApp((s) => s.modes);
  const vehicleLost = useApp((s) => s.vehicleLost);
  const health = useHealth((h) => h.status);
  const { settings, override, ticked } = usePreflight();
  const mapCache = useMissionCache();
  const online = useNet((n) => n.online);
  const logbook = useLogbook((s) => s.view);
  const pluginItems = usePluginLive((s) => s.preflight);
  const plugins = usePlugins((s) => s.state);
  const logs = useLogs((s) => s.status);
  const profile = override ?? profileOf(t, params);
  return computeChecklist(profile, itemsFor(profile, settings), t, ticked, {
    params,
    linkAgeOk: !!t && !vehicleLost && t.heartbeat_age_ms < 3000,
    px4Arm: px4Arm(health, t, modes),
    mapCache,
    online,
    maintenance: maintenanceFor(logbook, t?.sysid, Date.now()),
    logs,
    plugins: pluginRows(pluginItems, runningIds(plugins)),
  });
}

/** PX4's verdict for the preflight "Pre-arm checks" row. */
function px4Arm(health: HealthStatus | null, t: Telemetry | null, modes: FlightMode[]): CheckContext["px4Arm"] {
  if (!t || t.firmware !== "px4") return null;
  const v = fromPx4(health, t.custom_mode, modes);
  if (!v || v.canArm === null) return null;
  return { canArm: v.canArm, detail: v.groups[0]?.items[0]?.text };
}

/** The checklist outside React. */
export function checklistNow(): ChecklistState {
  const a = useApp.getState();
  const p = usePreflight.getState();
  const profile = p.override ?? profileOf(a.t, a.params);
  return computeChecklist(profile, itemsFor(profile, p.settings), a.t, p.ticked, {
    params: a.params,
    linkAgeOk: !!a.t && !a.vehicleLost && a.t.heartbeat_age_ms < 3000,
    px4Arm: px4Arm(useHealth.getState().status, a.t, a.modes),
    mapCache: useMissionCache.getState(),
    online: useNet.getState().online,
    maintenance: maintenanceFor(useLogbook.getState().view, a.t?.sysid, Date.now()),
    logs: useLogs.getState().status,
    plugins: pluginRows(usePluginLive.getState().preflight, runningIds(usePlugins.getState().state)),
  });
}

const logChecklist = (c: ChecklistState) =>
  invoke("log_checklist", { profile: c.profile, passed: c.passed, total: c.total, failed: c.failing, complete: c.complete }).catch(() => {});

let loggedComplete = false;
let started = false;

/** Follow arming, links and messages: reset ticks after each flight and log the checklist. Main window only. */
export function startPreflight() {
  if (started) return;
  started = true;
  let armed = useApp.getState().t?.armed ?? false;
  let link = useApp.getState().linkUrl;
  let switches = vehicleSwitches.n;
  let syncArmed = false;
  useApp.subscribe((s, prev) => {
    // Another drone made active (a fleet on one link): its checklist starts
    // fresh, so items ticked and PreArm text seen on the last one don't count
    // for it. Done as the switch starts (it clears t), before the new drone's
    // messages load, so none of those are lost.
    if (vehicleSwitches.n !== switches) {
      switches = vehicleSwitches.n;
      resetPrearm();
      resetTicks();
      syncArmed = true;
    }
    // The new drone's armed state is not an arm or disarm (nothing to log).
    if (syncArmed && s.t) {
      syncArmed = false;
      armed = s.t.armed;
    }
    if (s.messages !== prev.messages) notePrearmMessages(s.messages);
    if (s.linkUrl !== link) {
      // Another vehicle's link closed: the one in use is still the same.
      const same = onOtherLink(s.t?.sysid, link);
      link = s.linkUrl;
      if (!same) {
        resetPrearm();
        resetTicks();
      }
    }
    const now = s.t?.armed ?? false;
    if (now !== armed) {
      armed = now;
      if (now) {
        // Arming with items open goes in the operator log; a complete list was logged when it completed.
        const c = checklistNow();
        if (!c.complete) void logChecklist(c);
        usePreflight.getState().set({ armPrompt: false });
      } else resetTicks();
    }
  });
  // Log the list once each time it becomes complete before a flight.
  usePreflight.subscribe(() => maybeLogComplete());
  useApp.subscribe((s, prev) => s.t !== prev.t && maybeLogComplete());
}

function maybeLogComplete() {
  const t = useApp.getState().t;
  if (!t || t.armed) return;
  const c = checklistNow();
  if (c.complete && !loggedComplete) {
    loggedComplete = true;
    void logChecklist(c);
  }
}

export function resetTicks() {
  loggedComplete = false;
  usePreflight.getState().set({ ticked: {}, armPrompt: false });
}

export function toggleTick(id: string) {
  const s = usePreflight.getState();
  const ticked = { ...s.ticked };
  if (ticked[id]) delete ticked[id];
  else ticked[id] = true;
  s.set({ ticked });
}

/**
 * Arm through the checklist: with the warning on and items not passed, show
 * the "arm anyway" prompt instead and return false. Never blocks: the prompt
 * always offers arming.
 */
export function shouldArmNow(): boolean {
  const p = usePreflight.getState();
  if (!p.settings.warnOnArm) return true;
  if (checklistNow().complete) return true;
  p.set({ armPrompt: true });
  // The prompt sits in the Vehicle drawer's Actions section: make sure it is open.
  setFold("vehicle.actions", true);
  return false;
}

export const newItemId = () => `u.${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
