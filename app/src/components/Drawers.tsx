// Right-edge tabs and the drawers they open. Every setting in the app lives in
// one tab, one section and one control: at most three clicks.
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { setLanguage } from "../i18n";
import { LANGUAGES, type LangCode } from "../lib/language";
import { Bell, Cable, CircleHelp, ListChecks, Map as MapIcon, Pin, PinOff, Plane, ScrollText, Settings, ShieldCheck, SlidersHorizontal, Video, X } from "lucide-react";
import branding from "../branding.json";
import { LogoMark } from "./Logo";
import { core, type SerialPortInfo } from "../lib/core";
import { run, autoDetect, rememberLink, errorText } from "../lib/actions";
import { guard, guardLinkChange } from "../lib/safety";
import { useDiag } from "../lib/diag";
import { applyGroundStation } from "../lib/groundStation";
import { SigningSection } from "./settings/SigningSection";
import { StreamRatesSection } from "./settings/StreamRatesSection";
import { ASPECTS, detectVideo, setAspect, showVideo, stopVideo } from "../lib/video";
import { decoderSupport, hardwareDecoderName } from "../lib/videoSink";
import { useApp, type DrawerId, type DrawerSide, type Settings as AppSettings } from "../lib/store";
import { startDemoMode, startSim } from "../lib/demo";
import { FailsafeSettings } from "./Failsafe";
import { LogsDrawer } from "./LogsDrawer";
import { OutputsDrawer } from "./OutputsDrawer";
import { MapDrawer } from "./MapDrawer";
import { REPLAY_BAR_H } from "./ReplayBar";
import { useLogs } from "../lib/logs";
import { toggleDemo } from "../lib/traffic";
import { Row, SectionTitle } from "./ParamControls";
import { VehicleActions } from "./VehicleActions";
import { PreflightDrawer } from "./PreflightDrawer";
import { useChecklist } from "../lib/preflight";
import { useAlerts } from "../lib/alerts";
import { packStates, tabStates, unpackStates, type TabStates } from "../lib/tabState";
import { UpdatesSection } from "./UpdatesSection";
import { AlertsDrawer } from "./settings/AlertsDrawer";
import { UnitsSection } from "./settings/UnitsSection";
import { ScaleRow } from "./settings/ScaleRow";
import { HelpDrawer } from "./HelpDrawer";
import { refreshLinks, useFleet, vehicleName } from "../lib/fleet";

type Tab = { id: DrawerId; icon: typeof Plane; key: string };

/** Right rail: what you change in flight. */
const FLIGHT_TABS: Tab[] = [
  { id: "vehicle", icon: Plane, key: "drawer.vehicle" },
  { id: "outputs", icon: SlidersHorizontal, key: "drawer.outputs" },
  { id: "preflight", icon: ListChecks, key: "drawer.preflight" },
  { id: "safety", icon: ShieldCheck, key: "drawer.safety" },
  { id: "alerts", icon: Bell, key: "drawer.alerts" },
  { id: "video", icon: Video, key: "drawer.video" },
  { id: "map", icon: MapIcon, key: "drawer.map" },
];

/** Left rail: the app itself (see APP_DRAWERS in the store). */
const APP_TABS: Tab[] = [
  { id: "link", icon: Cable, key: "drawer.link" },
  { id: "logs", icon: ScrollText, key: "drawer.logs" },
  { id: "app", icon: Settings, key: "drawer.app" },
  { id: "help", icon: CircleHelp, key: "drawer.help" },
];

export function DrawerTabs({ side }: { side: DrawerSide }) {
  const { t } = useTranslation();
  const left = side === "left";
  const drawer = useApp((s) => (left ? s.appDrawer : s.drawer));
  const open = useApp((s) => s.openDrawer);
  const states = useTabStates();
  const replayBarH = useLogs((s) => (s.replay ? REPLAY_BAR_H : 0));
  // Name (and state) of the hovered or focused tab, shown beside the rail.
  const [tip, setTip] = useState<{ id: DrawerId; label: string; y: number; x: number } | null>(null);
  const showTip = (e: { currentTarget: HTMLElement }, id: DrawerId, label: string) => {
    const chip = e.currentTarget.getBoundingClientRect();
    const rail = e.currentTarget.parentElement!.getBoundingClientRect();
    setTip({ id, label, y: chip.top + chip.height / 2, x: left ? rail.right + 8 : window.innerWidth - rail.left + 8 });
  };
  const tipState = tip ? states[tip.id] : undefined;
  // The track is wider than the rail so the rail's shadow is not clipped; the extra
  // room sits on the inner side (towards the map) and ignores the pointer.
  return (
    <div
      data-drawer-tabs
      data-side={side}
      data-open={drawer ? "" : undefined}
      style={{ bottom: replayBarH }}
      className={`drawer-rail-track pointer-events-none absolute top-[38px] w-[calc(var(--rail-w)+18px)] py-2.5 z-40 ${left ? "left-[52px] pr-[18px]" : "right-0 pl-[18px]"}`}
    >
      {/* Centred when it fits; scrolls instead of clipping on short windows. */}
      <div className="drawer-rail pointer-events-auto my-auto shrink-0">
        {(left ? APP_TABS : FLIGHT_TABS).map(({ id, icon: Icon, key }) => {
          const on = drawer === id;
          const st = states[id];
          const label = t(key);
          return (
            <button
              key={id}
              onClick={() => open(id)}
              aria-label={st ? `${label}: ${t(`drawer.state.${st.reason}`)}` : label}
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
              <Icon size={16} strokeWidth={1.8} />
            </button>
          );
        })}
      </div>
      {tip && (
        <div className="drawer-tip" style={{ top: tip.y, ...(left ? { left: tip.x } : { right: tip.x }) }}>
          {tip.label}
          {tipState && <small data-level={tipState.level}>{t(`drawer.state.${tipState.reason}`)}</small>}
        </div>
      )}
    </div>
  );
}

