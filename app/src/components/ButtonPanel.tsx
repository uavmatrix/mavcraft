// Control panel gadget: the user's own action buttons (RTL, Land, a mode, a
// servo...). Everything is set from right-click menus: label, icon, colour,
// action and how it is confirmed. What a button may do on the vehicle on the
// link, and how it is confirmed, comes from lib/actionButtons.ts; sending goes
// through lib/buttonSend.ts and guard().
import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import {
  Anchor,
  Bell,
  Camera,
  Check,
  Circle,
  Compass,
  Copy,
  Crosshair,
  Fan,
  Gauge,
  Flag,
  Hourglass,
  House,
  Keyboard,
  ListOrdered,
  LayoutGrid,
  Lightbulb,
  Lock,
  MoveLeft,
  MoveRight,
  Palette,
  LockOpen,
  MapPin,
  Navigation,
  OctagonX,
  Package,
  Pause,
  Pencil,
  PlaneLanding,
  PlaneTakeoff,
  Play,
  Plus,
  Power,
  PowerOff,
  RotateCw,
  Route,
  Shield,
  Siren,
  Star,
  Target,
  ToggleRight,
  Trash2,
  TriangleAlert,
  Umbrella,
  Video,
  Wind,
  X,
  Zap,
  type LucideIcon,
} from "lucide-react";
import {
  ACTION_GROUPS,
  COLORS,
  CONFIRMS,
  DEFAULT_ICON,
  HOLD_MS,
  ICONS,
  MAX_STEPS,
  MAX_WAIT,
  SERVO_TOLERANCE,
  buttonAvailability,
  buttonFloor,
  confirmAtLeast,
  cssColor,
  gridOf,
  isIcon,
  isLit,
  isSpecific,
  keyName,
  kindKey,
  minConfirm,
  needsRemap,
  newAction,
  newButtonId,
  nextAction,
  panelSize,
  pressActions,
  pressConfirm,
  reservedKey,
  type ActionButton,
  type ActionType,
  type ButtonAction,
  type ButtonCtx,
  type Confirm,
  type IconName,
} from "../lib/actionButtons";
import { buttonCtx, buttonOn, condText, kindName, lastPress, onRunning, runningStep, sendButton, stopSequence, vehicleId, whyText } from "../lib/buttonSend";
import { MAX_RULES, OP_SIGN, SOURCE_KINDS, fromSample, fromShown, newCond, opsFor, shownUnit, sourceIndex, sourceKind, toShown, type Cond, type SourceKind } from "../lib/buttonRules";
import { CONFIRM_WINDOW_MS, confirmPress } from "../lib/confirmTwice";
import { FieldPicker } from "./FieldPicker";
import { alsoOnKey, groupOf, useFlightBar } from "../lib/flightBar";
import { closeFromOutside } from "../lib/closeFromOutside";
import { renameTemplate } from "../lib/panelTemplates";
import { usePanelRequest } from "../lib/panelRequest";
import { AUX_FUNCTIONS } from "../lib/apFunctions";
import { DANGER_MODES } from "../lib/safety";
import { auxName, auxOptions, isFlightCritical, PWM_MAX, PWM_MIN, RELAY_COUNT, SERVO_COUNT, servoFunctionName } from "../lib/outputs";
import { useApp, type GadgetCfg } from "../lib/store";
import { takeoffHeight, useTakeoffHeight } from "../lib/takeoffHeight";
import { fmtAlt, fmtUnit, fromDisplay, toDisplay, unitOf, useUnits } from "../lib/units";
import { MAX_SPEED, speedLabelKey, validSpeed } from "../lib/speed";
import { MenuBox, Item, Sep, MoveItems, type MoveTo } from "./GadgetMenu";
import { SlideToConfirm } from "./SlideToConfirm";
import { modeLabelOf } from "../lib/modeLabel";
import { onScreen } from "../lib/onScreen";
import { btnSizes, btnStyle, ownSizeStyle, packRows, panelTitleH } from "../lib/gadgetLook";
import { placedAt } from "../lib/placed";
import { ButtonSizeFields } from "./ButtonSizeFields";
import { arrow } from "../lib/bidi";
import { isRtl } from "../lib/language";

const ICON: Record<IconName, LucideIcon> = {
  home: House,
  landing: PlaneLanding,
  pause: Pause,
  play: Play,
  takeoff: PlaneTakeoff,
  power: Power,
  powerOff: PowerOff,
  octagon: OctagonX,
  navigation: Navigation,
  compass: Compass,
  crosshair: Crosshair,
  target: Target,
  flag: Flag,
  mapPin: MapPin,
  route: Route,
  rotate: RotateCw,
  camera: Camera,
  video: Video,
  lightbulb: Lightbulb,
  zap: Zap,
  toggle: ToggleRight,
  package: Package,
  anchor: Anchor,
  parachute: Umbrella,
  bell: Bell,
  siren: Siren,
  shield: Shield,
  lock: Lock,
  wind: Wind,
  fan: Fan,
  circle: Circle,
  star: Star,
  gauge: Gauge,
};

export const iconOf = (b: ActionButton): LucideIcon => ICON[isIcon(b.icon) ? b.icon : DEFAULT_ICON[b.action.type]];

// ------------------------------------------------------------ text

const modeName = (m: string) => modeLabelOf(m);

/** The button's own label, or its action's name. */
export function buttonLabel(t: TFunction, b: ActionButton): string {
  if (b.label?.trim()) return b.label.trim();
  return actionLabel(t, b.action);
}

/** What the next press is called: a toggle's second label (or action) while its first is in effect. */
export function faceLabel(t: TFunction, b: ActionButton, on: boolean): string {
  if (b.toggle && nextAction(b, on).second) return b.toggle.label?.trim() || actionLabel(t, b.toggle.action);
  return buttonLabel(t, b);
}

/** An action's own name. */
export function actionLabel(t: TFunction, a: ButtonAction): string {
  switch (a.type) {
    case "mode":
      return modeName(a.mode);
    case "servo":
      return t("gadget.btn.short.servo", { n: a.channel });
    case "relay":
      return t("gadget.btn.short.relay", { n: a.instance + 1 });
    case "aux":
      return a.fn ? auxName(a.fn) : t("gadget.btn.act.aux");
    case "takeoff":
      return t("gadget.btn.short.takeoff", { alt: fmtAlt(a.alt) });
    case "speed":
      return t("gadget.btn.short.speed", { speed: fmtUnit("speed", a.speed) });
    default:
      return t(`gadget.btn.act.${a.type}`);
  }
}

/** What the press does on this vehicle, in words (tooltip and editor). */
export function describe(t: TFunction, a: ButtonAction, ctx: ButtonCtx): string {
  const cmds = ctx.profile?.commands;
  switch (a.type) {
    case "rtl":
      return t("gadget.btn.desc.rtl", { mode: modeName(cmds?.rtl ?? "RTL") });
    case "hold":
      return t("gadget.btn.desc.hold", { mode: modeName(cmds?.hold ?? "HOLD") });
    case "mode":
      return t("gadget.btn.desc.mode", { mode: modeName(a.mode) });
    case "takeoff":
      return t("gadget.btn.desc.takeoff", { alt: fmtAlt(a.alt) });
    case "speed":
      return t("gadget.btn.desc.speed", { what: t(speedLabelKey(cmds?.speed)).toLowerCase(), speed: fmtUnit("speed", a.speed) });
    case "servo":
      return t("gadget.btn.desc.servo", { n: a.channel, fn: servoFunctionName(ctx.servoFn(a.channel)) ?? "?", pwm: a.pwm });
    case "relay":
      return t("gadget.btn.desc.relay", { n: a.instance + 1, state: t(`gadget.btn.${a.state}`).toLowerCase() });
    case "aux":
      return t("gadget.btn.desc.aux", { name: auxName(a.fn), pos: t(`gadget.btn.${["low", "mid", "high"][a.position]}`).toLowerCase() });
    default:
      return t(`gadget.btn.desc.${a.type}`);
  }
}


// ------------------------------------------------------------ store

function patchGadget(id: string, p: Partial<GadgetCfg> | ((g: GadgetCfg) => Partial<GadgetCfg>)) {
  const s = useApp.getState();
  s.setSettings({ gadgets: s.settings.gadgets.map((g) => (g.id === id ? { ...g, ...(typeof p === "function" ? p(g) : p) } : g)) });
}

