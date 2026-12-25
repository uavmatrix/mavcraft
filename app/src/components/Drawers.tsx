// Right-edge tabs and the drawers they open. Every setting in the app lives in
// one tab, one section and one control: at most three clicks.
import { NumField } from "./settings/NumField";
import { DRAWER_DOCS } from "../lib/docs";
import { ReadMore } from "./ReadMore";
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ResetSection } from "./ResetSection";
import { useUiScale } from "../lib/uiScale";
import { LanguagePicker } from "./LanguagePicker";
import { isSharing, useShare } from "../lib/share";
import {
  Bell,
  ChevronsDownUp,
  ChevronsUpDown,
  CircleHelp,
  Info,
  ListChecks,
  Map as MapIcon,
  OctagonAlert,
  TriangleAlert,
  Pin,
  PinOff,
  Plane,
  ScrollText,
  Settings,
  Share2,
  ShieldCheck,
  Sparkles,
  SlidersHorizontal,
  TableProperties,
  Video,
  X,
} from "lucide-react";
import branding from "../branding.json";
import { LogoMark } from "./Logo";
import { ResizeGrip } from "./ResizeGrip";
import { Wordmark } from "./Wordmark";
import { useDiag } from "../lib/diag";
import { SourceName } from "./SourceName";
import {
  ASPECTS,
  detectVideo,
  findCaptureDevices,
  maxStreams,
  setAspect,
  showInPanel,
  stopEverywhere,
  STREAMS_CEILING,
} from "../lib/video";
import {
  decoderSupport,
  hardwareDecoderName,
  type DecoderInUse,
} from "../lib/videoSink";
import { decoderInUseLabel, decoderInUseWhy } from "../lib/videoDecoder";
import { useBlocker } from "../lib/placement";
import { isMobile, isPhone } from "../lib/platform";
import {
  drawerSide,
  heardTelemetry,
  useApp,
  type DrawerId,
  type DrawerSide,
} from "../lib/store";
import { usePlanDockH } from "../lib/planDock";
import { FailsafeSettings } from "./Failsafe";
import { LogsDrawer } from "./LogsDrawer";
import { LinkDrawer } from "./LinkDrawer";
import { SimDrawer } from "./SimDrawer";
import { OutputsDrawer } from "./OutputsDrawer";
import { MapDrawer } from "./MapDrawer";
import { REPLAY_BAR_H } from "./ReplayBar";
import { useLogs } from "../lib/logs";
import {
  NET_PROVIDERS,
  activeNetProvider,
  isNetSource,
  netStatusText,
  restartNet,
  toggleDemo,
} from "../lib/traffic";
import { openExternal } from "../lib/help";
import { goView } from "../lib/calCancel";
import { core, inTauri, type AdsbSource, type FleetVehicle, type NetProvider } from "../lib/core";
import { BarTitles, Row, SectionTitle } from "./ParamControls";
import { Fold, FoldScope } from "./Fold";
import { setAllFolds } from "../lib/folds";
import { HudOutputSection } from "./HudOutput";
import { closeFromOutside } from "../lib/closeFromOutside";
import { GoLiveSection } from "./GoLive";
import { VehicleActions } from "./VehicleActions";
import { PreflightDrawer } from "./PreflightDrawer";
import { freshPrearm, useChecklist } from "../lib/preflight";
import { useAlerts } from "../lib/alerts";
import {
  linkIssue,
  packStates,
  tabStates,
  unpackStates,
  type OtherLink,
  type TabIssue,
  type TabState,
  type TabStates,
} from "../lib/tabState";
import type { TFunction } from "i18next";
import { FileTypesSection } from "./FileTypesSection";
import { UpdatesSection } from "./UpdatesSection";
import { AiLink } from "./settings/AiSection";
import { PluginsSection } from "./settings/PluginsSection";
import { AssistantDrawer } from "./AssistantDrawer";
import { AlertsDrawer } from "./settings/AlertsDrawer";
import { UnitsSection } from "./settings/UnitsSection";
import { ScaleRow } from "./settings/ScaleRow";
import { HelpDrawer } from "./HelpDrawer";
import { StatusDrawer } from "./StatusDrawer";
import { ShareDrawer } from "./ShareDrawer";
import { linkCameraBrand } from "../lib/uavlink";
import { VideoPlaceChips, VideoSourceActions } from "./VideoSourceActions";
import { onFly } from "../lib/onFly";
import { contentName, pluginName, usePlugins } from "../lib/plugins";
import { applyPluginTheme, runningThemes } from "../lib/pluginContent";
import { isolate } from "../lib/bidi";
import { useFleet, vehicleName } from "../lib/fleet";
import { locale } from "../lib/locale";

type Tab = { id: DrawerId; icon: typeof Plane; key: string };

/** Right rail: what you change in flight. */
export const FLIGHT_TABS: Tab[] = [
  { id: "vehicle", icon: Plane, key: "drawer.vehicle" },
  { id: "outputs", icon: SlidersHorizontal, key: "drawer.outputs" },
  { id: "preflight", icon: ListChecks, key: "drawer.preflight" },
  { id: "safety", icon: ShieldCheck, key: "drawer.safety" },
  { id: "alerts", icon: Bell, key: "drawer.alerts" },
  { id: "video", icon: Video, key: "drawer.video" },
  { id: "map", icon: MapIcon, key: "drawer.map" },
  { id: "status", icon: TableProperties, key: "drawer.status" },
  { id: "share", icon: Share2, key: "drawer.share" },
  { id: "assistant", icon: Sparkles, key: "drawer.assistant" },
];

/** App drawers, in the left navigation under the views (see APP_DRAWERS in the store). */
export const APP_TABS: Tab[] = [
  { id: "logs", icon: ScrollText, key: "drawer.logs" },
  { id: "app", icon: Settings, key: "drawer.app" },
  { id: "help", icon: CircleHelp, key: "drawer.help" },
];

// True when an event started inside an open modal dialog or its backdrop, which handles
// its own presses and Escape, so the drawer under it must stay open.
export function inModal(target: EventTarget | null): boolean {
  const el = target as { closest?: (sel: string) => unknown } | null;
  return (
    typeof el?.closest === "function" &&
    !!el.closest('[aria-modal="true"], [data-modal]')
  );
}

/**
 * True while a modal dialog or a menu (right-click, page menu) is open anywhere in this window.
 * Only ones on screen count: the 3D map keeps its hidden "Data attribution" dialog in the page.
 */
export function modalOpen(): boolean {
  return [
    ...document.querySelectorAll(
      '[aria-modal="true"], [data-modal], [role="menu"]',
    ),
  ].some((el) => el.getClientRects().length > 0);
}

/**
 * The right-edge rail of flight drawers. The app drawers live in the left navigation (Rail.tsx).
 * Connections also opens on the right, from the header, and has no tab here.
 */
