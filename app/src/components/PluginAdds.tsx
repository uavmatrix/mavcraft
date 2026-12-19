// What a plugin adds to MavCraft, on its page (Plugins view), each with a
// link that opens it: its settings (shown further down the same page), its
// gadgets (added to or shown on the Fly view), and the views, drawers, chips
// and menus its plugin.toml lists under [[adds]]. Links only go to the app's
// own places; the core checks every `open` when it reads the manifest.
import type { ComponentType } from "react";
import { useTranslation } from "react-i18next";
import { Gauge, LayoutPanelTop, ListTree, Map as MapIcon, MousePointerClick, Plug, Server, Settings2, SquareMenu, type LucideIcon } from "lucide-react";
import { goView } from "../lib/calCancel";
import { SURFACE } from "../lib/gadgetBoard";
import { gadgetName, MCP_ID, pluginAdds, type AddDef, type AddKind, type Manifest } from "../lib/plugins";
import { drawerSide, useApp, type DrawerId, type View } from "../lib/store";
import { groupOf, updateGroup } from "../lib/gadgetGroups";
import { addPluginGadget } from "./Gadgets";
import { AgentSettings } from "./settings/AgentSection";

/** Settings of built-in (native) plugins, drawn on the plugin's own page. */
export const PLUGIN_SETTINGS: Record<string, ComponentType> = {
  [MCP_ID]: AgentSettings,
};

const ICON: Record<AddKind, LucideIcon> = {
  settings: Settings2,
  gadget: Gauge,
  chip: LayoutPanelTop,
  menu: SquareMenu,
  view: ListTree,
  map: MapIcon,
  server: Server,
  action: MousePointerClick,
  other: Plug,
};

const flash = (el: HTMLElement | null) => {
  if (!el) return false;
  el.scrollIntoView({ block: "center", behavior: "smooth" });
  el.dataset.flash = "1";
  setTimeout(() => delete el.dataset.flash, 1800);
  return true;
};

/** Ids of this plugin's gadget `gadget` on the main Fly view. */
function onFly(m: Manifest, gadget: string, gadgets = useApp.getState().settings.gadgets) {
  const key = `${m.id}/${gadget}`;
  return gadgets.filter((g) => g.kind === "plugin" && g.plugin === key && g.board === SURFACE).map((g) => g.id);
}

/** Follow an [[adds]] link. */
export async function openAdd(m: Manifest, open: string) {
  if (open === "settings") {
    flash(document.querySelector<HTMLElement>(`[data-plugin-settings="${m.id}"]`));
    return;
  }
  const [what, arg] = open.split(":") as [string, string];
  if (what === "view") {
    await goView(arg as View);
  } else if (what === "drawer") {
    const d = arg as DrawerId;
    // Flight drawers open over the Fly view.
    if (drawerSide(d) === "right" && !(await goView("fly"))) return;
    useApp.getState().showDrawer(d);
  } else if (what === "gadget") {
    const g = m.gadgets.find((x) => x.id === arg);
    if (!g || !(await goView("fly"))) return;
    const there = onFly(m, arg);
    // Let the Fly view lay itself out first, so the new gadget finds a free spot.
    if (!there.length) {
      // Let the Fly view lay itself out first, so the new gadget finds a free spot.
      setTimeout(() => addPluginGadget(`${m.id}/${g.id}`, { w: g.width, h: g.height }, gadgetName(m, g)), 250);
      return;
    }
    // A collapsed group doesn't draw its gadgets: open it first.
    const gr = groupOf(there[0]);
    if (gr?.collapsed) updateGroup(gr.id, { collapsed: undefined });
    setTimeout(() => flash(document.querySelector<HTMLElement>(`[data-gadget-id="${there[0]}"]`)), 250);
  }
}

function Line({ m, a, runs }: { m: Manifest; a: AddDef; runs: boolean }) {
  const { t } = useTranslation();
  const [what, arg] = (a.open ?? "").split(":");
  // Whether this gadget is on the Fly view now (moving it to a pop-out changes that too), so the button says Add or Show.
  const shown = useApp((s) => what === "gadget" && onFly(m, arg, s.settings.gadgets).length > 0);
  const Icon = ICON[a.kind] ?? Plug;
  const place =
    a.place ??
    (a.open === "settings"
      ? t("plugins.addsList.place.settings")
      : what === "gadget"
        ? `${t("nav.fly")} › ${t("gadget.add")}`
        : what === "view"
          ? t(`nav.${arg}`)
          : what === "drawer"
            ? t(`drawer.${arg}`)
            : "");
  const label = what === "gadget" ? (shown ? t("plugins.addsList.show") : t("plugins.addsList.addToFly", { view: t("nav.fly") })) : t("plugins.addsList.open");
  return (
    <div className="flex items-start gap-2 py-1" data-plugin-add={a.id}>
      <Icon size={13} className="mt-0.5 shrink-0 text-primary" />
      <div className="min-w-0 flex-1">
        <div className="text-[12px] leading-snug">{a.name}</div>
        <div className="text-[10.5px] text-dim leading-snug">
          {t(`plugins.addsList.kind.${a.kind}`)}
          {place ? ` · ${place}` : ""}
        </div>
      </div>
      {a.open && (
        <button
          className="btn h-6 px-2 text-[11px] shrink-0 disabled:opacity-40"
          disabled={!runs}
          title={runs ? undefined : t("plugins.addsList.turnOnFirst")}
          onClick={() => void openAdd(m, a.open!)}
          data-plugin-add-open={a.id}
        >
          {label}
        </button>
      )}
    </div>
  );
}

/** "Adds to MavCraft": the list with links. Links work once the plugin runs. */
export function PluginAdds({ m, runs }: { m: Manifest; runs: boolean }) {
  const { t } = useTranslation();
  const list = pluginAdds(m);
  if (!list.length) return null;
  return (
    <div data-testid="plugin-adds">
      <div className="text-[10px] font-semibold uppercase tracking-wider text-dim">{t("plugins.addsList.title")}</div>
      <div className="flex flex-col">
        {list.map((a) => (
          <Line key={a.id} m={m} a={a} runs={runs} />
        ))}
      </div>
      {!runs && <div className="text-[10.5px] text-dim leading-snug">{t("plugins.addsList.turnOnFirst")}</div>}
    </div>
  );
}

/** A built-in plugin's settings on its page; while it is off or not installed, a note instead. */
export function PluginSettings({ m, runs }: { m: Manifest; runs: boolean }) {
  const { t } = useTranslation();
  const Settings = PLUGIN_SETTINGS[m.id];
  if (!Settings) return null;
  return (
    <div className="-mx-3 border-t border-line" data-plugin-settings={m.id}>
      {runs ? <Settings /> : <p className="px-3 py-2 text-[11.5px] text-muted">{t("plugins.addsList.settingsOff")}</p>}
    </div>
  );
}

