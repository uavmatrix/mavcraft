import { afterEach, describe, expect, it } from "vitest";
import { csvField, flightsCsv, flightsPdf, aircraftPdf, isoLocal, place, recordsCsv, exportName } from "./logbookExport";
import { runs, wrap, winAnsi, textWidth, setGlyphRenderer, type GlyphRenderer } from "./pdf";
import { marked } from "./pdfGlyphs";
import { aircraft, book, flight, part } from "./logbook.fixtures";

const t = (k: string, o?: Record<string, unknown>) => (o ? `${k}:${JSON.stringify(o)}` : k);
const typeName = (c: string) => (c === "copter" ? "Copter" : c);
const T0 = Date.UTC(2026, 11, 14, 9, 30);

function ctx() {
  const d = book(
    [
      flight({ id: "1", takeoffMs: T0, landingMs: T0 + 600_000, site: "Field", remarks: "=HYPERLINK(\"x\")", vlos: "VLOS", authorisation: "NO-OA-42" }),
      flight({ id: "2", takeoffMs: T0 + 3_600_000, landingMs: T0 + 3_900_000, occurrence: "Lost GPS, landed in ALT_HOLD", remarks: "Æøå, \"quoted\", semi;colon" }),
    ],
    [aircraft({ name: "Survey 1", model: "Holybro X500", serial: "SN 42", registration: "NOR-123", parts: [part({ id: "m", name: "Motor 1", everyHours: 50 })] })],
  );
  d.records = [{ id: "r", aircraft: "fc:a", part: "m", ms: T0, action: "replacement", text: "New motor", by: "Kari", airS: 3600, flights: 3 }];
  return { t, data: d, light: { "1": "day" as const, "2": "night" as const }, typeName, nowMs: T0 + 86_400_000 };
}

describe("CSV", () => {
  it("quotes what needs quoting and defuses formulas in user text", () => {
    expect(csvField("a,b")).toBe('"a,b"');
    expect(csvField('say "hi"')).toBe('"say ""hi"""');
    expect(csvField("=SUM(A1)", true)).toBe("'=SUM(A1)");
    expect(csvField("-35.36")).toBe("-35.36");
  });

  it("writes one row per flight with the regulator fields", () => {
    const text = flightsCsv(ctx().data.flights, ctx());
    expect(text.startsWith("\ufeff")).toBe(true);
    const lines = text.slice(1).trim().split("\r\n");
    expect(lines).toHaveLength(3);
    expect(lines[0]).toContain("logbook.col.takeoff");
    expect(lines[1]).toContain(isoLocal(T0));
    expect(lines[1]).toContain("Survey 1");
    expect(lines[1]).toContain("NOR-123");
    expect(lines[1]).toContain("NO-OA-42");
    expect(lines[1]).toContain(`"'=HYPERLINK(""x"")"`);
    expect(lines[1]).toContain("logbook.light.day");
    expect(lines[2]).toContain("Lost GPS, landed in ALT_HOLD");
  });

  it("writes maintenance records", () => {
    const c = ctx();
    const text = recordsCsv(c.data.records, c);
    expect(text).toContain("Motor 1");
    expect(text).toContain("logbook.action.replacement");
    expect(text).toContain("1:00");
  });
});

describe("times and places", () => {
  it("gives local time with its UTC offset", () => {
    const s = isoLocal(T0);
    expect(s).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d[+-]\d\d:\d\d$/);
    // Parsing it back gives the same instant.
    expect(Date.parse(s)).toBe(T0);
  });

  it("names a place by site and coordinates", () => {
    expect(place({ lat: 60.123456, lon: 10.5 }, "Field")).toBe("Field (60.12346, 10.50000)");
    expect(place(null, "")).toBe("");
  });

  it("makes safe file names", () => {
    expect(exportName("Flight log Kari Æ", "pdf", T0)).toMatch(/^flight-log-kari-æ-\d{4}-\d\d-\d\d\.pdf$/);
    // Any language keeps its letters; path characters never get through.
    expect(exportName("Журнал / Ивана: \"1\"", "csv", T0)).toMatch(/^журнал-ивана-1-\d{4}-\d\d-\d\d\.csv$/);
    expect(exportName("../..", "csv", T0)).toMatch(/^\.\.-\.\.-\d{4}/);
  });
});

