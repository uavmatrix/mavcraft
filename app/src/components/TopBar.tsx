import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { SharingChip } from "./ShareDrawer";
import { LiveChip } from "./GoLive";
import { changeMode } from "../lib/armFirst";
import { batteryLevel, useAlerts } from "../lib/alerts";
import { useTranslation } from "react-i18next";
import { isIOS, isMobile, isPhone as phone } from "../lib/platform";
import { BatteryMedium, BatteryWarning, ChevronDown, Command, Download, Eye, FlaskConical, House, MessageSquare, Play, Plug, Satellite, Square, Unplug, Upload, type LucideIcon } from "lucide-react";
import { startSimBridge, stopSim, useSim } from "../lib/sitl";
import { run } from "../lib/actions";
import { useApp } from "../lib/store";
import { setRecording } from "../lib/video";
import { startDemoMode, stopDemoMode } from "../lib/demo";
import { joy, joyTakeOver, joyWaitText, sticksIgnored, useJoy } from "../lib/joystick";
import { paramValue } from "../lib/paramNames";
import { SlideToConfirm } from "./SlideToConfirm";
import { openSetup } from "../views/SetupView";
import { activeVehicleColor, useFleet, useFleetShown, useVehicleLink, vehicleColor, vehicleMetaOf, vehicleName } from "../lib/fleet";
import { TerrainChip } from "./TerrainChip";
import { TransponderChip } from "./TransponderChip";
import { SetupChip, useIdentifyVehicle } from "../views/setup/Wizard";
import { useFinishBattPresets } from "../lib/batteryPreset";
import { ArmChecksChip } from "./AutopilotChecks";
import { AgentChip } from "./AgentChip";
import { RemoteIdChip } from "./RemoteIdChip";
import { useRtkStatus, useRtkSummary } from "./RtkSection";
import { rtkChip } from "../lib/rtk";
import { Wordmark } from "./Wordmark";
import { View3DBar } from "./View3DBar";
import { formatBytes, totalBytes, useHighLatency } from "../lib/highLatency";
import { useNet } from "../lib/offline";
import { useMissionCache } from "../lib/missionCache";
import { droneBrand, isUavlink, linkSummary, uavlinkId, useUavLinkFor, watchUavlinks } from "../lib/uavlink";
import { firmwareKey } from "../lib/acfly";
import { showsModeChip, useFlight } from "../lib/flight";
import type { FlightPhase } from "../lib/core";
import { nextSqueeze, SQUEEZE_MAX } from "../lib/topBarSqueeze";
import { modeLabelOf } from "../lib/modeLabel";
import { linkName } from "../lib/linkNames";
import { startPossible, useStart, useStartShown } from "../lib/startScreen";
import { useLogs } from "../lib/logs";
import { arrow, isolate } from "../lib/bidi";
import { goView } from "../lib/calCancel";
import { useUnreadMessages } from "./Messages";

function Chip({
  tone = "ok",
  children,
  title,
  onClick,
  shrink,
  stale,
}: {
  tone?: "ok" | "warn" | "bad" | "off";
  children: React.ReactNode;
  title?: string;
  onClick?: () => void;
  shrink?: boolean;
  /** A last known value from a vehicle no longer heard: grey dot, dimmed. */
  stale?: boolean;
}) {
  const dot = { ok: "bg-ok", warn: "bg-warn", bad: "bg-bad", off: "bg-dim" }[stale ? "off" : tone];
  // Chips keep their size; a `shrink` chip (long text such as a link address) gives way first and ends in "…".
  const cls = `inline-flex items-center gap-1.5 h-[22px] px-2 rounded-[5px] bg-raised text-xs whitespace-nowrap num ${shrink ? "min-w-0 max-w-[320px]" : "shrink-0"} ${stale ? "opacity-60" : ""}`;
  const inner = (
    <>
      <i className={`shrink-0 w-1.5 h-1.5 rounded-full ${dot}`} />
      {shrink ? <span className="min-w-0 truncate">{children}</span> : children}
    </>
  );
  // A clickable chip is a real button: keyboard focus, Enter/Space and a hover state come with it.
  if (onClick) {
    return (
      <button type="button" title={title} onClick={onClick} className={`${cls} cursor-pointer hover:bg-line hover:text-fg focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-primary`}>
        {inner}
      </button>
    );
  }
  return (
    <span title={title} className={cls}>
      {inner}
    </span>
  );
}

/** Link state as a text colour, for the phone's plug button (it has no link chip). */
const TONE_TEXT: Record<string, string> = { ok: "text-ok", warn: "text-warn", bad: "text-bad", off: "text-muted" };

