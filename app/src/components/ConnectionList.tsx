// The connected part of the Connections drawer: a summary with counts, a toolbar
// (filter, Add vehicle) and one compact row per open link. Built to stay calm
// with many vehicles: two short lines per link, actions as icon buttons, and
// only a row that needs you (approval code, error) grows.
import { useEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Check, Copy, Globe, LayoutDashboard, MoreHorizontal, Network, Plus, Radio, Search, Usb, Video, X } from "lucide-react";
import i18n from "../i18n";
import { core, type FleetVehicle } from "../lib/core";
import { run } from "../lib/actions";
import { guard, guarded } from "../lib/safety";
import { useApp } from "../lib/store";
import { useFleet, vehicleColor, vehicleName } from "../lib/fleet";
import { makeMain } from "../lib/video";
import { UAVLINK_PREFIX, droneName, useUavlink, isUavlink, linkSummary, noTelemetry, useUavLinkFor, type UavLink } from "../lib/uavlink";
import { UavlinkDetails } from "./UavcastLink";
import { forgetOpenLinks } from "../lib/savedFleets";

type Tone = "ok" | "warn" | "bad";
const DOT: Record<Tone, string> = { ok: "bg-ok", warn: "bg-warn", bad: "bg-bad" };
const KIND_ICON = { udp: Radio, tcp: Network, serial: Usb, uav: Globe } as const;

/** Links with this many rows or more get a filter box. */
const FILTER_FROM = 5;

export function linkKind(url: string): keyof typeof KIND_ICON {
  if (url.startsWith(UAVLINK_PREFIX)) return "uav";
  if (url.startsWith("serial:")) return "serial";
  if (url.startsWith("tcp")) return "tcp";
  return "udp";
}

/** "COM5 · 115200 baud", "UDP · port 14550", "Survey quad". */
export function linkText(url: string): string {
  const t = i18n.t.bind(i18n);
  if (url.startsWith(UAVLINK_PREFIX)) return droneName(url.slice(UAVLINK_PREFIX.length));
  const m = url.match(/^(\w+):(.*):(\d+)$/);
  if (!m) return url;
  if (m[1] === "serial") return t("link.label.serial", { port: m[2], baud: m[3] });
  if (m[1].startsWith("tcp")) return t("link.label.tcp", { host: m[2], port: m[3] });
  return t("link.label.udp", { port: m[3] });
}

/** How one link is doing, worst first: the vehicle's data, then the link itself. */
export function linkTone(on: Pick<FleetVehicle, "health">[], uav: UavLink | undefined, isUav: boolean): Tone {
  if (isUav) {
    if (!uav || uav.state === "connecting" || uav.access === "pending") return "warn";
    if (uav.access === "denied") return "bad";
    if (noTelemetry(uav)) return "warn";
  }
  if (on.some((v) => v.health === "lost")) return "bad";
  if (!on.length || on.some((v) => v.health === "stale")) return "warn";
  return "ok";
}

// ---------------------------------------------------------------- summary

/** "Connected · 8 vehicles", the counts that matter, and Disconnect (all). */
export function ConnectionSummary({ links }: { links: string[] }) {
  const { t } = useTranslation();
  const s = useApp();
  const vehicles = useFleet((f) => f.vehicles);
  const uavs = useUavlink((u) => u.links);
  const tones = links.map((u) =>
    linkTone(
      vehicles.filter((v) => v.link === u),
      uavs.find((l) => `${UAVLINK_PREFIX}${l.id}` === u),
      isUavlink(u),
    ),
  );
  const n = (k: Tone) => tones.filter((x) => x === k).length;
  const armed = vehicles.filter((v) => v.armed).length;
  const worst: Tone = s.reconnecting || s.vehicleLost || n("bad") ? "bad" : n("warn") || !s.vehicleSeen ? "warn" : "ok";
  const state = s.reconnecting ? t("link.reconnectingShort") : !s.vehicleSeen ? t("link.waiting") : null;
  const many = links.length > 1;
  return (
    <div className="flex items-center gap-2.5 px-3 py-2.5 border-b border-line">
      <i className={`w-2 h-2 rounded-full shrink-0 ${DOT[worst]}`} />
      <div className="flex-1 min-w-0">
        <b className="block text-sm truncate">
          {s.demo ? t("link.demo") : t("link.connected")} · {t("link.vehicleCount", { count: vehicles.length || 1 })}
        </b>
        {state ? (
          <span className="block text-[10.5px] text-dim truncate">{state}</span>
        ) : (
          !s.demo &&
          many && (
            <span className="flex flex-wrap items-center gap-x-2.5 text-[10.5px] text-muted whitespace-nowrap" data-counts>
              <Count tone="ok" n={n("ok")} label={t("connections.ok", { count: n("ok") })} />
              <Count tone="warn" n={n("warn")} label={t("connections.waiting", { count: n("warn") })} />
              <Count tone="bad" n={n("bad")} label={t("connections.lost", { count: n("bad") })} />
              {armed > 0 && <span>{t("connections.armed", { count: armed })}</span>}
            </span>
          )
        )}
      </div>
      <button className="btn btn-danger h-7" onClick={() => void guard({ kind: "disconnect" }, () => {
          forgetOpenLinks();
          return run(core.disconnect());
        })}>
        {many ? t("connections.disconnectAll") : t("link.disconnect")}
      </button>
    </div>
  );
}