function setButtons(g: GadgetCfg, f: (bs: ActionButton[]) => ActionButton[], grow = false) {
  patchGadget(g.id, (cur) => {
    const buttons = f(cur.buttons ?? []);
    if (!grow || cur.locked) return { buttons };
    const fit = panelSize(buttons.length, cur.cols, !!cur.title);
    // Room for a new row of buttons, never smaller than the user made it.
    const rowsBefore = gridOf(cur.buttons?.length ?? 0, cur.cols).rows;
    const rowsAfter = gridOf(buttons.length, cur.cols).rows;
    return { buttons, w: Math.max(cur.w, fit.w), h: rowsAfter > rowsBefore ? Math.max(cur.h + (fit.h - panelSize(cur.buttons?.length ?? 0, cur.cols, !!cur.title).h), fit.h) : cur.h };
  });
}

/** The rules' view of the vehicle, kept in React state only where it changes. */
export function useCtx(): ButtonCtx {
  const seen = useApp((s) => s.vehicleSeen);
  const profile = useApp((s) => s.profile);
  const armed = useApp((s) => s.t?.armed ?? false);
  const params = useApp((s) => s.params);
  return useMemo<ButtonCtx>(() => ({ seen, profile, armed, servoFn: (ch) => params[`SERVO${ch}_FUNCTION`]?.value }), [seen, profile, armed, params]);
}

/** Each button's state now: what the next press does, whether it can and whether it is lit. */
interface BtnState {
  on: boolean;
  av: ReturnType<typeof buttonAvailability>;
  lit: boolean;
}
export function buttonState(b: ActionButton, ctx: ButtonCtx, s = useApp.getState()): BtnState {
  const on = buttonOn(b, s);
  const av = buttonAvailability(b, ctx, s.t, on);
  return { on, av, lit: av.ok && isLit(b, ctx.profile, s.t, lastPress(b.id)) };
}

/**
 * Re-render the panel only when a button's state changes, not on every
 * telemetry message: the selector returns one short string.
 */
export function useButtonStates(buttons: ActionButton[]) {
  useApp((s) => {
    const ctx = buttonCtx(s);
    let sig = "";
    for (const b of buttons) {
      const st = buttonState(b, ctx, s);
      // The blocking rule too, so the reason shown follows when another rule takes over.
      sig += `${st.on ? 1 : 0}${st.lit ? 1 : 0}${st.av.ok ? "" : `${st.av.why}${st.av.vars?.cond ? JSON.stringify(st.av.vars.cond) : ""}`}|`;
    }
    return sig;
  });
  // Running sequences (their step shows on the button).
  useSyncExternalStore(onRunning, () => buttons.map((b) => runningStep(b.id)).join(","));
}

const inField = (el: EventTarget | null) => el instanceof HTMLElement && (el.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(el.tagName));

/** Whether a key press may go to the buttons: not a repeat, not typed in a field, and no dialog is open. */
export const keyFree = (e: Pick<KeyboardEvent, "repeat" | "defaultPrevented" | "target">) =>
  !e.repeat && !e.defaultPrevented && !inField(e.target) && !onScreen("[role=dialog], [role=alertdialog]");

/** Whether a slide for this action reads as a danger (red). */
export function dangerous(a: ButtonAction, ctx: ButtonCtx): boolean {
  if (a.type === "disarm") return true;
  if (a.type === "mode") return DANGER_MODES.has(a.mode);
  if (a.type === "servo") {
    const fn = ctx.servoFn(a.channel);
    return fn !== undefined && isFlightCritical(fn);
  }
  return a.type === "aux" && minConfirm(a, ctx) === "slide";
}

// ------------------------------------------------------------ panel

export type PanelMenuAt = { x: number; y: number; button?: string };

export interface PanelFrame {
  /** Open the gadget appearance panel. */
  appearance: () => void;
  moves?: MoveTo[];
  toggleLock: () => void;
  remove: () => void;
}

/**
 * Pressing action buttons: a second click, hold, slide or at once as each
 * needs, keyboard keys, and stopping a running sequence. Shared by the control
 * panel gadget and the top bar's flight controls.
 */
