// The snapshot the assistant's tools read: plain copies taken from the app's
// stores just before a request. Only what the user's share switches allow is
// copied; nothing in it can act on the app or the vehicle.
import i18n from "../../i18n";
import { usePx4Meta } from "../px4";
import { useParamDocs, type Docs } from "../paramDocs";
import { SETTINGS_INDEX } from "../settingsIndex";
import { live, useApp } from "../store";
import { vehicleSpeeds } from "../missionStats";
import { currentVehicle, planVehicle, useSurvey, useSurveyPrefs } from "../surveyState";
import type { AiContext } from "./tools";
import { settingRows } from "./settingStores";
import type { AiShare } from "./settings";
import { ACFLY_DOCS } from "./acflyDocs";
import type { PlanContext } from "./missionPlan";
import { fleetDirectory, linkOfVehicle } from "../fleetDirectory";
import { logItemFor } from "../messageLog";
import { modeLabel } from "../modeName";
import { vehicleRows } from "./vehicles";
import { freshPrearmTexts, fromArduPilot, fromPx4, useHealth } from "../autopilotChecks";
import { sensorRows } from "../sensorHealth";
import { useReview } from "../review";
import type { AiHealth } from "./tools";
import type { Telemetry } from "../core";

/**
 * Which vehicle, on which link, the app is showing now (null when none). The
 * link is the vehicle's own: the app's (`linkUrl`) is the first one open, and
 * becomes another when that one is closed.
 */
export function vehicleKey(s: { t: { sysid: number; compid: number } | null; linkUrl?: string | null } = useApp.getState()): string | null {
  const t = s.t;
  if (!t) return null;
  return `${linkOfVehicle(t.sysid) ?? s.linkUrl ?? ""}#${t.sysid}:${t.compid}`;
}

export function snapshot(share: AiShare): AiContext {
  const s = useApp.getState();
  const t = s.t;
  // ACFLY says PX4, but PX4's parameter docs don't describe it.
  const docs: Docs | null = t?.flavor === "acfly" ? ACFLY_DOCS : t?.firmware === "px4" ? (usePx4Meta.getState().params as Docs | null) : t?.firmware === "ardupilot" ? useParamDocs.getState().params : null;
  const dir = fleetDirectory();
  const vehicles = vehicleRows(dir, t ? { sysid: t.sysid, firmware: t.firmware, flavor: t.flavor, class: t.class, armed: t.armed, mode: t.mode } : null, share.telemetry);
  const shown = t ? vehicles.find((v) => v.sysid === t.sysid) : undefined;
  return {
    vehicles,
    vehicleLinks: Object.fromEntries(dir.vehicles.map((v) => [v.sysid, v.link])),
    vehicle: t
      ? {
          id: vehicleKey(s) ?? "",
          name: shown?.name ?? `system ${t.sysid}`,
          ...(shown?.link ? { link: shown.link } : {}),
          sysid: t.sysid,
          firmware: t.firmware,
          flavor: t.flavor,
          class: t.class,
          armed: t.armed,
          mode: t.mode,
          release: t.firmware === "ardupilot" ? useParamDocs.getState().key : null,
          board: null,
        }
      : null,
    params: share.params ? { ...s.params } : {},
    defaults: share.params ? { ...s.paramDefaults } : {},
    docs: share.params ? docs : null,
    // Each text with the vehicle that sent it: texts from every drone in the fleet come in here.
    // All the store keeps: recent_messages filters by drone first, then takes the newest.
    messages: share.messages
      ? s.messages.map((m) => ({ severity: m.severity, text: m.from ? m.from.text : m.text, ...(m.detail ? { detail: m.detail } : {}), sysid: logItemFor(m)?.sysid ?? m.from?.sysid ?? t?.sysid ?? null }))
      : [],
    telemetry: share.telemetry && t ? { ...t } : null,
    appSettings: share.settings ? settingRows() : [],
    settingsIndex: share.settings ? SETTINGS_INDEX.map((e) => ({ drawer: e.drawer, label: i18n.t(e.key), kw: e.kw, ...(e.plugin ? { plugin: e.plugin } : {}), ...(e.fold ? { fold: e.fold } : {}) })) : [],
    modes: t ? s.modes.map((m) => ({ name: m.name, label: modeLabel(m.name, t) })) : [],
    plan: share.mission ? planContext(share) : null,
    health: share.messages && t ? healthOf(t, s.modes) : null,
    reviewLog: share.logs ? (useReview.getState().info?.path ?? null) : null,
    // Control panels on the Fly view (not the gadget board window): names only, so a new button can join one.
    // The user's own titles and labels: only with the settings share.
    panels: !share.settings ? [] : s.settings.gadgets
      .filter((g) => g.kind === "buttons" && !g.board)
      .map((g) => ({ id: g.id, title: g.title ?? "", buttons: (g.buttons ?? []).map((b) => b.label ?? b.action.type) })),
    share,
  };
}

