import { LABEL_W, railLabelPx } from "../lib/railLabel";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { Activity, Camera, Gauge, Hammer, Layers, Map as MapIcon, Maximize2, Plane, Plug, Route, SlidersHorizontal, SquareArrowOutUpRight, Wrench } from "lucide-react";
import { useApp, type View } from "../lib/store";
import { useUpdates } from "../lib/updates";
import { LogoMark } from "./Logo";
import { goView } from "../lib/calCancel";
import { APP_TABS, stateText, useTabStates } from "./Drawers";
import branding from "../branding.json";
import { bringHudBack, hudOut, setMinimized, sourceName } from "../lib/video";
import { openPageMenu, parsePageKey, telemetryPoppedOut, usePageWindows, type PageKey } from "../lib/pageWindows";
import { useFleetShown } from "../lib/fleet";
import { fleetPoppedOut } from "../lib/fleetWindow";
import { useTools } from "../lib/tools";
import { popOutHidden } from "../lib/popOutHidden";
import { hudPanelInView, mainPanelHolds } from "../lib/flyPanel";
import { useLogs } from "../lib/logs";
import { isMobile, isPhone } from "../lib/platform";
import { useHiddenHint } from "../lib/hiddenHint";
import { HiddenHint } from "./HiddenHint";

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
  { id: "plugins", icon: Plug, key: "nav.plugins" },
];

export function Rail() {
  const { t } = useTranslation();
  const view = useApp((s) => s.view);
  return (
    // One above the drawers: a hidden view's label slides out over an open left drawer.
    <nav data-rail className="absolute start-0 top-0 bottom-0 w-[52px] bg-[var(--nav-bg)] border-e border-line flex flex-col items-center gap-1.5 z-31">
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
            <RailLabel text={t(key)} />
          </span>
        </button>
      ))}
      <HudOutChip />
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
            <span className="flex flex-col items-center gap-0.5">
              <Icon size={17} strokeWidth={1.8} />
              <RailLabel text={label} />
            </span>
          </button>
        );
      })}
    </div>
  );
}


/**
 * A navigation label that fits the rail in every language: it may run wider
 * than its button, up to the rail's width, and its font shrinks to fit a
 * long word ("Parametreler", "Herramientas", "Настройка") instead of cutting
 * it to "Param…". Only below LABEL_MIN_PX does it end in "…".
 */