export function useButtonPresser(buttons: ActionButton[]) {
  const { t } = useTranslation();
  const ctx = useCtx();
  const [pending, setPending] = useState<string | null>(null);
  const [holding, setHolding] = useState<string | null>(null);
  const holdTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** The button whose hold just sent: the click its release makes must not count as a press (it would stop a sequence). */
  const heldDone = useRef<{ id: string; at: number } | null>(null);
  const [slide, openSlide] = useState<string | null>(null);
  /** The vehicle the confirmation in progress (first click, hold, slide) began on. */
  const startedOn = useRef<string | null>(null);
  const setSlide = (id: string | null) => {
    if (id) startedOn.current = vehicleId();
    openSlide(id);
  };
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** When the button in `pending` started asking for its second click. */
  const askedAt = useRef(0);

  const clearPending = () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    setPending(null);
  };
  const endHold = () => {
    if (holdTimer.current) clearTimeout(holdTimer.current);
    holdTimer.current = null;
    setHolding(null);
  };
  useEffect(() => {
    // A hold ends when the window loses focus (the key or button may be released elsewhere).
    const lost = () => endHold();
    const hidden = () => document.hidden && endHold();
    window.addEventListener("blur", lost);
    document.addEventListener("visibilitychange", hidden);
    return () => {
      window.removeEventListener("blur", lost);
      document.removeEventListener("visibilitychange", hidden);
      clearPending();
      endHold();
    };
  }, []);

  // Begun for one vehicle, a second click, hold or slide never completes for another (Disarm above all).
  const vehicle = useApp(vehicleId);
  useEffect(() => {
    clearPending();
    endHold();
    setSlide(null);
  }, [vehicle]);

  const sliding = buttons.find((b) => b.id === slide);
  // The vehicle changed under an open slide: close it rather than send something else.
  const slideOk = sliding ? buttonState(sliding, ctx).av.ok : false;
  useEffect(() => {
    if (slide && !slideOk) setSlide(null);
  }, [slide, slideOk]);
  useEffect(() => {
    if (!slide) return;
    const id = setTimeout(() => setSlide(null), 10000);
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setSlide(null);
    window.addEventListener("keydown", onKey);
    return () => {
      clearTimeout(id);
      window.removeEventListener("keydown", onKey);
    };
  }, [slide]);

  /** What a press needs now; null when the button can't be pressed (says why when `tell`). */
  const needNow = (b: ActionButton, tell = false): Confirm | null => {
    const s = useApp.getState();
    const now = buttonCtx(s);
    const on = buttonOn(b, s);
    const av = buttonAvailability(b, now, s.t, on);
    if (!av.ok) {
      if (tell) s.toast("warn", `${buttonLabel(t, b)}: ${whyText(av)}`);
      return null;
    }
    return pressConfirm(b, now, on);
  };

  /** Hold to press: sends once held for HOLD_MS. */
  const startHold = (b: ActionButton, tell = false) => {
    if (runningStep(b.id) >= 0 || needNow(b, tell) !== "hold") return;
    clearPending();
    endHold();
    setHolding(b.id);
    startedOn.current = vehicleId();
    holdTimer.current = setTimeout(() => {
      holdTimer.current = null;
      setHolding(null);
      heldDone.current = { id: b.id, at: Date.now() };
      void sendButton(b, "hold", startedOn.current);
    }, HOLD_MS);
  };

  const press = (b: ActionButton, tell = false) => {
    // The click from releasing a hold that just sent.
    const held = heldDone.current;
    if (held?.id === b.id && Date.now() - held.at < 1000) {
      heldDone.current = null;
      return;
    }
    // A press on a running sequence stops it.
    if (runningStep(b.id) >= 0) return stopSequence(b.id);
    const need = needNow(b, tell);
    if (need === null || need === "hold") return;
    if (need === "slide") {
      clearPending();
      setSlide(b.id);
    } else if (need === "click") {
      if (pending === b.id) {
        // A double click or a double tap is one press, not the confirmation.
        if (confirmPress(askedAt.current, performance.now()) === "ignore") return;
        clearPending();
        void sendButton(b, "click", startedOn.current);
      } else {
        clearPending();
        setPending(b.id);
        askedAt.current = performance.now();
        startedOn.current = vehicleId();
        timer.current = setTimeout(() => setPending(null), CONFIRM_WINDOW_MS);
      }
    } else {
      clearPending();
      void sendButton(b, "none");
    }
  };

  // Keyboard keys bound to buttons. A key goes through the same confirmation as a click.
  const latest = useRef({ press, startHold, endHold });
  latest.current = { press, startHold, endHold };
  const keyed = buttons.filter((b) => b.key);
  const keySig = keyed.map((b) => `${b.id}:${b.key}`).join(",");
  useEffect(() => {
    if (!keyed.length) return;
    const down = (e: KeyboardEvent) => {
      if (!keyFree(e)) return;
      const k = keyName(e);
      const b = k && keyed.find((x) => x.key === k);
      if (!b) return;
      e.preventDefault();
      // A running sequence stops on its key, whatever confirmation started it.
      if (runningStep(b.id) < 0 && needNow(b) === "hold") latest.current.startHold(b, true);
      else latest.current.press(b, true);
    };
    const up = () => latest.current.endHold();
    window.addEventListener("keydown", down);
    window.addEventListener("keyup", up);
    return () => {
      window.removeEventListener("keydown", down);
      window.removeEventListener("keyup", up);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [keySig, buttons]);

  /** The slide was confirmed: send, to the vehicle it was opened for. */
  const sendSlide = (b: ActionButton) => {
    setSlide(null);
    void sendButton(b, "slide", startedOn.current);
  };

  return { pending, holding, slide, setSlide, sendSlide, sliding, slideOk, press, startHold, endHold, clearPending };
}

export function ButtonPanel({
  g,
  frame,
  menu,
  setMenu,
  settings,
  setSettings,
  returnFocus,
}: {
  g: GadgetCfg;
  frame: PanelFrame;
  menu: PanelMenuAt | null;
  setMenu: (m: PanelMenuAt | null) => void;
  settings: boolean;
  setSettings: (on: boolean) => void;
  returnFocus: () => void;
}) {
  const { t, i18n } = useTranslation();
  const ctx = useCtx();
  const buttons = g.buttons ?? [];
  useButtonStates(buttons);
  const { pending, holding, sliding, slideOk, setSlide, sendSlide, press, startHold, endHold, clearPending } = useButtonPresser(buttons);
  const [editing, setEditing] = useState<string | null>(null);
  // A button just added from elsewhere (the assistant): open its editor once it is drawn here.
  const editReq = usePanelRequest((r) => r.edit);
  useEffect(() => {
    if (!editReq || !buttons.some((b) => b.id === editReq)) return;
    usePanelRequest.setState({ edit: null });
    setTimeout(() => setEditing(editReq), 0);
  }, [editReq, buttons]);
  const refs = useRef(new Map<string, HTMLButtonElement>());
  const panel = useRef<HTMLDivElement>(null);

  const { cols } = gridOf(buttons.length, g.cols);
  // Buttons can span several cells (their own size), so rows come from packing them.
  const rows = packRows(buttons.map((b) => b.size ?? {}), cols);
  const head = panelTitleH(g.look, !!g.title);
  const bs = btnSizes(g.look, "buttons");
  const cellH = bs.h ?? (g.h - 2 * bs.inset - head - (rows - 1) * bs.gap) / rows;
  const cellW = bs.w ?? (g.w - 2 * bs.inset - (cols - 1) * bs.gap) / cols;
  // Auto: short cells put the icon beside the label; tiny ones show only the icon. The Appearance setting overrides it.
  const layoutFor = (b: ActionButton): ButtonLayout => {
    const face = b.size?.face ?? bs.face;
    if (face !== "auto") return face;
    const w = cellW * Math.min(cols, b.size?.cols ?? 1) + bs.gap * (Math.min(cols, b.size?.cols ?? 1) - 1);
    const h = cellH * (b.size?.rows ?? 1) + bs.gap * ((b.size?.rows ?? 1) - 1);
    return w < 54 ? "icon" : h < 46 ? "row" : "stack";
  };
  const btnCss = btnStyle(g.look, "buttons");


  const openMenu = (e: React.MouseEvent, button?: string) => {
    e.preventDefault();
    e.stopPropagation();
    clearPending();
    setMenu({ x: e.clientX, y: e.clientY, button });
  };

  const addButton = () => {
    const have = new Set(buttons.map((b) => b.action.type));
    const type = (["rtl", "land", "hold", "mission", "takeoff", "camera", "mode"] as ActionType[]).find((x) => !have.has(x)) ?? "mode";
    const b = bindTo({ id: newButtonId(), action: newAction(type, takeoffHeight()) });
    setButtons(g, (bs) => [...bs, b], true);
    // Open its editor once it is drawn.
    setTimeout(() => setEditing(b.id), 0);
  };

  const menuButton = buttons.find((b) => b.id === menu?.button);
  const idx = menuButton ? buttons.indexOf(menuButton) : -1;
  // The first button is on the right in right-to-left languages.
  const toLeft = isRtl(i18n.language) ? 1 : -1;
  const toRight = isRtl(i18n.language) ? -1 : 1;
  const canMove = (d: -1 | 1) => idx + d >= 0 && idx + d < buttons.length;
  const move = (d: -1 | 1) =>
    setButtons(g, (bs) => {
      const out = [...bs];
      const [x] = out.splice(idx, 1);
      out.splice(idx + d, 0, x);
      return out;
    });
  const run = (f: () => void) => () => {
    setMenu(null);
    f();
  };

  return (
    <div ref={panel} className="h-full flex flex-col p-1.5" style={g.look?.btnInset !== undefined ? { padding: bs.inset } : undefined} onContextMenu={(e) => openMenu(e)}>
      {g.title && (
        <div className="min-h-[18px] px-1 -mt-0.5 text-[10px] font-semibold uppercase tracking-wider text-dim truncate" data-gl="title">
          {g.title}
        </div>
      )}
      {buttons.length === 0 ? (
        <button className="flex-1 grid place-items-center rounded-lg border border-dashed border-line text-[11px] text-dim hover:text-fg hover:border-muted" onClick={addButton}>
          <span className="flex items-center gap-1.5">
            <Plus size={13} />
            {t("gadget.btn.empty")}
          </span>
        </button>
      ) : (
        <div
          className="flex-1 grid gap-1.5 min-h-0"
          style={{
            gridTemplateColumns: bs.w === null ? `repeat(${cols}, minmax(0, 1fr))` : `repeat(${cols}, ${bs.w}px)`,
            gridTemplateRows: bs.h === null ? `repeat(${rows}, minmax(0, 1fr))` : `repeat(${rows}, ${bs.h}px)`,
            gridAutoFlow: "row dense",
            ...(g.look?.btnGap !== undefined ? { gap: bs.gap } : {}),
          }}
        >
          {buttons.map((b) => {
            const { on, av, lit } = buttonState(b, ctx);
            const remap = needsRemap(av);
            const label = faceLabel(t, b, on);
            const step = runningStep(b.id);
            const nSteps = pressActions(b, on).length;
            return (
              <PanelButton
                key={b.id}
                b={b}
                ref={(el) => {
                  if (el) refs.current.set(b.id, el);
                  else refs.current.delete(b.id);
                }}
                label={step >= 0 ? t("gadget.btn.seq.running", { n: step + 1, of: nSteps }) : label}
                tip={
                  step >= 0
                    ? t("gadget.btn.seq.clickToStop")
                    : av.ok
                      ? `${label}: ${pressActions(b, on)
                          .map((a) => describe(t, a, ctx))
                          .join(` ${arrow()} `)}${b.key ? ` (${b.key})` : ""}`
                      : `${label}: ${whyText(av)}${remap ? `. ${t("gadget.btn.remap")}` : ""}`
                }
                ok={av.ok || step >= 0}
                remap={remap}
                active={lit}
                pending={pending === b.id}
                holding={holding === b.id}
                progress={step >= 0 ? (step + 1) / nSteps : null}
                layout={layoutFor(b)}
                iconSize={b.size?.icon ?? bs.icon ?? undefined}
                style={{ ...btnCss, ...ownSizeStyle(b.size, g.look, "buttons") }}
                onPress={() => (remap ? setEditing(b.id) : press(b))}
                onHold={(down) => (down ? !remap && startHold(b) : endHold())}
                onMenu={(e) => openMenu(e, b.id)}
              />
            );
          })}
        </div>
      )}

      {sliding && slideOk && (
        <div className="absolute inset-0 z-10 flex items-center gap-1.5 px-2 rounded-xl bg-panel" onContextMenu={(e) => (e.preventDefault(), e.stopPropagation())}>
          <div className="flex-1 min-w-0">
            <SlideToConfirm
              label={t("gadget.btn.slide", { what: faceLabel(t, sliding, buttonOn(sliding)) })}
              releaseLabel={t("gadget.btn.release", { what: faceLabel(t, sliding, buttonOn(sliding)) })}
              tone={pressActions(sliding, buttonOn(sliding)).some((a) => dangerous(a, ctx)) ? "danger" : "primary"}
              onConfirm={() => sendSlide(sliding)}
            />
          </div>
          <button className="btn h-7 w-7 p-0 grid place-items-center shrink-0" title={t("common.cancel")} aria-label={t("common.cancel")} onClick={() => setSlide(null)}>
            <X size={13} />
          </button>
        </div>
      )}

      {menu && (
        <MenuBox at={menu} label={t("gadget.btn.panel")} onClose={() => setMenu(null)} returnFocus={returnFocus}>
          {menuButton && (
            <>
              <Item icon={Pencil} onClick={run(() => setEditing(menuButton.id))}>
                {t("gadget.btn.editButton")}
              </Item>
              <Item icon={Copy} onClick={run(() => setButtons(g, (bs) => [...bs.slice(0, idx + 1), { ...menuButton, id: newButtonId() }, ...bs.slice(idx + 1)], true))}>
                {t("gadget.btn.duplicate")}
              </Item>
              <Item icon={MoveLeft} disabled={!canMove(toLeft)} onClick={run(() => move(toLeft))}>
                {t("gadget.btn.moveLeft")}
              </Item>
              <Item icon={MoveRight} disabled={!canMove(toRight)} onClick={run(() => move(toRight))}>
                {t("gadget.btn.moveRight")}
              </Item>
              <Item icon={Trash2} danger onClick={run(() => setButtons(g, (bs) => bs.filter((x) => x.id !== menuButton.id)))}>
                {t("gadget.btn.removeButton")}
              </Item>
              <Sep />
            </>
          )}
          <Item icon={Plus} onClick={run(addButton)}>
            {t("gadget.btn.addButton")}
          </Item>
          <Item icon={LayoutGrid} onClick={run(() => setSettings(true))}>
            {t("gadget.btn.panelSettings")}
          </Item>
          <Item icon={Palette} onClick={run(frame.appearance)}>
            {t("gadgetLook.open")}
          </Item>
          <MoveItems moves={frame.moves} run={run} />
          <Item icon={g.locked ? LockOpen : Lock} onClick={run(frame.toggleLock)}>
            {g.locked ? t("gadget.unlock") : t("gadget.lock")}
          </Item>
          <Sep />
          <Item icon={Trash2} danger onClick={run(frame.remove)}>
            {t("gadget.btn.removePanel")}
          </Item>
        </MenuBox>
      )}

      {editing && buttons.some((b) => b.id === editing) && (
        <ButtonEditor
          b={buttons.find((b) => b.id === editing)!}
          onChange={(f) => setButtons(g, (bs) => bs.map((x) => (x.id === editing ? f(x) : x)))}
          anchor={() => refs.current.get(editing) ?? panel.current} ctx={ctx} onClose={() => setEditing(null)} />
      )}
      {settings && <PanelSettings g={g} anchor={() => panel.current} onClose={() => setSettings(false)} />}
    </div>
  );
}

/** How a button face is laid out: icon over text, beside it, icon only or text only. */
export type ButtonLayout = "stack" | "row" | "icon" | "text";

export function PanelButton({
  b,
  ref,
  label,
  tip,
  ok,
  remap,
  active,
  pending,
  holding,
  progress,
  layout,
  iconSize,
  style,
  onPress,
  onHold,
  onMenu,
}: {
  b: ActionButton;
  ref: (el: HTMLButtonElement | null) => void;
  label: string;
  tip: string;
  ok: boolean;
  /** Off because it doesn't fit this vehicle: a click opens its editor. */
  remap: boolean;
  active: boolean;
  pending: boolean;
  holding: boolean;
  /** Share of a running sequence's steps sent or under way, or null. */
  progress: number | null;
  layout: ButtonLayout;
  /** Icon size, px; unset = the layout's own. */
  iconSize?: number;
  /** Size overrides from the gadget's Appearance (height, corners, border, --ab-px padding). */
  style?: React.CSSProperties;
  onPress: () => void;
  /** Pointer down (true) or up (false), for hold-to-press. */
  onHold: (down: boolean) => void;
  onMenu: (e: React.MouseEvent) => void;
}) {
  const { t } = useTranslation();
  const Icon = iconOf(b);
  const c = cssColor(b.color, b.action);
  return (
    <button
      ref={ref}
      // aria-disabled, not disabled: a disabled button gets no right-click and no tooltip.
      aria-disabled={!ok && !remap}
      aria-pressed={active}
      title={tip}
      data-active={active}
      data-pending={pending}
      data-off={!ok}
      data-remap={remap}
      data-holding={holding}
      data-running={progress !== null}
      className="ab-btn"
      style={{ ...style, "--c": c, "--hold": `${HOLD_MS}ms` } as React.CSSProperties}
      onClick={() => (ok || remap) && onPress()}
      onPointerDown={(e) => e.button === 0 && ok && onHold(true)}
      onPointerUp={() => onHold(false)}
      onPointerLeave={() => onHold(false)}
      onPointerCancel={() => onHold(false)}
      // Space or Enter on a focused button holds it too (hold-to-press buttons).
      onKeyDown={(e) => (e.key === " " || e.key === "Enter") && !e.repeat && ok && onHold(true)}
      onKeyUp={(e) => (e.key === " " || e.key === "Enter") && onHold(false)}
      onBlur={() => onHold(false)}
      onContextMenu={onMenu}
    >
      <span className="ab-fill" aria-hidden />
      {remap && <span className="ab-remap" aria-hidden />}
      {layout !== "icon" && (b.toggle || b.steps?.length || b.key) && (
        <span className="ab-mark" aria-hidden>
          {b.toggle && <ToggleRight size={9} strokeWidth={2.4} />}
          {!b.toggle && !!b.steps?.length && <ListOrdered size={9} strokeWidth={2.4} />}
          {b.key && (
            <span className="ab-key" data-gl="detail">
              {b.key}
            </span>
          )}
        </span>
      )}
      {progress !== null && (
        <span className="ab-steps" aria-hidden>
          <i style={{ width: `${progress * 100}%` }} />
        </span>
      )}
      <span className={`ab-face ${layout === "stack" ? "flex-col gap-1" : "gap-1.5"}`}>
        {layout !== "text" && <Icon size={iconSize ?? (layout === "stack" ? 17 : 14)} strokeWidth={2.1} className="ab-icon shrink-0" />}
        {layout !== "icon" && <span className="truncate max-w-full leading-tight" data-gl="label">{pending ? t("gadget.btn.confirmClick") : holding ? t("gadget.btn.holding") : label}</span>}
      </span>
    </button>
  );
}

// ------------------------------------------------------------ popovers

/** Right edge reserved for the drawer tab rail (--rail-w), so popovers never slide under it. */
const railWidth = () => parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--rail-w")) || 34;

/** Places a popover under its anchor (or above, or beside), on screen and clear of the rail. Closes on Esc or an outside click. */
function usePopover(anchor: () => Element | null, onClose: () => void) {
  const box = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ x: number; y: number } | null>(null);
  useLayoutEffect(() => {
    const place = () => {
      const a = anchor()?.getBoundingClientRect();
      const p = box.current;
      if (!a || !p) return;
      const w = p.offsetWidth;
      const h = p.offsetHeight;
      const maxX = window.innerWidth - railWidth() - w - 8;
      let x = Math.max(8, Math.min(a.left, maxX));
      let y = a.bottom + 6;
      if (y + h > window.innerHeight - 8) y = a.top - h - 6;
      if (y < 8) {
        y = Math.max(8, Math.min(a.top, window.innerHeight - h - 8));
        x = a.left - w - 6 >= 8 ? a.left - w - 6 : Math.min(a.right + 6, maxX);
      }
      setPos({ x, y });
    };
    place();
    const ro = new ResizeObserver(place);
    if (box.current) ro.observe(box.current);
    window.addEventListener("resize", place);
    return () => {
      ro.disconnect();
      window.removeEventListener("resize", place);
    };
  }, [anchor]);
  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      if (box.current?.contains(e.target as Node)) return;
      closeFromOutside(box.current, onClose);
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && !e.defaultPrevented && onClose();
    // After the click that opened it.
    const id = setTimeout(() => window.addEventListener("mousedown", onDown), 0);
    window.addEventListener("keydown", onKey);
    return () => {
      clearTimeout(id);
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [onClose]);
  return { box, style: placedAt(pos) };
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="grid grid-cols-[78px_minmax(0,1fr)] items-center gap-2">
      <span className="text-dim truncate">{label}</span>
      {children}
    </label>
  );
}

