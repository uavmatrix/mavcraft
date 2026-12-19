// A built-in view shown by a plugin (lib/pluginViews.ts): the plugin's gadget
// full size in a sandboxed frame, under a bar MavCraft draws that names the
// plugin and switches back to the built-in view in one click. The safety
// layer (SafetyLayer.tsx) has the same switch, where no theme can hide it.
import { useTranslation } from "react-i18next";
import { Plug, Undo2 } from "lucide-react";
import { useFleet } from "../lib/fleet";
import { useApp } from "../lib/store";
import { pluginName, usePlugins } from "../lib/plugins";
import { replacementFor, setReplacement, setViewCfg, usePluginViews, viewCfgKey, type Replacement } from "../lib/pluginViews";
import { PluginFrame } from "./PluginGadget";

/** The plugin shown in place of `view` now, or null for the built-in view. */
export function useReplacement(view: string): Replacement | null {
  const st = usePlugins((s) => s.state);
  const on = usePluginViews((s) => s.on);
  // Re-checked when drones come and go: an unverified plugin stops when a real drone connects.
  useFleet((s) => s.vehicles.map((v) => (v.sim ? "s" : "r")).join(""));
  useApp((s) => s.demo);
  return replacementFor(view, st, on);
}

export function ReplacedView({ rep }: { rep: Replacement }) {
  const { t } = useTranslation();
  const cfg = usePluginViews((s) => s.cfg[viewCfgKey(rep)]);
  const name = pluginName(rep.m);
  return (
    <div className="absolute inset-0 flex flex-col bg-bg" data-plugin-view={rep.view} data-testid="plugin-view">
      <div className="h-7 shrink-0 flex items-center gap-1.5 px-2 border-b border-line bg-panel text-[11.5px]">
        <Plug size={12} className="text-primary shrink-0" />
        <span className="truncate text-muted">{t("plugins.replace.shownBy", { name })}</span>
        <button className="btn h-[22px] px-2 text-[11px] ms-auto shrink-0" onClick={() => setReplacement(rep.view, null)} data-testid="plugin-view-builtin">
          <Undo2 size={11} />
          {t("plugins.replace.useBuiltIn")}
        </button>
      </div>
      <div className="flex-1 min-h-0 relative">
        <PluginFrame
          id={rep.m.id}
          entry={rep.m.entry!}
          version={`${rep.inst.version}/${rep.inst.installedAt}`}
          gadget={{ id: rep.gadget.id, instance: `view:${rep.view}` }}
          view={rep.view}
          config={cfg}
          setConfig={(v) => setViewCfg(rep, v)}
          title={t("plugins.replace.shownBy", { name })}
        />
      </div>
    </div>
  );
}
