// The snapshot the assistant's tools read: plain copies taken from the app's
// stores just before a request. Only what the user's share switches allow is
// copied; nothing in it can act on the app or the vehicle.
import i18n from "../../i18n";
import { usePx4Meta } from "../px4";
import { useParamDocs, type Docs } from "../paramDocs";
import { SETTINGS_INDEX } from "../settingsIndex";
import { useApp } from "../store";
import type { AiContext } from "./tools";
import { APP_SETTINGS } from "./tools";
import type { AiShare } from "./settings";

/** Which vehicle, on which link, the app is showing now (null when none). */
export function vehicleKey(s: { t: { sysid: number; compid: number } | null; linkUrl?: string | null } = useApp.getState()): string | null {
  return s.t ? `${s.linkUrl ?? ""}#${s.t.sysid}:${s.t.compid}` : null;
}

export function snapshot(share: AiShare): AiContext {
  const s = useApp.getState();
  const t = s.t;
  const docs: Docs | null = t?.firmware === "px4" ? (usePx4Meta.getState().params as Docs | null) : t?.firmware === "ardupilot" ? useParamDocs.getState().params : null;
  const settings: AiContext["settings"] = {};
  if (share.settings) for (const k of Object.keys(APP_SETTINGS) as (keyof typeof APP_SETTINGS)[]) (settings as Record<string, unknown>)[k] = s.settings[k];
  return {
    vehicle: t
      ? {
          id: vehicleKey(s) ?? "",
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
    messages: share.messages ? s.messages.slice(-80) : [],
    telemetry: share.telemetry && t ? { ...t } : null,
    settings,
    settingsIndex: share.settings ? SETTINGS_INDEX.map((e) => ({ drawer: e.drawer, label: i18n.t(e.key), kw: e.kw })) : [],
    share,
  };
}
