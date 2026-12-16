// The whole flight at a glance under the graph: flight modes, when the
// vehicle was armed, and events (errors red, warnings amber). The visible
// range is the bright window; click or drag to move it, hover an event to
// read it, click one to put the cursor there.
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { eventSeverity, eventText, fmtLogTime, pushZoom, useReview, type LogEvent } from "../../../lib/review";

const PALETTE = ["#38bdf8", "#a3e635", "#f97316", "#e879f9", "#facc15", "#2dd4bf", "#f87171", "#818cf8", "#fb7185", "#34d399", "#fbbf24", "#60a5fa"];

const assigned = new Map<string, string>();

/** A steady colour per mode name: modes get the palette in the order first seen, so neighbours differ. */
export function modeColor(name: string): string {
  let c = assigned.get(name);
  if (!c) {
    c = PALETTE[assigned.size % PALETTE.length];
    assigned.set(name, c);
  }
  return c;
}

const SEV = ["#94a3b8", "var(--warn)", "var(--bad)"];

export function Timeline() {
  const { t } = useTranslation();
  const info = useReview((s) => s.info);
  const view = useReview((s) => s.view);
  const cursor = useReview((s) => s.cursor);
  const set = useReview((s) => s.set);
  const el = useRef<HTMLDivElement>(null);
  const [w, setW] = useState(0);
  const [hover, setHover] = useState<LogEvent | null>(null);
  const dragging = useRef(false);
  useEffect(() => {
    const e = el.current!;
    const ro = new ResizeObserver(() => setW(e.clientWidth));
    ro.observe(e);
    return () => ro.disconnect();
  }, []);
  if (!info) return null;
  const dur = Math.max(info.duration_s, 0.001);
  const x = (tt: number) => (tt / dur) * w;
  const span = view[1] - view[0];

  const moveTo = (px: number) => {
    const c = (px / w) * dur;
    let a = c - span / 2;
    a = Math.max(0, Math.min(dur - span, a));
    set({ view: [a, a + span] });
  };

  return (
    <div
      ref={el}
      className="relative h-[42px] shrink-0 border-t border-line bg-panel select-none cursor-pointer"
      onMouseDown={(e) => {
        dragging.current = true;
        moveTo(e.nativeEvent.offsetX);
      }}
      onMouseMove={(e) => dragging.current && moveTo(e.nativeEvent.offsetX)}
      onMouseUp={() => (dragging.current = false)}
      onMouseLeave={() => {
        dragging.current = false;
        setHover(null);
      }}
    >
      {/* Modes */}
      {info.modes.map((m, i) => (
        <div
          key={i}
          className="absolute top-1 h-[14px] overflow-hidden text-[10px] leading-[14px] px-1 text-black/80 font-medium whitespace-nowrap"
          style={{ left: x(m.t0), width: Math.max(1, x(m.t1) - x(m.t0)), background: modeColor(m.name), opacity: 0.85 }}
          title={`${t(`mode.${m.name}`, { defaultValue: m.name })} ${fmtLogTime(m.t0)}–${fmtLogTime(m.t1)}`}
        >
          {x(m.t1) - x(m.t0) > 40 ? t(`mode.${m.name}`, { defaultValue: m.name }) : ""}
        </div>
      ))}
      {/* Armed */}
      {info.armed.map((a, i) => (
        <div key={i} className="absolute top-[19px] h-[3px] rounded-full bg-primary" style={{ left: x(a[0]), width: Math.max(2, x(a[1]) - x(a[0])) }} title={t("review.timeline.armed")} />
      ))}
      {/* Events */}
      {info.events.map((e, i) => {
        const sev = eventSeverity(e);
        return (
          <div
            key={i}
            className="absolute top-[25px] w-[3px] h-[13px] -ms-[1px] rounded-sm hover:scale-y-125"
            style={{ left: x(e.t), background: SEV[sev], opacity: sev ? 1 : 0.55 }}
            onMouseEnter={() => setHover(e)}
            onMouseLeave={() => setHover(null)}
            onMouseDown={(ev) => {
              ev.stopPropagation();
              pushZoom();
              set({ cursor: e.t, view: [Math.max(0, Math.min(dur - span, e.t - span / 2)), Math.max(0, Math.min(dur - span, e.t - span / 2)) + span] });
            }}
          />
        );
      })}
      {/* View window and cursor */}
      <div className="absolute inset-y-0 border-x border-fg/50 bg-fg/[0.06] pointer-events-none" style={{ left: x(view[0]), width: Math.max(2, x(view[1]) - x(view[0])) }} />
      {cursor !== null && <div className="absolute inset-y-0 w-px bg-fg/70 pointer-events-none" style={{ left: x(cursor) }} />}
      {hover && (
        <div
          className="absolute bottom-[44px] z-20 max-w-[360px] px-2 py-1 rounded-md border border-line bg-panel text-[11px] shadow-lg pointer-events-none"
          style={{ left: Math.min(Math.max(0, x(hover.t) - 60), Math.max(0, w - 360)) }}
        >
          <span className="num text-dim me-1.5">{fmtLogTime(hover.t, true)}</span>
          {eventText(hover)}
        </div>
      )}
    </div>
  );
}
