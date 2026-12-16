// The connected part of the Connections drawer: a summary with counts, a toolbar
// (filter, Add vehicle) and one compact row per open link. Built to stay calm
// with many vehicles: two short lines per link, actions as icon buttons, and
// only a row that needs you (approval code, error) grows.
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { Check, Copy, Globe, LayoutDashboard, MoreHorizontal, Network, Pencil, Plus, Radio, RotateCcw, SatelliteDish, Search, Usb, Video, X } from "lucide-react";
import { core, type FleetVehicle } from "../lib/core";
import { run } from "../lib/actions";
import { guard, guarded } from "../lib/safety";
import { useApp } from "../lib/store";
import { setVehicleMeta, useFleet, vehicleColor, vehicleName } from "../lib/fleet";
import { makeMain } from "../lib/video";
import { UAVLINK_PREFIX, droneBrand, droneName, useUavlink, isUavlink, linkSummary, noTelemetry, useUavLinkFor, type UavLink } from "../lib/uavlink";
import { PathWord, UavlinkDetails } from "./UavcastLink";
import { forgetOpenLinks } from "../lib/savedFleets";
import { userDisconnected } from "../lib/demo";
import { closeReplay, useLogs } from "../lib/logs";
import { MAX_LINK_NAME, linkName, setLinkName } from "../lib/linkNames";
import { linkAddress, linkText, linkTransport } from "../lib/linkLabel";
import { formatBytes, hlLinkFor, hlState, isHighLatency, setHighLatency, totalBytes, useHighLatency } from "../lib/highLatency";
import type { HighLatencyLink } from "../lib/core";
import { firmwareKey } from "../lib/acfly";
import { openClash } from "./LinkClashPrompt";

type Tone = "ok" | "warn" | "bad";
const DOT: Record<Tone, string> = { ok: "bg-ok", warn: "bg-warn", bad: "bg-bad" };
const KIND_ICON = { udp: Radio, tcp: Network, serial: Usb, uav: Globe } as const;

/** Links with this many rows or more get a filter box. */
const FILTER_FROM = 5;

export function linkKind(url: string): keyof typeof KIND_ICON {
  if (url.startsWith(UAVLINK_PREFIX)) return "uav";
  url = linkTransport(url);
  if (url.startsWith("serial:")) return "serial";
  if (url.startsWith("tcp")) return "tcp";
  return "udp";
}

export { linkAddress, linkText };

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
  const many = links.length > 1;
  const state = s.reconnecting
    ? t("link.reconnectingShort")
    : !s.vehicleSeen
      ? many ? t("connections.waitingMany") : t("link.waiting")
      : null;
  return (
    <div className="flex items-center gap-2.5 px-3 py-2.5 border-b border-line">
      <i className={`w-2 h-2 rounded-full shrink-0 ${DOT[worst]}`} />
      <div className="flex-1 min-w-0">
        <b className="block text-sm truncate">
          {summaryTitle(t, s.demo, links.length, vehicles.length)}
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
          // During a log replay this ends the replay, and the live links come back.
          if (useLogs.getState().replay) return closeReplay();
          forgetOpenLinks();
          userDisconnected();
          return run(core.disconnect());
        })}>
        {many ? t("connections.disconnectAll") : t("link.disconnect")}
      </button>
    </div>
  );
}

/**
 * "Connected · 2 links · 1 vehicle". Links and vehicles are counted apart: a
 * link (a UAVcast board with no flight controller, a UDP port nobody sends to)
 * is not a vehicle, so the count never claims a vehicle that isn't there.
 */
