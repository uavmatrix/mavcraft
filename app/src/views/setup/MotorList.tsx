// The motors as a list, for when the 3D drone stands beside the page and shows
// where each one is: its place, the way it should turn, its live output, and a
// button to spin it.
import { useTranslation } from "react-i18next";
import { Check } from "lucide-react";
import { motorLetter, type MotorPos } from "../../lib/calibration";

const PLACES = ["ahead", "frontRight", "right", "rearRight", "behind", "rearLeft", "left", "frontLeft"] as const;
/** Where a motor sits, in words, from its angle clockwise from the nose. */
const placeOf = (angle: number) => PLACES[Math.round((((angle % 360) + 360) % 360) / 45) % 8];

export function MotorList({
  tests,
  layout,
  outOf,
  numbered = false,
  active,
  spun,
  onSpin,
  barRef,
}: {
  tests: number[];
  layout: MotorPos[] | null;
  outOf: (test: number) => number | undefined;
  /** Motors have numbers (PX4) instead of test letters. */
  numbered?: boolean;
  active: number | null;
  /** The motors spun since the page was opened. */
  spun: ReadonlySet<number>;
  onSpin: ((test: number) => void) | null;
  /** The live output bar, drawn without React. */
  barRef: (test: number, el: HTMLDivElement | null) => void;
}) {
  const { t } = useTranslation();
  // Two motors on one arm have the same place: say which is above.
  const same = (m: MotorPos) => layout!.filter((x) => Math.abs(x.angle - m.angle) < 1);
  return (
    <ul className="mx-3 mt-2" data-testid="motor-list">
      {tests.map((n) => {
        const m = layout?.find((x) => x.test === n);
        const name = numbered ? String(n) : motorLetter(n);
        const on = active === n;
        const out = outOf(n);
        const pair = m ? same(m) : [];
        const facts = [
          m && t(m.cw ? "setup.frame.cw" : "setup.frame.ccw"),
          pair.length > 1 && t(pair[0] === m ? "droneStage.upper" : "droneStage.lower"),
          out !== undefined && t("setup.motors.output", { n: out }),
        ].filter(Boolean);
        return (
          <li key={n} className="relative flex items-center gap-3 py-2.5 border-b border-line">
            <span className={`h-8 min-w-8 px-1 shrink-0 rounded-full grid place-items-center text-[13px] font-bold transition-colors ${on ? "bg-primary text-primary-fg" : "bg-raised text-fg"}`}>{name}</span>
            <span className="flex-1 min-w-0">
              <span className="block text-[13.5px] font-medium first-letter:uppercase">{m ? t(`proximity.dir.${placeOf(m.angle)}`) : t("setup.motors.motor", { m: name })}</span>
              <span className="block text-[11.5px] text-muted">{facts.join(" · ")}</span>
            </span>
            {spun.has(n) && !on && <Check size={15} className="text-ok shrink-0" role="img" aria-label={t("droneStage.spun")} />}
            <button className={`btn h-8 min-w-[84px] justify-center font-semibold ${on ? "btn-primary" : ""}`} disabled={!onSpin} onClick={() => onSpin?.(n)} aria-label={`${t("setup.motors.motor", { m: name })}: ${t("droneStage.spin")}`}>
              {t(on ? "droneStage.spinning" : "droneStage.spin")}
            </button>
            <div className="absolute inset-x-0 -bottom-px h-[2px] overflow-hidden" aria-hidden>
              <div ref={(el) => barRef(n, el)} className="h-full bg-primary" style={{ width: 0 }} />
            </div>
          </li>
        );
      })}
    </ul>
  );
}

/** The throttle for the test: its value large, the slider under it. */
export function MotorThrottle({ value, max, onChange }: { value: number; max: number; onChange: (v: number) => void }) {
  const { t } = useTranslation();
  return (
    <label className="block mx-3 mt-4">
      <span className="flex items-baseline justify-between">
        <span className="text-[12px] text-muted">{t("setup.motors.throttle")}</span>
        <b className="text-[17px] font-medium num">{value}%</b>
      </span>
      <input type="range" min={1} max={max} value={value} onChange={(e) => onChange(Number(e.target.value))} className="w-full accent-(--primary)" />
    </label>
  );
}
