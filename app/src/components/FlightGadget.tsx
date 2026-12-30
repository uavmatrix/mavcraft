// The Flight controls gadget: a small row of in-flight buttons (Pause/Continue,
// Altitude, Speed, Return, Land, ...) that the Fly view gets by default, in its
// upper right corner. Like any gadget it can be moved, styled, locked or
// removed; right-click > Edit flight controls adds, removes and drags buttons,
// and a click on a button while editing changes what it does. Built-in
// controls keep their pickers and per-vehicle rules (FLIGHT_STRIP in
// FlightStrip.tsx); other buttons are action buttons, pressed with the same
// confirmation as on a control panel. Each kind of vehicle keeps its own list
// (lib/flightBar.ts).
import { Check, GripVertical, Lock, LockOpen, Palette, Pencil, Plus, RotateCcw, Trash2, Type, X, Plane } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { CONFIRM_WINDOW_MS, confirmPress } from "../lib/confirmTwice";
import { createPortal } from "react-dom";
import i18n from "../i18n";
import { openPreview, useFleet } from "../lib/fleet";
import { mapTargets } from "../lib/mapTools";
import { useApp, type GadgetCfg } from "../lib/store";
import { takeoffHeight } from "../lib/takeoffHeight";
import { fmtUnit, toDisplay, unitOf, useUnits } from "../lib/units";
import { changeSpeed } from "../lib/speedControl";
import { ACTION_GROUPS, HOLD_MS, newAction, newButtonId, needsRemap, pressActions, type ActionType, type Confirm } from "../lib/actionButtons";
import { buttonOn, runningStep, whyText } from "../lib/buttonSend";
import { cleanTitle, titleStyleOf } from "../lib/groupTitle";
import { btnSizes, btnStyle, flightOwnH, flightRowH, ownSizeStyle } from "../lib/gadgetLook";
import { MAX_STEP, SHOWS, typedStep, entrySize, builtinConfirm, confirmable, confirmsFor, entriesFor, flightButtonConfirm, groupOf, missingBuiltins, moveEntry, newEntry, resetGroup, setEntries, showsFor, stepTo, useFlightBar, type BarEntry, type Builtin, type Group, type Show } from "../lib/flightBar";
import { FLIGHT_STRIP, targetSpeed, type StripCtx, type StripItem } from "./FlightStrip";
import { ButtonEditor, PanelButton, bindTo, buttonState, dangerous, describe, faceLabel, useButtonPresser, useButtonStates, useCtx } from "./ButtonPanel";
import { Item, MenuBox, MoveItems, Sep, type MoveTo } from "./GadgetMenu";
import { TitleFields, TitleInRow, TitleRoom } from "./GroupTitle";
import { SlideToConfirm } from "./SlideToConfirm";
import { ButtonSizeFields } from "./ButtonSizeFields";
import { arrow } from "../lib/bidi";
import { placedAt } from "../lib/placed";

const ITEM = new Map(FLIGHT_STRIP.map((i) => [i.id, i]));
/** The built-in a list entry stands for; Pause shows as Continue while a target is paused. */
function itemOf(b: Builtin, ctx: StripCtx): StripItem {
  if (b === "pause" && ITEM.get("continue")!.shown!(ctx)) return ITEM.get("continue")!;
  return ITEM.get(b)!;
}

/** Size of the gadget around its row of buttons, with the built-in button size (Appearance › Buttons changes it: flightRowH). */
export const FLIGHT_ROW_H = 36;