type EditorTab = "action" | "look" | "rules";

/**
 * The editor of one action button (Action, Look and Rules tabs). `onChange`
 * applies a change to the stored button; `children` adds fields of the place
 * the button lives in (the top bar's "Show"), above the summary.
 */
export function ButtonEditor({
  b,
  onChange,
  anchor,
  ctx,
  onClose,
  children,
  where = "buttons",
}: {
  b: ActionButton;
  onChange: (f: (b: ActionButton) => ActionButton) => void;
  /** Where the button sits: its own size fields differ (cells in a panel, px in a row). */
  where?: "buttons" | "flight";
  anchor: () => Element | null;
  ctx: ButtonCtx;
  onClose: () => void;
  children?: React.ReactNode;
}) {
  const { t } = useTranslation();
  const { box, style } = usePopover(anchor, onClose);
  const [tab, setTab] = useState<EditorTab>("action");
  // Any change made with a vehicle on the link sets the button up for that vehicle.
  const set = (p: Partial<ActionButton>) => onChange((x) => bindTo(dropEmpty({ ...x, ...p })));
  const setAction = (a: ButtonAction) => set({ action: a });
  const done = () => {
    set({});
    onClose();
  };
  const a = b.action;
  const here = kindKey(ctx.profile);
  const st = useApp.getState();
  const on = buttonOn(b, st);
  // Shown as it will be once remapped here.
  const av = buttonAvailability({ ...b, for: isSpecific(b) ? (here ?? b.for) : undefined }, ctx, st.t, on);
  const movedFrom = isSpecific(b) && here && b.for && b.for !== here ? b.for : null;
  const Icon = iconOf(b);
  const nRules = (b.litWhen ? 1 : 0) + (b.offWhen?.length ?? 0);

  return createPortal(
    <div
      ref={box}
      role="dialog"
      aria-label={t("gadget.btn.editButton")}
      className="fixed z-[2200] w-[320px] max-h-[calc(100vh-16px)] overflow-y-auto panel p-3 grid grid-cols-[minmax(0,1fr)] gap-2.5 text-xs shadow-[0_16px_40px_rgba(0,0,0,.5)]"
      style={style}
      onPointerDown={(e) => e.stopPropagation()}
      onContextMenu={(e) => (e.preventDefault(), e.stopPropagation())}
    >
      {/* Preview and label */}
      <div className="flex items-center gap-2.5">
        <span className="ab-btn w-[64px] h-[46px] pointer-events-none shrink-0" data-active={av.ok && isLit(b, ctx.profile, st.t, lastPress(b.id))} style={{ "--c": cssColor(b.color, a) } as React.CSSProperties}>
          <span className="ab-face flex-col gap-0.5">
            <Icon size={16} strokeWidth={2.1} className="ab-icon" />
            <span className="truncate max-w-full text-[10px]">{faceLabel(t, b, on)}</span>
          </span>
        </span>
        <input
          className="input h-7 flex-1 min-w-0"
          aria-label={t("gadget.btn.label")}
          placeholder={buttonLabel(t, { ...b, label: undefined })}
          value={b.label ?? ""}
          maxLength={40}
          autoFocus
          onChange={(e) => set({ label: e.target.value || undefined })}
        />
      </div>

      <div className="seg w-full" role="tablist">
        {(["action", "look", "rules"] as const).map((k) => (
          <button key={k} role="tab" aria-selected={tab === k} className="flex-1" data-on={tab === k} onClick={() => setTab(k)}>
            {t(`gadget.btn.tab.${k}`)}
            {k === "rules" && nRules > 0 ? ` · ${nRules}` : ""}
          </button>
        ))}
      </div>

      {tab === "action" && <ActionTab b={b} ctx={ctx} set={set} setAction={setAction} />}
      {tab === "look" && <LookTab b={b} set={set} where={where} />}
      {tab === "rules" && <RulesTab b={b} ctx={ctx} set={set} />}
      {children}

      <div className={`flex items-start gap-1.5 rounded-md px-2 py-1.5 ${av.ok ? "bg-ok/10" : "bg-warn/10"}`}>
        {av.ok ? <Check size={13} className="text-ok mt-px shrink-0" /> : <TriangleAlert size={13} className="text-warn mt-px shrink-0" />}
        <span className="leading-snug">
          <span className="text-dim">{t("gadget.btn.onVehicle")}: </span>
          {av.ok
            ? pressActions(b, on)
                .map((x) => describe(t, x, ctx))
                .join(` ${arrow()} `)
            : whyText(av)}
        </span>
      </div>

      {movedFrom && <p className="-mt-1 text-[10.5px] text-warn leading-snug">{t("gadget.btn.remapHint", { was: kindName(movedFrom), now: kindName(here!) })}</p>}

      <button className="btn btn-primary h-7" onClick={done}>
        {t("gadget.btn.done")}
      </button>
    </div>,
    document.body,
  );
}

