// Follow-me and antenna trackers in the Fleet panel: a "Ground" group with
// you (your position source) and each tracker, a badge on the vehicle that
// follows you, and the small popovers that start following and steer a
// tracker. Settings for where your position comes from live in the
// Connections drawer (YourPositionSection).
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { Crosshair, LocateFixed, MapPin, Square, X } from "lucide-react";
import type { FollowStatus, GroundStatus, Placement, TrackerView } from "../lib/core";
import { core } from "../lib/core";
import { useFleet, vehicleName } from "../lib/fleet";
import {
  changeSettings,
  followingSysid,
  groundUsable,
  pointingError,
  startFollowing,
  stopFollowing,
  stopText,
  trackerState,
  useFollow,
  useFollowPrefs,
} from "../lib/follow";
import { useApp } from "../lib/store";
import { linkLabel } from "../lib/linkLabel";

const PLACEMENTS: Placement[] = ["above", "behind", "left", "right"];

/** Rows under the vehicles: you, and every antenna tracker. */
export function GroundRows() {
  const { t } = useTranslation();
  const ground = useFollow((s) => s.o.ground);
  const trackers = useFollow((s) => s.o.trackers);
  if (ground.state === "off" && trackers.length === 0) return null;
  return (
    <div data-ground-rows>
      <div className="px-2.5 pt-1.5 pb-1 text-[9.5px] font-semibold uppercase tracking-[0.1em] text-dim border-t border-line/70 bg-raised/20">{t("follow.ground")}</div>
      {ground.state !== "off" && <YouRow g={ground} />}
      {trackers.map((tr) => (
        <TrackerRow key={tr.sysid} tr={tr} />
      ))}
    </div>
  );
}

function YouRow({ g }: { g: GroundStatus }) {
  const { t } = useTranslation();
  const openDrawer = useApp((s) => s.openDrawer);
  const fix = g.fix;
  const fresh = !!fix && fix.ageMs < 3000;
  const sub = (() => {
    const src = g.source ? t(`follow.source.${g.source.kind}`) : "";
    if (g.state === "error") return `${src} · ${t(`follow.err.${g.code ?? "internal"}`)}${g.retryS ? ` · ${t("follow.retryIn", { s: g.retryS })}` : ""}`;
    if (g.state === "connecting") return `${src} · ${t("follow.connecting")}`;
    if (!fix) return `${src} · ${t("follow.noFix")}`;
    const parts = [src, t(`follow.fix.${fix.quality}`)];
    if (fix.sats !== null) parts.push(t("follow.sats", { n: fix.sats }));
    if (fix.accuracy !== null) parts.push(`±${fix.accuracy < 1 ? fix.accuracy.toFixed(2) : fix.accuracy < 10 ? fix.accuracy.toFixed(1) : Math.round(fix.accuracy)} m`);
    else if (fix.hdop !== null) parts.push(`HDOP ${fix.hdop.toFixed(1)}`);
    return parts.join(" · ");
  })();
  const tone = !fix ? (g.state === "error" ? "bg-bad" : "bg-warn animate-pulse") : fresh ? "bg-ok" : "bg-warn";
  return (
    <div
      role="button"
      tabIndex={0}
      className="flex items-center gap-2 ps-2.5 pe-2 h-[38px] border-t border-line/50 cursor-pointer hover:bg-raised/70"
      title={t("follow.youHelp")}
      onClick={() => openDrawer("link")}
    >
      <span className="w-[18px] h-[18px] rounded-full grid place-items-center shrink-0 border-2 border-[#3d8bff]">
        <i className="w-[7px] h-[7px] rounded-full bg-[#3d8bff]" />
      </span>
      <div className="min-w-0 flex-1 leading-tight">
        <div className="text-[12.5px] font-semibold">{t("follow.you")}</div>
        <div className="text-[10.5px] text-dim num truncate">{sub}</div>
      </div>
      {fix && <span className={`num text-[10.5px] ${fresh ? "text-ok" : "text-warn"}`}>{(fix.ageMs / 1000).toFixed(1)} s</span>}
      <i className={`w-[7px] h-[7px] rounded-full shrink-0 ${tone}`} />
    </div>
  );
}

const TRACKER_TONE: Record<string, string> = {
  tracking: "bg-ok/15 text-ok",
  searching: "bg-warn/15 text-warn",
  noTarget: "bg-warn/15 text-warn",
  stopped: "bg-raised text-muted",
  lost: "bg-bad/15 text-bad",
};

