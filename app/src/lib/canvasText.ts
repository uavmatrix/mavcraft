/**
 * Vertically centred canvas text.
 *
 * `textBaseline = "middle"` centres the font's em box, not the glyphs. Digits
 * have no descender, so in a box they sit visibly low, and by how much depends
 * on the font and the browser engine. These helpers centre the ink of the
 * digits instead, measured once per font.
 */

/** How far below the centre line the alphabetic baseline goes so ink from -ascent to +descent is centred. */
export function inkCentreOffset(ascent: number, descent: number): number {
  return (ascent - descent) / 2;
}

const offsets = new Map<string, number>();
if (typeof document !== "undefined" && document.fonts?.addEventListener) {
  // A web font that finishes loading changes the metrics behind the same font string.
  document.fonts.addEventListener("loadingdone", () => offsets.clear());
}

/** The baseline offset for `c.font`, from the ink of "0" (all digits share its height). */
function offsetFor(c: CanvasRenderingContext2D): number {
  const key = c.font;
  const hit = offsets.get(key);
  if (hit !== undefined) return hit;
  const prev = c.textBaseline;
  c.textBaseline = "alphabetic";
  const m = c.measureText("0");
  c.textBaseline = prev;
  let off = inkCentreOffset(m.actualBoundingBoxAscent ?? 0, m.actualBoundingBoxDescent ?? 0);
  if (!(off > 0)) {
    // No glyph metrics: digits are about 0.7 em tall in common fonts.
    const px = Number(/(\d+(?:\.\d+)?)px/.exec(key)?.[1] ?? 10);
    off = px * 0.36;
  }
  if (offsets.size > 64) offsets.clear(); // font strings change with the HUD scale
  offsets.set(key, off);
  return off;
}

/** fillText with the digits' ink centred on `cy` (textAlign is kept). */
export function fillTextCentred(c: CanvasRenderingContext2D, text: string, x: number, cy: number): void {
  const prev = c.textBaseline;
  c.textBaseline = "alphabetic";
  c.fillText(text, x, cy + offsetFor(c));
  c.textBaseline = prev;
}

/** Hebrew and Arabic letters, with their presentation forms. */
const RTL_CHARS = /[\u0590-\u08ff\ufb1d-\ufdff\ufe70-\ufefc]/;

/**
 * Right-to-left text to put beside numbers and units on one canvas line, between
 * left-to-right marks: without them "Battery 16.0V 72%" with an Arabic label has
 * its number split and moved around the label. Marks, not isolates: the Linux
 * webview ignores isolates on a canvas. Other text is returned as it is.
 */
export function isolateRtl(text: string): string {
  return RTL_CHARS.test(text) ? `\u200e${text}\u200e` : text;
}