/** Drops empty optional parts, so a stored button carries only what it uses. */
function dropEmpty(b: ActionButton): ActionButton {
  const out = { ...b };
  if (!out.steps?.length) delete out.steps;
  if (!out.offWhen?.length) delete out.offWhen;
  if (!out.toggle) delete out.toggle;
  if (!out.litWhen) delete out.litWhen;
  if (!out.key) delete out.key;
  if (!out.size) delete out.size;
  return out;
}

/** A sensible other half for a toggle or a sequence's next step: the servo's other end, the relay off, arm and disarm... */
export function oppositeOf(a: ButtonAction, holdMode?: string): ButtonAction {
  switch (a.type) {
    case "servo":
      return { ...a, pwm: a.pwm > 1500 ? 1100 : 1900 };
    case "relay":
      return { ...a, state: a.state === "on" ? "off" : "on" };
    case "aux":
      return { ...a, position: a.position === 2 ? 0 : 2 };
    case "arm":
      return { type: "disarm" };
    case "disarm":
      return { type: "arm" };
    case "mode":
    case "rtl":
    case "land":
    case "mission":
    case "takeoff":
      return holdMode ? { type: "hold" } : { type: "mode", mode: "LOITER" };
    default:
      return a;
  }
}

type Press = "once" | "toggle" | "steps";

