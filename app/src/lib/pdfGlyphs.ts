// Text Helvetica can't show in a logbook PDF (Cyrillic, Greek, CJK, Hebrew,
// Arabic...), drawn with the system's own fonts on a canvas and turned into
// 1-bit masks for lib/pdf.ts. Masks are sharp at print size (SCALE pixels
// per point, 360 dpi) and stay small: one per distinct run of text.
import { hasRtl, readsRtl, type GlyphRenderer } from "./pdf";

/** Pixels per point: 5 is 360 dpi, enough for clean print at 7-9 pt. */
const SCALE = 5;
const FAMILY = 'Helvetica, Arial, "Segoe UI", "Noto Sans", "Noto Sans CJK SC", "Microsoft YaHei", "PingFang SC", sans-serif';
/** Alpha above this (of 255) is ink. */
const INK = 110;

function font(size: number, bold: boolean): string {
  return `${bold ? "bold " : ""}${size * SCALE}px ${FAMILY}`;
}

const LRM = "\u200e";

/** A position ("60.1, -10.2"), a date or time, or a number with a sign. */
const KEEP_LTR = /[-+]?\d+\.\d+, [-+]?\d+\.\d+|\d[\dT]*(?:[-:+][\dT]+)+|(?<![\p{L}\d])[-+]\d+(?:\.\d+)?/gu;

/**
 * Text as the canvas needs it. The Linux webview ignores Unicode isolates on a
 * canvas, so they become left-to-right marks. In text with Arabic or Hebrew,
 * positions, dates and signed numbers get marks too: 2026-12-21 would be drawn
 * as 21-12-2026, a longitude before its latitude, and a minus after its number.
 */
export function marked(s: string): string {
  const t = s.replace(/[\u2066-\u2069]/g, LRM);
  return hasRtl(t) ? t.replace(KEEP_LTR, `${LRM}$&${LRM}`) : t;
}

/** A renderer on a canvas; null where there is no canvas (tests, workers). */
export function canvasGlyphs(): GlyphRenderer | null {
  if (typeof document === "undefined") return null;
  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) return null;
  // Set again after every resize, which clears the canvas's state.
  const setup = (s: string, size: number, bold: boolean) => {
    ctx.font = font(size, bold);
    ctx.textAlign = "left";
    ctx.direction = readsRtl(s) ? "rtl" : "ltr";
  };
  return {
    width(text, size, bold) {
      const s = marked(text);
      setup(s, size, bold);
      return ctx.measureText(s).width / SCALE;
    },
    mask(text, size, bold) {
      const s = marked(text);
      setup(s, size, bold);
      const m = ctx.measureText(s);
      // Room for accents above and descenders below the line.
      const ascent = Math.ceil(Math.max(m.actualBoundingBoxAscent || 0, size * SCALE * 0.95));
      const descent = Math.ceil(Math.max(m.actualBoundingBoxDescent || 0, size * SCALE * 0.3));
      const left = Math.ceil(Math.max(0, m.actualBoundingBoxLeft || 0));
      const w = Math.max(1, Math.ceil(Math.max(m.width, (m.actualBoundingBoxRight || 0) + left)) + left);
      const h = ascent + descent;
      if (w > 16384 || h > 16384) return null;
      canvas.width = w;
      canvas.height = h;
      ctx.clearRect(0, 0, w, h);
      setup(s, size, bold);
      ctx.fillStyle = "#000";
      ctx.textBaseline = "alphabetic";
      ctx.fillText(s, left, ascent);
      const px = ctx.getImageData(0, 0, w, h).data;
      const row = Math.ceil(w / 8);
      const bits = new Uint8Array(row * h);
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          if (px[(y * w + x) * 4 + 3] > INK) bits[y * row + (x >> 3)] |= 0x80 >> (x & 7);
        }
      }
      return { w, h, bits, widthPt: w / SCALE, heightPt: h / SCALE, ascentPt: ascent / SCALE, leftPt: left / SCALE };
    },
  };
}
