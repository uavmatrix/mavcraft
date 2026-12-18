// Group titles: a short name on a row or group of gadgets (Flight controls
// rows, gadget groups), drawn in one of four styles the user picks. Drawing
// is in components/GroupTitle.tsx.

/** Longest group title kept. */
export const TITLE_MAX = 32;
/** A title as stored: trimmed, at most TITLE_MAX characters, undefined when blank. */
export function cleanTitle(x: unknown): string | undefined {
  if (typeof x !== "string") return undefined;
  const t = x.trim().slice(0, TITLE_MAX);
  return t || undefined;
}

/**
 * How a title is drawn: "tab" a small tab on the row's top edge,
 * "inline" a quiet label at the start of the row (the default), "border" cut
 * into the top border with a dot, "band" a tinted block with an accent bar.
 */
export const TITLE_STYLES = ["tab", "inline", "border", "band"] as const;
export type TitleStyle = (typeof TITLE_STYLES)[number];
export const titleStyleOf = (x: unknown): TitleStyle => ((TITLE_STYLES as readonly unknown[]).includes(x) ? (x as TitleStyle) : "inline");
/** Styles that take a colour (the dot, the band). */
export const coloredTitle = (s: TitleStyle) => s === "border" || s === "band";
/** Room the title takes above the row (px): the tab and the border label stick out over its top. */
export function titleLift(title: string | undefined, style: TitleStyle): number {
  if (!title) return 0;
  return style === "tab" ? 16 : style === "border" ? 7 : 0;
}

