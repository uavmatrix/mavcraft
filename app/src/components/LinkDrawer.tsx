// The Connections drawer: what you are connected to, how to connect, the demo, and the
// link settings most people never touch (folded away under Advanced).
import { useEffect, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Cable, ChevronRight, Globe, Network, Plus, Radio, Search, Usb, X } from "lucide-react";
import { core, type SerialPortInfo } from "../lib/core";
import { HelpTip } from "./HelpTip";
import { definePrefs } from "../lib/prefs";
import { run, autoDetect, errorText } from "../lib/actions";
import { connectTo } from "../lib/connectTo";
import { guard, guardLinkChange, guarded } from "../lib/safety";
import { applyGroundStation } from "../lib/groundStation";
import { useApp, type Settings as AppSettings } from "../lib/store";
import { startDemoMode, startSim } from "../lib/demo";
import { refreshLinks, useFleet, vehicleName } from "../lib/fleet";
import { Row, SectionTitle } from "./ParamControls";
import { SigningSection } from "./settings/SigningSection";
import { StreamRatesSection } from "./settings/StreamRatesSection";
import { YourPositionSection, useYourPositionSummary } from "./YourPositionSection";
import { UavcastConnect, UavlinkDetails, UavlinkLabel } from "./UavcastLink";
import { isUavlink, nextUdpPort } from "../lib/uavlink";
import { forgetOpenLinks } from "../lib/savedFleets";
import { SaveFleetButton, SavedFleetsSection, useSavedFleetsSummary } from "./SavedFleets";

type ConnectTab = "nearby" | "uavcast";

type LinkKind = "udp" | "tcp" | "serial";

function parseLink(url: string): { kind: LinkKind; host: string; port: string; serial: string; baud: string } {
  const d = { kind: "udp" as LinkKind, host: "0.0.0.0", port: "14550", serial: "", baud: "57600" };
  const m = url.match(/^(\w+):(.*):(\d+)$/);
  if (!m) return d;
  if (m[1] === "serial") return { ...d, kind: "serial", serial: m[2], baud: m[3] };
  if (m[1].startsWith("tcp")) return { ...d, kind: "tcp", host: m[2], port: m[3] };
  return { ...d, kind: "udp", host: m[2], port: m[3] };
}


const KIND_ICON = { udp: Radio, tcp: Network, serial: Usb } as const;

/** A link URL as people say it: "COM5 · 115200 baud", "UDP port 14550", "UAVcast · Survey quad". */
function LinkLabel({ url, sub, live }: { url: string; sub?: ReactNode; live?: boolean }) {
  const { t } = useTranslation();
  if (isUavlink(url)) return <UavlinkLabel url={url} live={live} />;
  const p = parseLink(url);
  const Icon = KIND_ICON[p.kind];
  const text =
    p.kind === "serial" ? t("link.label.serial", { port: p.serial, baud: p.baud }) : p.kind === "tcp" ? t("link.label.tcp", { host: p.host, port: p.port }) : t("link.label.udp", { port: p.port });
  return (
    <span className="flex items-center gap-2 min-w-0 flex-1" title={url}>
      <Icon size={13} className="shrink-0 text-dim" />
      <span className="min-w-0">
        <span className="block text-sm truncate">{text}</span>
        {sub && <span className="block text-[10.5px] text-dim truncate">{sub}</span>}
      </span>
    </span>
  );
}

/** A section that folds away. The summary says what is inside while it is closed. */
function Fold({ title, summary, open, onToggle, children }: { title: string; summary?: string; open: boolean; onToggle: () => void; children: ReactNode }) {
  return (
    <div className="border-t border-line">
      <button className="w-full flex items-center gap-1.5 px-3 h-8 text-left hover:bg-raised/60" aria-expanded={open} onClick={onToggle}>
        <ChevronRight size={12} className={`shrink-0 text-dim transition-transform ${open ? "rotate-90" : ""}`} />
        <span className="text-[10.5px] font-semibold uppercase tracking-wider text-muted">{title}</span>
        {summary && !open && <span className="ml-auto text-[10.5px] text-dim truncate pl-2">{summary}</span>}
      </button>
      {open && <div className="pb-1">{children}</div>}
    </div>
  );
}

function useFold(initial = false) {
  const [open, setOpen] = useState(initial);
  return { open, onToggle: () => setOpen((o) => !o) };
}

