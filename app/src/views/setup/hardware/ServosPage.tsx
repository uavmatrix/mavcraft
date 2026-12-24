// Servo outputs (ArduPilot SERVOn_*): function, min, trim, max and reverse per
// output, with each output's live PWM drawn against its range. PX4 maps its
// outputs on the Actuators page instead.
import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { core } from "../../../lib/core";
import { run } from "../../../lib/actions";
import { useFieldText } from "../../../lib/useFieldText";
import { SERVO_FUNCTIONS } from "../../../lib/apFunctions";
import { barPct, servoChannels, servoRangeError } from "../../../lib/hardware";
import { isFlightCritical } from "../../../lib/outputs";
import { useApp, useVehicle } from "../../../lib/store";
import { SectionTitle, useParam } from "../../../components/ParamControls";
import { Lead, useLiveFrame } from "../common";
import { Notice } from "./common";
import { PlaneServoHelper } from "../plane/PlanePages";
import { isolate } from "../../../lib/bidi";

const FUNCTION_OPTIONS = Object.entries(SERVO_FUNCTIONS)
  .map(([v, name]) => ({ v: Number(v), name }))
  .sort((a, b) => a.v - b.v);

export function ServosPage() {
  const { t } = useTranslation();
  const all = useApp((s) => servoChannels(s.params).join(","));
  const chans = all ? all.split(",").map(Number) : [];
  const [showAll, setShowAll] = useState(false);
  const armed = useVehicle((v) => v.armed, false);
  const plane = useApp((s) => s.t?.firmware === "ardupilot" && s.t?.class === "plane");
  const shown = showAll ? chans : chans.filter((n) => n <= 16);

  return (
    <div>
      <SectionTitle>{t("setup.pages.servos")}</SectionTitle>
      <Lead>{t("hardware.servos.lead")}</Lead>
      {armed && <Notice tone="warn">{t("hardware.servos.armed")}</Notice>}
      {plane && <PlaneServoHelper />}
      <ServoTable chans={shown} disabled={armed} />
      {chans.some((n) => n > 16) && (
        <div className="px-3 pt-2">
          <button className="btn btn-ghost" onClick={() => setShowAll(!showAll)}>
            {showAll ? t("hardware.servos.showFewer") : t("hardware.servos.showAll", { n: chans.length })}
          </button>
        </div>
      )}
    </div>
  );
}

/**
 * Outputs as a table: function, live PWM against the range, min/trim/max and
 * reverse. Also used by pages that set up a few outputs of their own (heli).
 * `labels` replaces the output number's tooltip with what the output does.
 */
export function ServoTable({ chans, disabled, labels }: { chans: number[]; disabled: boolean; labels?: Record<number, string> }) {
  const { t } = useTranslation();
  // Live PWM: a needle and a number per output, written straight to the DOM.
  const needles = useRef<Record<number, HTMLElement | null>>({});
  const values = useRef<Record<number, HTMLElement | null>>({});
  useLiveFrame((tel) => {
    for (const n of chans) {
      const v = tel.servo?.[n - 1] ?? 0;
      const el = needles.current[n];
      if (el) {
        el.style.left = `${barPct(v)}%`;
        el.style.opacity = v ? "1" : "0";
      }
      const tx = values.current[n];
      if (tx) tx.textContent = v ? String(v) : "–";
    }
  });
  return (
    <div className="mx-3 rounded-lg border border-line overflow-x-auto" data-scroll>
      {/* As wide as its columns need: in a small window it scrolls sideways. */}
      <div className="min-w-min">
        <div className="grid grid-cols-[28px_minmax(150px,1fr)_minmax(120px,1.3fr)_44px_repeat(3,58px)_34px] gap-x-1.5 items-center px-2 py-1 bg-panel text-[10px] text-dim uppercase tracking-wider">
          <span>#</span>
          <span>{t("hardware.servos.function")}</span>
          <span>{t("hardware.servos.output")}</span>
          <span className="text-end normal-case">µs</span>
          <span className="text-end">{t("hardware.servos.min")}</span>
          <span className="text-end">{t("hardware.servos.trim")}</span>
          <span className="text-end">{t("hardware.servos.max")}</span>
          <span className="text-center" title={t("hardware.servos.reverse")}>
            {t("hardware.servos.rev")}
          </span>
        </div>
        {chans.map((n) => (
          <ServoRow
            key={n}
            n={n}
            disabled={disabled}
            label={labels?.[n]}
            needle={(el) => {
              needles.current[n] = el;
            }}
            value={(el) => {
              values.current[n] = el;
            }}
          />
        ))}
      </div>
    </div>
  );
}

