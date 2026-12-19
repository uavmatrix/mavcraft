// Plugin views: a UI plugin with the `ui.replace` permission and
// `[[replaces]]` in plugin.toml can show one of its gadgets full size in
// place of a built-in view (Fly, Plan, Setup, Params, Tools). Off until the
// pilot turns it on, on the plugin's page. The bar over it and the safety
// layer both have "Use built-in view", which switches back in one click and
// is remembered per view. Never in safe start, with the plugin off, removed
// or blocked, without the pilot's agreement to `ui.replace`, or for an
// unverified plugin that may not run now.
import { definePrefs } from "./prefs";
import { unverifiedMayRun, usePlugins, type GadgetDef, type InstalledPlugin, type Manifest, type PluginsState, type ReplaceableView, type ReplaceDef } from "./plugins";

export const usePluginViews = definePrefs("pluginViews", {
  /** View -> the plugin the pilot picked to show in its place. */
  on: {} as Partial<Record<string, string>>,
  /** The stand-in gadget's own settings, by "plugin/view". */
  cfg: {} as Record<string, unknown>,
});

export interface Replacement {
  view: ReplaceableView;
  m: Manifest;
  r: ReplaceDef;
  gadget: GadgetDef;
  inst: InstalledPlugin;
}

/** Whether a plugin may stand in for `view` now (whether or not the pilot turned it on). */
export function canReplace(view: string, inst: InstalledPlugin | undefined | null, st: PluginsState | null, mayRunUnverified: () => boolean = unverifiedMayRun): Replacement | null {
  const m = inst?.manifest;
  if (!st || st.safe || !inst?.runs || !m || m.kind !== "ui" || !m.entry) return null;
  if (!m.permissions.includes("ui.replace") || !inst.acked.includes("ui.replace")) return null;
  const r = m.replaces?.find((x) => x.view === view);
  const gadget = r && m.gadgets.find((g) => g.id === r.gadget);
  if (!r || !gadget) return null;
  if (inst.source === "sideload" && !mayRunUnverified()) return null;
  return { view: r.view, m, r, gadget, inst };
}

/** The plugin shown in place of `view` now, if the pilot turned one on and it may be shown. */
export function replacementFor(
  view: string,
  st: PluginsState | null = usePlugins.getState().state,
  on: Partial<Record<string, string>> = usePluginViews.getState().on,
  mayRunUnverified: () => boolean = unverifiedMayRun,
): Replacement | null {
  const id = on[view];
  if (!id) return null;
  return canReplace(
    view,
    st?.installed.find((p) => p.id === id),
    st,
    mayRunUnverified,
  );
}

/** Show plugin `id` in place of `view`, or (null) the built-in view again. */
export function setReplacement(view: string, id: string | null) {
  const p = usePluginViews.getState();
  const on = { ...p.on };
  if (id) on[view] = id;
  else delete on[view];
  p.set({ on });
}

/** Whether the pilot turned plugin `id` on for `view`. */
export const replacedBy = (view: string, id: string, on: Partial<Record<string, string>> = usePluginViews.getState().on) => on[view] === id;

export const viewCfgKey = (rep: Pick<Replacement, "view" | "m">) => `${rep.m.id}/${rep.view}`;

export function setViewCfg(rep: Pick<Replacement, "view" | "m">, v: unknown) {
  const p = usePluginViews.getState();
  p.set({ cfg: { ...p.cfg, [viewCfgKey(rep)]: v } });
}
