// Change speed: a number in the user's speed unit, − and + to nudge it, and
// Set. Which speed it sets (airspeed or ground speed) is the core's answer for
// this vehicle. Used in the vehicle drawer and the Fly view.
import { Minus, Plus } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { speedLabelKey, speedNow, speedTakesEffect } from "../lib/speed";
import { changeShownSpeed, useSpeedUi } from "../lib/speedControl";
import { useApp } from "../lib/store";
import { fmtUnit, fromDisplay, toDisplay, unitOf } from "../lib/units";
import { modeLabelOf } from "../lib/modeLabel";

/** Step of − and + in the shown unit. */
const STEP: Record<string, number> = { "m/s": 1, "km/h": 5, mph: 2, kn: 2 };

export function SpeedControl({ autoFocus = false, onSent }: { autoFocus?: boolean; onSent?: () => void }) {
  const { t } = useTranslation();
  const type = useApp((s) => s.profile?.commands.speed ?? null);
  const supported = useApp((s) => s.profile?.commands.supported ?? false);
  const armed = useApp((s) => s.t?.armed ?? false);
  const modes = useApp((s) => s.profile?.commands.speed_modes);
  const mode = useApp((s) => s.t?.mode);
  // Rounded so the row redraws once per 0.1 of a unit, not on every telemetry frame.
  const now = useApp((s) => {
    const v = speedNow(type, s.t);
    return v === null ? null : Math.round(v * 10) / 10;
  });
  const unit = unitOf("speed");
  const [text, setText] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const openAt = useSpeedUi((u) => u.openAt);

  // Start from the speed now, rounded to a whole unit, until the user types.
  const shown = text !== "" ? text : now !== null ? String(Math.max(1, Math.round(toDisplay("speed", now)))) : "";
  useEffect(() => {
    if ((autoFocus || openAt) && input.current) {
      input.current.focus();
      input.current.select();
    }
  }, [autoFocus, openAt]);

  const off = !supported || !type || !armed;
  const why = !supported || !type ? t("speed.notForVehicle") : !armed ? t("speed.notArmed") : undefined;
  const value = Number(shown.replace(",", "."));
  const nudge = (d: number) => {
    const base = Number.isFinite(value) ? value : 0;
    const step = STEP[unit] ?? 1;
    const next = Math.round((base + d * step) / step) * step;
    // Slower never goes up (a speed below one step stays as it is) or to zero.
    if (d < 0 && !(next > 0 && next < base)) return;
    setText(String(Math.max(step, next)));
  };
  const send = async () => {
    if (off) return;
    if (await changeShownSpeed(fromDisplay("speed", value))) {
      setText("");
      onSent?.();
    }
  };

  return (
    <div className="flex flex-col gap-1" data-speed-control>
      <div className="flex items-baseline justify-between text-[11px]">
        <span className="text-muted font-medium">{t(speedLabelKey(type))}</span>
        {now !== null && <span className="text-dim num">{t("speed.now", { speed: fmtUnit("speed", now) })}</span>}
      </div>
      <div className="flex items-center gap-1" title={why ?? t(type === "air" ? "speed.helpAir" : "speed.help")}>
        <button className="btn h-7 w-7 p-0" disabled={off} onClick={() => nudge(-1)} aria-label={t("speed.slower")}>
          <Minus size={12} />
        </button>
        <input
          ref={input}
          className="input h-7 w-16 num text-end"
          inputMode="decimal"
          disabled={off}
          value={shown}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") void send();
            else if (e.key === "ArrowUp") (e.preventDefault(), nudge(1));
            else if (e.key === "ArrowDown") (e.preventDefault(), nudge(-1));
          }}
          aria-label={t("speed.change")}
        />
        <span className="text-xs text-dim w-8">{unit}</span>
        <button className="btn h-7 w-7 p-0" disabled={off} onClick={() => nudge(1)} aria-label={t("speed.faster")}>
          <Plus size={12} />
        </button>
        <button className="btn btn-primary h-7 px-3 ms-auto" disabled={off || !(value > 0)} onClick={() => void send()}>
          {t("speed.set")}
        </button>
      </div>
      {why && <div className="text-[10.5px] text-dim">{why}</div>}
      {!why && !speedTakesEffect(modes, mode) && <div className="text-[10.5px] text-warn">{t("speed.modeHint", { mode: modeLabelOf(mode ?? "") })}</div>}
    </div>
  );
}
