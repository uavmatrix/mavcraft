// The delivery controls of the Fly view, in the flight controls' Delivery
// popover and in the Package delivery gadget (DeliveryGadget.tsx): the
// gripper's state with Release (press and hold) and Close, the winch's line
// and speed live with Lower (while pressed), Stop and Wind in, the latest
// payload place news, and Abort drop. Everything goes to the vehicle that was
// active when they came up; the popover closes, and the gadget starts afresh,
// if another one becomes active (not while Lower is pressed: that holds the
// vehicle). Close, Lower and Wind in go through the safety guard;
// Stop and Abort drop never wait for a question.
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ArrowDown, ArrowUp, Ban, Hand, Square } from "lucide-react";
import { useApp, useVehicle } from "../lib/store";
import { pv } from "../lib/delivery";
import { abortDrop, deliveryTarget, gripperCmd, hasGripper, hasWinch, outputAction, outputAsks, winchCmd, winchNow } from "../lib/deliveryFly";
import { guard } from "../lib/safety";
import { holdVehicle, releaseVehicle, stopThenRelease, useHold } from "../lib/setupVehicle";
import type { StripCtx } from "./FlightStrip";
import { isolate } from "../lib/bidi";
import { valuesOld } from "../lib/staleness";

const HOLD_MS = 900;
/** The buttons grow when a language needs two lines. */
const BTN = "h-auto min-h-7 min-w-0 py-0.5 leading-tight";
/** How long a yes to "move the winch while armed?" counts after it was given or last used. */
const OK_MS = 60_000;

/** Calls `lost` when the window loses focus or is hidden: a press can't outlive the operator switching away. */
function useLostFocus(lost: () => void) {
  const ref = useRef(lost);
  ref.current = lost;
  useEffect(() => {
    const blur = () => ref.current();
    const hidden = () => document.hidden && ref.current();
    window.addEventListener("blur", blur);
    document.addEventListener("visibilitychange", hidden);
    return () => {
      window.removeEventListener("blur", blur);
      document.removeEventListener("visibilitychange", hidden);
    };
  }, []);
}

const isPressKey = (e: React.KeyboardEvent) => e.key === " " || e.key === "Enter";

/**
 * A button that fires after being held for HOLD_MS, with a filling bar: by
 * mouse, touch, or holding Space/Enter. Letting go, Escape, leaving it or
 * switching away cancels.
 */
function HoldButton({ label, onFire, className, testid }: { label: string; onFire: () => void; className?: string; testid?: string }) {
  const [held, setHeld] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const stop = () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    setHeld(false);
  };
  const start = () => {
    if (timer.current) return;
    setHeld(true);
    timer.current = setTimeout(() => {
      timer.current = null;
      setHeld(false);
      onFire();
    }, HOLD_MS);
  };
  useEffect(() => stop, []);
  useLostFocus(stop);
  return (
    <button
      className={`btn relative overflow-hidden touch-none ${BTN} px-2 ${className ?? ""}`}
      data-testid={testid}
      data-held
      onPointerDown={(e) => {
        if (e.button === 0) start();
      }}
      onPointerUp={stop}
      onPointerLeave={stop}
      onPointerCancel={stop}
      onBlur={stop}
      onKeyDown={(e) => {
        if (e.key === "Escape") return stop();
        if (!isPressKey(e)) return;
        // Space/Enter would also click: the hold is the only way to fire.
        e.preventDefault();
        if (!e.repeat) start();
      }}
      onKeyUp={(e) => isPressKey(e) && stop()}
      onClick={(e) => e.preventDefault()}
    >
      <span className="absolute inset-y-0 start-0 bg-bad/35" style={{ width: held ? "100%" : "0%", transition: held ? `width ${HOLD_MS}ms linear` : "none" }} />
      <span className="relative flex items-center gap-1.5">
        <Hand size={12} className="shrink-0" /> <span data-gl="label">{label}</span>
      </span>
    </button>
  );
}