export function TopBar() {
  const { t } = useTranslation();
  const s = useApp();
  useIdentifyVehicle();
  useFinishBattPresets();
  const start = useStartShown();
  const tel = s.t;
  const fixNames = t("gps.fix", { returnObjects: true }) as string[];
  const vehicle = s.connected && s.vehicleSeen && tel;
  // The vehicle isn't heard: GPS and battery are its last known values, not live ones.
  const stale = s.vehicleLost || s.telemetryStale;
  const lastKnown = stale ? ` · ${t("top.lastKnown")}` : "";
  const alerts = useAlerts();
  const batLevel = tel ? batteryLevel(tel, alerts) : "ok";
  const batTone = !tel || (tel.battery_remaining < 0 && tel.battery_voltage < 0.5) ? "off" : batLevel === "crit" ? "bad" : batLevel === "warn" ? "warn" : "ok";
  const fleetShown = useFleetShown();
  // A name or colour from the vehicle's "Name and colour" dialog shows with one vehicle too.
  const allMeta = useApp((st) => st.settings.vehicleMeta);
  const meta = tel ? vehicleMetaOf(tel.sysid, allMeta) : undefined;
  // A transponder driver is set up (ADSB_TYPE > 0): the squawk chip shows.
  const hasXpdr = useApp((st) => (st.params.ADSB_TYPE?.value ?? 0) > 0);
  useFleet((f) => f.vehicles.length); // re-render names when the fleet changes
  const links = useFleet((f) => f.links);
  const onUavlink = s.connected && (isUavlink(s.linkUrl) || links.some(isUavlink));
  useEffect(() => watchUavlinks(onUavlink), [onUavlink]);
  // With several links open, the chip names the one the shown vehicle is heard on,
  // not the first one opened (which may be an idle UDP port), by the name the user gave it.
  const linkUrl = useVehicleLink();
  const uav = useUavLinkFor(s.connected && isUavlink(linkUrl) ? uavlinkId(linkUrl) : null);
  const uavSum = s.connected && isUavlink(linkUrl) ? linkSummary(uav) : null;
  const linkText = uavSum ? t("uavlink.chip", { brand: droneBrand(isUavlink(linkUrl) ? uavlinkId(linkUrl) : null), state: uavSum.text }) : (linkUrl && linkName(linkUrl)) || linkUrl;
  // A retry on another link (say the primary one) says nothing about the link this chip names.
  const reconnecting = s.reconnecting && s.reconnecting.url === linkUrl ? s.reconnecting : null;
  // No vehicle heard yet is waiting, not a fault: red is for one that was lost.
  const linkTone = !s.connected ? "off" : uavSum && !s.vehicleSeen ? uavSum.tone : reconnecting || !s.vehicleSeen ? "warn" : s.vehicleLost || s.telemetryStale ? "bad" : tel && tel.link_loss_pct > 10 ? "warn" : "ok";
  const { ref: head, level: squeeze } = useSqueeze();
  return (
    <header
      ref={head}
      data-squeeze-level={squeeze || undefined}
      data-demo={s.demo || undefined}
      className={`h-[38px] flex items-center gap-2 px-2.5 ps-[62px] border-b min-w-0 relative z-20 ${s.demo ? "bg-[color-mix(in_oklch,var(--warn)_12%,var(--panel))] border-warn/50" : "bg-panel border-line"}`}
    >
      {s.demo && !isMobile && <i className="absolute start-0 end-0 top-0 h-[2px] bg-warn pointer-events-none" />}
      {!phone && (
        // The rail's logo stays when a narrow bar drops the name (see useSqueeze).
        <span className="contents" data-squeeze="1">
          <Wordmark className="text-[15px] shrink-0" />
        </span>
      )}
      <span
        hidden={phone || isIOS}
        data-squeeze="4"
        className="shrink-0 border border-primary/70 text-primary rounded-[4px] px-1.5 text-[9.5px] leading-[15px] font-semibold uppercase tracking-[0.12em]"
        title={t("top.alphaBadgeTitle")}
      >
        {t("top.alphaBadge")}
      </span>
      {/* On a phone a chip too many is cut off here, sideways only (the menus under the bar must show), so that
          Messages and Connections after it stay in reach. */}
      <div className={phone ? "flex-1 min-w-0 h-full flex items-center gap-2 overflow-x-clip" : "contents"}>
        <i className="shrink-0 w-px h-4 bg-line mx-1" />
        {vehicle ? (
          <>
            <span
              className="shrink-0 whitespace-nowrap font-semibold text-sm inline-flex items-center gap-1.5"
              title={`${fleetShown || meta?.name ? vehicleName(tel.sysid) : t(`vehicleClass.${tel.class ?? "other"}`)} · ${t(`firmware.${firmwareKey(tel.firmware, tel.flavor)}`)} · ${t("top.sysid", { id: tel.sysid })}`}
            >
              {(fleetShown || meta) && <i className="shrink-0 w-2.5 h-2.5 rounded-full" style={{ background: fleetShown ? vehicleColor(tel.sysid) : activeVehicleColor(tel.sysid) }} />}
              {/* One line; a long name ends in "…" rather than pushing the buttons off screen. */}
              <span className="max-w-[160px] truncate">
                {fleetShown || meta?.name ? vehicleName(tel.sysid) : t(`vehicleClass.${tel.class ?? "other"}`)}
              </span>
              {/* Firmware and id only on wide windows; the tooltip always has them. */}
              <small className="hidden 2xl:inline text-muted font-normal ms-1.5" hidden={phone}>
                {t(`firmware.${firmwareKey(tel.firmware, tel.flavor)}`)} · {t("top.sysid", { id: tel.sysid })}
              </small>
            </span>
            {/* Arm state opens the Vehicle drawer (slide to arm, takeoff, RTL, land). */}
            {tel.armed ? (
              <button className="shrink-0 whitespace-nowrap bg-bad text-white font-bold px-2 py-0.5 rounded-[5px] tracking-wide text-[11px] hover:brightness-110" title={t("top.vehicleActions")} onClick={() => s.openDrawer("vehicle")}>
                {t("hud.armed")}
              </button>
            ) : (
              <button className="shrink-0 whitespace-nowrap border border-line text-muted font-semibold px-2 py-0.5 rounded-[5px] text-[11px] hover:text-fg hover:bg-raised" title={t("top.vehicleActions")} onClick={() => s.openDrawer("vehicle")}>
                {t("hud.disarmed")}
              </button>
            )}
            {showsModeChip(tel.mav_type, tel.mode, s.modes.length) ? <ModePicker mode={tel.mode} /> : <FlightPhaseChip sysid={tel.sysid} />}
            {!isMobile && <Chip stale={stale} tone={tel.gps_fix >= 3 ? "ok" : "warn"} title={`${t("top.gps")} ${fixNames[tel.gps_fix] ?? tel.gps_fix} · ${tel.gps_sats}${lastKnown}`}>
              {t("top.gps")} <span data-squeeze="3">{fixNames[tel.gps_fix] ?? tel.gps_fix} ·</span> {tel.gps_sats}
            </Chip>}
            {isMobile && (
              <>
                <IconValue icon={Satellite} tone={tel.gps_fix >= 3 ? "ok" : "warn"} stale={stale} title={`${t("top.gps")} ${fixNames[tel.gps_fix] ?? tel.gps_fix} · ${tel.gps_sats}${lastKnown}`}>
                  {tel.gps_sats}
                </IconValue>
                <IconValue icon={batTone === "bad" ? BatteryWarning : BatteryMedium} tone={batTone} stale={stale} title={`${tel.battery_voltage.toFixed(1)} V${lastKnown}`}>
                  {tel.battery_remaining >= 0 ? isolate(`${tel.battery_remaining}%`) : isolate(`${tel.battery_voltage.toFixed(1)} V`)}
                </IconValue>
              </>
            )}
            {!isMobile && <Chip stale={stale} tone={batTone} title={`${tel.battery_voltage.toFixed(1)} V${tel.battery_remaining >= 0 ? ` · ${isolate(`${tel.battery_remaining}%`)}` : ""}${lastKnown}`}>
              {tel.battery_remaining >= 0 ? (
                <>
                  <span data-squeeze="3">{isolate(`${tel.battery_voltage.toFixed(1)} V`)} · </span>
                  {tel.battery_remaining}%
                </>
              ) : (
                isolate(`${tel.battery_voltage.toFixed(1)} V`)
              )}
            </Chip>}
            {!phone && <SetupChip />}
            <ArmChecksChip />
          </>
        ) : (
          <span className="text-muted text-sm">{s.searching ? t("link.searching") : s.connected ? t("top.waitingVehicle") : t("top.notConnected")}</span>
        )}
        {!phone && <StartButton />}
        {s.settings.viewOnly && (
          <span className="shrink-0 inline-flex items-center gap-1 rounded-[5px] border border-warn/60 bg-warn/15 px-2 py-0.5 text-[11px] font-semibold text-warn" title={t("viewOnly.badgeHelp")} data-view-only-badge>
            <Eye size={12} />
            {t("viewOnly.badge")}
          </span>
        )}
        <span className="flex-1" />
        {/* The Fly or Plan map's 2D/3D chip, glued into the bar. Phones show the 2D map only. While the
            Fly map is in its own window, that window has the chip: here it would steer a map not shown. */}
        {!phone && !start && ((s.view === "fly" && !s.mapDetached) || s.view === "plan") && (
          <View3DBar key={s.view} editable={s.view === "plan"} />
        )}
        {/* A phone keeps only what flying needs; the rest is in the drawers. */}
        {!phone && (
          <span className="contents" data-squeeze="2">
            {vehicle && tel.firmware === "ardupilot" && <TerrainChip />}
            {vehicle && tel.firmware === "ardupilot" && hasXpdr && <TransponderChip />}
            {/* Hides itself unless the vehicle has Remote ID. */}
            {vehicle && (tel.firmware === "ardupilot" || tel.firmware === "px4") && <RemoteIdChip />}
            <NetChip />
          </span>
        )}
        {vehicle && tel.high_latency && <SatChip />}
        <AgentChip />
        {!phone && (
          <>
            <RtkChip />
            <JoyChip />
            <RecChip />
          </>
        )}
        {phone && (s.paramProgress ?? s.missionProgress) && <PhoneProgress />}
        {!phone && s.paramProgress && (
          <Chip tone="warn">
            {t("params.loading", { received: s.paramProgress.received, total: s.paramProgress.total || "?" })}
          </Chip>
        )}
        {!phone && s.missionProgress && (
          <Chip tone="warn">
            {t(`plan.progress.${s.missionProgress.op}`, { done: s.missionProgress.done, total: s.missionProgress.total })}
          </Chip>
        )}
        {/* Also in demo mode: what is streamed there reaches viewers too. */}
        <LiveChip />
        {s.demo ? (
          <DemoBadge />
        ) : (
          <>
            {!(s.connected && s.vehicleSeen) && !s.searching && !isMobile && <SimButton />}
            {!(s.connected && s.vehicleSeen) && !s.searching && <DemoButton />}
            <SimBadge />
            <SharingChip />
            {/* data-drawer-tabs: the chip toggles Connections instead of closing it and reopening it. */}
            <span data-drawer-tabs className="contents" hidden={phone}>
              <Chip shrink tone={linkTone} title={s.connected ? linkUrl ?? t("link.title") : t("link.title")} onClick={() => s.openDrawer("link")}>
                {s.connected ? (reconnecting ? t("link.reconnectingChip", { n: reconnecting.attempt }) : s.telemetryStale && s.vehicleSeen ? t("link.noTelemetry") : linkText) : t("link.offline")}
                {/* No rate while nothing is heard: the last one would look live. */}
                {s.connected && tel && !stale && !reconnecting ? <span data-squeeze="1">{` · ${tel.link_msgs_per_s.toFixed(0)}/s`}</span> : null}
              </Chip>
            </span>
          </>
        )}
      </div>
      {isMobile && <MessagesButton />}
      <button
        data-drawer-tabs
        data-touch
        className={`btn btn-ghost shrink-0 h-[24px] px-1.5 ${phone ? TONE_TEXT[linkTone] : ""}`}
        title={t("link.title")}
        onClick={() => s.openDrawer("link")}
      >
        {s.connected ? <Plug size={14} /> : <Unplug size={14} />}
      </button>
      <button hidden={isMobile} className="btn shrink-0 h-[24px] px-2 text-muted" onClick={() => s.set({ paletteOpen: true })} title={t("palette.title")}>
        <span dir="ltr" className="inline-flex items-center gap-1.5">
          <Command size={12} /> <span className="text-xs">K</span>
        </span>
      </button>
    </header>
  );
}

