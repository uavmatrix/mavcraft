// Logbook exports: the flight log (CSV and PDF) and an aircraft's technical
// log (parts, maintenance records and flights, PDF) plus its maintenance
// records as CSV.
//
// The columns cover what aviation authorities ask to be kept: the UK CAA's
// AMC to UAS.SPEC.050 (Regulation (EU) 2019/947 as retained) lists per flight
// the date, time and place of take-off and landing, duration, remote pilot,
// aircraft type and identification (registration or serial), day or night,
// activity (operational authorisation, VLOS/BVLOS), remarks and incidents;
// and for each aircraft its defects, rectifications, repairs and
// configuration changes. EU 2019/947 itself asks for records of operations
// and maintenance kept at least 3 years. Part 107 (US) has no format; AC
// 107-2A recommends repairs, modifications, overhauls and replacements with
// each component's time in service, which the technical log has.
//
// Times are the computer's local time with the UTC offset, so the file is
// unambiguous wherever it is read.
import branding from "../branding.json";
import { PdfDoc, table, type Column } from "./pdf";
import {
  aircraftName,
  aircraftTotals,
  fmtDuration,
  fittedParts,
  fmtHours,
  partStatus,
  type Aircraft,
  type Flight,
  type Light,
  type LogbookData,
  type MaintRecord,
} from "./logbook";

export type Tr = (key: string, opts?: Record<string, unknown>) => string;

export interface ExportCtx {
  t: Tr;
  data: LogbookData;
  light: Record<string, Light>;
  /** "Copter", "Plane"… for a vehicle class. */
  typeName: (cls: string) => string;
  nowMs: number;
}

const pad2 = (v: number) => String(v).padStart(2, "0");