export function summaryTitle(t: TFunction, demo: boolean, links: number, vehicles: number): string {
  const parts = [demo ? t("link.demo") : t("link.connected")];
  if (links > 1) parts.push(t("connections.linkCount", { count: links }));
  if (vehicles > 0 || links > 1) parts.push(t("link.vehicleCount", { count: vehicles }));
  return parts.join(" · ");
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
  // A drone heard here with the id of a fleet vehicle on another link: it
  // isn't shown, so the row says so until the clash is fixed.
  const clash = useFleet((f) => f.pairing.candidates.find((c) => c.link === url && c.clash));
  const clashWith = clash ? vehicles.find((v) => v.sysid === clash.sysid && v.link !== url) : undefined;
  const clashName = clashWith ? (isUavlink(clashWith.link) ? droneName(clashWith.link.slice(UAVLINK_PREFIX.length)) : vehicleName(clashWith.sysid)) : "";
  const isUav = isUavlink(url);
  const id = isUav ? url.slice(UAVLINK_PREFIX.length) : null;
  const uav = useUavLinkFor(id);
  const tone = linkTone(on, uav, isUav);
  const needsYou = isUav && !!uav && (uav.access !== "granted" || (uav.state === "connecting" && !!uav.error));
  const [open, setOpen] = useState(false);
  const [renaming, setRenaming] = useState(false);
  // Re-render when a name changes (here, in Name and colour, or from a fleet).
  useApp((s) => s.settings.linkNames);
  useApp((s) => s.settings.uavcastDrones);
  useApp((s) => s.settings.vehicleMeta);
  const sat = useApp((s) => (s.settings.highLatencyLinks ?? []).includes(url));
  const satLink = useHighLatency((h) => (sat ? hlLinkFor(h.links, url) : undefined));
  // Vehicles whose own link is lost and that are heard over this satellite link now.
  const viaSat = sat ? vehicles.filter((v) => v.high_latency && v.link !== url) : [];
  const expanded = open || needsYou;
  const Icon = sat ? SatelliteDish : KIND_ICON[linkKind(url)];
  const text = linkText(url);
  const title = on.length ? on.map((v) => vehicleName(v.sysid)).join(", ") : text;
  // Under the title: the link, unless the title already says it. A named UDP,
  // TCP or serial link keeps its address in sight.
  const sub = on.length ? (text !== title ? text : null) : !isUav && text !== linkAddress(url) ? linkAddress(url) : null;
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
    if (sat && !lead) {
      const st = hlState(satLink);
      return t(`highLatency.row.${st.key}`, { s: st.s, names: viaSat.map((v) => vehicleName(v.sysid)).join(", "), count: viaSat.length });
    }
    if (!lead) return t("fleet.links.noVehicle");
    if (lead.health !== "ok") return t(`fleet.health.${lead.health}`, { s: Math.round(lead.age_ms / 1000) });
    if (lead.high_latency) return t("highLatency.viaSatellite", { s: Math.round(lead.age_ms / 1000) });
    return null;
  })();
  const tint = tone === "bad" ? "bg-bad/[0.07]" : needsYou ? "bg-warn/[0.07]" : "";
  return (
    <div className={`border-b border-line/60 ${tint}`} data-conn-row={url}>
      <div className="flex items-center gap-2 ps-2 pe-1.5 py-1.5">
        <i className="w-[3px] self-stretch rounded-sm shrink-0" style={{ background: lead ? vehicleColor(lead.sysid) : "var(--color-line)" }} />
        {renaming && <RenameField url={url} on={on} onDone={() => setRenaming(false)} />}
        <button className={`flex-1 min-w-0 text-start ${renaming ? "hidden" : ""}`} aria-expanded={expanded} onClick={() => setOpen((o) => !o)}>
          <span className="flex items-center gap-1.5 min-w-0 text-[12.5px] font-semibold">
            <span
              className="truncate"
              title={t("connections.renameHint")}
              onDoubleClick={(e) => {
                e.stopPropagation();
                setRenaming(true);
              }}
            >
              {title}
            </span>
            {on.some((v) => v.armed) && <span className="text-[9px] leading-none px-1 py-[2px] rounded-sm bg-bad text-white font-bold tracking-wide shrink-0">{t("fleet.armedShort")}</span>}
            {lead && <span className="text-[11px] font-normal text-muted truncate">{t(`mode.${lead.mode}`, { defaultValue: lead.mode })}</span>}
            {lead && lead.battery_remaining >= 0 && (
              <span className={`ms-auto ps-1 num text-[11px] font-normal shrink-0 ${lead.battery_remaining < 30 ? "text-bad" : lead.battery_remaining < 50 ? "text-warn" : "text-muted"}`}>{lead.battery_remaining}%</span>
            )}
          </span>
          <span className="flex items-center gap-1.5 min-w-0 pt-0.5 text-[10.5px] text-dim whitespace-nowrap">
            <i className={`w-1.5 h-1.5 rounded-full shrink-0 ${DOT[tone]}`} />
            <Icon size={11} className="shrink-0" />
            {sub && <span className={`text-muted ${on.length ? "truncate min-w-8" : "shrink-0"}`}>{sub}</span>}
            {state && <span className={`${on.length ? "shrink-0 max-w-[60%]" : "min-w-0"} truncate ${tone === "bad" ? "text-bad" : needsYou ? "text-warn" : ""}`}>{sub && "· "}{sum ? <PathWord sum={sum} state={state} /> : state}</span>}
            {satLink && (
              <span className="shrink-0 num text-muted" title={t("highLatency.bytesHint")} data-sat-bytes>
                · {formatBytes(totalBytes(satLink))}
              </span>
            )}
            {clash && (
              <span
                role="button"
                tabIndex={0}
                className="shrink-0 px-1 rounded-sm bg-warn/15 text-warn font-semibold cursor-pointer hover:bg-warn/25"
                title={t("uavlink.clash.chipHelp", { sysid: clash.sysid, other: clashName })}
                data-clash-chip
                onClick={(e) => {
                  e.stopPropagation();
                  openClash(clash);
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.stopPropagation();
                    openClash(clash);
                  }
                }}
              >
                {t("uavlink.clash.chip", { other: clashName })}
              </span>
            )}
            {sum?.noTelemetry && !clash && !(lead && lead.health !== "ok") && (
              <span className="shrink-0 text-warn" data-no-telemetry>
                · {t("uavlink.noTelemetry")}
              </span>
            )}
          </span>
        </button>
        <div className="flex items-center shrink-0">
          {/* Fixed slots, so battery and the buttons line up from row to row. */}
          {uav?.access === "granted" && uav.dashboardUrl ? (
            <button className="btn btn-ghost h-6 w-6 p-0 text-muted" title={t("uavlink.dashboard", { brand: droneBrand(uav.id) })} onClick={() => void run(core.uavlinkOpenDashboard(uav.id, t("uavlink.dashboardTitle", { brand: droneBrand(uav.id), name: droneName(uav.id) })))}>
              <LayoutDashboard size={13} />
            </button>
          ) : (
            <span className="w-6" />
          )}
          {cams.length > 0 ? <CameraButton cams={cams} all={uav!.videoUrls} /> : <span className="w-8" />}
          <RowMenu url={url} id={id} removable={removable} armed={on.some((v) => v.armed)} onRename={() => setRenaming(true)} />
        </div>
      </div>
      {expanded && <RowDetails url={url} id={id} uav={uav} on={on} sat={satLink} />}
    </div>
  );
}

