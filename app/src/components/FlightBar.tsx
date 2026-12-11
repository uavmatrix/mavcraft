// The flight controls in the top bar (Pause/Continue, Altitude, Speed,
// Radius, ...), set up like a control panel gadget: right-click > Edit flight
// controls to add, remove and drag buttons, and click a button while editing to
// change what it does. Built-in controls keep their pickers and per-vehicle
// rules (FLIGHT_STRIP in FlightStrip.tsx); user buttons are action buttons,
// pressed with the same confirmation as on a panel. Each kind of vehicle keeps
// its own list (lib/flightBar.ts).
import { GripVertical, Plus, RotateCcw, Trash2, X, Pencil, Check } from "lucide-react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { createPortal } from "react-dom";
import { openPreview, useFleet } from "../lib/fleet";
import { mapTargets } from "../lib/mapTools";
import { useApp } from "../lib/store";
import i18n from "../i18n";
import { fromDisplay, toDisplay, unitOf, useUnits } from "../lib/units";
import { changeSpeed } from "../lib/speedControl";
import { ACTION_GROUPS, newAction, newButtonId, needsRemap, pressActions, type ActionType } from "../lib/actionButtons";
import { buttonOn, runningStep, sendButton, whyText } from "../lib/buttonSend";
import {
  SHOWS,
  entriesFor,
  groupOf,
  missingBuiltins,
  moveEntry,
  newEntry,
  resetGroup,
  setEntries,
  showsFor,
  useFlightBar,
  type BarEntry,
  type Builtin,
  type Group,
  type Show,
} from "../lib/flightBar";
import { FLIGHT_STRIP, targetSpeed, type StripCtx, type StripItem } from "./FlightStrip";
import { ButtonEditor, PanelButton, bindTo, buttonState, dangerous, describe, faceLabel, useButtonPresser, useButtonStates, useCtx } from "./ButtonPanel";
import { Item, MenuBox, Sep } from "./GadgetMenu";
import { SlideToConfirm } from "./SlideToConfirm";

const ITEM = new Map(FLIGHT_STRIP.map((i) => [i.id, i]));
/** The built-in a list entry stands for; Pause shows as Continue while a target is paused. */
function itemOf(b: Builtin, ctx: StripCtx): StripItem {
  if (b === "pause" && ITEM.get("continue")!.shown!(ctx)) return ITEM.get("continue")!;
  return ITEM.get(b)!;
}

/** Labels beside the icons when the window is wide enough (auto). */
const WIDE = "(min-width: 1280px)";
const wideNow = () => globalThis.matchMedia?.(WIDE).matches ?? true;
function useWide() {
  return useSyncExternalStore(
    (f) => {
      const m = globalThis.matchMedia?.(WIDE);
      m?.addEventListener("change", f);
      return () => m?.removeEventListener("change", f);
    },
    wideNow,
  );
}

/** Closes on Escape or a click outside `box` (map handles marked mvx-keep-popover don't count). */
function useDismiss(open: boolean, box: React.RefObject<HTMLElement | null>, close: () => void) {
  useEffect(() => {
    if (!open) return;
    const key = (e: KeyboardEvent) => e.key === "Escape" && close();
    const down = (e: PointerEvent) => !box.current?.contains(e.target as Node) && !(e.target as Element).closest?.(".mvx-keep-popover, [role=dialog], [role=menu]") && close();
    window.addEventListener("keydown", key);
    window.addEventListener("pointerdown", down);
    return () => {
      window.removeEventListener("keydown", key);
      window.removeEventListener("pointerdown", down);
    };
  }, [open, box, close]);
}

const popCls = "absolute start-0 top-full mt-2 z-50 rounded-lg border border-line bg-panel/95 p-2.5 shadow-[0_8px_24px_rgba(0,0,0,.45)] backdrop-blur-sm";
const barBtn = "inline-flex items-center justify-center gap-1 h-[24px] px-2 rounded-[5px] border text-[11.5px] font-medium whitespace-nowrap disabled:opacity-40 disabled:cursor-not-allowed";

