// Tools › Link Doctor: pick a serial port, UDP port or TCP address, run the
// checks, and read what was found with how to fix it. A link that works gets
// a Connect button with the settings that worked (port, baud, protocol).
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { AlertTriangle, Cable, Check, CheckCircle2, ChevronRight, Copy, Info, Loader2, Plus, RefreshCw, Stethoscope, XCircle } from "lucide-react";
import { core, type SerialPortInfo } from "../../lib/core";
import { connectTo } from "../../lib/connectTo";
import { errorText } from "../../lib/actions";
import { refreshLinks, useFleet } from "../../lib/fleet";
import { guardLinkChange } from "../../lib/safety";
import { isMobile } from "../../lib/platform";
import { revealSetting } from "../../lib/settingsIndex";
import { openTools } from "../../lib/tools";
import { useApp } from "../../lib/store";
import {
  actionFor,
  cancelDoctor,
  fixKey,
  formTarget,
  reportText,
  runDoctor,
  sortFindings,
  usbId,
  useDoctor,
  vehicleName,
  verdict,
  type DoctorKind,
  type DoctorReport,
  type Finding,
  type Level,
} from "../../lib/linkDoctor";
import { Header } from "./common";

const BAUDS = ["57600", "115200", "921600", "460800", "230400", "38400", "19200", "9600", "500000", "1500000"];

const ICON: Record<Level, typeof Info> = { ok: CheckCircle2, info: Info, warn: AlertTriangle, error: XCircle };
const TONE: Record<Level, string> = { ok: "text-ok", info: "text-dim", warn: "text-warn", error: "text-bad" };

/** Values a finding's text uses, with the vehicle's name worked out. */
function textArgs(t: TFunction, f: Finding, r: DoctorReport): Record<string, string> {
  const a: Record<string, string> = { ...f.args };
  if (f.code === "vehicleFound") a.name = vehicleName(Number(a.type), Number(a.autopilot));
  if (f.code === "isMsp") a.variant = a.variant ? t("doctor.variant", { variant: a.variant }) : "";
  if (f.code === "udpSilent" && !a.ip) a.ip = t("doctor.thisComputer");
  if (!a.port && r.target.kind === "serial") a.port = r.target.port;
  return a;
}

export function findingTitle(t: TFunction, f: Finding, r: DoctorReport) {
  return t(`doctor.f.${f.code}.title`, textArgs(t, f, r));
}