function RailLabel({ text }: { text: string }) {
  const ref = useRef<HTMLSpanElement>(null);
  const [px, setPx] = useState<number | null>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    // Measure at the inherited size, then shrink in proportion.
    el.style.fontSize = "";
    const base = parseFloat(getComputedStyle(el).fontSize) || 10;
    const need = el.scrollWidth;
    const fit = railLabelPx(base, need);
    // Also set here: an unchanged size doesn't re-render, and the measurement cleared it.
    el.style.fontSize = fit ? `${fit}px` : "";
    setPx(fit);
  }, [text]);
  return (
    <span
      ref={ref}
      className="block truncate text-center whitespace-nowrap"
      style={{ maxWidth: LABEL_W, width: "max-content", ...(px ? { fontSize: px } : {}) }}
    >
      {text}
    </span>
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
      data-rail-version=""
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
 * not amber (which reads as a warning), with an orange line at the navigation's
 * edge so they don't pass for more menu buttons. Hover or keyboard focus slides out
 * a label with Show and pop out; a camera still recording carries a red dot. A click
 * or tap on the chip puts the view back.
 */
type Chip = { id: string; label: string; short: string; Icon: typeof Gauge; source?: string; rec?: boolean };

/** Up to this many minimized views show as their own chips; more fold into one "Hidden" button. */
export const MAX_CHIPS = 3;

const CHIP =
  "text-muted bg-fg/[0.025] shadow-[inset_0_0_0_1px_var(--line)] transition-colors hover:text-primary hover:bg-primary-soft hover:shadow-[inset_0_0_0_1px_color-mix(in_oklch,var(--primary),transparent_55%)] focus-visible:outline-none focus-visible:text-primary focus-visible:shadow-[inset_0_0_0_1px_var(--primary)]";

function RecDot() {
  return <i data-rec className="absolute top-1 end-1 w-[5px] h-[5px] rounded-full bg-bad shadow-[0_0_0_2px_var(--nav-bg)] group-hover:hidden" />;
}

/** The orange line at the navigation's edge that marks a hidden view. */
function EdgeLine() {
  return <i data-hidden-edge className="absolute inset-y-0 -end-1.5 w-1 rounded-s-[3px] bg-primary pointer-events-none" aria-hidden />;
}

/** Slides out over the map beside a chip: what is hidden, Show, and open in its own window. */
function ChipLabel({ c, popTip }: { c: Chip; popTip: string }) {
  const { t } = useTranslation();
  return (
    // The padding bridges the gap from the chip, so the pointer can cross to the label.
    <div
      data-hidden-label={c.id}
      className="absolute inset-y-0 start-full ps-0.5 flex invisible opacity-0 -translate-x-1.5 rtl:translate-x-1.5 transition-[opacity,translate,visibility] duration-150 motion-reduce:transition-none group-hover/chip:visible group-hover/chip:opacity-100 group-hover/chip:translate-x-0 group-focus-within/chip:visible group-focus-within/chip:opacity-100 group-focus-within/chip:translate-x-0"
    >
      <div className="flex items-center gap-2.5 h-10 ps-2.5 pe-1.5 rounded-e-[10px] border border-line border-s-4 border-s-primary bg-panel shadow-[0_6px_20px_rgba(0,0,0,0.5)] whitespace-nowrap">
        <span className="min-w-0 max-w-[200px] leading-tight">
          <span className="block truncate text-[12.5px] font-semibold text-fg">{c.label}</span>
          <span className="block truncate text-[10px] text-muted">
            {c.source ?? t("video.hiddenViews")}
            {c.rec && <span className="ms-1.5 font-semibold text-bad">{t("video.rec")}</span>}
          </span>
        </span>
        {/* The chip itself does the same, so the keyboard skips this one. */}
        <button
          tabIndex={-1}
          data-hidden-show={c.id}
          onClick={() => setMinimized(c.id, false)}
          className="flex items-center gap-1.5 h-7 px-2.5 rounded-md bg-primary text-primary-fg text-[11.5px] font-semibold hover:brightness-110"
        >
          <Maximize2 size={12} strokeWidth={2.4} aria-hidden />
          {t("video.show")}
        </button>
        {!isMobile && (
          <button
            data-hidden-popout={c.id}
            onClick={() => void popOutHidden(c.id)}
            title={popTip}
            aria-label={popTip}
            className="grid place-items-center w-7 h-7 -ms-1 rounded-md text-muted hover:text-primary hover:bg-raised focus-visible:outline-none focus-visible:text-primary focus-visible:bg-raised"
          >
            <SquareArrowOutUpRight size={13} strokeWidth={1.9} aria-hidden />
          </button>
        )}
      </div>
    </div>
  );
}

/**
 * More than MAX_CHIPS minimized views: one "Hidden" button with a count, which
 * opens a small list beside the navigation (name, vehicle/camera, Restore all).
 */
function HiddenList({ chips, tip, popTip }: { chips: Chip[]; tip: (c: Chip) => string; popTip: (c: Chip) => string }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ x: number; y: number; maxH: number } | null>(null);
  const close = (refocus = false) => {
    setOpen(false);
    setPos(null);
    if (refocus) trigger.current?.focus();
  };
  // Beside the button, kept inside the window; the list scrolls when it is taller than the room.
  useLayoutEffect(() => {
    if (!open) return;
    const r = trigger.current?.getBoundingClientRect();
    const h = box.current?.scrollHeight ?? 0;
    if (!r) return;
    const maxH = window.innerHeight - 12;
    const y = Math.max(6, Math.min(r.top, window.innerHeight - Math.min(h, maxH) - 6));
    setPos({ x: r.right + 12, y, maxH });
  }, [open, chips.length]);
  // Focus the first item once visible, for the keyboard.
  useEffect(() => {
    if (pos) box.current?.querySelector<HTMLButtonElement>("[role=menuitem]")?.focus();
  }, [pos]);
  useEffect(() => {
    if (!open) return;
    const down = (e: PointerEvent) => {
      const n = e.target as Node;
      if (!box.current?.contains(n) && !trigger.current?.contains(n)) close();
    };
    const away = () => close();
    window.addEventListener("pointerdown", down, true);
    window.addEventListener("resize", away);
    window.addEventListener("blur", away);
    return () => {
      window.removeEventListener("pointerdown", down, true);
      window.removeEventListener("resize", away);
      window.removeEventListener("blur", away);
    };
  }, [open]);
  const onKey = (e: React.KeyboardEvent) => {
    const items = [...(box.current?.querySelectorAll<HTMLButtonElement>("[role=menuitem]") ?? [])];
    const i = items.indexOf(document.activeElement as HTMLButtonElement);
    const go = (n: number) => items[(n + items.length) % items.length]?.focus();
    if (e.key === "Escape" || e.key === "Tab") close(true);
    else if (e.key === "ArrowDown") go(i + 1);
    else if (e.key === "ArrowUp") go(i < 0 ? -1 : i - 1);
    else if (e.key === "Home") go(0);
    else if (e.key === "End") go(-1);
    else return;
    e.preventDefault();
    e.stopPropagation();
  };
  const hidden = t("video.hiddenViews");
  const recAny = chips.some((c) => c.rec);
  return (
    <div data-hidden-list className="relative">
      <button
        ref={trigger}
        onClick={() => (open ? close() : setOpen(true))}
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
      <EdgeLine />
      {open &&
        // Portalled above the drawers (a pinned left drawer shares the rail's layer).
        createPortal(
          <div
            ref={box}
            role="menu"
            aria-label={hidden}
            onKeyDown={onKey}
            className="fixed z-2100 w-[240px] overflow-y-auto rounded-xl border border-line bg-panel p-1.5 shadow-[0_10px_30px_rgba(0,0,0,0.55)]"
            style={{ left: pos?.x ?? 0, top: pos?.y ?? 0, maxHeight: pos?.maxH, visibility: pos ? "visible" : "hidden" }}
          >
            <div className="flex items-center justify-between gap-2 ps-1.5 pt-0.5 pb-1.5">
              <span className="text-[9px] uppercase tracking-[0.09em] text-dim truncate">{hidden}</span>
              <button
                role="menuitem"
                className="shrink-0 rounded-md px-1.5 py-0.5 text-[11px] text-primary hover:underline focus-visible:outline-none focus-visible:bg-raised"
                onClick={() => {
                  close(true);
                  const ids = new Set(chips.map((c) => c.id));
                  const s = useApp.getState();
                  s.setSettings({ minimized: s.settings.minimized.filter((m) => !ids.has(m)) });
                }}
              >
                {t("video.restoreAll")}
              </button>
            </div>
            {chips.map((c) => (
              // Click the row to put the view back; the window icon opens it in its own window instead.
              <div key={c.id} data-hidden-row={c.id} className="group relative">
                <button
                  role="menuitem"
                  title={tip(c)}
                  aria-label={`${t("video.restore")}: ${c.label}`}
                  onClick={() => setMinimized(c.id, false)}
                  className="w-full flex items-center gap-2 rounded-lg px-1.5 py-1.5 text-start hover:bg-raised focus-visible:outline-none focus-visible:bg-raised"
                >
                  <c.Icon size={15} strokeWidth={1.8} className="shrink-0 text-muted group-hover:text-fg" />
                  <span className="flex-1 min-w-0">
                    <span className="flex items-center gap-1.5 text-[12px] text-fg">
                      <span className="truncate">{c.label}</span>
                      {c.rec && <span className="shrink-0 text-[9px] font-semibold text-bad">{t("video.rec")}</span>}
                    </span>
                    {c.source && <span className="block truncate num text-[10px] text-dim">{c.source}</span>}
                  </span>
                  {/* Room for the pop-out button, which sits over the row (buttons can't nest). */}
                  {!isMobile && <span className="shrink-0 w-6" aria-hidden />}
                  <Maximize2 size={13} strokeWidth={2} className="shrink-0 text-primary opacity-70 group-hover:opacity-100" />
                </button>
                {!isMobile && (
                  <button
                    role="menuitem"
                    data-hidden-popout={c.id}
                    title={popTip(c)}
                    aria-label={popTip(c)}
                    onClick={() => {
                      close();
                      void popOutHidden(c.id);
                    }}
                    className="absolute top-1/2 -translate-y-1/2 end-[27px] grid place-items-center w-6 h-6 rounded-md text-muted hover:text-primary hover:bg-panel focus-visible:outline-none focus-visible:text-primary focus-visible:bg-panel"
                  >
                    <SquareArrowOutUpRight size={13} strokeWidth={1.9} aria-hidden />
                  </button>
                )}
              </div>
            ))}
          </div>,
          document.body,
        )}
    </div>
  );
}