/** The group in the top bar. Rendered by TopBar on the Fly view while there is a vehicle. */
export function FlightBar() {
  const { t } = useTranslation();
  const prefs = useFlightBar();
  const profile = useApp((s) => s.profile);
  const group: Group = groupOf(profile);
  const list = entriesFor(prefs, group);
  const vehicles = useFleet((f) => f.vehicles);
  useFleet((f) => f.selection);
  const sel = mapTargets();
  const ctx: StripCtx = { targets: vehicles.filter((v) => sel.includes(v.sysid)) };
  const bctx = useCtx();
  const buttons = list.flatMap((e) => (e.button ? [e.button] : []));
  useButtonStates(buttons);
  const presser = useButtonPresser(buttons);
  const wide = useWide();
  const labels = prefs.labels === "on" || (prefs.labels === "auto" && wide);

  const [open, setOpen] = useState<string | null>(null);
  const [edit, setEdit] = useState(false);
  const [editing, setEditing] = useState<string | null>(null);
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const [adding, setAdding] = useState<{ x: number; y: number } | null>(null);
  const [drag, setDrag] = useState<number | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const refs = useRef(new Map<string, HTMLElement>());
  useDismiss(!!open, box, () => setOpen(null));
  useDismiss(!!presser.slide, box, () => presser.setSlide(null));

  const save = (next: BarEntry[]) => setEntries(group, next);
  const patch = (id: string, f: (e: BarEntry) => BarEntry) => save(list.map((e) => (e.id === id ? f(e) : e)));
  const remove = (id: string) => {
    if (editing === id) setEditing(null);
    save(list.filter((e) => e.id !== id));
  };

  if (!ctx.targets.length) return null;
  const groupShown = showsFor(prefs.show, ctx.targets);
  // While editing, every entry shows (dimmed where it wouldn't), so it can be changed or removed.
  const visible = list.filter((e) => {
    if (edit) return true;
    if (!groupShown || !showsFor(e.show, ctx.targets)) return false;
    return e.builtin ? (itemOf(e.builtin, ctx).shown?.(ctx) ?? true) : true;
  });
  if (!visible.length && !edit) return null;

  const onMenu = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setOpen(null);
    setMenu({ x: e.clientX, y: e.clientY });
  };

  const addButton = (type: ActionType) => {
    const entry = newEntry(bindTo({ id: newButtonId(), action: newAction(type, useApp.getState().settings.takeoffAlt) }));
    save([...list, entry]);
    setTimeout(() => setEditing(entry.id), 0);
  };

  const pressBuiltin = (e: BarEntry, item: StripItem) => {
    if (e.press === "step" && e.step && (e.builtin === "alt" || e.builtin === "speed")) return stepPress(e.builtin, e.step, ctx);
    if (item.panel) setOpen(open === e.id ? null : e.id);
    else item.run?.(ctx);
  };

  const editingEntry = list.find((e) => e.id === editing);

  return (
    <div
      ref={box}
      className={`relative flex items-center gap-1 shrink-0 ${edit ? "rounded-md outline-dashed outline-1 outline-offset-2 outline-primary/80 px-0.5" : ""}`}
      data-flight-bar
      data-action
      role="toolbar"
      aria-label={t("flightStrip.label")}
      onContextMenu={onMenu}
    >
      {visible.map((e) => {
        const idx = list.indexOf(e);
        const dragProps = edit
          ? {
              draggable: true,
              onDragStart: (ev: React.DragEvent) => {
                ev.dataTransfer.effectAllowed = "move";
                setDrag(idx);
              },
              onDragOver: (ev: React.DragEvent) => drag !== null && ev.preventDefault(),
              onDrop: (ev: React.DragEvent) => {
                ev.preventDefault();
                if (drag !== null) save(moveEntry(list, drag, idx));
                setDrag(null);
              },
              onDragEnd: () => setDrag(null),
            }
          : {};
        const wrap = (child: React.ReactNode) => (
          <span
            key={e.id}
            className={`relative inline-flex ${drag === idx ? "opacity-40" : ""}`}
            ref={(el) => {
              if (el) refs.current.set(e.id, el);
              else refs.current.delete(e.id);
            }}
            data-bar-entry={e.builtin ?? "button"}
            {...dragProps}
          >
            {edit && <GripVertical size={10} className="absolute -start-0.5 top-1/2 -translate-y-1/2 text-dim pointer-events-none" />}
            {child}
            {edit && (
              <button
                className="absolute -top-1.5 -end-1.5 z-10 grid place-items-center w-[14px] h-[14px] rounded-full bg-raised border border-line text-muted hover:text-bad"
                title={t("flightBar.remove")}
                aria-label={t("flightBar.remove")}
                onClick={(ev) => (ev.stopPropagation(), remove(e.id))}
              >
                <X size={8} strokeWidth={3} />
              </button>
            )}
            {!edit && open === e.id && e.builtin && <div className={popCls}>{itemOf(e.builtin, ctx).panel?.({ ctx, close: () => setOpen(null) })}</div>}
            {!edit && e.button && presser.slide === e.button.id && presser.slideOk && (
              <div className={`${popCls} w-[260px] flex items-center gap-1.5`}>
                <div className="flex-1 min-w-0">
                  <SlideToConfirm
                    label={t("gadget.btn.slide", { what: faceLabel(t, e.button, buttonOn(e.button)) })}
                    releaseLabel={t("gadget.btn.release", { what: faceLabel(t, e.button, buttonOn(e.button)) })}
                    tone={pressActions(e.button, buttonOn(e.button)).some((a) => dangerous(a, bctx)) ? "danger" : "primary"}
                    onConfirm={() => {
                      presser.setSlide(null);
                      void sendButton(e.button!, "slide");
                    }}
                  />
                </div>
                <button className="btn h-7 w-7 p-0 grid place-items-center shrink-0" aria-label={t("common.cancel")} onClick={() => presser.setSlide(null)}>
                  <X size={13} />
                </button>
              </div>
            )}
          </span>
        );
        if (e.builtin) {
          const item = itemOf(e.builtin, ctx);
          const Icon = item.icon(ctx);
          const applies = item.shown?.(ctx) ?? true;
          const enabled = edit || (item.enabled?.(ctx) ?? ctx.targets.some((v) => v.armed));
          const on = !edit && (item.on?.(ctx) || open === e.id);
          const step = e.press === "step" && e.step && (e.builtin === "alt" || e.builtin === "speed") ? stepLabel(e.builtin, e.step) : null;
          const label = step ?? t(item.label(ctx));
          return wrap(
            <button
              className={`${barBtn} ${on ? "border-primary text-primary bg-primary/10" : "border-line bg-raised text-fg hover:brightness-125"} ${edit && !applies ? "opacity-45 border-dashed" : ""} ${edit && editing === e.id ? "outline-2 outline-primary" : ""}`}
              data-strip={item.id}
              disabled={!enabled}
              title={edit ? t("flightBar.editHint") : step ? t("flightBar.stepHelp", { step }) : t(item.help(ctx))}
              aria-expanded={!edit && item.panel && !step ? open === e.id : undefined}
              onClick={() => (edit ? setEditing(e.id) : pressBuiltin(e, item))}
            >
              <Icon size={13} className="shrink-0" />
              {(labels || step) && <span>{label}</span>}
            </button>,
          );
        }
        const b = e.button!;
        const st = buttonState(b, bctx);
        const remap = needsRemap(st.av);
        const label = faceLabel(t, b, st.on);
        return wrap(
          <span className={`fb-ab ${edit && editing === e.id ? "outline-2 outline-primary rounded-[5px]" : ""}`}>
            <PanelButton
              b={b}
              ref={() => {}}
              label={label}
              tip={edit ? t("flightBar.editHint") : st.av.ok ? `${label}: ${pressActions(b, st.on).map((a) => describe(t, a, bctx)).join(" → ")}${b.key ? ` (${b.key})` : ""}` : `${label}: ${whyText(st.av)}`}
              ok={edit || st.av.ok || runningStep(b.id) >= 0}
              remap={!edit && remap}
              active={!edit && st.lit}
              pending={presser.pending === b.id}
              holding={presser.holding === b.id}
              progress={runningStep(b.id) >= 0 ? (runningStep(b.id) + 1) / pressActions(b, st.on).length : null}
              layout={labels ? "row" : "icon"}
              onPress={() => (edit || remap ? setEditing(e.id) : presser.press(b))}
              onHold={(down) => (down ? !edit && !remap && presser.startHold(b) : presser.endHold())}
              onMenu={onMenu}
            />
          </span>,
        );
      })}

      {edit && (
        <>
          <button className={`${barBtn} border-dashed border-primary/60 text-primary bg-primary/5`} onClick={(ev) => setAdding({ x: ev.currentTarget.getBoundingClientRect().left, y: ev.currentTarget.getBoundingClientRect().bottom + 6 })} data-bar-add>
            <Plus size={13} />
            {t("flightBar.add")}
          </button>
          <button
            className={`${barBtn} border-primary bg-primary text-primary-fg`}
            onClick={() => {
              setEdit(false);
              setEditing(null);
            }}
          >
            <Check size={13} />
            {t("gadget.btn.done")}
          </button>
        </>
      )}

      {menu && (
        <MenuBox at={menu} label={t("flightStrip.label")} onClose={() => setMenu(null)} returnFocus={() => {}}>
          <Item icon={Pencil} onClick={() => (setMenu(null), setEdit(true))}>
            {t("flightBar.edit")}
          </Item>
          <Sep />
          <div className="px-3 pt-1 pb-0.5 text-[10px] font-semibold uppercase tracking-wider text-dim">{t("flightBar.showGroup")}</div>
          {SHOWS.map((s) => (
            <Item key={s} icon={prefs.show === s ? Check : Blank} onClick={() => (setMenu(null), prefs.set({ show: s }))}>
              {t(`flightBar.show.${s}`)}
            </Item>
          ))}
          <div className="px-3 pt-1.5 pb-0.5 text-[10px] font-semibold uppercase tracking-wider text-dim">{t("flightBar.labels")}</div>
          {(["auto", "on", "off"] as const).map((l) => (
            <Item key={l} icon={prefs.labels === l ? Check : Blank} onClick={() => (setMenu(null), prefs.set({ labels: l }))}>
              {t(`flightBar.labelsOpt.${l}`)}
            </Item>
          ))}
          <Sep />
          <Item icon={RotateCcw} onClick={() => (setMenu(null), setEditing(null), resetGroup(group))}>
            {t("flightBar.reset", { group: t(`flightBar.group.${group}`) })}
          </Item>
        </MenuBox>
      )}

      {adding && (
        <MenuBox at={adding} label={t("flightBar.add")} onClose={() => setAdding(null)} returnFocus={() => {}}>
          {missingBuiltins(list).length > 0 && <div className="px-3 pt-1 pb-0.5 text-[10px] font-semibold uppercase tracking-wider text-dim">{t("flightBar.inFlight")}</div>}
          {missingBuiltins(list).map((b) => (
            <Item key={b} icon={ITEM.get(b)!.icon(ctx)} onClick={() => (setAdding(null), save([...list, newEntry(b)]))}>
              {t(ITEM.get(b)!.label(ctx))}
            </Item>
          ))}
          {ACTION_GROUPS.map((g) => (
            <div key={g.key}>
              <div className="px-3 pt-1.5 pb-0.5 text-[10px] font-semibold uppercase tracking-wider text-dim">{t(`gadget.btn.group.${g.key}`)}</div>
              {g.types.map((type) => (
                <Item key={type} icon={Plus} onClick={() => (setAdding(null), addButton(type))}>
                  {t(`gadget.btn.act.${type}`)}
                </Item>
              ))}
            </div>
          ))}
        </MenuBox>
      )}

      {editingEntry?.builtin && <BuiltinEditor e={editingEntry} anchor={refs.current.get(editingEntry.id) ?? null} onChange={(f) => patch(editingEntry.id, f)} onRemove={() => remove(editingEntry.id)} onClose={() => setEditing(null)} />}
      {editingEntry?.button && (
        <ButtonEditor
          b={editingEntry.button}
          onChange={(f) => patch(editingEntry.id, (x) => ({ ...x, button: f(x.button!) }))}
          anchor={() => refs.current.get(editingEntry.id) ?? null}
          ctx={bctx}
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

const Blank = (() => null) as unknown as typeof Check;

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

/** "+10 m", "−2 m/s": the label of a step button, in the display unit. */
function stepLabel(b: "alt" | "speed", step: number): string {
  const v = Math.round(toDisplay(b, Math.abs(step)) * 10) / 10;
  return `${step > 0 ? "+" : "−"}${v} ${unitOf(b)}`;
}

/** Altitude or Speed set to step: one click changes the targets by `step` from where they are. */
function stepPress(b: "alt" | "speed", step: number, ctx: StripCtx) {
  const ids = ctx.targets.map((v) => v.sysid);
  if (b === "alt") {
    const flying = ctx.targets.filter((v) => v.armed && v.airborne && v.commands.change_alt);
    if (!flying.length) return;
    const to = Math.max(...flying.map((v) => v.alt_rel)) + step;
    if (to < 1) return useApp.getState().toast("warn", i18n.t("flightBar.tooLow"));
    openPreview("changeAlt", ids, { flyAlt: to }, "strip");
    return;
  }
  const armed = ctx.targets.filter((v) => v.armed && v.commands.speed);
  if (!armed.length) return;
  const to = Math.max(...armed.map(targetSpeed)) + step;
  void changeSpeed(Math.max(0.5, to), armed.map((v) => v.sysid));
}

function BuiltinEditor({ e, anchor, onChange, onRemove, onClose }: { e: BarEntry; anchor: HTMLElement | null; onChange: (f: (e: BarEntry) => BarEntry) => void; onRemove: () => void; onClose: () => void }) {
  const { t } = useTranslation();
  useUnits((u) => u.alt + u.speed);
  const box = useRef<HTMLDivElement>(null);
  useDismiss(true, box, onClose);
  const r = anchor?.getBoundingClientRect();
  const b = e.builtin!;
  const steppable = b === "alt" || b === "speed";
  const unit = steppable ? unitOf(b) : "";
  const step = e.step ?? (b === "alt" ? 10 : 1);
  return createPortal(
    <div
      ref={box}
      role="dialog"
      aria-label={t("flightBar.editButton")}
      className="fixed z-[2200] w-[290px] panel p-3 grid gap-2.5 text-xs shadow-[0_16px_40px_rgba(0,0,0,.5)]"
      style={{ left: Math.max(8, Math.min(r?.left ?? 8, window.innerWidth - 300)), top: (r?.bottom ?? 40) + 8 }}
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
        <div className="grid grid-cols-[78px_minmax(0,1fr)] items-center gap-2">
          <span className="text-dim">{t("flightBar.step")}</span>
          <span className="flex items-center gap-1.5">
            <input
              className="input h-7 w-[80px] num text-end"
              type="number"
              aria-label={t("flightBar.stepInput", { unit })}
              defaultValue={Math.round(toDisplay(b, step) * 10) / 10}
              onChange={(ev) => {
                const n = Number(ev.target.value);
                if (Number.isFinite(n) && n !== 0) onChange((x) => ({ ...x, step: fromDisplay(b, n) }));
              }}
            />
            <span className="text-dim">{t(b === "alt" ? "flightBar.stepAltUnit" : "flightBar.stepSpeedUnit", { unit })}</span>
          </span>
        </div>
      )}
      <ShowField show={e.show} onChange={(show) => onChange((x) => ({ ...x, show }))} />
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