export function DrawerTabs() {
  const { t } = useTranslation();
  const drawer = useApp((s) => s.drawer);
  const open = useApp((s) => s.openDrawer);
  const states = useTabStates();
  // The assistant's tab shows once the user turned it on (App › AI assistant).
  // Stop above the replay bar and the Plan view's mission dock.
  const bottomH =
    useLogs((s) => (s.replay ? REPLAY_BAR_H : 0)) + usePlanDockH();
  // Name (and state) of the hovered or focused tab, shown beside the rail.
  const [tip, setTip] = useState<{
    id: DrawerId;
    label: string;
    y: number;
    x: number;
  } | null>(null);
  const showTip = (
    e: { currentTarget: HTMLElement },
    id: DrawerId,
    label: string,
  ) => {
    const chip = e.currentTarget.getBoundingClientRect();
    const rail = e.currentTarget.parentElement!.getBoundingClientRect();
    setTip({
      id,
      label,
      y: chip.top + chip.height / 2,
      x: window.innerWidth - rail.left + 8,
    });
  };
  const tipState = tip ? states[tip.id] : undefined;
  // The track is wider than the rail so the rail's shadow is not clipped; the extra
  // room sits on the inner side (towards the map) and ignores the pointer.
  return (
    <div
      data-drawer-tabs
      data-side="right"
      data-open={drawer ? "" : undefined}
      style={{ bottom: bottomH }}
      className="drawer-rail-track pointer-events-none absolute top-[38px] w-[calc(var(--rail-w)+18px)] py-2.5 z-40 end-0 ps-[18px]"
    >
      {/* Centred when it fits; scrolls instead of clipping on short windows. */}
      <div className="drawer-rail pointer-events-auto my-auto shrink-0">
        {FLIGHT_TABS.map(({ id, icon: Icon, key }) => {
          const on = drawer === id;
          const st = states[id];
          const label = t(key);
          return (
            <button
              key={id}
              onClick={() => open(id)}
              aria-label={st ? `${label}: ${stateText(t, st)}` : label}
              onPointerEnter={(e) => showTip(e, id, label)}
              onPointerLeave={() => setTip(null)}
              onFocus={(e) => showTip(e, id, label)}
              onBlur={() => setTip(null)}
              data-active={on || undefined}
              data-filled={(!on && id === "vehicle") || undefined}
              data-level={st && st.level !== "ok" ? st.level : undefined}
              className={`drawer-chip ${on || st?.level === "warn" || st?.level === "error" ? "" : id === "vehicle" ? "bg-primary text-primary-fg hover:brightness-110" : "text-muted hover:text-fg hover:bg-fg/5"}`}
            >
              {on && <span className="drawer-chip-accent" />}
              {st && (
                <i className="drawer-chip-badge" data-level={st.level}>
                  {st.level !== "ok" && "!"}
                </i>
              )}
              {id === "share" && <ShareCount />}
              <Icon size={16} strokeWidth={1.8} />
            </button>
          );
        })}
      </div>
      {tip && (
        <div className="drawer-tip" style={{ top: tip.y, right: tip.x }}>
          {tip.label}
          {tipState && (
            <small data-level={tipState.level}>{stateText(t, tipState)}</small>
          )}
        </div>
      )}
    </div>
  );
}

/** On the Share tab while sharing: how many people are watching (a dot with nobody yet). */
function ShareCount() {
  const { t } = useTranslation();
  const info = useShare((s) => s.info);
  if (!isSharing(info) || !info) return null;
  const n = info.status.viewers;
  return (
    <i
      className="drawer-chip-count"
      data-none={n === 0 || undefined}
      title={t("share.watching", { count: n })}
      data-testid="share-rail-count"
    >
      {n > 0 ? (n > 99 ? "99+" : n) : ""}
    </i>
  );
}

/** One issue as a sentence, e.g. "Sensor fault: compass 2", with its vehicle in front when there are several. */
export const issueText = (t: TFunction, i: TabIssue) =>
  (i.who ? `${isolate(i.who)} · ` : "") +
  t(`drawer.state.${i.key}`, {
    ...i.vars,
    ...(i.vars?.sensor ? { sensor: t(`drawer.sensor.${i.vars.sensor}`) } : {}),
  });

/** The worst issue, plus how many more there are. */
export const stateText = (t: TFunction, s: TabState) =>
  issueText(t, s.issues[0]) +
  (s.issues.length > 1 ? ` (+${s.issues.length - 1})` : "");

/** The links of the vehicles that aren't active and have something wrong, packed. */
export function otherLinks(vehicles: FleetVehicle[]): string {
  const bad = vehicles
    .filter((v) => !v.active && linkIssue(v.health === "lost", v.link_loss_pct))
    .map((v): OtherLink => ({ name: vehicleName(v.sysid), lost: v.health === "lost", loss: Math.round(v.link_loss_pct) }));
  return bad.length ? JSON.stringify(bad) : "";
}

/** Warning and error state for every tab (see lib/tabState). Re-renders only when a state changes. */
export function useTabStates(): TabStates {
  const c = useChecklist();
  const crashed = useDiag((d) => !!d.status?.unseen_crash);
  const alertPrefs = useAlerts();
  const log = useLogs((l) => l.status);
  const logs = log
    ? {
        enabled: log.enabled,
        error: log.error ?? null,
        freeBytes: log.free_bytes ?? null,
      }
    : null;
  // Packed, so the fleet's updates redraw the tabs only when a warning changes.
  const several = useFleet((f) => f.vehicles.length > 1 || f.links.length > 1);
  const others = useFleet((f) => otherLinks(f.vehicles));
  const packed = useApp((s) => {
    const tel = heardTelemetry(s);
    return packStates(
      tabStates({
        who: several && tel?.sysid ? vehicleName(tel.sysid) : null,
        others: others ? (JSON.parse(others) as OtherLink[]) : [],
        connected: s.connected,
        vehicleLost: s.vehicleLost,
        t: tel,
        preflight:
          tel && !tel.armed
            ? { complete: c.complete, failing: c.failing }
            : null,
        prearmText: freshPrearm(),
        crashed,
        video: {
          state: s.videoState,
          detail: s.videoDetail,
          recordFailed: s.recordFailed,
        },
        logs,
        alertPrefs,
      }),
    );
  });
  return useMemo(() => unpackStates(packed), [packed]);
}

export const DRAWER_MIN = 280;
export const DRAWER_MAX = 720;
export const DRAWER_DEFAULT = 340;
const clampWidth = (w: number) =>
  Math.round(Math.min(DRAWER_MAX, Math.max(DRAWER_MIN, w)));

