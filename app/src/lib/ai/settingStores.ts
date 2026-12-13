// Reads and writes the settings listed in appSettings.ts, and turns them into
// the rows the assistant sees: label, where, current value and every allowed
// value, in the user's language. Only MavCraft's own stores on this
// computer; nothing here talks to the vehicle.
import i18n, { setLanguage } from "../../i18n";
import { useAlerts } from "../alerts";
import { LANGUAGES, isLangCode } from "../language";
import { PROVIDERS, providerById, providerTypes } from "../maps";
import { useMessagePrefs } from "../messageLog";
import { usePlanner } from "../planner";
import { drawerSide, useApp, type Settings } from "../store";
import { useUiScale } from "../uiScale";
import { useUnits } from "../units";
import { SETTING_DEFS, settingDef, type SettingDef, type SettingValue, type StoreId } from "./appSettings";

interface Adapter {
  get: () => Record<string, unknown>;
  set: (patch: Record<string, unknown>) => void;
}

const prefs = (s: { getState: () => object }): Adapter => ({
  get: () => s.getState() as Record<string, unknown>,
  set: (patch) => (s.getState() as { set: (p: Record<string, unknown>) => void }).set(patch),
});

const STORES: Record<StoreId, Adapter> = {
  app: { get: () => useApp.getState().settings as unknown as Record<string, unknown>, set: (patch) => useApp.getState().setSettings(patch as Partial<Settings>) },
  messages: prefs(useMessagePrefs),
  alerts: prefs(useAlerts),
  units: prefs(useUnits),
  display: prefs(useUiScale),
  planner: prefs(usePlanner),
  language: {
    get: () => ({ code: languageCode(i18n.resolvedLanguage ?? i18n.language ?? "en") }),
    set: (patch) => {
      const code = String(patch.code ?? "");
      if (isLangCode(code)) setLanguage(code);
    },
  },
};

/** The app's language code: zh-Hans and zh-Hant as they are, a region dropped otherwise. */
function languageCode(lng: string): string {
  if (isLangCode(lng)) return lng;
  const base = lng.split("-")[0];
  return isLangCode(base) ? base : "en";
}

/** A setting as the assistant sees it. */
export interface SettingRow {
  id: string;
  label: string;
  /** "Right rail › Messages and alerts › Pop-up messages › Position". */
  where: string;
  drawer?: string;
  type: SettingDef["type"];
  value: SettingValue | null;
  valueLabel: string;
  options?: { value: SettingValue; label: string }[];
  min?: number;
  max?: number;
  unit?: string;
  note?: string;
  /** "now": change_setting applies it (with Undo). "apply": the user presses Apply. */
  change: "now" | "apply";
  /** Search words (not sent to the model). */
  kw: string;
}

const tr = (l: string) => (l.startsWith("=") ? l.slice(1) : i18n.t(l));

function optionsOf(d: SettingDef): { v: SettingValue; l: string }[] | undefined {
  if (d.type === "bool") return [
      { v: true, l: "common.on" },
      { v: false, l: "common.off" },
    ];
  if (d.id === "map.provider" || d.id === "map.type") return mapOptions(d.id);
  if (d.store === "language") return LANGUAGES.map((l) => ({ v: l.code, l: `=${l.native === l.name ? l.name : `${l.native} (${l.name})`}` }));
  return d.options;
}

/**
 * Map providers that are ready (no key needed, or the user's key saved;
 * Custom only with its URL), each with the types it offers, and the types the
 * current provider offers: the map falls back to the first one otherwise.
 */
function mapOptions(id: "map.provider" | "map.type"): { v: SettingValue; l: string }[] {
  const s = useApp.getState().settings;
  const typeName = (t: string) => i18n.t(`map.types.${t}`);
  if (id === "map.type") {
    const p = providerById(s.mapProvider) ?? PROVIDERS[0];
    return providerTypes(p, s).map((t) => ({ v: t, l: `map.types.${t}` }));
  }
  return PROVIDERS.filter((p) => (p.token ? !!s.mapTokens[p.token]?.trim() : p.id !== "custom" || /\{(z|zoom)\}/.test(s.customTileUrl))).map((p) => ({
    v: p.id,
    l: `=${p.name} (${providerTypes(p, s).map(typeName).join(", ")})`,
  }));
}

export function readSetting(id: string): SettingValue | null {
  const d = settingDef(id);
  if (!d) return null;
  const v = STORES[d.store].get()[d.key];
  return typeof v === "string" || typeof v === "number" || typeof v === "boolean" ? v : null;
}

/** Display text of a value: the option's label, On/Off, or number and unit. */
export function valueText(id: string, v: unknown): string {
  const d = settingDef(id);
  if (!d || v === null || v === undefined) return "—";
  const o = optionsOf(d)?.find((x) => x.v === v);
  if (o) return tr(o.l);
  if (typeof v === "boolean") return i18n.t(v ? "common.on" : "common.off");
  return d.unit ? `${v} ${d.unit}` : String(v);
}

/** Set a value; the caller has checked it (tools.ts checkSetting). */
export function writeSetting(id: string, v: SettingValue): boolean {
  const d = settingDef(id);
  if (!d) return false;
  STORES[d.store].set({ [d.key]: v });
  return readSetting(id) === v;
}

function whereOf(d: SettingDef): string {
  if (!d.drawer) return [d.where, d.section && tr(d.section), tr(d.label)].filter(Boolean).join(" › ");
  const rail = i18n.t(drawerSide(d.drawer) === "left" ? "ai.setting.leftRail" : "ai.setting.rightRail");
  return [rail, i18n.t(`drawer.${d.drawer}`), d.section && tr(d.section), tr(d.label)].filter(Boolean).join(" › ");
}

/** Every setting with its current value, in the user's language. */
export function settingRows(): SettingRow[] {
  return SETTING_DEFS.map((d) => {
    const value = readSetting(d.id);
    const options = optionsOf(d)?.map((o) => ({ value: o.v, label: tr(o.l) }));
    return {
      id: d.id,
      label: tr(d.label),
      where: whereOf(d),
      drawer: d.drawer,
      type: d.type,
      value,
      valueLabel: valueText(d.id, value),
      ...(options ? { options } : {}),
      ...(d.min !== undefined ? { min: d.min, max: d.max } : {}),
      ...(d.unit ? { unit: d.unit } : {}),
      ...(d.note ? { note: d.note } : {}),
      change: d.safety ? "apply" : "now",
      kw: `${d.kw ?? ""} ${d.id} ${d.section ? tr(d.section) : ""} ${options?.map((o) => o.label).join(" ") ?? ""}`,
    };
  });
}
