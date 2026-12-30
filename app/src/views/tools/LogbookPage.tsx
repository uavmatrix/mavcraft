// Logbook: every flight logged by itself (per aircraft and pilot), each
// aircraft's parts and service intervals with the maintenance done on it, and
// exports for the authorities (flight log CSV/PDF, technical log PDF).
// Reminders stay quiet: a status on the aircraft, a row in the preflight
// checklist and a dot on this page in the Tools list, never a pop-up.
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { BookOpen, Download, LineChart, MapPin, Pencil, Plus, Search, Settings2, Trash2, Wrench, X } from "lucide-react";
import {
  PART_KINDS,
  RECORD_ACTIONS,
  aircraftName,
  aircraftTotals,
  applyLogbook,
  dueParts,
  fmtDuration,
  flightTimesOk,
  fmtHours,
  logbookApi,
  newPart,
  partStatus,
  pilotNames,
  pilotTotals,
  nightOf,
  refreshLogbook,
  selectFlights,
  startLogbook,
  useLogbook,
  simNotLogged,
  wholeInterval,
  type Aircraft,
  type Flight,
  type LogbookView,
  type MaintRecord,
  type Part,
  type PartStatus,
  type Pilot,
  type RecordAction,
  type Site,
  fittedParts,
  keepDraft,
} from "../../lib/logbook";
import { aircraftPdf, exportName, flightsCsv, flightsPdf, localDate, localTime, recordsCsv, type ExportCtx } from "../../lib/logbookExport";
import { reviewLog } from "../../lib/logLibrary";
import { setGlyphRenderer } from "../../lib/pdf";
import { canvasGlyphs } from "../../lib/pdfGlyphs";
import { definePrefs } from "../../lib/prefs";
import { menuUnder } from "../../components/ExportMenu";
import { NumberInput } from "../../components/NumberInput";
import { useApp } from "../../lib/store";
import { vehicleName } from "../../lib/fleet";
import { inTauri } from "../../lib/core";
import { isolate } from "../../lib/bidi";
import { locale } from "../../lib/locale";
import { useSecondPress } from "../../lib/useSecondPress";

type Tab = "flights" | "aircraft" | "people";
type Period = "all" | "year" | "12m" | "month";

export const useLogbookPrefs = definePrefs("logbook", {
  tab: "flights" as Tab,
  period: "all" as Period,
  aircraft: "",
  pilot: "",
  showSimulated: false,
  settingsOpen: false,
});

const DAY = 86_400_000;

function periodRange(p: Period, now: number): { fromMs?: number; toMs?: number } {
  const d = new Date(now);
  if (p === "year") return { fromMs: new Date(d.getFullYear(), 0, 1).getTime() };
  if (p === "month") return { fromMs: new Date(d.getFullYear(), d.getMonth(), 1).getTime() };
  if (p === "12m") return { fromMs: now - 365 * DAY };
  return {};
}

const errText = (e: unknown) => String((e as { detail?: string })?.detail ?? e);

/** The logbook page (Tools › Logbook). */
export function LogbookPage() {
  const { t } = useTranslation();
  const view = useLogbook((s) => s.view);
  const prefs = useLogbookPrefs();
  useEffect(() => startLogbook(), []);
  if (!inTauri) return <p className="p-4 text-[12px] text-dim">{t("logbook.desktopOnly")}</p>;
  if (!view) return <p className="p-4 text-[12px] text-dim">{t("logbook.loading")}</p>;
  return (
    <div className="rail-full absolute inset-0 flex flex-col">
      <div className="tools-header flex items-center gap-2 px-3 rail-pad-3 h-10 border-b border-line shrink-0">
        <h2 className="text-[13px] font-semibold me-1">{t("tools.pages.logbook")}</h2>
        <div className="seg">
          {(["flights", "aircraft", "people"] as Tab[]).map((k) => (
            <button key={k} data-on={prefs.tab === k} onClick={() => prefs.set({ tab: k })}>
              {t(`logbook.tab.${k}`)}
            </button>
          ))}
        </div>
        <span className="flex-1" />
        <PilotPicker view={view} />
        <button className="btn h-7" data-on={prefs.settingsOpen} onClick={() => prefs.set({ settingsOpen: !prefs.settingsOpen })}>
          <Settings2 size={13} />
          {t("logbook.settings")}
        </button>
      </div>
      <FlyingStrip view={view} />
      {view.error && <div className="px-3 py-1.5 text-[11.5px] text-bad border-b border-line bg-bad/10">{view.error}</div>}
      <div className="flex-1 flex min-h-0">
        <div className={`flex-1 min-w-0 overflow-y-auto ${prefs.settingsOpen ? "" : "rail-pad"}`}>
          {prefs.tab === "flights" && <FlightsTab view={view} />}
          {prefs.tab === "aircraft" && <AircraftTab view={view} />}
          {prefs.tab === "people" && <PeopleTab view={view} />}
        </div>
        {prefs.settingsOpen && <SettingsPanel view={view} onClose={() => prefs.set({ settingsOpen: false })} />}
      </div>
    </div>
  );
}

function useTypeName() {
  const { t } = useTranslation();
  return (cls: string) => t(`vehicleClass.${cls}`, { defaultValue: cls });
}

function useExportCtx(view: LogbookView): () => ExportCtx {
  const { t } = useTranslation();
  const typeName = useTypeName();
  return () => {
    // PDFs draw names in any language with the system's fonts.
    if (!glyphsSet) {
      glyphsSet = true;
      setGlyphRenderer(canvasGlyphs());
    }
    return { t: (k, o) => t(k, o ?? {}), data: view.data, light: view.light, typeName, nowMs: Date.now() };
  };
}
let glyphsSet = false;

async function save(name: string, pdf: boolean, text: string, toast: (k: "ok" | "error", s: string) => void, t: TFunction) {
  try {
    const path = await logbookApi.export(name, pdf, text);
    if (path) toast("ok", t("logbook.exported", { name: path.split(/[\\/]/).pop() }));
  } catch (e) {
    toast("error", errText(e));
  }
}

function PilotPicker({ view }: { view: LogbookView }) {
  const { t } = useTranslation();
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState("");
  const set = (n: string) => void applyLogbook({ op: "setPilot", name: n }).catch(() => {});
  if (adding)
    return (
      <form
        className="flex items-center gap-1"
        onSubmit={(e) => {
          e.preventDefault();
          if (name.trim()) set(name);
          setAdding(false);
          setName("");
        }}
      >
        <input autoFocus className="input h-7 text-xs w-40" placeholder={t("logbook.pilotName")} value={name} onChange={(e) => setName(e.target.value)} />
        <button className="btn btn-primary h-7 text-xs">{t("logbook.add")}</button>
        <button type="button" className="btn btn-ghost h-7 w-7 p-0" onClick={() => setAdding(false)} aria-label={t("logbook.cancel")}>
          <X size={13} />
        </button>
      </form>
    );
  return (
    <label className="flex items-center gap-1.5 text-[11.5px] text-dim" title={t("logbook.pilotTip")}>
      {t("logbook.pilot")}
      <select
        className={`input h-7 text-xs w-40 ${view.data.pilot ? "" : "border-warn/60"}`}
        value={view.data.pilot}
        onChange={(e) => (e.target.value === "\u0000new" ? setAdding(true) : set(e.target.value))}
      >
        <option value="">{t("logbook.noPilot")}</option>
        {view.data.pilots.map((p) => (
          <option key={p.name} value={p.name}>
            {p.name}
          </option>
        ))}
        <option value={"\u0000new"}>{t("logbook.addPilot")}</option>
      </select>
    </label>
  );
}