/**
 * Lower: pays the line out while pressed (mouse, touch or Space/Enter) and
 * stops when let go, on leaving, on switching away and when the popover
 * closes. While armed (or over a satellite link) the first press asks; the
 * next press lowers, so an answer given late can't start the winch after the
 * press is over. The answer counts for a minute after its last use: the gadget
 * stays on screen for hours, and a yes from the last drop is not one for this.
 * A press holds the vehicle active (like a motor test), so the
 * Stop at its end still goes to this winch.
 */
function LowerButton({ sysid, rate, label }: { sysid: number | undefined; rate: number; label: string }) {
  const pressed = useRef(false);
  const running = useRef(false);
  const okUntil = useRef(0);
  const end = () => {
    pressed.current = false;
    if (!running.current) return;
    running.current = false;
    if (okUntil.current) okUntil.current = Date.now() + OK_MS;
    // Sent while the vehicle is still held; if the hold already lapsed, sent anyway.
    if (useHold.getState().held?.kinds.includes("winch")) stopThenRelease("winch", () => winchNow({ kind: "stop" }, sysid));
    else void winchNow({ kind: "stop" }, sysid);
  };
  const begin = async () => {
    if (pressed.current || sysid === undefined) return;
    pressed.current = true;
    if (Date.now() >= okUntil.current && outputAsks("winch")) {
      pressed.current = false;
      // Asked now; lowering starts on the next press.
      await guard(outputAction("winch"), () => {
        okUntil.current = Date.now() + OK_MS;
      });
      return;
    }
    if (!(await holdVehicle("winch"))) {
      pressed.current = false;
      return;
    }
    if (!pressed.current) return releaseVehicle("winch");
    running.current = true;
    void winchNow({ kind: "rate", mps: rate / 2 }, sysid);
  };
  useEffect(() => end, []);
  useLostFocus(end);
  return (
    <button
      className={`btn touch-none ${BTN} px-1`}
      title={label}
      data-held
      onPointerDown={(e) => {
        if (e.button === 0) void begin();
      }}
      onPointerUp={end}
      onPointerLeave={end}
      onPointerCancel={end}
      onBlur={end}
      onKeyDown={(e) => {
        if (e.key === "Escape") return end();
        if (!isPressKey(e)) return;
        e.preventDefault();
        if (!e.repeat) void begin();
      }}
      onKeyUp={(e) => isPressKey(e) && end()}
      onClick={(e) => e.preventDefault()}
      data-testid="winch-lower"
    >
      <ArrowDown size={12} className="shrink-0" /> <span data-gl="label">{label}</span>
    </button>
  );
}

export function DeliveryFlyPanel({ ctx, close }: { ctx: StripCtx; close: () => void }) {
  const [sysid] = useState(() => deliveryTarget(ctx.targets));
  const now = deliveryTarget(ctx.targets);
  // Another vehicle became active: these controls were for the first one.
  useEffect(() => {
    if (now !== sysid) close();
  }, [now, sysid, close]);
  return (
    <div className="w-[236px] text-[12px]" data-delivery-fly>
      <DeliveryControls sysid={sysid} />
    </div>
  );
}

