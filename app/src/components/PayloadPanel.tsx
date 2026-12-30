// Gimbal & camera gadget: aim the gimbal (pad, sliders, presets, follow or
// lock, point at a map location) and run the camera (photo, video, mode,
// zoom, focus, and the settings and storage its definition file describes). Lives in a gadget frame, so it is placed by the layout
// manager, can be locked and popped out to the gadget board. Only what the
// core found on the vehicle is shown, each part driven by the protocol it
// speaks; commands go through lib/payload.ts and guard().
import { useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { EXAMPLE_PAYLOAD, ExampleValues } from "../lib/gadgetExample";
import {
  ArrowDownToLine,
  Camera,
  ChevronDown,
  Circle,
  Crosshair,
  Focus,
  Lock,
  Palette,
  LockOpen,
  Minus,
  MoveDown,
  Plus,
  RefreshCw,
  ScanEye,
  Square,
  Trash2,
  Video,
  X,
  type LucideIcon,
} from "lucide-react";
import { core, type CameraView, type GimbalView, type PartRef } from "../lib/core";
import { clampTo, fmtDuration, PAD_RATE, padRates, padSpot, pick, recordState, refOf, send, stream, usePayload, watchPayload } from "../lib/payload";
import { mapCommand, useMapTools } from "../lib/mapTools";
import { signedFixed } from "../lib/units";
import { BOARD } from "../lib/gadgetBoard";
import { live, type GadgetCfg } from "../lib/store";
import { MenuBox, Item, Sep, MoveItems, type MoveTo } from "./GadgetMenu";
import { CameraSettings } from "./CameraSettings";
import { isolate } from "../lib/bidi";
import { useLetGo } from "../lib/useLostFocus";

export type PayloadMenuAt = { x: number; y: number };

export interface PayloadFrame {
  /** Open the gadget appearance panel. */
  appearance: () => void;
  moves?: MoveTo[];
  toggleLock: () => void;
  remove: () => void;
  /** The height the panel needs for what it shows. */
  fit: (h: number) => void;
}

export function PayloadPanel({
  g,
  frame,
  menu,
  setMenu,
  returnFocus,
}: {
  g: GadgetCfg;
  frame: PayloadFrame;
  menu: PayloadMenuAt | null;
  setMenu: (m: PayloadMenuAt | null) => void;
  returnFocus: () => void;
}) {
  const { t } = useTranslation();
  const example = useContext(ExampleValues);
  const found = usePayload((s) => s.view);
  const view = example ? EXAMPLE_PAYLOAD : found;
  const [gSel, setGSel] = useState<PartRef | null>(null);
  const [cSel, setCSel] = useState<PartRef | null>(null);
  useEffect(() => (example ? undefined : watchPayload()), [example]);

  const gimbal = pick(view?.gimbals ?? [], gSel);
  const camera = pick(view?.cameras ?? [], cSel);
  const searching = !view || view.search !== "done";
  const empty = !gimbal && !camera;

  // The frame takes the height of what is shown (gimbal, camera, both).
  const content = useRef<HTMLDivElement>(null);
  const fit = useRef(frame.fit);
  fit.current = frame.fit;
  useLayoutEffect(() => {
    const el = content.current;
    if (!el) return;
    const ro = new ResizeObserver(() => fit.current(Math.ceil(el.offsetHeight) + 2));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  return (
    <div ref={content} className="flex flex-col text-[11.5px]" onContextMenu={(e) => (e.preventDefault(), e.stopPropagation(), setMenu({ x: e.clientX, y: e.clientY }))}>
      {empty ? (
        <div className="h-[132px] flex flex-col items-center justify-center gap-2 px-5 text-center text-dim">
          <ScanEye size={18} className={searching ? "animate-pulse text-primary" : ""} />
          <span className="leading-snug" data-gl="detail">{!view?.sysid ? t("payload.noVehicle") : searching ? t("payload.searching") : t("payload.nothing")}</span>
          {!searching && !!view?.sysid && (
            <button className="btn h-6 px-2 text-[11px]" onClick={() => void core.payloadSearch()}>
              <RefreshCw size={11} /> <span data-gl="label">{t("payload.searchAgain")}</span>
            </button>
          )}
        </div>
      ) : (
        <>
          {/* Another vehicle's gimbal or camera is another part: what was held or dragged ends. */}
          {gimbal && <GimbalSection key={`g${view!.sysid}/${gimbal.comp}/${gimbal.device}`} sysid={view!.sysid} g={gimbal} all={view!.gimbals} choose={setGSel} />}
          {gimbal && camera && <div className="h-px bg-line/60 mx-2.5" />}
          {camera && <CameraSection key={`c${view!.sysid}/${camera.comp}/${camera.device}`} sysid={view!.sysid} c={camera} all={view!.cameras} choose={setCSel} />}
        </>
      )}
      {menu && <PayloadMenu g={g} at={menu} frame={frame} onClose={() => setMenu(null)} returnFocus={returnFocus} />}
    </div>
  );
}

// ---------------------------------------------------------------- gimbal

function SectionHead({ icon: Icon, title, parts, current, choose, badge, children }: { icon: LucideIcon; title: string; parts: { ref: PartRef; label: string }[]; current: PartRef; choose: (r: PartRef) => void; badge: string; children?: React.ReactNode }) {
  const { t } = useTranslation();
  return (
    <div className="flex items-center gap-1.5 min-h-7 px-2.5 shrink-0">
      <Icon size={12} className="text-primary shrink-0" />
      <span className="text-[10px] font-semibold uppercase tracking-[0.08em] text-dim" data-gl="title">
        {title}
      </span>
      {parts.length > 1 && (
        <label className="relative flex items-center min-w-0">
          <select
            className="appearance-none bg-transparent text-[11px] pe-3.5 truncate cursor-pointer outline-hidden focus-visible:text-primary"
            data-gl="label"
            aria-label={t("payload.choose", { what: title })}
            value={`${current.comp}:${current.device}`}
            onChange={(e) => {
              const [comp, device] = e.target.value.split(":").map(Number);
              choose({ comp, device });
            }}
          >
            {parts.map((p) => (
              <option key={`${p.ref.comp}:${p.ref.device}`} value={`${p.ref.comp}:${p.ref.device}`}>
                {p.label}
              </option>
            ))}
          </select>
          <ChevronDown size={10} className="absolute end-0 pointer-events-none text-dim" />
        </label>
      )}
      <span className="ms-auto flex items-center gap-1.5">
        {children}
        <span className="text-[9px] font-semibold uppercase tracking-wider text-muted border border-line rounded px-1 leading-[14px]" title={t(`payload.protocol.${badge}`)} data-gl="detail">
          {badge}
        </span>
      </span>
    </div>
  );
}

function GimbalSection({ sysid, g, all, choose }: { sysid: number; g: GimbalView; all: GimbalView[]; choose: (r: PartRef) => void }) {
  const { t } = useTranslation();
  const ref = refOf(g);
  const roiPick = useMapTools((s) => s.roiPick);
  // The target the sliders show while dragged, and after, until the gimbal reports.
  const [target, setTarget] = useState<{ pitch: number; yaw: number } | null>(null);
  const lock = g.locked;
  const pitch = target?.pitch ?? g.pitch ?? 0;
  const yaw = target?.yaw ?? g.yaw ?? 0;
  useEffect(() => {
    if (!target) return;
    const id = setTimeout(() => setTarget(null), 1500);
    return () => clearTimeout(id);
  }, [target]);

  const aim = (p: number, y: number, wait: boolean) => {
    const next = { pitch: clampTo(p, g.pitch_min, g.pitch_max), yaw: clampTo(y, g.yaw_min, g.yaw_max) };
    setTarget(next);
    // Locked: keep it locked, at the bearing that yaw is now.
    const y2 = lock ? bearingNow(next.yaw) : next.yaw;
    if (wait) void send(() => core.gimbalPoint(ref, next.pitch, y2, lock, true));
    else stream(() => core.gimbalPoint(ref, next.pitch, y2, lock, false));
  };
  const preset = (p: number, y: number) => aim(p, y, true);
  const parts = all.map((x, i) => ({ ref: refOf(x), label: t("payload.gimbalN", { n: i + 1 }) }));

  return (
    <div className="shrink-0 pb-2">
      <SectionHead icon={Crosshair} title={t("payload.gimbal")} parts={parts} current={ref} choose={choose} badge={g.protocol}>
        {g.retracted && <span className="text-[10px] text-warn" data-gl="detail">
            {t("payload.retracted")}
          </span>}
      </SectionHead>
      {g.controller !== null && (
        <div className="mx-2.5 mb-1.5 flex items-center gap-2 rounded-md border border-warn/50 bg-warn/10 px-2 py-1 text-[10.5px]">
          <span className="flex-1 leading-tight" data-gl="detail">
            {t("payload.otherControl", { id: g.controller })}
          </span>
          <button className="btn h-5 px-1.5 text-[10.5px]" onClick={() => void send(() => core.gimbalTakeControl(ref))}>
            <span data-gl="label">{t("payload.takeControl")}</span>
          </button>
        </div>
      )}
      <div className="flex gap-2 px-2.5">
        <Pad sysid={sysid} g={g} aim={aim} />
        {g.has_pitch && <Slider vertical label={t("payload.pitch")} min={g.pitch_min} max={g.pitch_max} value={pitch} live={g.pitch} onDrag={(v) => aim(v, yaw, false)} onCommit={(v) => aim(v, yaw, true)} />}
      </div>
      {g.has_yaw && (
        <div className="px-2.5 pt-1.5 pe-[38px]">
          <Slider label={t("payload.yaw")} min={g.yaw_min} max={g.yaw_max} value={yaw} live={g.yaw} onDrag={(v) => aim(pitch, v, false)} onCommit={(v) => aim(pitch, v, true)} />
        </div>
      )}
      <div className="flex items-center gap-1 px-2.5 pt-1.5">
        <Readout label={t("payload.pitchShort")} v={g.pitch} />
        {g.has_yaw && <Readout label={t("payload.yawShort")} v={g.yaw} />}
        {g.can_lock && g.has_yaw && (
          <div className="seg ms-auto h-6" role="group" aria-label={t("payload.yawMode")}>
            <button data-on={!lock} title={t("payload.followHint")} onClick={() => lock && void send(() => core.gimbalPoint(ref, g.pitch ?? 0, g.yaw ?? 0, false, true))}>
              {t("payload.follow")}
            </button>
            <button
              data-on={lock}
              title={t("payload.lockHint")}
              // Hold the bearing it points at now: the nose's heading plus where it looks.
              onClick={() => !lock && void send(() => core.gimbalPoint(ref, g.pitch ?? 0, bearingNow(g.yaw ?? 0), true, true))}
            >
              {t("payload.lock")}
            </button>
          </div>
        )}
      </div>
      <div className="grid grid-cols-5 gap-1 px-2.5 pt-2">
        <Tool icon={Crosshair} label={t("payload.center")} onClick={() => preset(0, 0)} />
        <Tool icon={MoveDown} label={t("payload.nadir")} onClick={() => preset(-90, 0)} disabled={g.pitch_min > -89} />
        <Tool icon={ArrowDownToLine} label={t("payload.retract")} onClick={() => void send(() => core.gimbalMode(ref, "retract"))} disabled={!g.can_retract} />
        <Tool
          icon={ScanEye}
          label={t("payload.roi")}
          title={BOARD ? t("payload.roiBoard") : roiPick ? t("payload.roiPicking") : t("payload.roiHint")}
          active={roiPick}
          disabled={!!BOARD}
          onClick={() => useMapTools.getState().set({ roiPick: !roiPick })}
        />
        <Tool icon={X} label={t("payload.roiClear")} title={t("payload.roiClearHint")} onClick={() => mapCommand("roiNone", {})} />
      </div>
    </div>
  );
}

/** The bearing (relative to north, -180..180) of a yaw relative to the nose, now. */
function bearingNow(yaw: number): number {
  const b = (live.t?.heading ?? 0) + yaw;
  return ((((b + 180) % 360) + 360) % 360) - 180;
}

function Readout({ label, v }: { label: string; v: number | null }) {
  return (
    <span className="flex items-baseline gap-1 min-w-[58px]">
      <span className="text-[9.5px] uppercase tracking-wider text-dim" data-gl="label">
        {label}
      </span>
      <span className="num text-[12px] font-semibold" data-gl="value">{v === null ? "—" : isolate(`${signedFixed(v, 0)}°`)}</span>
    </span>
  );
}

function Tool({ icon: Icon, label, onClick, disabled, active, title }: { icon: LucideIcon; label: string; onClick: () => void; disabled?: boolean; active?: boolean; title?: string }) {
  return (
    <button
      className="ab-btn h-[38px] flex-col items-center justify-center gap-0.5"
      style={{ "--c": "var(--primary)" } as React.CSSProperties}
      data-off={disabled || undefined}
      data-active={active || undefined}
      disabled={disabled}
      title={title ?? label}
      aria-label={label}
      aria-pressed={active}
      onClick={onClick}
    >
      <Icon size={13} className="ab-icon" />
      <span className="text-[9.5px] font-medium truncate max-w-full px-0.5" data-gl="label">
        {label}
      </span>
    </button>
  );
}

/**
 * The gimbal pad: the gimbal's range, with where it points now. Dragging
 * works as a joystick (rate control, springs back on release); a double
 * click aims straight at that spot.
 */
function Pad({ sysid, g, aim }: { sysid: number; g: GimbalView; aim: (pitch: number, yaw: number, wait: boolean) => void }) {
  const { t } = useTranslation();
  const box = useRef<HTMLDivElement>(null);
  const [knob, setKnob] = useState<{ x: number; y: number } | null>(null);
  const letGo = useLetGo();
  const spot = padSpot(g);
  const ref = refOf(g);
  // Horizon and straight-ahead lines.
  const zeroY = g.pitch_max > g.pitch_min ? clampTo(g.pitch_max / (g.pitch_max - g.pitch_min), 0, 1) : 0.5;
  const zeroX = g.yaw_max > g.yaw_min ? clampTo(-g.yaw_min / (g.yaw_max - g.yaw_min), 0, 1) : 0.5;

  const start = (e: React.PointerEvent) => {
    // One finger at a time: a second would start another turn.
    if (e.button !== 0 || letGo.current) return;
    e.preventDefault();
    e.stopPropagation();
    const el = box.current!;
    el.setPointerCapture(e.pointerId);
    const r = el.getBoundingClientRect();
    const half = Math.min(r.width, r.height) / 2;
    const at = (ev: { clientX: number; clientY: number }) => ({
      x: clampTo((ev.clientX - (r.left + r.width / 2)) / half, -1, 1),
      y: clampTo((r.top + r.height / 2 - ev.clientY) / half, -1, 1),
    });
    let cur = at(e);
    setKnob(cur);
    const tick = () => {
      const rates = padRates(g.has_yaw ? cur.x : 0, cur.y, PAD_RATE);
      stream(() => core.gimbalRate(sysid, ref, rates.pitch, rates.yaw));
    };
    tick();
    const id = setInterval(tick, 80);
    const move = (ev: PointerEvent) => {
      cur = at(ev);
      setKnob(cur);
    };
    const up = () => {
      letGo.current = null;
      clearInterval(id);
      el.removeEventListener("pointermove", move);
      el.removeEventListener("pointerup", up);
      el.removeEventListener("pointercancel", up);
      setKnob(null);
      // Always stop, so the gimbal never keeps turning.
      void core.gimbalRate(sysid, ref, 0, 0).catch(() => {});
    };
    letGo.current = up;
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerup", up);
    el.addEventListener("pointercancel", up);
  };
  const dbl = (e: React.MouseEvent) => {
    const r = box.current!.getBoundingClientRect();
    const fx = (e.clientX - r.left) / r.width;
    const fy = (e.clientY - r.top) / r.height;
    aim(g.pitch_max - fy * (g.pitch_max - g.pitch_min), g.has_yaw ? g.yaw_min + fx * (g.yaw_max - g.yaw_min) : 0, true);
  };

  return (
    <div
      ref={box}
      className="relative flex-1 h-[118px] rounded-lg border border-line/80 bg-[color-mix(in_oklch,var(--bg),transparent_25%)] overflow-hidden touch-none cursor-grab active:cursor-grabbing"
      data-held
      onPointerDown={start}
      onDoubleClick={dbl}
      title={t("payload.padHint")}
      aria-label={t("payload.padHint")}
    >
      {/* grid */}
      <div className="absolute inset-0 opacity-40" style={{ backgroundImage: "linear-gradient(var(--line) 1px, transparent 1px), linear-gradient(90deg, var(--line) 1px, transparent 1px)", backgroundSize: "25% 25%" }} />
      <div className="absolute start-0 end-0 h-px bg-muted/60" style={{ top: `${zeroY * 100}%` }} />
      {g.has_yaw && <div className="absolute top-0 bottom-0 w-px bg-muted/60" style={{ left: `${zeroX * 100}%` }} />}
      {/* where it points */}
      {spot && (
        <div className="absolute size-3 -ms-1.5 -mt-1.5 rounded-full bg-primary shadow-[0_0_0_3px_color-mix(in_oklch,var(--primary),transparent_70%),0_0_12px_var(--primary)] transition-[left,top] duration-100 ease-linear" style={{ left: `${spot.x * 100}%`, top: `${spot.y * 100}%` }} />
      )}
      {/* joystick */}
      <div className="absolute start-1/2 top-1/2 size-[64px] -ms-[32px] -mt-[32px] rounded-full border border-dashed border-muted/50 pointer-events-none" />
      <div
        className={`absolute start-1/2 top-1/2 size-5 -ms-2.5 -mt-2.5 rounded-full border-2 pointer-events-none ${knob ? "border-primary bg-primary/25" : "border-muted/70 bg-raised/60"}`}
        style={knob ? { transform: `translate(${knob.x * 40}px, ${-knob.y * 40}px)` } : { transition: "transform .15s" }}
      />
      <span className="absolute start-1.5 bottom-1 text-[9px] text-dim pointer-events-none" data-gl="detail">{t("payload.padLabel")}</span>
    </div>
  );
}

/**
 * A slider that streams while dragged and confirms on release. The thumb is
 * the target; a thin mark shows where the gimbal really is.
 */
function Slider({ label, min, max, value, live: actual, vertical, onDrag, onCommit }: { label: string; min: number; max: number; value: number; live: number | null; vertical?: boolean; onDrag: (v: number) => void; onCommit: (v: number) => void }) {
  const track = useRef<HTMLDivElement>(null);
  const span = max - min || 1;
  const frac = (v: number) => clampTo((v - min) / span, 0, 1);
  const at = (e: { clientX: number; clientY: number }) => {
    const r = track.current!.getBoundingClientRect();
    const f = vertical ? 1 - (e.clientY - r.top) / r.height : (e.clientX - r.left) / r.width;
    return Math.round(min + clampTo(f, 0, 1) * span);
  };
  const start = (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const el = track.current!;
    el.setPointerCapture(e.pointerId);
    let v = at(e);
    onDrag(v);
    const move = (ev: PointerEvent) => {
      v = at(ev);
      onDrag(v);
    };
    const up = () => {
      el.removeEventListener("pointermove", move);
      el.removeEventListener("pointerup", up);
      el.removeEventListener("pointercancel", up);
      onCommit(v);
    };
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerup", up);
    el.addEventListener("pointercancel", up);
  };
  const key = (e: React.KeyboardEvent) => {
    const step = e.shiftKey ? 10 : 1;
    const d = { ArrowUp: step, ArrowRight: step, ArrowDown: -step, ArrowLeft: -step } as Record<string, number>;
    if (!(e.key in d)) return;
    e.preventDefault();
    e.stopPropagation();
    onCommit(clampTo(Math.round(value) + d[e.key], min, max));
  };
  const f = frac(value);
  const a = actual === null ? null : frac(actual);
  return (
    <div
      ref={track}
      role="slider"
      tabIndex={0}
      aria-label={label}
      aria-orientation={vertical ? "vertical" : "horizontal"}
      aria-valuemin={Math.round(min)}
      aria-valuemax={Math.round(max)}
      aria-valuenow={Math.round(value)}
      title={label}
      className={`relative shrink-0 touch-none cursor-pointer outline-hidden focus-visible:ring-1 focus-visible:ring-primary rounded ${vertical ? "w-[22px] h-[118px]" : "h-[18px] w-full"}`}
      data-held
      onPointerDown={start}
      onKeyDown={key}
    >
      <div className={`absolute rounded-full bg-line ${vertical ? "start-1/2 -ms-[2px] w-[4px] top-1 bottom-1" : "top-1/2 -mt-[2px] h-[4px] start-1 end-1"}`} />
      {a !== null && <div className={`absolute bg-fg/70 ${vertical ? "start-1 end-1 h-[2px]" : "top-1 bottom-1 w-[2px]"}`} style={vertical ? { bottom: `calc(${a * 100}% - 1px)` } : { left: `calc(${a * 100}% - 1px)` }} />}
      <div
        className="absolute size-3.5 rounded-full bg-primary border-2 border-[var(--panel)] shadow"
        style={vertical ? { left: "50%", marginLeft: -7, bottom: `calc(${f * 100}% - 7px)` } : { top: "50%", marginTop: -7, left: `calc(${f * 100}% - 7px)` }}
      />
    </div>
  );
}

// ---------------------------------------------------------------- camera

function CameraSection({ sysid, c, all, choose }: { sysid: number; c: CameraView; all: CameraView[]; choose: (r: PartRef) => void }) {
  const { t } = useTranslation();
  const ref = refOf(c);
  const rec = recordState(c);
  const [zoomDrag, setZoomDrag] = useState<number | null>(null);
  const parts = all.map((x, i) => ({ ref: refOf(x), label: x.name || t("payload.cameraN", { n: i + 1 }) }));
  const videoMode = c.mode === "video";

  return (
    <div className="pb-2">
      <SectionHead icon={Camera} title={all.length > 1 ? t("payload.camera") : c.name || t("payload.camera")} parts={parts} current={ref} choose={choose} badge={c.protocol}>
        {c.images >= 0 && (
          <span className="num text-[10.5px] text-muted" title={t("payload.images")} data-gl="detail">
            {c.images} <Camera size={9} className="inline -mt-0.5" />
          </span>
        )}
      </SectionHead>
      <div className="flex items-stretch gap-1.5 px-2.5">
        {c.can_photo && (
          <button
            className="ab-btn h-9 flex-1 items-center justify-center gap-1.5"
            style={{ "--c": "var(--primary)" } as React.CSSProperties}
            onClick={() => void send(() => core.cameraPhoto(ref))}
            title={t("payload.photoHint")}
          >
            <Camera size={14} className="ab-icon" />
            <span data-gl="label">{t("payload.photo")}</span>
          </button>
        )}
        {rec && (
          <button
            className="ab-btn h-9 flex-1 items-center justify-center gap-1.5"
            style={{ "--c": "var(--bad)" } as React.CSSProperties}
            data-active={c.recording || undefined}
            onClick={() => void send(() => core.cameraVideo(ref, rec === "start"))}
            aria-pressed={c.recording}
          >
            {c.recording ? <Square size={11} className="ab-icon fill-current" /> : <Circle size={12} className="ab-icon fill-current" />}
            {c.recording ? (
              <span className="num" data-gl="value" data-gl-tone>
                {fmtDuration(c.recording_ms)}
              </span>
            ) : (
              <span data-gl="label">{t("payload.record")}</span>
            )}
          </button>
        )}
        {c.has_modes && (
          <div className="seg h-9 shrink-0" role="group" aria-label={t("payload.mode")}>
            <button data-on={c.mode === "image"} title={t("payload.modeImage")} aria-label={t("payload.modeImage")} onClick={() => c.mode !== "image" && void send(() => core.cameraMode(ref, "image"))}>
              <Camera size={13} />
            </button>
            <button data-on={videoMode} title={t("payload.modeVideo")} aria-label={t("payload.modeVideo")} onClick={() => !videoMode && void send(() => core.cameraMode(ref, "video"))}>
              <Video size={13} />
            </button>
          </div>
        )}
      </div>
      {(c.can_zoom || c.can_focus) && (
        <div className="grid gap-1.5 px-2.5 pt-2">
          {c.can_zoom && (
            <div className="flex items-center gap-1.5">
              <span className="w-10 text-[9.5px] uppercase tracking-wider text-dim" data-gl="label">
                {t("payload.zoom")}
              </span>
              <Hold icon={Minus} label={t("payload.zoomOut")} on={() => void core.cameraZoom(sysid, ref, { type: "step", value: -1 }).catch(() => {})} off={() => void core.cameraZoom(sysid, ref, { type: "step", value: 0 }).catch(() => {})} />
              {c.zoom !== null ? (
                <div className="flex-1">
                  <Slider label={t("payload.zoomLevel")} min={0} max={100} value={zoomDrag ?? c.zoom} live={c.zoom} onDrag={setZoomDrag} onCommit={(v) => (setZoomDrag(null), void send(() => core.cameraZoom(sysid, ref, { type: "level", value: v })))} />
                </div>
              ) : (
                <span className="flex-1" />
              )}
              <Hold icon={Plus} label={t("payload.zoomIn")} on={() => void core.cameraZoom(sysid, ref, { type: "step", value: 1 }).catch(() => {})} off={() => void core.cameraZoom(sysid, ref, { type: "step", value: 0 }).catch(() => {})} />
              <span className="num w-8 text-end text-[11px] text-muted" data-gl="value">{c.zoom === null ? "" : isolate(`${Math.round(zoomDrag ?? c.zoom)}%`)}</span>
            </div>
          )}
          {c.can_focus && (
            <div className="flex items-center gap-1.5">
              <span className="w-10 text-[9.5px] uppercase tracking-wider text-dim" data-gl="label">
                {t("payload.focus")}
              </span>
              <Hold icon={Minus} label={t("payload.focusNear")} on={() => void core.cameraFocus(sysid, ref, { type: "step", value: -1 }).catch(() => {})} off={() => void core.cameraFocus(sysid, ref, { type: "step", value: 0 }).catch(() => {})} />
              <button className="btn h-6 flex-1 text-[11px]" onClick={() => void send(() => core.cameraFocus(sysid, ref, { type: "auto" }))} title={t("payload.autoFocusHint")}>
                <Focus size={11} /> <span data-gl="label">{t("payload.autoFocus")}</span>
              </button>
              <Hold icon={Plus} label={t("payload.focusFar")} on={() => void core.cameraFocus(sysid, ref, { type: "step", value: 1 }).catch(() => {})} off={() => void core.cameraFocus(sysid, ref, { type: "step", value: 0 }).catch(() => {})} />
              <span className="w-8" />
            </div>
          )}
        </div>
      )}
      <CameraSettings c={c} />
    </div>
  );
}

/** A button that acts while held (continuous zoom and focus). */
function Hold({ icon: Icon, label, on, off }: { icon: LucideIcon; label: string; on: () => void; off: () => void }) {
  const letGo = useLetGo();
  const press = () => {
    letGo.current = () => {
      letGo.current = null;
      off();
    };
    on();
  };
  const down = (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    press();
  };
  const up = () => letGo.current?.();
  return (
    <button
      className="btn h-6 w-7 px-0 justify-center"
      title={label}
      aria-label={label}
      data-held
      onPointerDown={down}
      onPointerUp={up}
      onPointerCancel={up}
      onKeyDown={(e) => (e.key === " " || e.key === "Enter") && !e.repeat && press()}
      onKeyUp={(e) => (e.key === " " || e.key === "Enter") && up()}
      onBlur={up}
    >
      <Icon size={12} />
    </button>
  );
}

// ---------------------------------------------------------------- menu

function PayloadMenu({ g, at, frame, onClose, returnFocus }: { g: GadgetCfg; at: PayloadMenuAt; frame: PayloadFrame; onClose: () => void; returnFocus: () => void }) {
  const { t } = useTranslation();
  const run = (f: () => void) => () => {
    onClose();
    f();
  };
  return (
    <MenuBox at={at} label={t("payload.title")} onClose={onClose} returnFocus={returnFocus}>
      <Item icon={RefreshCw} onClick={run(() => void core.payloadSearch())}>
        {t("payload.searchAgain")}
      </Item>
      <Sep />
      <Item icon={Palette} onClick={run(frame.appearance)}>
        {t("gadgetLook.open")}
      </Item>
      <MoveItems moves={frame.moves} run={run} />
      <Item icon={g.locked ? LockOpen : Lock} onClick={run(frame.toggleLock)}>
        {g.locked ? t("gadget.unlock") : t("gadget.lock")}
      </Item>
      <Sep />
      <Item icon={Trash2} danger onClick={run(frame.remove)}>
        {t("payload.remove")}
        <span className="kbd ms-auto">Del</span>
      </Item>
    </MenuBox>
  );
}
