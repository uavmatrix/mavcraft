// Settings for a round instrument (right-click › Instrument settings…, or the
// gear on its hover bar): what it shows, its scale and colour bands, markers,
// and its colours. Every change saves at once; Reset goes back to the kind's
// defaults. Text size and colour are in Appearance, like every gadget.
import { useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { ChevronDown, Palette, Plus, RotateCcw, X } from "lucide-react";
import { field, isMav, mavValues, startRange } from "../lib/fields";
import { live, useApp, type GadgetCfg } from "../lib/store";
import { useBatteries } from "../lib/battery";
import { BAND_COLORS, GAUGE_PRESETS, INST_DEFAULTS, SWATCHES, bandColor, batteryScale, guessCells, cleanInst, gaugeBands, instForField, opt, type Band, type Gap, type GaugeStyle, type InstKind, type InstOpts } from "../lib/instruments";
import { FieldPicker } from "./FieldPicker";
import { fromDisplay, toDisplay, unitOf, useUnits } from "../lib/units";
import { typedLimit } from "../lib/gadgetLimits";
import { useAnchoredPos, useCloseOutside } from "./GadgetLookPanel";

function patch(id: string, p: Partial<GadgetCfg>) {
  const s = useApp.getState();
  s.setSettings({ gadgets: s.settings.gadgets.map((g) => (g.id === id ? { ...g, ...p } : g)) });
}

/** A gauge preset's whole setup, as a patch for the gadget. */
/** Cells in series the first battery says it has (smart battery info, or its cell list). */
function reportedCells(): number | null {
  const b = useBatteries.getState().view?.batteries[0];
  const n = b?.info?.cells_in_series || b?.cells.length;
  return n && n > 0 ? n : null;
}

export function presetPatch(id: string): Partial<GadgetCfg> | null {
  const p = GAUGE_PRESETS.find((x) => x.id === id);
  if (!p) return null;
  let min = p.min;
  let max = p.max;
  let inst: InstOpts = { ...p.inst };
  if (p.id === "battery") {
    // Empty to full for the cells the vehicle reports; a guess from the voltage only when it doesn't.
    const cells = reportedCells() ?? guessCells(live.t?.battery_voltage ?? NaN);
    const b = batteryScale(cells);
    min = b.min;
    max = b.max;
    inst = { ...inst, bands: b.bands, cells };
  }
  return { kind: "gauge", field: p.field, min, max, warn: undefined, crit: undefined, inst: cleanInst("gauge", inst) };
}

export function InstrumentSettings({ g, anchor, onClose, onAppearance }: { g: GadgetCfg; anchor: React.RefObject<HTMLDivElement | null>; onClose: () => void; onAppearance: () => void }) {
  const { t } = useTranslation();
  const panel = useRef<HTMLDivElement>(null);
  const pos = useAnchoredPos(anchor, panel, [g.x, g.y, g.w, g.h, g.kind]);
  useUnits((u) => u.dist); // the HSI's metres per dot is shown in the distance unit
  useCloseOutside(panel, onClose, anchor);
  const kind = g.kind as InstKind;
  const set = <K extends keyof InstOpts>(k: K, v: InstOpts[K]) => patch(g.id, { inst: cleanInst(kind, { ...g.inst, [k]: v }) });
  const val = <K extends keyof InstOpts>(k: K) => opt(g, k);
  const dotShown = +toDisplay("dist", val("dot") ?? 10).toFixed(1);

  const check = (k: keyof InstOpts, label: string) => (
    <label key={k} className="flex items-center gap-1.5 h-6 cursor-pointer">
      <input type="checkbox" className="accent-(--primary)" checked={!!val(k)} onChange={(e) => set(k, e.target.checked as never)} data-inst-opt={k} />
      <span className="text-muted">{label}</span>
    </label>
  );
  const seg = <T extends string | number>(k: keyof InstOpts, label: string, items: [T, string][]) => (
    <div key={k} className="grid gap-1">
      <span className="text-dim">{label}</span>
      <div className="seg w-full">
        {items.map(([v, name]) => (
          <button key={String(v)} className="flex-1 px-1" data-on={val(k) === v} onClick={() => set(k, v as never)}>
            {name}
          </button>
        ))}
      </div>
    </div>
  );
  const color = (k: keyof InstOpts, label: string) => <ColorRow key={k} label={label} value={String(val(k) ?? "")} onChange={(c) => set(k, c as never)} />;

  return createPortal(
    <div
      ref={panel}
      className="fixed z-2200 w-[280px] overflow-y-auto overscroll-contain panel p-2.5 grid gap-1.5 text-xs shadow-[0_12px_32px_rgba(0,0,0,.5)]"
      style={{ left: pos?.x ?? 0, top: pos?.y ?? 0, maxHeight: pos?.maxH ?? "calc(100vh - 16px)", visibility: pos ? "visible" : "hidden" }}
      onPointerDown={(e) => e.stopPropagation()}
      data-inst-settings
    >
      <div className="text-[10px] font-semibold uppercase tracking-wider text-dim">{t(`instruments.kind.${kind}`)}</div>

      {kind === "gauge" && <GaugeFields g={g} set={set} check={check} seg={seg} />}

      {kind === "attitude" && (
        <Section title={t("instruments.sec.shows")}>
          {check("ladder", t("instruments.opt.ladder"))}
          {val("ladder") && seg("ladderStep", t("instruments.opt.ladderStep"), [[5, "5°"], [10, "10°"]])}
          {check("ladderNums", t("instruments.opt.ladderNums"))}
          {check("rollScale", t("instruments.opt.rollScale"))}
          {check("rollPointer", t("instruments.opt.rollPointer"))}
          {check("slip", t("instruments.opt.slip"))}
          {check("heading", t("instruments.opt.heading"))}
          {check("readout", t("instruments.opt.readout"))}
          {seg("symbol", t("instruments.opt.symbol"), [
            ["wings", t("instruments.symbol.wings")],
            ["chevron", t("instruments.symbol.chevron")],
            ["delta", t("instruments.symbol.delta")],
          ])}
        </Section>
      )}

      {kind === "compass" && (
        <Section title={t("instruments.sec.shows")}>
          {seg("turnCard", t("instruments.opt.card"), [
            [true as never, t("instruments.card.turns")],
            [false as never, t("instruments.card.northUp")],
          ])}
          {check("cardinals", t("instruments.opt.cardinals"))}
          {check("home", t("instruments.opt.home"))}
          {check("wp", t("instruments.opt.wp"))}
          {check("cog", t("instruments.opt.cog"))}
          {check("wind", t("instruments.opt.wind"))}
          {check("hsi", t("instruments.opt.hsi"))}
          {val("hsi") && (
            // Kept in metres; shown and typed in the distance unit.
            <NumRow
              label={t("instruments.opt.dot", { unit: unitOf("dist") })}
              value={dotShown}
              min={+toDisplay("dist", 0.5).toFixed(1)}
              step={0.5}
              onChange={(v) => v !== dotShown && set("dot", v === undefined ? undefined : Math.max(0.5, +fromDisplay("dist", v).toFixed(3)))}
            />
          )}
        </Section>
      )}

      {kind === "turn" && <Section title={t("instruments.sec.shows")}>{check("slip", t("instruments.opt.slip"))}</Section>}

      {kind === "clock" && (
        <Section title={t("instruments.sec.shows")}>
          {check("utc", t("instruments.opt.utc"))}
          {check("seconds", t("instruments.opt.seconds"))}
          {check("timer", t("instruments.opt.timer"))}
        </Section>
      )}

      <Section title={t("instruments.sec.look")} start={false}>
        <label className="flex items-center justify-between gap-2">
          <span className="text-dim">{t("instruments.opt.label")}</span>
          <input
            className="input h-6 w-32 text-xs"
            key={`${g.id}-${g.field}-label`}
            defaultValue={g.inst?.label ?? ""}
            placeholder={t("instruments.auto")}
            maxLength={16}
            onBlur={(e) => set("label", e.target.value === "" ? undefined : e.target.value)}
            data-inst-opt="label"
          />
        </label>
        {check("bezel", t("instruments.opt.bezel"))}
        {check("plate", t("instruments.opt.plate"))}
        {check("glare", t("instruments.opt.glare"))}
        {kind !== "clock" && check("flag", t("instruments.opt.flag"))}
        {kind === "attitude" && (
          <>
            {color("sky", t("instruments.color.sky"))}
            {color("ground", t("instruments.color.ground"))}
            {color("horizon", t("instruments.color.horizon"))}
          </>
        )}
        {(kind === "attitude" || kind === "turn") && color("symbolColor", t("instruments.color.symbol"))}
        {kind !== "attitude" && color("faceColor", t("instruments.color.face"))}
        {color("marks", t("instruments.color.marks"))}
        {kind !== "attitude" && kind !== "turn" && color("needle", t(kind === "compass" ? "instruments.color.pointer" : "instruments.color.needle"))}
      </Section>

      <div className="flex gap-1.5 mt-1">
        <button className="btn h-6 px-2 flex items-center gap-1" onClick={onAppearance}>
          <Palette size={11} />
          {t("gadgetLook.open")}
        </button>
        <button className="btn h-6 px-2 flex items-center gap-1" disabled={!g.inst} onClick={() => patch(g.id, { inst: undefined })} title={t("instruments.reset")}>
          <RotateCcw size={11} />
        </button>
        <button className="btn h-6 flex-1" onClick={onClose}>
          {t("common.close")}
        </button>
      </div>
    </div>,
    document.body,
  );
}

function Section({ title, start = true, children }: { title: string; start?: boolean; children: React.ReactNode }) {
  const [open, setOpen] = useState(start);
  return (
    <div className="grid gap-1 border-t border-line/60 pt-1.5">
      <button className="flex items-center gap-1 text-[10px] font-semibold uppercase tracking-wider text-dim hover:text-fg text-start" onClick={() => setOpen(!open)} aria-expanded={open}>
        <ChevronDown size={11} className={`transition-transform ${open ? "" : "-rotate-90"}`} />
        {title}
      </button>
      {open && <div className="grid gap-1 ps-1">{children}</div>}
    </div>
  );
}

function NumRow({ label, value, onChange, min, max, step = 1, placeholder }: { label: string; value: number | undefined; onChange: (v: number | undefined) => void; min?: number; max?: number; step?: number; placeholder?: string }) {
  return (
    <label className="flex items-center justify-between gap-2">
      <span className="text-dim">{label}</span>
      <input
        className="input h-6 w-20 num text-end text-xs"
        type="number"
        key={String(value)}
        defaultValue={value ?? ""}
        min={min}
        max={max}
        step={step}
        placeholder={placeholder}
        onBlur={(e) => {
          const v = typedLimit(e.target);
          if (v === null) return;
          if (v === undefined || isFinite(v)) onChange(v === undefined ? undefined : Math.max(min ?? -Infinity, Math.min(max ?? Infinity, v)));
        }}
        onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
      />
    </label>
  );
}

function ColorRow({ label, value, onChange }: { label: string; value: string; onChange: (c: string) => void }) {
  const hex = /^#[0-9a-f]{6}$/i.test(value) ? value : "#ff8a1f";
  return (
    <div className="grid gap-1">
      <span className="text-dim">{label}</span>
      <div className="flex flex-wrap items-center gap-1">
        {SWATCHES.map((c) => (
          <button key={c} className={`w-4 h-4 rounded-full border ${c.toLowerCase() === value.toLowerCase() ? "border-fg ring-1 ring-fg" : "border-line"}`} style={{ background: c }} onClick={() => onChange(c)} title={c} aria-label={c} />
        ))}
        <input type="color" className="w-5 h-5 p-0 border-0 bg-transparent cursor-pointer" value={hex} onChange={(e) => onChange(e.target.value)} aria-label={label} />
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- gauge

function GaugeFields({
  g,
  set,
  check,
  seg,
}: {
  g: GadgetCfg;
  set: <K extends keyof InstOpts>(k: K, v: InstOpts[K]) => void;
  check: (k: keyof InstOpts, label: string) => React.ReactNode;
  seg: <T extends string | number>(k: keyof InstOpts, label: string, items: [T, string][]) => React.ReactNode;
}) {
  const { t } = useTranslation();
  const f = field(g.field);
  const style = (opt(g, "style") ?? "both") as GaugeStyle;
  const alti = style === "altimeter";
  const min = g.min ?? f.min;
  const max = g.max ?? f.max;
  const own = g.inst?.bands;
  const bands = gaugeBands(own, { bad: f.bad, warn: g.warn ?? f.warn, crit: g.crit ?? f.crit }, min, max);
  const setBands = (b: Band[] | undefined) => set("bands", b);
  const raw = (k: string) => mavValues.get(k) ?? NaN;
  return (
    <>
      <label className="flex items-center justify-between gap-2">
        <span className="text-dim">{t("instruments.presetLabel")}</span>
        <select
          className="input h-6 w-36 text-xs"
          value=""
          onChange={(e) => {
            const p = presetPatch(e.target.value);
            if (p) patch(g.id, p);
          }}
          data-inst-preset
        >
          <option value="">{t("instruments.choosePreset")}</option>
          {GAUGE_PRESETS.map((p) => (
            <option key={p.id} value={p.id}>
              {t(`instruments.preset.${p.id}`)}
              {p.needs && !p.needs(live.t, raw) ? ` (${t("instruments.noDataNow")})` : ""}
            </option>
          ))}
        </select>
      </label>
      <Section title={t("instruments.sec.value")}>
        <label className="flex items-center justify-between gap-2">
          <span className="text-dim">{t("gadget.value")}</span>
          <FieldPicker className="w-36" value={g.field} onChange={(k, v) => patch(g.id, { field: k, min: undefined, max: undefined, ...(isMav(k) ? startRange(k, v) : {}), warn: undefined, crit: undefined, inst: instForField(g.inst, g.field, k) })} />
        </label>
        {seg("style", t("instruments.opt.style"), [
          ["needle", t("instruments.style.needle")],
          ["arc", t("instruments.style.arc")],
          ["both", t("instruments.style.both")],
          ["altimeter", t("instruments.style.altimeter")],
        ])}
        {alti ? (
          <>
            {check("baro", t("instruments.opt.baro"))}
            {opt(g, "baro") && <NumRow label={t("instruments.opt.qnh")} value={opt(g, "qnh")} min={900} max={1100} step={0.25} onChange={(v) => set("qnh", v ?? INST_DEFAULTS.gauge.qnh)} />}
          </>
        ) : (
          <>
            {g.field === "battery_voltage" && (
              <NumRow
                label={t("instruments.opt.cells")}
                value={opt(g, "cells")}
                min={1}
                max={24}
                placeholder="—"
                onChange={(v) => {
                  // A cell count re-makes the empty-to-full range and its colour bands.
                  if (!v) return set("cells", undefined);
                  const b = batteryScale(v);
                  patch(g.id, { min: b.min, max: b.max, inst: cleanInst("gauge", { ...g.inst, cells: v, bands: b.bands }) });
                }}
              />
            )}
            <NumRow label={t("gadget.min")} value={min} onChange={(v) => patch(g.id, { min: v })} />
            <NumRow label={t("gadget.max")} value={max} onChange={(v) => patch(g.id, { max: v })} />
          </>
        )}
        {check("value", t("instruments.opt.value"))}
        {check("unit", t("instruments.opt.unit"))}
        <label className="flex items-center justify-between gap-2">
          <span className="text-dim">{t("instruments.opt.decimals")}</span>
          <select className="input h-6 w-20 text-xs" value={opt(g, "decimals") ?? ""} onChange={(e) => set("decimals", e.target.value === "" ? undefined : Number(e.target.value))}>
            <option value="">{t("instruments.auto")}</option>
            {[0, 1, 2, 3].map((d) => (
              <option key={d} value={d}>
                {d}
              </option>
            ))}
          </select>
        </label>
        <div className="flex items-center justify-between gap-2">
          <span className="text-dim">{t("instruments.opt.sub")}</span>
          <span className="flex items-center gap-1">
            <FieldPicker className="w-28" value={opt(g, "sub") ?? ""} onChange={(k) => set("sub", k)} />
            {opt(g, "sub") && (
              <button className="text-dim hover:text-bad" onClick={() => set("sub", undefined)} title={t("instruments.none")}>
                <X size={12} />
              </button>
            )}
          </span>
        </div>
        {!alti && check("peaks", t("instruments.opt.peaks"))}
      </Section>
      {!alti && (
        <Section title={t("instruments.sec.scale")}>
          <label className="grid gap-1">
            <span className="flex justify-between text-dim">
              {t("instruments.opt.sweep")}
              <span className="num">{opt(g, "sweep")}°</span>
            </span>
            <input type="range" className="accent-(--primary)" min={90} max={360} step={10} value={opt(g, "sweep") ?? 270} onChange={(e) => set("sweep", Number(e.target.value))} />
          </label>
          {(opt(g, "sweep") ?? 270) < 360 &&
            seg<Gap>("gap", t("instruments.opt.gap"), [
              ["bottom", t("instruments.gap.bottom")],
              ["left", t("instruments.gap.left")],
              ["top", t("instruments.gap.top")],
              ["right", t("instruments.gap.right")],
            ])}
          <NumRow label={t("instruments.opt.ticks")} value={opt(g, "ticks")} min={1} max={20} onChange={(v) => set("ticks", v === undefined ? undefined : Math.round(v))} />
          <NumRow label={t("instruments.opt.minor")} value={opt(g, "minor")} min={0} max={9} onChange={(v) => set("minor", v === undefined ? undefined : Math.round(v))} />
          {check("nums", t("instruments.opt.nums"))}
          <label className="flex items-center justify-between gap-2">
            <span className="text-dim">{t("instruments.opt.numDiv")}</span>
            <select className="input h-6 w-20 text-xs" value={opt(g, "numDiv") ?? 1} onChange={(e) => set("numDiv", Number(e.target.value))}>
              {[1, 10, 100, 1000].map((d) => (
                <option key={d} value={d}>
                  {d === 1 ? "1" : `÷${d}`}
                </option>
              ))}
            </select>
          </label>
        </Section>
      )}
      {!alti && (
        <Section title={t("instruments.sec.bands")}>
          <label className="flex items-center gap-1.5 h-6 cursor-pointer">
            <input type="checkbox" className="accent-(--primary)" checked={own === undefined} onChange={(e) => setBands(e.target.checked ? undefined : bands)} />
            <span className="text-muted">{t("instruments.bandsAuto")}</span>
          </label>
          {bands.map((b, i) => (
            <div key={i} className="flex items-center gap-1" data-inst-band={i}>
              <input
                className="input h-6 w-16 num text-end text-xs"
                type="number"
                key={`f${i}-${b.from}`}
                defaultValue={b.from}
                disabled={own === undefined}
                onBlur={(e) => setBands(bands.map((x, j) => (j === i ? { ...x, from: Number(e.target.value) } : x)))}
                aria-label={t("instruments.bandFrom")}
              />
              <span className="text-dim">–</span>
              <input
                className="input h-6 w-16 num text-end text-xs"
                type="number"
                key={`t${i}-${b.to}`}
                defaultValue={b.to}
                disabled={own === undefined}
                onBlur={(e) => setBands(bands.map((x, j) => (j === i ? { ...x, to: Number(e.target.value) } : x)))}
                aria-label={t("instruments.bandTo")}
              />
              <select
                className="input h-6 flex-1 text-xs"
                value={BAND_COLORS[b.color] ? b.color : "orange"}
                disabled={own === undefined}
                style={{ color: bandColor(b.color) }}
                onChange={(e) => setBands(bands.map((x, j) => (j === i ? { ...x, color: e.target.value } : x)))}
                aria-label={t("instruments.bandColor")}
              >
                {Object.keys(BAND_COLORS).map((c) => (
                  <option key={c} value={c} style={{ color: BAND_COLORS[c] }}>
                    {t(`instruments.colorName.${c}`)}
                  </option>
                ))}
              </select>
              <button className="text-dim hover:text-bad disabled:opacity-30" disabled={own === undefined} onClick={() => setBands(bands.filter((_, j) => j !== i))} title={t("instruments.removeBand")}>
                <X size={12} />
              </button>
            </div>
          ))}
          <button
            className="btn h-6 px-2 flex items-center gap-1 justify-self-start"
            onClick={() => {
              const last = bands[bands.length - 1];
              const from = last ? last.to : min;
              setBands([...bands, { from, to: Math.min(max, from + (max - min) / 4), color: "green" }]);
            }}
          >
            <Plus size={11} />
            {t("instruments.addBand")}
          </button>
        </Section>
      )}
    </>
  );
}
