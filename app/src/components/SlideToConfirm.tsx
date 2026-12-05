// Slide-to-confirm control for arming. The thumb must be dragged (or moved with
// the arrow keys) to the end of the track; released early, it springs back.
import { useEffect, useRef, useState } from "react";
import { ChevronsRight } from "lucide-react";

interface Props {
  label: string;
  /** Shown while the thumb is near the end. */
  releaseLabel: string;
  onConfirm: () => void;
  disabled?: boolean;
  tone?: "primary" | "danger";
  busy?: boolean;
}

const THUMB = 34;

export function SlideToConfirm({ label, releaseLabel, onConfirm, disabled, tone = "primary", busy }: Props) {
  const track = useRef<HTMLDivElement>(null);
  const [x, setX] = useState(0);
  const [dragging, setDragging] = useState(false);
  const max = () => (track.current ? track.current.clientWidth - THUMB - 4 : 200);
  const done = x >= max() - 2;

  // Spring back after confirming, once the action has been sent.
  useEffect(() => {
    if (!dragging && x > 0 && !busy) {
      const id = setTimeout(() => setX(0), done ? 350 : 0);
      return () => clearTimeout(id);
    }
  }, [dragging, x, busy, done]);

  const onDown = (e: React.PointerEvent) => {
    if (disabled) return;
    e.preventDefault();
    const x0 = e.clientX - x;
    setDragging(true);
    const el = e.currentTarget as HTMLElement;
    el.setPointerCapture(e.pointerId);
    let last = x;
    const move = (ev: PointerEvent) => {
      last = Math.max(0, Math.min(max(), ev.clientX - x0));
      setX(last);
    };
    const up = () => {
      el.removeEventListener("pointermove", move);
      el.removeEventListener("pointerup", up);
      el.removeEventListener("pointercancel", up);
      setDragging(false);
      if (last >= max() - 2) onConfirm();
    };
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerup", up);
    el.addEventListener("pointercancel", up);
  };

  const pct = max() > 0 ? x / max() : 0;
  const fill = tone === "danger" ? "var(--bad)" : "var(--primary)";
  return (
    <div
      ref={track}
      role="slider"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(pct * 100)}
      aria-disabled={disabled}
      tabIndex={disabled ? -1 : 0}
      onKeyDown={(e) => {
        if (disabled) return;
        if (e.key === "ArrowRight") setX((v) => Math.min(max(), v + max() / 4));
        if (e.key === "ArrowLeft") setX((v) => Math.max(0, v - max() / 4));
        if (e.key === "Enter" && done) onConfirm();
      }}
      className={`relative h-[38px] rounded-full border select-none overflow-hidden outline-hidden focus-visible:ring-2 focus-visible:ring-primary ${
        disabled ? "opacity-45 border-line bg-raised" : "border-line bg-raised"
      }`}
    >
      {/* fill behind the thumb */}
      <div
        className="absolute inset-y-0 left-0 rounded-full"
        style={{
          width: x + THUMB + 4,
          background: `color-mix(in oklab, ${fill} ${Math.round(25 + pct * 75)}%, transparent)`,
          transition: dragging ? "none" : "width 260ms cubic-bezier(.2,.9,.3,1.2)",
        }}
      />
      <span
        className="absolute inset-0 grid place-items-center text-[12px] font-semibold tracking-wide pointer-events-none"
        style={{ opacity: done ? 1 : 1 - pct * 1.4, paddingLeft: THUMB }}
      >
        {done ? releaseLabel : label}
      </span>
      <div
        onPointerDown={onDown}
        className={`absolute top-[2px] h-[32px] rounded-full grid place-items-center text-white shadow-[0_2px_8px_rgba(0,0,0,.45)] ${disabled ? "cursor-not-allowed" : "cursor-grab active:cursor-grabbing"}`}
        style={{
          left: 2 + x,
          width: THUMB,
          background: fill,
          transition: dragging ? "none" : "left 260ms cubic-bezier(.2,.9,.3,1.2)",
          touchAction: "none",
        }}
      >
        <ChevronsRight size={18} className={!disabled && !dragging && x === 0 ? "animate-[nudge_1.8s_ease-in-out_infinite]" : ""} />
      </div>
    </div>
  );
}