function ActionTab({ b, ctx, set, setAction }: { b: ActionButton; ctx: ButtonCtx; set: (p: Partial<ActionButton>) => void; setAction: (a: ButtonAction) => void }) {
  const { t } = useTranslation();
  const pressKind: Press = b.toggle ? "toggle" : b.steps?.length ? "steps" : "once";
  const holdMode = ctx.profile?.commands.hold ?? undefined;
  const setPress = (k: Press) => {
    if (k === pressKind) return;
    const other = oppositeOf(b.action, holdMode);
    if (k === "once") set({ toggle: undefined, steps: undefined });
    else if (k === "toggle") set({ steps: undefined, toggle: { action: other } });
    else set({ toggle: undefined, steps: [{ action: other, wait: 2 }] });
  };
  const steps = b.steps ?? [];
  const setStep = (i: number, p: Partial<(typeof steps)[number]>) => set({ steps: steps.map((x, j) => (j === i ? { ...x, ...p } : x)) });
  const floor = buttonFloor(b);
  // Strongest of what the press needs now (armed raises outputs and modes).
  const now = pressActions(b, buttonOn(b)).reduce<Confirm>((m, x) => (confirmAtLeast(m, minConfirm(x, ctx)) ? m : minConfirm(x, ctx)), "none");
  const chosen = b.confirm ?? "none";

  return (
    <>
      <ActionPicker a={b.action} ctx={ctx} onChange={setAction} />

      <Field label={t("gadget.btn.press")}>
        <span className="seg w-full">
          {(["once", "toggle", "steps"] as const).map((k) => (
            <button key={k} className="flex-1" data-on={pressKind === k} title={t(`gadget.btn.pressHelp.${k}`)} onClick={() => setPress(k)}>
              {t(`gadget.btn.pressOpt.${k}`)}
            </button>
          ))}
        </span>
      </Field>

      {b.toggle && (
        <div className="grid gap-2 rounded-md border border-line p-2">
          <div className="flex items-center gap-1.5 text-dim">
            <ToggleRight size={12} />
            {t("gadget.btn.toggleThen")}
          </div>
          <Field label={t("gadget.btn.label")}>
            <input
              className="input h-7"
              placeholder={actionLabel(t, b.toggle.action)}
              value={b.toggle.label ?? ""}
              maxLength={40}
              onChange={(e) => set({ toggle: { ...b.toggle!, label: e.target.value || undefined } })}
            />
          </Field>
          <ActionPicker a={b.toggle.action} ctx={ctx} onChange={(x) => set({ toggle: { ...b.toggle!, action: x } })} />
          <p className="text-[10.5px] text-dim leading-snug">{t(feedbackOf(b.action) ? "gadget.btn.toggleFollows" : "gadget.btn.toggleRemembers")}</p>
        </div>
      )}

      {!b.toggle &&
        steps.map((stp, i) => (
          <div key={i} className="grid gap-2 rounded-md border border-line p-2">
            <div className="flex items-center gap-1.5 text-dim">
              <Hourglass size={12} />
              <span>{t("gadget.btn.seq.step", { n: i + 2 })}</span>
              <span className="ms-auto flex items-center gap-1">
                {t("gadget.btn.seq.after")}
                <input
                  key={stp.wait}
                  className="input h-6 num w-14"
                  type="number"
                  min={0}
                  max={MAX_WAIT}
                  step={0.5}
                  aria-label={t("gadget.btn.seq.wait")}
                  defaultValue={stp.wait}
                  onBlur={(e) => {
                    const v = Number(e.target.value);
                    if (v >= 0 && v <= MAX_WAIT) setStep(i, { wait: Math.round(v * 10) / 10 });
                  }}
                />
                {t("gadget.btn.seq.s")}
              </span>
              <button className="h-6 w-6 grid place-items-center rounded hover:bg-raised" title={t("gadget.btn.seq.remove")} aria-label={t("gadget.btn.seq.remove")} onClick={() => set({ steps: steps.filter((_, j) => j !== i) })}>
                <X size={12} />
              </button>
            </div>
            <ActionPicker a={stp.action} ctx={ctx} onChange={(x) => setStep(i, { action: x })} />
          </div>
        ))}
      {pressKind === "steps" && steps.length < MAX_STEPS && (
        <button className="btn h-7 flex items-center justify-center gap-1.5" onClick={() => set({ steps: [...steps, { action: oppositeOf(steps[steps.length - 1]?.action ?? b.action, holdMode), wait: 2 }] })}>
          <Plus size={12} />
          {t("gadget.btn.seq.add")}
        </button>
      )}

      <div>
        <div className="text-dim mb-1">{t("gadget.btn.confirm")}</div>
        <div className="seg w-full">
          {CONFIRMS.map((c) => {
            const below = !confirmAtLeast(c, floor);
            return (
              <button
                key={c}
                className="flex-1 disabled:opacity-35 disabled:hover:bg-transparent"
                data-on={chosen === c || (below && c === floor)}
                disabled={below}
                title={below ? t("gadget.btn.confirmFloor", { min: t(`gadget.btn.confirmOpt.${floor}`) }) : t(`gadget.btn.confirmHelp.${c}`)}
                onClick={() => set({ confirm: c === "none" ? undefined : c })}
              >
                {t(`gadget.btn.confirmOpt.${c}`)}
              </button>
            );
          })}
        </div>
        {floor !== "none" && <p className="mt-1 text-[10.5px] text-dim">{t("gadget.btn.confirmFloor", { min: t(`gadget.btn.confirmOpt.${floor}`) })}</p>}
        {floor !== "slide" && !confirmAtLeast(chosen, now) && <p className="mt-0.5 text-[10.5px] text-warn">{t("gadget.btn.armedRaises")}</p>}
      </div>

      <Field label={t("gadget.btn.key")}>
        <KeyInput b={b} onChange={(key) => set({ key })} />
      </Field>
    </>
  );
}

/** Whether the vehicle reports this action's effect (so a toggle can follow it). */
function feedbackOf(a: ButtonAction): boolean {
  return ["servo", "arm", "disarm", "mode", "rtl", "hold", "mission", "land"].includes(a.type) || (a.type === "relay" && a.state !== "toggle");
}

/** The action menu and its parameters. */
function ActionPicker({ a, ctx, onChange }: { a: ButtonAction; ctx: ButtonCtx; onChange: (a: ButtonAction) => void }) {
  const { t } = useTranslation();
  const takeoffAlt = useTakeoffHeight();
  return (
    <>
      <Field label={t("gadget.btn.action")}>
        <select className="input h-7" value={a.type} onChange={(e) => onChange(newAction(e.target.value as ActionType, takeoffAlt))}>
          {ACTION_GROUPS.map((grp) => (
            <optgroup key={grp.key} label={t(`gadget.btn.group.${grp.key}`)}>
              {grp.types.map((ty) => (
                <option key={ty} value={ty}>
                  {t(`gadget.btn.act.${ty}`)}
                </option>
              ))}
            </optgroup>
          ))}
        </select>
      </Field>
      <ActionParams a={a} ctx={ctx} onChange={onChange} />
    </>
  );
}

/** Press a key to bind it; Backspace or × clears. Keys the app already uses are refused. */
function KeyInput({ b, onChange }: { b: ActionButton; onChange: (key: string | undefined) => void }) {
  const { t } = useTranslation();
  const [listening, setListening] = useState(false);
  const [refused, setRefused] = useState<string | null>(null);
  // Other buttons on any panel or in Flight controls with the same key: both would fire.
  const layouts = useFlightBar((p) => p.layouts);
  const clash = useApp((s) =>
    alsoOnKey(b, s.settings.gadgets, layouts, groupOf(s.profile))
      .map((x) => buttonLabel(t, x))
      .join(", "),
  );
  return (
    <span className="grid gap-1">
      <span className="flex items-center gap-1.5">
        <button
          className={`input h-7 flex-1 min-w-0 flex items-center gap-1.5 text-start ${listening ? "border-primary" : ""}`}
          onClick={() => (setListening(true), setRefused(null))}
          onBlur={() => setListening(false)}
          onKeyDown={(e) => {
            if (!listening) return;
            e.preventDefault();
            e.stopPropagation();
            if (e.key === "Escape") return setListening(false);
            if (e.key === "Backspace" || e.key === "Delete") {
              onChange(undefined);
              return setListening(false);
            }
            if (["Shift", "Control", "Alt", "Meta"].includes(e.key)) return;
            const k = keyName(e);
            if (!k) return setRefused(t("gadget.btn.keyBad"));
            if (reservedKey(k)) return setRefused(t("gadget.btn.keyTaken", { key: k }));
            onChange(k);
            setListening(false);
          }}
        >
          <Keyboard size={12} className="text-dim shrink-0" />
          {listening ? <span className="text-primary">{t("gadget.btn.keyListen")}</span> : b.key ? <span className="kbd">{b.key}</span> : <span className="text-dim">{t("gadget.btn.keyNone")}</span>}
        </button>
        {b.key && (
          <button className="h-7 w-7 grid place-items-center rounded hover:bg-raised" title={t("gadget.btn.keyClear")} aria-label={t("gadget.btn.keyClear")} onClick={() => onChange(undefined)}>
            <X size={12} />
          </button>
        )}
      </span>
      {refused && <span className="text-[10.5px] text-warn">{refused}</span>}
      {clash && <span className="text-[10.5px] text-warn">{t("gadget.btn.keyClash", { names: clash })}</span>}
    </span>
  );
}

function LookTab({ b, set, where }: { b: ActionButton; set: (p: Partial<ActionButton>) => void; where: "buttons" | "flight" }) {
  const { t } = useTranslation();
  const a = b.action;
  const custom = b.color && !(b.color in COLORS) ? b.color : null;
  return (
    <>
      <div>
        <div className="text-dim mb-1">{t("gadget.btn.icon")}</div>
        <div className="grid grid-cols-8 gap-1">
          {ICONS.map((name) => {
            const I = ICON[name];
            const on = (isIcon(b.icon) ? b.icon : DEFAULT_ICON[a.type]) === name;
            return (
              <button
                key={name}
                aria-label={name}
                aria-pressed={on}
                className={`h-7 grid place-items-center rounded-md border ${on ? "border-primary bg-primary/15 text-fg" : "border-transparent text-muted hover:bg-raised hover:text-fg"}`}
                onClick={() => set({ icon: name === DEFAULT_ICON[a.type] ? undefined : name })}
              >
                <I size={14} />
              </button>
            );
          })}
        </div>
      </div>

      <div>
        <div className="text-dim mb-1">{t("gadget.btn.color")}</div>
        <div className="flex items-center gap-1.5">
          {Object.entries(COLORS).map(([k, v]) => {
            const on = (b.color ?? "") === k || (!b.color && cssColor(undefined, a) === v);
            return (
              <button
                key={k}
                aria-label={k}
                aria-pressed={on}
                className={`w-[22px] h-[22px] rounded-full border-2 ${on ? "border-fg" : "border-transparent"}`}
                style={{ background: v }}
                onClick={() => set({ color: k })}
              />
            );
          })}
          <label
            title={t("gadget.btn.customColor")}
            className={`relative w-[22px] h-[22px] rounded-full border-2 cursor-pointer overflow-hidden ${custom ? "border-fg" : "border-transparent"}`}
            style={{ background: custom ?? "conic-gradient(#f43, #fc3, #3c6, #39f, #a6f, #f43)" }}
          >
            <input type="color" className="absolute inset-0 opacity-0 cursor-pointer" value={custom ?? "#ff8a00"} onChange={(e) => set({ color: e.target.value })} aria-label={t("gadget.btn.customColor")} />
          </label>
        </div>
      </div>

      <ButtonSizeFields size={b.size} onChange={(size) => set({ size })} where={where} />
    </>
  );
}

