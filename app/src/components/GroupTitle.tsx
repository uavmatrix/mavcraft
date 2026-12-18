// A group title (Flight controls rows, gadget groups) in the style the user
// picked (lib/groupTitle.ts): "inline" and "band" are drawn inside the box at
// the start of its row (TitleInRow); "tab" and "border" stick out over the
// box's top edge, so the frame moves the box down by titleLift and draws
// TitleAbove in the room above it. TitleFields edits name, style and colour.
import { Check, Trash2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ACCENTS, accentColor, boxStyle, labelColor, type GadgetLook } from "../lib/gadgetLook";
import { TITLE_MAX, TITLE_STYLES, cleanTitle, coloredTitle, titleStyleOf, type TitleStyle } from "../lib/groupTitle";

/** What a title is drawn from (a GadgetCfg, or a group). */
export interface TitleCfg {
  title?: string;
  titleStyle?: TitleStyle;
  titleColor?: string;
  look?: GadgetLook;
}

/** The title's colour: its own pick, else the box's accent. */
const titleTint = (c: TitleCfg) => accentColor(c.titleColor) ?? "var(--primary)";
const smallCaps = "text-[9.5px] font-bold uppercase tracking-[0.09em] whitespace-nowrap truncate select-none";

/**
 * Inline and band titles, drawn first in the row. `height` is the box's inner
 * height and `inset` its padding: the band fills the height up to the box's
 * left edge (the box's rounded corner clips it).
 */
export function TitleInRow({ cfg, height, inset, onRename }: { cfg: TitleCfg; height: number; inset: number; onRename?: () => void }) {
  const title = cleanTitle(cfg.title);
  const style = titleStyleOf(cfg.titleStyle);
  if (!title || (style !== "inline" && style !== "band")) return null;
  if (style === "band") {
    const c = titleTint(cfg);
    return (
      <span
        className="inline-flex items-center self-center shrink-0 max-w-[170px] me-1 ps-2.5 pe-2.5 text-[10.5px] font-bold whitespace-nowrap truncate select-none"
        style={{ height, marginInlineStart: -inset, color: c, background: `color-mix(in oklch, ${c} 14%, transparent)`, boxShadow: `inset 3px 0 0 ${c}`, borderInlineEnd: `1px solid color-mix(in oklch, ${c} 32%, transparent)` }}
        data-group-title="band"
        onDoubleClick={onRename}
      >
        {title}
      </span>
    );
  }
  return (
    <span className={`inline-flex items-center shrink-0 h-[20px] max-w-[160px] ps-1.5 pe-2 me-0.5 border-e border-line ${smallCaps}`} style={{ color: labelColor(cfg.look) ?? "var(--dim)" }} data-group-title="inline" onDoubleClick={onRename}>
      {title}
    </span>
  );
}

/**
 * Holds room in an empty row for a tab or border title (drawn outside the row),
 * so a row fitted to its content never cuts the title off.
 */
export function TitleRoom({ cfg }: { cfg: TitleCfg }) {
  const title = cleanTitle(cfg.title);
  const style = titleStyleOf(cfg.titleStyle);
  if (!title || (style !== "tab" && style !== "border")) return null;
  return (
    <span aria-hidden className={`invisible h-[20px] max-w-[160px] ${style === "tab" ? "ps-4 pe-2" : "ps-6 pe-2"} ${smallCaps}`}>
      {title}
    </span>
  );
}

/** Tab and border titles, drawn by the frame in the titleLift px above the box (the frame is position: relative). */
export function TitleAbove({ cfg, onRename }: { cfg: TitleCfg; onRename?: () => void }) {
  const title = cleanTitle(cfg.title);
  const style = titleStyleOf(cfg.titleStyle);
  if (!title || (style !== "tab" && style !== "border")) return null;
  const box = boxStyle(cfg.look);
  if (style === "tab") {
    return (
      <span
        className={`absolute start-2.5 top-0 h-[17px] max-w-[calc(100%-20px)] px-2 inline-flex items-center rounded-t-md border border-b-0 border-line/70 ${smallCaps}`}
        style={{ background: box.background, backdropFilter: box.backdropFilter, borderColor: box.borderColor, color: labelColor(cfg.look) ?? "var(--muted)" }}
        data-group-title="tab"
        onDoubleClick={onRename}
      >
        {title}
      </span>
    );
  }
  return (
    <span
      className={`absolute start-3 top-0 z-10 h-[14px] max-w-[calc(100%-24px)] px-1.5 inline-flex items-center gap-[5px] ${smallCaps} text-fg`}
      style={{ background: "linear-gradient(transparent 50%, color-mix(in oklch, var(--panel) 96%, transparent) 50%)", color: labelColor(cfg.look) }}
      data-group-title="border"
      onDoubleClick={onRename}
    >
      <i className="w-[5px] h-[5px] rounded-full shrink-0" style={{ background: titleTint(cfg) }} />
      {title}
    </span>
  );
}

