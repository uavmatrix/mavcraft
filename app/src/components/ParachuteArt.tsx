// The parachute picture on Setup › Parachute (and the Fly view's released
// banner): a side view of a multirotor with its parachute canister, drawn as
// line art in the text colour with the parachute in the accent colour, like
// the airframe icons. It shows the state: off (greyed, dashed canister),
// packed (ready), testing (lid lifting) and released (canopy open above).
import type { ChuteArt } from "../lib/parachute";

const ACCENT = "var(--primary)";

/** Canopy bottom edge points, left to right (the lines hang from these). */
const RIM: [number, number][] = [
  [52, 66],
  [86, 71],
  [120, 73],
  [154, 71],
  [188, 66],
];

function Canopy({ ghost }: { ghost?: boolean }) {
  // A dome with a scalloped skirt between the rim points, and gore seams.
  const back = [...RIM].reverse();
  const skirt = back
    .slice(1)
    .map(([x, y], i) => {
      const [px, py] = back[i]!;
      return `Q${(px + x) / 2} ${Math.max(py, y) - 7} ${x} ${y}`;
    })
    .join(" ");
  const d = `M52 66 C50 20 190 20 188 66 ${skirt} Z`;
  return (
    // As a ghost (not released): a faint dashed outline of what opens there.
    <g data-chute-canopy={ghost ? "ghost" : "open"} opacity={ghost ? 0.22 : 1} strokeDasharray={ghost ? "4 4" : undefined}>
      <path d={d} fill={ACCENT} fillOpacity={ghost ? 0 : 0.16} stroke={ACCENT} strokeWidth={ghost ? 1.2 : 2} strokeLinejoin="round" />
      {/* Gore seams from the apex to the rim. */}
      {RIM.slice(1, 4).map(([x, y]) => (
        <path key={x} d={`M120 31 Q${120 + (x - 120) * 0.55} ${(31 + y) / 2 - 4} ${x} ${y - 4}`} fill="none" stroke={ACCENT} strokeWidth={1} strokeOpacity={0.7} />
      ))}
      <circle cx={120} cy={30} r={2.2} fill={ACCENT} />
      {/* Suspension lines to the riser above the canister. */}
      {RIM.map(([x, y]) => (
        <line key={`l${x}`} x1={x} y1={y} x2={120} y2={98} stroke="currentColor" strokeOpacity={0.45} strokeWidth={0.8} />
      ))}
      <line x1={120} y1={98} x2={120} y2={110} stroke="currentColor" strokeOpacity={0.6} strokeWidth={1.4} />
    </g>
  );
}

function Drone({ dim }: { dim: boolean }) {
  const o = dim ? 0.45 : 0.85;
  return (
    <g stroke="currentColor" strokeOpacity={o} fill="none" strokeWidth={1.6} strokeLinecap="round">
      {/* Arms, motors and spinning-prop discs. */}
      <line x1={62} y1={139} x2={178} y2={139} />
      <rect x={56} y={131} width={12} height={8} rx={1.5} />
      <rect x={172} y={131} width={12} height={8} rx={1.5} />
      <line x1={62} y1={131} x2={62} y2={127} />
      <line x1={178} y1={131} x2={178} y2={127} />
      <ellipse cx={62} cy={126} rx={26} ry={2.2} strokeOpacity={o * 0.6} />
      <ellipse cx={178} cy={126} rx={26} ry={2.2} strokeOpacity={o * 0.6} />
      {/* Body and landing gear. */}
      <rect x={96} y={134} width={48} height={14} rx={4} fill="currentColor" fillOpacity={0.06} />
      <path d="M104 148 L96 164 M136 148 L144 164 M88 164 H104 M136 164 H152" />
    </g>
  );
}

function Canister({ state }: { state: ChuteArt }) {
  const on = state !== "off";
  const lidUp = state === "testing" ? 12 : state === "released" ? 22 : 0;
  return (
    <g>
      <rect
        x={109}
        y={112}
        width={22}
        height={22}
        rx={3}
        fill={on ? ACCENT : "currentColor"}
        fillOpacity={on ? 0.14 : 0.04}
        stroke={on ? ACCENT : "currentColor"}
        strokeOpacity={on ? 1 : 0.45}
        strokeWidth={1.6}
        strokeDasharray={on ? undefined : "3 2.5"}
      />
      {/* Folded canopy showing through the canister while packed. */}
      {(state === "packed" || state === "testing") && <path d="M113 128 q7 -9 14 0 M113 122 q7 -9 14 0" fill="none" stroke={ACCENT} strokeWidth={1.1} strokeOpacity={0.8} />}
      {/* The lid: lifted by the test, thrown off by a release. */}
      <g
        style={{ transition: "transform 300ms ease-out" }}
        transform={state === "released" ? `translate(52 ${-lidUp - 4}) rotate(35 120 110)` : `translate(0 ${-lidUp}) rotate(${state === "testing" ? -12 : 0} 120 110)`}
      >
        <rect x={106} y={107} width={28} height={5} rx={2} fill={on ? ACCENT : "currentColor"} fillOpacity={on ? 1 : 0.35} />
      </g>
      {state === "testing" && (
        <g stroke={ACCENT} strokeWidth={1.2} strokeLinecap="round" className="animate-pulse">
          <line x1={100} y1={98} x2={95} y2={92} />
          <line x1={120} y1={92} x2={120} y2={85} />
          <line x1={140} y1={98} x2={145} y2={92} />
        </g>
      )}
    </g>
  );
}

export function ParachuteArt({ state, className }: { state: ChuteArt; className?: string }) {
  return (
    <svg viewBox="0 0 240 172" className={className} role="img" data-chute-art={state} aria-hidden>
      <line x1={20} y1={166} x2={220} y2={166} stroke="currentColor" strokeOpacity={0.15} strokeWidth={1} />
      {state === "released" ? <Canopy /> : state !== "off" && <Canopy ghost />}
      <g transform={state === "released" ? "translate(0 -4)" : undefined}>
        <Drone dim={state === "off"} />
        <Canister state={state} />
      </g>
    </svg>
  );
}
