// A small PDF writer for logbook exports: A4 pages, text in the standard
// Helvetica fonts (no font files to embed), lines and filled boxes, and a
// table that wraps cell text and continues on new pages. The document comes
// out as a string with one character per byte, which the core writes as bytes.
//
// Helvetica covers Western European text (WinAnsiEncoding). Any other
// characters (Cyrillic, Greek, CJK, Hebrew...) are drawn by a glyph renderer
// the app sets (lib/pdfGlyphs.ts: the system's fonts on a canvas), as 1-bit
// image masks painted in the text colour, so every name keeps its letters.
// Without a renderer (tests) they become "?".
import { HELVETICA, HELVETICA_BOLD } from "./pdfFontMetrics";

/** Draws text Helvetica can't: its width in points, and a 1-bit mask of it. */
export interface GlyphRenderer {
  width(s: string, size: number, bold: boolean): number;
  /**
   * `s` at `size` points as a mask `w` × `h` pixels, rows top first, 1 bit
   * per pixel, rows padded to whole bytes, bit set where there is ink. The
   * mask covers `heightPt` points from `ascentPt` above the baseline down,
   * and starts `leftPt` points left of the pen position.
   */
  mask(s: string, size: number, bold: boolean): { w: number; h: number; bits: Uint8Array; widthPt: number; heightPt: number; ascentPt: number; leftPt?: number } | null;
}

let glyphs: GlyphRenderer | null = null;
/** Set (or clear) how text outside WinAnsi is drawn. */
export function setGlyphRenderer(r: GlyphRenderer | null): void {
  glyphs = r;
}

/** Unicode to WinAnsiEncoding (Windows-1252) for 0x80-0x9F; Latin-1 maps to itself. */
const CP1252: Record<number, number> = {
  0x20ac: 0x80, 0x201a: 0x82, 0x0192: 0x83, 0x201e: 0x84, 0x2026: 0x85, 0x2020: 0x86, 0x2021: 0x87, 0x02c6: 0x88,
  0x2030: 0x89, 0x0160: 0x8a, 0x2039: 0x8b, 0x0152: 0x8c, 0x017d: 0x8e, 0x2018: 0x91, 0x2019: 0x92, 0x201c: 0x93,
  0x201d: 0x94, 0x2022: 0x95, 0x2013: 0x96, 0x2014: 0x97, 0x02dc: 0x98, 0x2122: 0x99, 0x0161: 0x9a, 0x203a: 0x9b,
  0x0153: 0x9c, 0x017e: 0x9e, 0x0178: 0x9f,
};

/** One character in WinAnsi, or null when the encoding lacks it. Tabs and line breaks become spaces. */
function ansiOf(ch: string): string | null {
  const c = ch.codePointAt(0)!;
  if (c === 0x09 || c === 0x0a || c === 0x0d) return " ";
  if ((c >= 0x20 && c <= 0x7e) || (c >= 0xa0 && c <= 0xff)) return ch;
  if (CP1252[c] !== undefined) return String.fromCharCode(CP1252[c]);
  return null;
}

/** Text as WinAnsi bytes (one char each); what the encoding lacks becomes "?". */
export function winAnsi(s: string): string {
  let out = "";
  for (const ch of s) out += ansiOf(ch) ?? "?";
  return out;
}

/** Hebrew and Arabic letters, with their presentation forms. */
const RTL_LETTER = /[\u0590-\u08ff\ufb1d-\ufdff\ufe70-\ufefc]/;

/** Whether text has Hebrew or Arabic in it. */
export const hasRtl = (s: string): boolean => RTL_LETTER.test(s);

/** Whether text reads from right to left: its first letter does. */
export function readsRtl(s: string): boolean {
  return RTL_LETTER.test(/\p{L}/u.exec(s)?.[0] ?? "");
}

/** Invisible marks that only steer the order of mixed text (Arabic beside numbers). */
const BIDI_MARKS = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

/**
 * Runs of `s`: WinAnsi text (`ansi`, encoded) or text Helvetica can't show (`other`).
 * Text with Arabic or Hebrew in it stays one run: cut at its spaces, its words
 * would be drawn from left to right, the last one where the first belongs.
 */
export function runs(s: string): ({ ansi: string } | { other: string })[] {
  if (glyphs && hasRtl(s)) return [{ other: s }];
  s = s.replace(BIDI_MARKS, "");
  const out: ({ ansi: string } | { other: string })[] = [];
  for (const ch of s) {
    const a = ansiOf(ch) ?? (glyphs ? null : "?");
    const last = out[out.length - 1];
    if (a !== null) {
      if (last && "ansi" in last) last.ansi += a;
      else out.push({ ansi: a });
    } else if (last && "other" in last) last.other += ch;
    else out.push({ other: ch });
  }
  return out;
}

function ansiWidth(s: string, size: number, bold: boolean): number {
  const w = bold ? HELVETICA_BOLD : HELVETICA;
  let sum = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    sum += c >= 32 && c <= 255 ? w[c - 32] || 556 : 556;
  }
  return (sum * size) / 1000;
}

