// The snapshot the assistant's tools read: plain copies taken from the app's
// stores just before a request. Only what the user's share switches allow is
// copied; nothing in it can act on the app or the vehicle.
import i18n from "../../i18n";
import { usePx4Meta } from "../px4";
import { useParamDocs, type Docs } from "../paramDocs";
import { SETTINGS_INDEX } from "../settingsIndex";
import { live, useApp } from "../store";
import { vehicleSpeeds } from "../missionStats";
import { currentVehicle, useSurvey, useSurveyPrefs } from "../surveyState";
import type { AiContext } from "./tools";
import { settingRows } from "./settingStores";
import type { AiShare } from "./settings";
import { ACFLY_DOCS } from "./acflyDocs";
import type { PlanContext } from "./missionPlan";
import { fleetDirectory } from "../fleetDirectory";
import { logItemFor } from "../messageLog";
import { vehicleRows } from "./vehicles";

/** Which vehicle, on which link, the app is showing now (null when none). */
export function vehicleKey(s: { t: { sysid: number; compid: number } | null; linkUrl?: string | null } = useApp.getState()): string | null {
  return s.t ? `${s.linkUrl ?? ""}#${s.t.sysid}:${s.t.compid}` : null;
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
    settingsIndex: share.settings ? SETTINGS_INDEX.map((e) => ({ drawer: e.drawer, label: i18n.t(e.key), kw: e.kw })) : [],
    modes: t ? s.modes.map((m) => ({ name: m.name, label: i18n.t(`mode.${m.name}`, { defaultValue: m.name }) })) : [],
    plan: share.mission ? planContext(share) : null,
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
  const speeds = vehicleSpeeds(s.vehicleSeen ? s.params : {}, t?.firmware ?? "ardupilot", t?.class ?? "copter", s.profile?.kind.vtol === "yes").model;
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