/** Warning and error state for every tab (see lib/tabState). Re-renders only when a state changes. */
function useTabStates(): TabStates {
  const c = useChecklist();
  const crashed = useDiag((d) => !!d.status?.unseen_crash);
  const alertPrefs = useAlerts();
  const log = useLogs((l) => l.status);
  const logs = log ? { enabled: log.enabled, error: log.error ?? null, freeBytes: log.free_bytes ?? null } : null;
  const packed = useApp((s) =>
    packStates(
      tabStates({
        connected: s.connected,
        vehicleLost: s.vehicleLost,
        t: s.t,
        preflightDone: s.t && !s.t.armed ? c.complete : null,
        crashed,
        video: { state: s.videoState, recordFailed: s.recordFailed },
        logs,
        alertPrefs,
      }),
    ),
  );
  return useMemo(() => unpackStates(packed), [packed]);
}

export const DRAWER_MIN = 280;
export const DRAWER_MAX = 720;
export const DRAWER_DEFAULT = 340;
const clampWidth = (w: number) => Math.round(Math.min(DRAWER_MAX, Math.max(DRAWER_MIN, w)));

export function Drawer({ side }: { side: DrawerSide }) {
  const { t } = useTranslation();
  const left = side === "left";
  const drawer = useApp((s) => (left ? s.appDrawer : s.drawer));
  const pinned = useApp((s) => (left ? s.appDrawerPinned : s.drawerPinned));
  const set = useApp((s) => s.set);
  const close = () => set(left ? { appDrawer: null } : { drawer: null });
  const setSettings = useApp((s) => s.setSettings);
  const savedWidth = useApp((s) => clampWidth((left ? s.settings.appDrawerWidth : s.settings.drawerWidth) ?? DRAWER_DEFAULT));
  // While dragging, the width follows the pointer; it is saved when the drag ends.
  const [liveWidth, setLiveWidth] = useState<number | null>(null);
  const drag = useRef<{ x: number; w: number; last: number } | null>(null);
  const asideRef = useRef<HTMLElement>(null);
  const width = liveWidth ?? savedWidth;
  // Dragging towards the map widens the drawer.
  const grow = left ? 1 : -1;
  // Stop above the replay bar.
  const replayBarH = useLogs((s) => (s.replay ? REPLAY_BAR_H : 0));
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !pinned && !useApp.getState().paletteOpen) set(left ? { appDrawer: null } : { drawer: null });
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [pinned, set, left]);
  // A press outside an unpinned drawer closes it. Resize drags start inside the drawer and
  // capture the pointer, so a drag that ends outside the drawer does not reach this handler.
  useEffect(() => {
    if (!drawer || pinned) return;
    const onDown = (e: PointerEvent) => {
      const el = asideRef.current;
      const target = e.target instanceof Node ? e.target : null;
      if (!el || (target && el.contains(target))) return;
      // The tab rails open and switch drawers themselves.
      if (e.target instanceof Element && e.target.closest("[data-drawer-tabs]")) return;
      set(left ? { appDrawer: null } : { drawer: null });
    };
    window.addEventListener("pointerdown", onDown);
    return () => window.removeEventListener("pointerdown", onDown);
  }, [drawer, pinned, set, left]);
  const commitWidth = (w: number) => {
    setLiveWidth(null);
    if (w !== savedWidth) setSettings(left ? { appDrawerWidth: w } : { drawerWidth: w });
  };
  if (!drawer) return null;
  return (
    <aside
      ref={asideRef}
      data-side={side}
      style={{ bottom: replayBarH, width }}
      className={`drawer-panel absolute top-[38px] bg-panel border-line z-30 flex flex-col ${
        left ? "left-[calc(52px+var(--rail-w))] border-r shadow-[24px_0_48px_rgba(0,0,0,.45)]" : "right-[var(--rail-w)] border-l shadow-[-24px_0_48px_rgba(0,0,0,.45)]"
      }`}
    >
      {/* Drag the inner edge to resize. Double-click resets; arrow keys step it. */}
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label={t("drawer.resize")}
        aria-valuemin={DRAWER_MIN}
        aria-valuemax={DRAWER_MAX}
        aria-valuenow={width}
        tabIndex={0}
        title={t("drawer.resize")}
        className={`group absolute top-0 bottom-0 w-2 cursor-col-resize z-10 hover:bg-primary/25 focus-visible:bg-primary/40 focus-visible:outline-none ${left ? "right-0 -mr-[4px]" : "left-0 -ml-[4px]"}`}
        onPointerDown={(e) => {
          e.currentTarget.setPointerCapture(e.pointerId);
          drag.current = { x: e.clientX, w: width, last: width };
        }}
        onPointerMove={(e) => {
          if (!drag.current) return;
          const w = clampWidth(drag.current.w + grow * (e.clientX - drag.current.x));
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
          commitWidth(clampWidth(width + grow * (e.key === "ArrowRight" ? 16 : -16)));
        }}
      >
        {/* Grip dots: subtle at rest, brighter on hover or focus. */}
        <span className="pointer-events-none absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 flex flex-col gap-[3px] opacity-35 group-hover:opacity-100 group-focus-visible:opacity-100 transition-opacity">
          {[0, 1, 2, 3, 4].map((i) => (
            <span key={i} className="block w-[3px] h-[3px] rounded-full bg-dim group-hover:bg-primary" />
          ))}
        </span>
      </div>
      <div className="flex items-center gap-2 px-3 py-2 border-b border-line">
        <div className="flex-1">
          <small className="block text-[10px] text-dim">{t("drawer.settings")}</small>
          <b key={drawer} className="drawer-body block text-[14px]">{t(`drawer.${drawer}`)}</b>
        </div>
        <button
          className="btn btn-ghost h-6 w-6 p-0"
          title={t(pinned ? "drawer.unpin" : "drawer.pin")}
          onClick={() => set(left ? { appDrawerPinned: !pinned } : { drawerPinned: !pinned })}
        >
          {pinned ? <PinOff size={13} /> : <Pin size={13} />}
        </button>
        <button className="btn btn-ghost h-6 w-6 p-0" title={t("common.close")} onClick={close}>
          <X size={14} />
        </button>
      </div>
      <div key={drawer} className="drawer-body flex-1 overflow-y-auto">
        {drawer === "link" && <LinkDrawer />}
        {drawer === "vehicle" && <VehicleActions />}
        {drawer === "outputs" && <OutputsDrawer />}
        {drawer === "preflight" && <PreflightDrawer />}
        {drawer === "safety" && <SafetyDrawer />}
        {drawer === "alerts" && <AlertsDrawer />}
        {drawer === "video" && <VideoDrawer />}
        {drawer === "map" && <MapDrawer />}
        {drawer === "logs" && <LogsDrawer />}
        {drawer === "app" && <AppDrawer />}
        {drawer === "help" && <HelpDrawer />}
      </div>
    </aside>
  );
}

