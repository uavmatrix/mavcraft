// The whole flight at a glance under the graph: flight modes, when the
// vehicle was armed, events (errors red, warnings amber) and parameter
// changes (violet diamonds). The visible range is the bright window; click
// or drag to move it, hover an event to read it, click one to put the cursor
// there.
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { eventSeverity, eventText, fmtLogTime, pinAt, pushZoom, useReview } from "../../../lib/review";
import { useReviewLayout } from "../../../lib/reviewLayout";
import { PARAM_COLOR, paramMarks } from "./graphDraw";
import { modeColor, modeName } from "./modes";

const SEV = ["#94a3b8", "var(--warn)", "var(--bad)"];

export function Timeline() {
  const { t } = useTranslation();
  const info = useReview((s) => s.info);
  const view = useReview((s) => s.view);
  const cursor = useReview((s) => s.cursor);
  const set = useReview((s) => s.set);
  const el = useRef<HTMLDivElement>(null);
  const [w, setW] = useState(0);
  const changes = useReview((s) => s.changes);
  const showParams = useReviewLayout((s) => s.paramMarks);
  const [hover, setHover] = useState<{ t: number; text: string } | null>(null);
  const dur = Math.max(info?.duration_s ?? 0, 0.001);
  const params = useMemo(() => (showParams ? paramMarks(changes, 0, dur) : []), [showParams, changes, dur]);
  const dragging = useRef(false);
  useEffect(() => {
    const e = el.current!;
    const ro = new ResizeObserver(() => setW(e.clientWidth));
    ro.observe(e);
    return () => ro.disconnect();
  }, []);
  if (!info) return null;
  const x = (tt: number) => (tt / dur) * w;
  const span = view[1] - view[0];

  /** The cursor kept at a moment, with the graph moved to show it. */
  const goTo = (tt: number) => {
    pushZoom();
    pinAt(tt);
    const a = Math.max(0, Math.min(dur - span, tt - span / 2));
    set({ view: [a, a + span] });
  };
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
          title={`${modeName(m.name, info)} ${fmtLogTime(m.t0)}–${fmtLogTime(m.t1)}`}
        >
          {x(m.t1) - x(m.t0) > 40 ? modeName(m.name, info) : ""}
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
            onMouseEnter={() => setHover({ t: e.t, text: eventText(e) })}
            onMouseLeave={() => setHover(null)}
            onMouseDown={(ev) => {
              ev.stopPropagation();
              goTo(e.t);
            }}
          />
        );
      })}
      {/* Parameter changes */}
      {params.map((m, i) => (
        <div
          key={i}
          className="absolute top-[17px] w-[7px] h-[7px] -ms-[3.5px] rotate-45 hover:scale-125"
          style={{ left: x(m.t), background: PARAM_COLOR }}
          onMouseEnter={() => setHover(m)}
          onMouseLeave={() => setHover(null)}
          onMouseDown={(ev) => {
            ev.stopPropagation();
            goTo(m.t);
          }}
          data-param-mark
        />
      ))}
      {/* View window and cursor */}
      <div className="absolute inset-y-0 border-x border-fg/50 bg-fg/[0.06] pointer-events-none" style={{ left: x(view[0]), width: Math.max(2, x(view[1]) - x(view[0])) }} />
      {cursor !== null && <div className="absolute inset-y-0 w-px bg-fg/70 pointer-events-none" style={{ left: x(cursor) }} />}
      {hover && (
        <div
          className="absolute bottom-[44px] z-20 max-w-[360px] px-2 py-1 rounded-md border border-line bg-panel text-[11px] shadow-lg pointer-events-none"
          style={{ left: Math.min(Math.max(0, x(hover.t) - 60), Math.max(0, w - 360)) }}
        >
          <span className="num text-dim me-1.5">{fmtLogTime(hover.t, true)}</span>
          {hover.text}
        </div>
      )}
    </div>
  );
}
