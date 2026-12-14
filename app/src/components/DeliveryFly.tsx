// The Fly view's Delivery popover (flight controls): the gripper's state with
// Release (press and hold) and Close, the winch's line and speed live with
// Lower (while pressed), Stop and Wind in, the latest payload place news, and
// Abort drop. Everything goes to the vehicle that was active when it opened;
// it closes if another one becomes active.
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ArrowDown, ArrowUp, Ban, Hand, Square } from "lucide-react";
import { useApp, useVehicle } from "../lib/store";
import { pv } from "../lib/delivery";
import { abortDrop, deliveryTarget, gripperCmd, hasGripper, hasWinch, winchCmd } from "../lib/deliveryFly";
import type { StripCtx } from "./FlightStrip";

const HOLD_MS = 900;

/** A button that fires after being held for HOLD_MS, with a filling bar. */
function HoldButton({ label, onFire, className, testid }: { label: string; onFire: () => void; className?: string; testid?: string }) {
  const [held, setHeld] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const stop = () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    setHeld(false);
  };
  useEffect(() => stop, []);
  return (
    <button
      className={`btn relative overflow-hidden h-7 px-2 ${className ?? ""}`}
      data-testid={testid}
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        setHeld(true);
        timer.current = setTimeout(() => {
          timer.current = null;
          setHeld(false);
          onFire();
        }, HOLD_MS);
      }}
      onPointerUp={stop}
      onPointerLeave={stop}
      onPointerCancel={stop}
      onKeyDown={(e) => e.key === "Escape" && stop()}
    >
      <span className="absolute inset-y-0 start-0 bg-bad/35" style={{ width: held ? "100%" : "0%", transition: held ? `width ${HOLD_MS}ms linear` : "none" }} />
      <span className="relative flex items-center gap-1">
        <Hand size={12} /> {label}
      </span>
    </button>
  );
}

export function DeliveryFlyPanel({ ctx, close }: { ctx: StripCtx; close: () => void }) {
  const { t } = useTranslation();
  const [sysid] = useState(() => deliveryTarget(ctx.targets));
  const now = deliveryTarget(ctx.targets);
  // Another vehicle became active: these controls were for the first one.
  useEffect(() => {
    if (now !== sysid) close();
  }, [now, sysid, close]);
  const params = useApp((s) => s.params);
  const kind = useApp((s) => s.profile?.kind);
  const d = useVehicle((x) => x.delivery ?? null, null);
  const armed = useVehicle((x) => x.armed, false);
  const mode = useVehicle((x) => x.mode, "");
  const grip = hasGripper(kind?.firmware, params);
  const winch = hasWinch(kind?.firmware, kind?.class, params);
  const rate = pv(params, "WINCH_RATE_MAX") ?? 1;
  const w = d?.winch ?? null;
  const lowering = useRef(false);
  // A Lower press never outlives the popover.
  useEffect(
    () => () => {
      if (lowering.current) void winchCmd({ kind: "stop" }, sysid);
    },
    [sysid],
  );
  // Payload place news only means something while the mission flies.
  const place = armed && mode === "AUTO" ? (d?.place ?? null) : null;
  const lineOut = !!w && w.line_m > 0.05;
  const canAbort = armed && (mode === "AUTO" || lineOut);

  return (
    <div className="flex w-[236px] flex-col gap-2.5 text-[12px]" data-delivery-fly>
      {grip && (
        <section className="flex flex-col gap-1.5">
          <div className="flex items-baseline justify-between">
            <b className="font-semibold">{t("delivery.fly.gripper")}</b>
            <span className={`num ${d?.gripper === "released" || d?.gripper === "releasing" ? "text-warn" : "text-dim"}`} data-gripper-state>
              {t(`delivery.fly.state.${d?.gripper ?? "unknown"}`)}
            </span>
          </div>
          <div className="grid grid-cols-2 gap-1.5">
            <HoldButton label={t("delivery.fly.holdRelease")} onFire={() => void gripperCmd("release", sysid)} className="border-bad/50 text-bad" testid="gripper-release" />
            <button className="btn h-7 px-2" onClick={() => void gripperCmd("grab", sysid)} data-testid="gripper-grab">
              {t("delivery.fly.grab")}
            </button>
          </div>
        </section>
      )}
      {winch && (
        <section className="flex flex-col gap-1.5">
          <div className="flex items-baseline justify-between">
            <b className="font-semibold">{t("delivery.fly.winch")}</b>
            {w && !w.healthy && <span className="text-bad">{t("delivery.fly.unhealthy")}</span>}
          </div>
          <div className="grid grid-cols-2 gap-x-3 rounded-md bg-bg/60 border border-line px-2 py-1 num" data-winch-status>
            <span className="text-dim">{t("delivery.fly.line")}</span>
            <b className="text-end">{w ? `${w.line_m.toFixed(1)} m` : t("delivery.fly.noReport")}</b>
            <span className="text-dim">{t("delivery.fly.speed")}</span>
            <b className="text-end">{w ? `${w.speed >= 0 ? "" : "−"}${Math.abs(w.speed).toFixed(2)} m/s` : "–"}</b>
          </div>
          <div className="grid grid-cols-3 gap-1.5">
            <button
              className="btn h-7 px-1"
              title={t("delivery.fly.lower")}
              onPointerDown={(e) => {
                if (e.button !== 0) return;
                lowering.current = true;
                void winchCmd({ kind: "rate", mps: rate / 2 }, sysid);
              }}
              onPointerUp={() => {
                if (!lowering.current) return;
                lowering.current = false;
                void winchCmd({ kind: "stop" }, sysid);
              }}
              onPointerLeave={() => {
                if (!lowering.current) return;
                lowering.current = false;
                void winchCmd({ kind: "stop" }, sysid);
              }}
              data-testid="winch-lower"
            >
              <ArrowDown size={12} /> {t("delivery.fly.lower")}
            </button>
            <button className="btn h-7 px-1" onClick={() => void winchCmd({ kind: "stop" }, sysid)} data-testid="winch-stop">
              <Square size={11} /> {t("delivery.fly.stop")}
            </button>
            <button className="btn h-7 px-1" disabled={!lineOut} onClick={() => void winchCmd({ kind: "wind_in" }, sysid)} data-testid="winch-in">
              <ArrowUp size={12} /> {t("delivery.fly.windIn")}
            </button>
          </div>
        </section>
      )}
      {place && <p className={`leading-snug ${place === "max_descent" || place === "abort_gripper_open" ? "text-warn" : "text-dim"}`}>{t(`delivery.fly.place.${place}`)}</p>}
      <button className="btn h-7 px-2 border-warn/60 text-warn" disabled={!canAbort} title={t("delivery.fly.abortHelp")} onClick={() => void abortDrop(sysid)} data-testid="delivery-abort">
        <Ban size={12} /> {t("delivery.fly.abort")}
      </button>
      <span className="text-[11px] text-dim leading-snug">{t("delivery.fly.abortHelp")}</span>
    </div>
  );
}