/** What lights the button on its own, in words. */
function autoLitText(t: TFunction, b: ActionButton): string {
  const a = b.action;
  switch (a.type) {
    case "servo":
      return t("gadget.btn.lit.servo", { n: a.channel, pwm: a.pwm, tol: SERVO_TOLERANCE });
    case "relay":
      return a.state === "off" ? t("gadget.btn.lit.none") : t("gadget.btn.lit.relay", { n: a.instance + 1 });
    case "arm":
      return t("gadget.btn.lit.armed");
    case "mode":
    case "rtl":
    case "hold":
    case "mission":
    case "land":
      return t("gadget.btn.lit.mode");
    default:
      return t("gadget.btn.lit.none");
  }
}

function RulesTab({ b, ctx, set }: { b: ActionButton; ctx: ButtonCtx; set: (p: Partial<ActionButton>) => void }) {
  const { t } = useTranslation();
  const rules = b.offWhen ?? [];
  const firstMode = ctx.profile?.modes[0]?.name;
  return (
    <>
      <div className="grid gap-1.5">
        <div className="flex items-center gap-2">
          <span className="text-dim flex-1">{t(b.toggle ? "gadget.btn.litWhenToggle" : "gadget.btn.litWhen")}</span>
          <span className="seg">
            <button data-on={!b.litWhen} onClick={() => set({ litWhen: undefined })}>
              {t("gadget.btn.auto")}
            </button>
            <button data-on={!!b.litWhen} onClick={() => !b.litWhen && set({ litWhen: defaultLit(b) })}>
              {t("gadget.btn.rule.custom")}
            </button>
          </span>
        </div>
        {b.litWhen ? <RuleRow c={b.litWhen} modes={ctx.profile?.modes.map((m) => m.name) ?? []} onChange={(c) => set({ litWhen: c })} /> : <p className="text-[10.5px] text-dim leading-snug">{autoLitText(t, b)}</p>}
      </div>

      <div className="grid gap-1.5">
        <div className="text-dim">{t("gadget.btn.offWhen")}</div>
        {rules.map((c, i) => (
          <RuleRow
            key={i}
            c={c}
            modes={ctx.profile?.modes.map((m) => m.name) ?? []}
            onChange={(x) => set({ offWhen: rules.map((r, j) => (j === i ? x : r)) })}
            onRemove={() => set({ offWhen: rules.filter((_, j) => j !== i) })}
          />
        ))}
        {rules.length < MAX_RULES && (
          <button className="btn h-7 flex items-center justify-center gap-1.5" onClick={() => set({ offWhen: [...rules, newCond(rules.length ? "field" : "armed", firstMode)] })}>
            <Plus size={12} />
            {t("gadget.btn.rule.add")}
          </button>
        )}
        <p className="text-[10.5px] text-dim leading-snug">{t("gadget.btn.offHelp")}</p>
      </div>
    </>
  );
}

/** A custom "lit when" to start from: the button's own output at its value. */
function defaultLit(b: ActionButton): Cond {
  const a = b.action;
  // Holds at the button's own PWM: above the middle for a high end, below it for a low one.
  if (a.type === "servo") return a.pwm > 1500 ? { v: `servo:${a.channel}`, op: "gt", x: Math.max(1500, a.pwm - 100) } : { v: `servo:${a.channel}`, op: "lt", x: Math.min(1500, a.pwm + 100) };
  if (a.type === "relay") return { v: `relay:${a.instance + 1}`, op: "eq", x: 1 };
  return { v: "armed", op: "eq", x: 1 };
}

function RuleRow({ c, modes, onChange, onRemove }: { c: Cond; modes: string[]; onChange: (c: Cond) => void; onRemove?: () => void }) {
  const { t } = useTranslation();
  const kind = sourceKind(c.v);
  const n = kind === "servo" || kind === "rc" || kind === "relay" ? sourceIndex(c.v) : 0;
  const count = kind === "rc" ? 18 : 16;
  const ops = opsFor(c.v);
  return (
    <div className="grid gap-1.5 rounded-md border border-line p-1.5" title={condText(c)}>
      <div className="flex items-center gap-1.5">
        <select className="input h-7 flex-1 min-w-0" aria-label={t("gadget.btn.rule.value")} value={kind} onChange={(e) => onChange(newCond(e.target.value as SourceKind, modes[0]))}>
          {SOURCE_KINDS.map((k) => (
            <option key={k} value={k}>
              {t(`gadget.btn.rule.src.${k}`)}
            </option>
          ))}
        </select>
        {n > 0 && (
          <select className="input h-7 w-16" aria-label={t("gadget.btn.rule.number")} value={n} onChange={(e) => onChange({ ...c, v: `${kind}:${e.target.value}` })}>
            {Array.from({ length: count }, (_, i) => i + 1).map((i) => (
              <option key={i} value={i}>
                {i}
              </option>
            ))}
          </select>
        )}
        {kind === "field" && <FieldPicker className="h-7 flex-1 min-w-0" value={c.v} onChange={(k, sample) => onChange({ v: k, op: c.op, x: fromSample(k, Math.round(sample * 10) / 10) })} />}
        {onRemove && (
          <button className="h-7 w-7 shrink-0 grid place-items-center rounded hover:bg-raised" title={t("gadget.btn.rule.remove")} aria-label={t("gadget.btn.rule.remove")} onClick={onRemove}>
            <X size={12} />
          </button>
        )}
      </div>
      <div className="flex items-center gap-1.5">
        {kind === "armed" || kind === "relay" ? (
          <span className="seg">
            {[1, 0].map((x) => (
              <button key={x} data-on={(c.op === "eq") === (c.x === x)} onClick={() => onChange({ ...c, op: "eq", x })}>
                {t(kind === "armed" ? (x ? "gadget.btn.rule.isArmed" : "gadget.btn.rule.isNotArmed") : x ? "gadget.btn.on" : "gadget.btn.off")}
              </button>
            ))}
          </span>
        ) : (
          <>
            <select className="input h-7 w-[72px]" aria-label={t("gadget.btn.rule.op")} value={c.op} onChange={(e) => onChange({ ...c, op: e.target.value as Cond["op"] })}>
              {ops.map((o) => (
                <option key={o} value={o}>
                  {kind === "mode" ? t(`gadget.btn.rule.${o === "eq" ? "is" : "isNot"}`) : OP_SIGN[o]}
                </option>
              ))}
            </select>
            {kind === "mode" ? (
              <select className="input h-7 flex-1 min-w-0" aria-label={t("gadget.btn.mode")} value={String(c.x)} onChange={(e) => onChange({ ...c, x: e.target.value })}>
                {!modes.includes(String(c.x)) && <option value={String(c.x)}>{String(c.x)}</option>}
                {modes.map((m) => (
                  <option key={m} value={m}>
                    {modeLabelOf(m)}
                  </option>
                ))}
              </select>
            ) : (
              <>
                <input
                  key={`${c.v}:${c.x}`}
                  className="input h-7 num w-20"
                  type="number"
                  aria-label={t("gadget.btn.rule.than")}
                  // Shown and typed in the user's units; kept in the value's own (SI) units.
                  defaultValue={kind === "field" ? +toShown(c.v, Number(c.x)).toFixed(2) : Number(c.x)}
                  onBlur={(e) => {
                    const v = Number(e.target.value);
                    if (e.target.value !== "" && Number.isFinite(v)) onChange({ ...c, x: kind === "field" ? fromShown(c.v, v) : v });
                  }}
                  onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
                />
                <span className="text-dim truncate">{kind === "servo" || kind === "rc" ? "µs" : shownUnit(c.v)}</span>
              </>
            )}
          </>
        )}
      </div>
    </div>
  );
}

/** The name this panel is kept under in the + Gadget menu; renaming it here renames the template. */
function TemplateName({ id }: { id: string | undefined }) {
  const { t } = useTranslation();
  const name = useApp((s) => s.settings.panelTemplates.find((x) => x.id === id)?.name ?? "");
  return (
    <input
      key={name}
      className="input h-7"
      defaultValue={name}
      maxLength={60}
      disabled={!id}
      title={t("gadget.btn.tpl.nameHelp")}
      onBlur={(e) => id && e.target.value.trim() && renameTemplate(id, e.target.value)}
      onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
    />
  );
}