// ---------------------------------------------------------------- link

type LinkKind = "udp" | "tcp" | "serial";

function parseLink(url: string): { kind: LinkKind; host: string; port: string; serial: string; baud: string } {
  const d = { kind: "udp" as LinkKind, host: "0.0.0.0", port: "14550", serial: "", baud: "57600" };
  const m = url.match(/^(\w+):(.*):(\d+)$/);
  if (!m) return d;
  if (m[1] === "serial") return { ...d, kind: "serial", serial: m[2], baud: m[3] };
  if (m[1].startsWith("tcp")) return { ...d, kind: "tcp", host: m[2], port: m[3] };
  return { ...d, kind: "udp", host: m[2], port: m[3] };
}

export async function connectTo(url: string) {
  await guardLinkChange(async () => {
    if (useApp.getState().connected) await core.disconnect().catch(() => {});
    const ok = await run(core.connect(url));
    if (ok !== undefined) rememberLink(url);
  });
}

/** Extra links for a fleet: one UDP port per vehicle, like Fleet Manager assigns. */
function FleetLinks() {
  const { t } = useTranslation();
  const links = useFleet((f) => f.links);
  const vehicles = useFleet((f) => f.vehicles);
  const demo = useApp((s) => s.demo);
  const [port, setPort] = useState("14551");
  const [adding, setAdding] = useState(false);
  useEffect(() => void refreshLinks(), []);
  return (
    <>
      <SectionTitle>{t("fleet.links.title")}</SectionTitle>
      {links.map((u, i) => {
        const on = vehicles.filter((v) => v.link === u);
        return (
          <div key={u} className="flex items-center gap-2 px-3 py-1 border-b border-line/60">
            <i className={`w-1.5 h-1.5 rounded-full ${on.length ? "bg-ok" : "bg-warn"}`} />
            <span className="flex-1 min-w-0">
              <span className="block num text-xs truncate">{u}</span>
              <span className="block text-[10.5px] text-dim">
                {i === 0 ? `${t("fleet.links.primary")} · ` : ""}
                {on.length ? on.map((v) => vehicleName(v.sysid)).join(", ") : t("fleet.links.noVehicle")}
              </span>
            </span>
            {i > 0 && (
              <button className="btn btn-ghost h-6 w-6 p-0" title={t("fleet.links.remove")} onClick={() => run(core.removeLink(u))}>
                <X size={12} />
              </button>
            )}
          </div>
        );
      })}
      {!demo && (
        <div className="px-3 py-2 flex gap-2 items-center">
          <span className="text-xs text-dim">{t("fleet.links.udpPort")}</span>
          <input className="input w-20 num text-right" value={port} onChange={(e) => setPort(e.target.value)} />
          <button
            className="btn flex-1"
            disabled={adding || !/^\d+$/.test(port)}
            onClick={async () => {
              setAdding(true);
              await run(core.addLink(`udpin:0.0.0.0:${port}`));
              setPort(String(Number(port) + 1));
              setAdding(false);
            }}
          >
            {t("fleet.links.add")}
          </button>
        </div>
      )}
      <p className="px-3 pb-2 text-[10.5px] text-dim">{t("fleet.links.help")}</p>
    </>
  );
}