/** Phones and tablets: a value of the vehicle as an icon and a number; its tooltip has the words. */
function IconValue({ icon: Icon, tone, stale, title, children }: { icon: LucideIcon; tone: string; stale?: boolean; title: string; children: React.ReactNode }) {
  return (
    <span title={title} aria-label={title} className={`shrink-0 inline-flex items-center gap-1 text-[13px] font-medium num ${stale ? "opacity-60" : ""}`}>
      <Icon size={16} strokeWidth={1.9} className={TONE_TEXT[stale ? "off" : tone]} />
      {children}
    </span>
  );
}

/** A phone's bar has no room for "Loading parameters 123 / 900": how far along, with the words in the tooltip. */
function PhoneProgress() {
  const { t } = useTranslation();
  const params = useApp((s) => s.paramProgress);
  const mission = useApp((s) => s.missionProgress);
  const [done, total] = params ? [params.received, params.total] : [mission?.done ?? 0, mission?.total ?? 0];
  const title = params ? t("params.loading", { received: done, total: total || "?" }) : mission ? t(`plan.progress.${mission.op}`, { done, total }) : "";
  return (
    <IconValue icon={mission && !params && mission.op === "upload" ? Upload : Download} tone="warn" title={title}>
      {total ? isolate(`${Math.min(100, Math.floor((done / total) * 100))}%`) : "…"}
    </IconValue>
  );
}

