import { useTranslation } from "react-i18next";
import { Hammer, Plane, Route, SlidersHorizontal, Wrench } from "lucide-react";
import { useApp, type View } from "../lib/store";
import { useUpdates } from "../lib/updates";
import { LogoMark } from "./Logo";
import { APP_TABS, useTabStates } from "./Drawers";
import branding from "../branding.json";

const ITEMS: { id: View; icon: typeof Plane; key: string }[] = [
  { id: "fly", icon: Plane, key: "nav.fly" },
  { id: "plan", icon: Route, key: "nav.plan" },
  { id: "setup", icon: Wrench, key: "nav.setup" },
  { id: "params", icon: SlidersHorizontal, key: "nav.params" },
  { id: "tools", icon: Hammer, key: "nav.tools" },
];

export function Rail() {
  const { t } = useTranslation();
  const view = useApp((s) => s.view);
  const set = useApp((s) => s.set);
  return (
    <nav className="absolute left-0 top-0 bottom-0 w-[52px] bg-[color-mix(in_oklch,var(--panel),black_25%)] border-r border-line flex flex-col items-center gap-1.5 z-30">
      <span className="h-[38px] grid place-items-center shrink-0" title={branding.name}>
        <LogoMark size={30} />
      </span>
      {ITEMS.map(({ id, icon: Icon, key }) => (
        <button
          key={id}
          onClick={() => set({ view: id })}
          className={`w-10 h-10 rounded-lg grid place-items-center text-[10px] leading-tight ${view === id ? "bg-raised text-primary" : "text-dim hover:text-fg"}`}
          title={t(key)}
        >
          <span className="flex flex-col items-center gap-0.5">
            <Icon size={17} strokeWidth={1.8} />
            {t(key)}
          </span>
        </button>
      ))}
      <span className="flex-1" />
      <AppTabs />
      <VersionTag />
    </nav>
  );
}

/**
 * The app drawers (Connections, Logs, App, Help) at the foot of the navigation.
 * Each opens its drawer flush against the nav, from any view; the open one
 * takes the drawer's surface and runs into it. A tab with a problem turns amber
 * or red and carries a badge, like the flight tabs on the right.
 */
function AppTabs() {
  const { t } = useTranslation();
  const open = useApp((s) => s.appDrawer);
  const openDrawer = useApp((s) => s.openDrawer);
  const states = useTabStates();
  return (
    // data-drawer-tabs: a press here switches drawers rather than closing the open one.
    <div data-drawer-tabs className="self-stretch flex flex-col items-center gap-1.5 pt-1.5 border-t border-line mx-1.5">
      {APP_TABS.map(({ id, icon: Icon, key }) => {
        const on = open === id;
        const st = states[id];
        const level = st && st.level !== "ok" ? st.level : undefined;
        const label = t(key);
        // "Connections" is too long for the nav; it shows a short name and keeps the full one as its title.
        const short = id === "link" ? t("nav.link") : label;
        const tone = level === "error" ? "text-bad" : level === "warn" ? "text-warn" : on ? "text-primary" : "text-dim hover:text-fg";
        return (
          <button
            key={id}
            onClick={() => openDrawer(id)}
            title={st ? `${label}: ${t(`drawer.state.${st.reason}`)}` : label}
            aria-pressed={on}
            className={`relative h-10 grid place-items-center text-[9.5px] leading-tight ${tone} ${
              // The open tab joins its drawer: drawer surface, square on the drawer side, over the nav border.
              on ? "w-[calc(100%+7px)] ml-[1px] -mr-[8px] rounded-l-lg bg-panel z-10" : "w-10 rounded-lg"
            }`}
          >
            {on && <span className="absolute left-0 top-2 bottom-2 w-0.5 rounded bg-primary" />}
            {level && <i className="drawer-chip-badge" data-level={level}>!</i>}
            <span className="flex flex-col items-center gap-0.5 max-w-[48px]">
              <Icon size={17} strokeWidth={1.8} />
              <span className="truncate max-w-full">{short}</span>
            </span>
          </button>
        );
      })}
    </div>
  );
}

function VersionTag() {
  const { t } = useTranslation();
  const v = useApp((s) => s.version);
  const showDrawer = useApp((s) => s.showDrawer);
  const phase = useUpdates((s) => s.phase);
  const next = useUpdates((s) => s.info?.version);
  if (!v) return null;
  // Deliberately small: a dim label under the version, never a popup.
  const label =
    phase === "available" || phase === "downloading"
      ? t("updates.railAvailable")
      : phase === "ready" || phase === "installing"
        ? t("updates.railReady")
        : null;
  return (
    <button
      className="mb-2 flex flex-col items-center gap-0.5 text-[9.5px] text-dim hover:text-fg num"
      title={
        label
          ? t("updates.railTitle", { version: next })
          : t("app.versionTitle", { version: v.version, git: v.git || "—" })
      }
      onClick={() => showDrawer("app")}
    >
      v{v.version}
      {label && (
        <span className="flex items-center gap-1 text-[8.5px] leading-none text-primary/80">
          <i className="w-[5px] h-[5px] rounded-full bg-primary/80" />
          {label}
        </span>
      )}
    </button>
  );
}