function LinkDrawer() {
  const { t } = useTranslation();
  const s = useApp();
  const init = parseLink(s.settings.lastLink);
  const [kind, setKind] = useState<LinkKind>(init.kind);
  const [host, setHost] = useState(init.kind === "tcp" ? init.host : "127.0.0.1");
  const [udpPort, setUdpPort] = useState(init.kind === "udp" ? init.port : "14550");
  const [tcpPort, setTcpPort] = useState(init.kind === "tcp" ? init.port : "5760");
  const [serial, setSerial] = useState(init.serial);
  const [baud, setBaud] = useState(init.baud);
  const [ports, setPorts] = useState<SerialPortInfo[]>([]);
  const [busy, setBusy] = useState(false);
  const [demoCount, setDemoCount] = useState(5);
  useEffect(() => {
    if (kind === "serial") void core.serialPorts().then((p) => {
      setPorts(p);
      if (!serial && p[0]) setSerial(p[0].name);
    });
  }, [kind, serial]);
  const url = kind === "udp" ? `udpin:0.0.0.0:${udpPort}` : kind === "tcp" ? `tcpout:${host}:${tcpPort}` : `serial:${serial}:${baud}`;
  const go = async () => {
    setBusy(true);
    await connectTo(url);
    setBusy(false);
  };
  return (
    <div>
      <SectionTitle>{t("link.status")}</SectionTitle>
      <div className="px-3 pb-2 text-sm">
        {s.connected ? (
          <div className="flex items-center gap-2">
            <i className={`w-2 h-2 rounded-full ${s.vehicleSeen ? "bg-ok" : "bg-warn"}`} />
            <span className="flex-1 num truncate">{s.demo ? t("link.demo") : s.linkUrl}</span>
            <button className="btn btn-danger" onClick={() => void guard({ kind: "disconnect" }, () => run(core.disconnect()))}>
              {t("link.disconnect")}
            </button>
          </div>
        ) : (
          <span className="text-dim">{t("link.offline")}</span>
        )}
      </div>
      {s.connected && <FleetLinks />}
      <SectionTitle>{t("link.auto")}</SectionTitle>
      <p className="px-3 text-xs text-dim">{t("link.autoHelp")}</p>
      <div className="px-3 py-2 flex gap-2">
        <button
          className="btn btn-primary flex-1"
          disabled={s.searching}
          onClick={() =>
            void guardLinkChange(async () => {
              if (useApp.getState().connected) await core.disconnect().catch(() => {});
              useApp.getState().set({ connected: false });
              await autoDetect();
            })
          }
        >
          {s.searching ? t("link.searching") : t("link.autoDetect")}
        </button>
      </div>
      <Row label={t("link.autoOnStart")}>
        <div className="seg">
          <button data-on={s.settings.autoConnect} onClick={() => s.setSettings({ autoConnect: true })}>
            {t("common.on")}
          </button>
          <button data-on={!s.settings.autoConnect} onClick={() => s.setSettings({ autoConnect: false })}>
            {t("common.off")}
          </button>
        </div>
      </Row>
      {s.settings.recentLinks.length > 0 && (
        <>
          <SectionTitle>{t("link.recent")}</SectionTitle>
          {s.settings.recentLinks.map((u) => (
            <div key={u} className="flex items-center gap-2 px-3 py-1 border-b border-line/60">
              <i className={`w-1.5 h-1.5 rounded-full ${s.connected && s.linkUrl === u ? "bg-ok" : "bg-line"}`} />
              <span className="flex-1 num text-xs truncate">{u}</span>
              <button className="btn h-6" disabled={s.connected && s.linkUrl === u} onClick={() => connectTo(u)}>
                {t("link.connect")}
              </button>
            </div>
          ))}
        </>
      )}
      <SectionTitle>{t("link.new")}</SectionTitle>
      <Row label={t("link.type")}>
        <div className="seg">
          {(["udp", "tcp", "serial"] as LinkKind[]).map((k) => (
            <button key={k} data-on={kind === k} onClick={() => setKind(k)}>
              {t(`link.kinds.${k}`)}
            </button>
          ))}
        </div>
      </Row>
      {kind === "udp" && (
        <Row label={t("link.listenPort")} help={t("link.udpHelp")}>
          <input className="input w-24 num text-right" value={udpPort} onChange={(e) => setUdpPort(e.target.value)} />
        </Row>
      )}
      {kind === "tcp" && (
        <>
          <Row label={t("link.host")}>
            <input className="input w-40 num" value={host} onChange={(e) => setHost(e.target.value)} />
          </Row>
          <Row label={t("link.port")} help={t("link.tcpHelp")}>
            <input className="input w-24 num text-right" value={tcpPort} onChange={(e) => setTcpPort(e.target.value)} />
          </Row>
        </>
      )}
      {kind === "serial" && (
        <>
          <Row label={t("link.serialPort")}>
            <select className="input w-44" value={serial} onChange={(e) => setSerial(e.target.value)}>
              {ports.length === 0 && <option value="">{t("link.noPorts")}</option>}
              {ports.map((p) => (
                <option key={p.name} value={p.name}>
                  {p.name} {p.description && `· ${p.description}`}
                </option>
              ))}
            </select>
          </Row>
          <Row label={t("link.baud")}>
            <select className="input w-28 num" value={baud} onChange={(e) => setBaud(e.target.value)}>
              {["9600", "19200", "38400", "57600", "115200", "230400", "460800", "921600"].map((b) => (
                <option key={b}>{b}</option>
              ))}
            </select>
          </Row>
        </>
      )}
      <div className="px-3 py-2.5 flex gap-2">
        <button className="btn btn-primary flex-1" disabled={busy || (kind === "serial" && !serial)} onClick={go}>
          {t("link.connect")}
        </button>
      </div>
      <SectionTitle>{t("link.demoTitle")}</SectionTitle>
      <p className="px-3 text-xs text-dim">{t("demo.help")}</p>
      <div className="px-3 pt-2.5 flex gap-2">
        <button className="btn btn-primary flex-1" onClick={() => void startDemoMode()}>
          {t("demo.start")}
        </button>
      </div>
      <p className="px-3 pt-2.5 text-xs text-dim">{t("link.demoHelp")}</p>
      <div className="px-3 py-2.5 flex gap-2">
        <button className="btn flex-1" onClick={() => void guardLinkChange(() => startSim(core.startDemo, "link.demoStarted"))}>
          {t("link.startDemo")}
        </button>
        <button className="btn flex-1" onClick={() => void guardLinkChange(() => startSim(core.startDemoPx4, "link.demoStarted"))}>
          {t("link.startDemoPx4")}
        </button>
      </div>
      <div className="px-3 pb-2.5 flex gap-2 items-center">
        <button className="btn flex-1" onClick={() => void guardLinkChange(() => startSim(() => core.startDemoFleet(demoCount), "fleet.demoStarted"))}>
          {t("fleet.demo")}
        </button>
        <select className="input w-16 num" value={demoCount} onChange={(e) => setDemoCount(Number(e.target.value))} title={t("fleet.demoCount")}>
          {[2, 3, 4, 5, 6, 8, 10].map((n) => (
            <option key={n}>{n}</option>
          ))}
        </select>
      </div>
      <GroundStationSection />
      <StreamRatesSection />
      <SigningSection />
    </div>
  );
}