/** Phones and tablets have no message strip: this opens the panel, with how many warnings are unread. */
function MessagesButton() {
  const { t } = useTranslation();
  const open = useApp((s) => s.settings.logOpen && s.view === "fly");
  const setSettings = useApp((s) => s.setSettings);
  const { count, critical } = useUnreadMessages();
  const label = count ? t("messages.unread", { count }) : t("messages.expand");
  return (
    <button
      data-messages-button
      data-touch
      className={`btn btn-ghost relative shrink-0 h-[24px] px-1.5 ${open ? "text-primary" : "text-muted"}`}
      title={label}
      aria-label={label}
      aria-expanded={open}
      onClick={() => {
        setSettings({ logOpen: !open });
        if (!open) void goView("fly");
      }}
    >
      <MessageSquare size={16} />
      {count > 0 && <i className={`absolute top-0 end-0 min-w-[15px] h-[15px] px-[3px] rounded-full text-[9.5px] leading-[15px] font-bold not-italic text-center num ${critical ? "bg-bad text-white" : "bg-warn text-black"}`}>{count > 99 ? "99+" : count}</i>}
    </button>
  );
}

/** The Start screen was left for the Fly view, and still no drone: the way back. */
function StartButton() {
  const { t } = useTranslation();
  const left = useStart((s) => s.left);
  const replaying = useLogs((s) => !!s.replay);
  const show = useApp((s) => startPossible(s, replaying));
  if (!left || !show) return null;
  return (
    <button className="btn btn-ghost shrink-0 h-[24px] px-2 gap-1.5 text-xs text-muted" title={t("start.open")} onClick={() => useStart.setState({ left: false })} data-testid="start-back">
      <House size={13} /> {t("start.title")}
    </button>
  );
}

