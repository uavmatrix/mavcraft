import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Activity, Camera, Gauge, Hammer, Layers, Maximize2, Plane, Route, SlidersHorizontal, Wrench } from "lucide-react";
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
 * Minimized Fly views (HUD, cameras, telemetry) snap into the navigation under
 * Tools, one chip each, so they are always in the same place and never under the
 * map. They look like the nav buttons above them under a small "Hidden" caption,
 * not amber (which reads as a warning). Hover turns a chip orange with a restore
 * arrow; a camera still recording carries a red dot. A click puts the view back.
 */
type Chip = { id: string; label: string; short: string; Icon: typeof Gauge; source?: string; rec?: boolean };

/** Up to this many minimized views show as their own chips; more fold into one "Hidden" button. */
export const MAX_CHIPS = 3;

const CHIP =
  "text-muted bg-fg/[0.025] shadow-[inset_0_0_0_1px_var(--line)] transition-colors hover:text-primary hover:bg-primary-soft hover:shadow-[inset_0_0_0_1px_color-mix(in_oklch,var(--primary),transparent_55%)] focus-visible:outline-none focus-visible:text-primary focus-visible:shadow-[inset_0_0_0_1px_var(--primary)]";

function RecDot() {
  return <i data-rec className="absolute top-1 end-1 w-[5px] h-[5px] rounded-full bg-bad shadow-[0_0_0_2px_color-mix(in_oklch,var(--panel),black_25%)] group-hover:hidden" />;
}

/**
 * More than MAX_CHIPS minimized views: one "Hidden" button with a count, which
 * opens a small list beside the navigation (name, vehicle/camera, Restore all).
 */