// ---------------------------------------------------------------- status

/** What we are connected to and which vehicles are on it. */
function StatusCard() {
  const { t } = useTranslation();
  const s = useApp();
  const vehicles = useFleet((f) => f.vehicles);
  const links = useFleet((f) => f.links);
  useEffect(() => void refreshLinks(), [s.connected]);
  if (!s.connected) {
    return (
      <div className="m-3 rounded-md border border-line bg-raised/40 px-3 py-2.5 flex items-center gap-2.5">
        <i className="w-2 h-2 rounded-full bg-dim/60 shrink-0" />
        <div className="flex-1 min-w-0">
          <b className="block text-sm">{s.searching ? t("link.searching") : t("link.notConnected")}</b>
          <span className="block text-[10.5px] text-dim">{t("link.notConnectedHelp")}</span>
        </div>
      </div>
    );
  }
  const dot = s.reconnecting || s.vehicleLost ? "bg-bad" : s.vehicleSeen ? "bg-ok" : "bg-warn";
  const state = s.reconnecting ? t("link.reconnectingShort") : !s.vehicleSeen ? t("link.waiting") : null;
  const shown = links.length ? links : s.linkUrl ? [s.linkUrl] : [];
  return (
    <div className="m-3 rounded-md border border-line bg-raised/40 overflow-hidden">
      <div className="flex items-center gap-2.5 px-3 py-2.5 border-l-2 border-l-primary">
        <i className={`w-2 h-2 rounded-full shrink-0 ${dot}`} />
        <div className="flex-1 min-w-0">
          <b className="block text-sm truncate">{s.demo ? t("link.demo") : t("link.connected")}</b>
          <span className="block text-[10.5px] text-dim truncate">
            {state ?? t("link.vehicleCount", { count: vehicles.length || 1 })}
          </span>
        </div>
        <button className="btn btn-danger h-7" onClick={() => void guard({ kind: "disconnect" }, () => { forgetOpenLinks(); return run(core.disconnect()); })}>
          {t("link.disconnect")}
        </button>
      </div>
      {!s.demo &&
        shown.map((u, i) => {
          const on = vehicles.filter((v) => v.link === u);
          return (
            <div key={u} className="border-t border-line/60">
              <div className="flex items-center gap-2 px-3 py-1.5">
                <LinkLabel
                  url={u}
                  live
                  sub={on.length ? on.map((v) => `${vehicleName(v.sysid)} · ${t(`firmware.${v.firmware}`)} · ${t(`mode.${v.mode}`, { defaultValue: v.mode })}`).join(", ") : t("fleet.links.noVehicle")}
                />
                {(i > 0 || shown.length > 1) && (
                  <button className="btn btn-ghost h-6 w-6 p-0" title={t("fleet.links.remove")} onClick={() => void guarded({ kind: "disconnect" }, on.some((v) => v.armed), () => run(core.removeLink(u)))}>
                    <X size={12} />
                  </button>
                )}
              </div>
              {isUavlink(u) && <UavlinkDetails url={u} />}
            </div>
          );
        })}
      {!s.demo && <AddDrone />}
    </div>
  );
}

/**
 * "Add vehicle": one more vehicle next to the ones connected, by Connect ID or on
 * its own link (UDP port, TCP or serial). Always in sight under the links, so
 * flying several vehicles never means hunting through "Switch link".
 */
