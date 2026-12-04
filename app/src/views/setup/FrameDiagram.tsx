// Top view of a multicopter frame: motor positions, output numbers, test
// letters and spin direction. Nose up.
import { useTranslation } from "react-i18next";
import { motorLetter, type MotorPos } from "../../lib/calibration";

export function FrameDiagram({
  layout,
  size = 200,
  active,
  onMotor,
  outputRefs,
  numbered,
}: {
  layout: MotorPos[];
  size?: number;
  /** Test number of the motor shown as spinning. */
  active?: number | null;
  onMotor?: (test: number) => void;
  /** Receives each motor's circle so live output can be drawn without React. */
  outputRefs?: (test: number, el: SVGCircleElement | null) => void;
  /** Label motors with numbers (PX4) instead of test letters (ArduPilot). */
  numbered?: boolean;
}) {
  const { t } = useTranslation();
  const c = size / 2;
  const arm = size * 0.34;
  const r = size * 0.11;
  return (
    <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} className="select-none">
      <defs>
        <marker id="spin" viewBox="0 0 6 6" refX="3" refY="3" markerWidth="4" markerHeight="4" orient="auto-start-reverse">
          <path d="M0,0 L6,3 L0,6 z" className="fill-muted" />
        </marker>
      </defs>
      {layout.map((m) => {
        const a = (m.angle * Math.PI) / 180;
        const x = c + Math.sin(a) * arm;
        const y = c - Math.cos(a) * arm;
        return <line key={`a${m.out}`} x1={c} y1={c} x2={x} y2={y} className="stroke-line" strokeWidth={size * 0.03} strokeLinecap="round" />;
      })}
      <rect x={c - size * 0.08} y={c - size * 0.11} width={size * 0.16} height={size * 0.22} rx={4} className="fill-raised stroke-line" />
      <path d={`M${c - 6},${c - size * 0.13} L${c},${c - size * 0.2} L${c + 6},${c - size * 0.13} z`} className="fill-primary" />
      <text x={c} y={c - size * 0.22} textAnchor="middle" className="fill-dim" fontSize={9}>
        {t("setup.frame.front")}
      </text>
      {layout.map((m) => {
        const a = (m.angle * Math.PI) / 180;
        const x = c + Math.sin(a) * arm;
        const y = c - Math.cos(a) * arm;
        const on = active === m.test;
        // A 260° arc with an arrowhead showing spin direction.
        const sweep = m.cw ? 1 : 0;
        const a0 = -130 * (Math.PI / 180);
        const a1 = 130 * (Math.PI / 180);
        const rr = r + 4;
        const p0 = [x + rr * Math.sin(a0), y - rr * Math.cos(a0)];
        const p1 = [x + rr * Math.sin(a1), y - rr * Math.cos(a1)];
        const d = m.cw
          ? `M${p0[0]},${p0[1]} A${rr},${rr} 0 1 ${sweep} ${p1[0]},${p1[1]}`
          : `M${p1[0]},${p1[1]} A${rr},${rr} 0 1 ${sweep} ${p0[0]},${p0[1]}`;
        return (
          <g key={m.out} onClick={onMotor ? () => onMotor(m.test) : undefined} className={onMotor ? "cursor-pointer" : undefined}>
            <path d={d} fill="none" className="stroke-muted" strokeWidth={1.2} markerEnd="url(#spin)" />
            <circle
              ref={outputRefs ? (el) => outputRefs(m.test, el) : undefined}
              cx={x}
              cy={y}
              r={r}
              className={on ? "fill-primary-soft stroke-primary" : m.cw ? "fill-panel stroke-ok" : "fill-panel stroke-warn"}
              strokeWidth={on ? 2.5 : 1.5}
            />
            <text x={x} y={y - 1} textAnchor="middle" fontSize={r * 0.9} fontWeight={700} className="fill-fg">
              {numbered ? m.test : motorLetter(m.test)}
            </text>
            {!numbered && (
              <text x={x} y={y + r * 0.7} textAnchor="middle" fontSize={r * 0.55} className="fill-dim num">
                {m.out}
              </text>
            )}
          </g>
        );
      })}
    </svg>
  );
}

export function FrameLegend() {
  const { t } = useTranslation();
  return (
    <div className="flex gap-3 text-[10.5px] text-dim">
      <span>
        <i className="inline-block w-2 h-2 rounded-full border border-ok mr-1" />
        {t("setup.frame.cw")}
      </span>
      <span>
        <i className="inline-block w-2 h-2 rounded-full border border-warn mr-1" />
        {t("setup.frame.ccw")}
      </span>
      <span>{t("setup.frame.legend")}</span>
    </div>
  );
}