function FlyingStrip({ view }: { view: LogbookView }) {
  const { t } = useTranslation();
  const typeName = useTypeName();
  const flying = Object.entries(view.flying);
  if (!flying.length) return null;
  const notLogged = flying.some(([sys]) => simNotLogged(view, sys));
  // Only simulators that aren't logged: no "logged for" line to contradict it.
  const anyLogged = flying.some(([sys]) => !simNotLogged(view, sys));
  return (
    <div className="tools-header flex items-center gap-3 h-8 px-3 rail-pad-3 border-b border-line bg-panel/60 text-[11.5px] shrink-0 whitespace-nowrap">
      <i className="w-2 h-2 rounded-full bg-ok animate-pulse shrink-0" />
      <b className="font-semibold shrink-0">{t("logbook.flyingNow")}</b>
      <span className="flex items-center gap-3 min-w-0 overflow-hidden">
        {flying.map(([sys, s]) => {
          const key = view.fleet[sys];
          const a = key ? view.data.aircraft[key] : undefined;
          // Not in the book yet (its first flight) or a simulator: the name the app shows.
          const name = a ? aircraftName(a, typeName) : vehicleName(Number(sys));
          return (
            <span key={sys} className="num text-muted">
              {name} · {fmtDuration(s)}
            </span>
          );
        })}
      </span>
      <span className="flex-1" />
      {notLogged && <span className="text-dim shrink-0">{t("logbook.flyingSimNotLogged")}</span>}
      {anyLogged && <span className="text-dim shrink-0">{view.data.pilot ? t("logbook.loggedFor", { pilot: view.data.pilot }) : t("logbook.noPilotWarn")}</span>}
    </div>
  );
}

// ------------------------------------------------------------------ flights