/** Width of plain text `s` in points at `size`. */
export function textWidth(s: string, size: number, bold = false): number {
  let sum = 0;
  for (const r of runs(s)) sum += "ansi" in r ? ansiWidth(r.ansi, size, bold) : glyphs!.width(r.other, size, bold);
  return sum;
}

/** Split plain text `s` into lines no wider than `width`; long words (and text without spaces) are cut between characters. */
export function wrap(s: string, width: number, size: number, bold = false): string[] {
  const lines: string[] = [];
  for (const para of s.split(/\r?\n/)) {
    let line = "";
    for (const word of para.split(" ")) {
      const next = line ? `${line} ${word}` : word;
      if (textWidth(next, size, bold) <= width) {
        line = next;
        continue;
      }
      if (line) lines.push(line);
      line = "";
      let w = Array.from(word);
      while (w.length > 1 && textWidth(w.join(""), size, bold) > width) {
        let n = w.length - 1;
        while (n > 1 && textWidth(w.slice(0, n).join(""), size, bold) > width) n--;
        lines.push(w.slice(0, n).join(""));
        w = w.slice(n);
      }
      line = w.join("");
    }
    lines.push(line);
  }
  return lines;
}

const esc = (s: string) => s.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
const n = (v: number) => (Math.round(v * 100) / 100).toString();

/** A4 landscape, points. */
export const A4_LANDSCAPE = { w: 841.89, h: 595.28 };

export class PdfDoc {
  readonly w: number;
  readonly h: number;
  private pages: string[][] = [];
  private cur: string[] | null = null;
  private title: string;
  /** Image masks for text Helvetica can't show, by name (/G1...). */
  private masks: NonNullable<ReturnType<GlyphRenderer["mask"]>>[] = [];
  private maskIds = new Map<string, number>();

  constructor(title: string, size = A4_LANDSCAPE) {
    this.w = size.w;
    this.h = size.h;
    this.title = title;
  }

  get pageCount(): number {
    return this.pages.length;
  }

  newPage(): void {
    this.cur = [];
    this.pages.push(this.cur);
  }

  /** Draw on every page once the layout is done (footers with "page x of y"). */
  stamp(draw: (page: number, pages: number) => void): void {
    const keep = this.cur;
    this.pages.forEach((p, i) => {
      this.cur = p;
      draw(i + 1, this.pages.length);
    });
    this.cur = keep;
  }

  private ops(): string[] {
    if (!this.cur) this.newPage();
    return this.cur!;
  }

  /** Plain text, any language, with its baseline at `y` (from the top of the page). */
  text(x: number, y: number, s: string, size = 8, opts: { bold?: boolean; gray?: number; align?: "left" | "right" | "center" } = {}): void {
    const bold = !!opts.bold;
    const wdt = textWidth(s, size, bold);
    let cx = opts.align === "right" ? x - wdt : opts.align === "center" ? x - wdt / 2 : x;
    const gray = n(opts.gray ?? 0);
    for (const r of runs(s)) {
      if ("ansi" in r) {
        this.ops().push(`${gray} g BT /${bold ? "F2" : "F1"} ${n(size)} Tf ${n(cx)} ${n(this.h - y)} Td (${esc(r.ansi)}) Tj ET`);
        cx += ansiWidth(r.ansi, size, bold);
        continue;
      }
      const key = `${bold ? "b" : ""}${size}:${r.other}`;
      let id = this.maskIds.get(key);
      if (id === undefined) {
        const m = glyphs!.mask(r.other, size, bold);
        id = m ? this.masks.push(m) : 0;
        this.maskIds.set(key, id);
      }
      const m = id ? this.masks[id - 1] : null;
      // The mask is painted in the fill colour, its top `ascent` above the baseline.
      if (m) this.ops().push(`q ${gray} g ${n(m.widthPt)} 0 0 ${n(m.heightPt)} ${n(cx - (m.leftPt ?? 0))} ${n(this.h - y + m.ascentPt - m.heightPt)} cm /G${id} Do Q`);
      cx += glyphs!.width(r.other, size, bold);
    }
  }

  line(x1: number, y1: number, x2: number, y2: number, width = 0.5, gray = 0.6): void {
    this.ops().push(`${n(gray)} G ${n(width)} w ${n(x1)} ${n(this.h - y1)} m ${n(x2)} ${n(this.h - y2)} l S`);
  }

  /** A filled box; `y` is its top. */
  box(x: number, y: number, w: number, h: number, gray: number): void {
    this.ops().push(`${n(gray)} g ${n(x)} ${n(this.h - y - h)} ${n(w)} ${n(h)} re f`);
  }