/** "2026-12-14" in local time. */
export function localDate(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

/** "18:01" in local time. */
export function localTime(ms: number): string {
  const d = new Date(ms);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/** "2026-12-14T18:01:35+01:00": local time with its offset from UTC. */
export function isoLocal(ms: number): string {
  const d = new Date(ms);
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? "+" : "-";
  const a = Math.abs(off);
  return `${localDate(ms)}T${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}${sign}${pad2(Math.floor(a / 60))}:${pad2(a % 60)}`;
}

const coord = (v: number | undefined) => (v === undefined ? "" : v.toFixed(5));

/** "Field 3 (60.12345, 10.12345)", or the coordinates alone. */
export function place(p: { lat: number; lon: number } | null, site: string): string {
  const c = p ? `${p.lat.toFixed(5)}, ${p.lon.toFixed(5)}` : "";
  if (site && c) return `${site} (${c})`;
  return site || c;
}

/** One CSV field. Text a spreadsheet would run as a formula gets a leading "'". */
export function csvField(v: string | number | boolean | null | undefined, userText = false): string {
  let s = v === null || v === undefined ? "" : String(v);
  if (userText && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r;]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

const csv = (rows: (string | number | boolean | null | undefined)[][], userCols: Set<number>) =>
  // A byte order mark so spreadsheet apps read it as UTF-8.
  "﻿" + rows.map((r, i) => r.map((v, c) => csvField(v, i > 0 && userCols.has(c))).join(",")).join("\r\n") + "\r\n";

const lightText = (t: Tr, l: Light | undefined) => (l ? t(`logbook.light.${l}`) : "");

/** The flight log as CSV. */
export function flightsCsv(flights: Flight[], c: ExportCtx): string {
  const { t, data } = c;
  const head = [
    "date",
    "takeoff",
    "landing",
    "takeoffTime",
    "landingTime",
    "duration",
    "minutes",
    "aircraft",
    "type",
    "model",
    "serial",
    "registration",
    "fcSerial",
    "pilot",
    "licence",
    "takeoffLat",
    "takeoffLon",
    "landingLat",
    "landingLon",
    "site",
    "light",
    "vlos",
    "authorisation",
    "activity",
    "maxAlt",
    "maxDist",
    "distance",
    "remarks",
    "occurrence",
    "ended",
    "manual",
    "tlog",
  ];
  const user = new Set([7, 9, 10, 11, 13, 14, 19, 21, 22, 23, 27, 28]);
  const rows = flights.map((f) => {
    const a = data.aircraft[f.aircraft];
    const licence = data.pilots.find((p) => p.name === f.pilot)?.licence ?? "";
    return [
      localDate(f.takeoffMs),
      isoLocal(f.takeoffMs),
      isoLocal(f.landingMs),
      localTime(f.takeoffMs),
      localTime(f.landingMs),
      fmtDuration(f.airS),
      (f.airS / 60).toFixed(1),
      aircraftName(a, c.typeName),
      a ? c.typeName(a.class || "other") : "",
      a?.model ?? "",
      a?.serial ?? "",
      a?.registration ?? "",
      a?.fcSerial ?? "",
      f.pilot,
      licence,
      coord(f.takeoff?.lat),
      coord(f.takeoff?.lon),
      coord(f.landing?.lat),
      coord(f.landing?.lon),
      f.site,
      lightText(t, c.light[f.id]),
      f.vlos,
      f.authorisation,
      f.activity,
      f.maxAltM.toFixed(0),
      f.maxDistM.toFixed(0),
      f.distanceM.toFixed(0),
      f.remarks,
      f.occurrence,
      t(`logbook.ended.${f.ended}`),
      f.manual ? t("logbook.yes") : "",
      f.tlog ?? "",
    ];
  });
  return csv([head.map((h) => t(`logbook.col.${h}`)), ...rows], user);
}

/** An aircraft's maintenance records as CSV. */
export function recordsCsv(records: MaintRecord[], c: ExportCtx): string {
  const { t, data } = c;
  const head = ["date", "aircraft", "part", "action", "work", "by", "atHours", "atFlights"].map((h) => t(`logbook.col.${h}`));
  const rows = records.map((r) => {
    const a = data.aircraft[r.aircraft];
    const p = a?.parts.find((x) => x.id === r.part);
    return [
      localDate(r.ms),
      aircraftName(a, c.typeName),
      p ? partLabel(p, t) : "",
      t(`logbook.action.${r.action}`),
      r.text,
      r.by,
      fmtHours(r.airS),
      r.flights,
    ];
  });
  return csv([head, ...rows], new Set([1, 2, 4, 5]));
}

const partLabel = (p: { name: string; kind: string }, t: Tr) => p.name.trim() || t(`logbook.partKind.${p.kind}`);

// --------------------------------------------------------------------- PDF

const M = 28; // page margin, pt

function footer(doc: PdfDoc, c: ExportCtx, page: number, pages: number, left: string) {
  const y = doc.h - 14;
  doc.line(M, y - 9, doc.w - M, y - 9, 0.4, 0.7);
  doc.text(M, y, left, 7, { gray: 0.35 });
  doc.text(doc.w - M, y, c.t("logbook.pdf.page", { page, pages }), 7, { gray: 0.35, align: "right" });
}

function heading(doc: PdfDoc, title: string, lines: string[]): number {
  doc.text(M, M + 12, title, 15, { bold: true });
  let y = M + 26;
  for (const l of lines.filter(Boolean)) {
    doc.text(M, y, l, 8.5, { gray: 0.25 });
    y += 11;
  }
  return y + 6;
}

export interface FlightLogScope {
  /** Pilot the log is for, or empty for everyone. */
  pilot: string;
  /** Aircraft key, or empty for all. */
  aircraft: string;
  fromMs?: number;
  toMs?: number;
}

/** The flight log as a PDF: a header naming operator, pilot and period, one row per flight, page totals carried forward. */
export function flightsPdf(flights: Flight[], scope: FlightLogScope, c: ExportCtx): string {
  {
    const { t, data } = c;
    const doc = new PdfDoc(t("logbook.pdf.flightLog"));
    doc.newPage();
    const pilot = data.pilots.find((p) => p.name === scope.pilot);
    const s = data.settings;
    const first = flights[0]?.takeoffMs;
    const last = flights[flights.length - 1]?.takeoffMs;
    const top = heading(doc, t("logbook.pdf.flightLog"), [
      s.operator || s.operatorId ? t("logbook.pdf.operator", { name: s.operator, id: s.operatorId }) : "",
      scope.pilot ? t("logbook.pdf.pilot", { name: scope.pilot, licence: pilot?.licence || "—" }) : t("logbook.pdf.allPilots"),
      scope.aircraft ? t("logbook.pdf.aircraft", { name: describeAircraft(data.aircraft[scope.aircraft], c) }) : t("logbook.pdf.allAircraft"),
      first !== undefined ? t("logbook.pdf.period", { from: localDate(scope.fromMs ?? first), to: localDate(scope.toMs ? scope.toMs - 1 : last!) }) : "",
      t("logbook.pdf.generated", { when: isoLocal(c.nowMs), app: branding.name }),
    ]);
    const cols: Column[] = [
      { title: t("logbook.col.date"), weight: 7 },
      { title: t("logbook.pdf.colTakeoff"), weight: 15 },
      { title: t("logbook.pdf.colLanding"), weight: 15 },
      { title: t("logbook.col.duration"), weight: 6, align: "right" },
      { title: t("logbook.pdf.colAircraft"), weight: 13 },
      { title: t("logbook.col.pilot"), weight: 9 },
      { title: t("logbook.col.light"), weight: 5 },
      { title: t("logbook.pdf.colOperation"), weight: 10 },
      { title: t("logbook.pdf.colRemarks"), weight: 20 },
    ];
    const rows = flights.map((f) => {
      const a = data.aircraft[f.aircraft];
      const op = [f.vlos, f.authorisation].filter(Boolean).join(" · ");
      const remarks = [f.activity, f.remarks, f.occurrence ? `${t("logbook.pdf.occurrence")}: ${f.occurrence}` : "", f.manual ? t("logbook.pdf.manual") : ""]
        .filter(Boolean)
        .join(" — ");
      return [
        localDate(f.takeoffMs),
        `${localTime(f.takeoffMs)}  ${place(f.takeoff, f.site)}`,
        `${localTime(f.landingMs)}  ${place(f.landing, f.site === "" ? "" : f.site)}`,
        fmtDuration(f.airS),
        [aircraftName(a, c.typeName), a?.registration || a?.serial].filter(Boolean).join(" · "),
        f.pilot,
        lightText(t, c.light[f.id]),
        op,
        remarks,
      ];
    });
    let carried = { n: 0, s: 0 };
    table(doc, cols, rows, {
      x: M,
      width: doc.w - 2 * M,
      top,
      topNext: M,
      bottom: doc.h - 46,
      onPageEnd: (onPage, y) => {
        const n = onPage.length;
        const sec = onPage.reduce((sum, i) => sum + flights[i].airS, 0);
        const total = { n: carried.n + n, s: carried.s + sec };
        doc.text(
          M,
          y + 12,
          t("logbook.pdf.pageTotals", {
            page: `${n} · ${fmtHours(sec)}`,
            carried: `${carried.n} · ${fmtHours(carried.s)}`,
            total: `${total.n} · ${fmtHours(total.s)}`,
          }),
          8,
          { bold: true },
        );
        carried = total;
      },
    });
    doc.stamp((page, pages) => footer(doc, c, page, pages, t("logbook.pdf.flightLog")));
    return doc.finish();
  }
}

/** "Copter ABC123 · DJI F450 · S/N 1234 · Reg NO-123" */
export function describeAircraft(a: Aircraft | undefined, c: ExportCtx): string {
  if (!a) return "?";
  const name = aircraftName(a, c.typeName);
  const type = c.typeName(a.class || "other");
  return [
    name.startsWith(type) ? name : `${name} (${type})`,
    a.model,
    a.serial ? c.t("logbook.pdf.serial", { serial: a.serial }) : "",
    a.registration ? c.t("logbook.pdf.registration", { reg: a.registration }) : "",
  ]
    .filter(Boolean)
    .join(" · ");
}

/** One aircraft's technical log: identification, totals, parts and intervals, maintenance records, flights. */
export function aircraftPdf(key: string, c: ExportCtx): string {
  const { t, data } = c;
  const a = data.aircraft[key];
  const totals = aircraftTotals(data, key);
  const flights = data.flights.filter((f) => f.aircraft === key && !f.simulated);
  const records = data.records.filter((r) => r.aircraft === key);
  const doc = new PdfDoc(t("logbook.pdf.techLog"));
  doc.newPage();
  {
    let y = heading(doc, t("logbook.pdf.techLog"), [
      describeAircraft(a, c),
      a?.fcSerial ? t("logbook.pdf.fcSerial", { serial: a.fcSerial }) : "",
      t("logbook.pdf.totals", { flights: totals.flights, hours: fmtHours(totals.airS) }),
      data.settings.operator || data.settings.operatorId ? t("logbook.pdf.operator", { name: data.settings.operator, id: data.settings.operatorId }) : "",
      t("logbook.pdf.generated", { when: isoLocal(c.nowMs), app: branding.name }),
    ]);
    const section = (title: string) => {
      if (y > doc.h - 120) {
        doc.newPage();
        y = M;
      }
      doc.text(M, y + 10, title, 10.5, { bold: true });
      y += 16;
    };
    const tableOn = (cols: Column[], rows: string[][]) => {
      y =
        table(doc, cols, rows, {
          x: M,
          width: doc.w - 2 * M,
          top: y,
          topNext: M,
          bottom: doc.h - 40,
        }) + 14;
    };
    section(t("logbook.pdf.parts"));
    tableOn(
      [
        { title: t("logbook.col.part"), weight: 16 },
        { title: t("logbook.col.serial"), weight: 10 },
        { title: t("logbook.pdf.interval"), weight: 16 },
        { title: t("logbook.pdf.sinceService"), weight: 22 },
        { title: t("logbook.pdf.lastService"), weight: 9 },
        { title: t("logbook.pdf.status"), weight: 9 },
      ],
      (a ? fittedParts(a) : []).map((p) => {
        const st = partStatus(p, totals, c.nowMs);
        const every = [
          p.everyHours ? t("logbook.every.hours", { count: p.everyHours }) : "",
          p.everyFlights ? t("logbook.every.flights", { count: p.everyFlights }) : "",
          p.everyDays ? t("logbook.every.days", { count: p.everyDays }) : "",
        ]
          .filter(Boolean)
          .join(", ");
        return [
          partLabel(p, t),
          p.serial,
          every || "—",
          t("logbook.pdf.used", { hours: fmtHours(st.hours * 3600), flights: st.flights, days: Math.floor(st.days) }),
          localDate(p.sinceMs),
          t(`logbook.due.${st.due}`),
        ];
      }),
    );
    section(t("logbook.pdf.records"));
    if (records.length === 0) {
      doc.text(M, y + 8, t("logbook.pdf.none"), 8, { gray: 0.4 });
      y += 18;
    } else {
      tableOn(
        [
          { title: t("logbook.col.date"), weight: 8 },
          { title: t("logbook.col.part"), weight: 13 },
          { title: t("logbook.col.action"), weight: 10 },
          { title: t("logbook.col.work"), weight: 40 },
          { title: t("logbook.col.by"), weight: 11 },
          { title: t("logbook.pdf.atTotals"), weight: 12, align: "right" },
        ],
        records.map((r) => {
          const p = a?.parts.find((x) => x.id === r.part);
          return [localDate(r.ms), p ? partLabel(p, t) : t("logbook.wholeAircraft"), t(`logbook.action.${r.action}`), r.text, r.by, `${fmtHours(r.airS)} · ${r.flights}`];
        }),
      );
    }
    section(t("logbook.pdf.flights"));
    if (flights.length === 0) {
      doc.text(M, y + 8, t("logbook.pdf.none"), 8, { gray: 0.4 });
      y += 18;
    } else {
      tableOn(
        [
          { title: t("logbook.col.date"), weight: 8 },
          { title: t("logbook.pdf.colTakeoff"), weight: 22 },
          { title: t("logbook.col.duration"), weight: 7, align: "right" },
          { title: t("logbook.col.pilot"), weight: 11 },
          { title: t("logbook.col.light"), weight: 6 },
          { title: t("logbook.pdf.colRemarks"), weight: 36 },
        ],
        flights.map((f) => [
          localDate(f.takeoffMs),
          `${localTime(f.takeoffMs)}–${localTime(f.landingMs)}  ${place(f.takeoff, f.site)}`,
          fmtDuration(f.airS),
          f.pilot,
          lightText(t, c.light[f.id]),
          [f.remarks, f.occurrence ? `${t("logbook.pdf.occurrence")}: ${f.occurrence}` : ""].filter(Boolean).join(" — "),
        ]),
      );
    }
  }
  doc.stamp((page, pages) => footer(doc, c, page, pages, `${t("logbook.pdf.techLog")} · ${aircraftName(a, c.typeName)}`));
  return doc.finish();
}

/** A file name: "flight-log-2026-12-14.pdf". */
export function exportName(stem: string, ext: "csv" | "pdf", nowMs: number): string {
  // Letters of any language are fine in file names; anything else becomes "-".
  const safe = stem
    .normalize("NFC")
    .replace(/[^\p{L}\p{N}._-]+/gu, "-")
    .replace(/^-+|-+$/g, "")
    .toLowerCase();
  return `${safe || "logbook"}-${localDate(nowMs)}.${ext}`;
}
