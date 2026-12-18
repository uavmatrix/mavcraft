// Appearance of one gadget: background, text (size of all text and of each
// part: title, names, values, details; brightness, weight, font), accent colour
// and (graph, dial, bar) the scale, grid and trace. Changes show at once and are saved with the
// gadget; "Apply to all gadgets" copies this look to every gadget and to new ones.
import { useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { Check, CopyCheck, RotateCcw, X } from "lucide-react";
import { useApp, type GadgetCfg } from "../lib/store";
import { ACCENTS, BTN_AUTO, BTN_DEFAULTS, BTN_FACES, BTN_KEYS, LOOK_DEFAULTS, LOOK_RANGES, WEIGHTS, cleanLook, hasBtnLook, hasButtons, hasDetails, hasScale, hasText, hasTitle, hasTrack, hasValues, isGraph, lookForAll, type GadgetLook } from "../lib/gadgetLook";

type NumKey = Exclude<keyof typeof LOOK_RANGES, BtnNumKey>;
type BtnNumKey = Exclude<(typeof BTN_KEYS)[number], "btnFace">;
type BoolKey = "blur" | "border" | "shadow" | "label" | "axes" | "outline" | "valueTint";

/** Right edge reserved for the drawer tab rail (--rail-w), so popovers never slide under it. */
const railWidth = () => parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--rail-w")) || 34;

/**
 * Place a portal popover under its anchor (or above it, or beside it) so it
 * stays on screen and clear of the drawer tabs.
 */
export function useAnchoredPos(anchor: React.RefObject<HTMLElement | null>, panel: React.RefObject<HTMLElement | null>, deps: unknown[]) {
  const [pos, setPos] = useState<{ x: number; y: number } | null>(null);
  useLayoutEffect(() => {
    const place = () => {
      const a = anchor.current?.getBoundingClientRect();
      const p = panel.current;
      if (!a || !p) return;
      const w = p.offsetWidth;
      const h = p.offsetHeight;
      const maxX = window.innerWidth - railWidth() - w - 8;
      let x = Math.max(8, Math.min(a.left, maxX));
      let y = a.bottom + 6;
      if (y + h > window.innerHeight - 8) y = a.top - h - 6;
      if (y < 8) {
        // No room above or below: beside the anchor, left side first.
        y = Math.max(8, Math.min(a.top, window.innerHeight - h - 8));
        x = a.left - w - 6 >= 8 ? a.left - w - 6 : Math.min(a.right + 6, maxX);
      }
      setPos((o) => (o && o.x === x && o.y === y ? o : { x, y }));
    };
    place();
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }, [anchor, ...deps]);
  return pos;
}

export function GadgetLookPanel({ g, anchor, onClose }: { g: GadgetCfg; anchor: React.RefObject<HTMLDivElement | null>; onClose: () => void }) {
  const { t } = useTranslation();
  const panel = useRef<HTMLDivElement>(null);
  const [applied, setApplied] = useState(false);
  const pos = useAnchoredPos(anchor, panel, [g.x, g.y, g.w, g.h, g.kind]);
  const look = g.look ?? {};

  const save = (p: Partial<GadgetLook>) => {
    const s = useApp.getState();
    setApplied(false);
    s.setSettings({ gadgets: s.settings.gadgets.map((o) => (o.id === g.id ? { ...o, look: cleanLook({ ...o.look, ...p }) } : o)) });
  };
  const applyAll = () => {
    const s = useApp.getState();
    const l = cleanLook(look);
    s.setSettings({ gadgets: lookForAll(s.settings.gadgets, l), gadgetLook: l });
    setApplied(true);
  };
  const reset = () => {
    const s = useApp.getState();
    setApplied(false);
    s.setSettings({ gadgets: s.settings.gadgets.map((o) => (o.id === g.id ? { ...o, look: undefined } : o)) });
  };

  const k = g.kind;
  return createPortal(
    <div
      ref={panel}
      role="dialog"
      aria-label={t("gadgetLook.title")}
      className="fixed z-2200 w-[264px] max-h-[calc(100vh-16px)] overflow-y-auto panel p-2.5 grid gap-1 text-xs shadow-[0_12px_32px_rgba(0,0,0,.5)]"
      style={{ left: pos?.x ?? 0, top: pos?.y ?? 0, visibility: pos ? "visible" : "hidden" }}
      onPointerDown={(e) => e.stopPropagation()}
      onContextMenu={(e) => e.stopPropagation()}
      onKeyDown={(e) => e.key === "Escape" && (e.stopPropagation(), onClose())}
    >
      <div className="flex items-center gap-2 mb-0.5">
        <span className="font-semibold text-[12.5px]">{t("gadgetLook.title")}</span>
        <button className="ms-auto text-dim hover:text-fg" onClick={onClose} title={t("common.close")} aria-label={t("common.close")}>
          <X size={13} />
        </button>
      </div>

      {heading(t("gadgetLook.background"))}
      {slider(t, look, save, "bg", t("gadgetLook.opacity"), "%")}
      <div className="flex flex-wrap gap-x-3 gap-y-1 py-0.5">
        {check(t, look, save, "blur", t("gadgetLook.blur"))}
        {check(t, look, save, "border", t("gadgetLook.border"))}
        {check(t, look, save, "shadow", t("gadgetLook.shadow"))}
      </div>

      {hasButtons(k) && (
        <>
          <div className="flex items-center">
            {heading(t("gadgetLook.buttons"))}
            {hasBtnLook(look) && (
              <button
                className="ms-auto pt-1.5 text-[10.5px] text-dim hover:text-fg flex items-center gap-1"
                title={t("gadgetLook.btn.resetHint")}
                onClick={() => save(Object.fromEntries(BTN_KEYS.map((x) => [x, undefined])) as Partial<GadgetLook>)}
              >
                <RotateCcw size={10} />
                {t("gadgetLook.reset")}
              </button>
            )}
          </div>
          {/* Five choices: a full-width row of its own under the label. */}
          <div className="grid gap-1 py-0.5">
            <span className="text-muted">{t("gadgetLook.btn.face")}</span>
            <div className="seg w-full" role="radiogroup" aria-label={t("gadgetLook.btn.face")}>
              {BTN_FACES.map((f) => (
                <button key={f} role="radio" aria-checked={(look.btnFace ?? "auto") === f} data-on={(look.btnFace ?? "auto") === f} className="flex-1 min-w-0 px-1! h-5! text-[10.5px]! truncate" title={t(`gadgetLook.btn.facesHint.${f}`)} onClick={() => save({ btnFace: f })}>
                  {t(`gadgetLook.btn.faces.${f}`)}
                </button>
              ))}
            </div>
          </div>
          {btnSlider(t, look, save, k as "buttons" | "flight", "btnHeight", t("gadgetLook.btn.height"))}
          {btnSlider(t, look, save, k as "buttons" | "flight", "btnWidth", k === "flight" ? t("gadgetLook.btn.minWidth") : t("gadgetLook.btn.width"))}
          {btnSlider(t, look, save, k as "buttons" | "flight", "btnIcon", t("gadgetLook.btn.icon"))}
          {btnSlider(t, look, save, k as "buttons" | "flight", "btnPadX", t("gadgetLook.btn.padding"))}
          {btnSlider(t, look, save, k as "buttons" | "flight", "btnGap", t("gadgetLook.btn.gap"))}
          {btnSlider(t, look, save, k as "buttons" | "flight", "btnInset", t("gadgetLook.btn.inset"))}
          {btnSlider(t, look, save, k as "buttons" | "flight", "btnRadius", t("gadgetLook.btn.radius"))}
          {btnSlider(t, look, save, k as "buttons" | "flight", "btnBorder", t("gadgetLook.btn.border"))}
          {k === "buttons" && (look.btnHeight || look.btnWidth) ? <p className="text-[10.5px] text-dim leading-snug">{t("gadgetLook.btn.fitsHint")}</p> : null}
        </>
      )}

      {heading(t("gadgetLook.text"))}
      <div className="flex flex-wrap gap-x-3">
        {hasText(k) && check(t, look, save, "label", t("gadgetLook.showName"))}
        {check(t, look, save, "outline", t("gadgetLook.outline"))}
      </div>
      {slider(t, look, save, "textScale", t("gadgetLook.textSize"), "%")}
      {hasTitle(k) && (
        <>
          {sub(t("gadgetLook.titlePart"))}
          {slider(t, look, save, "titleScale", t("gadgetLook.size"), "%")}
          {slider(t, look, save, "titleAlpha", t("gadgetLook.brightness"), "%")}
        </>
      )}
      {(!hasText(k) || (look.label ?? true)) && (
        <>
          {sub(k === "buttons" ? t("gadgetLook.buttonPart") : t("gadgetLook.namePart"))}
          {slider(t, look, save, "labelScale", t("gadgetLook.size"), "%")}
          {slider(t, look, save, "labelAlpha", t("gadgetLook.brightness"), "%")}
        </>
      )}
      {hasValues(k) && (
        <>
          {sub(t("gadgetLook.valuePart"))}
          {slider(t, look, save, "valueScale", t("gadgetLook.size"), "%")}
          {slider(t, look, save, "valueAlpha", t("gadgetLook.brightness"), "%")}
          {seg(
            t("gadgetLook.weight"),
            WEIGHTS.map((w) => ({ key: w, label: "Aa", name: t(`gadgetLook.weights.${w}`), style: { fontWeight: w } })),
            look.valueWeight,
            (w) => save({ valueWeight: w }),
          )}
          {seg(
            t("gadgetLook.font"),
            (["mono", "sans"] as const).map((f) => ({ key: f, label: t(`gadgetLook.fonts.${f}`) })),
            look.valueFont,
            (f) => save({ valueFont: f }),
          )}
          {check(t, look, save, "valueTint", t("gadgetLook.valueTint"))}
        </>
      )}
      {hasDetails(k) && (
        <>
          {sub(t("gadgetLook.detailPart"))}
          {slider(t, look, save, "detailScale", t("gadgetLook.size"), "%")}
        </>
      )}

      {heading(t("gadgetLook.accent"))}
      <div className="flex flex-wrap gap-[5px] py-0.5" role="radiogroup" aria-label={t("gadgetLook.accent")}>
        {ACCENTS.map((a) => {
          const on = (look.accent ?? "theme") === a.key;
          return (
            <button
              key={a.key}
              role="radio"
              aria-checked={on}
              title={t(`gadgetLook.color.${a.key}`)}
              aria-label={t(`gadgetLook.color.${a.key}`)}
              onClick={() => save({ accent: a.key })}
              className={`w-[18px] h-[18px] rounded-full grid place-items-center border ${on ? "border-fg" : "border-line"} hover:scale-110 transition-transform`}
              style={{ background: a.color }}
            >
              {on && <Check size={11} strokeWidth={3} className="text-black/70" />}
            </button>
          );
        })}
      </div>

      {hasTrack(k) && (
        <>
          {heading(isGraph(k) ? t("gadgetLook.graph") : t("gadgetLook.scale"))}
          {hasScale(k) && check(t, look, save, "axes", isGraph(k) ? t("gadgetLook.axisLabels") : t("gadgetLook.scaleNumbers"))}
          {hasScale(k) && (look.axes ?? true) && slider(t, look, save, "axisAlpha", t("gadgetLook.axisBrightness"), "%")}
          {isGraph(k) && (look.axes ?? true) && slider(t, look, save, "axisSize", t("gadgetLook.axisSize"), "px")}
          {slider(t, look, save, "gridAlpha", isGraph(k) ? t("gadgetLook.grid") : t("gadgetLook.track"), "%")}
          {isGraph(k) && slider(t, look, save, "lineWidth", t("gadgetLook.lineWidth"), "px")}
          {isGraph(k) && slider(t, look, save, "fill", t("gadgetLook.fill"), "%")}
        </>
      )}

      <div className="flex gap-1.5 mt-1.5">
        <button className="btn h-6 px-2 flex items-center gap-1" onClick={reset} disabled={!g.look} title={t("gadgetLook.resetHint")}>
          <RotateCcw size={11} />
          {t("gadgetLook.reset")}
        </button>
        <button className="btn h-6 px-2 flex-1 flex items-center justify-center gap-1" onClick={applyAll} title={t("gadgetLook.applyAllHint")}>
          {applied ? <Check size={11} /> : <CopyCheck size={11} />}
          {applied ? t("gadgetLook.applied") : t("gadgetLook.applyAll")}
        </button>
      </div>
    </div>,
    document.body,
  );
}

// Plain helpers, not components: telemetry re-renders must not remount them.

function heading(text: string) {
  return <div className="pt-1.5 text-[10px] font-semibold uppercase tracking-wider text-dim">{text}</div>;
}

function sub(text: string) {
  return <div className="pt-1 text-[11px] font-medium text-fg/85">{text}</div>;
}

/** A row of choices, like the weight or the font of the values. */
function seg<K extends string | number>(label: string, options: { key: K; label: string; name?: string; style?: React.CSSProperties }[], value: K | undefined, pick: (k: K) => void) {
  return (
    <div key={label} className="grid grid-cols-[92px_1fr] items-center gap-2 h-6">
      <span className="text-muted truncate" title={label}>
        {label}
      </span>
      <div className="seg w-full" role="radiogroup" aria-label={label}>
        {options.map((o) => (
          <button key={o.key} role="radio" aria-checked={o.key === value} data-on={o.key === value} className="flex-1 px-1! h-5! text-[10.5px]!" style={o.style} title={o.name} aria-label={o.name ?? o.label} onClick={() => pick(o.key)}>
            {o.label}
          </button>
        ))}
      </div>
    </div>
  );
}

export function slider(t: TFunction, look: GadgetLook, save: (p: Partial<GadgetLook>) => void, k: NumKey, label: string, unit: string) {
  const [min, max, step] = LOOK_RANGES[k];
  const v = look[k] ?? LOOK_DEFAULTS[k];
  return (
    <label key={k} className="grid grid-cols-[92px_1fr_38px] items-center gap-2 h-6">
      <span className="text-muted truncate" title={label}>
        {label}
      </span>
      <input type="range" className="w-full accent-(--primary)" min={min} max={max} step={step} value={v} aria-label={label} onChange={(e) => save({ [k]: Number(e.target.value) })} />
      <span className="num text-end text-dim" aria-hidden>
        {t("gadgetLook.unit", { v: +v.toFixed(1), unit })}
      </span>
    </label>
  );
}

/** A button size slider: its default depends on the gadget kind, and 0 means auto (fill) where that is allowed. */
function btnSlider(t: TFunction, look: GadgetLook, save: (p: Partial<GadgetLook>) => void, kind: "buttons" | "flight", k: BtnNumKey, label: string) {
  const [rmin, max, step] = LOOK_RANGES[k];
  const min = BTN_AUTO.has(k) ? 0 : rmin;
  const v = look[k] ?? BTN_DEFAULTS[kind][k];
  const autoText = kind === "buttons" && k !== "btnIcon" ? t("gadgetLook.btn.fill") : t("gadgetLook.btn.auto");
  return (
    <label key={k} className="grid grid-cols-[92px_1fr_38px] items-center gap-2 h-6">
      <span className="text-muted truncate" title={label}>
        {label}
      </span>
      <input type="range" className="w-full accent-(--primary)" min={min} max={max} step={step} value={v} aria-label={label} onChange={(e) => save({ [k]: Number(e.target.value) })} />
      <span className="num text-end text-dim truncate" aria-hidden title={BTN_AUTO.has(k) && v === 0 ? autoText : undefined}>
        {BTN_AUTO.has(k) && v === 0 ? autoText : t("gadgetLook.unit", { v: +v.toFixed(1), unit: "px" })}
      </span>
    </label>
  );
}

export function check(_t: TFunction, look: GadgetLook, save: (p: Partial<GadgetLook>) => void, k: BoolKey, label: string) {
  return (
    <label key={k} className="flex items-center gap-1.5 h-6 cursor-pointer">
      <input type="checkbox" className="accent-(--primary)" checked={look[k] ?? LOOK_DEFAULTS[k]} onChange={(e) => save({ [k]: e.target.checked })} />
      <span className="text-muted">{label}</span>
    </label>
  );
}