function Count({ tone, n, label }: { tone: Tone; n: number; label: string }) {
  if (!n) return null;
  return (
    <span className="inline-flex items-center gap-1">
      <i className={`w-1.5 h-1.5 rounded-full ${DOT[tone]}`} />
      {label}
    </span>
  );
}

// ---------------------------------------------------------------- toolbar

/** Filter (with many links), extra tools from other features, and Add vehicle. */
export function ConnectionToolbar({ count, filter, onFilter, tools }: { count: number; filter: string; onFilter: (v: string) => void; tools?: ReactNode }) {
  const { t } = useTranslation();
  const adding = useFleet((f) => f.addDrone);
  return (
    <div className="flex flex-wrap items-center gap-1.5 px-3 py-2 border-b border-line">
      {count >= FILTER_FROM ? (
        <label className="flex-1 min-w-0 h-7 flex items-center gap-1.5 px-2 rounded-md border border-line bg-bg text-dim">
          <Search size={12} className="shrink-0" />
          <input
            className="flex-1 min-w-0 bg-transparent outline-none text-xs text-fg placeholder:text-dim"
            placeholder={t("connections.filter")}
            aria-label={t("connections.filter")}
            value={filter}
            onChange={(e) => onFilter(e.target.value)}
          />
          {filter && (
            <button className="shrink-0 hover:text-fg" title={t("common.close")} onClick={() => onFilter("")}>
              <X size={11} />
            </button>
          )}
        </label>
      ) : (
        <span className="flex-1" />
      )}
      {tools}
      <button
        className={`btn h-7 gap-1.5 border-primary/60 text-primary bg-primary-soft hover:bg-primary-soft ${adding ? "opacity-60" : ""}`}
        title={t("uavlink.addOpenHelp")}
        aria-expanded={adding}
        onClick={() => useFleet.getState().set({ addDrone: !adding })}
      >
        <Plus size={13} />
        {t("uavlink.add")}
      </button>
    </div>
  );
}

// ---------------------------------------------------------------- rows

/** Does this link match what was typed in the filter? Name, link, mode or ID. */
export function linkMatches(q: string, url: string, on: Pick<FleetVehicle, "sysid" | "mode">[], text: string): boolean {
  const s = q.trim().toLowerCase();
  if (!s) return true;
  const hay = [url, text, ...on.map((v) => `${vehicleName(v.sysid)} ${v.mode}`)].join(" ").toLowerCase();
  return hay.includes(s);
}

