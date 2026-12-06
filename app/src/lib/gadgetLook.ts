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
  /** Value text size, % of normal. */
  valueScale?: number;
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
  valueScale: 100,
  axes: true,
  axisAlpha: 45,
  axisSize: 9,
  gridAlpha: 10,
  lineWidth: 1.5,
  fill: 30,
} satisfies Required<Omit<GadgetLook, "accent">>;

export const LOOK_RANGES = {
  bg: [0, 100, 1],
  labelAlpha: [0, 100, 1],
  valueAlpha: [10, 100, 1],
  valueScale: [50, 200, 5],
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

/** The foreground colour at a brightness, 0–100. */
export const fgAt = (pct: number) => `color-mix(in oklch, var(--fg) ${Math.max(0, Math.min(100, pct))}%, transparent)`;

/** Style for the gadget's background box. */
export function boxStyle(l: GadgetLook | undefined): CSSProperties {
  const bg = l?.bg ?? LOOK_DEFAULTS.bg;
  const accent = accentColor(l?.accent);
  return {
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
export const valueScale = (l: GadgetLook | undefined) => (l?.valueScale ?? 100) / 100;
export const valueOpacity = (l: GadgetLook | undefined) => (l?.valueAlpha ?? 100) / 100;

/** Drop keys equal to the default, so a reset gadget stores nothing. */
export function cleanLook(l: GadgetLook): GadgetLook | undefined {
  const out: GadgetLook = {};
  for (const [k, v] of Object.entries(l) as [keyof GadgetLook, unknown][]) {
    if (v === undefined) continue;
    if (k === "accent" ? v === "theme" : v === (LOOK_DEFAULTS as Record<string, unknown>)[k]) continue;
    (out as Record<string, unknown>)[k] = v;
  }
  return Object.keys(out).length ? out : undefined;
}

/** Give every gadget this look (the gadget's kind decides which keys show). */
export function lookForAll(gadgets: GadgetCfg[], look: GadgetLook | undefined): GadgetCfg[] {
  return gadgets.map((g) => ({ ...g, look }));
}