/** The Plan view as the mission tools see it. The vehicle's own position only with the telemetry share. */
export function planContext(share: AiShare): PlanContext {
  const s = useApp.getState();
  const t = s.t;
  const mission = s.mission.map((it) => ({ ...it }));
  const h = mission[0];
  const home = h && (h.x !== 0 || h.y !== 0) ? { lat: h.x, lon: h.y } : t?.has_home ? { lat: t.home_lat, lon: t.home_lon } : null;
  // The Plan map while it is open (read live from the map), else where the Fly map is looking now.
  const planView = useSurvey.getState().view?.() ?? null;
  const fly = live.mapCenter;
  const map = planView ?? (fly ? { center: { lat: fly[0], lon: fly[1] }, size: null } : null);
  const pv = planVehicle(s);
  const speeds = vehicleSpeeds(pv.params, pv.firmware, pv.class, pv.vtol).model;
  return {
    mission,
    home,
    vehicle: share.telemetry && t?.has_position ? { lat: t.lat, lon: t.lon } : null,
    map,
    for: currentVehicle().v,
    defaultAlt: s.settings.defaultWpAlt,
    survey: { ...useSurveyPrefs.getState() },
    speeds: { ...speeds, cruise: s.settings.planSpeed },
  };
}

const r2 = (x: number) => Math.round(x * 100) / 100;

/** The shown vehicle's health for vehicle_health: arming checks, sensors, EKF, GPS, battery, link. */
export function healthOf(t: Telemetry, modes: { custom_mode: number; name: string }[]): AiHealth {
  const view = t.firmware === "px4" ? fromPx4(useHealth.getState().status, t.custom_mode, modes) : t.firmware === "ardupilot" ? fromArduPilot(freshPrearmTexts(), t) : null;
  const rows = sensorRows(t.sensors_present, t.sensors_enabled, t.sensors_health);
  // null: the vehicle doesn't say (the core has 0 V and an HDOP of 99.99 for that).
  return {
    canArm: view?.canArm ?? null,
    checks: (view?.groups ?? []).flatMap((g) => g.items.map((i) => ({ component: g.component, level: i.level, text: i.text, ...(i.detail ? { detail: i.detail } : {}), ...(i.params.length ? { params: i.params } : {}) }))),
    ...(view?.modes.length ? { armableModes: view.modes.map((m) => ({ mode: m.label, canArm: m.canArm, current: m.current })) } : {}),
    sensorsBad: rows.filter((r) => r.state === "bad").map((r) => r.key),
    sensorsOff: rows.filter((r) => r.state === "off").map((r) => r.key),
    ekf: t.has_ekf ? { flags: t.ekf_flags, velocity: r2(t.ekf_vel_var), posHoriz: r2(t.ekf_pos_var), posVert: r2(t.ekf_hgt_var), compass: r2(t.ekf_compass_var) } : null,
    vibration: t.vibe_x || t.vibe_y || t.vibe_z ? { x: r2(t.vibe_x), y: r2(t.vibe_y), z: r2(t.vibe_z) } : null,
    gps: { fix: t.gps_fix, sats: t.gps_sats, hdop: t.gps_hdop < 99 ? r2(t.gps_hdop) : null },
    battery: { voltage: r2(t.battery_voltage) || null, current: t.battery_voltage ? r2(t.battery_current) : null, remaining: t.battery_remaining >= 0 ? t.battery_remaining : null, ...(t.has_cells ? { cellMin: r2(t.battery_cell_min) } : {}) },
    link: {
      lossPct: r2(t.link_loss_pct),
      msgsPerS: Math.round(t.link_msgs_per_s),
      // 255 is MAVLink's "unknown", not a perfect signal.
      ...(t.rssi && t.rssi < 255 ? { rssi: t.rssi, ...(t.remrssi < 255 ? { remRssi: t.remrssi } : {}) } : {}),
      ...(t.rc_rssi && t.rc_rssi < 255 ? { rcRssi: t.rc_rssi } : {}),
      heartbeatAgeMs: t.heartbeat_age_ms,
      ...(t.high_latency ? { highLatency: true } : {}),
    },
    ...(t.cpu_load ? { cpuLoad: t.cpu_load } : {}),
    systemStatus: t.system_status,
  };
}
