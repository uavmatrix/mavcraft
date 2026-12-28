// How a gadget looks: background, text brightness and size, accent colour and,
// for graphs, dials and bars, the axis text, grid and trace. Every key is
// optional; a missing key keeps the built-in look, so old gadgets are unchanged.
import type { CSSProperties } from "react";
import type { GadgetCfg, GadgetKind } from "./store";

export interface GadgetLook {
  /** Background opacity, 0–100. */
  bg?: number;
  /** Frosted glass blur behind the background. */
  blur?: boolean;
  border?: boolean;
  shadow?: boolean;
  /** Show the value's name (and unit). */
  label?: boolean;
  /** Name text brightness, 0–100 (white at 100). */
  labelAlpha?: number;
  /** Value text brightness, 0–100. */
  valueAlpha?: number;
  /** Dark outline around text and lines, to read on a see-through background. */
  outline?: boolean;
  /** Every text in the gadget, % of normal; the part sizes below multiply it. */
  textScale?: number;
  /** Title (the gadget's heading, panels only), % of normal. */
  titleScale?: number;
  /** Title brightness, 0–100. */
  titleAlpha?: number;
  /** Names (field and button names), % of normal. */
  labelScale?: number;
  /** Value text size, % of normal. */
  valueScale?: number;
  /** Value weight, 400 (regular) to 700 (bold). */
  valueWeight?: number;
  /** Value font: the tabular mono or the app's sans. */
  valueFont?: "mono" | "sans";
  /** Draw plain values in the accent colour (warning colours stay). */
  valueTint?: boolean;
  /** Small details: units, cell voltages, min/max, hints, % of normal. */
  detailScale?: number;
  /** Accent colour key from ACCENTS. */
  accent?: string;
  /** Graph and dial: show the scale numbers. */
  axes?: boolean;
  /** Scale numbers brightness, 0–100. */
  axisAlpha?: number;
  /** Graph: scale number size, px. */
  axisSize?: number;
  /** Grid lines, dial and bar track brightness, 0–100. */
  gridAlpha?: number;
  /** Graph: trace width, px. */
  lineWidth?: number;
  /** Graph: fill under the trace, 0–100. */
  fill?: number;
  // Buttons (Control panels and Flight controls rows). 0 or unset = the built-in size.
  /** Button height, px. Control panel: 0 fills the panel; set, the panel fits its rows. */
  btnHeight?: number;
  /** Button width, px. Flight controls: the narrowest a button gets. Control panel: 0 fills the panel; set, the panel fits its columns. */
  btnWidth?: number;
  /** Space inside a button, left and right of its face, px. */
  btnPadX?: number;
  /** Space between buttons, px. */
  btnGap?: number;
  /** Space between the buttons and the gadget's edge, px. */
  btnInset?: number;
  /** Corner rounding, px. */
  btnRadius?: number;
  /** Border width, px. */
  btnBorder?: number;
  /** Icon size, px (0 = built-in). */
  btnIcon?: number;
  /** What a button face shows. */
  btnFace?: BtnFace;
}

/** auto: the built-in choice (a control panel picks by cell size); row: icon beside text; stack: icon over text. */
export type BtnFace = "auto" | "row" | "stack" | "icon" | "text";
export const BTN_FACES: BtnFace[] = ["auto", "row", "stack", "icon", "text"];
export const BTN_KEYS = ["btnHeight", "btnWidth", "btnPadX", "btnGap", "btnInset", "btnRadius", "btnBorder", "btnIcon", "btnFace"] as const satisfies readonly (keyof GadgetLook)[];
/** Gadgets made of buttons. */
export const hasButtons = (k: GadgetKind) => k === "buttons" || k === "flight";

/** The built-in look, as the controls show it when a key is unset. */
export const LOOK_DEFAULTS = {
  bg: 82,
  blur: true,
  border: true,
  shadow: true,
  label: true,
  outline: false,
  labelAlpha: 45,
  valueAlpha: 100,
  textScale: 100,
  titleScale: 100,
  titleAlpha: 45,
  labelScale: 100,
  valueScale: 100,
  valueWeight: 600,
  valueFont: "mono",
  valueTint: false,
  detailScale: 100,
  axes: true,
  axisAlpha: 45,
  axisSize: 9,
  gridAlpha: 10,
  lineWidth: 1.5,
  fill: 30,
} satisfies Required<Omit<GadgetLook, "accent" | (typeof BTN_KEYS)[number]>>;

