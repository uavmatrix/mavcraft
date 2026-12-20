// Plugin settings (`[[settings]]` in plugin.toml): the values the pilot sets
// on a plugin's page. The core checks each against the manifest and keeps
// them (src-tauri/plugins.rs, crates/mavcraft-plugins settings.rs), then
// tells the plugin's program (`settings` notification) and its frames (the
// `plugin-settings` event, which the broker passes on as a `settings` event).
import { create } from "zustand";
import { invoke } from "./vehicleInvoke";
import { inTauri } from "./core";
import type { SettingDef, SettingValue } from "./plugins";

export interface SettingsView {
  defs: SettingDef[];
  values: Record<string, SettingValue>;
  /** Secret settings that hold a value (kept in the system keychain; `values` shows them as ""). */
  secrets_set?: string[];
  /** Set, but kept for this run only: no system keychain took them. */
  secrets_session?: string[];
}

/** Plugin id -> its settings, as last read. */
export const usePluginSettings = create<{ byId: Record<string, SettingsView> }>(() => ({ byId: {} }));

function put(id: string, v: SettingsView) {
  usePluginSettings.setState((s) => ({ byId: { ...s.byId, [id]: v } }));
}

export async function loadSettings(id: string): Promise<SettingsView | null> {
  if (!inTauri) return null;
  const v = await invoke<SettingsView>("plugin_settings_get", { id });
  put(id, v);
  return v;
}

export async function setSetting(id: string, key: string, value: SettingValue): Promise<void> {
  put(id, await invoke<SettingsView>("plugin_settings_set", { id, key, value }));
}

/** What the field shows: the number as typed, clamped to the setting's range, whole if it must be. */
export function numberValue(d: SettingDef, x: number): number | null {
  if (!Number.isFinite(x)) return null;
  let v = d.integer ? Math.round(x) : x;
  if (d.min != null) v = Math.max(d.min, v);
  if (d.max != null) v = Math.min(d.max, v);
  return v;
}

let started = false;
/** Follow changes made in any window. */
export function startPluginSettings() {
  if (started || !inTauri) return;
  started = true;
  void import("@tauri-apps/api/event").then(({ listen }) =>
    listen<{ id: string; values: Record<string, SettingValue>; secrets_set?: string[]; secrets_session?: string[] }>("plugin-settings", (e) => {
      const had = usePluginSettings.getState().byId[e.payload.id];
      if (had) put(e.payload.id, { ...had, values: e.payload.values, secrets_set: e.payload.secrets_set ?? [], secrets_session: e.payload.secrets_session ?? [] });
    }),
  );
}