/** A camera on the HUD in one click; with several, a short list to pick from. */
function CameraButton({ cams, all }: { cams: string[]; all: string[] }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const btnRef = useRef<HTMLButtonElement>(null);
  const { menuRef, style } = useAnchoredMenu(open, () => setOpen(false), btnRef);
  const label = (u: string) => t("uavlink.showCamera", { n: all.indexOf(u) + 1 });
  return (
    <span className="relative">
      <button
        ref={btnRef}
        className="btn btn-ghost h-6 w-8 px-0 gap-0.5 text-muted"
        title={cams.length === 1 ? label(cams[0]) : t("connections.cameras")}
        onClick={() => (cams.length === 1 ? makeMain(cams[0]) : setOpen((o) => !o))}
      >
        <Video size={13} />
        {cams.length > 1 && <span className="text-[9px] font-semibold">{cams.length}</span>}
      </button>
      {open &&
        createPortal(
          <div ref={menuRef} role="menu" style={style} onPointerDown={(e) => e.stopPropagation()} className="fixed z-[3000] min-w-32 rounded-md border border-line bg-panel shadow-lg py-1">
            {cams.map((u) => (
              <button
                key={u}
                role="menuitem"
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
          </div>,
          document.body,
        )}
    </span>
  );
}

/** ⋯: rename, copy the Connect ID, close the link. */
function RowMenu({ url, id, removable, armed, onRename }: { url: string; id: string | null; removable: boolean; armed: boolean; onRename: () => void }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const btnRef = useRef<HTMLButtonElement>(null);
  const { menuRef, style } = useAnchoredMenu(open, () => setOpen(false), btnRef);
  return (
    <span className="relative">
      <button ref={btnRef} className="btn btn-ghost h-6 w-6 p-0 text-muted" title={t("connections.more")} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        <MoreHorizontal size={13} />
      </button>
      {open &&
        createPortal(
        <div ref={menuRef} role="menu" style={style} onPointerDown={(e) => e.stopPropagation()} className="fixed z-[3000] min-w-44 rounded-md border border-line bg-panel shadow-lg py-1">
          <button
            role="menuitem"
            className="w-full flex items-center gap-2 px-2.5 h-7 text-xs text-start hover:bg-raised"
            onClick={() => {
              setOpen(false);
              onRename();
            }}
          >
            <Pencil size={12} className="text-dim" />
            {t("connections.rename")}
          </button>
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
          {!id && (
            <button
              role="menuitemcheckbox"
              aria-checked={isHighLatency(url)}
              className="w-full flex items-center gap-2 px-2.5 h-7 text-xs text-start hover:bg-raised"
              title={t("highLatency.menuHint")}
              onClick={() => {
                setOpen(false);
                setHighLatency(url, !isHighLatency(url));
              }}
            >
              <SatelliteDish size={12} className="text-dim" />
              <span className="flex-1">{t("highLatency.menu")}</span>
              {isHighLatency(url) && <Check size={12} className="text-primary" />}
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
        </div>,
        document.body,
        )}
    </span>
  );
}

/**
 * The row's name as a text box: Enter or leaving the box keeps it, Escape
 * cancels, an empty name goes back to the link's address. With one vehicle
 * on the link that has its own name (Name and colour), that name changes too,
 * so the row shows what was typed.
 */
function RenameField({ url, on, onDone }: { url: string; on: FleetVehicle[]; onDone: () => void }) {
  const { t } = useTranslation();
  const solo = on.length === 1 ? on[0] : null;
  const ownName = solo ? (useApp.getState().settings.vehicleMeta[solo.sysid]?.name ?? "") : "";
  const [value, setValue] = useState(() => ownName || linkName(url));
  const done = useRef(false);
  const finish = (keep: boolean) => {
    if (done.current) return;
    done.current = true;
    if (keep) {
      setLinkName(url, value);
      if (solo && ownName) setVehicleMeta(solo.sysid, { name: value.trim() || undefined });
    }
    onDone();
  };
  return (
    <input
      autoFocus
      className="flex-1 min-w-0 h-7 px-1.5 rounded border border-primary/60 bg-bg text-[12.5px] font-semibold outline-none"
      value={value}
      maxLength={MAX_LINK_NAME}
      placeholder={linkAddress(url)}
      aria-label={t("connections.rename")}
      onFocus={(e) => e.currentTarget.select()}
      onChange={(e) => setValue(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === "Enter") finish(true);
        else if (e.key === "Escape") {
          e.stopPropagation();
          finish(false);
        }
      }}
      onBlur={() => finish(true)}
    />
  );
}

/** Opened by clicking a row: the full Connect ID, route and approval or errors. */
function RowDetails({ url, id, uav, on, sat }: { url: string; id: string | null; uav: UavLink | undefined; on: FleetVehicle[]; sat?: HighLatencyLink }) {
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
        {sat && <SatelliteFacts l={sat} />}
      </dl>
      {id && <UavlinkDetails url={url} buttons={false} />}
    </div>
  );
}

/** A satellite link's traffic this session: what was paid for, and what was kept off it. */
function SatelliteFacts({ l }: { l: HighLatencyLink }) {
  const { t } = useTranslation();
  return (
    <>
      <dt className="text-dim">{t("highLatency.traffic")}</dt>
      <dd className="flex items-center gap-1.5 num" data-sat-traffic>
        <span>{t("highLatency.trafficValue", { rx: formatBytes(l.rx_bytes), tx: formatBytes(l.tx_bytes), msgs: l.rx_msgs + l.tx_msgs })}</span>
        <button className="btn btn-ghost h-5 w-5 p-0 text-dim" title={t("highLatency.reset")} aria-label={t("highLatency.reset")} onClick={() => void run(core.resetHighLatencyCounters(l.url))}>
          <RotateCcw size={11} />
        </button>
      </dd>
      {l.held > 0 && (
        <>
          <dt className="text-dim">{t("highLatency.held")}</dt>
          <dd className="num">{t("highLatency.heldValue", { count: l.held })}</dd>
        </>
      )}
    </>
  );
}

function VehicleFacts({ v }: { v: FleetVehicle }) {
  const { t } = useTranslation();
  return (
    <>
      <dt className="text-dim">{vehicleName(v.sysid)}</dt>
      <dd>
        {t(`firmware.${firmwareKey(v.firmware, v.flavor)}`)} · {t("connections.sysid", { sysid: v.sysid })}
        {v.battery_voltage > 0 && <span className="num"> · {v.battery_voltage.toFixed(1)} V</span>}
        {v.link_loss_pct > 0 && <span className="num"> · {t("connections.loss", { pct: Math.round(v.link_loss_pct) })}</span>}
      </dd>
    </>
  );
}

/** Close a small menu on a click outside it or Escape. */
/**
 * A dropdown under `anchor`, drawn on the body in a portal so the scrolling
 * list it sits in can't clip it. It opens below the anchor, flips up when there
 * is no room, and stays inside the window. It closes on an outside press, Escape,
 * or when anything scrolls or the window resizes (so it never drifts off its anchor).
 */
function useAnchoredMenu(open: boolean, onClose: () => void, anchor: RefObject<HTMLElement | null>) {
  const menuRef = useRef<HTMLDivElement>(null);
  const [style, setStyle] = useState<CSSProperties>({ visibility: "hidden" });
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useLayoutEffect(() => {
    const m = menuRef.current;
    const a = anchor.current?.getBoundingClientRect();
    if (!open || !a || !m) return;
    // Under the interface-scale CSS zoom, rects are in screen pixels but top/left are
    // in unzoomed units: convert the anchor and the window into the menu's units.
    const z = Number(document.documentElement.style.zoom) || 1;
    const vw = window.innerWidth / z;
    const vh = window.innerHeight / z;
    const below = a.bottom / z + 4;
    const top = below + m.offsetHeight <= vh - 8 ? below : Math.max(8, a.top / z - 4 - m.offsetHeight);
    const left = Math.max(8, Math.min(a.right / z - m.offsetWidth, vw - m.offsetWidth - 8));
    setStyle({ top, left });
    // Keyboard users land on the first item, without scrolling the list under it.
    m.querySelector<HTMLElement>('[role^="menuitem"]:not(:disabled)')?.focus({ preventScroll: true });
  }, [open, anchor]);
  useEffect(() => {
    if (!open) return;
    const close = () => closeRef.current();
    const down = (e: PointerEvent) => {
      const el = e.target as Node;
      if (anchor.current?.contains(el) || menuRef.current?.contains(el)) return;
      close();
    };
    // Capture, so Escape closes only the menu: it never reaches the drawer's Escape handler.
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      close();
      anchor.current?.focus();
    };
    window.addEventListener("pointerdown", down, true);
    window.addEventListener("keydown", key, true);
    window.addEventListener("scroll", close, true);
    window.addEventListener("resize", close);
    return () => {
      window.removeEventListener("pointerdown", down, true);
      window.removeEventListener("keydown", key, true);
      window.removeEventListener("scroll", close, true);
      window.removeEventListener("resize", close);
    };
  }, [open, anchor]);
  return { menuRef, style };
}