/** Value weights offered, as CSS font-weight. */
export const WEIGHTS = [400, 500, 600, 700] as const;

export const LOOK_RANGES = {
  bg: [0, 100, 1],
  labelAlpha: [0, 100, 1],
  valueAlpha: [10, 100, 1],
  textScale: [50, 250, 5],
  titleScale: [50, 250, 5],
  titleAlpha: [0, 100, 1],
  labelScale: [50, 250, 5],
  valueScale: [50, 250, 5],
  detailScale: [50, 250, 5],
  axisAlpha: [0, 100, 1],
  axisSize: [7, 16, 1],
  gridAlpha: [0, 60, 1],
  lineWidth: [0.5, 5, 0.5],
  fill: [0, 100, 1],
  btnHeight: [0, 120, 1],
  btnWidth: [0, 240, 2],
  btnPadX: [0, 32, 1],
  btnGap: [0, 32, 1],
  btnInset: [0, 32, 1],
  btnRadius: [0, 32, 1],
  btnBorder: [0, 4, 1],
  btnIcon: [0, 48, 1],
} as const;

/** The built-in button sizes of each kind, as the controls show them when a key is unset (0 = auto / fill). */
export const BTN_DEFAULTS: Record<"buttons" | "flight", Record<Exclude<(typeof BTN_KEYS)[number], "btnFace">, number>> = {
  flight: { btnHeight: 0, btnWidth: 0, btnPadX: 8, btnGap: 4, btnInset: 5, btnRadius: 7, btnBorder: 1, btnIcon: 0 },
  buttons: { btnHeight: 0, btnWidth: 0, btnPadX: 6, btnGap: 6, btnInset: 6, btnRadius: 9, btnBorder: 1, btnIcon: 0 },
};
/** Keys whose 0 means "auto" (fill the panel, or the built-in size). */
export const BTN_AUTO = new Set<string>(["btnHeight", "btnWidth", "btnIcon"]);

/** A button gadget's sizes with defaults filled in; height, width and icon are null when auto. */
export interface BtnSizes {
  h: number | null;
  w: number | null;
  padX: number;
  gap: number;
  inset: number;
  radius: number;
  border: number;
  icon: number | null;
  face: BtnFace;
}
export function btnSizes(l: GadgetLook | undefined, kind: "buttons" | "flight"): BtnSizes {
  const d = BTN_DEFAULTS[kind];
  const n = (k: keyof typeof d) => {
    const v = l?.[k];
    return typeof v === "number" && Number.isFinite(v) ? v : d[k];
  };
  const auto = (k: "btnHeight" | "btnWidth" | "btnIcon", min: number) => {
    const v = n(k);
    return v > 0 ? Math.max(min, v) : null;
  };
  return {
    h: auto("btnHeight", 12),
    w: auto("btnWidth", 12),
    padX: n("btnPadX"),
    gap: n("btnGap"),
    inset: n("btnInset"),
    radius: n("btnRadius"),
    border: n("btnBorder"),
    icon: auto("btnIcon", 6),
    face: l?.btnFace && BTN_FACES.includes(l.btnFace) ? l.btnFace : "auto",
  };
}

/** Whether any button key is set (shows "Reset buttons"). */
export const hasBtnLook = (l: GadgetLook | undefined) => !!l && BTN_KEYS.some((k) => l[k] !== undefined);

/** Built-in height of a Flight controls button for its face. */
/** Built-in height of a Flight controls button: room for its icon and its text (16 px line at 100 %, zoomed by `k`). */
const flightAutoH = (face: BtnFace, icon: number, k = 1) => {
  const line = Math.ceil(16 * k);
  return face === "stack" ? Math.max(40, icon + 28, icon + line + 12) : Math.max(26, icon + 10, line + 10);
};
/** Zoom of a Flight controls button's text: the gadget's label and value sizes (All text too), times the button's own %. */
const flightTextK = (l: GadgetLook | undefined, own?: BtnSize) => Math.max(partScale(l, "labelScale"), partScale(l, "valueScale")) * (own?.text ? own.text / 100 : 1);