/** Check a PDF's cross-reference table points at its objects. */
function checkXref(pdf: string) {
  expect(pdf.startsWith("%PDF-1.4\n")).toBe(true);
  expect(pdf.trimEnd().endsWith("%%EOF")).toBe(true);
  const start = Number(/startxref\n(\d+)\n/.exec(pdf)![1]);
  expect(pdf.slice(start, start + 4)).toBe("xref");
  const count = Number(/xref\n0 (\d+)\n/.exec(pdf)![1]);
  const entries = pdf.slice(start).split("\n").slice(3, 2 + count);
  entries.forEach((e, i) => {
    const off = Number(e.slice(0, 10));
    expect(pdf.slice(off, off + `${i + 1} 0 obj`.length)).toBe(`${i + 1} 0 obj`);
  });
  for (let i = 0; i < pdf.length; i++) expect(pdf.charCodeAt(i)).toBeLessThan(256);
  // Stream lengths match.
  for (const m of pdf.matchAll(/\/Length (\d+) >>\nstream\n/g)) {
    const at = m.index! + m[0].length;
    expect(pdf.slice(at + Number(m[1]), at + Number(m[1]) + 10)).toBe("\nendstream");
  }
}

describe("PDF", () => {
  it("lays out a flight log over several pages with totals carried forward", () => {
    const c = ctx();
    const many = Array.from({ length: 80 }, (_, i) => flight({ id: `f${i}`, takeoffMs: T0 + i * 3_600_000, landingMs: T0 + i * 3_600_000 + 600_000, airS: 600 }));
    const pdf = flightsPdf(many, { pilot: "Kari", aircraft: "fc:a" }, { ...c, data: { ...c.data, flights: many } });
    checkXref(pdf);
    const pages = Number(/\/Count (\d+)/.exec(pdf)![1]);
    expect(pages).toBeGreaterThan(1);
    // The last page's totals hold every flight: 80 × 10 min = 13:20.
    expect(pdf).toContain('"total":"80 \xb7 13:20"');
    expect(pdf).toContain(`logbook.pdf.page:{"page":${pages},"pages":${pages}}`);
  });

  it("writes an aircraft's technical log", () => {
    const c = ctx();
    const pdf = aircraftPdf("fc:a", c);
    checkXref(pdf);
    expect(pdf).toContain("New motor");
    expect(pdf).toContain("Lost GPS, landed in ALT_HOLD");
  });

  it("encodes text for the standard fonts", () => {
    expect(winAnsi("Æøå – “x” € ✓")).toBe("Æøå \x96 \x93x\x94 \x80 ?");
    expect(textWidth("A", 10)).toBeCloseTo(6.67);
    expect(wrap("one two three", textWidth("one two", 10), 10)).toEqual(["one two", "three"]);
  });

  it("keeps every line of long remarks", () => {
    const c = ctx();
    const long = Array.from({ length: 60 }, (_, i) => `word${i}`).join(" ") + " END-OF-REMARK";
    const one = [flight({ id: "x", takeoffMs: T0, landingMs: T0 + 600_000, remarks: long })];
    const pdf = flightsPdf(one, { pilot: "", aircraft: "" }, { ...c, data: { ...c.data, flights: one } });
    checkXref(pdf);
    expect(pdf).toContain("END-OF-REMARK");
    expect(pdf).toContain("word59");
  });
});