/**
 * Name, style and colour of a title, for a popover or dialog. Style and colour
 * apply at once; the name is saved when the fields close (Enter, Done, a click
 * outside), except after Escape, which leaves it as it was.
 */
export function TitleFields({ cfg, update, onDone }: { cfg: TitleCfg; update: (p: Pick<TitleCfg, "title" | "titleStyle" | "titleColor">) => void; onDone: () => void }) {
  const { t } = useTranslation();
  const [v, setV] = useState(cleanTitle(cfg.title) ?? "");
  const latest = useRef(v);
  latest.current = v;
  const keep = useRef(true);
  useEffect(() => () => void (keep.current && update({ title: cleanTitle(latest.current) })), []); // eslint-disable-line react-hooks/exhaustive-deps
  const style = titleStyleOf(cfg.titleStyle);
  const color = cfg.titleColor ?? "theme";
  return (
    <div
      className="grid gap-2.5 text-xs"
      data-title-fields
      // Escape anywhere in the fields (the name, a style, a colour, Done) leaves the name as it was.
      onKeyDown={(e) => {
        if (e.key !== "Escape") return;
        e.stopPropagation();
        keep.current = false;
        onDone();
      }}
    >
      <b className="text-[13px] font-semibold">{t("groupTitle.title")}</b>
      <input
        className="input h-7"
        autoFocus
        maxLength={TITLE_MAX}
        placeholder={t("groupTitle.placeholder")}
        value={v}
        onChange={(e) => setV(e.target.value)}
        onKeyDown={(e) => e.key === "Enter" && onDone()}
      />
      <div className="grid grid-cols-[52px_minmax(0,1fr)] items-center gap-2" data-title-style>
        <span className="text-dim">{t("groupTitle.style")}</span>
        <div className="seg w-full">
          {TITLE_STYLES.map((k) => (
            <button key={k} className="flex-1 whitespace-nowrap" data-on={style === k} title={t(`groupTitle.styleHelp.${k}`)} onClick={() => update({ titleStyle: k === "inline" ? undefined : k })}>
              {t(`groupTitle.styles.${k}`)}
            </button>
          ))}
        </div>
      </div>
      {coloredTitle(style) && (
        <div className="grid grid-cols-[52px_minmax(0,1fr)] items-center gap-2" data-title-color>
          <span className="text-dim">{t("groupTitle.color")}</span>
          <div className="flex flex-wrap gap-[5px]" role="radiogroup" aria-label={t("groupTitle.color")}>
            {ACCENTS.map((a) => {
              const on = color === a.key;
              return (
                <button
                  key={a.key}
                  role="radio"
                  aria-checked={on}
                  title={t(`gadgetLook.color.${a.key}`)}
                  aria-label={t(`gadgetLook.color.${a.key}`)}
                  onClick={() => update({ titleColor: a.key === "theme" ? undefined : a.key })}
                  className={`w-[18px] h-[18px] rounded-full grid place-items-center border ${on ? "border-fg" : "border-line"} hover:scale-110 transition-transform`}
                  style={{ background: a.color }}
                >
                  {on && <Check size={11} strokeWidth={3} className="text-black/70" />}
                </button>
              );
            })}
          </div>
        </div>
      )}
      <p className="text-[10.5px] text-dim leading-snug">{t("groupTitle.help")}</p>
      <div className="flex items-center justify-between">
        <button className="flex items-center gap-1.5 text-[11.5px] text-muted hover:text-bad disabled:opacity-40" disabled={!v.trim()} onClick={() => (setV(""), (latest.current = ""), onDone())}>
          <Trash2 size={12} />
          {t("groupTitle.clear")}
        </button>
        <button className="btn btn-primary h-7 px-4" onClick={onDone}>
          {t("gadget.btn.done")}
        </button>
      </div>
    </div>
  );
}
