// The antenna tracker compass, shared by the fleet popover and Setup › Antenna tracker.

/** A small compass: where the tracker points, and (faint) where it wants to. */
export function Dial({ yaw, want }: { yaw: number | null; want: number | null }) {
  return (
    <svg width="84" height="84" viewBox="-42 -42 84 84" className="shrink-0">
      <circle r="40" className="fill-bg stroke-line" />
      {[0, 90, 180, 270].map((a) => (
        <line key={a} x1="0" y1="-40" x2="0" y2="-34" className="stroke-dim" transform={`rotate(${a})`} />
      ))}
      <text y="-25" textAnchor="middle" fontSize="8" className="fill-dim">
        N
      </text>
      {want !== null && <path d="M-9 -30 A 31 31 0 0 1 9 -30" transform={`rotate(${want})`} stroke="var(--primary)" strokeOpacity={0.35} strokeWidth={7} fill="none" />}
      {yaw !== null && <line x1="0" y1="0" x2="0" y2="-33" transform={`rotate(${yaw})`} stroke="var(--primary)" strokeWidth={2.5} strokeLinecap="round" />}
      <circle r="3" fill="var(--primary)" />
    </svg>
  );
}