  /** The finished file, one character per byte. */
  finish(): string {
    const pages = this.pages.length ? this.pages.map((p) => p.join("\n")) : [""];
    const objs: string[] = [];
    // 1 catalog, 2 pages, 3 F1, 4 F2, 5 info, then per page: page, content;
    // then the text masks.
    const pageIds = pages.map((_, i) => 6 + i * 2);
    const maskBase = 6 + pages.length * 2;
    const xobjects = this.masks.length ? ` /XObject << ${this.masks.map((_, i) => `/G${i + 1} ${maskBase + i} 0 R`).join(" ")} >>` : "";
    objs[1] = "<< /Type /Catalog /Pages 2 0 R >>";
    objs[2] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pageIds.length} >>`;
    objs[3] = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>";
    objs[4] = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>";
    objs[5] = `<< /Title ${pdfString(this.title)} /Producer (logbook export) >>`;
    pages.forEach((content, i) => {
      const id = pageIds[i];
      objs[id] =
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${n(this.w)} ${n(this.h)}] ` +
        `/Resources << /Font << /F1 3 0 R /F2 4 0 R >>${xobjects} >> /Contents ${id + 1} 0 R >>`;
      objs[id + 1] = `<< /Length ${content.length} >>\nstream\n${content}\nendstream`;
    });
    this.masks.forEach((m, i) => {
      let data = "";
      for (const b of m.bits) data += String.fromCharCode(b);
      // ImageMask: a set bit paints (Decode [1 0]: 1 = ink).
      objs[maskBase + i] =
        `<< /Type /XObject /Subtype /Image /Width ${m.w} /Height ${m.h} /ImageMask true /BitsPerComponent 1 /Decode [1 0] /Length ${data.length} >>\nstream\n${data}\nendstream`;
    });
    let out = "%PDF-1.4\n%\xe2\xe3\xcf\xd3\n";
    const offsets: number[] = [];
    for (let id = 1; id < objs.length; id++) {
      offsets[id] = out.length;
      out += `${id} 0 obj\n${objs[id]}\nendobj\n`;
    }
    const xref = out.length;
    out += `xref\n0 ${objs.length}\n0000000000 65535 f \n`;
    for (let id = 1; id < objs.length; id++) out += `${String(offsets[id]).padStart(10, "0")} 00000 n \n`;
    out += `trailer\n<< /Size ${objs.length} /Root 1 0 R /Info 5 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
    return out;
  }
}

/** A text string for the document info: WinAnsi when it fits, else UTF-16BE with a byte order mark (any language). */
function pdfString(s: string): string {
  // PDFDocEncoding matches Latin-1 for these, so they can stay literal.
  if (!/[^\x20-\x7e\xa0-\xff]/.test(s)) return `(${esc(s)})`;
  let hex = "FEFF";
  for (let i = 0; i < s.length; i++) hex += s.charCodeAt(i).toString(16).padStart(4, "0").toUpperCase();
  return `<${hex}>`;
}

export interface Column {
  title: string;
  /** Share of the table width. */
  weight: number;
  align?: "left" | "right";
}

export interface TableOpts {
  x: number;
  width: number;
  /** Top of the table on the first page, and on following pages. */
  top: number;
  topNext: number;
  /** Lowest a row may end. */
  bottom: number;
  size?: number;
  /** Called before a new page starts (to close the page, e.g. page totals), with the rows on it. */
  onPageEnd?: (rows: number[], y: number) => void;
  /** Called after a new page is begun (headers). */
  onPageStart?: () => void;
}

/** Draw a table across as many pages as it needs. The first page must be started. Returns the y below it. */
export function table(doc: PdfDoc, cols: Column[], rows: string[][], o: TableOpts): number {
  const size = o.size ?? 7.5;
  const lh = size * 1.25;
  const pad = 3;
  const total = cols.reduce((s, c) => s + c.weight, 0);
  const widths = cols.map((c) => (c.weight / total) * o.width);
  const xs = widths.map((_, i) => o.x + widths.slice(0, i).reduce((a, b) => a + b, 0));
  let y = o.top;
  let onPage: number[] = [];
  const header = () => {
    const hl = cols.map((c, i) => wrap(c.title, widths[i] - 2 * pad, size, true));
    const hh = Math.max(...hl.map((l) => l.length)) * lh + 2 * pad;
    doc.box(o.x, y, o.width, hh, 0.9);
    hl.forEach((lines, i) =>
      lines.forEach((l, k) => {
        const right = cols[i].align === "right";
        doc.text(right ? xs[i] + widths[i] - pad : xs[i] + pad, y + pad + size + k * lh, l, size, { bold: true, align: right ? "right" : "left" });
      }),
    );
    y += hh;
  };
  header();
  rows.forEach((row, r) => {
    // Every line of every cell: a logbook export never drops text.
    const cells = row.map((v, i) => wrap(v ?? "", widths[i] - 2 * pad, size));
    const rh = Math.max(1, ...cells.map((l) => l.length)) * lh + 2 * pad;
    if (y + rh > o.bottom && onPage.length) {
      o.onPageEnd?.(onPage, y);
      onPage = [];
      doc.newPage();
      y = o.topNext;
      o.onPageStart?.();
      header();
    }
    cells.forEach((lines, i) =>
      lines.forEach((l, k) => {
        const right = cols[i].align === "right";
        doc.text(right ? xs[i] + widths[i] - pad : xs[i] + pad, y + pad + size + k * lh, l, size, { align: right ? "right" : "left" });
      }),
    );
    y += rh;
    doc.line(o.x, y, o.x + o.width, y, 0.3, 0.75);
    onPage.push(r);
  });
  o.onPageEnd?.(onPage, y);
  return y;
}
