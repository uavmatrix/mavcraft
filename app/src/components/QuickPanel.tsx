// Quick values gadget: big numbers for values the user picked, usually pinned
// from the Status drawer. Values are written to the DOM ten times a second from
// one loop, so telemetry never re-renders React. Everything is on the
// right-click menu: change or remove a value, add one, columns, lock, remove.
import { useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { Columns3, ExternalLink, ListTree, Lock, Palette, LockOpen, Plus, Star, Trash2, X } from "lucide-react";
import { field, fieldLabel, fmtValue, hasName, isMav, level, type Level } from "../lib/fields";
import { live, type GadgetCfg } from "../lib/store";
import { QUICK_MAX_COLS, quickCols, quickRows } from "../lib/quickValues";
import { MenuBox, Item, Sep } from "./GadgetMenu";
import { setStyle, setText } from "../lib/domWrite";

const COLORS: Record<Level, string> = { ok: "" /* fine: none, so Appearance can colour it */, warn: "var(--warn)", crit: "var(--bad)" };

export type QuickMenuAt = { x: number; y: number; i?: number };

export interface QuickFrame {
  /** Open the gadget appearance panel. */
  appearance: () => void;
  popOut?: () => void;
  toggleLock: () => void;
  remove: () => void;
  /** Open the value picker: to replace value `i`, or to add one. */
  pick: (i?: number) => void;
  removeValue: (i: number) => void;
  setCols: (cols: number | undefined) => void;
}

/** On a tile a raw field we don't name shows just its field; the message is in the tooltip. */
const tileLabel = (t: TFunction, k: string) => (isMav(k) && !hasName(k) ? k.slice(k.lastIndexOf(".") + 1) : fieldLabel(t, k));

export function QuickPanel({
  g,
  frame,
  menu,
  setMenu,
  returnFocus,
}: {
  g: GadgetCfg;
  frame: QuickFrame;
  menu: QuickMenuAt | null;
  setMenu: (m: QuickMenuAt | null) => void;
  returnFocus: () => void;
}) {
  const { t } = useTranslation();
  const keys = g.fields ?? [];
  const n = keys.length;
  const cols = quickCols(n, g.cols);
  const rows = quickRows(n, cols);
  const tileW = g.w / cols;
  const tileH = g.h / rows;
  const size = Math.max(14, Math.min(tileH * 0.44, tileW * 0.2));
  const values = useRef<(HTMLSpanElement | null)[]>([]);

  // One loop for every value, at 10 Hz: plenty for reading, light on the CPU.
  useEffect(() => {
    const fields = keys.map((k) => field(k));
    const draw = () => {
      const tel = live.t;
      fields.forEach((f, i) => {
        const el = values.current[i];
        if (!el) return;
        const v = tel || isMav(f.key) ? f.get(tel!) : NaN;
        const s = fmtValue(v, f.decimals);
        setText(el, s);
        setStyle(el, "color", COLORS[level(v, f.bad, f.warn, f.crit)]);
      });
    };
    draw();
    const id = setInterval(draw, 100);
    return () => clearInterval(id);
    // keys is a new array each render; its content is what matters.
  }, [keys.join("\n")]);

  const openAt = (e: React.MouseEvent, i?: number) => {
    e.preventDefault();
    e.stopPropagation();
    setMenu({ x: e.clientX, y: e.clientY, i });
  };

  return (
    <>
      {n === 0 ? (
        <button className="h-full w-full flex flex-col items-center justify-center gap-1 text-dim hover:text-fg text-[11px] px-3 text-center" onClick={() => frame.pick()}>
          <Star size={14} />
          {t("status.quick.empty")}
        </button>
      ) : (
        <div className="h-full grid" style={{ gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))`, gridTemplateRows: `repeat(${rows}, minmax(0, 1fr))` }}>
          {keys.map((k, i) => {
            const f = field(k);
            const lastCol = i % cols === cols - 1;
            const lastRow = Math.floor(i / cols) === rows - 1;
            return (
              <div
                key={k}
                className={`quick-tile min-w-0 flex flex-col justify-center px-3 ${lastCol ? "" : "border-e"} ${lastRow ? "" : "border-b"} border-line/50`}
                title={isMav(k) ? k.slice(4) : undefined}
                onContextMenu={(e) => openAt(e, i)}
              >
                <span className="text-[9.5px] uppercase tracking-[0.07em] text-dim truncate" data-gl="label">
                  {tileLabel(t, k)}
                </span>
                <span className="flex items-baseline gap-1 leading-none min-w-0">
                  <span
                    ref={(el) => {
                      values.current[i] = el;
                    }}
                    className="num font-semibold truncate"
                    style={{ fontSize: size }}
                    data-gl="value"
                  >
                    —
                  </span>
                  {f.unit && (
                    <span className="text-muted text-[10.5px] shrink-0" data-gl="unit">
                      {f.unit}
                    </span>
                  )}
                </span>
              </div>
            );
          })}
        </div>
      )}
      {menu && <QuickMenu g={g} at={menu} frame={frame} onClose={() => setMenu(null)} returnFocus={returnFocus} />}
    </>
  );
}

function QuickMenu({ g, at, frame, onClose, returnFocus }: { g: GadgetCfg; at: QuickMenuAt; frame: QuickFrame; onClose: () => void; returnFocus: () => void }) {
  const { t } = useTranslation();
  const run = (f: () => void) => () => {
    onClose();
    f();
  };
  const n = g.fields?.length ?? 0;
  const key = at.i !== undefined ? g.fields?.[at.i] : undefined;
  const cols = quickCols(n, g.cols);
  return (
    <MenuBox at={at} label={t("status.quick.title")} onClose={onClose} returnFocus={returnFocus}>
      {key !== undefined && (
        <>
          <div className="px-3 pt-1.5 pb-1 text-[10px] font-semibold uppercase tracking-wider text-dim truncate">{fieldLabel(t, key)}</div>
          <Item icon={ListTree} onClick={run(() => frame.pick(at.i))}>
            {t("gadget.changeValue")}
          </Item>
          <Item icon={X} onClick={run(() => frame.removeValue(at.i!))}>
            {t("status.quick.removeValue")}
          </Item>
          <Sep />
        </>
      )}
      <Item icon={Plus} onClick={run(() => frame.pick())}>
        {t("status.quick.addValue")}
      </Item>
      <div className="px-3 pt-2 pb-1 text-[10px] font-semibold uppercase tracking-wider text-dim flex items-center gap-1.5">
        <Columns3 size={11} />
        {t("gadget.btn.columns")}
      </div>
      <div className="px-2 pb-1">
        <div className="seg w-full" role="group" aria-label={t("gadget.btn.columns")}>
          {Array.from({ length: QUICK_MAX_COLS }, (_, i) => i + 1).map((c) => (
            <button
              key={c}
              role="menuitemradio"
              aria-checked={cols === c}
              className="flex-1"
              data-on={cols === c}
              tabIndex={-1}
              disabled={c > Math.max(1, n)}
              onClick={() => cols !== c && frame.setCols(c)}
            >
              {c}
            </button>
          ))}
        </div>
      </div>
      <Sep />
      <Item icon={Palette} onClick={run(frame.appearance)}>
        {t("gadgetLook.open")}
      </Item>
      {frame.popOut && (
        <Item icon={ExternalLink} onClick={run(frame.popOut)}>
          {t("gadget.popOut")}
        </Item>
      )}
      <Item icon={g.locked ? LockOpen : Lock} onClick={run(frame.toggleLock)}>
        {g.locked ? t("gadget.unlock") : t("gadget.lock")}
      </Item>
      <Sep />
      <Item icon={Trash2} danger onClick={run(frame.remove)}>
        {t("status.quick.remove")}
        <span className="kbd ms-auto">Del</span>
      </Item>
    </MenuBox>
  );
}