function AddDrone() {
  const { t } = useTranslation();
  const open = useFleet((f) => f.addDrone);
  const links = useFleet((f) => f.links);
  const lastTab = useApp((s) => s.settings.connectTab);
  // UAVcast first when a drone is already on the direct link.
  const [tab, setTab] = useState<ConnectTab>(() => (links.some(isUavlink) ? "uavcast" : lastTab));
  const close = () => useFleet.getState().set({ addDrone: false });
  if (!open) {
    return (
      <div className="border-t border-line/60 px-3 py-2 flex flex-wrap items-center gap-1.5">
        <button className="btn flex-1 h-7 gap-1.5 border-dashed border-primary/60 text-primary hover:bg-primary-soft" title={t("uavlink.addOpenHelp")} onClick={() => useFleet.getState().set({ addDrone: true })}>
          <Plus size={13} />
          {t("uavlink.add")}
        </button>
        <SaveFleetButton />
      </div>
    );
  }
  return (
    <div className="border-t border-line/60 bg-panel/60" data-add-drone>
      <div className="flex items-center gap-2 px-3 pt-2 pb-1">
        <Plus size={13} className="text-primary shrink-0" />
        <b className="flex-1 text-xs">{t("uavlink.addTitle")}</b>
        <button className="btn btn-ghost h-6 w-6 p-0" title={t("common.close")} onClick={close}>
          <X size={12} />
        </button>
      </div>
      <ConnectTabs tab={tab} onTab={setTab} />
      {tab === "uavcast" ? (
        <UavcastConnect onDone={close} />
      ) : (
        <>
          <p className="px-3 pb-1 text-[10.5px] text-dim">{t("uavlink.addLocalHelp")}</p>
          <ManualLink add onDone={close} />
        </>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- connect

function FindVehicle() {
  const { t } = useTranslation();
  const s = useApp();
  return (
    <div className="px-3 pt-1 pb-2">
      <button
        className="btn btn-primary w-full h-8 gap-1.5"
        disabled={s.searching}
        onClick={() =>
          void guardLinkChange(async () => {
            if (useApp.getState().connected) await core.disconnect().catch(() => {});
            useApp.getState().set({ connected: false });
            await autoDetect();
          })
        }
      >
        <Search size={13} />
        {s.searching ? t("link.searching") : t("link.autoDetect")}
      </button>
      <p className="pt-1.5 text-[10.5px] text-dim">{t("link.autoHelp")}</p>
      <label className="flex items-center gap-2 pt-1.5 text-xs text-muted cursor-pointer select-none">
        <input type="checkbox" className="accent-(--primary)" checked={s.settings.autoConnect} onChange={(e) => s.setSettings({ autoConnect: e.target.checked })} />
        {t("link.autoOnStart")}
      </label>
    </div>
  );
}

function RecentLinks() {
  const { t } = useTranslation();
  const s = useApp();
  // UAVcast drones are listed on their own tab.
  const recent = s.settings.recentLinks.filter((u) => !isUavlink(u) && !(s.connected && s.linkUrl === u));
  if (!recent.length) return null;
  return (
    <>
      <SectionTitle>{t("link.recent")}</SectionTitle>
      {recent.map((u) => (
        <div key={u} className="flex items-center gap-2 px-3 py-1 hover:bg-raised/50">
          <LinkLabel url={u} />
          <button className="btn h-6" onClick={() => connectTo(u)}>
            {t("link.connect")}
          </button>
        </div>
      ))}
    </>
  );
}

/** A link by hand. `add`: opened next to the links already connected instead of replacing them. */
function ManualLink({ add, onDone }: { add?: boolean; onDone?: () => void }) {
  const { t } = useTranslation();
  const s = useApp();
  const init = parseLink(add ? "" : s.settings.lastLink);
  const [kind, setKind] = useState<LinkKind>(init.kind);
  const [host, setHost] = useState(init.kind === "tcp" ? init.host : "127.0.0.1");
  const [udpPort, setUdpPort] = useState(add ? nextUdpPort(useFleet.getState().links) : init.kind === "udp" ? init.port : "14550");
  const [tcpPort, setTcpPort] = useState(init.kind === "tcp" ? init.port : "5760");
  const [serial, setSerial] = useState(init.serial);
  const [baud, setBaud] = useState(init.baud);
  const [ports, setPorts] = useState<SerialPortInfo[]>([]);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (kind === "serial")
      void core.serialPorts().then((p) => {
        setPorts(p);
        if (!serial && p[0]) setSerial(p[0].name);
      });
  }, [kind, serial]);
  const url = kind === "udp" ? `udpin:0.0.0.0:${udpPort}` : kind === "tcp" ? `tcpout:${host}:${tcpPort}` : `serial:${serial}:${baud}`;
  return (
    <>
      <Row label={t("link.type")}>
        <div className="seg">
          {(["serial", "udp", "tcp"] as LinkKind[]).map((k) => (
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
      <div className="px-3 py-2">
        <button
          className="btn w-full gap-1.5"
          disabled={busy || (kind === "serial" && !serial)}
          onClick={async () => {
            setBusy(true);
            if (add) {
              try {
                await core.addLink(url);
                void refreshLinks();
                onDone?.();
              } catch (e) {
                useApp.getState().toast("error", errorText(e));
              }
            } else await connectTo(url);
            setBusy(false);
          }}
        >
          {add ? <Plus size={13} /> : <Cable size={13} />}
          {add ? t("uavlink.add") : t("link.connect")}
        </button>
      </div>
    </>
  );
}

// ---------------------------------------------------------------- demo

type SwarmLayout = "line" | "grid" | "circle";
/** The simulated swarm's last size and ground layout. */
const useSwarmPrefs = definePrefs("demoSwarm", { count: 5, layout: "line" as SwarmLayout, spacing: 12 });
const SWARM_COUNT = { min: 2, max: 20 };
const SWARM_SPACING = { min: 3, max: 50 };
const clampNum = (v: number, r: { min: number; max: number }) => Math.min(r.max, Math.max(r.min, Math.round(v)));

/** A number box that takes what is typed and clamps it on Enter or leaving the box. */
function DraftNumber({ value, range, onChange }: { value: number; range: { min: number; max: number }; onChange: (v: number) => void }) {
  const [draft, setDraft] = useState(String(value));
  const commit = () => {
    const n = Number(draft);
    const v = draft.trim() !== "" && Number.isFinite(n) ? clampNum(n, range) : value;
    setDraft(String(v));
    if (v !== value) onChange(v);
  };
  return (
    <input
      type="number"
      className="input h-7 w-12 num text-right px-1"
      min={range.min}
      max={range.max}
      value={draft}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => e.key === "Enter" && commit()}
    />
  );
}

function Demo() {
  const { t } = useTranslation();
  const swarm = useSwarmPrefs();
  const [more, setMore] = useState(false);
  return (
    <div className="px-3 pt-1 pb-2">
      <div className="flex gap-2">
        <button className="btn btn-primary flex-1 h-8" onClick={() => void startDemoMode()}>
          {t("demo.start")}
        </button>
        <button className="btn h-8 px-2" aria-expanded={more} title={t("link.moreSims")} onClick={() => setMore((m) => !m)}>
          <ChevronRight size={13} className={`transition-transform ${more ? "rotate-90" : ""}`} />
        </button>
      </div>
      <p className="pt-1.5 text-[10.5px] text-dim">{t("link.demoModeHelp")}</p>
      {more && (
        <>
          <p className="pt-2.5 pb-1 text-[10.5px] text-muted">{t("link.oneSim")}</p>
          <div className="flex gap-1.5 items-center">
            <button className="btn flex-1 h-7" onClick={() => void guardLinkChange(() => startSim(core.startDemo, "link.demoStarted"))}>
              {t("link.simArdu")}
            </button>
            <button className="btn flex-1 h-7" onClick={() => void guardLinkChange(() => startSim(core.startDemoPx4, "link.demoStarted"))}>
              {t("link.simPx4")}
            </button>
          </div>
          <div className="pt-2.5 pb-1 flex items-center gap-1.5 text-[10.5px] text-muted">
            {t("link.swarm")}
            <HelpTip text={t("link.swarmHelp")} />
          </div>
          <div className="flex flex-wrap gap-x-3 gap-y-1.5 items-center text-[11px] text-muted" data-swarm>
            <label className="flex items-center gap-1.5">
              {t("link.swarmDrones")}
              <DraftNumber value={swarm.count} range={SWARM_COUNT} onChange={(count) => swarm.set({ count })} />
            </label>
            <span className="seg" role="radiogroup" aria-label={t("link.swarmLayout")}>
              {(["line", "grid", "circle"] as SwarmLayout[]).map((l) => (
                <button key={l} role="radio" aria-checked={swarm.layout === l} data-on={swarm.layout === l} onClick={() => swarm.set({ layout: l })}>
                  {t(`link.layout.${l}`)}
                </button>
              ))}
            </span>
            <label className="flex items-center gap-1.5">
              {t("link.swarmSpacing")}
              <HelpTip text={t("link.swarmSpacingHelp")} />
              <DraftNumber value={swarm.spacing} range={SWARM_SPACING} onChange={(spacing) => swarm.set({ spacing })} />
              <span className="text-dim">m</span>
            </label>
          </div>
          <div className="pt-1.5">
            <button className="btn w-full h-7" onClick={() => void guardLinkChange(() => startSim(() => core.startDemoFleet(swarm.count, swarm.layout, swarm.spacing), "fleet.demoStarted"))}>
              {t("link.swarmStart", { count: swarm.count })}
            </button>
          </div>
          <div className="flex gap-1.5 items-center pt-1.5">
            <button className="btn flex-1 h-7" title={t("link.simBalloonHelp")} onClick={() => void guardLinkChange(() => startSim(() => core.startDemoFlight("balloon", 30), "link.demoStarted"))}>
              {t("link.simBalloon")}
            </button>
            <button className="btn flex-1 h-7" title={t("link.simRocketHelp")} onClick={() => void guardLinkChange(() => startSim(() => core.startDemoFlight("rocket", 1), "link.demoStarted"))}>
              {t("link.simRocket")}
            </button>
          </div>
        </>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- advanced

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

function Advanced() {
  return (
    <>
      <GroundStationSection />
      <StreamRatesSection />
      <SigningSection />
    </>
  );
}

// ---------------------------------------------------------------- drawer

/** Two ways to connect, side by side: a vehicle nearby, or a UAVcast drone anywhere. */
function ConnectTabs({ tab, onTab }: { tab: ConnectTab; onTab: (t: ConnectTab) => void }) {
  const { t } = useTranslation();
  const tabs = [
    { id: "nearby", icon: Usb, label: t("uavlink.tabNearby"), hint: t("uavlink.tabNearbyHint") },
    { id: "uavcast", icon: Globe, label: t("uavlink.tabUavcast"), hint: t("uavlink.tabUavcastHint") },
  ] as const;
  return (
    <div className="grid grid-cols-2 gap-1.5 px-3 pt-1 pb-2" role="tablist">
      {tabs.map(({ id, icon: Icon, label, hint }) => (
        <button
          key={id}
          role="tab"
          aria-selected={tab === id}
          className={`flex items-center gap-2 rounded-md border px-2.5 py-2 text-left transition-colors ${
            tab === id ? "border-primary bg-primary-soft text-fg" : "border-line bg-panel text-muted hover:bg-raised"
          }`}
          onClick={() => onTab(id)}
        >
          <Icon size={16} className={tab === id ? "text-primary shrink-0" : "shrink-0"} />
          <span className="min-w-0">
            <span className="block text-xs font-medium truncate">{label}</span>
            <span className="block text-[10.5px] text-dim truncate">{hint}</span>
          </span>
        </button>
      ))}
    </div>
  );
}

/** One column: the status card, then Connect (open while offline), your position, Demo and Advanced, which fold away. */
export function LinkDrawer() {
  const { t } = useTranslation();
  const connected = useApp((s) => s.connected);
  const manual = useFold(false);
  const sw = useFold(false);
  const demo = useFold(!connected);
  const you = useFold(false);
  const youSummary = useYourPositionSummary();
  const saved = useFold(false);
  const fleetsSummary = useSavedFleetsSummary();
  const adv = useFold(false);
  const tab = useApp((s) => s.settings.connectTab);
  const connect = (
    <>
      <ConnectTabs tab={tab} onTab={(id) => useApp.getState().setSettings({ connectTab: id })} />
      {tab === "uavcast" ? (
        <UavcastConnect />
      ) : (
        <>
          <FindVehicle />
          <RecentLinks />
          <Fold title={t("link.manual")} summary={t("link.manualSummary")} {...manual}>
            <ManualLink />
          </Fold>
        </>
      )}
    </>
  );
  return (
    <div className="pb-3">
      <StatusCard />
      {connected ? (
        <Fold title={t("link.switchTitle")} summary={t("link.switchSummary")} {...sw}>
          {connect}
        </Fold>
      ) : (
        <>
          <SectionTitle>{t("link.connectTitle")}</SectionTitle>
          {connect}
        </>
      )}
      <Fold title={t("fleets.title")} summary={fleetsSummary} {...saved}>
        <SavedFleetsSection />
      </Fold>
      <Fold title={t("follow.sectionTitle")} summary={youSummary} {...you}>
        <YourPositionSection />
      </Fold>
      <Fold title={t("link.demoTitle")} summary={t("link.demoSummary")} {...demo}>
        <Demo />
      </Fold>
      <Fold title={t("link.advanced")} summary={t("link.advancedSummary")} {...adv}>
        <Advanced />
      </Fold>
    </div>
  );
}