/** Height of one Flight controls button. */
export const flightBtnH = (l: GadgetLook | undefined) => {
  const b = btnSizes(l, "flight");
  return b.h ?? flightAutoH(b.face, b.icon ?? 13, flightTextK(l));
};

/**
 * A Flight controls button's own height: the one set for it, or what its own
 * face, icon or text size needs when taller than the row's buttons. 0 when it
 * has none of these.
 */
export function flightOwnH(s: BtnSize | undefined, l: GadgetLook | undefined): number {
  if (!s) return 0;
  if (s.h) return s.h;
  if (s.face === undefined && !s.icon && !s.text) return 0;
  const b = btnSizes(l, "flight");
  if (b.h !== null) return 0;
  const auto = flightAutoH(s.face ?? b.face, s.icon ?? b.icon ?? 13, flightTextK(l, s));
  return auto > flightBtnH(l) ? auto : 0;
}
/** Height of a Flight controls row (without its title): the buttons (or the tallest one with its own height) plus the edge above and below. */
export const flightRowH = (l: GadgetLook | undefined, tallest = 0) => Math.max(flightBtnH(l), tallest) + 2 * btnSizes(l, "flight").inset;

/**
 * Inline style for one button's own size over the gadget's: its height and
 * width (Flight controls), text size (scales the gadget's label and value
 * sizes) and its cell span (control panel).
 */
export function ownSizeStyle(s: BtnSize | undefined, l: GadgetLook | undefined, where: "buttons" | "flight"): CSSProperties {
  if (!s) return {};
  const st: Record<string, string | number> = {};
  if (where === "flight") {
    const h = flightOwnH(s, l);
    if (h) st.height = h;
    if (s.w) st.width = s.w;
  } else {
    if (s.cols) st.gridColumn = `span ${s.cols}`;
    if (s.rows) st.gridRow = `span ${s.rows}`;
  }
  if (s.text) {
    st["--gl-label"] = partScale(l, "labelScale") * (s.text / 100);
    st["--gl-value"] = partScale(l, "valueScale") * (s.text / 100);
    st["--gl-detail"] = partScale(l, "detailScale") * (s.text / 100);
  }
  return st as CSSProperties;
}

/** Inline style for one button: only what the user changed, so an untouched gadget looks as before. */
export function btnStyle(l: GadgetLook | undefined, kind: "buttons" | "flight"): CSSProperties {
  // Bigger text makes a Flight controls button taller even with no button setting.
  if (!hasBtnLook(l)) return kind === "flight" && flightTextK(l) !== 1 ? { height: flightBtnH(l) } : {};
  const b = btnSizes(l, kind);
  const st: Record<string, string | number> = {};
  if (kind === "flight") st.height = flightBtnH(l);
  if (b.w !== null && kind === "flight") st.minWidth = b.w;
  if (l?.btnPadX !== undefined) st["--ab-px"] = `${b.padX}px`;
  if (l?.btnRadius !== undefined) st.borderRadius = b.radius;
  if (l?.btnBorder !== undefined) st.borderWidth = b.border;
  return st as CSSProperties;
}

/**
 * A control panel's size when its buttons have a set height or width: the
 * panel fits its rows or columns. Null where the buttons fill the panel.
 */
export function panelFixedSize(l: GadgetLook | undefined, cols: number, rows: number, title: boolean): { w: number | null; h: number | null } {
  const b = btnSizes(l, "buttons");
  // The gadget box's 1px border on each side sits outside the content.
  const frame = 2;
  return {
    w: b.w === null ? null : Math.ceil(frame + 2 * b.inset + cols * b.w + (cols - 1) * b.gap),
    h: b.h === null ? null : Math.ceil(frame + 2 * b.inset + panelTitleH(l, title) + rows * b.h + (rows - 1) * b.gap),
  };
}

