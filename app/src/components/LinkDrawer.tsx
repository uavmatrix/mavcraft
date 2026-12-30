// The Connections drawer: what you are connected to, how to connect, the demo, and the
// link settings most people never touch (folded away under Advanced).
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Fold } from "./Fold";
import { useTranslation } from "react-i18next";
import { ResetSection } from "./ResetSection";
import { Cable, ChevronRight, Globe, Network, Plus, Radio, Search, Stethoscope, Trash2, Usb, Wifi, X } from "lucide-react";
import { core, type SerialPortInfo } from "../lib/core";
import { HelpTip } from "./HelpTip";
import { definePrefs } from "../lib/prefs";
import { autoDetect } from "../lib/actions";
import { connectAnother, connectTo } from "../lib/connectTo";
import { removeConnection } from "../lib/removeConnection";
import { guarded, guardLinkChange } from "../lib/safety";
import { applyGroundStationOrSay, stopsHeartbeat } from "../lib/groundStation";
import { useApp, type Settings as AppSettings } from "../lib/store";
import { startDemoMode, startSim } from "../lib/demo";
import { closeAddDrone, refreshLinks, useFleet } from "../lib/fleet";
import { Row, SectionTitle } from "./ParamControls";
import { SigningSection } from "./settings/SigningSection";
import { CotSection } from "./settings/CotSection";
import { StreamRatesSection } from "./settings/StreamRatesSection";
import { YourPositionSection, useYourPositionSummary } from "./YourPositionSection";
import { UavcastConnect, UavlinkLabel } from "./UavcastLink";
import { isMspLink, linkTransport } from "../lib/linkLabel";
import { manualUrl, type LinkKind } from "../lib/manualLink";
import { activeFilter, ConnectionRow, ConnectionSummary, ConnectionToolbar, linkMatches, linkText } from "./ConnectionList";
import { isUavlink, useDefaultBrand, nextUdpPort } from "../lib/uavlink";
import { NewVehicles } from "./NewVehicles";
import { SaveFleetButton, SavedFleetsSection, useSavedFleetsSummary } from "./SavedFleets";
import { forgetLoadedFleet, isReplayLink, useReopen } from "../lib/savedFleets";
import { openLinkDoctor } from "../lib/linkDoctor";
import { isMobile } from "../lib/platform";

type ConnectTab = "nearby" | "uavcast";


/** `msp`: an INAV or Betaflight board (MSP over serial or TCP, never UDP). */
function parseLink(url: string): { kind: LinkKind; host: string; port: string; serial: string; baud: string; msp: boolean } {
  const msp = isMspLink(url);
  const d = { kind: "udp" as LinkKind, host: "0.0.0.0", port: "14550", serial: "", baud: "57600", msp };
  const m = linkTransport(url).match(/^(\w+):(.*):(\d+)$/);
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
  const plain =
    p.kind === "serial" ? t("link.label.serial", { port: p.serial, baud: p.baud }) : p.kind === "tcp" ? t("link.label.tcp", { host: p.host, port: p.port }) : t("link.label.udp", { port: p.port });
  const text = p.msp ? t("link.label.msp", { link: plain }) : plain;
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

// ---------------------------------------------------------------- status

/** What we are connected to: a summary, the toolbar and one compact row per link. */
function StatusCard() {
  const { t } = useTranslation();
  const s = useApp();
  const vehicles = useFleet((f) => f.vehicles);
  const links = useFleet((f) => f.links);
  const reopen = useReopen();
  const [filter, setFilter] = useState("");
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
  const shown = links.length ? links : s.linkUrl ? [s.linkUrl] : [];
  // With fewer links the box goes away, and so does what was typed in it.
  const q = activeFilter(filter, shown.length);
  if (filter && !q) setFilter("");
  const rows = shown.filter((u) => linkMatches(q, u, vehicles.filter((v) => v.link === u), linkText(u)));
  // Not during a log replay: the live links come back by themselves when it ends.
  const notOpen = reopen.restoring || shown.some(isReplayLink) ? [] : reopen.pending.filter((u) => !shown.includes(u) && linkMatches(q, u, [], linkText(u)));
  return (
    <div className="m-3 rounded-md border border-line bg-raised/40 overflow-hidden border-s-2 border-l-primary">
      <ConnectionSummary links={shown} />
      {!s.demo && (
        <>
          <ConnectionToolbar count={shown.length} filter={filter} onFilter={setFilter} tools={<SaveFleetButton />} />
          <AddDrone />
          {rows.map((u) => (
            <ConnectionRow key={u} url={u} removable={shown.length > 1} />
          ))}
          {notOpen.map((u) => (
            <NotOpenRow key={u} url={u} />
          ))}
          <NewVehicles />
          {q && !rows.length && !notOpen.length && <p className="px-3 py-2 text-[10.5px] text-dim">{t("connections.noMatch")}</p>}
        </>
      )}
    </div>
  );
}

/** A link from last time that did not open, because the drone was off for example: try it again, or forget it. */
function NotOpenRow({ url }: { url: string }) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  const again = async () => {
    setBusy(true);
    if (await connectAnother(url, true)) void refreshLinks();
    setBusy(false);
  };
  return (
    <div className="flex items-center gap-2 ps-3 pe-1.5 py-1.5 border-b border-line/60" data-not-open={url}>
      <LinkLabel url={url} sub={t("link.notConnected")} />
      <button className="btn btn-ghost h-6 w-6 p-0" title={t("connections.remove")} aria-label={`${t("connections.remove")}: ${linkText(url)}`} onClick={() => void removeConnection(url)}>
        <Trash2 size={12} />
      </button>
      <button className="btn h-6" disabled={busy} onClick={() => void again()}>
        {t("link.connect")}
      </button>
    </div>
  );
}