/** Closes on Escape or a click outside `boxes` (map handles marked mvx-keep-popover, dialogs and menus don't count). */
function useDismiss(open: boolean, boxes: React.RefObject<HTMLElement | null>[], close: () => void) {
  useEffect(() => {
    if (!open) return;
    const key = (e: KeyboardEvent) => e.key === "Escape" && close();
    const down = (e: PointerEvent) => {
      const el = e.target as Element;
      if (boxes.some((b) => b.current?.contains(el)) || el.closest?.(".mvx-keep-popover, [role=dialog], [role=menu]")) return;
      close();
    };
    window.addEventListener("keydown", key);
    window.addEventListener("pointerdown", down);
    return () => {
      window.removeEventListener("keydown", key);
      window.removeEventListener("pointerdown", down);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, close]);
}

/**
 * Where a popover of `box`'s size goes next to `a`: below it, or above when
 * there is no room below, always inside the window (the gadget may sit low).
 */
function placeBy(a: DOMRect, box: { w: number; h: number }): { x: number; y: number } {
  const x = Math.max(8, Math.min(a.left, window.innerWidth - box.w - 44));
  const below = a.bottom + 8;
  const y = below + box.h <= window.innerHeight - 8 ? below : a.top - 8 - box.h;
  return { x, y: Math.max(8, Math.min(y, window.innerHeight - box.h - 8)) };
}

/** Keeps a portal popover placed by `anchor`, again whenever its content changes size. */
function usePlaced(anchor: HTMLElement | null, boxRef: React.RefObject<HTMLDivElement | null>) {
  const [pos, setPos] = useState<{ x: number; y: number } | null>(null);
  useLayoutEffect(() => {
    const el = boxRef.current;
    const place = () => {
      const a = anchor?.getBoundingClientRect();
      if (a) setPos(placeBy(a, { w: el?.offsetWidth ?? 220, h: el?.offsetHeight ?? 0 }));
    };
    place();
    if (!el) return;
    const ro = new ResizeObserver(place);
    ro.observe(el);
    window.addEventListener("resize", place);
    return () => {
      ro.disconnect();
      window.removeEventListener("resize", place);
    };
  }, [anchor, boxRef]);
  return pos;
}

/** A popover by `anchor`, outside the gadget (whose frame clips). Kept on screen. */
function Drop({ anchor, children, boxRef }: { anchor: HTMLElement | null; children: React.ReactNode; boxRef: React.RefObject<HTMLDivElement | null> }) {
  const pos = usePlaced(anchor, boxRef);
  return createPortal(
    <div
      ref={boxRef}
      className="fixed z-[2150] rounded-lg border border-line bg-panel/95 p-2.5 shadow-[0_8px_24px_rgba(0,0,0,.45)] backdrop-blur-sm"
      style={placedAt(pos)}
      data-flight-pop
      onContextMenu={(e) => (e.preventDefault(), e.stopPropagation())}
    >
      {children}
    </div>,
    document.body,
  );
}

const barBtn = "relative inline-flex items-center justify-center gap-1.5 h-[26px] px-2 rounded-[7px] border text-[11px] font-semibold whitespace-nowrap disabled:opacity-40 disabled:cursor-not-allowed";
/** Colour of a built-in: Pause in the primary colour, Altitude/Speed/Radius blue, Abort landing amber. */
const TONE: Record<string, string> = { pause: "var(--primary)", continue: "var(--primary)", alt: "#3b9eff", speed: "#3b9eff", loiter: "#3b9eff", vtolTransition: "#3b9eff", abortLanding: "var(--warn)", parachute: "var(--bad)", delivery: "#3b9eff" };

export interface FlightFrame {
  appearance: () => void;
  /** Other places it can go (Fly view, map window, gadget board). */
  moves?: MoveTo[];
  toggleLock: () => void;
  remove: () => void;
  /** Saves fields of this gadget (its own button lists, its title). */
  update: (p: Partial<GadgetCfg>) => void;
  /** The buttons' natural size changed: the gadget takes it (the height matters for a column or grid). */
  fit: (w: number, h: number) => void;
}

/** The gadget's content. Rendered by GadgetFrame for kind "flight". */
/** The tallest own button height in a Flight controls row (0 when none has one): the row grows to fit it. */
export function useFlightTallest(g: GadgetCfg): number {
  const shared = useFlightBar((p) => p.layouts);
  const profile = useApp((s) => s.profile);
  if (g.kind !== "flight") return 0;
  const list = entriesFor({ layouts: g.flightLayouts ?? shared }, groupOf(profile), !!g.flightLayouts);
  return Math.max(0, ...list.map((e) => flightOwnH(entrySize(e), g.look)));
}

export function FlightGadget({
  g,
  frame,
  menu,
  setMenu,
  edit,
  setEdit,
  naming,
  setNaming,
  returnFocus,
}: {
  g: GadgetCfg;
  frame: FlightFrame;
  menu: { x: number; y: number } | null;
  setMenu: (m: { x: number; y: number } | null) => void;
  edit: boolean;
  setEdit: (on: boolean) => void;
  /** The title editor is open (the frame opens it too, from a double-click on a title it draws). */
  naming: boolean;
  setNaming: (on: boolean) => void;
  returnFocus: () => void;
}) {
  const { t } = useTranslation();
  useUnits((u) => u.alt + u.speed);
  // The first row uses the shared lists; a further row keeps its own (empty to start).
  const shared = useFlightBar((p) => p.layouts);
  const own = g.flightLayouts;
  const profile = useApp((s) => s.profile);
  const group: Group = groupOf(profile);
  const list = entriesFor({ layouts: own ?? shared }, group, !!own);
  const title = cleanTitle(g.title);
  const style = titleStyleOf(g.titleStyle);
  const vehicles = useFleet((f) => f.vehicles);
  useFleet((f) => f.selection);
  const sel = mapTargets();
  const ctx: StripCtx = { targets: vehicles.filter((v) => sel.includes(v.sysid)) };
  const bctx = useCtx();
  const buttons = list.flatMap((e) => (e.button ? [e.button] : []));
  useButtonStates(buttons);
  // No keyboard shortcuts while the row is being edited.
  const presser = useButtonPresser(edit ? [] : buttons);

  const [open, setOpen] = useState<string | null>(null);
  // Built-ins that send at once (Pause, Abort landing, a Speed step) and their confirmation in progress.
  const [bPend, setBPend] = useState<string | null>(null);
  const [bHold, setBHold] = useState<string | null>(null);
  const [bSlide, setBSlide] = useState<string | null>(null);
  const bTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** When the button in `bPend` started asking for its second click. */
  const bAsked = useRef(0);
  const clearB = () => {
    if (bTimer.current) clearTimeout(bTimer.current);
    bTimer.current = null;
    setBPend(null);
    setBHold(null);
    setBSlide(null);
  };
  useEffect(() => {
    // Like a panel's presses: a hold or second click never completes after the operator switched away.
    const lost = () => clearB();
    const hidden = () => document.hidden && clearB();
    window.addEventListener("blur", lost);
    document.addEventListener("visibilitychange", hidden);
    return () => {
      window.removeEventListener("blur", lost);
      document.removeEventListener("visibilitychange", hidden);
      clearB();
    };
  }, []);
  // A confirmation begun for one vehicle never completes for another (a parachute release above all).
  const targetKey = `${vehicles.find((v) => v.active)?.sysid ?? ""}|${ctx.targets.map((v) => v.sysid).join(",")}`;
  useEffect(() => clearB(), [targetKey]);
  const [editing, setEditing] = useState<string | null>(null);
  const [adding, setAdding] = useState<{ x: number; y: number } | null>(null);
  // Reordering while editing, with pointer events (HTML5 drag and drop is dead in the Windows webview).
  const [drag, setDrag] = useState<{ from: number; over: number } | null>(null);
  const dragged = useRef(false);
  const row = useRef<HTMLDivElement>(null);
  // How the buttons are laid out: one row (default), one column, or a grid.
  const flow = flowOf(g);
  const cols = flowCols(g);
  // Button sizes from Appearance › Buttons (the built-in ones when unset).
  const bs = btnSizes(g.look, "flight");
  const pad = bs.inset;
  const padRef = useRef(pad);
  padRef.current = pad;
  const btnCss = btnStyle(g.look, "flight");
  const builtinCss: React.CSSProperties = { ...btnCss, ...(g.look?.btnPadX !== undefined ? { paddingInline: bs.padX } : {}) };
  const rowH = flightRowH(g.look, Math.max(0, ...list.map((e) => flightOwnH(entrySize(e), g.look))));
  const iconSize = bs.icon ?? 13;
  const faceKind = bs.face;
  const pop = useRef<HTMLDivElement>(null);
  const refs = useRef(new Map<string, HTMLElement>());
  useDismiss(!!open, [row, pop], () => setOpen(null));
  useDismiss(!!presser.slide, [row, pop], () => presser.setSlide(null));
  useDismiss(!!bSlide, [row, pop], () => setBSlide(null));

  // Entering edit mode drops a half-done press (second click, hold, slide) and any open picker.
  useEffect(() => {
    if (!edit) {
      setEditing(null);
      return;
    }
    presser.clearPending();
    presser.endHold();
    presser.setSlide(null);
    clearB();
    setOpen(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [edit]);

  // The gadget is as wide as its row.
  // The latest fit: it knows where the gadget is now (it may have been moved since mount).
  const fit = useRef(frame.fit);
  fit.current = frame.fit;
  useLayoutEffect(() => {
    const el = row.current;
    if (!el) return;
    // Resize the gadget on the next frame, not inside the observer: resizing
    // it there changes the observed row again in the same frame, which the
    // webview reports as a "ResizeObserver loop" error.
    let raf = 0;
    const ro = new ResizeObserver(() => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => fit.current(Math.ceil(el.scrollWidth) + 2 * padRef.current + 2, Math.ceil(el.scrollHeight) + 2 * padRef.current + 2));
    });
    ro.observe(el);
    return () => {
      ro.disconnect();
      cancelAnimationFrame(raf);
    };
  }, []);
  // A new edge size changes the gadget but not the row: fit again.
  useEffect(() => {
    const el = row.current;
    if (el) fit.current(Math.ceil(el.scrollWidth) + 2 * pad + 2, Math.ceil(el.scrollHeight) + 2 * pad + 2);
  }, [pad, flow, cols, g.title, g.titleStyle]);

  const save = (next: BarEntry[]) => (own ? frame.update({ flightLayouts: { ...own, [group]: next } }) : setEntries(group, next));
  const patch = (id: string, f: (e: BarEntry) => BarEntry) => save(list.map((e) => (e.id === id ? f(e) : e)));
  const remove = (id: string) => {
    if (editing === id) setEditing(null);
    save(list.filter((e) => e.id !== id));
  };

  const startDrag = (ev: React.PointerEvent, from: number) => {
    if (ev.button !== 0) return;
    ev.stopPropagation();
    const x0 = ev.clientX;
    const y0 = ev.clientY;
    let cur: { from: number; over: number } | null = null;
    dragged.current = false;
    // The button whose centre is nearest (in a row, a column or a grid alike).
    const overAt = (x: number, y: number) => {
      let best = from;
      let bestD = Infinity;
      list.forEach((e, i) => {
        const r = refs.current.get(e.id)?.getBoundingClientRect();
        if (!r) return;
        const d = Math.hypot(x - (r.left + r.width / 2), y - (r.top + r.height / 2));
        if (d < bestD) (bestD = d), (best = i);
      });
      return best;
    };
    const move = (e: PointerEvent) => {
      if (!cur && Math.hypot(e.clientX - x0, e.clientY - y0) < 5) return;
      cur = { from, over: overAt(e.clientX, e.clientY) };
      dragged.current = true;
      setDrag(cur);
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      setDrag(null);
      if (cur && cur.over !== cur.from) save(moveEntry(list, cur.from, cur.over));
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };

  const hasTargets = ctx.targets.length > 0;
  // While editing, every entry shows (dimmed where it wouldn't), so it can be changed or removed.
  const visible = list.filter((e) => {
    if (edit) return true;
    if (!hasTargets || !showsFor(e.show, ctx.targets)) return false;
    return e.builtin ? (itemOf(e.builtin, ctx).shown?.(ctx) ?? true) : true;
  });

  const addButton = (type: ActionType) => {
    const confirm = flightButtonConfirm(type);
    const entry = newEntry(bindTo({ id: newButtonId(), action: newAction(type, takeoffHeight()), ...(confirm ? { confirm } : {}) }));
    save([...list, entry]);
    setTimeout(() => setEditing(entry.id), 0);
  };

  /** What a press of a built-in sends at once, or null when it opens a picker or preview instead. */
  const fireOf = (e: BarEntry, item: StripItem): (() => void) | null => {
    // A step acts on one vehicle; with several selected, the picker opens instead (one target value for all).
    if (e.press === "step" && e.step && (e.builtin === "alt" || e.builtin === "speed") && ctx.targets.length === 1) {
      const b = e.builtin;
      const step = e.step;
      return () => stepPress(b, step, ctx);
    }
    if (item.panel) return null;
    return () => item.run?.(ctx);
  };
  /** Continue opens its own preview; the rest ask as set (default: a second click). */
  const confirmOf = (e: BarEntry, item: StripItem): Confirm => (item.id === "continue" || (e.builtin === "speed" && ctx.targets.length !== 1) ? "none" : builtinConfirm(e));
  const pressBuiltin = (e: BarEntry, item: StripItem) => {
    const fire = fireOf(e, item);
    if (!fire) return setOpen(open === e.id ? null : e.id);
    const c = confirmOf(e, item);
    if (c === "none") return fire();
    if (c === "hold") return; // sent by holding (see holdBuiltin)
    if (c === "slide") return setBSlide(bSlide === e.id ? null : e.id);
    if (bPend === e.id) {
      // A double click or a double tap is one press, not the confirmation.
      if (confirmPress(bAsked.current, performance.now()) === "ignore") return;
      clearB();
      return fire();
    }
    clearB();
    setBPend(e.id);
    bAsked.current = performance.now();
    bTimer.current = setTimeout(() => setBPend(null), CONFIRM_WINDOW_MS);
  };
  const holdBuiltin = (e: BarEntry, item: StripItem, down: boolean) => {
    if (!down || edit) {
      if (bHold === e.id) clearB();
      return;
    }
    const fire = fireOf(e, item);
    if (!fire || confirmOf(e, item) !== "hold") return;
    clearB();
    setBHold(e.id);
    bTimer.current = setTimeout(() => {
      bTimer.current = null;
      setBHold(null);
      fire();
    }, HOLD_MS);
  };

  const run = (f: () => void) => () => {
    setMenu(null);
    f();
  };
  const editingEntry = list.find((e) => e.id === editing);
  const openEntry = visible.find((e) => e.id === open && e.builtin);
  const bSlideEntry = visible.find((e) => e.id === bSlide && e.builtin);
  const slideEntry = visible.find((e) => e.button && e.button.id === presser.slide && presser.slideOk);

  return (
    <div className={`h-full flex ${flow === "row" ? "items-center" : "items-start"}`} style={{ padding: pad }}>
      <div
        ref={row}
        className={flow === "row" ? "flex flex-none items-center gap-1" : flow === "column" ? "flex flex-none flex-col items-stretch gap-1" : "grid flex-none items-stretch gap-1"}
        style={{ ...(g.look?.btnGap !== undefined ? { gap: bs.gap } : {}), ...(flow === "grid" ? { gridTemplateColumns: `repeat(${cols}, max-content)` } : {}) }}
        data-flight-row
        data-flow={flow}
        role="toolbar"
        aria-orientation={flow === "column" ? "vertical" : "horizontal"}
        aria-label={title ?? t("flightStrip.label")}
      >
        {title && (style === "inline" || style === "band") && (
          <span className={flow === "grid" ? "flex" : "contents"} style={flow === "grid" ? { gridColumn: "1 / -1" } : undefined}>
            <TitleInRow cfg={g} height={rowH - 2} inset={pad} onRename={() => setNaming(true)} />
          </span>
        )}
        {visible.length === 0 && !edit && <TitleRoom cfg={g} />}
        {visible.length === 0 && !edit && !title && (
          // Nothing to show now: a quiet label keeps the gadget there to right-click.
          <span className="inline-flex items-center gap-1.5 h-[26px] px-2 text-[11px] text-dim" title={t("flightBar.emptyHint")}>
            <Plane size={12} />
            {t("flightStrip.label")}
          </span>
        )}
        {visible.map((e) => {
          const idx = list.indexOf(e);
          const dragProps = edit ? { onPointerDown: (ev: React.PointerEvent) => startDrag(ev, idx), onClickCapture: (ev: React.MouseEvent) => dragged.current && (ev.stopPropagation(), (dragged.current = false)) } : {};
          const wrap = (child: React.ReactNode) => (
            <span
              key={e.id}
              className={`relative inline-flex ${drag?.from === idx ? "opacity-40" : ""} ${drag && drag.over === idx && drag.from !== idx ? dropMark(flow, drag.over < drag.from) : ""}`}
              ref={(el) => {
                if (el) refs.current.set(e.id, el);
                else refs.current.delete(e.id);
              }}
              data-bar-entry={e.builtin ?? "button"}
              {...dragProps}
            >
              {edit && <GripVertical size={10} className="absolute -start-1 top-1/2 -translate-y-1/2 text-dim pointer-events-none z-10" />}
              {child}
              {edit && (
                <button
                  className="absolute -top-1 -end-1 z-10 grid place-items-center w-[13px] h-[13px] rounded-full bg-raised border border-line text-muted hover:text-bad"
                  title={t("flightBar.remove")}
                  aria-label={t("flightBar.remove")}
                  onClick={(ev) => (ev.stopPropagation(), remove(e.id))}
                >
                  <X size={8} strokeWidth={3} />
                </button>
              )}
            </span>
          );
          const mine = entrySize(e);
          const face1 = mine?.face ?? faceKind;
          const icon1 = mine?.icon ?? iconSize;
          const ownCss = ownSizeStyle(mine, g.look, "flight");
          if (e.builtin) {
            const item = itemOf(e.builtin, ctx);
            const Icon = item.icon(ctx);
            const applies = hasTargets && (item.shown?.(ctx) ?? true);
            const enabled = edit || (hasTargets && (item.enabled?.(ctx) ?? ctx.targets.some((v) => v.armed)));
            const on = !edit && (item.on?.(ctx) || open === e.id);
            const face = builtinFace(e, item, ctx, t);
            const label = bPend === e.id ? { text: t("gadget.btn.confirmClick"), value: false } : bHold === e.id ? { text: t("gadget.btn.holding"), value: false } : face;
            const c = TONE[item.id] ?? "var(--primary)";
            return wrap(
              <button
                className={`${barBtn} ${on ? "text-white" : "text-fg"} ${edit && !applies ? "opacity-45 border-dashed" : ""} ${edit && editing === e.id ? "outline-2 outline-primary" : ""}`}
                style={{
                  ...builtinCss,
                  ...ownCss,
                  ...(face1 === "stack" ? { flexDirection: "column", gap: 2 } : {}),
                  ...(mine?.w ? { overflow: "hidden" } : {}),
                  borderColor: `color-mix(in oklch, ${c} ${on ? 90 : 34}%, var(--line))`,
                  background: on ? c : `linear-gradient(180deg, color-mix(in oklch, ${c} 16%, var(--raised)), color-mix(in oklch, ${c} 8%, var(--raised)))`,
                }}
                data-strip={item.id}
                disabled={!enabled}
                title={edit ? t("flightBar.editHint") : `${t(item.label(ctx))}: ${t(item.help(ctx))}`}
                aria-label={t(item.label(ctx))}
                aria-expanded={!edit && item.panel ? open === e.id : undefined}
                onClick={() => (edit ? setEditing(e.id) : pressBuiltin(e, item))}
                onPointerDown={(ev) => ev.button === 0 && holdBuiltin(e, item, true)}
                onPointerUp={() => holdBuiltin(e, item, false)}
                onPointerLeave={() => holdBuiltin(e, item, false)}
                onKeyDown={(ev) => (ev.key === "Enter" || ev.key === " ") && !ev.repeat && holdBuiltin(e, item, true)}
                onKeyUp={(ev) => (ev.key === "Enter" || ev.key === " ") && holdBuiltin(e, item, false)}
                onBlur={() => holdBuiltin(e, item, false)}
              >
                {face1 !== "text" && <Icon size={icon1} className="shrink-0" style={{ color: on ? "#fff" : c }} />}
                {/* A live value reserves room for its sign and widest digits, so a "-" or a bigger number never resizes the row. */}
                {(face1 !== "icon" || bPend === e.id || bHold === e.id) && (
                  <span className={label.value ? "num font-medium inline-block text-end" : ""} style={label.value ? { minWidth: valueMinCh(e.builtin!) } : undefined} data-gl={label.value ? "value" : "label"}>
                    {label.text}
                  </span>
                )}
              </button>,
            );
          }
          const b = e.button!;
          const st = buttonState(b, bctx);
          const remap = needsRemap(st.av);
          const label = faceLabel(t, b, st.on);
          const step = runningStep(b.id);
          return wrap(
            <span className={`fb-ab ${edit && editing === e.id ? "outline-2 outline-primary rounded-[7px]" : ""}`}>
              <PanelButton
                b={b}
                ref={() => {}}
                label={label}
                tip={edit ? t("flightBar.editHint") : st.av.ok ? `${label}: ${pressActions(b, st.on).map((a) => describe(t, a, bctx)).join(` ${arrow()} `)}${b.key ? ` (${b.key})` : ""}` : `${label}: ${whyText(st.av)}`}
                ok={edit || st.av.ok || step >= 0}
                remap={!edit && remap}
                active={!edit && st.lit}
                pending={presser.pending === b.id}
                holding={presser.holding === b.id}
                progress={step >= 0 ? (step + 1) / pressActions(b, st.on).length : null}
                layout={face1 === "auto" ? "row" : face1}
                iconSize={icon1}
                style={{ ...btnCss, ...ownCss }}
                onPress={() => {
                  if (!edit && !remap) return presser.press(b);
                  // A button saved for another kind of vehicle opens its editor to be remapped.
                  if (!edit) setEdit(true);
                  setEditing(e.id);
                }}
                onHold={(down) => (down ? !edit && !remap && presser.startHold(b) : presser.endHold())}
                onMenu={(ev) => (ev.preventDefault(), ev.stopPropagation(), setMenu({ x: ev.clientX, y: ev.clientY }))}
              />
            </span>,
          );
        })}

        {edit && (
          <>
            <button className={`${barBtn} border-dashed border-primary/60 text-primary bg-primary/5`} style={btnCss} onClick={(ev) => setAdding({ x: ev.currentTarget.getBoundingClientRect().left, y: ev.currentTarget.getBoundingClientRect().bottom + 6 })} data-bar-add>
              <Plus size={13} />
              {t("flightBar.add")}
            </button>
            <button className={`${barBtn} border-primary bg-primary text-primary-fg`} style={btnCss} onClick={() => setEdit(false)}>
              <Check size={13} />
              {t("gadget.btn.done")}
            </button>
          </>
        )}
      </div>

      {openEntry && !edit && (
        <Drop anchor={refs.current.get(openEntry.id) ?? null} boxRef={pop}>
          {itemOf(openEntry.builtin!, ctx).panel?.({ ctx, close: () => setOpen(null) })}
        </Drop>
      )}
      {bSlideEntry && !edit && (
        <Drop anchor={refs.current.get(bSlideEntry.id) ?? null} boxRef={pop}>
          <div className="w-[260px] flex items-center gap-1.5">
            <div className="flex-1 min-w-0">
              <SlideToConfirm
                label={t("gadget.btn.slide", { what: t(itemOf(bSlideEntry.builtin!, ctx).label(ctx)) })}
                releaseLabel={t("gadget.btn.release", { what: t(itemOf(bSlideEntry.builtin!, ctx).label(ctx)) })}
                tone="primary"
                onConfirm={() => {
                  const fire = fireOf(bSlideEntry, itemOf(bSlideEntry.builtin!, ctx));
                  setBSlide(null);
                  fire?.();
                }}
              />
            </div>
            <button className="btn h-7 w-7 p-0 grid place-items-center shrink-0" aria-label={t("common.cancel")} onClick={() => setBSlide(null)}>
              <X size={13} />
            </button>
          </div>
        </Drop>
      )}
      {slideEntry && !edit && (
        <Drop anchor={refs.current.get(slideEntry.id) ?? null} boxRef={pop}>
          <div className="w-[260px] flex items-center gap-1.5">
            <div className="flex-1 min-w-0">
              <SlideToConfirm
                label={t("gadget.btn.slide", { what: faceLabel(t, slideEntry.button!, buttonOn(slideEntry.button!)) })}
                releaseLabel={t("gadget.btn.release", { what: faceLabel(t, slideEntry.button!, buttonOn(slideEntry.button!)) })}
                tone={pressActions(slideEntry.button!, buttonOn(slideEntry.button!)).some((a) => dangerous(a, bctx)) ? "danger" : "primary"}
                onConfirm={() => presser.sendSlide(slideEntry.button!)}
              />
            </div>
            <button className="btn h-7 w-7 p-0 grid place-items-center shrink-0" aria-label={t("common.cancel")} onClick={() => presser.setSlide(null)}>
              <X size={13} />
            </button>
          </div>
        </Drop>
      )}

      {menu && (
        <MenuBox at={menu} label={t("flightStrip.label")} onClose={() => setMenu(null)} returnFocus={returnFocus}>
          <Item icon={Pencil} onClick={run(() => setEdit(true))}>
            {t("flightBar.edit")}
          </Item>
          <Item
            icon={Plus}
            onClick={run(() => {
              setEdit(true);
              const r = row.current?.getBoundingClientRect();
              setTimeout(() => setAdding({ x: r?.right ?? menu.x, y: (r?.bottom ?? menu.y) + 8 }), 0);
            })}
          >
            {t("flightBar.addButton")}
          </Item>
          <Item icon={Type} onClick={run(() => setNaming(true))}>
            {title ? t("flightBar.renameGroup") : t("flightBar.nameGroup")}
          </Item>
          <FlowFields g={g} update={frame.update} menu />
          {!own && (
            <Item icon={RotateCcw} onClick={run(() => (setEditing(null), resetGroup(group)))}>
              {t("flightBar.reset", { group: t(`flightBar.group.${group}`) })}
            </Item>
          )}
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
            {t("flightBar.removeGadget")}
          </Item>
        </MenuBox>
      )}

      {naming && <TitleEditor g={g} anchor={row.current} update={frame.update} onClose={() => setNaming(false)} />}

      {adding && (
        <MenuBox at={adding} label={t("flightBar.add")} onClose={() => setAdding(null)} returnFocus={returnFocus}>
          {missingBuiltins(list).length > 0 && <div className="px-3 pt-1 pb-0.5 text-[10px] font-semibold uppercase tracking-wider text-dim">{t("flightBar.inFlight")}</div>}
          {missingBuiltins(list).map((b) => (
            <Item key={b} icon={ITEM.get(b)!.icon(ctx)} onClick={() => (setAdding(null), save([...list, newEntry(b)]))}>
              {t(ITEM.get(b)!.label(ctx))}
            </Item>
          ))}
          {ACTION_GROUPS.map((gr) => (
            <div key={gr.key}>
              <div className="px-3 pt-1.5 pb-0.5 text-[10px] font-semibold uppercase tracking-wider text-dim">{t(`gadget.btn.group.${gr.key}`)}</div>
              {gr.types.map((type) => (
                <Item key={type} icon={Plus} onClick={() => (setAdding(null), addButton(type))}>
                  {t(`gadget.btn.act.${type}`)}
                </Item>
              ))}
            </div>
          ))}
        </MenuBox>
      )}

      {edit && editingEntry?.builtin && (
        <BuiltinEditor e={editingEntry} anchor={refs.current.get(editingEntry.id) ?? null} onChange={(f) => patch(editingEntry.id, f)} onRemove={() => remove(editingEntry.id)} onClose={() => setEditing(null)} />
      )}
      {edit && editingEntry?.button && (
        <ButtonEditor
          b={editingEntry.button}
          onChange={(f) => patch(editingEntry.id, (x) => ({ ...x, button: f(x.button!) }))}
          anchor={() => refs.current.get(editingEntry.id) ?? null}
          ctx={bctx}
          where="flight"
          onClose={() => setEditing(null)}
        >
          <ShowField show={editingEntry.show} onChange={(show) => patch(editingEntry.id, (x) => ({ ...x, show }))} />
          <button className="flex items-center gap-1.5 text-[11.5px] text-muted hover:text-bad" onClick={() => remove(editingEntry.id)}>
            <Trash2 size={12} />
            {t("flightBar.remove")}
          </button>
        </ButtonEditor>
      )}
    </div>
  );
}

/**
 * What a built-in shows: Altitude and Speed their live value (or the step,
 * "+10 m"), the rest their name.
 */
function builtinFace(e: BarEntry, item: StripItem, ctx: StripCtx, t: (k: string) => string): { text: string; value: boolean } {
  if ((e.builtin === "alt" || e.builtin === "speed") && e.press === "step" && e.step) return { text: stepLabel(e.builtin, e.step), value: true };
  if (e.builtin === "alt" && ctx.targets.length) return { text: fmtUnit("alt", Math.max(...ctx.targets.map((v) => v.alt_rel)), 0), value: true };
  if (e.builtin === "speed" && ctx.targets.length) {
    const sp = ctx.targets.filter((v) => v.commands.speed);
    if (sp.length) return { text: fmtUnit("speed", Math.max(...sp.map(targetSpeed)), 1), value: true };
  }
  return { text: t(item.label(ctx)), value: false };
}

/** Names the group and picks how the name looks, in a popover by the row. */
function TitleEditor({ g, anchor, update, onClose }: { g: GadgetCfg; anchor: HTMLElement | null; update: (p: Partial<GadgetCfg>) => void; onClose: () => void }) {
  const { t } = useTranslation();
  const box = useRef<HTMLDivElement>(null);
  useDismiss(true, [box], onClose);
  const pos = usePlaced(anchor, box);
  return createPortal(
    <div
      ref={box}
      role="dialog"
      aria-label={t("groupTitle.title")}
      className="fixed z-[2200] w-[330px] panel p-3 text-xs shadow-[0_16px_40px_rgba(0,0,0,.5)]"
      style={placedAt(pos)}
      data-flight-title-editor
    >
      <TitleFields cfg={g} update={update} onDone={onClose} />
    </div>,
    document.body,
  );
}

function ShowField({ show, onChange }: { show: Show; onChange: (s: Show) => void }) {
  const { t } = useTranslation();
  return (
    <div className="grid grid-cols-[78px_minmax(0,1fr)] items-center gap-2 text-xs" data-bar-show>
      <span className="text-dim">{t("flightBar.showButton")}</span>
      <div className="seg w-full">
        {SHOWS.map((s) => (
          <button key={s} className="flex-1" data-on={show === s} onClick={() => onChange(s)}>
            {t(`flightBar.showShort.${s}`)}
          </button>
        ))}
      </div>
    </div>
  );
}

/**
 * Width reserved for a built-in's live value or step face, in ch (the mono digit width):
 * a sign, up to four integer digits, a decimal place, a space and the longest unit
 * in its display units ("km/h", "mph", "ft"), so the gadget keeps its size when the sign
 * flips or a value grows.
 */
function valueMinCh(b: Builtin): string {
  return `${b === "speed" ? 12 : 11}ch`;
}

/** "+10 m", "−2 m/s": the face of a step button, in the display unit. */
function stepLabel(b: "alt" | "speed", step: number): string {
  const v = Math.round(toDisplay(b, Math.abs(step)) * 10) / 10;
  return `${step > 0 ? "+" : "−"}${v} ${unitOf(b)}`;
}

/** Altitude or Speed set to step, with one target: changes it by `step` from where it is. */
function stepPress(b: "alt" | "speed", step: number, ctx: StripCtx) {
  const v = ctx.targets[0];
  const toast = (k: string) => useApp.getState().toast("warn", i18n.t(k));
  if (b === "alt") {
    if (!v.armed || !v.airborne || !v.commands.change_alt) return;
    const to = stepTo(v.alt_rel, step, 1);
    if (to === null) return toast("flightBar.tooLow");
    openPreview("changeAlt", [v.sysid], { flyAlt: to }, "strip");
    return;
  }
  if (!v.armed || !v.commands.speed) return;
  const to = stepTo(targetSpeed(v), step, 0);
  if (to === null) return toast("flightBar.tooSlow");
  void changeSpeed(to, [v.sysid]);
}

function BuiltinEditor({ e, anchor, onChange, onRemove, onClose }: { e: BarEntry; anchor: HTMLElement | null; onChange: (f: (e: BarEntry) => BarEntry) => void; onRemove: () => void; onClose: () => void }) {
  const { t } = useTranslation();
  useUnits((u) => u.alt + u.speed);
  const box = useRef<HTMLDivElement>(null);
  useDismiss(true, [box], onClose);
  const pos = usePlaced(anchor, box);
  const b = e.builtin!;
  const steppable = b === "alt" || b === "speed";
  const unit = steppable ? unitOf(b) : "";
  const step = e.step ?? (b === "alt" ? 10 : 1);
  const shownStep = steppable ? Math.round(toDisplay(b, step) * 10) / 10 : 0;
  return createPortal(
    <div
      ref={box}
      role="dialog"
      aria-label={t("flightBar.editButton")}
      className="fixed z-[2200] w-[330px] panel p-3 grid gap-2.5 text-xs shadow-[0_16px_40px_rgba(0,0,0,.5)]"
      style={placedAt(pos)}
      data-bar-editor
    >
      <b className="text-[13px] font-semibold">{t(ITEM.get(b)!.label({ targets: [] }))}</b>
      <p className="text-[11px] text-dim leading-snug -mt-1">{t(`flightBar.about.${b}`)}</p>
      {steppable && (
        <div className="grid grid-cols-[78px_minmax(0,1fr)] items-center gap-2">
          <span className="text-dim">{t("flightBar.press")}</span>
          <div className="seg w-full">
            <button className="flex-1" data-on={e.press !== "step"} onClick={() => onChange((x) => ({ ...x, press: undefined, step: undefined }))}>
              {t("flightBar.pressPicker")}
            </button>
            <button className="flex-1" data-on={e.press === "step"} onClick={() => onChange((x) => ({ ...x, press: "step", step }))}>
              {t("flightBar.pressStep")}
            </button>
          </div>
        </div>
      )}
      {steppable && e.press === "step" && (
        <>
          <div className="grid grid-cols-[78px_minmax(0,1fr)] items-center gap-2">
            <span className="text-dim">{t("flightBar.step")}</span>
            <span className="flex items-center gap-1.5">
              <input
                className="input h-7 w-[80px] num text-end"
                type="number"
                min={-Math.floor(toDisplay(b, MAX_STEP))}
                max={Math.floor(toDisplay(b, MAX_STEP))}
                aria-label={t("flightBar.stepInput", { unit })}
                defaultValue={shownStep}
                onChange={(ev) => {
                  const n = typedStep(b, ev.target.value);
                  if (n !== null) onChange((x) => ({ ...x, step: n }));
                }}
                // Left with a number the button can't keep: back to the step it has.
                onBlur={(ev) => {
                  if (typedStep(b, ev.target.value) === null) ev.target.value = String(shownStep);
                }}
              />
              <span className="text-dim">{t(b === "alt" ? "flightBar.stepAltUnit" : "flightBar.stepSpeedUnit", { unit })}</span>
            </span>
          </div>
          <p className="text-[10.5px] text-dim leading-snug -mt-1">{t("flightBar.stepOne")}</p>
        </>
      )}
      {confirmable(e) && (
        <div className="grid grid-cols-[78px_minmax(0,1fr)] items-center gap-2" data-bar-confirm>
          <span className="text-dim">{t("gadget.btn.confirm")}</span>
          <div className="seg w-full">
            {confirmsFor(e.builtin).map((c) => (
              <button key={c} className="flex-1 whitespace-nowrap" data-on={builtinConfirm(e) === c} title={t(`gadget.btn.confirmHelp.${c}`)} onClick={() => onChange((x) => ({ ...x, confirm: c }))}>
                {t(`gadget.btn.confirmOpt.${c}`)}
              </button>
            ))}
          </div>
        </div>
      )}
      <ShowField show={e.show} onChange={(show) => onChange((x) => ({ ...x, show }))} />
      <ButtonSizeFields size={e.size} onChange={(size) => onChange((x) => (size ? { ...x, size } : (({ size: _drop, ...rest }) => rest)(x)))} where="flight" />
      <div className="flex items-center justify-between">
        <button className="flex items-center gap-1.5 text-[11.5px] text-muted hover:text-bad" onClick={onRemove}>
          <Trash2 size={12} />
          {t("flightBar.remove")}
        </button>
        <button className="btn btn-primary h-7 px-4" onClick={onClose}>
          {t("gadget.btn.done")}
        </button>
      </div>
    </div>,
    document.body,
  );
}

/** How a Flight controls gadget lays out its buttons. */
export type Flow = "row" | "column" | "grid";
export const FLOWS: Flow[] = ["row", "column", "grid"];
export const FLOW_COLS = [2, 3, 4, 5, 6];
export const flowOf = (g: GadgetCfg): Flow => (g.flow === "column" || g.flow === "grid" ? g.flow : "row");
export const flowCols = (g: GadgetCfg): number => Math.max(2, Math.min(6, Math.round(g.cols ?? 2)));

/** Where a dragged button would land: a bar before or after the button under it. */
function dropMark(flow: Flow, before: boolean): string {
  if (flow === "column") return before ? "shadow-[0_-3px_0_var(--primary)]" : "shadow-[0_3px_0_var(--primary)]";
  return before ? "shadow-[-3px_0_0_var(--primary)]" : "shadow-[3px_0_0_var(--primary)]";
}

/**
 * Row / Column / Grid (and the grid's columns) for a Flight controls gadget's
 * buttons: in its right-click menu (`menu`, radio items) and in a group's settings.
 */
export function FlowFields({ g, update, menu, label }: { g: GadgetCfg; update: (p: Partial<GadgetCfg>) => void; menu?: boolean; label?: string }) {
  const { t } = useTranslation();
  const flow = flowOf(g);
  const cols = flowCols(g);
  const role = menu ? "menuitemradio" : undefined;
  const seg = (on: boolean, key: string, text: string, pick: () => void, aria?: string) => (
    <button key={key} role={role} aria-checked={menu ? on : undefined} aria-pressed={menu ? undefined : on} tabIndex={menu ? -1 : undefined} className="flex-1" data-on={on} aria-label={aria} onClick={() => !on && pick()}>
      {text}
    </button>
  );
  const head = label ?? t("buttonFlow.title");
  return (
    <div className={menu ? "px-2 pt-1 pb-1" : "grid gap-1.5"} data-flow-fields>
      <div className={menu ? "px-1 pt-1 pb-1 text-[10px] font-semibold uppercase tracking-wider text-dim" : "text-dim"}>{head}</div>
      <div className="seg w-full" role="group" aria-label={head}>
        {FLOWS.map((f) => seg(flow === f, f, t(`buttonFlow.${f}`), () => update({ flow: f === "row" ? undefined : f })))}
      </div>
      {flow === "grid" && (
        <div className={`seg w-full ${menu ? "mt-1" : ""}`} role="group" aria-label={t("buttonFlow.cols")}>
          {FLOW_COLS.map((n) => seg(cols === n, String(n), String(n), () => update({ cols: n }), t("buttonFlow.colsN", { n })))}
        </div>
      )}
    </div>
  );
}
