// The OSD preview: a sample video frame with the screen's character grid and
// its items, which can be dragged cell by cell. Positions are cells (the
// firmware's OSDn_<ITEM>_X/_Y), never pixels.
import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { clampPos, itemSpan, type Grid, type OsdItem } from "../../../lib/osd";

interface Props {
  items: OsdItem[];
  grid: Grid;
  selected: string | null;
  onSelect: (key: string | null) => void;
  /** Called with the new cell while dragging and on keyboard nudges. */
  onMove: (it: OsdItem, x: number, y: number) => void;
  onHide: (it: OsdItem) => void;
  showGrid: boolean;
  /** Overlapping items, drawn with a warning outline. */
  clash: Set<string>;
  /** HD (MSP DisplayPort above 30 columns) previews on 16:9, analog on 4:3. */
  wide: boolean;
  /** Smaller, read-only thumbnail. */
  thumb?: boolean;
  /** An item's display name. */
  nameOf: (key: string) => string;
}

/** One shown item, as plain DOM (called as a function, not a component). */
function itemEl(
  it: OsdItem,
  g: Grid,
  sel: boolean,
  clash: boolean,
  label: string,
  thumb: boolean,
  down: (e: React.PointerEvent, it: OsdItem) => void,
) {
  const span = itemSpan(it);
  const left = `${(span.start / g.cols) * 100}%`;
  const top = `${(it.y / g.rows) * 100}%`;
  const cellH = `${100 / g.rows}%`;
  let text = it.sample;
  if (it.key === "HORIZON") {
    // Drawn centred on its cell, nine cells wide.
    return (
      <div
        key={it.key}
        data-osd={it.key}
        className={`osd-it osd-widget ${sel ? "osd-sel" : ""}`}
        style={{ left, top, width: `${(span.width / g.cols) * 100}%`, height: cellH }}
        onPointerDown={thumb ? undefined : (e) => down(e, it)}
        title={label}
      >
        <i className="osd-horizon" />
      </div>
    );
  }
  if (it.key === "CRSSHAIR") text = "-+-";
  if (it.key === "SIDEBARS") text = "|";
  return (
    <div
      key={it.key}
      data-osd={it.key}
      className={`osd-it ${sel ? "osd-sel" : ""} ${clash ? "osd-clash" : ""}`}
      style={{ left, top, width: `${(span.width / g.cols) * 100}%`, height: cellH }}
      onPointerDown={thumb ? undefined : (e) => down(e, it)}
      title={label}
    >
      {[...text].map((c, i) => (
        // One character per cell, as the OSD draws them.
        <span key={i} className="osd-ch">
          {c}
        </span>
      ))}
    </div>
  );
}

export function OsdCanvas({ items, grid, selected, onSelect, onMove, onHide, showGrid, clash, wide, thumb = false, nameOf }: Props) {
  const { t } = useTranslation();
  const box = useRef<HTMLDivElement>(null);
  // Where in the item the pointer grabbed it, in cells.
  const grab = useRef<{ key: string; dx: number; dy: number } | null>(null);
  const [dragging, setDragging] = useState(false);

  const cellAt = (e: { clientX: number; clientY: number }) => {
    const r = box.current!.getBoundingClientRect();
    return { cx: ((e.clientX - r.left) / r.width) * grid.cols, cy: ((e.clientY - r.top) / r.height) * grid.rows };
  };

  const down = (e: React.PointerEvent, it: OsdItem) => {
    e.preventDefault();
    e.stopPropagation();
    box.current?.focus();
    onSelect(it.key);
    const { cx, cy } = cellAt(e);
    grab.current = { key: it.key, dx: cx - it.x, dy: cy - it.y };
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    setDragging(true);
  };

  const move = (e: React.PointerEvent) => {
    const g = grab.current;
    if (!g) return;
    const it = items.find((i) => i.key === g.key);
    if (!it) return;
    const { cx, cy } = cellAt(e);
    const pos = clampPos(Math.floor(cx - g.dx + 0.5), Math.floor(cy - g.dy + 0.5), grid);
    if (pos.x !== it.x || pos.y !== it.y) onMove(it, pos.x, pos.y);
  };

  const up = () => {
    grab.current = null;
    setDragging(false);
  };

  const key = (e: React.KeyboardEvent) => {
    const it = items.find((i) => i.key === selected);
    if (!it) return;
    const step = e.shiftKey ? 5 : 1;
    const d: Record<string, [number, number]> = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] };
    if (d[e.key]) {
      e.preventDefault();
      const pos = clampPos(it.x + d[e.key][0], it.y + d[e.key][1], grid);
      onMove(it, pos.x, pos.y);
    } else if (e.key === "Delete" || e.key === "Backspace") {
      e.preventDefault();
      onHide(it);
    } else if (e.key === "Escape") {
      onSelect(null);
    }
  };

  const sel = items.find((i) => i.key === selected && i.en);
  return (
    <div
      ref={box}
      tabIndex={thumb ? -1 : 0}
      className={`osd-frame ${thumb ? "osd-thumb" : ""} ${dragging ? "cursor-grabbing" : ""}`}
      style={{ aspectRatio: wide ? "16 / 9" : "4 / 3", ["--osd-rows" as string]: grid.rows, ["--osd-cols" as string]: grid.cols }}
      onPointerMove={thumb ? undefined : move}
      onPointerUp={thumb ? undefined : up}
      onPointerCancel={thumb ? undefined : up}
      onPointerDown={thumb ? undefined : () => onSelect(null)}
      onKeyDown={thumb ? undefined : key}
      aria-label={thumb ? undefined : t("osd.canvas")}
    >
      <div className="osd-scene" aria-hidden />
      {showGrid && !thumb && <div className="osd-grid" style={{ backgroundSize: `${100 / grid.cols}% ${100 / grid.rows}%` }} aria-hidden />}
      {items
        .filter((i) => i.en)
        .map((it) => itemEl(it, grid, it.key === selected, clash.has(it.key), nameOf(it.key), thumb, down))}
      {sel && !thumb && (
        <span
          className="osd-tag"
          style={{ left: `${((itemSpan(sel).start + itemSpan(sel).width) / grid.cols) * 100}%`, top: `${(sel.y / grid.rows) * 100}%`, height: `${100 / grid.rows}%` }}
        >
          <b>{nameOf(sel.key)}</b>
          <span className="num">
            {sel.x},{sel.y}
          </span>
        </span>
      )}
    </div>
  );
}