/** The controls for vehicle `sysid`, the active one. Give them a `key` of it: a question answered or a press begun for one vehicle never carries over to another. */
export function DeliveryControls({ sysid }: { sysid: number | undefined }) {
  const { t } = useTranslation();
  // The link went quiet: what these show is the last heard, not the present state.
  const old = useApp(valuesOld) ? "opacity-50" : "";
  const params = useApp((s) => s.params);
  const kind = useApp((s) => s.profile?.kind);
  const d = useVehicle((x) => x.delivery ?? null, null);
  const armed = useVehicle((x) => x.armed, false);
  const mode = useVehicle((x) => x.mode, "");
  const grip = hasGripper(kind?.firmware, params);
  const winch = hasWinch(kind?.firmware, kind?.class, params);
  const rate = pv(params, "WINCH_RATE_MAX") ?? 1;
  const w = d?.winch ?? null;
  // Payload place news only means something while the mission flies.
  const place = armed && mode === "AUTO" ? (d?.place ?? null) : null;
  const lineOut = !!w && w.line_m > 0.05;
  const canAbort = armed && (mode === "AUTO" || lineOut);

  return (
    <div className="flex flex-col gap-2.5">
      {grip && (
        <section className="flex flex-col gap-1.5">
          <div className="flex items-baseline justify-between">
            <b className="font-semibold" data-gl="label">{t("delivery.fly.gripper")}</b>
            <span className={`num ${d?.gripper === "released" || d?.gripper === "releasing" ? "text-warn" : "text-dim"} ${old}`} data-gripper-state data-gl="detail">
              {t(`delivery.fly.state.${d?.gripper ?? "unknown"}`)}
            </span>
          </div>
          <div className="grid grid-cols-[1.4fr_1fr] gap-1.5">
            <HoldButton label={t("delivery.fly.holdRelease")} onFire={() => void gripperCmd("release", sysid, true)} className="border-bad/50 text-bad" testid="gripper-release" />
            <button className={`btn ${BTN} px-2`} onClick={() => void gripperCmd("grab", sysid)} data-testid="gripper-grab">
              <span data-gl="label">{t("delivery.fly.grab")}</span>
            </button>
          </div>
        </section>
      )}
      {winch && (
        <section className="flex flex-col gap-1.5">
          <div className="flex items-baseline justify-between">
            <b className="font-semibold" data-gl="label">{t("delivery.fly.winch")}</b>
            {w && !w.healthy && <span className="text-bad" data-gl="detail">{t("delivery.fly.unhealthy")}</span>}
          </div>
          <div className={`grid grid-cols-2 gap-x-3 rounded-md bg-bg/60 border border-line px-2 py-1 num ${old}`} data-winch-status>
            <span className="text-dim" data-gl="label">{t("delivery.fly.line")}</span>
            <b className="text-end" data-gl="value">{w ? isolate(`${w.line_m.toFixed(1)} m`) : t("delivery.fly.noReport")}</b>
            <span className="text-dim" data-gl="label">{t("delivery.fly.speed")}</span>
            <b className="text-end" data-gl="value">{w ? isolate(`${w.speed >= 0 ? "" : "−"}${Math.abs(w.speed).toFixed(2)} m/s`) : "–"}</b>
          </div>
          <div className="grid grid-cols-3 gap-1.5">
            <LowerButton sysid={sysid} rate={rate} label={t("delivery.fly.lower")} />
            <button className={`btn ${BTN} px-1`} onClick={() => void winchNow({ kind: "stop" }, sysid)} data-testid="winch-stop">
              <Square size={11} className="shrink-0" /> <span data-gl="label">{t("delivery.fly.stop")}</span>
            </button>
            <button className={`btn ${BTN} px-1`} disabled={!lineOut} onClick={() => void winchCmd({ kind: "wind_in" }, sysid)} data-testid="winch-in">
              <ArrowUp size={12} className="shrink-0" /> <span data-gl="label">{t("delivery.fly.windIn")}</span>
            </button>
          </div>
        </section>
      )}
      {place && <p data-gl="detail" className={`leading-snug ${place === "max_descent" || place === "abort_gripper_open" ? "text-warn" : "text-dim"}`}>{t(`delivery.fly.place.${place}`)}</p>}
      <button className={`btn ${BTN} px-2 border-warn/60 text-warn`} disabled={!canAbort} title={t("delivery.fly.abortHelp")} onClick={() => void abortDrop(sysid)} data-testid="delivery-abort">
        <Ban size={12} className="shrink-0" /> <span data-gl="label">{t("delivery.fly.abort")}</span>
      </button>
      <span className="text-[11px] text-dim leading-snug" data-gl="detail">{t("delivery.fly.abortHelp")}</span>
    </div>
  );
}