function FlightsTab({ view }: { view: LogbookView }) {
  const { t } = useTranslation();
  const typeName = useTypeName();
  const toast = useApp((s) => s.toast);
  const p = useLogbookPrefs();
  const [q, setQ] = useState("");
  const [edit, setEdit] = useState<Flight | null>(null);
  const [exportOpen, setExportOpen] = useState(false);
  const exportAt = useRef<HTMLSpanElement>(null);
  const ctx = useExportCtx(view);
  const d = view.data;
  // The saved filters, without a pilot or aircraft the logbook no longer knows
  // (renamed or removed): the lists would say "All" while hiding every flight.
  const pilots = pilotNames(d);
  const aircraft = Object.values(d.aircraft).filter((a) => p.showSimulated || !a.simulated);
  const byPilot = pilots.includes(p.pilot) ? p.pilot : "";
  const byAircraft = aircraft.some((a) => a.key === p.aircraft) ? p.aircraft : "";
  const range = periodRange(p.period, Date.now());
  const flights = useMemo(
    () => selectFlights(d, { aircraft: byAircraft || undefined, pilot: byPilot || undefined, ...range, simulated: p.showSimulated, q }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [d, byAircraft, byPilot, p.period, p.showSimulated, q],
  );
  const counted = flights.filter((f) => !f.simulated);
  const total = counted.reduce((s, f) => s + f.airS, 0);
  const night = counted.reduce((s, f) => s + nightOf(view.night, f), 0);
  const days = useMemo(() => {
    const out: { day: string; flights: Flight[] }[] = [];
    for (const f of flights) {
      const day = localDate(f.takeoffMs);
      if (out.length && out[out.length - 1].day === day) out[out.length - 1].flights.push(f);
      else out.push({ day, flights: [f] });
    }
    return out;
  }, [flights]);
  const oldestFirst = [...counted].reverse();
  const doExport = (pdf: boolean) => {
    setExportOpen(false);
    const c = ctx();
    const stem = [t("logbook.file.flightLog"), byPilot, byAircraft ? aircraftName(d.aircraft[byAircraft], typeName) : ""].filter(Boolean).join(" ");
    const text = pdf ? flightsPdf(oldestFirst, { pilot: byPilot, aircraft: byAircraft, ...range }, c) : flightsCsv(oldestFirst, c);
    void save(exportName(stem, pdf ? "pdf" : "csv", c.nowMs), pdf, text, toast, t);
  };

  return (
    <div className="flex flex-col min-h-full">
      <div className="flex items-center gap-2 flex-wrap px-3 py-2 border-b border-line/60">
        <select className="input h-7 text-xs w-44" value={byAircraft} onChange={(e) => p.set({ aircraft: e.target.value })} aria-label={t("logbook.col.aircraft")}>
          <option value="">{t("logbook.allAircraft")}</option>
          {aircraft.map((a) => (
            <option key={a.key} value={a.key}>
              {aircraftName(a, typeName)}
            </option>
          ))}
        </select>
        <select className="input h-7 text-xs w-36" value={byPilot} onChange={(e) => p.set({ pilot: e.target.value })} aria-label={t("logbook.col.pilot")}>
          <option value="">{t("logbook.allPilots")}</option>
          {pilots.map((n) => (
            <option key={n} value={n}>
              {n}
            </option>
          ))}
        </select>
        <div className="seg">
          {(["all", "year", "12m", "month"] as Period[]).map((k) => (
            <button key={k} data-on={p.period === k} onClick={() => p.set({ period: k })}>
              {t(`logbook.period.${k}`)}
            </button>
          ))}
        </div>
        {/* Search starts small and grows into the room left, so the row only wraps when it must (Export went to a line of its own at 1440 px). */}
        <label className="flex items-center gap-1.5 h-[26px] basis-[120px] grow max-w-[200px] min-w-0 px-2 rounded-md border border-line text-dim">
          <Search size={13} className="shrink-0" />
          <input className="bg-transparent outline-none flex-1 min-w-0 text-fg text-[12px]" placeholder={t("logbook.search")} value={q} onChange={(e) => setQ(e.target.value)} />
        </label>
        <label className="flex items-center gap-1.5 text-[11.5px] text-muted whitespace-nowrap">
          <input type="checkbox" checked={p.showSimulated} onChange={(e) => p.set({ showSimulated: e.target.checked })} />
          {t("logbook.showSimulated")}
        </label>
        <span className="flex-1" />
        <button className="btn h-7 text-xs" onClick={() => setEdit(blankFlight(view))} disabled={Object.keys(d.aircraft).length === 0} title={t("logbook.addFlightTip")}>
          <Plus size={13} />
          {t("logbook.addFlight")}
        </button>
        <span ref={exportAt}>
          <button className="btn btn-primary h-7 text-xs" onClick={() => setExportOpen(!exportOpen)} disabled={counted.length === 0}>
            <Download size={13} />
            {t("logbook.export")}
          </button>
          {exportOpen && (
            <div style={menuUnder(exportAt.current)} className="fixed z-20 panel p-1 flex flex-col whitespace-normal min-w-[220px] shadow-lg">
              <MenuItem onClick={() => doExport(true)}>{t("logbook.exportPdf")}</MenuItem>
              <MenuItem onClick={() => doExport(false)}>{t("logbook.exportCsv")}</MenuItem>
              <p className="px-2 py-1 text-[10.5px] text-dim max-w-[260px]">{t("logbook.exportNote")}</p>
            </div>
          )}
        </span>
      </div>
      <div className="flex items-center gap-4 px-3 h-8 text-[11.5px] text-muted border-b border-line/60">
        <span>
          <b className="num text-fg">{counted.length}</b> {t("logbook.flightsWord", { count: counted.length })}
        </span>
        <span>
          <b className="num text-fg">{fmtHours(total)}</b> {t("logbook.hoursWord")}
        </span>
        <span>
          <b className="num text-fg">{fmtHours(night)}</b> {t("logbook.nightWord")}
        </span>
      </div>
      {flights.length === 0 ? (
        <Empty title={t("logbook.empty.title")} body={t("logbook.empty.body")} path={view.path} />
      ) : (
        <table className="w-full text-[12px] whitespace-nowrap">
          <thead>
            <tr className="text-[10.5px] text-dim border-b border-line">
              <th className="font-normal text-start ps-3 py-1.5 w-[92px]">{t("logbook.col.time")}</th>
              <th className="font-normal text-end px-2 w-[64px]">{t("logbook.col.duration")}</th>
              <th className="font-normal text-start px-2">{t("logbook.col.aircraft")}</th>
              <th className="font-normal text-start px-2">{t("logbook.col.pilot")}</th>
              <th className="font-normal text-start px-2">{t("logbook.col.site")}</th>
              <th className="font-normal text-end px-2 w-[64px]">{t("logbook.col.maxAlt")}</th>
              <th className="font-normal text-end px-2 w-[72px]">{t("logbook.col.distance")}</th>
              <th className="font-normal text-start px-2">{t("logbook.col.notes")}</th>
              <th className="w-[96px]" />
            </tr>
          </thead>
          {days.map((g) => (
            <tbody key={g.day}>
              <tr>
                <td colSpan={9} className="ps-3 h-6 bg-panel/50 text-[10.5px] text-dim font-semibold tracking-wide uppercase">
                  {new Date(g.flights[0].takeoffMs).toLocaleDateString(locale(), { weekday: "short", year: "numeric", month: "short", day: "numeric" })}
                </td>
              </tr>
              {g.flights.map((f) => (
                <FlightRow key={f.id} f={f} view={view} onEdit={() => setEdit(f)} />
              ))}
            </tbody>
          ))}
        </table>
      )}
      {edit && <FlightEditor key={edit.id} flight={edit} view={view} onClose={() => setEdit(null)} />}
    </div>
  );
}

function blankFlight(view: LogbookView): Flight {
  const now = Date.now();
  const key = Object.values(view.data.aircraft).find((a) => !a.simulated)?.key ?? Object.keys(view.data.aircraft)[0] ?? "";
  return {
    id: "",
    aircraft: key,
    sysid: 0,
    pilot: view.data.pilot,
    armMs: 0,
    disarmMs: 0,
    takeoffMs: now - 15 * 60_000,
    landingMs: now,
    airS: 0,
    takeoff: null,
    landing: null,
    maxAltM: 0,
    maxDistM: 0,
    distanceM: 0,
    maxSpeed: 0,
    gapS: 0,
    ended: "disarmed",
    tlog: null,
    site: "",
    vlos: "VLOS",
    authorisation: "",
    activity: "",
    remarks: "",
    occurrence: "",
    simulated: false,
    manual: true,
  };
}

const Tag = ({ tone, children, title }: { tone: "dim" | "warn" | "bad"; children: ReactNode; title?: string }) => (
  <span
    title={title}
    className={`inline-flex items-center h-[18px] px-1.5 rounded text-[10.5px] whitespace-nowrap ${tone === "bad" ? "bg-bad/14 text-bad" : tone === "warn" ? "bg-warn/14 text-warn" : "bg-raised text-muted"}`}
  >
    {children}
  </span>
);

function FlightRow({ f, view, onEdit }: { f: Flight; view: LogbookView; onEdit: () => void }) {
  const { t } = useTranslation();
  const typeName = useTypeName();
  const a = view.data.aircraft[f.aircraft];
  const light = view.light[f.id];
  return (
    <tr className={`group border-b border-line/40 h-[30px] hover:bg-raised/40 ${f.simulated ? "opacity-60" : ""}`} onDoubleClick={onEdit}>
      <td className="ps-3 num text-muted">
        {localTime(f.takeoffMs)}–{localTime(f.landingMs)}
      </td>
      <td className="num text-end px-2">{fmtDuration(f.airS)}</td>
      <td className="px-2 max-w-[200px] truncate font-medium">{aircraftName(a, typeName)}</td>
      <td className={`px-2 ${f.pilot ? "" : "text-warn"}`}>{f.pilot || t("logbook.noPilotShort")}</td>
      <td className="px-2 max-w-[180px] truncate text-muted" title={f.takeoff ? `${f.takeoff.lat.toFixed(5)}, ${f.takeoff.lon.toFixed(5)}` : undefined}>
        {f.site || (f.takeoff ? `${f.takeoff.lat.toFixed(4)}, ${f.takeoff.lon.toFixed(4)}` : "—")}
      </td>
      <td className="num text-end px-2">{f.manual ? "—" : isolate(`${Math.round(f.maxAltM)} m`)}</td>
      <td className="num text-end px-2">{f.manual ? "—" : f.distanceM >= 1000 ? isolate(`${(f.distanceM / 1000).toFixed(1)} km`) : isolate(`${Math.round(f.distanceM)} m`)}</td>
      <td className="px-2 max-w-0 w-full">
        <span className="flex items-center gap-1 min-w-0">
          {light && light !== "day" && <Tag tone="dim">{t(`logbook.light.${light}`)}</Tag>}
          {f.vlos && f.vlos !== "VLOS" && <Tag tone="dim">{f.vlos}</Tag>}
          {f.occurrence && (
            <Tag tone="bad" title={f.occurrence}>
              {t("logbook.occurrence")}
            </Tag>
          )}
          {f.ended === "linkLost" && (
            <Tag tone="warn" title={t("logbook.linkLostTip")}>
              {t("logbook.ended.linkLost")}
            </Tag>
          )}
          {f.gapS > 0 && f.ended !== "linkLost" && (
            <Tag tone="dim" title={t("logbook.gapTip")}>
              {t("logbook.gap", { time: fmtDuration(f.gapS) })}
            </Tag>
          )}
          {f.simulated && <Tag tone="dim">{t("logbook.simulated")}</Tag>}
          {f.manual && <Tag tone="dim">{t("logbook.manual")}</Tag>}
          <span className="truncate text-muted">{[f.activity, f.remarks].filter(Boolean).join(" · ")}</span>
        </span>
      </td>
      <td className="pe-2 text-end">
        <span className="inline-flex gap-1 opacity-60 group-hover:opacity-100">
          {f.tlog && (
            <button className="btn btn-ghost h-6 w-6 p-0" title={t("logbook.reviewLog")} aria-label={t("logbook.reviewLog")} onClick={() => void reviewLog(f.tlog!)}>
              <LineChart size={13} />
            </button>
          )}
          <button className="btn btn-ghost h-6 w-6 p-0" title={t("logbook.edit")} aria-label={t("logbook.edit")} onClick={onEdit}>
            <Pencil size={12} />
          </button>
        </span>
      </td>
    </tr>
  );
}

/** "2026-12-14T18:01" for a datetime-local input. */
const toInput = (ms: number) => (Number.isFinite(ms) ? `${localDate(ms)}T${localTime(ms)}` : "");
/** An editable copy of `saved`, and `sending`: call it with the copy right before saving it, and with nothing when that failed. */
function useDraft<T>(saved: T) {
  const [draft, setDraft] = useState<T>(saved);
  const last = useRef(saved);
  const sent = useRef<T | undefined>(undefined);
  useEffect(() => {
    const prev = last.current;
    last.current = saved;
    setDraft((x) => keepDraft(x, prev, saved, sent.current));
  }, [saved]);
  const sending = (d?: T) => void (sent.current = d);
  return [draft, setDraft, sending] as const;
}

/** NaN while the box is empty or half typed; `flightTimesOk` keeps that from being saved. */
const fromInput = (s: string) => new Date(s).getTime();

function FlightEditor({ flight, view, onClose }: { flight: Flight; view: LogbookView; onClose: () => void }) {
  const { t } = useTranslation();
  const typeName = useTypeName();
  const toast = useApp((s) => s.toast);
  const [f, setF] = useState<Flight>(flight);
  const remove = useSecondPress();
  const isNew = !flight.id;
  const set = (p: Partial<Flight>) => setF((x) => ({ ...x, ...p }));
  const submit = async () => {
    try {
      const out = f.manual ? { ...f, airS: Math.max(0, (f.landingMs - f.takeoffMs) / 1000) } : f;
      await applyLogbook({ op: "saveFlight", flight: out });
      onClose();
    } catch (e) {
      toast("error", errText(e));
    }
  };
  const del = async () => {
    if (!remove.press()) return;
    try {
      await applyLogbook({ op: "deleteFlight", id: f.id });
      onClose();
    } catch (e) {
      toast("error", errText(e));
    }
  };
  const pilots = [...new Set([...view.data.pilots.map((p) => p.name), f.pilot].filter(Boolean))];
  return (
    <SidePanel title={isNew ? t("logbook.addFlight") : t("logbook.editFlight")} onClose={onClose}>
      {!f.manual && (
        <p className="text-[11px] text-dim">
          {t("logbook.recordedNote", { time: fmtDuration(f.airS), alt: Math.round(f.maxAltM) })}
        </p>
      )}
      {f.manual && (
        <>
          <Field label={t("logbook.col.aircraft")}>
            <select className="input text-xs w-full" value={f.aircraft} onChange={(e) => set({ aircraft: e.target.value })}>
              {Object.values(view.data.aircraft).map((a) => (
                <option key={a.key} value={a.key}>
                  {aircraftName(a, typeName)}
                </option>
              ))}
            </select>
          </Field>
          <Field label={t("logbook.col.takeoff")}>
            <input type="datetime-local" className="input text-xs w-full" value={toInput(f.takeoffMs)} onChange={(e) => set({ takeoffMs: fromInput(e.target.value) })} />
          </Field>
          <Field label={t("logbook.col.landing")}>
            <input type="datetime-local" className="input text-xs w-full" value={toInput(f.landingMs)} onChange={(e) => set({ landingMs: fromInput(e.target.value) })} />
          </Field>
        </>
      )}
      <Field label={t("logbook.col.pilot")}>
        <input className="input text-xs w-full" list="logbook-pilots" value={f.pilot} onChange={(e) => set({ pilot: e.target.value })} />
        <datalist id="logbook-pilots">
          {pilots.map((n) => (
            <option key={n} value={n} />
          ))}
        </datalist>
      </Field>
      <Field label={t("logbook.col.site")}>
        <input className="input text-xs w-full" list="logbook-sites" value={f.site} onChange={(e) => set({ site: e.target.value })} />
        <datalist id="logbook-sites">
          {view.data.sites.map((s) => (
            <option key={s.id} value={s.name} />
          ))}
        </datalist>
      </Field>
      <Field label={t("logbook.col.vlos")}>
        <div className="seg">
          {["VLOS", "EVLOS", "BVLOS"].map((v) => (
            <button key={v} data-on={f.vlos === v} onClick={() => set({ vlos: f.vlos === v ? "" : v })}>
              {v}
            </button>
          ))}
        </div>
      </Field>
      <Field label={t("logbook.col.authorisation")} help={t("logbook.authorisationHelp")}>
        <input className="input text-xs w-full" value={f.authorisation} onChange={(e) => set({ authorisation: e.target.value })} />
      </Field>
      <Field label={t("logbook.col.activity")}>
        <input className="input text-xs w-full" value={f.activity} onChange={(e) => set({ activity: e.target.value })} />
      </Field>
      <Field label={t("logbook.col.remarks")}>
        <textarea className="input text-xs w-full h-16 py-1" value={f.remarks} onChange={(e) => set({ remarks: e.target.value })} />
      </Field>
      <Field label={t("logbook.col.occurrence")} help={t("logbook.occurrenceHelp")}>
        <textarea className="input text-xs w-full h-16 py-1" value={f.occurrence} onChange={(e) => set({ occurrence: e.target.value })} />
      </Field>
      <div className="flex items-center gap-2 pt-1">
        <button className="btn btn-primary h-7 text-xs" onClick={() => void submit()} disabled={!f.aircraft || (f.manual && !flightTimesOk(f))}>
          {t("logbook.save")}
        </button>
        <button className="btn btn-ghost h-7 text-xs" onClick={onClose}>
          {t("logbook.cancel")}
        </button>
        <span className="flex-1" />
        {!isNew && (
          <button className={`btn h-7 text-xs ${remove.asking !== null ? "btn-danger" : "btn-ghost"}`} onClick={() => void del()} onBlur={remove.drop}>
            <Trash2 size={12} />
            {remove.asking !== null ? t("logbook.confirmDelete") : t("logbook.delete")}
          </button>
        )}
      </div>
    </SidePanel>
  );
}

// ----------------------------------------------------------------- aircraft

const DUE_TONE: Record<PartStatus["due"], string> = { ok: "bg-ok", soon: "bg-warn", due: "bg-bad", none: "bg-line" };

function DueBar({ s }: { s: PartStatus }) {
  return (
    <span className="inline-block w-16 h-1.5 rounded-full bg-raised overflow-hidden align-middle">
      <i className={`block h-full ${DUE_TONE[s.due]}`} style={{ width: `${Math.min(100, s.share * 100)}%` }} />
    </span>
  );
}

function AircraftTab({ view }: { view: LogbookView }) {
  const { t } = useTranslation();
  const typeName = useTypeName();
  const p = useLogbookPrefs();
  const d = view.data;
  const now = Date.now();
  const list = Object.values(d.aircraft)
    .filter((a) => p.showSimulated || !a.simulated)
    .sort((a, b) => Number(a.retired) - Number(b.retired) || (aircraftTotals(d, b.key).lastMs ?? 0) - (aircraftTotals(d, a.key).lastMs ?? 0));
  const [sel, setSel] = useState<string>(p.aircraft || list[0]?.key || "");
  const a = d.aircraft[sel] ?? list[0];
  const added = (key: string) => setSel(key);
  if (!list.length)
    return (
      <div>
        <Empty title={t("logbook.noAircraft.title")} body={t("logbook.noAircraft.body")} path={view.path} />
        <div className="max-w-[520px] mx-auto px-3 pt-2">
          <AddAircraft view={view} onAdded={added} />
        </div>
      </div>
    );
  return (
    <div className="flex min-h-full">
      <div className="w-[260px] shrink-0 border-e border-line py-1">
        <div className="mx-1.5 mb-1">
          <AddAircraft view={view} onAdded={added} />
        </div>
        {list.map((x) => {
          const tot = aircraftTotals(d, x.key);
          const due = dueParts(d, now, x.key);
          const worst = due[0]?.status.due;
          const live = Object.entries(view.fleet).find(([, k]) => k === x.key)?.[0];
          return (
            <button
              key={x.key}
              onClick={() => setSel(x.key)}
              className={`w-[calc(100%-12px)] mx-1.5 my-0.5 px-2 py-1.5 rounded text-start flex flex-col gap-0.5 ${a?.key === x.key ? "bg-raised" : "hover:bg-raised/50"} ${x.retired ? "opacity-50" : ""}`}
            >
              <span className="flex items-center gap-1.5 text-[12px] font-medium">
                <span className="truncate">{aircraftName(x, typeName)}</span>
                {live && <i className="w-1.5 h-1.5 rounded-full bg-ok shrink-0" title={t("logbook.connectedAs", { sysid: live })} />}
                <span className="flex-1" />
                {worst && <i className={`w-2 h-2 rounded-full shrink-0 ${worst === "due" ? "bg-bad" : "bg-warn"}`} title={t(`logbook.due.${worst}`)} />}
              </span>
              <span className="num text-[10.5px] text-dim">
                {t("logbook.aircraftLine", { flights: tot.flights, hours: fmtHours(tot.airS) })}
                {x.simulated ? ` · ${t("logbook.simulated")}` : ""}
                {x.retired ? ` · ${t("logbook.retired")}` : ""}
              </span>
            </button>
          );
        })}
      </div>
      {a && <AircraftDetail key={a.key} a={a} view={view} />}
    </div>
  );
}

const CLASSES = ["copter", "plane", "rover", "boat", "sub", "other"] as const;

/** An aircraft added by hand: one flown before MavCraft, or without a flight controller that reports a serial. */
function AddAircraft({ view, onAdded }: { view: LogbookView; onAdded: (key: string) => void }) {
  const { t } = useTranslation();
  const typeName = useTypeName();
  const toast = useApp((s) => s.toast);
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [cls, setCls] = useState<string>("copter");
  const [busy, setBusy] = useState(false);
  if (!open)
    return (
      <button className="btn btn-ghost h-7 text-xs w-full justify-start" onClick={() => setOpen(true)}>
        <Plus size={13} />
        {t("logbook.addAircraft")}
      </button>
    );
  const add = async () => {
    const before = new Set(Object.keys(view.data.aircraft));
    const now = Date.now();
    const aircraft: Aircraft = {
      key: "",
      name: name.trim(),
      firmware: "",
      class: cls,
      mavType: 0,
      fcSerial: "",
      model: "",
      serial: "",
      registration: "",
      baseAirS: 0,
      baseFlights: 0,
      firstSeenMs: now,
      lastSysid: 0,
      retired: false,
      simulated: false,
      parts: [newPart("airframe", now, { airS: 0, flights: 0, lastMs: null })],
    };
    setBusy(true);
    try {
      await applyLogbook({ op: "saveAircraft", aircraft });
      const key = Object.keys(useLogbook.getState().view?.data.aircraft ?? {}).find((k) => !before.has(k));
      if (key) onAdded(key);
      setOpen(false);
      setName("");
    } catch (e) {
      toast("error", errText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <form
      className="flex flex-col gap-1.5 p-2 rounded bg-raised/50"
      onSubmit={(e) => {
        e.preventDefault();
        if (name.trim()) void add();
      }}
    >
      <input autoFocus className="input text-xs w-full" placeholder={t("logbook.name")} value={name} onChange={(e) => setName(e.target.value)} />
      <select className="input text-xs w-full" value={cls} onChange={(e) => setCls(e.target.value)} aria-label={t("logbook.type")}>
        {CLASSES.map((c) => (
          <option key={c} value={c}>
            {typeName(c)}
          </option>
        ))}
      </select>
      <p className="text-[10.5px] text-dim">{t("logbook.addAircraftHelp")}</p>
      <div className="flex gap-1.5">
        <button type="submit" className="btn btn-primary h-7 text-xs" disabled={busy || !name.trim()}>
          {t("logbook.add")}
        </button>
        <button type="button" className="btn btn-ghost h-7 text-xs" onClick={() => setOpen(false)}>
          {t("logbook.cancel")}
        </button>
      </div>
    </form>
  );
}

function AircraftDetail({ a, view }: { a: Aircraft; view: LogbookView }) {
  const { t } = useTranslation();
  const typeName = useTypeName();
  const toast = useApp((s) => s.toast);
  const ctx = useExportCtx(view);
  const d = view.data;
  const now = Date.now();
  const totals = aircraftTotals(d, a.key);
  // The form edits the parts on the aircraft now; removed parts stay in the
  // book (the core keeps them for their records) but not in the form.
  const saved = useMemo(() => ({ ...a, parts: fittedParts(a) }), [a]);
  // The book refreshes every few seconds: take the new copy only while
  // nothing is being edited, so typing isn't lost.
  const [draft, setDraft, sending] = useDraft<Aircraft>(saved);
  const [logWork, setLogWork] = useState<string | null>(null);
  const dirty = JSON.stringify(draft) !== JSON.stringify(saved);
  const isSaved = (id: string) => saved.parts.some((q) => q.id === id);
  const set = (p: Partial<Aircraft>) => setDraft((x) => ({ ...x, ...p }));
  const setPart = (id: string, p: Partial<Part>) => setDraft((x) => ({ ...x, parts: x.parts.map((q) => (q.id === id ? { ...q, ...p } : q)) }));
  const submit = async () => {
    sending(draft);
    try {
      // New parts get their ids from the core.
      await applyLogbook({ op: "saveAircraft", aircraft: { ...draft, parts: draft.parts.map((q) => (isSaved(q.id) ? q : { ...q, id: "" })) } });
    } catch (e) {
      sending();
      toast("error", errText(e));
    }
  };
  const records = d.records.filter((r) => r.aircraft === a.key).slice().reverse();
  const num = (v: string) => (v.trim() === "" ? null : Math.max(0, Number(v)));
  return (
    <div className="flex-1 min-w-0 p-3 flex flex-col gap-4">
      <div className="flex items-center gap-2">
        <h3 className="text-[14px] font-semibold">{aircraftName(a, typeName)}</h3>
        <span className="text-[11px] text-dim">{typeName(a.class || "other")}</span>
        <span className="num text-[11px] text-muted">{t("logbook.aircraftLine", { flights: totals.flights, hours: fmtHours(totals.airS) })}</span>
        <span className="flex-1" />
        <button
          className="btn h-7 text-xs"
          onClick={() => {
            const c = ctx();
            void save(exportName(`${t("logbook.file.techLog")} ${aircraftName(a, typeName)}`, "pdf", c.nowMs), true, aircraftPdf(a.key, c), toast, t);
          }}
        >
          <Download size={13} />
          {t("logbook.exportTechLog")}
        </button>
        <button
          className="btn h-7 text-xs"
          disabled={records.length === 0}
          onClick={() => {
            const c = ctx();
            void save(exportName(`${t("logbook.file.maintenance")} ${aircraftName(a, typeName)}`, "csv", c.nowMs), false, recordsCsv(records.slice().reverse(), c), toast, t);
          }}
        >
          <Download size={13} />
          {t("logbook.exportRecords")}
        </button>
      </div>

      <section className="grid grid-cols-[repeat(auto-fill,minmax(200px,1fr))] gap-x-3 gap-y-2 max-w-[920px]">
        <Field label={t("logbook.name")}>
          <input className="input text-xs w-full" placeholder={aircraftName({ ...a, name: "" }, typeName)} value={draft.name} onChange={(e) => set({ name: e.target.value })} />
        </Field>
        <Field label={t("logbook.model")}>
          <input className="input text-xs w-full" value={draft.model} onChange={(e) => set({ model: e.target.value })} />
        </Field>
        <Field label={t("logbook.col.serial")}>
          <input className="input text-xs w-full" value={draft.serial} onChange={(e) => set({ serial: e.target.value })} />
        </Field>
        <Field label={t("logbook.col.registration")} help={t("logbook.registrationHelp")}>
          <input className="input text-xs w-full" value={draft.registration} onChange={(e) => set({ registration: e.target.value })} />
        </Field>
        <Field label={t("logbook.baseHours")} help={t("logbook.baseHelp")}>
          <NumberInput min={0} step={0.1} className="input num text-xs w-full" value={Math.round((draft.baseAirS / 3600) * 10) / 10} onChange={(v) => set({ baseAirS: v * 3600 })} />
        </Field>
        <Field label={t("logbook.baseFlights")}>
          <NumberInput whole min={0} step={1} className="input num text-xs w-full" value={draft.baseFlights} onChange={(v) => set({ baseFlights: v })} />
        </Field>
        <Field label={t("logbook.col.fcSerial")} help={t("logbook.fcSerialHelp")}>
          <span className="num text-[11px] text-muted break-all">{a.fcSerial || t("logbook.noFcSerial")}</span>
        </Field>
        <Field label={t("logbook.status")}>
          <label className="flex items-center gap-1.5 text-[12px]">
            <input type="checkbox" checked={draft.retired} onChange={(e) => set({ retired: e.target.checked })} />
            {t("logbook.retired")}
          </label>
        </Field>
      </section>

      <section>
        <div className="flex items-center gap-2 mb-1">
          <h4 className="text-[12px] font-semibold">{t("logbook.parts")}</h4>
          <span className="text-[11px] text-dim">{t("logbook.partsHelp")}</span>
          <span className="flex-1" />
          <select
            className="input h-7 text-xs w-40"
            value=""
            onChange={(e) => e.target.value && setDraft((x) => ({ ...x, parts: [...x.parts, { ...newPart(e.target.value as Part["kind"], now, totals), id: `new-${Date.now()}` }] }))}
          >
            <option value="">{t("logbook.addPart")}</option>
            {PART_KINDS.map((k) => (
              <option key={k} value={k}>
                {t(`logbook.partKind.${k}`)}
              </option>
            ))}
          </select>
        </div>
        <div className="overflow-x-auto">
        <table className="w-full text-[12px] whitespace-nowrap">
          <thead>
            <tr className="text-[10.5px] text-dim border-b border-line">
              <th className="font-normal text-start py-1">{t("logbook.col.part")}</th>
              <th className="font-normal text-start px-2">{t("logbook.col.serial")}</th>
              <th className="font-normal text-start px-2">{t("logbook.every.title")}</th>
              <th className="font-normal text-start px-2">{t("logbook.sinceService")}</th>
              <th className="font-normal text-start px-2">{t("logbook.status")}</th>
              {/* Kept in view when the table scrolls sideways (narrow window, long words). */}
              <th className="sticky end-0 bg-bg" />
            </tr>
          </thead>
          <tbody>
            {draft.parts.map((q) => {
              const s = partStatus(q, totals, now);
              return (
                <tr key={q.id} className="border-b border-line/40 h-[32px]">
                  <td className="pe-2">
                    <input className="input h-6 text-xs w-36" placeholder={t(`logbook.partKind.${q.kind}`)} value={q.name} onChange={(e) => setPart(q.id, { name: e.target.value })} />
                  </td>
                  <td className="px-2">
                    <input className="input h-6 text-xs w-24" value={q.serial} onChange={(e) => setPart(q.id, { serial: e.target.value })} />
                  </td>
                  <td className="px-2">
                    <span className="inline-flex items-center gap-1 text-[11px] text-dim">
                      <input type="number" min={0} className="input num h-6 text-xs w-14" value={q.everyHours ?? ""} onChange={(e) => setPart(q.id, { everyHours: num(e.target.value) })} />
                      {t("logbook.every.h")}
                      <input type="number" min={0} className="input num h-6 text-xs w-14" value={q.everyFlights ?? ""} onChange={(e) => setPart(q.id, { everyFlights: wholeInterval(e.target.value) })} />
                      {t("logbook.every.fl")}
                      <input type="number" min={0} className="input num h-6 text-xs w-14" value={q.everyDays ?? ""} onChange={(e) => setPart(q.id, { everyDays: wholeInterval(e.target.value) })} />
                      {t("logbook.every.d")}
                    </span>
                  </td>
                  <td className="px-2 num text-[11px] text-muted" title={t("logbook.usedTip", { hours: fmtHours(s.hours * 3600), flights: s.flights, days: Math.floor(s.days) })}>
                    {t("logbook.usedLine", { hours: fmtHours(s.hours * 3600), flights: s.flights, days: Math.floor(s.days) })}
                  </td>
                  <td className="px-2">
                    <span className="inline-flex items-center gap-1.5 text-[11px]">
                      <DueBar s={s} />
                      <span className={s.due === "due" ? "text-bad" : s.due === "soon" ? "text-warn" : "text-dim"}>{t(`logbook.due.${s.due}`)}</span>
                    </span>
                  </td>
                  <td className="text-end sticky end-0 bg-bg ps-1">
                    <button className="btn btn-ghost h-6 px-1.5 text-[11px]" disabled={dirty || !isSaved(q.id)} title={dirty ? t("logbook.saveFirst") : t("logbook.logWork")} aria-label={t("logbook.logWork")} onClick={() => setLogWork(q.id)}>
                      <Wrench size={12} />
                    </button>
                    {q.kind !== "airframe" && (
                      <button className="btn btn-ghost h-6 w-6 p-0" aria-label={t("logbook.removePart")} title={t("logbook.removePart")} onClick={() => setDraft((x) => ({ ...x, parts: x.parts.filter((r) => r.id !== q.id) }))}>
                        <X size={12} />
                      </button>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
        </div>
      </section>

      <div className="flex items-center gap-2">
        <button className="btn btn-primary h-7 text-xs" disabled={!dirty} onClick={() => void submit()}>
          {t("logbook.save")}
        </button>
        {dirty && (
          <button className="btn btn-ghost h-7 text-xs" onClick={() => setDraft(saved)}>
            {t("logbook.cancel")}
          </button>
        )}
      </div>

      <section>
        <div className="flex items-center gap-2 mb-1">
          <h4 className="text-[12px] font-semibold">{t("logbook.records")}</h4>
          <span className="text-[11px] text-dim">{t("logbook.recordsHelp")}</span>
          <span className="flex-1" />
          <button className="btn h-7 text-xs" disabled={dirty} onClick={() => setLogWork("")}>
            <Wrench size={13} />
            {t("logbook.logWork")}
          </button>
        </div>
        {records.length === 0 ? (
          <p className="text-[11.5px] text-dim py-2">{t("logbook.noRecords")}</p>
        ) : (
          <table className="w-full text-[12px]">
            <tbody>
              {records.map((r) => (
                <RecordRow key={r.id} r={r} a={a} />
              ))}
            </tbody>
          </table>
        )}
      </section>
      {logWork !== null && <WorkEditor a={a} part={logWork} onClose={() => setLogWork(null)} />}
    </div>
  );
}

function RecordRow({ r, a }: { r: MaintRecord; a: Aircraft }) {
  const { t } = useTranslation();
  const toast = useApp((s) => s.toast);
  const remove = useSecondPress();
  const part = a.parts.find((p) => p.id === r.part);
  return (
    <tr className="group border-b border-line/40 align-top">
      <td className="py-1.5 pe-2 num text-muted whitespace-nowrap w-[88px]">{localDate(r.ms)}</td>
      <td className="py-1.5 px-2 whitespace-nowrap w-[150px]">{part ? `${part.name || t(`logbook.partKind.${part.kind}`)}${part.removed ? ` (${t("logbook.partRemoved")})` : ""}` : t("logbook.wholeAircraft")}</td>
      <td className="py-1.5 px-2 whitespace-nowrap w-[110px]">
        <Tag tone={r.action === "defect" ? "bad" : "dim"}>{t(`logbook.action.${r.action}`)}</Tag>
      </td>
      <td className="py-1.5 px-2">{r.text}</td>
      <td className="py-1.5 px-2 whitespace-nowrap text-muted">{r.by}</td>
      <td className="py-1.5 px-2 whitespace-nowrap num text-dim text-end" title={t("logbook.atTotalsTip")}>
        {fmtHours(r.airS)} · {r.flights}
      </td>
      <td className="py-1 text-end w-[70px]">
        <button
          className={`btn h-6 px-1.5 text-[11px] opacity-0 group-hover:opacity-100 focus-visible:opacity-100 pointer-coarse:opacity-100 ${remove.asking !== null ? "btn-danger opacity-100" : "btn-ghost"}`}
          onClick={() => {
            if (!remove.press()) return;
            void applyLogbook({ op: "deleteRecord", id: r.id }).catch((e) => toast("error", errText(e)));
          }}
          onBlur={remove.drop}
        >
          <Trash2 size={11} />
          {remove.asking !== null ? t("logbook.confirmDelete") : ""}
        </button>
      </td>
    </tr>
  );
}

function WorkEditor({ a, part, onClose }: { a: Aircraft; part: string; onClose: () => void }) {
  const { t } = useTranslation();
  const toast = useApp((s) => s.toast);
  const view = useLogbook((s) => s.view);
  const [r, setR] = useState<MaintRecord>({ id: "", aircraft: a.key, part, ms: Date.now(), action: part ? "service" : "inspection", text: "", by: view?.data.pilot ?? "", airS: 0, flights: 0 });
  const set = (p: Partial<MaintRecord>) => setR((x) => ({ ...x, ...p }));
  const resets = ["service", "replacement", "repair", "rectification"].includes(r.action) && !!r.part;
  const submit = async () => {
    try {
      await applyLogbook({ op: "saveRecord", record: r });
      onClose();
    } catch (e) {
      toast("error", errText(e));
    }
  };
  return (
    <SidePanel title={t("logbook.logWork")} onClose={onClose}>
      <Field label={t("logbook.col.part")}>
        <select className="input text-xs w-full" value={r.part} onChange={(e) => set({ part: e.target.value })}>
          <option value="">{t("logbook.wholeAircraft")}</option>
          {fittedParts(a).map((p) => (
            <option key={p.id} value={p.id}>
              {p.name || t(`logbook.partKind.${p.kind}`)}
            </option>
          ))}
        </select>
      </Field>
      <Field label={t("logbook.col.action")}>
        <select className="input text-xs w-full" value={r.action} onChange={(e) => set({ action: e.target.value as RecordAction })}>
          {RECORD_ACTIONS.map((k) => (
            <option key={k} value={k}>
              {t(`logbook.action.${k}`)}
            </option>
          ))}
        </select>
      </Field>
      <Field label={t("logbook.col.date")}>
        <input type="date" className="input text-xs w-full" value={Number.isFinite(r.ms) ? localDate(r.ms) : ""} max={localDate(Date.now())} onChange={(e) => set({ ms: new Date(`${e.target.value}T12:00`).getTime() })} />
      </Field>
      <Field label={t("logbook.col.work")}>
        <textarea autoFocus className="input text-xs w-full h-20 py-1" value={r.text} onChange={(e) => set({ text: e.target.value })} />
      </Field>
      <Field label={t("logbook.col.by")}>
        <input className="input text-xs w-full" value={r.by} onChange={(e) => set({ by: e.target.value })} />
      </Field>
      {resets && <p className="text-[11px] text-dim">{t("logbook.resetsNote")}</p>}
      <div className="flex items-center gap-2 pt-1">
        <button className="btn btn-primary h-7 text-xs" disabled={!r.text.trim() || !Number.isFinite(r.ms)} onClick={() => void submit()}>
          {t("logbook.save")}
        </button>
        <button className="btn btn-ghost h-7 text-xs" onClick={onClose}>
          {t("logbook.cancel")}
        </button>
      </div>
    </SidePanel>
  );
}

// ---------------------------------------------------------- pilots and sites

type PilotRow = Pilot & { from: string };

function PeopleTab({ view }: { view: LogbookView }) {
  const { t } = useTranslation();
  const toast = useApp((s) => s.toast);
  const d = view.data;
  // Each row remembers the name it was saved under, so a new name renames
  // that pilot everywhere (flights, records) instead of adding another.
  const rows = useMemo(() => d.pilots.map((p) => ({ ...p, from: p.name })), [d.pilots]);
  const [pilots, setPilots, sendingPilots] = useDraft<PilotRow[]>(rows);
  const [sites, setSites, sendingSites] = useDraft<Site[]>(d.sites);
  const saveSites = async () => {
    sendingSites(sites);
    try {
      await applyLogbook({ op: "saveSites", sites });
    } catch (e) {
      sendingSites();
      tell(e);
    }
  };
  const savePilots = async () => {
    try {
      for (const p of pilots) {
        if (p.from && p.name.trim() && p.name.trim() !== p.from) await applyLogbook({ op: "renamePilot", from: p.from, to: p.name.trim() });
      }
      // Only now: the renames refresh the book too, and a later one may fail.
      sendingPilots(pilots);
      await applyLogbook({ op: "savePilots", pilots: pilots.map(({ name, licence }) => ({ name: name.trim(), licence })) });
    } catch (e) {
      sendingPilots();
      tell(e);
    }
  };
  const lastTakeoff = [...d.flights].reverse().find((f) => f.takeoff)?.takeoff ?? null;
  const tell = (e: unknown) => toast("error", errText(e));
  const pilotsDirty = JSON.stringify(pilots) !== JSON.stringify(rows);
  const sitesDirty = JSON.stringify(sites) !== JSON.stringify(d.sites);
  return (
    <div className="p-3 flex flex-col gap-5 max-w-[860px]">
      <section>
        <div className="flex items-center gap-2 mb-1">
          <h4 className="text-[12px] font-semibold">{t("logbook.pilots")}</h4>
          <span className="flex-1" />
          <button className="btn h-7 text-xs" onClick={() => setPilots([...pilots, { name: "", licence: "", from: "" }])}>
            <Plus size={13} />
            {t("logbook.addPilot")}
          </button>
        </div>
        <table className="w-full text-[12px]">
          <thead>
            <tr className="text-[10.5px] text-dim border-b border-line">
              <th className="font-normal text-start py-1">{t("logbook.col.pilot")}</th>
              <th className="font-normal text-start px-2">{t("logbook.col.licence")}</th>
              <th className="font-normal text-end px-2">{t("logbook.flightsWord", { count: 2 })}</th>
              <th className="font-normal text-end px-2">{t("logbook.hoursWord")}</th>
              <th className="font-normal text-end px-2">{t("logbook.nightWord")}</th>
              <th className="font-normal text-end px-2">{t("logbook.lastFlight")}</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {pilots.map((p, i) => {
              const tot = pilotTotals(d, view.night, p.from || p.name);
              return (
                <tr key={i} className="border-b border-line/40 h-[32px]">
                  <td className="pe-2">
                    <input className="input h-6 text-xs w-48" value={p.name} onChange={(e) => setPilots(pilots.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)))} />
                  </td>
                  <td className="px-2">
                    <input className="input h-6 text-xs w-48" placeholder={t("logbook.licencePlaceholder")} value={p.licence} onChange={(e) => setPilots(pilots.map((x, j) => (j === i ? { ...x, licence: e.target.value } : x)))} />
                  </td>
                  <td className="px-2 num text-end">{tot.flights}</td>
                  <td className="px-2 num text-end">{fmtHours(tot.airS)}</td>
                  <td className="px-2 num text-end">{fmtHours(tot.nightS)}</td>
                  <td className="px-2 num text-end text-muted">{tot.lastMs ? localDate(tot.lastMs) : "—"}</td>
                  <td className="text-end">
                    <button className="btn btn-ghost h-6 w-6 p-0" aria-label={t("logbook.delete")} onClick={() => setPilots(pilots.filter((_, j) => j !== i))}>
                      <X size={12} />
                    </button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
        {pilotsDirty && (
          <button className="btn btn-primary h-7 text-xs mt-2" onClick={() => void savePilots()}>
            {t("logbook.save")}
          </button>
        )}
      </section>

      <section>
        <div className="flex items-center gap-2 mb-1">
          <h4 className="text-[12px] font-semibold">{t("logbook.sites")}</h4>
          <span className="text-[11px] text-dim">{t("logbook.sitesHelp")}</span>
          <span className="flex-1" />
          <button
            className="btn h-7 text-xs"
            disabled={!lastTakeoff}
            title={lastTakeoff ? undefined : t("logbook.noTakeoffYet")}
            onClick={() => lastTakeoff && setSites([...sites, { id: "", name: "", lat: lastTakeoff.lat, lon: lastTakeoff.lon, radiusM: 300 }])}
          >
            <MapPin size={13} />
            {t("logbook.addSiteHere")}
          </button>
        </div>
        <table className="w-full text-[12px]">
          <thead>
            <tr className="text-[10.5px] text-dim border-b border-line">
              <th className="font-normal text-start py-1">{t("logbook.col.site")}</th>
              <th className="font-normal text-start px-2">{t("logbook.col.takeoffLat")}</th>
              <th className="font-normal text-start px-2">{t("logbook.col.takeoffLon")}</th>
              <th className="font-normal text-start px-2">{t("logbook.radius")}</th>
              <th className="font-normal text-end px-2">{t("logbook.flightsWord", { count: 2 })}</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {sites.map((s, i) => {
              const upd = (p: Partial<Site>) => setSites(sites.map((x, j) => (j === i ? { ...x, ...p } : x)));
              return (
                <tr key={s.id || i} className="border-b border-line/40 h-[32px]">
                  <td className="pe-2">
                    <input className="input h-6 text-xs w-48" value={s.name} onChange={(e) => upd({ name: e.target.value })} />
                  </td>
                  <td className="px-2">
                    <NumberInput min={-90} max={90} step={0.00001} className="input num h-6 text-xs w-28" value={s.lat} onChange={(v) => upd({ lat: v })} />
                  </td>
                  <td className="px-2">
                    <NumberInput min={-180} max={180} step={0.00001} className="input num h-6 text-xs w-28" value={s.lon} onChange={(v) => upd({ lon: v })} />
                  </td>
                  <td className="px-2">
                    <NumberInput min={10} step={10} className="input num h-6 text-xs w-20" value={s.radiusM} onChange={(v) => upd({ radiusM: v })} /> m
                  </td>
                  <td className="px-2 num text-end">{d.flights.filter((f) => f.site === s.name && !f.simulated).length}</td>
                  <td className="text-end">
                    <button className="btn btn-ghost h-6 w-6 p-0" aria-label={t("logbook.delete")} onClick={() => setSites(sites.filter((_, j) => j !== i))}>
                      <X size={12} />
                    </button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
        {sitesDirty && (
          <button className="btn btn-primary h-7 text-xs mt-2" onClick={() => void saveSites()}>
            {t("logbook.save")}
          </button>
        )}
        <p className="text-[11px] text-dim mt-1">{t("logbook.sitesNote")}</p>
      </section>
    </div>
  );
}

// ------------------------------------------------------------------ settings

function SettingsPanel({ view, onClose }: { view: LogbookView; onClose: () => void }) {
  const { t } = useTranslation();
  const toast = useApp((s) => s.toast);
  const s = view.data.settings;
  const [op, setOp] = useState({ operator: s.operator, operatorId: s.operatorId });
  const apply = (p: Partial<typeof s>) => void applyLogbook({ op: "saveSettings", settings: { ...s, ...p } }).catch((e) => toast("error", errText(e)));
  return (
    <aside className="w-[300px] shrink-0 border-s border-line overflow-y-auto p-3 flex flex-col gap-3 rail-pad-3">
      <div className="flex items-center">
        <h4 className="text-[12px] font-semibold flex-1">{t("logbook.settings")}</h4>
        <button className="btn btn-ghost h-6 w-6 p-0" onClick={onClose} aria-label={t("logbook.cancel")}>
          <X size={13} />
        </button>
      </div>
      <Field label={t("logbook.nightRule.title")} help={t(`logbook.nightRule.${s.nightRule}Help`)}>
        <div className="seg">
          {(["civil", "part107"] as const).map((k) => (
            <button key={k} data-on={s.nightRule === k} onClick={() => apply({ nightRule: k })}>
              {t(`logbook.nightRule.${k}`)}
            </button>
          ))}
        </div>
      </Field>
      <Field label={t("logbook.operator")} help={t("logbook.operatorHelp")}>
        <input className="input text-xs w-full" placeholder={t("logbook.operatorName")} value={op.operator} onChange={(e) => setOp({ ...op, operator: e.target.value })} onBlur={() => apply(op)} />
        <input className="input text-xs w-full mt-1" placeholder={t("logbook.operatorId")} value={op.operatorId} onChange={(e) => setOp({ ...op, operatorId: e.target.value })} onBlur={() => apply(op)} />
      </Field>
      <label className="flex items-start gap-2 text-[12px]">
        <input type="checkbox" className="mt-0.5" checked={s.keepSimulated} onChange={(e) => apply({ keepSimulated: e.target.checked })} />
        <span>
          {t("logbook.keepSimulated")}
          <span className="block text-[11px] text-dim">{t("logbook.keepSimulatedHelp")}</span>
        </span>
      </label>
      <Field label={t("logbook.file.title")} help={t("logbook.file.help")}>
        <span className="num text-[11px] text-muted break-all">{view.path ?? "—"}</span>
      </Field>
      <button className="btn btn-ghost h-7 text-xs self-start" onClick={() => void refreshLogbook()}>
        <BookOpen size={13} />
        {t("logbook.reload")}
      </button>
    </aside>
  );
}

// ------------------------------------------------------------------- pieces

function Field({ label, help, children }: { label: string; help?: string; children: ReactNode }) {
  return (
    <label className="flex flex-col gap-1 min-w-0">
      <span className="text-[11px] text-dim">{label}</span>
      {children}
      {help && <span className="text-[10.5px] text-dim leading-snug">{help}</span>}
    </label>
  );
}

function SidePanel({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  return (
    <div className="absolute inset-y-0 end-0 z-30 w-[calc(340px+var(--under-rail))] bg-panel border-s border-line shadow-2xl p-3 pe-[calc(var(--under-rail)+0.75rem)] flex flex-col gap-2.5 overflow-y-auto" role="dialog" aria-label={title}>
      <div className="flex items-center">
        <h4 className="text-[13px] font-semibold flex-1">{title}</h4>
        <button className="btn btn-ghost h-6 w-6 p-0" onClick={onClose} aria-label={title}>
          <X size={13} />
        </button>
      </div>
      {children}
    </div>
  );
}

function MenuItem({ onClick, children }: { onClick: () => void; children: ReactNode }) {
  return (
    <button className="text-start px-2 py-1.5 rounded text-[12px] hover:bg-raised" onClick={onClick}>
      {children}
    </button>
  );
}

function Empty({ title, body, path }: { title: string; body: string; path: string | null }) {
  return (
    <div className="max-w-[520px] mx-auto pt-[10vh] flex flex-col gap-2 text-[12px] px-3">
      <h3 className="text-[14px] font-semibold">{title}</h3>
      <p className="text-muted">{body}</p>
      {path && <p className="num text-dim text-[11px] break-all">{path}</p>}
    </div>
  );
}

/** Any part due now: the Tools list shows a dot on Logbook. */
export function useMaintenanceDue(): number {
  const view = useLogbook((s) => s.view);
  useEffect(() => startLogbook(), []);
  return view ? dueParts(view.data, Date.now()).filter((d) => d.status.due === "due").length : 0;
}
