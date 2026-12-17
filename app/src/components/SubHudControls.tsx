// ArduSub controls on the video (mock A): lights, pilot gain and water in a
// card bottom left, the sub's modes with Surface along the bottom, and the
// leak probe, tether turns and hull temperature bottom right. Only on a big
// HUD (the main view); the small panel stays a plain HUD, and the Dive card
// gadget carries the same controls anywhere.
import { changeMode } from "../lib/armFirst";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ArrowUpToLine, Droplet, Minus, Plus, RotateCw, Sun, Thermometer } from "lucide-react";
import { useApp } from "../lib/store";
import { fmtNum, unitOf, useUnits } from "../lib/units";
import { useBlocker } from "../lib/placement";
import { SUB_BAR_MODES, controlsFit, fmtTurns, lightsLevel, noLights, pct, press, subModeLabel, subOf } from "../lib/sub";

export function SubHudControls() {
  const box = useRef<HTMLDivElement>(null);
  const lights = useRef<HTMLDivElement>(null);
  const modes = useRef<HTMLDivElement>(null);
  const status = useRef<HTMLDivElement>(null);
  const [fit, setFit] = useState(false);
  const isSub = useApp((s) => !!subOf(s.t));
  // On the main view the cards are fixed parts of it: the telemetry strip,
  // gadgets and the joystick step around them. (Inside the small panel the
  // placement scope is off and these do nothing.)
  useBlocker("subLights", lights);
  useBlocker("subModes", modes);
  useBlocker("subStatus", status);
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setFit(controlsFit(el.clientWidth, el.clientHeight)));
    ro.observe(el);
    return () => ro.disconnect();
  }, [isSub]);
  if (!isSub) return null;
  return (
    <div ref={box} className="absolute inset-0 pointer-events-none" data-sub-controls>
      {fit && (
        <div className="absolute inset-x-3 bottom-3 flex items-end justify-between gap-3">
          <div ref={lights}>
            <LightsCard />
          </div>
          <div ref={modes} className="mx-auto">
            <ModeBar />
          </div>
          <div ref={status}>
            <StatusCard />
          </div>
        </div>
      )}
    </div>
  );
}

const card = "pointer-events-auto rounded-lg bg-black/70 border border-white/10 backdrop-blur-[2px] text-white shadow-[0_6px_20px_rgba(0,0,0,.4)]";
const mini = "h-5 w-5 grid place-items-center rounded bg-white/10 enabled:hover:bg-white/20 text-white/90 disabled:opacity-40";

/** Five steps, filled to the value: the look of the mock's level bars. */
function Steps({ v, color }: { v: number; color: string }) {
  const n = Math.round(Math.max(0, Math.min(1, v)) * 5);
  return (
    <span className="flex gap-0.5 mt-1">
      {[0, 1, 2, 3, 4].map((i) => (
        <span key={i} className="h-1 w-4 rounded-full" style={{ background: i < n ? color : "rgba(255,255,255,.18)" }} />
      ))}
    </span>
  );
}

function LightsCard() {
  const { t } = useTranslation();
  useUnits((u) => u.temp);
  const lights = useApp((s) => lightsLevel(subOf(s.t)?.lights1));
  const gain = useApp((s) => subOf(s.t)?.pilot_gain ?? 0);
  const info = useApp((s) => !!subOf(s.t)?.has_info);
  // No servo on the lights function: Brighter and Dimmer would change nothing.
  const dark = useApp((s) => noLights(subOf(s.t)));
  const wTemp = useApp((s) => (subOf(s.t)?.has_water ? subOf(s.t)!.water_temp : null));
  const wBar = useApp((s) => (subOf(s.t)?.has_water ? subOf(s.t)!.water_pressure : null));
  return (
    <div className={`${card} flex items-stretch gap-4 px-3 py-2`}>
      <Level label={t("sub.lights")} icon={<Sun size={10} />} value={info && !dark && lights !== null ? pct(lights) : "—"} unit={lights === null ? "" : "%"} title={info && !dark && lights === null ? t("sub.lightsOff") : undefined} bar={<Steps v={lights ?? 0} color="#facc15" />} down={() => void press("lights1_dimmer")} up={() => void press("lights1_brighter")} downLabel={t("sub.dimmer")} upLabel={t("sub.brighter")} off={dark ? t("sub.setup.noOutput") : undefined} />
      <Level label={t("sub.gain")} value={info ? pct(gain) : "—"} unit="%" bar={<Steps v={gain} color="#f97316" />} down={() => void press("gain_dec")} up={() => void press("gain_inc")} downLabel={t("sub.gainDown")} upLabel={t("sub.gainUp")} />
      <div className="min-w-[64px]">
        <div className="text-[9.5px] font-semibold uppercase tracking-[0.08em] text-white/60">{t("sub.water")}</div>
        <div className="num text-[19px] font-semibold leading-tight">
          {wTemp === null ? "—" : fmtNum("temp", wTemp, 1)}
          <span className="text-[11px] text-white/60 ms-0.5">{unitOf("temp")}</span>
        </div>
        <div className="num text-[10px] text-white/55">{wBar === null ? "" : `${wBar.toFixed(2)} bar`}</div>
      </div>
    </div>
  );
}