export function Drawer({ side }: { side: DrawerSide }) {
  const { t } = useTranslation();
  const left = side === "left";
  // Phones and tablets open every drawer beside the rail, where the More button is: the flight
  // buttons at the other edge stay free.
  const atStart = left || isMobile;
  const drawer = useApp((s) => (left ? s.appDrawer : s.drawer));
  // A phone has no room beside a pinned drawer.
  const pinned = useApp((s) => !isPhone && (left ? s.appDrawerPinned : s.drawerPinned));
  const set = useApp((s) => s.set);
  const close = () => set(left ? { appDrawer: null } : { drawer: null });
  const setSettings = useApp((s) => s.setSettings);
  const savedWidth = useApp((s) =>
    clampWidth(
      (left ? s.settings.appDrawerWidth : s.settings.drawerWidth) ??
        DRAWER_DEFAULT,
    ),
  );
  // While dragging, the width follows the pointer; it is saved when the drag ends.
  const [liveWidth, setLiveWidth] = useState<number | null>(null);
  const drag = useRef<{ x: number; w: number; last: number } | null>(null);
  const asideRef = useRef<HTMLElement>(null);
  // Cards on the Fly view move out from under an open drawer.
  useBlocker(`drawer:${side}`, asideRef);
  const width = liveWidth ?? savedWidth;
  // Dragging towards the map widens the drawer.
  const grow = atStart ? 1 : -1;
  // Stop above the replay bar and the Plan view's mission dock.
  const bottomH =
    useLogs((s) => (s.replay ? REPLAY_BAR_H : 0)) + usePlanDockH();
  useEffect(() => {
    // Whether a dialog, menu or the palette was open when Escape went down. Read
    // in the capture phase, before their own handlers close them: a dialog open
    // over the drawer (Licences, a confirm, a menu) takes this Escape for itself,
    // even when focus stayed on the button that opened it.
    let taken = false;
    const onKeyCapture = (e: KeyboardEvent) => {
      if (e.key === "Escape")
        taken =
          useApp.getState().paletteOpen || inModal(e.target) || modalOpen();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !taken && !e.defaultPrevented && !pinned)
        set(left ? { appDrawer: null } : { drawer: null });
    };
    window.addEventListener("keydown", onKeyCapture, true);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKeyCapture, true);
      window.removeEventListener("keydown", onKey);
    };
  }, [pinned, set, left]);
  // Both kinds share one place on phones and tablets: the one opened last wins.
  useEffect(() => {
    if (isMobile && drawer) set(left ? { drawer: null } : { appDrawer: null });
  }, [drawer, left, set]);
  // A press outside an unpinned drawer closes it. Resize drags start inside the drawer and
  // capture the pointer, so a drag that ends outside the drawer does not reach this handler.
  useEffect(() => {
    if (!drawer || pinned) return;
    const onDown = (e: PointerEvent) => {
      const el = asideRef.current;
      const target = e.target instanceof Node ? e.target : null;
      if (!el || (target && el.contains(target))) return;
      // The tab rails open and switch drawers themselves.
      if (e.target instanceof Element && e.target.closest("[data-drawer-tabs]"))
        return;
      // A modal dialog over the drawer (such as the swarm alpha notice that Add vehicle
      // opens) is not "outside": pressing its buttons must keep the drawer and its form.
      if (inModal(e.target)) return;
      closeFromOutside(el, () => set(left ? { appDrawer: null } : { drawer: null }));
    };
    window.addEventListener("pointerdown", onDown);
    return () => window.removeEventListener("pointerdown", onDown);
  }, [drawer, pinned, set, left]);
  // Right-side settings drawers fold their sections (not the live Status drawer).
  const folds =
    !!drawer &&
    drawerSide(drawer) === "right" &&
    drawer !== "status" &&
    drawer !== "share" &&
    drawer !== "assistant";
  const commitWidth = (w: number) => {
    setLiveWidth(null);
    if (w !== savedWidth)
      setSettings(left ? { appDrawerWidth: w } : { drawerWidth: w });
  };
  if (!drawer) return null;
  return (
    <aside
      ref={asideRef}
      data-side={atStart ? "left" : side}
      style={{ bottom: `calc(${bottomH}px + var(--status-h))`, width }}
      className={`drawer-panel absolute top-[38px] bg-panel border-line z-30 flex flex-col ${
        atStart
          ? "start-[52px] border-e shadow-[24px_0_48px_rgba(0,0,0,.45)]"
          : "end-(--rail-w) border-s shadow-[-24px_0_48px_rgba(0,0,0,.45)]"
      }`}
    >
      {/* Drag the inner edge to resize. Double-click resets; arrow keys step it. */}
      <div
        hidden={isPhone}
        role="separator"
        aria-orientation="vertical"
        aria-label={t("drawer.resize")}
        aria-valuemin={DRAWER_MIN}
        aria-valuemax={DRAWER_MAX}
        aria-valuenow={width}
        tabIndex={0}
        title={t("drawer.resize")}
        data-axis="x"
        data-active={liveWidth !== null ? "" : undefined}
        className={`resize-edge ${atStart ? "end-0 me-[-6px]" : "start-0 ms-[-6px]"}`}
        onPointerDown={(e) => {
          e.currentTarget.setPointerCapture(e.pointerId);
          drag.current = { x: e.clientX, w: width, last: width };
        }}
        onPointerMove={(e) => {
          if (!drag.current) return;
          const w = clampWidth(
            drag.current.w + grow * (e.clientX - drag.current.x),
          );
          drag.current.last = w;
          setLiveWidth(w);
        }}
        onPointerUp={() => {
          if (!drag.current) return;
          const w = drag.current.last;
          drag.current = null;
          commitWidth(w);
        }}
        onPointerCancel={() => {
          drag.current = null;
          setLiveWidth(null);
        }}
        onDoubleClick={() => commitWidth(DRAWER_DEFAULT)}
        onKeyDown={(e) => {
          if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
          e.preventDefault();
          commitWidth(
            clampWidth(width + grow * (e.key === "ArrowRight" ? 16 : -16)),
          );
        }}
      >
        <ResizeGrip />
      </div>
      <div className="flex items-center gap-2 px-3 py-2 border-b border-line">
        <div className="flex-1">
          <small className="block text-[10px] text-dim">
            {t(
              drawer === "status"
                ? "status.live"
                : drawer === "assistant"
                  ? "ai.rail"
                  : "drawer.settings",
            )}
          </small>
          <b key={drawer} className="drawer-body block text-[14px]">
            {t(`drawer.${drawer}`)}
          </b>
          {DRAWER_DOCS[drawer] && <ReadMore path={DRAWER_DOCS[drawer]} about={t(`drawer.${drawer}`)} />}
        </div>
        {folds && !isPhone && (
          <>
            <button
              className="btn btn-ghost h-6 w-6 p-0"
              title={t("drawer.collapseAll")}
              aria-label={t("drawer.collapseAll")}
              onClick={() => setAllFolds(drawer, false)}
            >
              <ChevronsDownUp size={13} />
            </button>
            <button
              className="btn btn-ghost h-6 w-6 p-0"
              title={t("drawer.expandAll")}
              aria-label={t("drawer.expandAll")}
              onClick={() => setAllFolds(drawer, true)}
            >
              <ChevronsUpDown size={13} />
            </button>
          </>
        )}
        <button
          hidden={isPhone}
          className="btn btn-ghost h-6 w-6 p-0"
          title={t(pinned ? "drawer.unpin" : "drawer.pin")}
          onClick={() =>
            set(left ? { appDrawerPinned: !pinned } : { drawerPinned: !pinned })
          }
        >
          {pinned ? <PinOff size={13} /> : <Pin size={13} />}
        </button>
        <button
          className="btn btn-ghost h-6 w-6 p-0"
          title={t("common.close")}
          onClick={close}
        >
          <X size={14} />
        </button>
      </div>
      <div
        key={drawer}
        className={`drawer-body flex-1 min-h-0 ${drawer === "status" || drawer === "assistant" ? "overflow-hidden" : "overflow-y-auto"}`}
      >
        <DrawerIssues id={drawer} />
        <BarTitles.Provider
          value={drawer !== "status" && drawer !== "assistant"}
        >
          <FoldScope.Provider value={folds ? drawer : null}>
            {drawer === "link" && <LinkDrawer />}
            {drawer === "sim" && <SimDrawer />}
            {drawer === "vehicle" && <VehicleActions />}
            {drawer === "outputs" && <OutputsDrawer />}
            {drawer === "preflight" && <PreflightDrawer />}
            {drawer === "safety" && <SafetyDrawer />}
            {drawer === "alerts" && <AlertsDrawer />}
            {drawer === "video" && <VideoDrawer />}
            {drawer === "map" && <MapDrawer />}
            {drawer === "status" && <StatusDrawer />}
            {drawer === "share" && <ShareDrawer />}
            {drawer === "assistant" && <AssistantDrawer />}
            {drawer === "logs" && <LogsDrawer />}
            {drawer === "app" && <AppDrawer />}
            {drawer === "help" && <HelpDrawer />}
          </FoldScope.Provider>
        </BarTitles.Provider>
      </div>
    </aside>
  );
}