/** One open link: who is on it, how it is doing, and what you can do with it. */
export function ConnectionRow({ url, removable }: { url: string; removable: boolean }) {
  const { t } = useTranslation();
  const vehicles = useFleet((f) => f.vehicles);
  const on = vehicles.filter((v) => v.link === url);
  const isUav = isUavlink(url);
  const id = isUav ? url.slice(UAVLINK_PREFIX.length) : null;
  const uav = useUavLinkFor(id);
  const tone = linkTone(on, uav, isUav);
  const needsYou = isUav && !!uav && (uav.access !== "granted" || (uav.state === "connecting" && !!uav.error));
  const [open, setOpen] = useState(false);
  const expanded = open || needsYou;
  const Icon = KIND_ICON[linkKind(url)];
  const text = linkText(url);
  const lead = on[0];
  const cams = uav?.access === "granted" ? uav.videoUrls.filter((_, i) => uav.camerasActive[i]) : [];
  const sum = isUav ? linkSummary(uav) : null;
  const state = (() => {
    if (sum) {
      if (sum.tone !== "ok" && (!uav || uav.access !== "granted")) return sum.text;
      if (lead && lead.health !== "ok") return t(`fleet.health.${lead.health}`, { s: Math.round(lead.age_ms / 1000) });
      // The link answers but the drone sends no MAVLink: say so after the latency.
      if (sum.noTelemetry) return sum.link;
      return sum.text;
    }
    if (!lead) return t("fleet.links.noVehicle");
    if (lead.health !== "ok") return t(`fleet.health.${lead.health}`, { s: Math.round(lead.age_ms / 1000) });
    return null;
  })();
  const tint = tone === "bad" ? "bg-bad/[0.07]" : needsYou ? "bg-warn/[0.07]" : "";
  return (
    <div className={`border-b border-line/60 ${tint}`} data-conn-row={url}>
      <div className="flex items-center gap-2 ps-2 pe-1.5 py-1.5">
        <i className="w-[3px] self-stretch rounded-sm shrink-0" style={{ background: lead ? vehicleColor(lead.sysid) : "var(--color-line)" }} />
        <button className="flex-1 min-w-0 text-start" aria-expanded={expanded} onClick={() => setOpen((o) => !o)}>
          <span className="flex items-center gap-1.5 min-w-0 text-[12.5px] font-semibold">
            <span className="truncate">{on.length ? on.map((v) => vehicleName(v.sysid)).join(", ") : text}</span>
            {on.some((v) => v.armed) && <span className="text-[9px] leading-none px-1 py-[2px] rounded-sm bg-bad text-white font-bold tracking-wide shrink-0">{t("fleet.armedShort")}</span>}
            {lead && <span className="text-[11px] font-normal text-muted truncate">{t(`mode.${lead.mode}`, { defaultValue: lead.mode })}</span>}
            {lead && lead.battery_remaining >= 0 && (
              <span className={`ms-auto ps-1 num text-[11px] font-normal shrink-0 ${lead.battery_remaining < 30 ? "text-bad" : lead.battery_remaining < 50 ? "text-warn" : "text-muted"}`}>{lead.battery_remaining}%</span>
            )}
          </span>
          <span className="flex items-center gap-1.5 min-w-0 pt-0.5 text-[10.5px] text-dim whitespace-nowrap">
            <i className={`w-1.5 h-1.5 rounded-full shrink-0 ${DOT[tone]}`} />
            <Icon size={11} className="shrink-0" />
            {on.length > 0 && <span className="text-muted truncate min-w-8">{text}</span>}
            {state && <span className={`shrink-0 max-w-[60%] truncate ${tone === "bad" ? "text-bad" : needsYou ? "text-warn" : ""}`}>{on.length > 0 && "· "}{state}</span>}
            {sum?.noTelemetry && !(lead && lead.health !== "ok") && (
              <span className="shrink-0 text-warn" data-no-telemetry>
                · {t("uavlink.noTelemetry")}
              </span>
            )}
          </span>
        </button>
        <div className="flex items-center shrink-0">
          {/* Fixed slots, so battery and the buttons line up from row to row. */}
          {uav?.access === "granted" && uav.dashboardUrl ? (
            <button className="btn btn-ghost h-6 w-6 p-0 text-muted" title={t("uavlink.dashboard")} onClick={() => void run(core.uavlinkOpenDashboard(uav.id, t("uavlink.dashboardTitle", { name: droneName(uav.id) })))}>
              <LayoutDashboard size={13} />
            </button>
          ) : (
            <span className="w-6" />
          )}
          {cams.length > 0 ? <CameraButton cams={cams} all={uav!.videoUrls} /> : <span className="w-8" />}
          <RowMenu url={url} id={id} removable={removable} armed={on.some((v) => v.armed)} />
        </div>
      </div>
      {expanded && <RowDetails url={url} id={id} uav={uav} on={on} />}
    </div>
  );
}

/** A camera on the HUD in one click; with several, a short list to pick from. */
function CameraButton({ cams, all }: { cams: string[]; all: string[] }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const ref = useDismiss(open, () => setOpen(false));
  const label = (u: string) => t("uavlink.showCamera", { n: all.indexOf(u) + 1 });
  return (
    <span className="relative" ref={ref}>
      <button
        className="btn btn-ghost h-6 w-8 px-0 gap-0.5 text-muted"
        title={cams.length === 1 ? label(cams[0]) : t("connections.cameras")}
        onClick={() => (cams.length === 1 ? makeMain(cams[0]) : setOpen((o) => !o))}
      >
        <Video size={13} />
        {cams.length > 1 && <span className="text-[9px] font-semibold">{cams.length}</span>}
      </button>
      {open && (
        <div className="absolute end-0 top-full mt-1 z-20 min-w-32 rounded-md border border-line bg-panel shadow-lg py-1">
          {cams.map((u) => (
            <button
              key={u}
              className="w-full flex items-center gap-2 px-2.5 h-7 text-xs text-start hover:bg-raised"
              onClick={() => {
                makeMain(u);
                setOpen(false);
              }}
            >
              <Video size={12} className="text-dim" />
              {label(u)}
            </button>
          ))}
        </div>
      )}
    </span>
  );
}