/** `off`: why the buttons can't work (shown as their tooltip; they are disabled). */
function Level(p: { label: string; icon?: React.ReactNode; title?: string; value: string; unit: string; bar: React.ReactNode; down: () => void; up: () => void; downLabel: string; upLabel: string; off?: string }) {
  return (
    <div className="min-w-[92px]" title={p.title}>
      <div className="flex items-center gap-1 text-[9.5px] font-semibold uppercase tracking-[0.08em] text-white/60">
        {p.icon}
        {p.label}
      </div>
      <div className="flex items-center gap-1.5">
        <span className="num text-[19px] font-semibold leading-tight">
          {p.value}
          <span className="text-[11px] text-white/60 ms-0.5">{p.unit}</span>
        </span>
        <span className="ms-auto flex gap-1">
          <button className={mini} title={p.off ?? p.downLabel} aria-label={p.downLabel} onClick={p.down} disabled={!!p.off}>
            <Minus size={11} />
          </button>
          <button className={mini} title={p.off ?? p.upLabel} aria-label={p.upLabel} onClick={p.up} disabled={!!p.off}>
            <Plus size={11} />
          </button>
        </span>
      </div>
      {p.bar}
    </div>
  );
}

function ModeBar() {
  const { t } = useTranslation();
  const mode = useApp((s) => s.t?.mode ?? "");
  const modes = useApp((s) => s.modes);
  const have = new Set(modes.map((m) => m.name));
  const shown = SUB_BAR_MODES.filter((m) => have.has(m));
  const set = (m: string) => {
    if (m !== mode) void changeMode(m);
  };
  return (
    <div className={`${card} flex items-center overflow-hidden text-[12px] mx-auto`} role="group" aria-label={t("sub.modes")}>
      {shown.map((m) => (
        <button key={m} className={`h-8 px-3 border-e border-white/10 hover:bg-white/10 ${m === mode ? "text-primary bg-white/5 font-semibold" : "text-white/90"}`} aria-pressed={m === mode} onClick={() => set(m)}>
          {subModeLabel(m)}
        </button>
      ))}
      {have.has("SURFACE") && (
        <button className={`h-8 px-3 flex items-center gap-1 hover:bg-white/10 ${mode === "SURFACE" ? "text-primary font-semibold" : "text-white/90"}`} aria-pressed={mode === "SURFACE"} onClick={() => set("SURFACE")}>
          <ArrowUpToLine size={12} />
          {subModeLabel("SURFACE")}
        </button>
      )}
    </div>
  );
}

function StatusCard() {
  const { t } = useTranslation();
  useUnits((u) => u.temp);
  const leak = useApp((s) => !!subOf(s.t)?.leak);
  const turns = useApp((s) => subOf(s.t)?.tether_turns ?? 0);
  const info = useApp((s) => !!subOf(s.t)?.has_info);
  const inside = useApp((s) => {
    const x = subOf(s.t);
    return x?.has_inside ? x.inside_temp : null;
  });
  const row = "flex items-center gap-2 h-5";
  return (
    <div className={`${card} px-3 py-1.5 text-[11.5px] min-w-[180px]`}>
      <div className={row}>
        <span className={`h-2 w-2 rounded-full ${leak ? "bg-bad animate-pulse" : "bg-ok"}`} />
        <Droplet size={11} className="text-white/60" />
        <span>{t("sub.leakSensor")}</span>
        <span className={`ms-auto num ${leak ? "text-bad font-semibold" : "text-ok"}`}>{leak ? t("sub.wet") : t("sub.dry")}</span>
      </div>
      <div className={row}>
        <RotateCw size={11} className="text-white/60 ms-4" />
        <span>{t("sub.tether")}</span>
        <span className="ms-auto num">{info ? t("sub.turns", { n: fmtTurns(turns) }) : "—"}</span>
      </div>
      <div className={row}>
        <Thermometer size={11} className="text-white/60 ms-4" />
        <span>{t("sub.inside")}</span>
        <span className="ms-auto num">{inside === null ? "—" : `${fmtNum("temp", inside, 0)} ${unitOf("temp")}`}</span>
      </div>
    </div>
  );
}