/** Vehicle-specific buttons take the kind of the vehicle on the link; the rest carry none. */
export function bindTo(b: ActionButton): ActionButton {
  if (!isSpecific(b)) {
    const { for: _f, ...rest } = b;
    return rest;
  }
  const here = kindKey(useApp.getState().profile);
  return here ? { ...b, for: here } : b;
}

function ActionParams({ a, ctx, onChange }: { a: ButtonAction; ctx: ButtonCtx; onChange: (a: ButtonAction) => void }) {
  const { t } = useTranslation();
  // Heights and speeds are typed in the user's units: re-render (and remount the boxes) when they change.
  useUnits((u) => `${u.alt} ${u.speed}`);
  const p = ctx.profile;
  switch (a.type) {
    case "takeoff":
      return (
        <Field label={t("gadget.btn.alt", { unit: unitOf("alt") })}>
          {/* Shown and typed in the user's height unit; kept in metres (1 to 1000 m). */}
          <input
            key={unitOf("alt")}
            className="input h-7 num w-24"
            type="number"
            min={+toDisplay("alt", 1).toFixed(1)}
            max={+toDisplay("alt", 1000).toFixed(1)}
            defaultValue={+toDisplay("alt", a.alt).toFixed(1)}
            onBlur={(e) => {
              const v = fromDisplay("alt", Number(e.target.value));
              if (v >= 0.99 && v <= 1000.01) onChange({ ...a, alt: +Math.min(1000, Math.max(1, v)).toFixed(2) });
              else e.target.value = String(+toDisplay("alt", a.alt).toFixed(1));
            }}
          />
        </Field>
      );
    case "speed":
      return (
        <Field label={t("gadget.btn.speed", { unit: unitOf("speed") })}>
          <input
            key={unitOf("speed")}
            className="input h-7 num w-24"
            type="number"
            min={0.1}
            step={0.5}
            defaultValue={+toDisplay("speed", a.speed).toFixed(1)}
            onBlur={(e) => {
              const v = fromDisplay("speed", Number(e.target.value));
              if (validSpeed(v)) onChange({ ...a, speed: +v.toFixed(3) });
              else e.target.value = String(+toDisplay("speed", a.speed).toFixed(1));
            }}
            title={t("speed.bad", { max: fmtUnit("speed", MAX_SPEED, 0) })}
          />
        </Field>
      );
    case "mode": {
      // The vehicle's own modes; a mode it doesn't have stays listed (and the button off).
      const names = p?.modes.map((m) => m.name) ?? [];
      if (!names.length)
        return (
          <Field label={t("gadget.btn.mode")}>
            <input
              className="input h-7 uppercase"
              defaultValue={a.mode}
              onBlur={(e) => {
                const v = e.target.value.trim().toUpperCase();
                if (/^[A-Z0-9_]{1,24}$/.test(v)) onChange({ ...a, mode: v });
              }}
            />
          </Field>
        );
      return (
        <Field label={t("gadget.btn.mode")}>
          <select className="input h-7" value={a.mode} onChange={(e) => onChange({ ...a, mode: e.target.value })}>
            {!names.includes(a.mode) && <option value={a.mode}>{a.mode} ⚠</option>}
            {names.map((m) => (
              <option key={m} value={m}>
                {modeLabelOf(m)}
              </option>
            ))}
          </select>
        </Field>
      );
    }
    case "servo":
      return (
        <>
          <Field label={t("gadget.btn.channel")}>
            <select className="input h-7" value={a.channel} onChange={(e) => onChange({ ...a, channel: Number(e.target.value) })}>
              {Array.from({ length: SERVO_COUNT }, (_, i) => i + 1).map((ch) => {
                const fn = ctx.servoFn(ch);
                return (
                  <option key={ch} value={ch}>
                    {ch} · {servoFunctionName(fn) ?? "?"}
                    {fn !== undefined && isFlightCritical(fn) ? " ⚠" : ""}
                  </option>
                );
              })}
            </select>
          </Field>
          <Field label={t("gadget.btn.pwm")}>
            <span className="flex items-center gap-1.5">
              <input
                key={a.pwm}
                className="input h-7 num w-16"
                type="number"
                min={PWM_MIN}
                max={PWM_MAX}
                defaultValue={a.pwm}
                onBlur={(e) => {
                  const v = Math.round(Number(e.target.value));
                  if (v >= PWM_MIN && v <= PWM_MAX) onChange({ ...a, pwm: v });
                }}
              />
              <span className="seg">
                {[1100, 1500, 1900].map((v) => (
                  <button key={v} data-on={a.pwm === v} onClick={(e) => (e.preventDefault(), onChange({ ...a, pwm: v }))}>
                    {v}
                  </button>
                ))}
              </span>
            </span>
          </Field>
        </>
      );
    case "relay":
      return (
        <>
          <Field label={t("gadget.btn.relay")}>
            <select className="input h-7" value={a.instance} onChange={(e) => onChange({ ...a, instance: Number(e.target.value) })}>
              {Array.from({ length: RELAY_COUNT }, (_, i) => (
                <option key={i} value={i}>
                  {t("gadget.btn.short.relay", { n: i + 1 })}
                </option>
              ))}
            </select>
          </Field>
          <Field label={t("gadget.btn.state")}>
            <span className="seg w-fit">
              {(["on", "off", "toggle"] as const).map((s) => (
                <button key={s} data-on={a.state === s} onClick={(e) => (e.preventDefault(), onChange({ ...a, state: s }))}>
                  {t(`gadget.btn.${s}`)}
                </button>
              ))}
            </span>
          </Field>
        </>
      );
    case "aux": {
      // Only this vehicle's aux functions when it is known; every name otherwise (the button stays off until it fits).
      const opts = p ? auxOptions(p.kind.firmware, p.kind.class).filter((o) => o.v !== 0) : AUX_FUNCTIONS.filter(([v]) => v !== 0).map(([v, name]) => ({ v, name })).sort((x, y) => x.name.localeCompare(y.name));
      return (
        <>
          <Field label={t("gadget.btn.fn")}>
            <select className="input h-7" value={a.fn} onChange={(e) => onChange({ ...a, fn: Number(e.target.value) })}>
              {!opts.some((o) => o.v === a.fn) && <option value={a.fn}>{a.fn ? `${auxName(a.fn)} ⚠` : "—"}</option>}
              {opts.map((o) => (
                <option key={o.v} value={o.v}>
                  {o.name}
                </option>
              ))}
            </select>
          </Field>
          <Field label={t("gadget.btn.position")}>
            <span className="seg">
              {(["low", "mid", "high"] as const).map((s, i) => (
                <button key={s} data-on={a.position === i} onClick={(e) => (e.preventDefault(), onChange({ ...a, position: i as 0 | 1 | 2 }))}>
                  {t(`gadget.btn.${s}`)}
                </button>
              ))}
            </span>
          </Field>
        </>
      );
    }
    default:
      return null;
  }
}

function PanelSettings({ g, anchor, onClose }: { g: GadgetCfg; anchor: () => Element | null; onClose: () => void }) {
  const { t } = useTranslation();
  const { box, style } = usePopover(anchor, onClose);
  const n = g.buttons?.length ?? 0;
  return createPortal(
    <div ref={box} role="dialog" aria-label={t("gadget.btn.panelSettings")} className="fixed z-[2200] w-[250px] panel p-3 grid grid-cols-[minmax(0,1fr)] gap-2.5 text-xs shadow-[0_16px_40px_rgba(0,0,0,.5)]" style={style} onPointerDown={(e) => e.stopPropagation()}>
      <Field label={t("gadget.btn.title")}>
        <input className="input h-7" placeholder={t("gadget.btn.titlePlaceholder")} value={g.title ?? ""} maxLength={40} autoFocus onChange={(e) => patchGadget(g.id, { title: e.target.value || undefined })} />
      </Field>
      <Field label={t("gadget.btn.tpl.name")}>
        <TemplateName id={g.template} />
      </Field>
      <Field label={t("gadget.btn.columns")}>
<select className="input h-7" value={g.cols ?? 0} onChange={(e) => patchGadget(g.id, { cols: Number(e.target.value) || undefined })}>
          {[0, 1, 2, 3, 4, 5, 6].map((c) => (
            <option key={c} value={c}>
              {c || t("gadget.btn.auto")}
            </option>
          ))}
        </select>
      </Field>
      <button className="btn h-7" disabled={g.locked} onClick={() => patchGadget(g.id, panelSize(n, g.cols, !!g.title))}>
        {t("gadget.btn.fit")}
      </button>
      <button className="btn btn-primary h-7" onClick={onClose}>
        {t("gadget.btn.done")}
      </button>
    </div>,
    document.body,
  );
}