/** ⋯: copy the Connect ID, close the link. */
function RowMenu({ url, id, removable, armed }: { url: string; id: string | null; removable: boolean; armed: boolean }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const ref = useDismiss(open, () => setOpen(false));
  if (!id && !removable) return <span className="w-6" />;
  return (
    <span className="relative" ref={ref}>
      <button className="btn btn-ghost h-6 w-6 p-0 text-muted" title={t("connections.more")} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        <MoreHorizontal size={13} />
      </button>
      {open && (
        <div role="menu" className="absolute end-0 top-full mt-1 z-20 min-w-44 rounded-md border border-line bg-panel shadow-lg py-1">
          {id && (
            <button
              role="menuitem"
              className="w-full flex items-center gap-2 px-2.5 h-7 text-xs text-start hover:bg-raised"
              onClick={() => {
                void navigator.clipboard?.writeText(id).then(() => {
                  setCopied(true);
                  setTimeout(() => {
                    setCopied(false);
                    setOpen(false);
                  }, 900);
                });
              }}
            >
              {copied ? <Check size={12} className="text-ok" /> : <Copy size={12} className="text-dim" />}
              {copied ? t("uavlink.copied") : t("connections.copyId")}
            </button>
          )}
          {removable && (
            <button
              role="menuitem"
              className="w-full flex items-center gap-2 px-2.5 h-7 text-xs text-start text-bad hover:bg-raised"
              onClick={() => {
                setOpen(false);
                void guarded({ kind: "disconnect" }, armed, () => run(core.removeLink(url)));
              }}
            >
              <X size={12} />
              {t("fleet.links.remove")}
            </button>
          )}
        </div>
      )}
    </span>
  );
}

/** Opened by clicking a row: the full Connect ID, route and approval or errors. */
function RowDetails({ url, id, uav, on }: { url: string; id: string | null; uav: UavLink | undefined; on: FleetVehicle[] }) {
  const { t } = useTranslation();
  return (
    <div className="ps-[17px] pe-3 pb-2 text-[10.5px]">
      <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-muted">
        {id && (
          <>
            <dt className="text-dim">{t("uavlink.connectId")}</dt>
            <dd className="num text-[10px] break-all select-text">{id}</dd>
          </>
        )}
        {!id && (
          <>
            <dt className="text-dim">{t("connections.link")}</dt>
            <dd className="num text-[10px] break-all select-text">{url}</dd>
          </>
        )}
        {uav?.access === "granted" && (
          <>
            <dt className="text-dim">{t("connections.route")}</dt>
            <dd>{linkSummary(uav).text}</dd>
          </>
        )}
        {on.map((v) => (
          <VehicleFacts key={v.sysid} v={v} />
        ))}
      </dl>
      {id && <UavlinkDetails url={url} buttons={false} />}
    </div>
  );
}

function VehicleFacts({ v }: { v: FleetVehicle }) {
  const { t } = useTranslation();
  return (
    <>
      <dt className="text-dim">{vehicleName(v.sysid)}</dt>
      <dd>
        {t(`firmware.${v.firmware}`)} · {t("connections.sysid", { sysid: v.sysid })}
        {v.battery_voltage > 0 && <span className="num"> · {v.battery_voltage.toFixed(1)} V</span>}
        {v.link_loss_pct > 0 && <span className="num"> · {t("connections.loss", { pct: Math.round(v.link_loss_pct) })}</span>}
      </dd>
    </>
  );
}

/** Close a small menu on a click outside it or Escape. */
function useDismiss(open: boolean, onClose: () => void) {
  const ref = useRef<HTMLSpanElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    const close = () => closeRef.current();
    if (!open) return;
    const down = (e: PointerEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) close();
    };
    const key = (e: KeyboardEvent) => e.key === "Escape" && close();
    window.addEventListener("pointerdown", down, true);
    window.addEventListener("keydown", key);
    return () => {
      window.removeEventListener("pointerdown", down, true);
      window.removeEventListener("keydown", key);
    };
  }, [open]);
  return ref;
}