describe("PDF text in any language", () => {
  afterEach(() => setGlyphRenderer(null));

  /** A stand-in for the canvas renderer: half the size per character, a solid 8 × 4 mask. */
  const fake: GlyphRenderer & { drawn: string[] } = {
    drawn: [],
    width: (s, size) => (Array.from(s).length * size) / 2,
    mask(s, size, bold) {
      fake.drawn.push(`${s}@${size}${bold ? "b" : ""}`);
      return { w: 8, h: 4, bits: new Uint8Array(4).fill(0xff), widthPt: (Array.from(s).length * size) / 2, heightPt: size, ascentPt: size * 0.8 };
    },
  };

  it("draws what Helvetica lacks as image masks, once per distinct text", () => {
    setGlyphRenderer(fake);
    fake.drawn.length = 0;
    const c = ctx();
    const fl = [
      flight({ id: "a", takeoffMs: T0, landingMs: T0 + 600_000, pilot: "Иван Петров", site: "東京" }),
      flight({ id: "b", takeoffMs: T0 + 3_600_000, landingMs: T0 + 4_200_000, pilot: "Иван Петров", site: "東京" }),
    ];
    const pdf = flightsPdf(fl, { pilot: "Иван Петров", aircraft: "" }, { ...c, data: { ...c.data, flights: fl, pilots: [{ name: "Иван Петров", licence: "" }] } });
    checkXref(pdf);
    expect(fake.drawn.some((d) => d.startsWith("Иван@"))).toBe(true);
    expect(fake.drawn.some((d) => d.startsWith("東京@"))).toBe(true);
    // Each distinct run (text, size, weight) is one mask object, used wherever it appears.
    expect(new Set(fake.drawn).size).toBe(fake.drawn.length);
    const masks = pdf.match(/\/ImageMask true/g) ?? [];
    expect(masks.length).toBe(fake.drawn.length);
    expect(pdf).toMatch(/\/XObject << \/G1 \d+ 0 R/);
    expect(pdf).toMatch(/cm \/G1 Do Q/);
    // No question marks stand in for the names.
    expect(pdf).not.toContain("???");
  });

  it("measures mixed text with both fonts", () => {
    setGlyphRenderer(fake);
    expect(textWidth("AЖ", 10)).toBeCloseTo(6.67 + 5);
    expect(wrap("Жжжж Жжжж", 25, 10)).toEqual(["Жжжж", "Жжжж"]);
  });

  it("keeps right-to-left text whole, so its words stay in order", () => {
    setGlyphRenderer(fake);
    expect(runs("علي حسن 4")).toEqual([{ other: "علي حسن 4" }]);
    // Other languages still use Helvetica for what it has.
    expect(runs("Иван 4")).toEqual([{ other: "Иван" }, { ansi: " 4" }]);
    // Invisible direction marks are never drawn.
    expect(runs("\u2066Kari\u2069")).toEqual([{ ansi: "Kari" }]);
  });

  it("keeps a date in order inside Arabic text", () => {
    expect(marked("من 2026-12-21 إلى")).toBe("من \u200e2026-12-21\u200e إلى");
    expect(marked("في \u20662026-12-21T12:00:00+01:00\u2069")).toContain("\u200e2026-12-21T12:00:00+01:00\u200e");
    expect(marked("Mast 2026-12-21")).toBe("Mast 2026-12-21");
    // Also where the text starts in another language.
    expect(marked("GPS: من 2026-12-21 إلى")).toContain("\u200e2026-12-21\u200e");
  });

  it("keeps a position and its signs in order beside an Arabic place name", () => {
    expect(marked("حقل (30.04440, -31.23570)")).toBe("حقل (\u200e30.04440, -31.23570\u200e)");
    // The same when the cell wraps between the two numbers.
    expect(marked("حقل -31.23570)")).toBe("حقل \u200e-31.23570\u200e)");
  });

  it("gives the document title in UTF-16 when it isn't Latin-1", () => {
    const c = { ...ctx(), t: (k: string) => (k === "logbook.pdf.flightLog" ? "Журнал" : k) };
    const pdf = flightsPdf([], { pilot: "", aircraft: "" }, c as never);
    expect(pdf).toContain("/Title <FEFF0416");
  });
});
