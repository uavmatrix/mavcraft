import { useTranslation } from "react-i18next";
import { Activity, Camera, Gauge, Hammer, Plane, Route, SlidersHorizontal, Wrench } from "lucide-react";
import { useApp, type View } from "../lib/store";
import { useUpdates } from "../lib/updates";
import { LogoMark } from "./Logo";
import { goView } from "../lib/calCancel";
import { APP_TABS, stateText, useTabStates } from "./Drawers";
import branding from "../branding.json";
import { setMinimized, sourceName } from "../lib/video";
import { openPageMenu, parsePageKey, type PageKey } from "../lib/pageWindows";
import { useTools } from "../lib/tools";

/** Right-click Setup, Params or Tools: open the page that view shows in a window of its own. */
function railPageKey(view: View): PageKey | null {
  if (view === "params") return "params";
  if (view === "tools") return `tools:${useTools.getState().page}`;
  if (view === "setup") {
    const key = `setup:${useApp.getState().setupPage}`;
    return parsePageKey(key) ? key : "setup:frame";
  }
  return null;
}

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
  return (
    <nav className="absolute start-0 top-0 bottom-0 w-[52px] bg-[color-mix(in_oklch,var(--panel),black_25%)] border-e border-line flex flex-col items-center gap-1.5 z-30">
      <span className="h-[38px] grid place-items-center shrink-0" title={branding.name}>
        <LogoMark size={30} />
      </span>
      {ITEMS.map(({ id, icon: Icon, key }) => (
        <button
          key={id}
          onClick={() => void goView(id)}
          onContextMenu={(e) => {
            const key = railPageKey(id);
            if (key) openPageMenu(e, key);
          }}
          className={`w-10 h-10 rounded-lg grid place-items-center text-[10px] leading-tight ${view === id ? "bg-raised text-primary" : "text-dim hover:text-fg"}`}
          title={t(key)}
        >
          <span className="flex w-full min-w-0 flex-col items-center gap-0.5">
            <Icon size={17} strokeWidth={1.8} />
            <span className="block w-full min-w-0 truncate text-center">{t(key)}</span>
          </span>
        </button>
      ))}
      <MinimizedChips />
      <span className="flex-1" />
      <AppTabs />
      <VersionTag />
    </nav>
  );
}

/**
 * The app drawers (Logs, App, Help) at the foot of the navigation.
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
        const tone = level === "error" ? "text-bad" : level === "warn" ? "text-warn" : on ? "text-primary" : "text-dim hover:text-fg";
        return (
          <button
            key={id}
            onClick={() => openDrawer(id)}
            title={st ? `${label}: ${stateText(t, st)}` : label}
            aria-pressed={on}
            className={`relative h-10 grid place-items-center text-[9.5px] leading-tight ${tone} ${
              // The open tab joins its drawer: drawer surface, square on the drawer side, over the nav border.
              on ? "w-[calc(100%+7px)] ms-px me-[-8px] rounded-l-lg bg-panel z-10" : "w-10 rounded-lg"
            }`}
          >
            {on && <span className="absolute start-0 top-2 bottom-2 w-0.5 rounded-sm bg-primary" />}
            {level && <i className="drawer-chip-badge" data-level={level}>!</i>}
            <span className="flex flex-col items-center gap-0.5 max-w-[48px]">
              <Icon size={17} strokeWidth={1.8} />
              <span className="truncate max-w-full">{label}</span>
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

/**
 * Minimized Fly views (HUD, cameras) snap into the navigation under Tools, one
 * chip each, so they are always in the same place and never under the map.
 * A click puts the view back where it was.
 */
function MinimizedChips() {
  const { t } = useTranslation();
  const onFly = useApp((s) => s.view === "fly");
  const minimized = useApp((s) => s.settings.minimized);
  const tiles = useApp((s) => s.settings.videoTiles);
  const videoOn = useApp((s) => s.settings.videoAutoStart && !!s.settings.videoUrl);
  const mainUrl = useApp((s) => s.settings.videoUrl);
  if (!onFly || !minimized.length) return null;
  // Cameras are numbered as they are on screen: the main stream is 1, then the tiles.
  // The tooltip says which vehicle and camera ("DF3 · Camera 1").
  const chips: { id: string; label: string; Icon: typeof Gauge; source?: string }[] = [];
  if (minimized.includes("mainPanel"))
    chips.push(videoOn ? { id: "mainPanel", label: t("video.chipCamera", { n: 1 }), Icon: Camera, source: sourceName(mainUrl).text } : { id: "mainPanel", label: t("video.chipHud"), Icon: Gauge });
  if (minimized.includes("hudPanel")) chips.push({ id: "hudPanel", label: t("video.chipHud"), Icon: Gauge });
  if (minimized.includes("telemetry")) chips.push({ id: "telemetry", label: t("tele.chip"), Icon: Activity });
  tiles.forEach((v, i) => {
    if (minimized.includes(v.url)) chips.push({ id: v.url, label: t("video.chipCamera", { n: i + (videoOn ? 2 : 1) }), Icon: Camera, source: sourceName(v.url).text });
  });
  if (!chips.length) return null;
  return (
    <div data-minimized-chips className="self-stretch flex flex-col items-center gap-1.5 pt-1.5 mt-0.5 border-t border-line mx-1.5">
      {chips.map((c) => (
        <button
          key={c.id}
          onClick={() => setMinimized(c.id, false)}
          className="relative w-10 h-10 rounded-lg grid place-items-center text-[9.5px] leading-tight text-warn bg-warn/10 hover:bg-warn/20"
          title={`${t("video.restore")}: ${c.label}${c.source ? ` (${c.source})` : ""}`}
          aria-label={`${t("video.restore")}: ${c.label}`}
        >
          <span className="flex flex-col items-center gap-0.5 max-w-[48px]">
            <c.Icon size={17} strokeWidth={1.8} />
            <span className="truncate max-w-full">{c.label}</span>
          </span>
        </button>
      ))}
    </div>
  );
}
