// Dive card gadget (ArduSub, mock B): depth with the held target and its
// −/+, a five-minute depth graph over the sea floor, lights, camera tilt,
// pilot gain, the sub's modes with Surface, and leak, water, tether and
// pressure. Lives in a gadget frame, so the layout manager places it and it
// can be locked and popped out. Every control goes through the core
// (lib/sub.ts, lib/payload.ts); nothing here speaks MAVLink.
import { changeMode } from "../lib/armFirst";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { ArrowUpToLine, Camera, ExternalLink, Lock, LockOpen, Minus, Palette, Plus, Sun, Trash2, Waves } from "lucide-react";
import { core } from "../lib/core";
import { pick, refOf, send, stream, usePayload, watchPayload } from "../lib/payload";
import type { GadgetCfg } from "../lib/store";
import { useApp } from "../lib/store";
import { fmtNum, toDisplay, unitOf, useUnits } from "../lib/units";
import { DEPTH_STEP, fmtTurns, graphRange, lightsLevel, noLights, pct, press, stepDepth, subModeLabel, subOf, useDive, type DiveSample } from "../lib/sub";
import { Item, MenuBox, Sep } from "./GadgetMenu";

export type DiveMenuAt = { x: number; y: number };

export interface DiveFrame {
  appearance: () => void;
  popOut?: () => void;
  toggleLock: () => void;
  remove: () => void;
}

/** Gadget size for the Dive card. */
export const DIVE_SIZE = { w: 300, h: 470 };

/** Modes in the card's grid, two rows of three. */
const GRID = ["MANUAL", "STABILIZE", "ACRO", "ALT_HOLD", "POSHOLD", "SURFTRAK"];

const sec = "px-3 py-2 border-t border-line/60";
const head = "flex items-center gap-1.5 text-[9.5px] font-semibold uppercase tracking-[0.08em] text-dim";
const sq = "h-6 w-6 grid place-items-center rounded border border-line bg-raised hover:border-primary/60 disabled:opacity-40";

export function DiveCard({ g, frame, menu, setMenu, returnFocus }: { g: GadgetCfg; frame: DiveFrame; menu: DiveMenuAt | null; setMenu: (m: DiveMenuAt | null) => void; returnFocus: () => void }) {
  const { t } = useTranslation();
  useUnits((u) => `${u.alt}${u.temp}`);
  const has = useApp((s) => !!subOf(s.t));
  return (
    <div className="absolute inset-0 flex flex-col text-[11.5px] overflow-hidden" onContextMenu={(e) => (e.preventDefault(), e.stopPropagation(), setMenu({ x: e.clientX, y: e.clientY }))}>
      <div className="flex items-center gap-1.5 h-8 px-3 shrink-0">
        <Waves size={13} className="text-primary shrink-0" />
        <span className="text-[12.5px] font-semibold" data-gl="title">
          {t("sub.dive")}
        </span>
      </div>
      {has ? (
        <>
          <DepthSection />
          <LightsTilt />
          <GainSection />
          <ModeSection />
          <Footer />
        </>
      ) : (
        <div className="flex-1 grid place-items-center text-dim px-4 text-center" data-gl="detail">
          {t("sub.noSub")}
        </div>
      )}
      {menu && <DiveMenu locked={!!g.locked} at={menu} frame={frame} onClose={() => setMenu(null)} returnFocus={returnFocus} />}
    </div>
  );
}

