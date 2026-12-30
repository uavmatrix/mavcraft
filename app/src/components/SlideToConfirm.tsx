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
  /** Changes only this app (forget, unpair), so view only allows it. */
  local?: boolean;
}

const THUMB = 34;
/** How long a thumb moved with the arrow keys waits for the next key or Enter. */
const KEY_HOLD_MS = 3000;

/** Whether the thumb should spring back to the start: not while it is held by
 *  the pointer or was just moved with the keys, nor while the action is busy. */
export function shouldSpringBack(s: { dragging: boolean; keyed: boolean; x: number; busy?: boolean }): boolean {
  return !s.dragging && !s.keyed && s.x > 0 && !s.busy;
}

/**
 * Follow a slide on `el` until it ends. `letGo`: the operator released it, the
 * only end that may confirm. A slide the system took over (a notification
 * swipe, a second finger, another app) is cancelled: nobody released it.
 */
export function trackSlide(el: EventTarget, on: { move: (clientX: number) => void; end: (letGo: boolean) => void }) {
  const move = (e: Event) => on.move((e as PointerEvent).clientX);
  const end = (e: Event) => {
    el.removeEventListener("pointermove", move);
    el.removeEventListener("pointerup", end);
    el.removeEventListener("pointercancel", end);
    on.end(e.type === "pointerup");
  };
  el.addEventListener("pointermove", move);
  el.addEventListener("pointerup", end);
  el.addEventListener("pointercancel", end);
}

export function SlideToConfirm({ label, releaseLabel, onConfirm, disabled, tone = "primary", busy, local = false }: Props) {
  const track = useRef<HTMLDivElement>(null);
  const [x, setX] = useState(0);
  const [dragging, setDragging] = useState(false);
  // Moved with the arrow keys: held where it is for a moment, so the next
  // key press adds to it and Enter can confirm at the end.
  const [keyed, setKeyed] = useState(false);
  const keyTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(keyTimer.current), []);
  const holdForKeys = (on: boolean) => {
    clearTimeout(keyTimer.current);
    setKeyed(on);
    if (on) keyTimer.current = setTimeout(() => setKeyed(false), KEY_HOLD_MS);
  };
  const max = () => (track.current ? track.current.clientWidth - THUMB - 4 : 200);
  const done = x >= max() - 2;

  // Spring back after confirming, once the action has been sent.
  useEffect(() => {
    if (shouldSpringBack({ dragging, keyed, x, busy })) {
      const id = setTimeout(() => setX(0), done ? 350 : 0);
      return () => clearTimeout(id);
    }
  }, [dragging, keyed, x, busy, done]);

  const onDown = (e: React.PointerEvent) => {
    if (disabled) return;
    e.preventDefault();
    const x0 = e.clientX - x;
    setDragging(true);
    const el = e.currentTarget as HTMLElement;
    el.setPointerCapture(e.pointerId);
    let last = x;
    trackSlide(el, {
      move: (clientX) => setX((last = Math.max(0, Math.min(max(), clientX - x0)))),
      end: (letGo) => {
        setDragging(false);
        if (letGo && last >= max() - 2) onConfirm();
      },
    });
  };

  const pct = max() > 0 ? x / max() : 0;
  const fill = tone === "danger" ? "var(--bad)" : "var(--primary)";
  return (
    <div
      ref={track}
      data-action={local ? undefined : ""}
      role="slider"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(pct * 100)}
      aria-disabled={disabled}
      tabIndex={disabled ? -1 : 0}
      onKeyDown={(e) => {
        if (disabled) return;
        if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
          holdForKeys(true);
          setX((v) => (e.key === "ArrowRight" ? Math.min(max(), v + max() / 4) : Math.max(0, v - max() / 4)));
        }
        if (e.key === "Enter" && done) {
          holdForKeys(false);
          onConfirm();
        }
      }}
      onBlur={() => holdForKeys(false)}
      className={`relative h-[38px] rounded-full border select-none overflow-hidden outline-hidden focus-visible:ring-2 focus-visible:ring-primary ${
        disabled ? "opacity-45 border-line bg-raised" : "border-line bg-raised"
      }`}
    >
      {/* Fill behind the thumb: from the left like the thumb, also in Arabic (`start-0` is the right edge there). */}
      <div
        data-fill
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