// ---------------------------------------------------------------- issues

/** Where an issue's fix lives: a drawer to open, with the button's i18n key. */
const ISSUE_ACTIONS: Record<string, { to: DrawerId; key: string }> = {
  sensorFault: { to: "vehicle", key: "drawer.issueAction.sensors" },
  prearm: { to: "preflight", key: "drawer.issueAction.checklist" },
  prearmMsg: { to: "preflight", key: "drawer.issueAction.checklist" },
  battLow: { to: "safety", key: "drawer.issueAction.battFailsafe" },
  battCrit: { to: "safety", key: "drawer.issueAction.battFailsafe" },
  linkLost: { to: "link", key: "drawer.issueAction.link" },
};

/**
 * The issues a drawer lists at its top: its warnings and errors, less any the
 * drawer already says in its own words (Connections opens on a "Not
 * connected" card, so a second "Not connected" line above it is noise).
 */
export function drawerIssues(id: DrawerId, issues: TabIssue[]): TabIssue[] {
  return issues.filter(
    (i) => i.level !== "ok" && !(id === "link" && i.key === "notConnected"),
  );
}

/** Why this drawer's tab is amber or red: one line per active warning or error, worst first. */
function DrawerIssues({ id }: { id: DrawerId }) {
  const { t } = useTranslation();
  const st = useTabStates()[id];
  const showDrawer = useApp((s) => s.showDrawer);
  const issues = drawerIssues(id, st?.issues ?? []);
  if (!issues.length) return null;
  return (
    <ul
      role="status"
      aria-label={t("drawer.issues")}
      className="drawer-issues"
      data-level={st!.level}
    >
      {issues.map((i, n) => {
        const act = ISSUE_ACTIONS[i.key];
        return (
          <li key={n} data-level={i.level}>
            {i.level === "error" ? (
              <OctagonAlert size={14} />
            ) : (
              <TriangleAlert size={14} />
            )}
            <span className="flex-1 min-w-0">{issueText(t, i)}</span>
            {act && act.to !== id && (
              <button
                className="drawer-issue-act"
                onClick={() => showDrawer(act.to)}
              >
                {t(act.key)}
              </button>
            )}
          </li>
        );
      })}
    </ul>
  );
}

// ---------------------------------------------------------------- safety