function DepthSection() {
  const { t } = useTranslation();
  const depth = useApp((s) => subOf(s.t)?.depth ?? 0);
  const target = useApp((s) => (subOf(s.t)?.has_target ? subOf(s.t)!.target_depth : null));
  const holding = useApp((s) => s.t?.mode === "ALT_HOLD");
  const u = unitOf("alt");
  return (
    <div className={sec}>
      <div className={head}>
        <span data-gl="label">{t("sub.mode.ALT_HOLD")}</span>
        <span className="ms-auto normal-case tracking-normal font-normal" data-gl="detail">
          {t("sub.last5")}
        </span>
      </div>
      <div className="flex items-center gap-1.5 mt-0.5">
        <span className="num text-[24px] font-semibold leading-none" data-gl="value">
          {fmtNum("alt", depth, 1)}
          <span className="text-[11px] text-dim ms-1">{u}</span>
        </span>
        <span className="ms-auto flex items-center gap-1">
          <button className={sq} disabled={!holding} title={t("sub.shallower")} aria-label={t("sub.shallower")} onClick={() => void stepDepth(-DEPTH_STEP)}>
            <Minus size={12} />
          </button>
          <span className="num min-w-[58px] h-6 px-1.5 grid place-items-center rounded border border-line text-primary" data-gl="detail">{target === null ? "—" : `${fmtNum("alt", target, 1)} ${u}`}</span>
          <button className={sq} disabled={!holding} title={t("sub.deeper")} aria-label={t("sub.deeper")} onClick={() => void stepDepth(DEPTH_STEP)}>
            <Plus size={12} />
          </button>
        </span>
      </div>
      <DiveGraph />
    </div>
  );
}

/** Depth (blue), target (orange dashes) and the floor (brown) over the last five minutes; deeper is lower. */
function DiveGraph() {
  const { t } = useTranslation();
  const samples = useDive((d) => d.samples);
  const W = 270;
  const H = 54;
  const [lo, hi] = graphRange(samples);
  const y = (v: number) => ((v - lo) / (hi - lo)) * H;
  const x = (i: number) => (samples.length <= 1 ? W : (i / (samples.length - 1)) * W);
  const line = (k: keyof DiveSample) => {
    let d = "";
    samples.forEach((p, i) => {
      const v = p[k];
      if (!Number.isFinite(v)) return;
      d += `${d && Number.isFinite(samples[i - 1]?.[k]) ? "L" : "M"}${x(i).toFixed(1)},${y(v).toFixed(1)}`;
    });
    return d;
  };
  const floor = samples.some((p) => Number.isFinite(p.floor)) ? `${line("floor")}L${W},${H}L0,${H}Z` : "";
  return (
    <div className="mt-1.5">
      <svg viewBox={`0 0 ${W} ${H}`} className="w-full h-[54px]" preserveAspectRatio="none" aria-hidden>
        {floor && <path d={floor} fill="rgba(146,104,58,.55)" />}
        <path d={line("target")} fill="none" stroke="#f97316" strokeWidth="1.2" strokeDasharray="4 3" vectorEffect="non-scaling-stroke" />
        <path d={line("depth")} fill="none" stroke="#7dd3fc" strokeWidth="1.6" vectorEffect="non-scaling-stroke" />
      </svg>
      <div className="flex gap-3 text-[10px] text-dim mt-0.5" data-gl="detail">
        <span className="flex items-center gap-1">
          <span className="h-0.5 w-3 bg-[#7dd3fc]" />
          {t("sub.graphDepth")}
        </span>
        <span className="flex items-center gap-1">
          <span className="h-0 w-3 border-t border-dashed border-[#f97316]" />
          {t("sub.graphTarget")}
        </span>
        <span className="flex items-center gap-1">
          <span className="h-2 w-2 bg-[rgba(146,104,58,.8)]" />
          {t("sub.graphBottom")}
        </span>
        <span className="ms-auto num">{`${toDisplay("alt", hi, undefined).toFixed(0)} ${unitOf("alt")}`}</span>
      </div>
    </div>
  );
}