function TrackerRow({ tr }: { tr: TrackerView }) {
  const { t } = useTranslation();
  const st = trackerState(tr);
  const err = pointingError(tr);
  const az = tr.yaw === null ? "—" : `${Math.round(tr.yaw).toString().padStart(3, "0")}°`;
  const el = tr.pitch === null ? "—" : `${Math.round(tr.pitch)}°`;
  return (
    <div
      role="button"
      tabIndex={0}
      data-tracker-row={tr.sysid}
      className="flex items-center gap-2 ps-2.5 pe-2 h-[38px] border-t border-line/50 cursor-pointer hover:bg-raised/70"
      onClick={(e) => {
        const r = e.currentTarget.getBoundingClientRect();
        useFollow.getState().set({ trackerPop: { sysid: tr.sysid, x: r.right + 8, y: r.top } });
      }}
    >
      <span className="w-[18px] h-[18px] rounded-full grid place-items-center shrink-0 border-[1.5px] border-primary text-primary">
        <TrackerGlyph />
      </span>
      <div className="min-w-0 flex-1 leading-tight">
        <div className="text-[12.5px] font-semibold flex items-baseline gap-1.5">
          {t("follow.tracker")} <span className="text-[10.5px] font-normal text-dim num">{t("follow.sys", { id: tr.sysid })}</span>
        </div>
        <div className="text-[10.5px] text-dim num truncate">
          {tr.target !== null ? `→ ${vehicleName(tr.target)}` : t("follow.noTarget")} · {az} ↑{el}
          {err !== null && st === "tracking" && <> · {t("follow.err.short", { e: err.toFixed(1) })}</>}
        </div>
      </div>
      <span className={`text-[9.5px] font-bold uppercase tracking-wide px-1.5 py-px rounded-sm ${TRACKER_TONE[st]}`}>{t(`follow.tstate.${st}`)}</span>
      <i className={`w-[7px] h-[7px] rounded-full shrink-0 ${tr.lost ? "bg-bad animate-pulse" : tr.ageMs > 2000 ? "bg-warn" : "bg-ok"}`} />
    </div>
  );
}

function TrackerGlyph({ size = 10 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.6} strokeLinecap="round">
      <path d="M7 21l5-10 5 10M12 11V8" />
      <path d="M15 4a5 5 0 0 1 3 3M16.5 1a9 9 0 0 1 5 5" />
    </svg>
  );
}

/** "FOLLOWING YOU" on the vehicle that follows you. */
export function FollowBadge({ sysid }: { sysid: number }) {
  const { t } = useTranslation();
  const following = useFollow((s) => followingSysid(s.o.follow) === sysid);
  if (!following) return null;
  return (
    <button
      className="text-[9.5px] font-bold uppercase tracking-wide px-1.5 rounded-sm border border-primary/50 bg-primary-soft text-primary leading-[15px]"
      title={t("follow.badgeHelp")}
      onClick={(e) => {
        e.stopPropagation();
        const r = e.currentTarget.getBoundingClientRect();
        useFollow.getState().set({ pop: { sysid, x: r.left, y: r.bottom + 6 } });
      }}
    >
      {t("follow.badge")}
    </button>
  );
}

/** The follow-me line under a vehicle's name: distance to you. */
export function followLine(f: FollowStatus, sysid: number, t: TFunction): string | null {
  if (followingSysid(f) !== sysid || f.distance === null) return null;
  return t("follow.fromYou", { d: Math.round(f.distance) });
}

// ------------------------------------------------------------------ popovers

/** Keep a popover on screen. */
function usePlace(x: number, y: number) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ left: x, top: y });
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    setPos({ left: Math.max(8, Math.min(x, window.innerWidth - r.width - 8)), top: Math.max(8, Math.min(y, window.innerHeight - r.height - 8)) });
  }, [x, y]);
  return { ref, pos };
}

export function FollowOverlays() {
  const pop = useFollow((s) => s.pop);
  const trackerPop = useFollow((s) => s.trackerPop);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && useFollow.getState().set({ pop: null, trackerPop: null });
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  useStopToast();
  return (
    <>
      {pop && <FollowPopover key={`${pop.sysid}-${pop.x}-${pop.y}`} {...pop} />}
      {trackerPop && <TrackerPopover key={`${trackerPop.sysid}-${trackerPop.x}-${trackerPop.y}`} {...trackerPop} />}
    </>
  );
}