/**
 * While the HUD is in a window of its own (with the video or alone) the Fly view
 * has no HUD: this chip says so, and one click brings it back here.
 */
function HudOutChip() {
  const { t } = useTranslation();
  const onFly = useApp((s) => s.view === "fly");
  const out = useApp(hudOut);
  if (!onFly || !out) return null;
  const tip = t("video.hudOutTip");
  return (
    <div data-hud-out className="self-stretch flex flex-col items-center pt-1.5 mt-0.5 border-t border-line mx-1.5">
      <button onClick={() => void bringHudBack()} className={`group relative w-10 h-10 rounded-lg grid place-items-center text-[9.5px] leading-tight ${CHIP}`} title={tip} aria-label={tip}>
        <span className="flex flex-col items-center gap-0.5 max-w-[38px]">
          <SquareArrowOutUpRight size={16} strokeWidth={1.8} />
          <span className="truncate max-w-full">{t("video.chipHudOut")}</span>
        </span>
        <Maximize2 size={9} strokeWidth={2.4} className="absolute top-[3px] end-[3px] hidden group-hover:block group-focus-visible:block" aria-hidden />
      </button>
    </div>
  );
}

export function MinimizedChips() {
  const { t } = useTranslation();
  const onFly = useApp((s) => s.view === "fly");
  const minimized = useApp((s) => s.settings.minimized);
  const hinted = useHiddenHint((s) => (s.note ? s.id : null));
  const tiles = useApp((s) => s.settings.videoTiles);
  const videoOn = useApp((s) => s.settings.videoAutoStart && !!s.settings.videoUrl);
  const mainUrl = useApp((s) => s.settings.videoUrl);
  const replayOn = useLogs((l) => !!l.replay);
  const replayVideo = useLogs((l) => l.recordings.length > 0);
  const panel = useApp((s) => mainPanelHolds(s, { on: replayOn, video: replayVideo }));
  const hudPanel = useApp((s) => hudPanelInView(s, { on: replayOn, video: replayVideo }));
  // A camera may be recording here or in its own window.
  const recording = useApp((s) => s.recording);
  const recordingElsewhere = useApp((s) => s.recordingElsewhere);
  const fleetOut = usePageWindows((p) => fleetPoppedOut(p.open));
  const fleetShown = useFleetShown() && !fleetOut;
  const teleOut = usePageWindows((p) => telemetryPoppedOut(p.open));
  if (!onFly || !minimized.length) return null;
  // Cameras are numbered as they are on screen: the main stream is 1, then the tiles.
  // A camera chip says "Cam 2"; the tooltip names the vehicle and camera ("DF3 · Camera 1").
  const cam = (id: string, url: string, n: number): Chip => ({
    id,
    label: t("video.chipCamera", { n }),
    short: t("video.chipCameraShort", { n }),
    Icon: Camera,
    source: sourceName(url).text,
    rec: !!(recording[url] || recordingElsewhere[url]),
  });
  const hud: Chip = { id: "hudPanel", label: t("video.chipHud"), short: t("video.chipHud"), Icon: Gauge };
  const chips: Chip[] = [];
  // Named by what comes back: the map after a swap, else the HUD, with or without video
  // under it. The tooltip still names the camera underneath and its REC state. Only the
  // camera itself, with the HUD in a panel of its own, is a camera chip.
  if (minimized.includes("mainPanel") && panel) {
    const camera = videoOn && !replayOn ? cam("mainPanel", mainUrl, 1) : null;
    const map = t("map.window.title");
    if (panel === "map") chips.push({ id: "mainPanel", label: map, short: map, Icon: MapIcon });
    else if (panel === "video") chips.push(camera ?? { id: "mainPanel", label: t("video.chipCamera", { n: 1 }), short: t("video.chipCameraShort", { n: 1 }), Icon: Camera });
    else chips.push(camera ? { ...camera, label: hud.label, short: hud.short, Icon: Gauge } : { ...hud, id: "mainPanel" });
  }
  if (minimized.includes("hudPanel") && hudPanel) chips.push(hud);
  if (minimized.includes("telemetry") && !teleOut) chips.push({ id: "telemetry", label: t("tele.chip"), short: t("tele.chipShort"), Icon: Activity });
  // Only while the fleet is worth showing (two vehicles...), as its card is.
  if (minimized.includes("fleetPanel") && fleetShown) chips.push({ id: "fleetPanel", label: t("fleet.title"), short: t("fleet.title"), Icon: Layers });
  tiles.forEach((v, i) => {
    if (minimized.includes(v.url)) chips.push(cam(v.url, v.url, i + (videoOn ? 2 : 1)));
  });
  if (!chips.length) return null;
  const hidden = t("video.hiddenViews");
  const tip = (c: Chip) => `${t("video.restore")}: ${c.label}${c.source ? ` (${c.source})` : ""}${c.rec ? ` · ${t("video.rec")}` : ""}`;
  const popTip = (c: Chip) => `${t("video.popOutHidden")}: ${c.label}`;
  return (
    <div data-minimized-chips role="group" aria-label={hidden} className="self-stretch flex flex-col items-center gap-1.5 pt-1.5 mt-0.5 border-t border-line mx-1.5">
      {chips.length > (isPhone ? 1 : MAX_CHIPS) ? (
        <HiddenList chips={chips} tip={tip} popTip={popTip} />
      ) : (
        <>
          <span className="block w-full truncate text-center text-[7.5px] leading-none uppercase tracking-[0.09em] text-dim" title={hidden}>
            {hidden}
          </span>
          {chips.map((c) => (
            <div key={c.id} data-hidden-chip={c.id} className="group/chip relative">
              <button
                onClick={() => setMinimized(c.id, false)}
                className={`group relative w-10 h-10 rounded-lg grid place-items-center text-[9.5px] leading-tight ${CHIP}`}
                aria-label={`${t("video.restore")}: ${c.label}`}
              >
                <span className="flex flex-col items-center gap-0.5 max-w-[38px]">
                  <c.Icon size={16} strokeWidth={1.8} />
                  <span className="truncate max-w-full">{c.short}</span>
                </span>
                {c.rec && <RecDot />}
              </button>
              <EdgeLine />
              {/* While the note points at this chip it takes the label's place. */}
              {hinted !== c.id && <ChipLabel c={c} popTip={popTip(c)} />}
            </div>
          ))}
        </>
      )}
      <HiddenHint names={Object.fromEntries(chips.map((c) => [c.id, c.label]))} />
    </div>
  );
}