function LightsTilt() {
  const { t } = useTranslation();
  const level = useApp((s) => lightsLevel(subOf(s.t)?.lights1));
  const lights = level ?? 0;
  // No servo on the lights function: Brighter and Dimmer would change nothing.
  const dark = useApp((s) => noLights(subOf(s.t)));
  const noOut = dark ? t("sub.setup.noOutput") : undefined;
  const tilt = useApp((s) => (subOf(s.t)?.has_cam_pitch ? subOf(s.t)!.cam_pitch : null));
  const view = usePayload((p) => p.view);
  useEffect(() => watchPayload(), []);
  const g = pick(view?.gimbals ?? [], null);
  const [drag, setDrag] = useState<number | null>(null);
  const shown = drag ?? tilt ?? 0;
  const lo = g?.pitch_min ?? -90;
  const hi = g?.pitch_max ?? 90;
  const aim = (v: number, wait: boolean) => {
    if (!g) return;
    const ref = refOf(g);
    if (wait) void send(() => core.gimbalPoint(ref, v, 0, false, true));
    else stream(() => core.gimbalPoint(ref, v, 0, false, false));
  };
  return (
    <>
      <div className={sec}>
        <div className={head}>
          <Sun size={10} />
          <span data-gl="label">{t("sub.lights")}</span>
          <span className="ms-auto num text-[12px] text-fg normal-case tracking-normal" data-gl="value" title={noOut ?? (level === null ? t("sub.lightsOff") : undefined)}>
            {dark || level === null ? "—" : `${pct(lights)}%`}
          </span>
        </div>
        <div className="flex items-center gap-2 mt-1">
          <button className={sq} title={noOut ?? t("sub.dimmer")} aria-label={t("sub.dimmer")} disabled={dark} onClick={() => void press("lights1_dimmer")}>
            <Minus size={12} />
          </button>
          <div className="flex-1 h-1.5 rounded-full bg-raised overflow-hidden" role="meter" aria-valuenow={level === null ? undefined : Math.round(lights * 100)} aria-valuetext={level === null ? t("sub.lightsOff") : undefined} aria-valuemin={0} aria-valuemax={100} aria-label={t("sub.lights")}>
            <div className="h-full bg-[#facc15]" style={{ width: `${pct(lights)}%` }} />
          </div>
          <button className={sq} title={noOut ?? t("sub.brighter")} aria-label={t("sub.brighter")} disabled={dark} onClick={() => void press("lights1_brighter")}>
            <Plus size={12} />
          </button>
        </div>
      </div>
      <div className={sec}>
        <div className={head}>
          <Camera size={10} />
          <span data-gl="label">{t("sub.camTilt")}</span>
          <span className="ms-auto num text-[12px] text-fg normal-case tracking-normal" data-gl="value">{tilt === null && drag === null ? "—" : `${Math.round(shown)}°`}</span>
        </div>
        <div className="flex items-center gap-2 mt-1">
          <span className="num text-[10px] text-dim" data-gl="detail">
            {Math.round(lo)}
          </span>
          <input
            type="range"
            className="flex-1 accent-primary"
            min={lo}
            max={hi}
            step={1}
            value={shown}
            disabled={!g}
            aria-label={t("sub.camTilt")}
            onChange={(e) => {
              const v = +e.target.value;
              setDrag(v);
              aim(v, false);
            }}
            onPointerUp={() => {
              if (drag !== null) aim(drag, true);
              setDrag(null);
            }}
            onKeyUp={() => {
              if (drag !== null) aim(drag, true);
              setDrag(null);
            }}
          />
          <span className="num text-[10px] text-dim" data-gl="detail">
            {Math.round(hi)}
          </span>
          <button className="h-6 px-2 rounded border border-line bg-raised hover:border-primary/60 text-[11px]" onClick={() => void press("mount_center")}>
            <span data-gl="label">{t("sub.centre")}</span>
          </button>
        </div>
      </div>
    </>
  );
}

function GainSection() {
  const { t } = useTranslation();
  const gain = useApp((s) => subOf(s.t)?.pilot_gain ?? 0);
  return (
    <div className={`${sec} flex items-center gap-2`}>
      <span className={head} data-gl="label">
        {t("sub.gain")}
      </span>
      <span className="ms-auto flex items-center gap-1">
        <button className={sq} title={t("sub.gainDown")} aria-label={t("sub.gainDown")} onClick={() => void press("gain_dec")}>
          <Minus size={12} />
        </button>
        <span className="num w-11 text-center text-[13px] text-primary" data-gl="value" data-gl-tone>{pct(gain)}%</span>
        <button className={sq} title={t("sub.gainUp")} aria-label={t("sub.gainUp")} onClick={() => void press("gain_inc")}>
          <Plus size={12} />
        </button>
      </span>
    </div>
  );
}