/** A phone's screen ends above the form: it opens scrolled to it. */
const toTop = (el: HTMLElement | null) => {
  if (isMobile) el?.scrollIntoView({ block: "start" });
};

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
  // A `uavcast-link:` deep link waits: show its Connect ID, on the UAVcast tab.
  // Only when the panel opens or the drawer does, so a panel the user already
  // has open (perhaps typing another connection) is left alone.
  const prefill = useFleet((f) => f.addDronePrefill);
  // UAVcast first when a drone is already on the direct link.
  const [tab, setTab] = useState<ConnectTab>(() => (prefill || links.some(isUavlink) ? "uavcast" : lastTab));
  useEffect(() => {
    if (useFleet.getState().addDronePrefill) useFleet.getState().set({ addDrone: true });
  }, []);
  const wasOpen = useRef(open);
  useEffect(() => {
    if (open && !wasOpen.current && prefill) setTab("uavcast");
    wasOpen.current = open;
  }, [open, prefill]);
  if (!open) return null;
  return (
    <div ref={toTop} className="border-b border-line/60 bg-panel/60" data-add-drone>
      <div className="flex items-center gap-2 px-3 pt-2 pb-1">
        <Plus size={13} className="text-primary shrink-0" />
        <b className="flex-1 text-xs">{t("uavlink.addTitle")}</b>
        <button className="btn btn-ghost h-6 w-6 p-0" title={t("common.close")} onClick={closeAddDrone}>
          <X size={12} />
        </button>
      </div>
      <ConnectTabs tab={tab} onTab={setTab} />
      {tab === "uavcast" ? (
        <UavcastConnect onDone={closeAddDrone} />
      ) : (
        <>
          <p className="px-3 pb-1 text-[10.5px] text-dim">{t("uavlink.addLocalHelp")}</p>
          <ManualLink add onDone={closeAddDrone} />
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
            forgetLoadedFleet();
            if (useApp.getState().connected) await core.disconnect().catch(() => {});
            useApp.getState().set({ connected: false });
            await autoDetect();
          })
        }
      >
        <Search size={13} />
        {s.searching ? t("link.searching") : t("link.autoDetect")}
      </button>
      <p className="pt-1.5 text-[10.5px] text-dim">{t(isMobile ? "link.autoHelpMobile" : "link.autoHelp")}</p>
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
          <button className="btn btn-ghost h-6 w-6 p-0" title={t("connections.remove")} aria-label={`${t("connections.remove")}: ${linkText(u)}`} onClick={() => void removeConnection(u)}>
            <Trash2 size={12} />
          </button>
          <button className="btn h-6" onClick={() => connectTo(u)}>
            {t("link.connect")}
          </button>
        </div>
      ))}
    </>
  );
}