function HiddenList({ chips, tip }: { chips: Chip[]; tip: (c: Chip) => string }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const down = (e: PointerEvent) => {
      if (!root.current?.contains(e.target as Node)) setOpen(false);
    };
    const key = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    window.addEventListener("pointerdown", down, true);
    window.addEventListener("keydown", key);
    return () => {
      window.removeEventListener("pointerdown", down, true);
      window.removeEventListener("keydown", key);
    };
  }, [open]);
  const hidden = t("video.hiddenViews");
  const recAny = chips.some((c) => c.rec);
  return (
    <div ref={root} data-hidden-list className="relative">
      <button
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        aria-haspopup="menu"
        title={`${hidden}: ${chips.map((c) => c.label).join(", ")}`}
        className={`group relative w-10 h-10 rounded-lg grid place-items-center text-[9.5px] leading-tight ${open ? "text-primary bg-raised" : CHIP}`}
      >
        <span className="flex flex-col items-center gap-0.5 max-w-[38px]">
          <Layers size={16} strokeWidth={1.8} />
          <span className="truncate max-w-full">{hidden}</span>
        </span>
        <i className="absolute -top-1 -end-1 min-w-[15px] h-[15px] px-[3px] rounded-full bg-primary text-primary-fg text-[9px] font-bold leading-[15px] text-center not-italic num">
          {chips.length}
        </i>
        {recAny && <i data-rec className="absolute top-1 start-1 w-[5px] h-[5px] rounded-full bg-bad" />}
      </button>
      {open && (
        <div role="menu" aria-label={hidden} className="absolute start-[calc(100%+12px)] top-0 z-[900] w-[240px] rounded-xl border border-line bg-panel p-1.5 shadow-[0_10px_30px_rgba(0,0,0,0.55)]">
          <div className="flex items-center justify-between px-1.5 pt-1 pb-2">
            <span className="text-[9px] uppercase tracking-[0.09em] text-dim">{hidden}</span>
            <button
              className="text-[11px] text-primary hover:underline"
              onClick={() => {
                setOpen(false);
                const ids = new Set(chips.map((c) => c.id));
                const s = useApp.getState();
                s.setSettings({ minimized: s.settings.minimized.filter((m) => !ids.has(m)) });
              }}
            >
              {t("video.restoreAll")}
            </button>
          </div>
          {chips.map((c) => (
            <button
              key={c.id}
              role="menuitem"
              title={tip(c)}
              aria-label={`${t("video.restore")}: ${c.label}`}
              onClick={() => setMinimized(c.id, false)}
              className="group w-full flex items-center gap-2 rounded-lg px-1.5 py-1.5 text-start hover:bg-raised"
            >
              <c.Icon size={15} strokeWidth={1.8} className="shrink-0 text-muted group-hover:text-fg" />
              <span className="flex-1 min-w-0">
                <span className="flex items-center gap-1.5 text-[12px] text-fg">
                  <span className="truncate">{c.label}</span>
                  {c.rec && <span className="shrink-0 text-[9px] font-semibold text-bad">{t("video.rec")}</span>}
                </span>
                {c.source && <span className="block truncate num text-[10px] text-dim">{c.source}</span>}
              </span>
              <Maximize2 size={13} strokeWidth={2} className="shrink-0 text-primary opacity-70 group-hover:opacity-100" />
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function MinimizedChips() {
  const { t } = useTranslation();
  const onFly = useApp((s) => s.view === "fly");
  const minimized = useApp((s) => s.settings.minimized);
  const tiles = useApp((s) => s.settings.videoTiles);
  const videoOn = useApp((s) => s.settings.videoAutoStart && !!s.settings.videoUrl);
  const mainUrl = useApp((s) => s.settings.videoUrl);
  const recording = useApp((s) => s.recording);
  if (!onFly || !minimized.length) return null;
  // Cameras are numbered as they are on screen: the main stream is 1, then the tiles.
  // The chip says "Cam 1"; the tooltip names the vehicle and camera ("DF3 · Camera 1").
  const cam = (id: string, url: string, n: number): Chip => ({
    id,
    label: t("video.chipCamera", { n }),
    short: t("video.chipCameraShort", { n }),
    Icon: Camera,
    source: sourceName(url).text,
    rec: !!recording[url],
  });
  const hud: Chip = { id: "hudPanel", label: t("video.chipHud"), short: t("video.chipHud"), Icon: Gauge };
  const chips: Chip[] = [];
  if (minimized.includes("mainPanel")) chips.push(videoOn ? cam("mainPanel", mainUrl, 1) : { ...hud, id: "mainPanel" });
  if (minimized.includes("hudPanel")) chips.push(hud);
  if (minimized.includes("telemetry")) chips.push({ id: "telemetry", label: t("tele.chip"), short: t("tele.chipShort"), Icon: Activity });
  tiles.forEach((v, i) => {
    if (minimized.includes(v.url)) chips.push(cam(v.url, v.url, i + (videoOn ? 2 : 1)));
  });
  if (!chips.length) return null;
  const hidden = t("video.hiddenViews");
  const tip = (c: Chip) => `${t("video.restore")}: ${c.label}${c.source ? ` (${c.source})` : ""}${c.rec ? ` · ${t("video.rec")}` : ""}`;
  return (
    <div data-minimized-chips role="group" aria-label={hidden} className="self-stretch flex flex-col items-center gap-1.5 pt-1.5 mt-0.5 border-t border-line mx-1.5">
      {chips.length > MAX_CHIPS ? (
        <HiddenList chips={chips} tip={tip} />
      ) : (
        <>
          <span className="block w-full truncate text-center text-[7.5px] leading-none uppercase tracking-[0.09em] text-dim" title={hidden}>
            {hidden}
          </span>
          {chips.map((c) => (
            <button
              key={c.id}
              onClick={() => setMinimized(c.id, false)}
              className={`group relative w-10 h-10 rounded-lg grid place-items-center text-[9.5px] leading-tight ${CHIP}`}
              title={tip(c)}
              aria-label={`${t("video.restore")}: ${c.label}`}
            >
              <span className="flex flex-col items-center gap-0.5 max-w-[38px]">
                <c.Icon size={16} strokeWidth={1.8} />
                <span className="truncate max-w-full">{c.short}</span>
              </span>
              {c.rec && <RecDot />}
              <Maximize2 size={9} strokeWidth={2.4} className="absolute top-[3px] end-[3px] hidden group-hover:block group-focus-visible:block" aria-hidden />
            </button>
          ))}
        </>
      )}
    </div>
  );
}
