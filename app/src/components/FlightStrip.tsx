// Flight controls on the Fly view: a short column of buttons under the right
// thumb of a phone for what a pilot needs mid-flight (Pause/Continue, Change altitude, ...).
// They act on the vehicles map commands go to (the selection, or the active
// vehicle) through the fleet job system: what each does on each vehicle comes
// from the core's per-vehicle commands, and anything that moves a vehicle
// opens the per-vehicle preview with its slide first.
//
// To add a control, add an entry to FLIGHT_STRIP: an icon, a label, when it is
// shown or enabled, and either `run` (one click) or `panel` (a popover beside
// the strip, like Change altitude).
import { ArrowUpDown, ArrowUpToLine, CircleDashed, Ellipsis, Fan, Gauge, House, Minus, Package, Pause, Plane as PlaneIcon, PlaneLanding, PlaneTakeoff, Play, Plus, Umbrella, type LucideIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { FleetVehicle } from "../lib/core";
import { openPreview, useFleet } from "../lib/fleet";
import { canLand, surfaces, switchesForward, VTOL_FORWARD, VTOL_HOVER } from "../lib/fleetPlan";
import { mapCommand, mapTargets } from "../lib/mapTools";
import { useBlocker } from "../lib/placement";
import { live, useApp } from "../lib/store";
import { abortLanding, canAbortLanding } from "../lib/abortLanding";
import { LoiterRadiusPanel } from "./LoiterRadiusPanel";
import { loiterTargets } from "../lib/loiterRadius";
import { fmtUnit, fromDisplay, toDisplay, unitOf, useUnits } from "../lib/units";
import { speedLabelKey, speedNow, speedTakesEffect, validSpeed } from "../lib/speed";
import { changeSpeed } from "../lib/speedControl";
import { releaseParachute, parachuteShown, parachuteTarget } from "../lib/parachuteFly";
import { SlideToConfirm } from "./SlideToConfirm";
import { deliveryShown } from "../lib/deliveryFly";
import { DeliveryFlyPanel } from "./DeliveryFly";
import { modeLabelOf } from "../lib/modeLabel";

/** What a control sees: the vehicles it would command (never empty). */
export interface StripCtx {
  targets: FleetVehicle[];
}

export interface StripItem {
  id: string;
  icon: (c: StripCtx) => LucideIcon;
  /** i18n key of the short label under the icon. */
  label: (c: StripCtx) => string;
  /** i18n key of the tooltip. */
  help: (c: StripCtx) => string;
  /** Hidden when false (default: shown). */
  shown?: (c: StripCtx) => boolean;
  /** Greyed out when false (default: some target is armed). */
  enabled?: (c: StripCtx) => boolean;
  /** Highlighted (a paused vehicle's Continue). */
  on?: (c: StripCtx) => boolean;
  run?: (c: StripCtx) => void;
  /** Asked first on the strip (phones), which has no hold or slide of its own: a popover whose confirm calls `run`. */
  confirmPanel?: (p: { ctx: StripCtx; close: () => void }) => React.ReactNode;
  panel?: (p: { ctx: StripCtx; close: () => void }) => React.ReactNode;
}

const anyArmed = (c: StripCtx) => c.targets.some((v) => v.armed);
const toForward = (c: StripCtx) => switchesForward(c.targets);
const ids = (c: StripCtx) => c.targets.map((v) => v.sysid);

export const FLIGHT_STRIP: StripItem[] = [
  {
    // Pause never needs a slide (it only stops), so it goes at once.
    id: "pause",
    icon: () => Pause,
    label: () => "flightStrip.pause",
    help: () => "flightStrip.pauseHelp",
    shown: (c) => c.targets.some((v) => v.commands.hold),
    enabled: (c) => c.targets.some((v) => v.armed && !v.paused),
    run: () => mapCommand("pause", {}),
  },
  {
    // Shown while any target is paused, even if others in the selection are
    // not (they are skipped). Continue flies on, so it gets the preview and
    // its slide.
    id: "continue",
    icon: () => Play,
    label: () => "flightStrip.continue",
    help: () => "flightStrip.continueHelp",
    shown: (c) => c.targets.some((v) => v.paused),
    on: () => true,
    run: (c) => openPreview("continue", ids(c), {}, "strip"),
  },
  {
    // Go-around: only while the active vehicle flies a mission landing item
    // (lib/abortLanding.ts); it makes the vehicle safer, so no slide.
    id: "abortLanding",
    icon: () => PlaneTakeoff,
    label: () => "actions.abortLanding",
    help: () => "actions.abortLandingTip",
    shown: () => canAbortLanding(useApp.getState().profile?.commands, live.t),
    enabled: () => true,
    on: () => true,
    run: () => void abortLanding(),
  },
  {
    id: "alt",
    icon: () => ArrowUpDown,
    label: () => "flightStrip.alt",
    help: () => "flightStrip.altHelp",
    shown: (c) => c.targets.some((v) => v.commands.change_alt),
    enabled: (c) => c.targets.some((v) => v.armed && v.airborne && v.commands.change_alt),
    panel: (p) => <AltPanel {...p} />,
  },
  {
    // Airspeed or ground speed, as the core says for each vehicle; the guard
    // in changeSpeed() asks before a big jump up.
    id: "speed",
    icon: () => Gauge,
    label: () => "flightStrip.speed",
    help: (c) => (c.targets.every((v) => v.commands.speed === "air") ? "flightStrip.speedHelpAir" : "flightStrip.speedHelp"),
    shown: (c) => c.targets.some((v) => v.commands.speed),
    enabled: (c) => c.targets.some((v) => v.armed && v.commands.speed),
    panel: (p) => <SpeedPanel {...p} />,
  },
  {
    // PX4 VTOLs: to forward flight while hovering, back to hover else. It
    // moves the vehicle, so it gets the preview and its slide.
    id: "vtolTransition",
    icon: (c) => (toForward(c) ? PlaneIcon : Fan),
    label: (c) => (toForward(c) ? "flightStrip.vtolForward" : "flightStrip.vtolHover"),
    help: (c) => (toForward(c) ? "fleet.action.vtolForward" : "fleet.action.vtolHover"),
    shown: (c) => c.targets.some((v) => v.commands.vtol_transition),
    enabled: (c) => c.targets.some((v) => v.airborne && (v.vtol_state === VTOL_HOVER || v.vtol_state === VTOL_FORWARD)),
    run: (c) => openPreview("vtolTransition", ids(c), { forward: toForward(c) }, "strip"),
  },
  {
    // Planes (and VTOL flying as planes): the circle radius of Loiter,
    // Guided, Return and mission loiters. Can be set before takeoff too.
    id: "loiter",
    icon: () => CircleDashed,
    label: () => "flightStrip.loiter",
    help: () => "flightStrip.loiterHelp",
    shown: (c) => loiterTargets(c.targets).length > 0,
    enabled: () => true,
    panel: (p) => <LoiterRadiusPanel targets={p.ctx.targets} close={p.close} />,
  },
  {
    // The active vehicle's parachute (ArduPilot CHUTE_*), only while it is
    // armed with the parachute on and an output set. No undo, so the gadget
    // always asks for a hold or a slide first (lib/flightBar.ts), and the
    // strip for a slide. The release goes to the vehicle confirmed for.
    id: "parachute",
    icon: () => Umbrella,
    label: () => "hardware.chute.fly.button",
    help: () => "hardware.chute.fly.help",
    shown: (c) => parachuteShown(c.targets),
    enabled: (c) => parachuteShown(c.targets),
    run: (c) => void releaseParachute(parachuteTarget(c.targets)),
    confirmPanel: (p) => <ParachuteSlide {...p} />,
  },
  {
    // Gripper and winch of the active vehicle (ArduPilot GRIP_*, ArduCopter
    // WINCH_*), armed or not (a package is loaded on the ground). The release
    // inside asks for a hold; Abort drop stops the mission and winds in.
    id: "delivery",
    icon: () => Package,
    label: () => "delivery.fly.button",
    help: () => "delivery.fly.help",
    shown: (c) => deliveryShown(c.targets),
    enabled: () => true,
    panel: (p) => <DeliveryFlyPanel {...p} />,
  },
];

/** Return and Land: what a pilot reaches for first, so they are on the strip itself. Both open the preview with its slide. */
const HOME_KEYS = [
  { kind: "rtl", icon: House, can: (v: FleetVehicle) => v.commands.rtl },
  { kind: "land", icon: PlaneLanding, can: canLand },
] as const;

/** Controls that stay on the strip while they apply: they stop something, or make it safer. The rest is behind More. */
const PRIMARY = ["pause", "continue", "abortLanding", "parachute"];

/**
 * The flight buttons of a phone, at the right edge under the thumb; rendered
 * once by the Fly view while the vehicle is armed. Pause, Return and Land are
 * always there; the others open beside them.
 */
export function FlightStrip() {
  const { t } = useTranslation();
  const vehicles = useFleet((f) => f.vehicles);
  useFleet((f) => f.selection);
  const sel = mapTargets();
  const ctx: StripCtx = { targets: vehicles.filter((v) => sel.includes(v.sysid)) };
  // "more", or the control whose panel is open.
  const [open, setOpen] = useState<string | null>(null);
  const box = useRef<HTMLDivElement>(null);
  useBlocker("flightStrip", box);
  // Close the popover on Escape or a click elsewhere.
  useEffect(() => {
    if (!open) return;
    const key = (e: KeyboardEvent) => e.key === "Escape" && setOpen(null);
    // Map handles that belong to the open popover (the loiter radius handle) don't close it.
    const down = (e: PointerEvent) => !box.current?.contains(e.target as Node) && !(e.target as Element).closest?.(".mvx-keep-popover") && setOpen(null);
    window.addEventListener("keydown", key);
    window.addEventListener("pointerdown", down);
    return () => {
      window.removeEventListener("keydown", key);
      window.removeEventListener("pointerdown", down);
    };
  }, [open]);
  if (!ctx.targets.length) return null;
  const items = FLIGHT_STRIP.filter((i) => i.shown?.(ctx) ?? true);
  const enabled = (i: StripItem) => i.enabled?.(ctx) ?? anyArmed(ctx);
  // Paused: Continue takes the place of a Pause that would do nothing.
  const primary = items.filter((i) => PRIMARY.includes(i.id) && !(i.id === "pause" && !enabled(i) && items.some((x) => x.id === "continue")));
  const more = items.filter((i) => !PRIMARY.includes(i.id));
  const openItem = items.find((i) => i.id === open && (i.panel || i.confirmPanel));
  const key = (i: StripItem) => {
    const Icon = i.icon(ctx);
    const panel = i.panel || i.confirmPanel;
    return (
      <button
        key={i.id}
        data-strip={i.id}
        className="flight-key"
        data-on={i.on?.(ctx) || undefined}
        disabled={!enabled(i)}
        title={t(i.help(ctx))}
        aria-expanded={panel ? open === i.id : undefined}
        onClick={() => {
          if (panel) return setOpen(open === i.id ? null : i.id);
          setOpen(null);
          i.run?.(ctx);
        }}
      >
        <Icon size={19} strokeWidth={1.9} />
        <span>{t(i.label(ctx))}</span>
      </button>
    );
  };
  // A submarine's Return is Surface.
  const up = surfaces(ctx.targets);
  return (
    <div ref={box} className="absolute end-2.5 bottom-[62px] max-h-[calc(100%-68px)] z-690 flex flex-col" data-flight-strip data-action role="toolbar" aria-label={t("flightStrip.label")}>
      {/* On a low screen the keys share the height, so all of them stay in reach. */}
      <div className="flex flex-col gap-1.5 min-h-0">
        {primary.map(key)}
        {HOME_KEYS.filter((k) => ctx.targets.some(k.can)).map(({ kind, icon: Icon }) => (
          <button key={kind} data-strip={kind} className="flight-key" disabled={!anyArmed(ctx)} title={t(up && kind === "rtl" ? "fleet.impact.surface" : `fleet.action.${kind}Help`)} onClick={() => (setOpen(null), openPreview(kind, ids(ctx), {}, "strip"))}>
            {up && kind === "rtl" ? <ArrowUpToLine size={19} strokeWidth={1.9} /> : <Icon size={19} strokeWidth={1.9} />}
            <span>{t(up && kind === "rtl" ? "sub.mode.SURFACE" : `fleet.action.${kind}Short`)}</span>
          </button>
        ))}
        {more.length > 0 && (
          <button data-strip="more" className="flight-key" title={t("nav.more")} aria-label={t("nav.more")} aria-expanded={!!open} onClick={() => setOpen(open ? null : "more")}>
            <Ellipsis size={22} />
          </button>
        )}
      </div>
      {open === "more" && <div className="absolute end-full bottom-0 me-1.5 flex gap-1.5">{more.map(key)}</div>}
      {openItem && (
        <div className="absolute end-full bottom-0 me-1.5 rounded-xl border border-line bg-panel/95 p-2.5 shadow-[0_4px_14px_rgba(0,0,0,.35)] backdrop-blur-sm">
          {(openItem.panel ?? openItem.confirmPanel)!({ ctx, close: () => setOpen(null) })}
        </div>
      )}
    </div>
  );
}

/** The strip's parachute release: a slide, bound to the vehicle active when it opened. */
function ParachuteSlide({ ctx, close }: { ctx: StripCtx; close: () => void }) {
  const { t } = useTranslation();
  const [sysid] = useState(() => parachuteTarget(ctx.targets));
  const now = parachuteTarget(ctx.targets);
  // Another vehicle became active: this slide was for the first one.
  useEffect(() => {
    if (now !== sysid) close();
  }, [now, sysid, close]);
  return (
    <div className="flex w-[220px] flex-col gap-2 text-[12px]" data-parachute-slide>
      <span className="text-dim">{t("hardware.chute.fly.help")}</span>
      <SlideToConfirm
        label={t("hardware.chute.fly.slide")}
        releaseLabel={t("hardware.chute.fly.release")}
        tone="danger"
        onConfirm={() => {
          close();
          void releaseParachute(sysid);
        }}
      />
    </div>
  );
}

/** Steps of the − / + buttons, in the display unit. */
const STEP = 5;

function AltPanel({ ctx, close }: { ctx: StripCtx; close: () => void }) {
  const { t } = useTranslation();
  useUnits((u) => u.alt);
  const flying = ctx.targets.filter((v) => v.armed && v.airborne && v.commands.change_alt);
  // One vehicle: start from its own altitude; a group: from the highest.
  const now = flying.length ? Math.max(...flying.map((v) => v.alt_rel)) : 0;
  const [val, setVal] = useState(() => Math.round(toDisplay("alt", now)));
  const unit = unitOf("alt");
  const alt = fromDisplay("alt", val);
  const same = flying.length === 1 && Math.abs(alt - flying[0].alt_rel) < 0.5;
  const go = () => {
    close();
    openPreview("changeAlt", ids(ctx), { flyAlt: alt }, "strip");
  };
  return (
    <div className="flex w-[188px] flex-col gap-2 text-[12px]" data-alt-panel>
      <div className="flex items-baseline justify-between">
        <b className="font-semibold">{t("flightStrip.altTitle")}</b>
        <span className="text-[11px] text-dim num">{t("flightStrip.altNow", { alt: fmtUnit("alt", now, 0) })}</span>
      </div>
      <div className="flex items-center gap-1">
        <button className="btn h-7 w-7 p-0" onClick={() => setVal((v) => Math.max(0, v - STEP))} aria-label="-">
          <Minus size={12} />
        </button>
        <input
          className="input h-7 min-w-0 flex-1 num text-end"
          type="number"
          min={0}
          value={val}
          aria-label={t("flightStrip.altInput", { unit })}
          autoFocus
          onFocus={(e) => e.target.select()}
          onChange={(e) => {
            const n = Number(e.target.value);
            if (Number.isFinite(n) && n >= 0) setVal(n);
          }}
          onKeyDown={(e) => e.key === "Enter" && !same && go()}
        />
        <span className="w-6 text-[11px] text-dim">{unit}</span>
        <button className="btn h-7 w-7 p-0" onClick={() => setVal((v) => v + STEP)} aria-label="+">
          <Plus size={12} />
        </button>
      </div>
      <span className="text-[11px] text-dim">{t("flightStrip.altAbove")}</span>
      <button className="btn btn-primary h-7" disabled={same || !flying.length} onClick={go}>
        {same ? t("flightStrip.altSame") : t("flightStrip.altApply", { alt: `${val} ${unit}` })}
      </button>
    </div>
  );
}

/** Steps of the speed − / + buttons per display unit. */
const SPEED_STEP: Record<string, number> = { "m/s": 1, "km/h": 5, mph: 2, kn: 2 };

/** The speed a target flies now of the kind Change speed sets (its own airspeed or ground speed), m/s. */
export const targetSpeed = (v: FleetVehicle) => speedNow(v.commands.speed, v) ?? v.groundspeed;

function SpeedPanel({ ctx, close }: { ctx: StripCtx; close: () => void }) {
  const { t } = useTranslation();
  useUnits((u) => u.speed);
  const armed = ctx.targets.filter((v) => v.armed && v.commands.speed);
  // One vehicle: start from its own speed; a group: from the fastest.
  const now = armed.length ? Math.max(...armed.map(targetSpeed)) : 0;
  const unit = unitOf("speed");
  const step = SPEED_STEP[unit] ?? 1;
  // At least 1 unit, never a whole step: a slow rover must not start faster than it goes.
  const [val, setVal] = useState(() => Math.max(1, Math.round(toDisplay("speed", now))));
  const ms = fromDisplay("speed", val);
  const types = new Set(armed.map((v) => v.commands.speed));
  const title = types.size === 1 ? speedLabelKey([...types][0]) : "speed.title";
  const notNow = armed.filter((v) => !speedTakesEffect(v.commands.speed_modes, v.mode));
  const go = async () => {
    if (!validSpeed(ms)) return;
    if (await changeSpeed(ms, armed.map((v) => v.sysid))) close();
  };
  const nudge = (d: number) =>
    setVal((v) => {
      const next = Math.round((v + d * step) / step) * step;
      // Slower never goes up or to zero.
      return d < 0 ? (next > 0 && next < v ? next : v) : next;
    });
  return (
    <div className="flex w-[188px] flex-col gap-2 text-[12px]" data-speed-panel>
      <div className="flex items-baseline justify-between">
        <b className="font-semibold">{t(title)}</b>
        <span className="text-[11px] text-dim num">{t("speed.now", { speed: fmtUnit("speed", now) })}</span>
      </div>
      <div className="flex items-center gap-1">
        <button className="btn h-7 w-7 p-0" onClick={() => nudge(-1)} aria-label={t("speed.slower")}>
          <Minus size={12} />
        </button>
        <input
          className="input h-7 min-w-0 flex-1 num text-end"
          type="number"
          min={0}
          value={val}
          aria-label={t("flightStrip.speedInput", { unit })}
          autoFocus
          onFocus={(e) => e.target.select()}
          onChange={(e) => {
            const n = Number(e.target.value);
            if (Number.isFinite(n) && n >= 0) setVal(n);
          }}
          onKeyDown={(e) => e.key === "Enter" && void go()}
        />
        <span className="w-8 text-[11px] text-dim">{unit}</span>
        <button className="btn h-7 w-7 p-0" onClick={() => nudge(1)} aria-label={t("speed.faster")}>
          <Plus size={12} />
        </button>
      </div>
      {notNow.length > 0 && (
        <span className="text-[11px] text-warn">{t("speed.modeHint", { mode: modeLabelOf(notNow[0].mode, notNow[0].sysid) })}</span>
      )}
      <button className="btn btn-primary h-7" disabled={!armed.length || !validSpeed(ms)} onClick={() => void go()}>
        {t("flightStrip.speedApply", { speed: `${val} ${unit}` })}
      </button>
    </div>
  );
}
