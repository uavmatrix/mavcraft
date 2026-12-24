// The line between two panels of Log review: drag it to share the space
// differently, double-click it for the usual size, or use the arrow keys.
import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ResizeGrip } from "../../../components/ResizeGrip";

interface Props {
  /** "x": a line between left and right; "y": between top and bottom. */
  axis: "x" | "y";
  /** The size it sets, 0..1 of `within`'s width or height. */
  value: number;
  /** The panel it sizes is before the line (left or top) instead of after it. */
  before?: boolean;
  /** The element the shares are of. */
  within: React.RefObject<HTMLElement | null>;
  /** While dragging. */
  onLive: (v: number) => void;
  /** Dropped, stepped or reset (undefined). */
  onDone: (v: number | undefined) => void;
  className: string;
}

/** 1 when moving right or down makes the panel larger, −1 when it makes it smaller. */
export const growsForward = (axis: "x" | "y", before: boolean, rtl: boolean) => (before !== (axis === "x" && rtl) ? 1 : -1);

export function Splitter({ axis, value, before, within, onLive, onDone, className }: Props) {
  const { t } = useTranslation();
  const [active, setActive] = useState(false);
  const way = () => growsForward(axis, !!before, getComputedStyle(within.current!).direction === "rtl");
  const drag = useRef<{ at: number; from: number; last: number } | null>(null);
  /** How far along the axis a pointer is, 0..1, growing with the panel. */
  const along = (e: React.PointerEvent) => {
    const r = within.current!.getBoundingClientRect();
    return (axis === "y" ? (e.clientY - r.top) / (r.height || 1) : (e.clientX - r.left) / (r.width || 1)) * way();
  };
  const end = (keep: boolean) => {
    const d = drag.current;
    drag.current = null;
    setActive(false);
    if (d) onDone(keep ? d.last : d.from);
  };
  return (
    <div
      role="separator"
      aria-orientation={axis === "x" ? "vertical" : "horizontal"}
      aria-label={t("drawer.resize")}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(value * 100)}
      tabIndex={0}
      title={t("drawer.resize")}
      data-axis={axis}
      data-active={active ? "" : undefined}
      className={`resize-edge ${className}`}
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        e.currentTarget.setPointerCapture(e.pointerId);
        drag.current = { at: along(e), from: value, last: value };
        setActive(true);
      }}
      onPointerMove={(e) => {
        const d = drag.current;
        if (!d) return;
        d.last = d.from + along(e) - d.at;
        onLive(d.last);
      }}
      onPointerUp={() => end(true)}
      onPointerCancel={() => end(false)}
      onDoubleClick={() => onDone(undefined)}
      onKeyDown={(e) => {
        const less = axis === "x" ? "ArrowLeft" : "ArrowUp";
        const more = axis === "x" ? "ArrowRight" : "ArrowDown";
        if (e.key !== less && e.key !== more) return;
        e.preventDefault();
        e.stopPropagation();
        onDone(value + (e.key === more ? 0.02 : -0.02) * way());
      }}
    >
      <ResizeGrip />
    </div>
  );
}