const BAUDS = ["9600", "19200", "38400", "57600", "115200", "230400", "460800", "921600"];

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
  const [msp, setMsp] = useState(init.msp);
  const [ports, setPorts] = useState<SerialPortInfo[]>([]);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (kind === "serial")
      void core.serialPorts().then((p) => {
        setPorts(p);
        // The last port may be gone (adapter unplugged, another COM number):
        // the list would show the first port while Connect opened the old one.
        // Checked against the selection now, not when the list was asked for.
        setSerial((cur) => (p.some((x) => x.name === cur) ? cur : (p[0]?.name ?? "")));
      });
  }, [kind]);
  const url = manualUrl({ kind, msp, host, tcpPort, udpPort, serial, baud });
  return (
    <>
      <Row label={t("link.type")}>
        <div className="seg">
          {/* Phones and tablets reach a vehicle over the network only. */}
          {(isMobile ? (["udp", "tcp"] as LinkKind[]) : (["serial", "udp", "tcp"] as LinkKind[])).map((k) => (
            <button key={k} data-on={kind === k} onClick={() => setKind(k)}>
              {t(`link.kinds.${k}`)}
            </button>
          ))}
        </div>
      </Row>
      {kind !== "udp" && (
        <Row label={t("link.protocol")} help={msp ? t("link.mspHelp") : undefined}>
          <div className="seg">
            {([false, true] as const).map((m) => (
              <button key={String(m)} data-on={msp === m} onClick={() => setMsp(m)}>
                {t(m ? "link.protocols.msp" : "link.protocols.mavlink")}
              </button>
            ))}
          </div>
        </Row>
      )}
      {kind === "udp" && (
        <Row label={t("link.listenPort")} help={t("link.udpHelp")}>
          <input className="input w-24 num text-end" value={udpPort} onChange={(e) => setUdpPort(e.target.value)} />
        </Row>
      )}
      {kind === "tcp" && (
        <>
          <Row label={t("link.host")}>
            <input className="input w-40 num" value={host} onChange={(e) => setHost(e.target.value)} />
          </Row>
          <Row label={t("link.port")} help={t("link.tcpHelp")}>
            <input className="input w-24 num text-end" value={tcpPort} onChange={(e) => setTcpPort(e.target.value)} />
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
              {/* A saved rate off the usual list (1500000) is listed too, so the box shows what Connect uses. */}
              {[...new Set([...BAUDS, baud])].map((b) => (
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
              // Added for a vehicle: the first one heard there joins by itself.
              if (await connectAnother(url, true)) {
                void refreshLinks();
                onDone?.();
              }
            } else await connectTo(url);
            setBusy(false);
          }}
        >
          {add ? <Plus size={13} /> : <Cable size={13} />}
          {add ? t("uavlink.add") : t("link.connect")}
        </button>
        <button
          className="btn btn-ghost w-full h-6 mt-1 gap-1.5 text-[11px] text-muted"
          disabled={kind === "serial" && !serial}
          title={t("doctor.checkHelp")}
          onClick={() => openLinkDoctor(url)}
          data-check-link
        >
          <Stethoscope size={12} />
          {t("doctor.checkThis")}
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
      className="input h-7 w-12 num text-end px-1"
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
  // Follow the settings when they change elsewhere (Reset to defaults, another window).
  useEffect(() => setSysidDraft(String(s.settings.gcsSysid)), [s.settings.gcsSysid]);
  useEffect(() => setHostDraft(s.settings.mavForwardHost), [s.settings.mavForwardHost]);
  // Any drone, not only the active one: our system ID and heartbeat go to all of them.
  const flying = useFleet((f) => f.vehicles.some((v) => v.armed));
  const armed = flying || !!s.t?.armed;
  const apply = () => void applyGroundStationOrSay();
  // Asks first when an armed vehicle would stop hearing our heartbeat. False when cancelled.
  const set = (p: Partial<AppSettings>) =>
    guarded({ kind: "ownHeartbeat" }, armed && stopsHeartbeat(s.settings, { ...s.settings, ...p }), () => {
      s.setSettings(p);
      apply();
    });
  // The question takes the focus from the box, which commits it again.
  const asking = useRef(false);
  const commitSysid = async () => {
    if (asking.current) return;
    // An emptied or invalid box keeps the current ID: Number("") is 0, which
    // used to become 1, the ID most autopilots use themselves.
    const n = sysidDraft.trim() === "" ? NaN : Math.round(Number(sysidDraft));
    const v = Number.isFinite(n) ? Math.min(255, Math.max(1, n)) : s.settings.gcsSysid;
    setSysidDraft(String(v));
    if (v === s.settings.gcsSysid) return;
    asking.current = true;
    if (!(await set({ gcsSysid: v }))) setSysidDraft(String(s.settings.gcsSysid));
    asking.current = false;
  };
  const commitHost = () => {
    const v = hostDraft.trim();
    setHostDraft(v);
    if (v && v !== s.settings.mavForwardHost) void set({ mavForwardHost: v });
  };
  return (
    <>
      <SectionTitle doc="groundStation">{t("groundStation.title")}</SectionTitle>
      <Row label={t("groundStation.sysid")} help={t("groundStation.sysidHelp")}>
        <input
          className="input w-20 num text-end"
          type="number"
          min={1}
          max={255}
          value={sysidDraft}
          onChange={(e) => setSysidDraft(e.target.value)}
          onBlur={() => void commitSysid()}
          onKeyDown={(e) => e.key === "Enter" && void commitSysid()}
        />
      </Row>
      <Row label={t("groundStation.heartbeat")} help={t("groundStation.heartbeatHelp")}>
        <div className="seg">
          <button data-on={s.settings.gcsHeartbeat} onClick={() => void set({ gcsHeartbeat: true })}>
            {t("common.on")}
          </button>
          <button data-on={!s.settings.gcsHeartbeat} onClick={() => void set({ gcsHeartbeat: false })}>
            {t("common.off")}
          </button>
        </div>
      </Row>
      <Row label={t("groundStation.viewOnly")} help={t("groundStation.viewOnlyHelp")}>
        <div className="seg" data-view-only-setting>
          <button data-on={s.settings.viewOnly} onClick={() => void set({ viewOnly: true })}>
            {t("common.on")}
          </button>
          <button data-on={!s.settings.viewOnly} onClick={() => void set({ viewOnly: false })}>
            {t("common.off")}
          </button>
        </div>
      </Row>
      {/* View only stays as it is: a reset never makes the controls live again.
          Not while any drone is armed: another system ID can trip its GCS failsafe. */}
      <ResetSection app={["gcsSysid", "gcsHeartbeat"]} after={apply} disabled={armed} />
      <SectionTitle doc="forwarding">{t("groundStation.forwarding")}</SectionTitle>
      <Row label={t("groundStation.forwardEnable")} help={t("groundStation.forwardHelp")}>
        <div className="seg">
          <button data-on={s.settings.mavForward} onClick={() => void set({ mavForward: true })}>
            {t("common.on")}
          </button>
          <button data-on={!s.settings.mavForward} onClick={() => void set({ mavForward: false })}>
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
      <ResetSection app={["mavForward", "mavForwardHost"]} after={apply} />
    </>
  );
}

function Advanced() {
  return (
    <>
      <GroundStationSection />
      <CotSection />
      <StreamRatesSection />
      <SigningSection />
    </>
  );
}

// ---------------------------------------------------------------- drawer

/** Two ways to connect, side by side: a vehicle nearby, or a UAVcast drone anywhere. */
function ConnectTabs({ tab, onTab }: { tab: ConnectTab; onTab: (t: ConnectTab) => void }) {
  const { t } = useTranslation();
  const brand = useDefaultBrand();
  const tabs = [
    { id: "nearby", icon: isMobile ? Wifi : Usb, label: t("uavlink.tabNearby"), hint: t(isMobile ? "uavlink.tabNearbyHintMobile" : "uavlink.tabNearbyHint") },
    { id: "uavcast", icon: Globe, label: t("uavlink.tabUavcast", { brand }), hint: t("uavlink.tabUavcastHint") },
  ] as const;
  return (
    <div className="grid grid-cols-2 gap-1.5 px-3 pt-1 pb-2" role="tablist">
      {tabs.map(({ id, icon: Icon, label, hint }) => (
        <button
          key={id}
          role="tab"
          aria-selected={tab === id}
          className={`flex items-center gap-2 rounded-md border px-2.5 py-2 text-start transition-colors ${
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
  // The "Add vehicle" panel is there then, and a connect link's ID is for it.
  const adding = useApp((s) => s.connected && !s.demo);
  const youSummary = useYourPositionSummary();
  const fleetsSummary = useSavedFleetsSummary();
  const tab = useApp((s) => s.settings.connectTab);
  const connect = (
    <>
      <ConnectTabs tab={tab} onTab={(id) => useApp.getState().setSettings({ connectTab: id })} />
      {tab === "uavcast" ? (
        <UavcastConnect takesLink={!adding} />
      ) : (
        <>
          <FindVehicle />
          <RecentLinks />
          <Fold id="manual" title={t("link.manual")} summary={t(isMobile ? "link.manualSummaryMobile" : "link.manualSummary")}>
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
        <Fold id="switch" title={t("link.switchTitle")} summary={t("link.switchSummary")}>
          {connect}
        </Fold>
      ) : (
        <Fold id="connect" defaultOpen title={t("link.connectTitle")}>
          {connect}
        </Fold>
      )}
      <Fold id="fleets" title={t("fleets.title")} summary={fleetsSummary}>
        <SavedFleetsSection />
      </Fold>
      <Fold id="you" title={t("follow.sectionTitle")} summary={youSummary}>
        <YourPositionSection />
      </Fold>
      <Fold id="demo" title={t("link.demoTitle")} summary={t("link.demoSummary")}>
        <Demo />
      </Fold>
      <Fold id="advanced" title={t("link.advanced")} summary={t("link.advancedSummary")}>
        <Advanced />
      </Fold>
    </div>
  );
}