function ServoRow({
  n,
  disabled,
  label,
  needle,
  value,
}: {
  n: number;
  disabled: boolean;
  label?: string;
  needle: (el: HTMLElement | null) => void;
  value: (el: HTMLElement | null) => void;
}) {
  const { t } = useTranslation();
  const fn = useParam(`SERVO${n}_FUNCTION`);
  const min = useParam(`SERVO${n}_MIN`);
  const trim = useParam(`SERVO${n}_TRIM`);
  const max = useParam(`SERVO${n}_MAX`);
  const rev = useParam(`SERVO${n}_REVERSED`);
  if (fn === undefined) return null;
  const known = FUNCTION_OPTIONS.some((o) => o.v === fn);
  const critical = isFlightCritical(fn);
  const lo = min ?? 1100;
  const hi = max ?? 1900;
  const mid = trim ?? 1500;
  // Check a new value against the other two before writing it.
  const check = (which: "min" | "trim" | "max", v: number) => servoRangeError(which === "min" ? v : lo, which === "trim" ? v : mid, which === "max" ? v : hi);
  return (
    <div
      className={`grid grid-cols-[28px_minmax(150px,1fr)_minmax(120px,1.3fr)_44px_repeat(3,58px)_34px] gap-x-1.5 items-center px-2 py-1 border-t border-line/60 ${
        fn === 0 ? "text-dim" : ""
      }`}
    >
      <span className="num text-[11px] flex items-center gap-1" title={label}>
        {n}
        {critical && <i className="w-1.5 h-1.5 rounded-full bg-primary" title={t("hardware.servos.critical")} />}
      </span>
      <select
        className="input h-6 pe-6 text-[11.5px] min-w-0"
        value={fn}
        disabled={disabled}
        onChange={(e) =>
          void run(core.setParam(`SERVO${n}_FUNCTION`, Number(e.target.value)), "params.saved", { name: `SERVO${n}_FUNCTION`, value: e.target.value })
        }
      >
        {!known && <option value={fn}>{fn}</option>}
        {FUNCTION_OPTIONS.map((o) => (
          <option key={o.v} value={o.v}>
            {o.name}
          </option>
        ))}
      </select>
      <div className="relative h-3.5 rounded-sm bg-raised" title={isolate(`${lo} – ${hi} µs`)}>
        <i
          className="absolute top-0 bottom-0 bg-primary/15"
          style={{
            left: `${barPct(lo)}%`,
            width: `${Math.max(0, barPct(hi) - barPct(lo))}%`,
          }}
        />
        <i className="absolute top-0 bottom-0 w-px bg-dim" style={{ left: `${barPct(mid)}%` }} />
        <i ref={needle} className="absolute -top-0.5 -bottom-0.5 w-[3px] -ms-px rounded-sm bg-primary opacity-0" />
      </div>
      <span ref={value} className="num text-[11px] text-end">
        –
      </span>
      <PwmCell name={`SERVO${n}_MIN`} value={min} disabled={disabled} check={(v) => check("min", v)} />
      <PwmCell name={`SERVO${n}_TRIM`} value={trim} disabled={disabled} check={(v) => check("trim", v)} />
      <PwmCell name={`SERVO${n}_MAX`} value={max} disabled={disabled} check={(v) => check("max", v)} />
      <input
        type="checkbox"
        className="justify-self-center"
        checked={!!rev}
        disabled={disabled || rev === undefined}
        title={t("hardware.servos.reverse")}
        onChange={(e) => void run(core.setParam(`SERVO${n}_REVERSED`, e.target.checked ? 1 : 0))}
      />
    </div>
  );
}

const pwmText = (v: number) => String(Math.round(v));

/** A compact PWM field: writes on Enter or leaving it, after checking the range. */
function PwmCell({ name, value, disabled, check }: { name: string; value: number | undefined; disabled: boolean; check: (v: number) => string | null }) {
  const { t } = useTranslation();
  const shown = value === undefined ? "" : pwmText(value);
  const { text, setText, settle } = useFieldText(name, shown, pwmText);
  if (value === undefined) return <span />;
  const commit = () => {
    const v = Number(text);
    if (text === shown) return;
    const err = isFinite(v) ? check(v) : "range";
    if (err) {
      useApp.getState().toast("warn", t(`hardware.servos.err.${err}`));
      return setText(shown);
    }
    settle(text, run(core.setParam(name, v)));
  };
  return (
    <input
      className="input h-6 w-full text-end num text-[11.5px] px-1"
      value={text}
      title={name}
      disabled={disabled}
      onChange={(e) => setText(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
    />
  );
}