function ModeSection() {
  const { t } = useTranslation();
  const mode = useApp((s) => s.t?.mode ?? "");
  const modes = useApp((s) => s.modes);
  const have = new Set(modes.map((m) => m.name));
  const set = (m: string) => {
    if (m !== mode) void changeMode(m);
  };
  return (
    <div className={sec}>
      <div className={head} data-gl="label">
        {t("sub.mode.title")}
      </div>
      <div className="grid grid-cols-3 gap-1 mt-1">
        {GRID.filter((m) => have.has(m)).map((m) => (
          <button key={m} className={`h-7 rounded border text-[11.5px] ${m === mode ? "border-primary text-primary bg-primary/10" : "border-line bg-raised hover:border-primary/60"}`} aria-pressed={m === mode} onClick={() => set(m)}>
            <span data-gl="label">{subModeLabel(m)}</span>
          </button>
        ))}
      </div>
      {have.has("SURFACE") && (
        <button className={`mt-1 w-full h-7 rounded border flex items-center justify-center gap-1.5 text-[12px] ${mode === "SURFACE" ? "border-primary text-primary bg-primary/10" : "border-sky-400/50 text-sky-300 hover:bg-sky-400/10"}`} aria-pressed={mode === "SURFACE"} onClick={() => set("SURFACE")}>
          <ArrowUpToLine size={12} />
          <span data-gl="label">{subModeLabel("SURFACE")}</span>
        </button>
      )}
    </div>
  );
}

function Footer() {
  const { t } = useTranslation();
  const leak = useApp((s) => !!subOf(s.t)?.leak);
  const turns = useApp((s) => subOf(s.t)?.tether_turns ?? 0);
  const wTemp = useApp((s) => (subOf(s.t)?.has_water ? subOf(s.t)!.water_temp : null));
  const wBar = useApp((s) => (subOf(s.t)?.has_water ? subOf(s.t)!.water_pressure : null));
  const cell = "flex items-center gap-2";
  return (
    <div className={`${sec} mt-auto grid grid-cols-2 gap-x-4 gap-y-0.5 text-[11px]`}>
      <span className={cell}>
        <span className="text-dim" data-gl="label">
          {t("sub.leak")}
        </span>
        <span className={`ms-auto ${leak ? "text-bad font-semibold" : "text-ok"}`} data-gl="value" data-gl-tone>{leak ? t("sub.wet") : t("sub.dry")}</span>
      </span>
      <span className={cell}>
        <span className="text-dim" data-gl="label">
          {t("sub.water")}
        </span>
        <span className="ms-auto num" data-gl="value">{wTemp === null ? "—" : `${fmtNum("temp", wTemp, 1)} ${unitOf("temp")}`}</span>
      </span>
      <span className={cell}>
        <span className="text-dim" data-gl="label">
          {t("sub.tether")}
        </span>
        <span className="ms-auto num" data-gl="value">{t("sub.turns", { n: fmtTurns(turns) })}</span>
      </span>
      <span className={cell}>
        <span className="text-dim" data-gl="label">
          {t("sub.pressure")}
        </span>
        <span className="ms-auto num" data-gl="value">{wBar === null ? "—" : `${wBar.toFixed(2)} bar`}</span>
      </span>
    </div>
  );
}

function DiveMenu({ locked, at, frame, onClose, returnFocus }: { locked: boolean; at: DiveMenuAt; frame: DiveFrame; onClose: () => void; returnFocus: () => void }) {
  const { t } = useTranslation();
  const run1 = (f: () => void) => () => {
    onClose();
    f();
  };
  return (
    <MenuBox at={at} label={t("sub.dive")} onClose={onClose} returnFocus={returnFocus}>
      <Item icon={Palette} onClick={run1(frame.appearance)}>
        {t("gadgetLook.open")}
      </Item>
      {frame.popOut && (
        <Item icon={ExternalLink} onClick={run1(frame.popOut)}>
          {t("gadget.popOut")}
        </Item>
      )}
      <Item icon={locked ? LockOpen : Lock} onClick={run1(frame.toggleLock)}>
        {locked ? t("gadget.unlock") : t("gadget.lock")}
      </Item>
      <Sep />
      <Item icon={Trash2} danger onClick={run1(frame.remove)}>
        {t("sub.removeDive")}
        <span className="kbd ms-auto">Del</span>
      </Item>
    </MenuBox>
  );
}