/**
 * What to store for a control panel against its fitted size (`fixed`, from
 * set button sizes): the fitted width/height, keeping the panel's own size in
 * `fitFrom` the first time a side is fitted and giving it back once that side
 * no longer is (Reset, or the size cleared). Null when nothing changes.
 */
export function fitPatch(
  cfg: { w: number; h: number; fitFrom?: { w?: number; h?: number } },
  fixed: { w: number | null; h: number | null } | null,
): { w?: number; h?: number; fitFrom?: { w?: number; h?: number } } | null {
  const from: { w?: number; h?: number } = { ...cfg.fitFrom };
  const out: { w?: number; h?: number; fitFrom?: { w?: number; h?: number } } = {};
  for (const k of ["w", "h"] as const) {
    const f = fixed?.[k] ?? null;
    if (f !== null) {
      if (from[k] === undefined) from[k] = cfg[k];
      if (cfg[k] !== f) out[k] = f;
    } else if (from[k] !== undefined) {
      if (cfg[k] !== from[k]) out[k] = from[k];
      delete from[k];
    }
  }
  const was = cfg.fitFrom ?? {};
  if (from.w !== was.w || from.h !== was.h) out.fitFrom = from.w === undefined && from.h === undefined ? undefined : from;
  return Object.keys(out).length ? out : null;
}

/** Height a control panel's heading takes, grown with Title size and All text (its text is zoomed). */
export const panelTitleH = (l: GadgetLook | undefined, title: boolean) => (title ? 18 * partScale(l, "titleScale") : 0);

/** Accent colours. "theme" is the app's orange; the rest read on dark and light maps. */
export const ACCENTS: { key: string; color: string }[] = [
  { key: "theme", color: "var(--primary)" },
  { key: "blue", color: "oklch(0.66 0.17 250)" },
  { key: "cyan", color: "oklch(0.76 0.13 210)" },
  { key: "green", color: "oklch(0.72 0.18 150)" },
  { key: "lime", color: "oklch(0.85 0.19 125)" },
  { key: "yellow", color: "oklch(0.86 0.17 95)" },
  { key: "red", color: "oklch(0.64 0.22 25)" },
  { key: "pink", color: "oklch(0.7 0.2 350)" },
  { key: "purple", color: "oklch(0.64 0.2 300)" },
  { key: "white", color: "var(--fg)" },
];

export const accentColor = (key: string | undefined) => ACCENTS.find((a) => a.key === key && key !== "theme")?.color;

/** The value gadgets: they have a name, a value and (most) a scale. */
export const VALUE_KINDS: GadgetKind[] = ["dial", "readout", "bar", "spark"];
export const hasText = (k: GadgetKind) => VALUE_KINDS.includes(k);
export const hasScale = (k: GadgetKind) => k === "dial" || k === "spark";
export const hasTrack = (k: GadgetKind) => k === "dial" || k === "bar" || k === "spark";
export const isGraph = (k: GadgetKind) => k === "spark";
/** Panels with a heading line. */
export const hasTitle = (k: GadgetKind) => k === "buttons" || k === "battery" || k === "payload" || k === "delivery" || k === "proximity" || k === "dive" || k === "weather";
/** Gadgets that show values (the button panel only has buttons). */
export const hasValues = (k: GadgetKind) => k !== "buttons";
/** Gadgets with small detail text besides names and values. */
export const hasDetails = (k: GadgetKind) => k !== "bar";

/** The foreground colour at a brightness, 0–100. */
export const fgAt = (pct: number) => `color-mix(in oklch, var(--fg) ${Math.max(0, Math.min(100, pct))}%, transparent)`;

const pct = (v: number | undefined) => (v ?? 100) / 100;
/** Size factor of one text part: the part's own size times "all text". */
export const partScale = (l: GadgetLook | undefined, part: "titleScale" | "labelScale" | "valueScale" | "detailScale") => pct(l?.textScale) * pct(l?.[part]);

/**
 * Text variables for the panels, which tag their text with data-gl
 * (title / label / value / unit / detail) and are sized by styles.css. Only
 * what differs from the built-in look is set, so an untouched gadget is
 * exactly as before.
 */