/** Our MAVLink identity and UDP forwarding. Applied to the core at once. */
function GroundStationSection() {
  const { t } = useTranslation();
  const s = useApp();
  const [sysidDraft, setSysidDraft] = useState(String(s.settings.gcsSysid));
  const [hostDraft, setHostDraft] = useState(s.settings.mavForwardHost);
  const set = (p: Partial<AppSettings>) => {
    s.setSettings(p);
    applyGroundStation().catch((e) => {
      s.setSettings({ mavForward: false });
      s.toast("error", t("groundStation.forwardError", { error: errorText(e) }));
    });
  };
  const commitSysid = () => {
    const n = Math.round(Number(sysidDraft));
    const v = Number.isFinite(n) ? Math.min(255, Math.max(1, n)) : s.settings.gcsSysid;
    setSysidDraft(String(v));
    if (v !== s.settings.gcsSysid) set({ gcsSysid: v });
  };
  const commitHost = () => {
    const v = hostDraft.trim();
    setHostDraft(v);
    if (v && v !== s.settings.mavForwardHost) set({ mavForwardHost: v });
  };
  return (
    <>
      <SectionTitle>{t("groundStation.title")}</SectionTitle>
      <Row label={t("groundStation.sysid")} help={t("groundStation.sysidHelp")}>
        <input
          className="input w-20 num text-right"
          type="number"
          min={1}
          max={255}
          value={sysidDraft}
          onChange={(e) => setSysidDraft(e.target.value)}
          onBlur={commitSysid}
          onKeyDown={(e) => e.key === "Enter" && commitSysid()}
        />
      </Row>
      <Row label={t("groundStation.heartbeat")} help={t("groundStation.heartbeatHelp")}>
        <div className="seg">
          <button data-on={s.settings.gcsHeartbeat} onClick={() => set({ gcsHeartbeat: true })}>
            {t("common.on")}
          </button>
          <button data-on={!s.settings.gcsHeartbeat} onClick={() => set({ gcsHeartbeat: false })}>
            {t("common.off")}
          </button>
        </div>
      </Row>
      <SectionTitle>{t("groundStation.forwarding")}</SectionTitle>
      <Row label={t("groundStation.forwardEnable")} help={t("groundStation.forwardHelp")}>
        <div className="seg">
          <button data-on={s.settings.mavForward} onClick={() => set({ mavForward: true })}>
            {t("common.on")}
          </button>
          <button data-on={!s.settings.mavForward} onClick={() => set({ mavForward: false })}>
            {t("common.off")}
          </button>
        </div>
      </Row>
      <Row label={t("groundStation.forwardHost")}>
        <input
          className="input w-40 num"
          value={hostDraft}
          disabled={!s.settings.mavForward}
          onChange={(e) => setHostDraft(e.target.value)}
          onBlur={commitHost}
          onKeyDown={(e) => e.key === "Enter" && commitHost()}
        />
      </Row>
    </>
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
        <button className="btn w-full" onClick={() => set({ view: "params", drawer: null })}>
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
  const hudModes = ["full", "minimal", "off"] as const;
  return (
    <div>
      <SectionTitle>{t("video.source")}</SectionTitle>
      <div className="px-3 pb-1">
        <input className="input w-full num" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="rtsp://… · udp://0.0.0.0:5600 · http://…/mjpg" />
        <p className="text-[10.5px] text-dim mt-1">{t("video.urlHelp")}</p>
      </div>
      <div className="px-3 py-2 flex gap-2">
        <button
          className="btn btn-primary flex-1"
          // Show the stream in its usual place: the main view is the user's
          // own choice (Main view below, or the swap button).
          onClick={() => showVideo(url)}
        >
          {t("video.show")}
        </button>
        <button className="btn flex-1" disabled={!s.settings.videoAutoStart} onClick={stopVideo}>
          {t("video.stop")}
        </button>
      </div>
      <Row label={t("video.state")}>
        <span className="text-xs text-muted">{t(s.videoState, { codec: s.videoDetail })}</span>
      </Row>
      <SectionTitle>{t("video.sources")}</SectionTitle>
      {s.videoSources.length === 0 && <p className="px-3 text-xs text-dim">{s.videoDetecting ? t("video.detecting") : t("video.noneFound")}</p>}
      {s.videoSources.map((v) => (
        <div key={v.url} className="flex items-center gap-2 px-3 py-1 border-b border-line/60">
          <span className="flex-1 num text-xs truncate" title={v.from ?? undefined}>
            {v.url}
          </span>
          <span className="text-[10px] text-dim">{t(`video.kind.${v.kind}`)}</span>
          <button
            className="btn h-6"
            onClick={() => {
              setUrl(v.url);
              showVideo(v.url);
            }}
          >
            {t("video.show")}
          </button>
        </div>
      ))}
      <div className="px-3 py-2">
        <button className="btn w-full" disabled={s.videoDetecting} onClick={() => void detectVideo(false)}>
          {s.videoDetecting ? t("video.detecting") : t("video.detect")}
        </button>
      </div>
      <Row label={t("video.autoStart")} help={t("video.autoStartHelp")}>
        <div className="seg">
          <button data-on={s.settings.videoAuto} onClick={() => s.setSettings({ videoAuto: true })}>
            {t("common.on")}
          </button>
          <button data-on={!s.settings.videoAuto} onClick={() => s.setSettings({ videoAuto: false })}>
            {t("common.off")}
          </button>
        </div>
      </Row>
      <SectionTitle>{t("video.display")}</SectionTitle>
      <Row label={t("video.hudOverlay")} help={t("video.hudOverlayHelp")}>
        <div className="seg">
          {hudModes.map((m) => (
            <button key={m} data-on={s.settings.hudOverVideo === m} onClick={() => s.setSettings({ hudOverVideo: m })}>
              {t(`video.hud.${m}`)}
            </button>
          ))}
        </div>
      </Row>
      <Row label={t("video.mainView")}>
        <div className="seg">
          {(["map", "video"] as const).map((m) => (
            <button key={m} data-on={s.settings.mainView === m} onClick={() => s.setSettings({ mainView: m })}>
              {t(`video.main.${m}`)}
            </button>
          ))}
        </div>
      </Row>
      <AspectRow url={s.settings.videoUrl} />
      <SectionTitle>{t("video.decoding")}</SectionTitle>
      <DecoderRow />
      <Row label={t("video.lowLatency")} help={t("video.lowLatencyHelp")}>
        <OnOff on={s.settings.videoLowLatency} set={(v) => s.setSettings({ videoLowLatency: v })} />
      </Row>
      <SectionTitle>{t("video.storage")}</SectionTitle>
      <Row label={t("video.recordFormat")} help={t(`video.formatHelp.${s.settings.recordFormat}`)}>
        <div className="seg">
          {(["mp4", "mov", "mkv"] as const).map((f) => (
            <button key={f} data-on={s.settings.recordFormat === f} onClick={() => s.setSettings({ recordFormat: f })}>
              {f.toUpperCase()}
            </button>
          ))}
        </div>
      </Row>
      <Row label={t("video.autoDelete")} help={t("video.autoDeleteHelp")}>
        <OnOff on={s.settings.recordAutoDelete} set={(v) => s.setSettings({ recordAutoDelete: v })} />
      </Row>
      <Row label={t("video.maxStorage")}>
        <input
          className="input w-20 num text-right"
          type="number"
          min={1}
          step={1}
          disabled={!s.settings.recordAutoDelete}
          value={s.settings.recordMaxGB}
          onChange={(e) => {
            const v = Number(e.target.value);
            if (Number.isFinite(v) && v > 0) s.setSettings({ recordMaxGB: v });
          }}
        />
        <span className="text-xs text-dim">GB</span>
      </Row>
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
  const [avail, setAvail] = useState<{ hardware: boolean; software: boolean } | null>(null);
  useEffect(() => {
    void decoderSupport().then(setAvail);
  }, []);
  const options = (["auto", "software", "hardware"] as const).filter((o) => o === "auto" || o === pref || avail?.[o]);
  return (
    <Row label={t("video.decoderPriority")} help={t("video.decoderHelp", { gpu: hardwareDecoderName() })}>
      <select className="input w-48" value={pref} onChange={(e) => setSettings({ videoDecoder: e.target.value as typeof pref })}>
        {options.map((o) => (
          <option key={o} value={o}>
            {o === "hardware" ? t("video.decoder.hardwareNamed", { gpu: hardwareDecoderName() }) : t(`video.decoder.${o}`)}
          </option>
        ))}
      </select>
    </Row>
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
          <button key={a.id} data-on={!!cur && Math.abs(cur - a.r) < 0.001} onClick={() => put(a.r)}>
            {a.id}
          </button>
        ))}
      </div>
      <input
        className="input w-20 num text-right"
        value={text}
        placeholder={t("video.aspectCustom")}
        onChange={(e) => setText(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => e.key === "Enter" && commit()}
      />
    </Row>
  );
}

