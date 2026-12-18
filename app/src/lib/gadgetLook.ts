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
}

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
} satisfies Required<Omit<GadgetLook, "accent">>;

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
} as const;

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
export const hasTitle = (k: GadgetKind) => k === "buttons" || k === "battery" || k === "payload" || k === "proximity" || k === "dive";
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
    if (k === "accent" ? v === "theme" : k !== "valueWeight" && k !== "valueFont" && v === (LOOK_DEFAULTS as Record<string, unknown>)[k]) continue;
    (out as Record<string, unknown>)[k] = v;
  }
  return Object.keys(out).length ? out : undefined;
}

/** Give every gadget this look (the gadget's kind decides which keys show). */
export function lookForAll(gadgets: GadgetCfg[], look: GadgetLook | undefined): GadgetCfg[] {
  return gadgets.map((g) => ({ ...g, look }));
}