function SafetyDrawer() {
  const { t } = useTranslation();
  const set = useApp((s) => s.set);
  return (
    <div>
      <FailsafeSettings />
      <div className="px-3 py-3">
        <button
          className="btn w-full"
          onClick={() => void goView("params").then((ok) => ok && set({ drawer: null }))}
        >
          {t("params.showAll")}
        </button>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- video

function VideoDrawer() {
  const { t } = useTranslation();
  const s = useApp();
  const [url, setUrl] = useState(s.settings.videoUrl);
  // Follow the stream picked elsewhere (camera chip, video menu, a link's
  // camera button), or Show would switch back to the old one.
  useEffect(() => setUrl(s.settings.videoUrl), [s.settings.videoUrl]);
  const hudModes = ["full", "minimal", "off"] as const;
  const st = s.settings;
  const shape = st.videoAspect[st.videoUrl];
  // The main stream is in its own window, where this window can't see its state ("Video off" here).
  const sourceState =
    st.videoAutoStart && st.videoUrl && s.detached.includes(st.videoUrl)
      ? t("video.detached")
      : t(s.videoState, { codec: s.videoDetail });
  return (
    <div>
      <Fold
        id="source"
        defaultOpen
        title={t("video.source")}
        summary={sourceState}
      >
        <div className="px-3 pb-1">
          <input
            className="input w-full num"
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            placeholder="rtsp://… · udp://0.0.0.0:5600 · http://…/mjpg"
          />
          <p className="text-[10.5px] text-dim mt-1">{t("video.urlHelp")}</p>
        </div>
        <div className="px-3 py-2 flex gap-2">
          <button
            className="btn btn-primary flex-1"
            // Show the stream in its usual place: the main view is the user's
            // own choice (Main view below, or the swap button). A card already
            // showing it swaps with the panel's stream, and a stream that would
            // be one too many is refused, as from the Sources list's Show.
            disabled={!url.trim()}
            onClick={() => void onFly(() => showInPanel(url.trim()))}
          >
            {t("video.show")}
          </button>
          <button
            className="btn flex-1"
            disabled={!s.settings.videoAutoStart}
            onClick={() => void stopEverywhere(st.videoUrl)}
          >
            {t("video.stop")}
          </button>
        </div>
        <Row label={t("video.state")}>
          <span className="text-xs text-muted">{sourceState}</span>
        </Row>
        {/* Why it doesn't play: a wrong password, nobody at that address... RTSP adds a second paragraph for debugging: that is in the log. */}
        {st.videoAutoStart && s.videoState === "video.retrying" && s.videoDetail && !s.detached.includes(st.videoUrl) && (
          <p className="px-3 pt-1 text-[10.5px] text-dim break-words">{s.videoDetail.split("\n\n")[0]}</p>
        )}
      </Fold>
      <Fold
        id="sources"
        title={t("video.sources")}
        summary={t("fold.found", { count: s.videoSources.length })}
      >
        {s.videoSources.length === 0 && (
          <p className="px-3 text-xs text-dim">
            {s.videoDetecting ? t("video.detecting") : t("video.noneFound")}
          </p>
        )}
        {s.videoSources.map((v) => (
          <div
            key={v.url}
            className="flex items-center gap-2 px-3 py-1 border-b border-line/60"
          >
            <SourceName url={v.url} className="flex-1 text-xs" />
            <VideoPlaceChips url={v.url} />
            <span className="text-[10px] text-dim">
              {v.kind === "uavcast"
                ? linkCameraBrand(v.url)
                : t(`video.kind.${v.kind}`)}
            </span>
            <VideoSourceActions url={v.url} onShow={() => setUrl(v.url)} />
          </div>
        ))}
        <div className="px-3 py-2">
          <button
            className="btn w-full"
            disabled={s.videoDetecting}
            onClick={() => void detectVideo(false)}
          >
            {s.videoDetecting ? t("video.detecting") : t("video.detect")}
          </button>
          <button
            className="btn w-full mt-1.5"
            onClick={() => void findCaptureDevices()}
            title={t("video.capture.findHelp")}
          >
            {t("video.capture.find")}
          </button>
        </div>
        <Row label={t("video.autoStart")} help={t("video.autoStartHelp")}>
          <div className="seg">
            <button
              data-on={s.settings.videoAuto}
              onClick={() => s.setSettings({ videoAuto: true })}
            >
              {t("common.on")}
            </button>
            <button
              data-on={!s.settings.videoAuto}
              onClick={() => s.setSettings({ videoAuto: false })}
            >
              {t("common.off")}
            </button>
          </div>
        </Row>
      </Fold>
      <Fold
        id="display"
        title={t("video.display")}
        summary={`${t(`video.hud.${st.hudOverVideo}`)} · ${t(`video.main.${st.mainView}`)}`}
      >
        <Row label={t("video.hudOverlay")} help={t("video.hudOverlayHelp")}>
          <div className="seg">
            {hudModes.map((m) => (
              <button
                key={m}
                data-on={s.settings.hudOverVideo === m}
                onClick={() => s.setSettings({ hudOverVideo: m })}
              >
                {t(`video.hud.${m}`)}
              </button>
            ))}
          </div>
        </Row>
        <Row label={t("video.followActive")} help={t("video.followActiveHelp")}>
          <div className="seg">
            <button
              data-on={s.settings.videoFollowsActive}
              onClick={() => s.setSettings({ videoFollowsActive: true })}
            >
              {t("common.on")}
            </button>
            <button
              data-on={!s.settings.videoFollowsActive}
              onClick={() => s.setSettings({ videoFollowsActive: false })}
            >
              {t("common.off")}
            </button>
          </div>
        </Row>
        <Row
          label={t("video.maxStreamsSetting")}
          help={t("video.maxStreamsSettingHelp")}
        >
          <NumField
            value={maxStreams(s.settings)}
            digits={0}
            min={1}
            max={STREAMS_CEILING}
            width="w-16"
            onCommit={(v) => s.setSettings({ videoMaxStreams: Math.round(v) })}
          />
        </Row>
        <Row label={t("video.mainView")}>
          <div className="seg">
            {(["map", "video"] as const).map((m) => (
              <button
                key={m}
                data-on={s.settings.mainView === m}
                onClick={() => s.setSettings({ mainView: m })}
              >
                {t(`video.main.${m}`)}
              </button>
            ))}
          </div>
        </Row>
        <AspectRow url={s.settings.videoUrl} />
        <Row label={t("video.sound.volume")} help={t("video.sound.volumeHelp")}>
          <input
            type="range"
            min={0}
            max={100}
            step={5}
            className="w-28 accent-primary"
            value={Math.round(s.settings.videoVolume * 100)}
            aria-label={t("video.sound.volume")}
            onChange={(e) =>
              s.setSettings({ videoVolume: Number(e.target.value) / 100 })
            }
          />
          <span className="num text-xs text-dim w-9 text-end">
            {Math.round(s.settings.videoVolume * 100)}%
          </span>
        </Row>
        <ResetSection
          app={[
            "hudOverVideo",
            "videoFollowsActive",
            "videoMaxStreams",
            "mainView",
            "videoVolume",
          ]}
          extra={{
            // Only the shape of the stream shown here, never the others'.
            changed: !!shape,
            reset: () => {
              const url = st.videoUrl;
              setAspect(url, null);
              return () => setAspect(url, shape);
            },
          }}
        />
      </Fold>
      <Fold
        id="decoding"
        title={t("video.decoding")}
        summary={<DecodingSummary />}
      >
        <DecoderRow />
        <DecoderInUseRow />
        <Row label={t("video.lowLatency")} help={t("video.lowLatencyHelp")}>
          <OnOff
            on={s.settings.videoLowLatency}
            set={(v) => s.setSettings({ videoLowLatency: v })}
          />
        </Row>
        <ResetSection app={["videoDecoder", "videoLowLatency"]} />
      </Fold>
      <Fold
        id="storage"
        title={t("video.storage")}
        summary={[
          st.recordFormat.toUpperCase(),
          st.recordAutoDelete ? isolate(`${st.recordMaxGB} GB`) : null,
        ]
          .filter(Boolean)
          .join(" · ")}
      >
        <Row
          label={t("video.recordFormat")}
          help={t(`video.formatHelp.${s.settings.recordFormat}`)}
        >
          <div className="seg">
            {(["mp4", "mov", "mkv"] as const).map((f) => (
              <button
                key={f}
                data-on={s.settings.recordFormat === f}
                onClick={() => s.setSettings({ recordFormat: f })}
              >
                {f.toUpperCase()}
              </button>
            ))}
          </div>
        </Row>
        <Row label={t("video.autoDelete")} help={t("video.autoDeleteHelp")}>
          <OnOff
            on={s.settings.recordAutoDelete}
            set={(v) => s.setSettings({ recordAutoDelete: v })}
          />
        </Row>
        <Row label={t("video.maxStorage")}>
          {/* Commits on Enter or blur, so the box can be emptied and retyped. */}
          <NumField
            value={s.settings.recordMaxGB}
            digits={1}
            min={1}
            width="w-20"
            disabled={!s.settings.recordAutoDelete}
            onCommit={(v) => s.setSettings({ recordMaxGB: v })}
          />
          <span className="text-xs text-dim">GB</span>
        </Row>
        <ResetSection
          app={["recordFormat", "recordAutoDelete", "recordMaxGB"]}
        />
      </Fold>
      <GoLiveSection />
      <HudOutputSection />
    </div>
  );
}

function OnOff({ on, set }: { on: boolean; set: (v: boolean) => void }) {
  const { t } = useTranslation();
  return (
    <div className="seg">
      <button data-on={on} onClick={() => set(true)}>
        {t("common.on")}
      </button>
      <button data-on={!on} onClick={() => set(false)}>
        {t("common.off")}
      </button>
    </div>
  );
}

/** Decoder choice: only forced decoders this computer has are offered. */
function DecoderRow() {
  const { t } = useTranslation();
  const pref = useApp((s) => s.settings.videoDecoder);
  const setSettings = useApp((s) => s.setSettings);
  const [avail, setAvail] = useState<{
    hardware: boolean;
    software: boolean;
  } | null>(null);
  useEffect(() => {
    void decoderSupport().then(setAvail);
  }, []);
  const options = (["auto", "software", "hardware"] as const).filter(
    (o) => o === "auto" || o === pref || avail?.[o],
  );
  return (
    <Row
      label={t("video.decoderPriority")}
      help={t("video.decoderHelp", { gpu: hardwareDecoderName() })}
    >
      <select
        className="input w-48"
        value={pref}
        onChange={(e) =>
          setSettings({ videoDecoder: e.target.value as typeof pref })
        }
      >
        {options.map((o) => (
          <option key={o} value={o}>
            {o === "hardware"
              ? t("video.decoder.hardwareNamed", { gpu: hardwareDecoderName() })
              : t(`video.decoder.${o}`)}
          </option>
        ))}
      </select>
    </Row>
  );
}

/** Fold summary: the setting, and what the streams really use ("Automatic · Hardware"). */
function DecodingSummary() {
  const { t } = useTranslation();
  const pref = useApp((s) => s.settings.videoDecoder);
  const used = useApp((s) => s.videoDecoders);
  const kinds = [...new Set(Object.values(used).map((d) => d.hardware))];
  const now =
    kinds.length > 1
      ? t("video.inUseMixed")
      : kinds[0] === true
        ? t("video.stats.hardware")
        : kinds[0] === false
          ? t("video.stats.software")
          : null;
  return <>{[t(`video.decoder.${pref}`), now].filter(Boolean).join(" · ")}</>;
}

/** What each decoded stream really decodes with, and why when it isn't the
 *  obvious choice. Hidden while nothing is decoded here (MJPEG and capture
 *  devices are shown by the web engine without a decoder of ours). */
function DecoderInUseRow() {
  const { t } = useTranslation();
  const used = useApp((s) => s.videoDecoders);
  const entries = Object.entries(used);
  if (entries.length === 0) return null;
  return (
    <div
      className="px-3 py-1.5 border-b border-line/60"
      data-testid="decoder-in-use"
    >
      <div className="flex items-baseline gap-2">
        <span className="text-sm shrink-0">{t("video.inUse")}</span>
        {entries.length === 1 && (
          <DecoderInUseValue d={entries[0][1]} className="ms-auto text-end" />
        )}
      </div>
      {entries.length === 1 && <DecoderInUseWhy d={entries[0][1]} />}
      {entries.length > 1 &&
        entries.map(([url, d]) => (
          <div key={url} className="mt-1">
            <div className="flex items-baseline gap-2 min-w-0">
              <SourceName url={url} className="text-xs text-muted" />
              <DecoderInUseValue d={d} className="ms-auto text-end shrink-0" />
            </div>
            <DecoderInUseWhy d={d} />
          </div>
        ))}
    </div>
  );
}

function DecoderInUseValue({
  d,
  className = "",
}: {
  d: DecoderInUse;
  className?: string;
}) {
  const { t } = useTranslation();
  const odd = d.why === "hwErrors" || d.why === "forcedFailed";
  return (
    <span className={`text-xs ${odd ? "text-warn" : "text-fg"} ${className}`}>
      <span
        className={`inline-block h-1.5 w-1.5 rounded-full me-1.5 align-middle ${odd ? "bg-warn" : d.hardware ? "bg-ok" : "bg-dim"}`}
        aria-hidden
      />
      {decoderInUseLabel(d, t)}
    </span>
  );
}

function DecoderInUseWhy({ d }: { d: DecoderInUse }) {
  const { t } = useTranslation();
  const why = decoderInUseWhy(d, t);
  if (!why) return null;
  return (
    <div className="text-[10.5px] text-dim mt-0.5">
      {why}
      {d.error && <span className="num break-all">{` (${d.error})`}</span>}
    </div>
  );
}

/** Aspect ratio of one stream: from the stream, a preset, or a typed value. */
function AspectRow({ url }: { url: string }) {
  const { t } = useTranslation();
  const all = useApp((s) => s.settings.videoAspect);
  const cur = all[url];
  const [text, setText] = useState(cur ? String(+cur.toFixed(6)) : "");
  useEffect(() => setText(cur ? String(+cur.toFixed(6)) : ""), [cur]);
  const put = (r: number | null) => setAspect(url, r);
  const commit = () => {
    // "1.777777", "16:9" or "16/9".
    const m = /^\s*([\d.]+)\s*(?:[:/]\s*([\d.]+))?\s*$/.exec(text);
    const r = m ? (m[2] ? Number(m[1]) / Number(m[2]) : Number(m[1])) : NaN;
    if (Number.isFinite(r) && r >= 0.2 && r <= 5) put(r);
    else setText(cur ? String(+cur.toFixed(6)) : "");
  };
  if (!url) return null;
  return (
    <Row label={t("video.aspect")} help={t("video.aspectHelp")}>
      <div className="seg">
        <button data-on={!cur} onClick={() => put(null)}>
          {t("video.aspectAuto")}
        </button>
        {ASPECTS.map((a) => (
          <button
            key={a.id}
            data-on={!!cur && Math.abs(cur - a.r) < 0.001}
            onClick={() => put(a.r)}
          >
            {a.id}
          </button>
        ))}
      </div>
      <input
        className="input w-20 num text-end"
        value={text}
        placeholder={t("video.aspectCustom")}
        onChange={(e) => setText(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => e.key === "Enter" && commit()}
      />
    </Row>
  );
}

function CommitInput({
  value,
  onCommit,
  className,
  numeric,
}: {
  value: string;
  onCommit: (v: string) => void;
  className: string;
  numeric?: boolean;
}) {
  const [v, setV] = useState(value);
  useEffect(() => setV(value), [value]);
  return (
    <input
      className={className}
      value={v}
      inputMode={numeric ? "numeric" : undefined}
      onChange={(e) => setV(e.target.value)}
      onBlur={() => {
        if (v !== value) onCommit(v);
        // Show what is saved: a refused value (port 99999, an empty host) snaps
        // back, and an accepted one comes back through `value`.
        setV(value);
      }}
      onKeyDown={(e) =>
        e.key === "Enter" && (e.target as HTMLInputElement).blur()
      }
    />
  );
}

/** The airplanes.live API key, kept in the OS keychain. */
function AdsbKeyRow({ keyUrl }: { keyUrl: string }) {
  const { t } = useTranslation();
  const toast = useApp((s) => s.toast);
  const [hasKey, setHasKey] = useState(false);
  const [key, setKey] = useState("");
  useEffect(() => {
    if (inTauri) void core.adsbHasKey().then(setHasKey, () => {});
  }, []);
  const save = async (v: string) => {
    let where: "keychain" | "session";
    try {
      where = await core.adsbSetKey(v);
    } catch (e) {
      const { errorText } = await import("../lib/actions");
      toast("error", errorText(e));
      return;
    }
    setKey("");
    setHasKey(!!v.trim());
    toast(
      "ok",
      t(
        v.trim()
          ? where === "session"
            ? "adsbNet.keySession"
            : "adsbNet.keySaved"
          : "adsbNet.keyRemoved",
      ),
    );
    restartNet();
  };
  return (
    <Row
      label={t("adsbNet.key")}
      help={
        <>
          {hasKey ? t("adsbNet.keySet") : t("adsbNet.keyHelp")}{" "}
          <button
            className="underline decoration-dotted hover:text-fg"
            onClick={() => void openExternal(keyUrl)}
          >
            {t("adsbNet.plans")}
          </button>
        </>
      }
    >
      <input
        className="input num text-xs w-32"
        type="password"
        autoComplete="off"
        spellCheck={false}
        aria-label={t("adsbNet.key")}
        value={key}
        placeholder={hasKey ? "••••••••" : t("adsbNet.keyPlaceholder")}
        onChange={(e) => setKey(e.target.value)}
        onKeyDown={(e) => e.key === "Enter" && key.trim() && void save(key)}
      />
      <button
        className="btn h-7 px-2 text-xs"
        disabled={!key.trim()}
        onClick={() => void save(key)}
      >
        {t("adsbNet.save")}
      </button>
      {hasKey && (
        <button
          className="btn btn-ghost h-7 w-7 p-0 text-bad"
          title={t("adsbNet.removeKey")}
          aria-label={t("adsbNet.removeKey")}
          onClick={() => void save("")}
        >
          <X size={14} />
        </button>
      )}
    </Row>
  );
}

export function AdsbSettings() {
  const { t } = useTranslation();
  const st = useApp((s) => s.settings);
  const setSettings = useApp((s) => s.setSettings);
  const sbs = useApp((s) => s.sbs);
  const net = useApp((s) => s.net);
  const count = useApp((s) => s.trafficCount);
  const demo = useApp((s) => s.trafficDemo);
  const num = (v: string, min: number, max: number, fallback: number) => {
    const n = Math.round(Number(v));
    return Number.isFinite(n) && n >= min && n <= max ? n : fallback;
  };
  const src = st.adsbSource;
  const provider = isNetSource(src) ? NET_PROVIDERS[src] : null;
  // One status line for whichever source is picked.
  let state = "off";
  let status = "";
  let fallbackNote: string | null = null;
  if (src === "sbs") {
    state = sbs?.state ?? "connecting";
    status = t("adsb.sbs.off");
    if (sbs?.state === "connecting")
      status = t("adsb.sbs.connecting", { endpoint: sbs.endpoint });
    else if (sbs?.state === "connected")
      status = t("adsb.sbs.connected", {
        endpoint: sbs.endpoint,
        messages: sbs.messages.toLocaleString(locale()),
      });
    else if (sbs?.state === "error")
      status = t("adsb.sbs.error", { error: sbs.error, s: sbs.retry_s });
  } else if (provider) {
    const ns = netStatusText(t, net);
    state =
      ns.tone === "ok"
        ? "connected"
        : ns.tone === "wait"
          ? "connecting"
          : "error";
    status = ns.text;
    fallbackNote = ns.note;
  }
  // Credit whoever the data comes from now (the fallback when the picked one refused).
  const active = activeNetProvider(src, net);
  const shown = active ? NET_PROVIDERS[active] : null;
  const refusal = net?.fallback_from ?? (net?.state === "refused" ? net : null);
  const dot =
    state === "connected"
      ? "bg-ok"
      : state === "error"
        ? "bg-bad"
        : state === "connecting"
          ? "bg-warn"
          : "bg-line";
  return (
    <Fold
      id="adsb"
      title={t("adsb.title")}
      summary={
        src === "off"
          ? t("adsb.sources.off")
          : src === "sbs"
            ? t("adsb.sources.sbs")
            : (provider?.name ?? "")
      }
    >
      <Row label={t("adsb.show")} help={t("adsb.count", { count })}>
        <OnOff on={st.adsbShow} set={(v) => setSettings({ adsbShow: v })} />
      </Row>
      <div className="px-3 py-2 border-b border-line/60">
        <button
          className={`btn w-full ${demo ? "btn-primary" : ""}`}
          onClick={() => void toggleDemo()}
        >
          {t(demo ? "adsb.demo.stop" : "adsb.demo.show")}
        </button>
        <p className="text-[10.5px] text-dim mt-1">{t("adsb.demo.help")}</p>
      </div>
      <Row label={t("adsb.labels")}>
        <OnOff on={st.adsbLabels} set={(v) => setSettings({ adsbLabels: v })} />
      </Row>
      <Row label={t("adsb.sourceLabel")} help={t("adsb.sourceHelp")}>
        <select
          className="input h-7 w-44"
          value={src}
          onChange={(e) =>
            setSettings({ adsbSource: e.target.value as AdsbSource })
          }
        >
          <option value="off">{t("adsb.sources.off")}</option>
          <option value="sbs">{t("adsb.sources.sbs")}</option>
          {(Object.keys(NET_PROVIDERS) as NetProvider[]).map((k) => (
            <option key={k} value={k}>
              {t("adsb.sources.internet")} · {NET_PROVIDERS[k].name}
            </option>
          ))}
        </select>
      </Row>
      {src === "sbs" && (
        <>
          <Row label={t("adsb.host")} help={t("adsb.sbsHelp")}>
            <CommitInput
              className="input w-36 num"
              value={st.adsbHost}
              onCommit={(v) => v.trim() && setSettings({ adsbHost: v.trim() })}
            />
          </Row>
          <Row label={t("adsb.port")}>
            <CommitInput
              className="input w-20 num text-end"
              numeric
              value={String(st.adsbPort)}
              onCommit={(v) =>
                setSettings({ adsbPort: num(v, 1, 65535, st.adsbPort) })
              }
            />
          </Row>
        </>
      )}
      {provider && (
        <>
          <div className="mx-3 my-2 flex gap-2 rounded-md border border-warn/40 bg-warn/10 px-2.5 py-2 text-[11px] leading-snug">
            <TriangleAlert size={14} className="shrink-0 mt-px text-warn" />
            <span>
              <b className="font-semibold">{t("adsb.net.noticeTitle")}</b>{" "}
              {t("adsb.net.notice")}
            </span>
          </div>
          <Row label={t("adsb.net.radius")} help={t("adsb.net.radiusHelp")}>
            <CommitInput
              className="input w-16 num text-end"
              numeric
              value={String(st.adsbRadiusKm)}
              onCommit={(v) =>
                setSettings({ adsbRadiusKm: num(v, 2, 460, st.adsbRadiusKm) })
              }
            />
            <span className="text-xs text-dim">km</span>
          </Row>
        </>
      )}
      {src !== "off" && (
        <div className="flex items-center gap-2 px-3 py-1.5 border-b border-line/60 text-xs text-muted">
          <i className={`w-2 h-2 rounded-full shrink-0 ${dot}`} />
          <span
            className="truncate"
            title={refusal?.message ? `${status}\n${refusal.message}` : status}
          >
            {status}
          </span>
        </div>
      )}
      {provider && fallbackNote && (
        <div
          className="mx-3 my-2 flex gap-2 rounded-md border border-warn/40 bg-warn/10 px-2.5 py-2 text-[11px] leading-snug"
          data-testid="adsb-fallback"
        >
          <Info size={14} className="shrink-0 mt-px text-warn" />
          <span title={refusal?.message ?? undefined}>{fallbackNote}</span>
        </div>
      )}
      {src === "airplanesLive" && (
        <AdsbKeyRow keyUrl={NET_PROVIDERS.airplanesLive.keyUrl!} />
      )}
      {shown && (
        <p className="px-3 py-1.5 border-b border-line/60 text-[10.5px] text-dim">
          {t("adsb.net.dataFrom")}{" "}
          <button
            className="underline decoration-dotted hover:text-fg"
            onClick={() => void openExternal(shown.url)}
          >
            {shown.name}
          </button>
          {" · "}
          {t(
            shown.terms === "paid"
              ? "adsbNet.termsPaid"
              : `adsb.net.terms.${shown.terms}`,
          )}
        </p>
      )}
      <ResetSection
        app={[
          "adsbShow",
          "adsbLabels",
          "adsbSource",
          "adsbHost",
          "adsbPort",
          "adsbRadiusKm",
        ]}
      />
      <OgnSettings />
      <SectionTitle>{t("adsb.proximity")}</SectionTitle>
      <Row label={t("adsb.warnWithin")}>
        <CommitInput
          className="input w-16 num text-end"
          numeric
          value={String(st.adsbWarnDist)}
          onCommit={(v) =>
            setSettings({ adsbWarnDist: num(v, 50, 50_000, st.adsbWarnDist) })
          }
        />
        <span className="text-xs text-dim">m</span>
        <CommitInput
          className="input w-14 num text-end"
          numeric
          value={String(st.adsbWarnAlt)}
          onCommit={(v) =>
            setSettings({ adsbWarnAlt: num(v, 10, 10_000, st.adsbWarnAlt) })
          }
        />
        <span className="text-xs text-dim">{t("adsb.mVert")}</span>
      </Row>
      <Row label={t("adsb.advWithin")} help={t("adsb.proximityHelp")}>
        <CommitInput
          className="input w-16 num text-end"
          numeric
          value={String(st.adsbAdvDist)}
          onCommit={(v) =>
            setSettings({ adsbAdvDist: num(v, 50, 100_000, st.adsbAdvDist) })
          }
        />
        <span className="text-xs text-dim">m</span>
        <CommitInput
          className="input w-14 num text-end"
          numeric
          value={String(st.adsbAdvAlt)}
          onCommit={(v) =>
            setSettings({ adsbAdvAlt: num(v, 10, 10_000, st.adsbAdvAlt) })
          }
        />
        <span className="text-xs text-dim">{t("adsb.mVert")}</span>
      </Row>
      <ResetSection
        app={["adsbWarnDist", "adsbWarnAlt", "adsbAdvDist", "adsbAdvAlt"]}
      />
    </Fold>
  );
}

/** OGN (gliders, paragliders, FLARM/FANET) next to the ADS-B source: its own switch. */
function OgnSettings() {
  const { t } = useTranslation();
  const st = useApp((s) => s.settings);
  const setSettings = useApp((s) => s.setSettings);
  const ogn = useApp((s) => s.ogn);
  let status = t("adsb.ogn.connecting");
  if (!ogn || ogn.state === "noCentre") status = t("adsb.ogn.noCentre");
  else if (ogn.state === "connected")
    status = t("adsb.ogn.connected", {
      count: ogn.aircraft,
      messages: ogn.messages.toLocaleString(locale()),
    });
  else if (ogn.state === "error")
    status = t("adsb.ogn.error", { error: ogn.error, s: ogn.retry_s });
  const dot =
    ogn?.state === "connected"
      ? "bg-ok"
      : ogn?.state === "error"
        ? "bg-bad"
        : "bg-warn";
  return (
    <>
      <SectionTitle doc="ogn">{t("adsb.ogn.title")}</SectionTitle>
      <Row label={t("adsb.ogn.show")} help={t("adsb.ogn.help")}>
        <OnOff on={st.ognOn} set={(v) => setSettings({ ognOn: v })} />
      </Row>
      {st.ognOn && (
        <>
          <Row label={t("adsb.net.radius")} help={t("adsb.ogn.radiusHelp")}>
            <CommitInput
              className="input w-16 num text-end"
              numeric
              value={String(st.ognRadiusKm)}
              onCommit={(v) => {
                const n = Math.round(Number(v));
                if (Number.isFinite(n) && n >= 5 && n <= 300)
                  setSettings({ ognRadiusKm: n });
              }}
            />
            <span className="text-xs text-dim">km</span>
          </Row>
          <Row label={t("adsb.ogn.names")} help={t("adsb.ogn.namesHelp")}>
            <OnOff on={st.ognNames} set={(v) => setSettings({ ognNames: v })} />
          </Row>
          <div
            className="flex items-center gap-2 px-3 py-1.5 border-b border-line/60 text-xs text-muted"
            data-testid="ogn-status"
          >
            <i className={`w-2 h-2 rounded-full shrink-0 ${dot}`} />
            <span className="truncate" title={status}>
              {status}
            </span>
          </div>
          <p className="px-3 py-1.5 border-b border-line/60 text-[10.5px] text-dim">
            {t("adsb.net.dataFrom")}{" "}
            <button
              className="underline decoration-dotted hover:text-fg"
              onClick={() => void openExternal("https://www.glidernet.org/")}
            >
              Open Glider Network
            </button>
            {" · "}
            {t("adsb.ogn.terms")}
            {ogn && ogn.hidden > 0
              ? ` · ${t("adsb.ogn.hidden", { count: ogn.hidden })}`
              : ""}
          </p>
        </>
      )}
      <ResetSection app={["ognOn", "ognRadiusKm", "ognNames"]} />
    </>
  );
}

// ---------------------------------------------------------------- app

/** Colour themes from plugins that run now; only shown when there is one. */
function PluginThemeRow() {
  const { t } = useTranslation();
  const st = usePlugins((s) => s.state);
  const key = useApp((s) => s.settings.pluginTheme);
  const themes = runningThemes(st);
  if (!themes.length) return null;
  const on = themes.some((x) => x.key === key) ? key! : "";
  return (
    // data-reveal: a plugin theme's Open link scrolls here.
    <div data-reveal="plugin-theme">
      <Row label={t("plugins.content.pluginTheme")}>
        <select
          className="input h-7 w-44"
          value={on}
          data-testid="plugin-theme"
          onChange={(e) => {
            const x = themes.find((y) => y.key === e.target.value);
            if (x) applyPluginTheme(x.m, x.t);
            else useApp.getState().setSettings({ pluginTheme: null });
          }}
        >
          <option value="">{t("plugins.content.noPluginTheme")}</option>
          {themes.map((x) => (
            <option key={x.key} value={x.key}>
              {contentName(x.m, x.t)} · {pluginName(x.m)}
            </option>
          ))}
        </select>
      </Row>
    </div>
  );
}

function AppDrawer() {
  const { t } = useTranslation();
  const s = useApp();
  return (
    <div>
      <SectionTitle doc="appearance">{t("app.appearance")}</SectionTitle>
      <Row label={t("app.theme")}>
        <div className="seg">
          {(["dark", "light"] as const).map((m) => (
            <button
              key={m}
              data-on={s.settings.theme === m}
              onClick={() => s.setSettings({ theme: m, pluginTheme: null })}
            >
              {t(`app.themes.${m}`)}
            </button>
          ))}
        </div>
      </Row>
      <PluginThemeRow />
      <ScaleRow />
      <Row label={t("app.language")}>
        <LanguagePicker />
      </Row>
      <Row label={t("start.title")} help={t("start.help")}>
        <div className="seg">
          {[true, false].map((on) => (
            <button
              key={String(on)}
              data-on={s.settings.startScreen === on}
              onClick={() => s.setSettings({ startScreen: on })}
            >
              {t(on ? "common.on" : "common.off")}
            </button>
          ))}
        </div>
      </Row>
      <ResetSection
        app={["theme", "startScreen"]}
        also={{ pluginTheme: null }}
        prefs={useUiScale}
      />
      <UnitsSection />
      <AiLink />
      <PluginsSection />
      <UpdatesSection />
      <FileTypesSection />
      <SectionTitle>{t("app.about")}</SectionTitle>
      <div className="px-3 pb-1.5 flex items-center gap-2">
        <LogoMark size={22} />
        <Wordmark full className="text-sm" />
      </div>
      <p className="px-3 text-xs text-muted leading-relaxed">
        {s.version
          ? `${s.version.version}${s.version.git ? ` (${s.version.git})` : ""}`
          : ""}
        <br />
        {t("app.license")}
        <br />
        {branding.company}
      </p>
    </div>
  );
}