function textVars(l: GadgetLook | undefined): Record<string, string | number> {
  if (!l) return {};
  const v: Record<string, string | number> = {};
  const z = (name: string, part: Parameters<typeof partScale>[1]) => {
    const f = partScale(l, part);
    if (f !== 1) v[name] = f;
  };
  z("--gl-title", "titleScale");
  z("--gl-label", "labelScale");
  z("--gl-value", "valueScale");
  z("--gl-detail", "detailScale");
  if (l.titleAlpha !== undefined) v["--gl-title-c"] = fgAt(l.titleAlpha);
  if (l.labelAlpha !== undefined) v["--gl-label-c"] = fgAt(l.labelAlpha);
  if (l.valueAlpha !== undefined) v["--gl-value-o"] = l.valueAlpha / 100;
  if (l.valueWeight !== undefined) v["--gl-value-w"] = l.valueWeight;
  return v;
}

/** Switches on the gadget box for the text rules in styles.css that have no neutral default. */
export function boxAttrs(l: GadgetLook | undefined, kind: GadgetKind): Record<string, string | undefined> {
  const on = (b: boolean) => (b ? "" : undefined);
  return {
    "data-gl-tc": on(l?.titleAlpha !== undefined),
    "data-gl-lc": on(l?.labelAlpha !== undefined),
    "data-gl-vo": on(l?.valueAlpha !== undefined),
    "data-gl-vw": on(l?.valueWeight !== undefined),
    "data-gl-font": l?.valueFont,
    "data-gl-tint": on(!!l?.valueTint),
    // Value gadgets outline their whole content instead (contentStyle).
    "data-gl-outline": on(!!l?.outline && !VALUE_KINDS.includes(kind)),
  };
}

/** Style for the gadget's background box. */
export function boxStyle(l: GadgetLook | undefined): CSSProperties {
  const bg = l?.bg ?? LOOK_DEFAULTS.bg;
  const accent = accentColor(l?.accent);
  return {
    ...(textVars(l) as CSSProperties),
    background: `color-mix(in oklch, var(--panel) ${bg}%, transparent)`,
    backdropFilter: (l?.blur ?? true) && bg > 0 ? "blur(6px)" : "none",
    borderColor: (l?.border ?? true) ? undefined : "transparent",
    boxShadow: (l?.shadow ?? true) ? undefined : "none",
    // Children draw the accent with var(--primary).
    ...(accent ? ({ "--primary": accent } as CSSProperties) : {}),
  };
}

/** Name text colour, or undefined to keep the built-in dim grey. */
export const labelColor = (l: GadgetLook | undefined) => (l?.labelAlpha === undefined ? undefined : fgAt(l.labelAlpha));
export const axisColor = (l: GadgetLook | undefined) => (l?.axisAlpha === undefined ? undefined : fgAt(l.axisAlpha));
export const gridColor = (l: GadgetLook | undefined) => (l?.gridAlpha === undefined ? undefined : fgAt(l.gridAlpha));
/** Style for the gadget's content: an outline that keeps text readable over a busy map. */
export const contentStyle = (l: GadgetLook | undefined): CSSProperties | undefined =>
  l?.outline ? { filter: "drop-shadow(0 0 1px rgba(0,0,0,.95)) drop-shadow(0 1px 2px rgba(0,0,0,.8))" } : undefined;
export const valueScale = (l: GadgetLook | undefined) => partScale(l, "valueScale");
export const labelScale = (l: GadgetLook | undefined) => partScale(l, "labelScale");
export const detailScale = (l: GadgetLook | undefined) => partScale(l, "detailScale");
export const valueOpacity = (l: GadgetLook | undefined) => (l?.valueAlpha ?? 100) / 100;