function Form() {
  const { t } = useTranslation();
  const form = useDoctor((s) => s.form);
  const setForm = useDoctor((s) => s.setForm);
  const running = useDoctor((s) => s.running);
  const [ports, setPorts] = useState<SerialPortInfo[]>([]);
  const loadPorts = () =>
    void core
      .serialPorts()
      .then((p) => {
        setPorts(p);
        const cur = useDoctor.getState().form.port;
        if (!cur && p[0]) setForm({ port: p[0].name });
      })
      .catch(() => setPorts([]));
  useEffect(() => {
    if (form.kind === "serial") loadPorts();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [form.kind]);
  const target = formTarget(form);
  return (
    <div className="rounded-md border border-line bg-raised/40 p-3 space-y-2.5" data-doctor-form>
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-[11px] text-muted w-20">{t("link.type")}</span>
        <div className="seg">
          {(["serial", "udp", "tcp", "udpout"] as DoctorKind[]).filter((k) => !isMobile || k !== "serial").map((k) => (
            <button key={k} data-on={form.kind === k} disabled={running} onClick={() => setForm({ kind: k })}>
              {t(`doctor.kinds.${k}`)}
            </button>
          ))}
        </div>
      </div>
      {form.kind === "serial" && (
        <>
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-[11px] text-muted w-20">{t("link.serialPort")}</span>
            {/* Typed or picked: ports the system doesn't list (by-id links, virtual ports) can be checked too. */}
            <input className="input w-72" list="doctor-ports" value={form.port} disabled={running} placeholder={t("link.noPorts")} onChange={(e) => setForm({ port: e.target.value })} data-doctor-port />
            <datalist id="doctor-ports">
              {ports.map((p) => (
                <option key={p.name} value={p.name}>
                  {p.description}
                </option>
              ))}
            </datalist>
            <button className="btn btn-ghost h-7 w-7 p-0" title={t("doctor.refreshPorts")} disabled={running} onClick={loadPorts}>
              <RefreshCw size={13} />
            </button>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-[11px] text-muted w-20">{t("link.baud")}</span>
            <select className="input w-44 num" value={form.baud} disabled={running} onChange={(e) => setForm({ baud: e.target.value })} data-doctor-baud>
              <option value="">{t("doctor.anyBaud")}</option>
              {[...new Set([...BAUDS, ...(form.baud ? [form.baud] : [])])].map((b) => (
                <option key={b} value={b}>
                  {b}
                </option>
              ))}
            </select>
            <span className="text-[10.5px] text-dim">{t("doctor.baudHelp")}</span>
          </div>
        </>
      )}
      {form.kind === "udp" && (
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-[11px] text-muted w-20">{t("link.listenPort")}</span>
          <input className="input w-24 num text-end" data-doctor-udpport value={form.udpPort} disabled={running} onChange={(e) => setForm({ udpPort: e.target.value })} />
          <span className="text-[10.5px] text-dim">{t("doctor.udpHelp")}</span>
        </div>
      )}
      {(form.kind === "tcp" || form.kind === "udpout") && (
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-[11px] text-muted w-20">{t("link.host")}</span>
          <input className="input w-44 num" data-doctor-host value={form.host} disabled={running} onChange={(e) => setForm({ host: e.target.value })} />
          <span className="text-[11px] text-muted">{t("link.port")}</span>
          <input className="input w-20 num text-end" data-doctor-tcpport value={form.tcpPort} disabled={running} onChange={(e) => setForm({ tcpPort: e.target.value })} />
          <span className="text-[10.5px] text-dim">{t(form.kind === "tcp" ? "doctor.tcpHelp" : "doctor.udpoutHelp")}</span>
        </div>
      )}
      <div className="flex items-center gap-2 pt-1">
        <button className="btn btn-primary h-8 gap-1.5" disabled={!target || running} onClick={() => void runDoctor()} data-doctor-run>
          {running ? <Loader2 size={13} className="animate-spin" /> : <Stethoscope size={13} />}
          {running ? t("doctor.running") : t("doctor.run")}
        </button>
        {running && (
          <button className="btn h-8" onClick={cancelDoctor}>
            {t("common.cancel")}
          </button>
        )}
        <Running />
      </div>
    </div>
  );
}

/** "Listening at 57600 baud… 4 s" while the checks run. */
function Running() {
  const { t } = useTranslation();
  const running = useDoctor((s) => s.running);
  const p = useDoctor((s) => s.progress);
  const startedAt = useDoctor((s) => s.startedAt);
  const [, tick] = useState(0);
  useEffect(() => {
    if (!running) return;
    const id = setInterval(() => tick((n) => n + 1), 500);
    return () => clearInterval(id);
  }, [running]);
  if (!running) return null;
  const secs = Math.floor((Date.now() - startedAt) / 1000);
  return (
    <span className="text-[11px] text-muted" data-doctor-progress>
      {t(`doctor.step.${p?.step ?? "open"}`, { baud: p?.baud ?? "" })} <span className="num text-dim">{t("doctor.seconds", { count: secs })}</span>
    </span>
  );
}

function Verdict({ r }: { r: DoctorReport }) {
  const { t } = useTranslation();
  const connected = useApp((s) => s.connected);
  const open = useFleet((s) => s.links);
  const v = verdict(r);
  // A problem with only warnings (link in use) is amber, not red.
  const mild = v === "problem" && !r.findings.some((f) => f.level === "error");
  const tone = v === "works" ? "border-l-ok" : v === "cancelled" ? "border-l-line" : mild ? "border-l-warn" : "border-l-bad";
  const Icon = v === "works" ? CheckCircle2 : v === "cancelled" ? Info : mild ? AlertTriangle : XCircle;
  const iconTone = v === "works" ? "text-ok" : v === "cancelled" ? "text-dim" : mild ? "text-warn" : "text-bad";
  const already = !!r.connect && open.includes(r.connect);
  const add = async () => {
    if (!r.connect) return;
    try {
      await core.addLink(r.connect, true);
      void refreshLinks();
      useApp.getState().toast("ok", t("doctor.added"));
    } catch (e) {
      useApp.getState().toast("error", errorText(e));
    }
  };
  return (
    <div className={`rounded-md border border-line border-s-4 ${tone} bg-raised/40 px-3 py-2.5 flex items-start gap-2.5`} data-doctor-verdict={v}>
      <Icon size={18} className={`shrink-0 mt-0.5 ${iconTone}`} />
      <div className="flex-1 min-w-0">
        <b className="block text-sm">{t(`doctor.verdict.${v}`)}</b>
        <span className="block text-[11px] text-muted">
          {r.connect ? t("doctor.connectWith", { url: r.connect }) : t(`doctor.verdictHelp.${v}`)}
        </span>
      </div>
      {already && (
        <span className="shrink-0 self-center text-[11px] text-ok" data-doctor-open>
          {t("doctor.alreadyOpen")}
        </span>
      )}
      {r.connect && !already && (
        <div className="flex gap-1.5 shrink-0">
          {connected && (
            <button className="btn h-8 gap-1.5" onClick={() => void add()} title={t("doctor.addHelp")}>
              <Plus size={13} />
              {t("doctor.add")}
            </button>
          )}
          <button className="btn btn-primary h-8 gap-1.5" onClick={() => void connectTo(r.connect!)} data-doctor-connect>
            <Cable size={13} />
            {t("link.connect")}
          </button>
        </div>
      )}
    </div>
  );
}

function ActionButton({ f }: { f: Finding }) {
  const { t } = useTranslation();
  const a = actionFor(f.code);
  if (!a) return null;
  const go = () => {
    const s = useApp.getState();
    if (a === "signing" || a === "groundId" || a === "yourPosition") {
      s.showDrawer("link");
      revealSetting(t(a === "signing" ? "signing.title" : a === "groundId" ? "groundStation.sysid" : "follow.sectionTitle"));
    } else if (a === "radio") openTools("radio");
    else if (a === "firmware") openTools("firmware");
    else if (a === "pauseAndTest") void guardLinkChange(() => runDoctor(true));
  };
  return (
    <button className="btn h-7 mt-1.5" onClick={go} data-doctor-action={a}>
      {t(`doctor.action.${a}`)}
    </button>
  );
}

function FindingRow({ f, r }: { f: Finding; r: DoctorReport }) {
  const { t } = useTranslation();
  const Icon = ICON[f.level];
  const args = textArgs(t, f, r);
  const why = t(`doctor.f.${f.code}.why`, { ...args, defaultValue: "" });
  const fix = t(fixKey(f), { ...args, defaultValue: "" });
  return (
    <li className="flex gap-2.5 px-3 py-2.5 border-b border-line/60 last:border-b-0" data-finding={f.code}>
      <Icon size={15} className={`shrink-0 mt-0.5 ${TONE[f.level]}`} />
      <div className="flex-1 min-w-0">
        <b className="block text-[12.5px]">{t(`doctor.f.${f.code}.title`, args)}</b>
        {why && <p className="text-[11.5px] text-muted mt-0.5">{why}</p>}
        {fix && (
          <div className="mt-1.5">
            <span className="text-[10.5px] font-semibold text-dim uppercase tracking-wider">{t("doctor.howToFix")}</span>
            <ul className="list-disc ps-4 text-[11.5px] text-fg/90 space-y-0.5">
              {fix.split("\n").map((l) => (
                <li key={l}>{l}</li>
              ))}
            </ul>
          </div>
        )}
        <ActionButton f={f} />
      </div>
    </li>
  );
}

function Details({ r }: { r: DoctorReport }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const tr = r.traffic;
  const copy = () => {
    void navigator.clipboard?.writeText(reportText(r, (f) => findingTitle(t, f, r))).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1200);
    });
  };
  return (
    <div className="rounded-md border border-line">
      <div className="flex items-center">
        <button className="flex-1 flex items-center gap-1.5 px-3 h-8 text-xs text-muted hover:text-fg" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
          <ChevronRight size={13} className={`transition-transform ${open ? "rotate-90" : ""}`} />
          {t("doctor.details")}
          <span className="text-dim num">· {t("doctor.took", { s: (r.tookMs / 1000).toFixed(1) })}</span>
        </button>
        <button className="btn btn-ghost h-7 gap-1.5 me-1.5 text-[11px]" onClick={copy}>
          {copied ? <Check size={12} className="text-ok" /> : <Copy size={12} />}
          {copied ? t("doctor.copied") : t("doctor.copy")}
        </button>
      </div>
      {open && (
        <div className="px-3 pb-3 space-y-2.5 text-[11.5px]" data-doctor-details>
          {r.device && (
            <div>
              <h5 className="text-[10.5px] font-semibold text-dim uppercase tracking-wider">{t("doctor.device")}</h5>
              <p>
                {t(`doctor.deviceKind.${r.device.kind}`)}
                {r.device.product && ` · ${r.device.product}`}
                {r.device.chip && ` · ${r.device.chip}`}
                {usbId(r.device) && <span className="num text-dim"> · USB {usbId(r.device)}</span>}
              </p>
            </div>
          )}
          {r.attempts.length > 0 && (
            <table className="w-full text-start num">
              <thead className="text-dim text-[10.5px]">
                <tr>
                  <th className="text-start font-normal">{t("doctor.col.baud")}</th>
                  <th className="text-start font-normal">{t("doctor.col.heard")}</th>
                  <th className="text-end font-normal">{t("doctor.col.bytes")}</th>
                  <th className="text-end font-normal">{t("doctor.col.frames")}</th>
                  <th className="text-end font-normal">{t("doctor.col.time")}</th>
                </tr>
              </thead>
              <tbody>
                {r.attempts.map((a, i) => (
                  <tr key={i} className="border-t border-line/50">
                    <td>{a.baud ?? "–"}</td>
                    <td>
                      {t(`doctor.protocol.${a.protocol}`)}
                      {a.poked && <span className="text-dim"> · {t("doctor.poked")}</span>}
                    </td>
                    <td className="text-end">{a.bytes}</td>
                    <td className="text-end">{a.frames}</td>
                    <td className="text-end">{(a.ms / 1000).toFixed(1)} s</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {tr && tr.mavV1 + tr.mavV2 > 0 && (
            <div>
              <h5 className="text-[10.5px] font-semibold text-dim uppercase tracking-wider">MAVLink</h5>
              <p className="num">{t("doctor.mavStats", { v1: tr.mavV1, v2: tr.mavV2, bad: tr.mavBadCrc, signed: tr.mavSigned })}</p>
              <ul className="num">
                {tr.heartbeats.map((h) => (
                  <li key={`${h.sysid}/${h.compid}/${h.mavType}/${h.autopilot}`}>
                    {h.sysid}/{h.compid} · {vehicleName(h.mavType, h.autopilot)} · {t("doctor.heartbeats", { count: h.count })}
                    {h.signed && ` · ${t("doctor.signed")}`}
                  </li>
                ))}
              </ul>
            </div>
          )}
          {r.senders.length > 0 && (
            <div>
              <h5 className="text-[10.5px] font-semibold text-dim uppercase tracking-wider">{t("doctor.senders")}</h5>
              <ul className="num">
                {r.senders.map((s) => (
                  <li key={s.addr}>
                    {s.addr} · {t("doctor.packets", { count: s.packets })}
                  </li>
                ))}
              </ul>
            </div>
          )}
          {r.sik && (
            <div>
              <h5 className="text-[10.5px] font-semibold text-dim uppercase tracking-wider">{t("doctor.sik")}</h5>
              <p>
                {r.sik.banner} · NetID {r.sik.netid ?? "?"} · {r.sik.baud} · {t(r.sik.remote ? "doctor.remoteYes" : "doctor.remoteNo")}
              </p>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/** Ports on this computer when the asked-for one is gone: one click checks another. */
function OtherPorts({ r }: { r: DoctorReport }) {
  const { t } = useTranslation();
  if (!r.ports.length) return null;
  return (
    <div className="rounded-md border border-line px-3 py-2">
      <h5 className="text-[10.5px] font-semibold text-dim uppercase tracking-wider pb-1">{t("doctor.portsHere")}</h5>
      <div className="flex flex-wrap gap-1.5">
        {r.ports.map((p) => (
          <button
            key={p}
            className="btn h-7 num"
            onClick={() => {
              useDoctor.getState().setForm({ kind: "serial", port: p });
              void runDoctor();
            }}
          >
            {p}
          </button>
        ))}
      </div>
    </div>
  );
}

export function LinkDoctorPage() {
  const { t } = useTranslation();
  const report = useDoctor((s) => s.report);
  const error = useDoctor((s) => s.error);
  return (
    <div data-link-doctor>
      <Header title={t("tools.pages.doctor")} />
      <div className="p-4 max-w-3xl space-y-3">
        <p className="text-[11.5px] text-muted">{t("doctor.intro")}</p>
        <Form />
        {error && <p className="text-[11.5px] text-bad">{error}</p>}
        {report && (
          <>
            <Verdict r={report} />
            {report.findings.length > 0 && (
              <ul className="rounded-md border border-line bg-panel/40" data-doctor-findings>
                {sortFindings(report.findings).map((f, i) => (
                  <FindingRow key={`${f.code}-${i}`} f={f} r={report} />
                ))}
              </ul>
            )}
            <OtherPorts r={report} />
            <Details r={report} />
          </>
        )}
      </div>
    </div>
  );
}