/** A toast when following stops by itself (mode change, your position lost...). */
function useStopToast() {
  const { t } = useTranslation();
  const prev = useRef<FollowStatus["state"]>("off");
  const follow = useFollow((s) => s.o.follow);
  useEffect(() => {
    const was = prev.current;
    prev.current = follow.state;
    if ((was === "following" || was === "starting") && follow.state === "stopped" && "reason" in follow && follow.reason !== "user") {
      const s = stopText(follow);
      const who = follow.sysid !== null ? vehicleName(follow.sysid) : "";
      if (s) useApp.getState().toast(follow.reason === "positionLost" || follow.reason === "tooFar" ? "warn" : "info", `${who}: ${t(`follow.stop.${s.key}`, modeVars(s.vars, t))}`);
    }
  }, [follow, t]);
}

function modeVars(v: Record<string, unknown> | undefined, t: TFunction) {
  if (!v) return {};
  const out = { ...v };
  if (typeof out.mode === "string") out.mode = t(`mode.${out.mode}`, { defaultValue: out.mode });
  return out;
}

function Popover({ x, y, onClose, title, sub, children, width = 300 }: { x: number; y: number; onClose: () => void; title: React.ReactNode; sub?: React.ReactNode; children: React.ReactNode; width?: number }) {
  const { ref, pos } = usePlace(x, y);
  return (
    <div className="fixed inset-0 z-2050" onMouseDown={onClose}>
      <div ref={ref} role="dialog" className="absolute panel bg-panel shadow-2xl p-3" style={{ ...pos, width }} onMouseDown={(e) => e.stopPropagation()}>
        <div className="flex items-start gap-2 mb-2.5">
          <div className="flex-1 min-w-0">
            <div className="text-[13px] font-semibold truncate">{title}</div>
            {sub && <div className="text-[10.5px] text-dim num truncate mt-0.5">{sub}</div>}
          </div>
          <button className="text-dim hover:text-fg" onClick={onClose}>
            <X size={14} />
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}

function Slider({ label, value, min, max, step, unit, onChange }: { label: string; value: number; min: number; max: number; step: number; unit: string; onChange: (v: number) => void }) {
  return (
    <label className="flex items-center gap-2 h-7">
      <span className="text-[12px] text-muted w-[72px] shrink-0">{label}</span>
      <input type="range" className="flex-1 accent-primary" min={min} max={max} step={step} value={value} onChange={(e) => onChange(Number(e.target.value))} />
      <span className="num text-[12px] w-[46px] text-end">
        {value} {unit}
      </span>
    </label>
  );
}

function FollowPopover({ sysid, x, y }: { sysid: number; x: number; y: number }) {
  const { t } = useTranslation();
  const close = () => useFollow.getState().set({ pop: null });
  const v = useFleet((f) => f.vehicles.find((x) => x.sysid === sysid));
  const follow = useFollow((s) => s.o.follow);
  const ground = useFollow((s) => s.o.ground);
  const p = useFollowPrefs();
  const openDrawer = useApp((s) => s.openDrawer);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  if (!v) return null;
  const how = v.commands.follow;
  const circles = !!how?.circles;
  const mine = followingSysid(follow) === sysid;
  const other = followingSysid(follow);
  const usable = groundUsable(ground, p.lostAfter);
  const flying = v.armed && (v.airborne || v.class === "rover" || v.class === "boat");
  const why = !how
    ? t("follow.why.notForVehicle")
    : ground.state === "off"
      ? t("follow.why.noSource")
      : !usable
        ? t("follow.why.noFix")
        : !flying
          ? t("follow.why.notFlying")
          : null;
  const hold = v.commands.hold ? t(`mode.${v.commands.hold}`, { defaultValue: v.commands.hold }) : null;

  const start = async () => {
    if (!how) return;
    setBusy(true);
    setErr(null);
    try {
      if (await startFollowing(sysid, vehicleName(sysid), t(`mode.${how.mode}`, { defaultValue: how.mode }), v.armed)) close();
    } catch (e) {
      setErr(errorText(e, t));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Popover x={x} y={y} onClose={close} title={t("follow.popTitle", { name: vehicleName(sysid) })} sub={mine && follow.distance !== null ? t("follow.fromYou", { d: Math.round(follow.distance) }) : how ? t("follow.popSub", { mode: t(`mode.${how.mode}`, { defaultValue: how.mode }) }) : undefined}>
      <div className="text-[10.5px] font-semibold uppercase tracking-[0.08em] text-dim mb-1.5">{t("follow.position")}</div>
      {circles ? (
        <div className="text-[11.5px] text-muted mb-2">{t("follow.circles")}</div>
      ) : (
        <div className="flex rounded-md border border-line overflow-hidden mb-2" role="radiogroup">
          {PLACEMENTS.map((pl) => (
            <button
              key={pl}
              role="radio"
              aria-checked={p.placement === pl}
              className={`flex-1 h-7 text-[12px] ${p.placement === pl ? "bg-primary text-primary-fg" : "text-muted hover:bg-raised"}`}
              onClick={() => changeSettings({ placement: pl })}
            >
              {t(`follow.place.${pl}`)}
            </button>
          ))}
        </div>
      )}
      {!circles && p.placement !== "above" && <Slider label={t("follow.distance")} value={p.distance} min={3} max={100} step={1} unit="m" onChange={(d) => changeSettings({ distance: d })} />}
      <Slider label={t("follow.height")} value={p.height} min={5} max={120} step={1} unit="m" onChange={(h) => changeSettings({ height: h })} />
      {!circles && (
        <label className="flex items-center gap-2 h-7 text-[12px] text-muted">
          <input type="checkbox" className="accent-primary" checked={p.faceMe} onChange={(e) => changeSettings({ faceMe: e.target.checked })} />
          {t("follow.faceMe")}
        </label>
      )}
      <div className="text-[10.5px] text-dim leading-snug mt-1 mb-2.5">
        {hold ? t("follow.failsafe", { s: p.lostAfter, name: vehicleName(sysid), mode: hold }) : t("follow.failsafeNoHold", { s: p.lostAfter })}
      </div>
      {err && <div className="text-[11px] text-bad mb-2">{err}</div>}
      {mine ? (
        <button className="btn w-full h-8 border-bad/60 bg-bad/10 text-bad font-semibold gap-1.5" onClick={() => void stopFollowing().then(close)}>
          <Square size={12} fill="currentColor" /> {t("follow.stopFollowing")}
        </button>
      ) : (
        <>
          {why && (
            <div className="text-[11px] text-warn mb-2 flex items-center gap-1.5">
              {why}
              {ground.state === "off" && (
                <button className="underline text-fg" onClick={() => (close(), openDrawer("link"))}>
                  {t("follow.setUp")}
                </button>
              )}
            </div>
          )}
          {other !== null && <div className="text-[10.5px] text-dim mb-2">{t("follow.replaces", { name: vehicleName(other) })}</div>}
          <button className="btn w-full h-8 bg-primary border-primary text-primary-fg font-semibold disabled:opacity-50" disabled={!!why || busy} onClick={() => void start()}>
            <LocateFixed size={13} /> {busy ? t("follow.starting") : t("follow.start")}
          </button>
        </>
      )}
    </Popover>
  );
}

function errorText(e: unknown, t: TFunction): string {
  const err = e as { code?: string; detail?: string };
  const code = err?.code ?? "io";
  return t(`follow.cmdErr.${code}`, { defaultValue: t("follow.cmdErr.other", { detail: err?.detail ?? String(e) }), detail: err?.detail ?? "" });
}

function TrackerPopover({ sysid, x, y }: { sysid: number; x: number; y: number }) {
  const { t } = useTranslation();
  const close = () => useFollow.getState().set({ trackerPop: null });
  const tr = useFollow((s) => s.o.trackers.find((x) => x.sysid === sysid));
  const vehicles = useFleet((f) => f.vehicles);
  const ground = useFollow((s) => s.o.ground);
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  if (!tr) return null;
  const st = trackerState(tr);
  const run = async (what: string, f: () => Promise<unknown>, ok?: string) => {
    setBusy(what);
    setMsg(null);
    try {
      await f();
      if (ok) setMsg({ ok: true, text: ok });
    } catch (e) {
      setMsg({ ok: false, text: errorText(e, t) });
    } finally {
      setBusy(null);
    }
  };
  const fix = ground.fix;
  const sameId = tr.target === tr.sysid;
  return (
    <Popover x={x} y={y} onClose={close} width={320} title={<>{t("follow.tracker")} <span className="text-dim font-normal num text-[11px]">{t("follow.sys", { id: tr.sysid })}</span></>} sub={`${t(`follow.tstate.${st}`)} · ${linkLabel(tr.link)}`}>
      <div className="flex items-center gap-3 mb-2.5">
        <Dial yaw={tr.yaw} want={tr.wantBearing} />
        <div className="flex-1 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-[12px]">
          <span className="text-dim">{t("follow.azimuth")}</span>
          <span className="num">{tr.yaw === null ? "—" : `${Math.round(tr.yaw)}°`}</span>
          <span className="text-dim">{t("follow.elevation")}</span>
          <span className="num">{tr.pitch === null ? "—" : `${Math.round(tr.pitch)}°`}</span>
          <span className="text-dim">{t("follow.range")}</span>
          <span className="num">{tr.distance ? fmtRange(tr.distance) : "—"}</span>
          <span className="text-dim">{t("follow.error")}</span>
          <span className={`num ${pointingError(tr) !== null && (pointingError(tr) ?? 0) < 5 ? "text-ok" : "text-warn"}`}>{pointingError(tr) === null ? "—" : `${pointingError(tr)!.toFixed(1)}°`}</span>
        </div>
      </div>
      <label className="flex items-center gap-2 mb-2">
        <span className="text-[12px] text-muted w-[56px]">{t("follow.target")}</span>
        <select
          className="input flex-1 h-7 text-[12px]"
          value={tr.targetChosen ? String(tr.target) : ""}
          onChange={(e) => void run("target", () => core.trackerSetTarget(sysid, e.target.value ? Number(e.target.value) : null))}
        >
          <option value="">{t("follow.targetActive")}</option>
          {vehicles.map((v) => (
            <option key={v.sysid} value={v.sysid}>
              {vehicleName(v.sysid)}
            </option>
          ))}
        </select>
      </label>
      {sameId && <div className="text-[11px] text-warn mb-2">{t("follow.sameId", { id: tr.sysid })}</div>}
      <div className="flex gap-1.5">
        {tr.mode === "AUTO" ? (
          <button className="btn flex-1 h-8 gap-1.5" disabled={!!busy} onClick={() => void run("mode", () => core.trackerMode(sysid, "STOP"))}>
            <Square size={11} fill="currentColor" /> {t("follow.trackerStop")}
          </button>
        ) : (
          <button className="btn flex-1 h-8 bg-primary border-primary text-primary-fg font-semibold gap-1.5" disabled={!!busy} onClick={() => void run("mode", () => core.trackerMode(sysid, "AUTO"))}>
            <Crosshair size={13} /> {t("follow.trackerTrack")}
          </button>
        )}
        <button
          className="btn h-8 gap-1.5"
          disabled={!!busy || !fix}
          title={fix ? t("follow.placeHereHelp") : t("follow.placeHereNoFix")}
          onClick={() => fix && void run("pos", () => core.trackerSetPosition(sysid, fix.lat, fix.lon, fix.altMsl ?? 0), t("follow.placedHere"))}
        >
          <MapPin size={12} /> {t("follow.placeHere")}
        </button>
      </div>
      {msg && <div className={`text-[11px] mt-2 ${msg.ok ? "text-ok" : "text-bad"}`}>{msg.text}</div>}
      <div className="flex items-end gap-2 mt-2">
        <div className="flex-1 text-[10.5px] text-dim leading-snug">{tr.forwarded > 0 ? t("follow.forwarding", { n: tr.forwarded }) : t("follow.direct")}</div>
        <button
          className="text-[11px] text-primary hover:underline shrink-0"
          onClick={() => {
            close();
            // Setup › Antenna tracker: servos, limits, gains and a test move.
            useApp.getState().set({ view: "setup", setupPage: "tracker" });
            useApp.getState().closeUnpinnedDrawers();
          }}
        >
          {t("tracker.setupLink")}
        </button>
      </div>
    </Popover>
  );
}

function fmtRange(m: number) {
  return m >= 1000 ? `${(m / 1000).toFixed(2)} km` : `${Math.round(m)} m`;
}

/** A small compass: where the tracker points, and (faint) where it wants to. */
export function Dial({ yaw, want }: { yaw: number | null; want: number | null }) {
  return (
    <svg width="84" height="84" viewBox="-42 -42 84 84" className="shrink-0">
      <circle r="40" className="fill-bg stroke-line" />
      {[0, 90, 180, 270].map((a) => (
        <line key={a} x1="0" y1="-40" x2="0" y2="-34" className="stroke-dim" transform={`rotate(${a})`} />
      ))}
      <text y="-25" textAnchor="middle" fontSize="8" className="fill-dim">
        N
      </text>
      {want !== null && <path d="M-9 -30 A 31 31 0 0 1 9 -30" transform={`rotate(${want})`} stroke="var(--primary)" strokeOpacity={0.35} strokeWidth={7} fill="none" />}
      {yaw !== null && <line x1="0" y1="0" x2="0" y2="-33" transform={`rotate(${yaw})`} stroke="var(--primary)" strokeWidth={2.5} strokeLinecap="round" />}
      <circle r="3" fill="var(--primary)" />
    </svg>
  );
}