/** Drop keys equal to the default, so a reset gadget stores nothing. */
export function cleanLook(l: GadgetLook): GadgetLook | undefined {
  const out: GadgetLook = {};
  for (const [k, v] of Object.entries(l) as [keyof GadgetLook, unknown][]) {
    if (v === undefined) continue;
    // Weight and font stay even at the default: unset keeps each part's own built-in style.
    if (k === "btnFace" && v === "auto") continue;
    // Same for title and name brightness: unset keeps parts that are bright by default (button labels, some titles) bright.
    const keep = k === "valueWeight" || k === "valueFont" || k === "titleAlpha" || k === "labelAlpha";
    if (k === "accent" ? v === "theme" : !keep && v === (LOOK_DEFAULTS as Record<string, unknown>)[k]) continue;
    (out as Record<string, unknown>)[k] = v;
  }
  return Object.keys(out).length ? out : undefined;
}

/** Give every gadget this look (the gadget's kind decides which keys show). */
export function lookForAll(gadgets: GadgetCfg[], look: GadgetLook | undefined): GadgetCfg[] {
  return gadgets.map((g) => ({ ...g, look }));
}

/**
 * One button's own size, over the gadget's (Appearance › Buttons). Every key
 * is optional; a missing key follows the gadget. Panels use cols/rows (cells
 * the button spans); Flight controls rows use w/h.
 */
export interface BtnSize {
  /** Control panel: columns the button spans, 1–8. */
  cols?: number;
  /** Control panel: rows the button spans, 1–4. */
  rows?: number;
  /** Flight controls: width, px. */
  w?: number;
  /** Flight controls: height, px. */
  h?: number;
  /** Icon size, px. */
  icon?: number;
  /** Text size, % of the gadget's. */
  text?: number;
  face?: BtnFace;
}

export const BTN_SIZE_RANGES = {
  cols: [1, 8, 1],
  rows: [1, 4, 1],
  w: [0, 320, 2],
  h: [0, 120, 1],
  icon: [0, 48, 1],
  text: [0, 250, 5],
} as const;

/** A stored size made safe: out-of-range or unknown values dropped; undefined when nothing is left. */
export function cleanBtnSize(x: unknown): BtnSize | undefined {
  if (!x || typeof x !== "object") return undefined;
  const o = x as Record<string, unknown>;
  const out: BtnSize = {};
  for (const k of Object.keys(BTN_SIZE_RANGES) as (keyof typeof BTN_SIZE_RANGES)[]) {
    const v = o[k];
    const [min, max] = BTN_SIZE_RANGES[k];
    // 0 means "as the gadget" for the px and % keys; 1 is the plain span.
    if (typeof v !== "number" || !Number.isFinite(v)) continue;
    const r = Math.round(v);
    if (r < Math.max(min, 1) || r > max) continue;
    if ((k === "cols" || k === "rows") && r === 1) continue;
    if (k === "text" && r === 100) continue;
    out[k] = (k === "w" || k === "h") ? Math.max(12, r) : k === "icon" ? Math.max(6, r) : k === "text" ? Math.max(50, r) : r;
  }
  if (typeof o.face === "string" && o.face !== "auto" && BTN_FACES.includes(o.face as BtnFace)) out.face = o.face as BtnFace;
  return Object.keys(out).length ? out : undefined;
}

/**
 * Rows a control panel needs for buttons with spans, placed in order like CSS
 * grid with dense flow (a later small button fills an earlier gap). A span
 * wider than the panel is cut to the panel's width.
 */
export function packRows(spans: { cols?: number; rows?: number }[], cols: number): number {
  const c = Math.max(1, cols);
  const used: boolean[][] = [];
  const free = (r: number, col: number, w: number, h: number) => {
    for (let y = r; y < r + h; y++) for (let x = col; x < col + w; x++) if (used[y]?.[x]) return false;
    return true;
  };
  let rows = 0;
  for (const s of spans) {
    const w = Math.min(c, Math.max(1, s.cols ?? 1));
    const h = Math.max(1, s.rows ?? 1);
    for (let r = 0; ; r++) {
      let placed = false;
      for (let col = 0; col + w <= c; col++) {
        if (!free(r, col, w, h)) continue;
        for (let y = r; y < r + h; y++) for (let x = col; x < col + w; x++) (used[y] ??= [])[x] = true;
        rows = Math.max(rows, r + h);
        placed = true;
        break;
      }
      if (placed) break;
    }
  }
  return Math.max(1, rows);
}