function CommitInput({ value, onCommit, className, numeric }: { value: string; onCommit: (v: string) => void; className: string; numeric?: boolean }) {
  const [v, setV] = useState(value);
  useEffect(() => setV(value), [value]);
  return (
    <input
      className={className}
      value={v}
      inputMode={numeric ? "numeric" : undefined}
      onChange={(e) => setV(e.target.value)}
      onBlur={() => v !== value && onCommit(v)}
      onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
    />
  );
}

export function AdsbSettings() {
  const { t } = useTranslation();
  const st = useApp((s) => s.settings);
  const setSettings = useApp((s) => s.setSettings);
  const sbs = useApp((s) => s.sbs);
  const count = useApp((s) => s.trafficCount);
  const demo = useApp((s) => s.trafficDemo);
  const num = (v: string, min: number, max: number, fallback: number) => {
    const n = Math.round(Number(v));
    return Number.isFinite(n) && n >= min && n <= max ? n : fallback;
  };
  const state = st.adsbSbs ? (sbs?.state ?? "connecting") : "off";
  const dot = state === "connected" ? "bg-ok" : state === "error" ? "bg-bad" : state === "connecting" ? "bg-warn" : "bg-line";
  let status = t("adsb.sbs.off");
  if (sbs && st.adsbSbs) {
    if (sbs.state === "connecting") status = t("adsb.sbs.connecting", { endpoint: sbs.endpoint });
    else if (sbs.state === "connected") status = t("adsb.sbs.connected", { endpoint: sbs.endpoint, messages: sbs.messages.toLocaleString() });
    else if (sbs.state === "error") status = t("adsb.sbs.error", { error: sbs.error, s: sbs.retry_s });
  }
  return (
    <>
      <SectionTitle>{t("adsb.title")}</SectionTitle>
      <Row label={t("adsb.show")} help={t("adsb.count", { count })}>
        <OnOff on={st.adsbShow} set={(v) => setSettings({ adsbShow: v })} />
      </Row>
      <div className="px-3 py-2 border-b border-line/60">
        <button className={`btn w-full ${demo ? "btn-primary" : ""}`} onClick={() => void toggleDemo()}>
          {t(demo ? "adsb.demo.stop" : "adsb.demo.show")}
        </button>
        <p className="text-[10.5px] text-dim mt-1">{t("adsb.demo.help")}</p>
      </div>
      <Row label={t("adsb.labels")}>
        <OnOff on={st.adsbLabels} set={(v) => setSettings({ adsbLabels: v })} />
      </Row>
      <Row label={t("adsb.sbsConnect")} help={t("adsb.sbsHelp")}>
        <OnOff on={st.adsbSbs} set={(v) => setSettings({ adsbSbs: v })} />
      </Row>
      <Row label={t("adsb.host")}>
        <CommitInput className="input w-36 num" value={st.adsbHost} onCommit={(v) => v.trim() && setSettings({ adsbHost: v.trim() })} />
      </Row>
      <Row label={t("adsb.port")}>
        <CommitInput className="input w-20 num text-right" numeric value={String(st.adsbPort)} onCommit={(v) => setSettings({ adsbPort: num(v, 1, 65535, st.adsbPort) })} />
      </Row>
      <div className="flex items-center gap-2 px-3 py-1.5 border-b border-line/60 text-xs text-muted">
        <i className={`w-2 h-2 rounded-full shrink-0 ${dot}`} />
        <span className="truncate" title={status}>
          {status}
        </span>
      </div>
      <SectionTitle>{t("adsb.proximity")}</SectionTitle>
      <Row label={t("adsb.warnWithin")}>
        <CommitInput className="input w-16 num text-right" numeric value={String(st.adsbWarnDist)} onCommit={(v) => setSettings({ adsbWarnDist: num(v, 50, 50_000, st.adsbWarnDist) })} />
        <span className="text-xs text-dim">m</span>
        <CommitInput className="input w-14 num text-right" numeric value={String(st.adsbWarnAlt)} onCommit={(v) => setSettings({ adsbWarnAlt: num(v, 10, 10_000, st.adsbWarnAlt) })} />
        <span className="text-xs text-dim">{t("adsb.mVert")}</span>
      </Row>
      <Row label={t("adsb.advWithin")} help={t("adsb.proximityHelp")}>
        <CommitInput className="input w-16 num text-right" numeric value={String(st.adsbAdvDist)} onCommit={(v) => setSettings({ adsbAdvDist: num(v, 50, 100_000, st.adsbAdvDist) })} />
        <span className="text-xs text-dim">m</span>
        <CommitInput className="input w-14 num text-right" numeric value={String(st.adsbAdvAlt)} onCommit={(v) => setSettings({ adsbAdvAlt: num(v, 10, 10_000, st.adsbAdvAlt) })} />
        <span className="text-xs text-dim">{t("adsb.mVert")}</span>
      </Row>
    </>
  );
}