/** The top bar's squeeze level (lib/topBarSqueeze.ts), measured before paint. */
function useSqueeze() {
  const ref = useRef<HTMLElement>(null);
  const [level, setLevel] = useState(0);
  // Bumped when the bar gets narrower, so it is measured again without waiting for other news.
  const [, remeasure] = useState(0);
  // Before paint, so a step never shows: the chips are measured as they are now.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || phone || level >= SQUEEZE_MAX) return;
    const next = nextSqueeze(level, el.scrollWidth > el.clientWidth + 1);
    if (next !== level) setLevel(next);
  });
  useEffect(() => {
    const el = ref.current;
    if (!el || phone) return;
    let w = el.clientWidth;
    // The bar's own width follows the window, not its chips, so this can't loop.
    const ro = new ResizeObserver(() => {
      const now = el.clientWidth;
      if (now > w + 1) setLevel(0);
      else if (now < w - 1) remeasure((n) => n + 1);
      w = now;
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return { ref, level };
}

/** Offered while no vehicle is connected: opens the Simulator drawer (ArduPilot SITL). */
function SimButton() {
  const { t } = useTranslation();
  const running = useSim((x) => x.running.length);
  if (running) return null;
  return (
    <button
      data-drawer-tabs
      className="shrink-0 inline-flex items-center gap-1 h-[22px] px-2 rounded-[5px] border border-primary/60 text-primary text-xs font-semibold hover:bg-primary/15"
      title={t("sim.buttonHelp")}
      onClick={() => useApp.getState().openDrawer("sim")}
      data-testid="sim-button"
    >
      <FlaskConical size={11} />
      {t("sim.button")}
    </button>
  );
}

/** While simulators run: says the vehicles are simulated; opens the Simulator drawer, or stops them all. */
function SimBadge() {
  const { t } = useTranslation();
  const n = useSim((x) => x.running.length);
  useEffect(() => void startSimBridge(), []);
  if (!n) return null;
  return (
    <span data-drawer-tabs className="shrink-0 inline-flex items-center h-[22px] rounded-[5px] bg-primary text-primary-fg text-xs font-bold overflow-hidden" title={t("sim.badgeHelp")}>
      <button className="px-2 tracking-wider h-full hover:bg-black/10" onClick={() => useApp.getState().openDrawer("sim")}>
        {t("sim.badge", { count: n })}
      </button>
      <button className="h-full px-1.5 inline-flex items-center gap-1 bg-black/15 hover:bg-black/30 font-semibold" title={t("sim.stopAll")} onClick={() => void stopSim()}>
        <Square size={9} fill="currentColor" />
        {t("demo.stopShort")}
      </button>
    </span>
  );
}

/** Offered while no vehicle is connected: one click starts the simulated demo. */
function DemoButton() {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  return (
    <button
      className="shrink-0 inline-flex items-center gap-1 h-[22px] px-2 rounded-[5px] border border-warn/60 text-warn text-xs font-semibold hover:bg-warn/15 disabled:opacity-60"
      title={t("demo.buttonHelp")}
      disabled={busy}
      onClick={async () => {
        setBusy(true);
        await startDemoMode();
        setBusy(false);
      }}
    >
      <Play size={11} fill="currentColor" />
      {t("demo.button")}
    </button>
  );
}

/** The active vehicle is heard only over its satellite link: how old the last update is, and the bytes so far. */
function SatChip() {
  const { t } = useTranslation();
  const s = useApp();
  const links = useHighLatency((h) => h.links);
  const age = Math.round((s.t?.heartbeat_age_ms ?? 0) / 1000);
  const bytes = links.reduce((n, l) => n + totalBytes(l), 0);
  return (
    <span data-sat-chip>
      <Chip tone={s.telemetryStale ? "bad" : "warn"} title={t("highLatency.chipHint", { bytes: formatBytes(bytes) })} onClick={() => s.openDrawer("link")}>
        {t("highLatency.chip", { s: age })}
        {bytes > 0 && <span className="text-muted">· {formatBytes(bytes)}</span>}
      </Chip>
    </span>
  );
}

/** Shown only without internet: the map now shows only stored tiles. */
function NetChip() {
  const { t } = useTranslation();
  const online = useNet((n) => n.online);
  const cache = useMissionCache();
  if (online) return null;
  const tone = cache.level === "partial" ? "bad" : "warn";
  const title = [t("map.offline.noInternetHelp"), cache.level !== "none" ? t(`map.offline.missionLevel.${cache.level}`) : ""].filter(Boolean).join("\n");
  return (
    <Chip tone={tone} title={title} onClick={() => useApp.getState().openDrawer("map")}>
      {t("map.offline.noInternet")}
    </Chip>
  );
}

/** Shows while RTK corrections run, so pilots see them in flight: the active
 *  vehicle's fix and the rate. Opens Setup > RTK corrections. */
function RtkChip() {
  const { t } = useTranslation();
  const status = useRtkStatus();
  const summary = useRtkSummary();
  const fixType = useApp((s) => (s.connected && s.vehicleSeen && s.t ? s.t.gps_fix : null));
  const c = rtkChip(status, fixType);
  if (!c) return null;
  const text =
    c.kind === "fix"
      ? `${t(`rtk.chip.fix.${c.fix}`)} · ${c.rate}`
      : c.kind === "rate"
        ? c.rate
        : c.kind === "stale"
          ? t("rtk.chip.stale", { s: c.staleS })
          : t(`rtk.chip.${c.kind}`);
  return (
    <Chip tone={c.tone} title={`${t("rtk.title")}: ${summary}\n${t("rtk.chip.title")}`} onClick={() => openSetup("rtk")}>
      <b className="font-semibold">{t("rtk.chip.label")}</b> {text}
    </Chip>
  );
}

/**
 * Shows while the joystick is on (or just stopped on its own), with the
 * vehicle it drives. Waiting before driving a newly active vehicle, it turns
 * amber and opens a small panel that says why (slide to take an armed vehicle
 * over); otherwise it opens the Joystick page.
 */
function JoyChip() {
  const { t } = useTranslation();
  const st = useJoy((s) => s.status);
  const fleetShown = useFleetShown();
  const profile = useApp((s) => s.profile);
  const mode = useApp((s) => s.t?.mode);
  const stickMixing = useApp((s) => paramValue(s.params, "STICK_MIXING", "ardupilot"));
  const active = useFleet((s) => s.vehicles.find((v) => v.active)?.sysid ?? null);
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const waiting = st?.enabled ? st.waiting : null;
  // Sending, but the vehicle's mode flies it by itself: say so, or the
  // joystick looks broken (the overrides arrive and are ignored). Not while
  // input is paused (no focus): that has its own explanation.
  const ignored =
    st?.enabled && !waiting && !st.focus_paused && st.vehicle != null && (active == null || active === st.vehicle) ? sticksIgnored(profile, mode, stickMixing) : null;
  const panel = !!waiting || !!ignored;
  useEffect(() => {
    if (!panel) setOpen(false);
  }, [panel]);
  useEffect(() => {
    if (!open) return;
    const away = (e: PointerEvent) => {
      if (!box.current?.contains(e.target as Node)) setOpen(false);
    };
    window.addEventListener("pointerdown", away);
    return () => window.removeEventListener("pointerdown", away);
  }, [open]);
  if (!st) return null;
  const lost = !st.enabled && st.stopped && !["user", "shutdown"].includes(st.stopped);
  if (!st.enabled && !lost) return null;
  // Named whenever there is more than one vehicle to drive.
  const name = st.enabled && st.vehicle && fleetShown ? vehicleName(st.vehicle) : null;
  const why = waiting ? joyWaitText(waiting, st.vehicle) : "";
  const modeName = ignored ? modeLabelOf(ignored.mode) : "";
  const ignoredText = ignored
    ? `${t(ignored.nudge ? "joystick.ignored.nudge" : "joystick.ignored.text", { mode: modeName })} ${
        ignored.use.length
          ? t("joystick.ignored.useModes", { modes: ignored.use.map((m) => modeLabelOf(m)).join(", ") })
          : t("joystick.ignored.useManual")
      }`
    : "";
  const warn = !!waiting || st.focus_paused || !!ignored;
  const cls = lost ? "bg-bad/15 text-bad" : warn ? "bg-warn/20 text-warn" : "bg-primary text-primary-fg";
  const title = lost
    ? t(`joystick.stopped.${st.stopped}`)
    : waiting
      ? t("joystick.chipWaiting", { why })
      : st.focus_paused
        ? t("joystick.chipPaused")
        : ignored
          ? ignoredText
          : name
          ? t("joystick.chipTitleVehicle", { name })
          : t("joystick.chipTitle");
  return (
    // One line, or the bar can't tell that it is full (useSqueeze). Still too long when all else is hidden: ends in "…", after the link's address.
    <div ref={box} className="relative shrink-0 [[data-squeeze-level='3']_&]:shrink-[0.0001] [[data-squeeze-level='3']_&]:min-w-0 [[data-squeeze-level='4']_&]:shrink-[0.0001] [[data-squeeze-level='4']_&]:min-w-0 [[data-squeeze-level='5']_&]:shrink-[0.0001] [[data-squeeze-level='5']_&]:min-w-0">
      <button
        className={`max-w-full inline-flex items-center gap-1.5 h-[22px] px-2 rounded-[5px] text-xs font-semibold num whitespace-nowrap hover:brightness-110 ${cls}`}
        title={title}
        onClick={() => {
          if (panel) return setOpen((o) => !o);
          // Seen: the red chip has done its job.
          if (lost) useJoy.setState({ status: { ...st, stopped: null } });
          openSetup("joystick");
        }}
      >
        <i className={`shrink-0 w-1.5 h-1.5 rounded-full ${lost ? "bg-bad" : warn ? "bg-warn" : "bg-primary-fg animate-pulse"}`} />
        <span className="min-w-0 truncate">
          {t("joystick.chip")}
          {lost && ` · ${t("joystick.chipStopped")}`}
        </span>
        {!lost && name ? <span className="min-w-0 font-normal max-w-[140px] truncate">{arrow()} {name}</span> : null}
        {waiting && <span className="min-w-0 truncate font-normal">· {t("joystick.chipWaitShort")}</span>}
        {ignored && <span className="min-w-0 truncate font-normal">· {t(ignored.nudge ? "joystick.ignored.shortNudge" : "joystick.ignored.short", { mode: modeName })}</span>}
      </button>
      {open && ignored && (
        <div className="absolute end-0 top-full mt-1.5 w-[300px] panel p-2.5 shadow-[0_12px_32px_rgba(0,0,0,.5)] z-50 text-start">
          <p className="text-[12px] text-fg mb-2">{ignoredText}</p>
          {ignored.use.length > 0 && (
            <div className="flex flex-wrap gap-1.5 mb-1">
              {ignored.use.map((m) => (
                <button
                  key={m}
                  className="btn h-7 px-2 text-xs"
                  onClick={() => {
                    setOpen(false);
                    void changeMode(m);
                  }}
                >
                  {t("joystick.ignored.switchTo", { mode: modeLabelOf(m) })}
                </button>
              ))}
            </div>
          )}
          <div className="flex justify-between mt-2">
            <button className="btn btn-ghost h-7 px-2 text-xs" onClick={() => openSetup("joystick")}>
              {t("joystick.openPage")}
            </button>
            <button className="btn btn-danger h-7 px-2 text-xs" onClick={() => void run(joy.disable())}>
              {t("joystick.disable")}
            </button>
          </div>
        </div>
      )}
      {open && waiting && st.vehicle && (
        <div className="absolute end-0 top-full mt-1.5 w-[300px] panel p-2.5 shadow-[0_12px_32px_rgba(0,0,0,.5)] z-50 text-start">
          <p className="text-[12px] text-fg mb-2">{t("joystick.chipWaiting", { why })}</p>
          {waiting.code === "armed_needs_confirm" && (
            <SlideToConfirm key={st.vehicle} label={t("joystick.slideTakeControl")} releaseLabel={t("joystick.releaseTakeControl")} tone="danger" onConfirm={() => void joyTakeOver(st.vehicle!)} />
          )}
          <div className="flex justify-between mt-2">
            <button className="btn btn-ghost h-7 px-2 text-xs" onClick={() => openSetup("joystick")}>
              {t("joystick.openPage")}
            </button>
            <button className="btn btn-danger h-7 px-2 text-xs" onClick={() => void run(joy.disable())}>
              {t("joystick.disable")}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

/** Replaces the link chip in demo mode: says it is simulated, one click stops it. */
function DemoBadge() {
  const { t } = useTranslation();
  const rate = useApp((s) => s.t?.link_msgs_per_s);
  return (
    <span className="shrink-0 inline-flex items-center h-[22px] rounded-[5px] bg-warn text-[#1a1200] text-xs font-bold overflow-hidden" title={t("demo.badgeHelp")}>
      <span className="px-2 tracking-wider">{t("demo.badge")}</span>
      {rate != null && !phone && <span className="pe-2 font-medium num opacity-75" data-squeeze="1">{rate.toFixed(0)}/s</span>}
      <button className="h-full px-1.5 inline-flex items-center gap-1 bg-black/15 hover:bg-black/30 font-semibold" title={t("demo.stop")} onClick={() => void stopDemoMode()}>
        <Square size={9} fill="currentColor" />
        {t("demo.stopShort")}
      </button>
    </span>
  );
}

/** Shows while any stream records; click to stop them all. */
function RecChip() {
  const { t } = useTranslation();
  const rec = useApp((s) => s.recording);
  const urls = Object.keys(rec);
  if (!urls.length) return null;
  return (
    <button
      className="shrink-0 whitespace-nowrap inline-flex items-center gap-1.5 h-[22px] px-2 rounded-[5px] bg-[#ef4444]/15 text-[#ef4444] text-xs font-semibold num hover:bg-[#ef4444]/25"
      title={`${t("video.stopAllRecording")}\n${urls.map((u) => rec[u].path).join("\n")}`}
      onClick={() => urls.forEach((u) => void setRecording(u, false))}
    >
      <i className="w-1.5 h-1.5 rounded-full bg-[#ef4444] animate-pulse" />
      {t("video.rec")}
      {urls.length > 1 ? ` ${urls.length}` : ""}
    </button>
  );
}

const PHASE_TONE: Record<FlightPhase, "ok" | "warn" | "off"> = { ground: "off", ascent: "ok", float: "ok", descent: "warn", landed: "off" };

/** A balloon's or rocket's flight phase, where other vehicles show their mode (it has none); nothing until the tracker has it. */
function FlightPhaseChip({ sysid }: { sysid: number }) {
  const { t } = useTranslation();
  const view = useFlight((f) => (f.view?.sysid === sysid ? f.view : null));
  if (!view) return null;
  return (
    <Chip tone={PHASE_TONE[view.phase]} title={t(`flight.title.${view.kind}`)}>
      {t(`flight.phase.${view.phase}`)}
    </Chip>
  );
}

/** The flight mode, in the primary colour: click for every mode, one click to switch. */
function ModePicker({ mode }: { mode: string }) {
  const { t } = useTranslation();
  const modes = useApp((s) => s.modes);
  const openDrawer = useApp((s) => s.openDrawer);
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => !box.current?.contains(e.target as Node) && setOpen(false);
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    // pointerdown: some drag handles cancel the mouse events that follow it.
    window.addEventListener("pointerdown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("pointerdown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [open]);
  const label = (m: string) => modeLabelOf(m);
  return (
    <div ref={box} className="relative">
      <button
        data-action
        // The press area is the bar's height on a touch screen; the chip in it stays the size of its neighbours.
        className={isMobile ? "h-[38px] flex items-center" : ""}
        title={t("top.changeMode")}
        onClick={() => setOpen(!open)}
      >
        <span className="inline-flex items-center gap-1 bg-primary text-primary-fg px-2 py-0.5 rounded-[5px] font-semibold text-xs whitespace-nowrap hover:brightness-110">
          {label(mode)}
          <ChevronDown size={12} className={open ? "rotate-180" : ""} />
        </span>
      </button>
      {open && (
        <div
          data-mode-menu
          className={`max-h-[calc(100dvh-68px)] overflow-y-auto panel p-2 shadow-[0_12px_32px_rgba(0,0,0,.5)] z-50 ${
            // A phone has no room to the right of the chip for a menu wide enough for fingers: centred on the screen.
            phone ? "fixed left-1/2 -translate-x-1/2 top-[42px] w-[440px]" : "absolute start-0 top-full mt-1.5 w-[300px]"
          }`}
        >
          <div className="text-[10px] font-semibold uppercase tracking-wider text-dim px-1 pb-1.5">{t("actions.modes")}</div>
          {modes.length === 0 && <p className="px-1 text-xs text-dim">{t("actions.noModes")}</p>}
          <div className={`grid gap-1 ${phone ? "grid-cols-5" : "grid-cols-3"}`}>
            {modes.map((m) => (
              <button
                key={m.name}
                onClick={() => {
                  setOpen(false);
                  if (m.name !== mode) void changeMode(m.name);
                }}
                className={`${phone ? "min-h-10" : "min-h-7"} px-0.5 leading-tight rounded-[5px] text-[11.5px] font-medium border ${m.name === mode ? "bg-primary text-primary-fg border-primary" : "border-line bg-raised hover:brightness-125"}`}
              >
                {label(m.name)}
              </button>
            ))}
          </div>
          <button
            className="mt-2 w-full text-start px-1 text-[11.5px] text-muted hover:text-fg"
            onClick={() => {
              setOpen(false);
              openDrawer("vehicle");
            }}
          >
            {t("top.moreActions")} {arrow()}
          </button>
        </div>
      )}
    </div>
  );
}