// ---------------------------------------------------------------- app

function AppDrawer() {
  const { t, i18n } = useTranslation();
  const s = useApp();
  return (
    <div>
      <SectionTitle>{t("app.appearance")}</SectionTitle>
      <Row label={t("app.theme")}>
        <div className="seg">
          {(["dark", "light"] as const).map((m) => (
            <button key={m} data-on={s.settings.theme === m} onClick={() => s.setSettings({ theme: m })}>
              {t(`app.themes.${m}`)}
            </button>
          ))}
        </div>
      </Row>
      <ScaleRow />
      <Row label={t("app.language")}>
        <select className="input h-7 text-xs" value={i18n.language} onChange={(e) => setLanguage(e.target.value as LangCode)}>
          {LANGUAGES.map((l) => (
            <option key={l.code} value={l.code}>
              {l.name}
            </option>
          ))}
        </select>
      </Row>
      <UnitsSection />
      <UpdatesSection />
      <SectionTitle>{t("app.about")}</SectionTitle>
      <div className="px-3 pb-1.5 flex items-center gap-2">
        <LogoMark size={22} />
        <span className="text-sm font-semibold tracking-tight">{branding.name}</span>
      </div>
      <p className="px-3 text-xs text-muted leading-relaxed">
        {s.version ? `${s.version.version}${s.version.git ? ` (${s.version.git})` : ""}` : ""}
        <br />
        {t("app.license")}
        <br />
        {branding.company}
      </p>
    </div>
  );
}
