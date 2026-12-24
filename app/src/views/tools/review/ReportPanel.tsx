// The automatic report: one line per check, PASS/WARN/FAIL in plain words,
// with a button to graph what the check looked at, around the moment it
// found. The flight's numbers and its events follow.
import { useTranslation } from "react-i18next";
import i18n from "../../../i18n";
import { LineChart, Search } from "lucide-react";
import { memo, useMemo, useState } from "react";
import { eventSeverity, eventText, fmtLogTime, panView, pushZoom, showCheck, useReview, zoomView, type LogEvent, type Status } from "../../../lib/review";
import { showGraph } from "../../../lib/reviewLayout";
import { fmtDist, fmtUnit, useUnits } from "../../../lib/units";

export const STATUS_CLASS: Record<Status, string> = {
  pass: "bg-ok/15 text-ok border-ok/40",
  warn: "bg-warn/15 text-warn border-warn/40",
  fail: "bg-bad/15 text-bad border-bad/40",
  na: "bg-raised text-dim border-line",
};

export function StatusPill({ s }: { s: Status }) {
  const { t } = useTranslation();
  return <span className={`inline-flex justify-center w-12 shrink-0 rounded border text-[10px] font-semibold leading-4 ${STATUS_CLASS[s]}`}>{t(`review.status.${s}`)}</span>;
}

export function ReportPanel() {
  const { t } = useTranslation();
  const info = useReview((s) => s.info);
  const report = useReview((s) => s.report);
  useUnits((s) => s.dist + s.alt + s.speed);
  if (!info) return null;
  const st = info.stats;
  const stat = (label: string, value: string) => (
    <div className="flex flex-col">
      <span className="text-[10.5px] text-dim">{label}</span>
      <span className="num text-[13px]">{value}</span>
    </div>
  );
  return (
    <div className="flex-1 overflow-y-auto">
      <div className="max-w-[860px] p-4 flex flex-col gap-4">
        {report ? (
          <div className={`flex items-center gap-3 rounded-lg border px-3 py-2 ${STATUS_CLASS[report.overall]}`}>
            <span className="text-[15px] font-semibold">{t(`review.status.${report.overall}`)}</span>
            <span className="text-[12px] text-fg">{t(`review.overall.${report.overall}`)}</span>
          </div>
        ) : (
          <p className="text-[12px] text-dim">{t("review.report.running")}</p>
        )}
        <div className="flex flex-wrap gap-x-8 gap-y-2 px-1">
          {stat(t("review.stats.flightTime"), fmtLogTime(st.flight_time_s))}
          {stat(t("review.stats.distance"), fmtDist(st.distance_m))}
          {stat(t("review.stats.maxAlt"), fmtUnit("alt", st.max_alt_m))}
          {stat(t("review.stats.maxSpeed"), fmtUnit("speed", st.max_speed_ms))}
          {stat(t("review.stats.duration"), fmtLogTime(info.duration_s))}
        </div>
        {report && (
          <div className="rounded-lg border border-line divide-y divide-line">
            {report.checks.map((c) => (
              <div key={c.id} className="flex items-start gap-3 px-3 py-2">
                <StatusPill s={c.status} />
                <div className="flex-1 min-w-0">
                  <div className="text-[12.5px] font-medium">{t(`review.check.${c.id}.title`)}</div>
                  <div className="text-[12px] text-muted">{t(`review.check.${c.id}.${c.reason}`, checkVars(c.values))}</div>
                </div>
                {(c.fields.length > 0 || c.t !== undefined) && c.status !== "na" && (
                  <button className="btn btn-ghost h-6 px-1.5 text-[11px] shrink-0" onClick={() => showCheck(c)}>
                    <LineChart size={12} />
                    {c.t !== undefined ? t("review.report.showAt", { time: fmtLogTime(c.t) }) : t("review.report.show")}
                  </button>
                )}
              </div>
            ))}
          </div>
        )}
        <p className="text-[11px] text-dim px-1">{t("review.report.note")}</p>
        <Events />
      </div>
    </div>
  );
}

/** Values for a check's sentence: an ArduPilot subsystem number and an axis of rotation become their names. */
function checkVars(v: Record<string, string | number>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...v };
  if (typeof v.subsys === "number") {
    const key = `review.subsys.${v.subsys}`;
    out.sub = i18n.exists(key) ? i18n.t(key) : i18n.t("review.subsys.other", { n: v.subsys });
  }
  if (v.axis === "roll" || v.axis === "pitch" || v.axis === "yaw") out.axis = i18n.t(`plane.qwik.axis.${v.axis}`);
  return out;
}

/** Go to a moment in the graph, about a minute around it, and keep the cursor there. */
function showMoment(tt: number) {
  showGraph();
  const st = useReview.getState();
  const dur = Math.max(st.info?.duration_s ?? 1, 0);
  const span = st.view[1] - st.view[0];
  pushZoom();
  // Already zoomed in closer than a minute: move along instead of zooming out.
  const view = span < 60 && st.tab === "graph" ? panView([tt - span / 2, tt + span / 2], 0, dur) : zoomView([0, dur], tt, Math.min(1, 60 / Math.max(dur, 1)), dur);
  st.set({ tab: "graph", cursor: tt, pin: tt, view });
}

const EventRows = memo(function EventRows({ list }: { list: LogEvent[] }) {
  return list.map((e, i) => {
    const sev = eventSeverity(e);
    return (
      <button key={i} className="w-full flex items-start gap-2 px-2 py-[3px] text-start hover:bg-raised/60" onClick={() => showMoment(e.t)}>
        <span className="num text-dim w-14 shrink-0">{fmtLogTime(e.t)}</span>
        <span className={`flex-1 min-w-0 break-words ${sev === 2 ? "text-bad" : sev === 1 ? "text-warn" : "text-muted"}`}>{eventText(e)}</span>
      </button>
    );
  });
});

/** The events left by the message list's filter. */
export function filterEvents(events: readonly LogEvent[], f: { warnings: boolean; range: [number, number] | null; text: string }): LogEvent[] {
  const q = f.text.trim().toLowerCase();
  return events.filter(
    (e) =>
      (!f.warnings || eventSeverity(e) > 0 || e.kind === "armed" || e.kind === "disarmed") &&
      (!f.range || (e.t >= f.range[0] && e.t <= f.range[1])) &&
      (!q || eventText(e).toLowerCase().includes(q)),
  );
}

/** Errors, warnings and messages; click one to see that moment in the graph. */
export function Events({ compact }: { compact?: boolean }) {
  const { t, i18n: i18 } = useTranslation();
  const info = useReview((s) => s.info);
  const [warnings, setWarnings] = useState(false);
  const [inView, setInView] = useState(false);
  const [text, setText] = useState("");
  // Follows the graph only while asked to: the list isn't rebuilt on every zoom step.
  const view = useReview((s) => (compact && inView ? s.view : null));
  const list = useMemo(() => filterEvents(info?.events ?? [], { warnings, range: view, text }), [info, warnings, view, text, i18.language]);
  if (!info) return null;
  const chip = (on: boolean) => `px-1.5 h-5 rounded border text-[10.5px] whitespace-nowrap ${on ? "border-primary/60 bg-primary/15 text-fg" : "border-line text-muted hover:text-fg"}`;
  const all = info.events.length;
  return (
    <div className={compact ? "" : "flex flex-col gap-1"}>
      {!compact && <h3 className="text-[12px] font-semibold px-1">{t("review.events.title", { count: all })}</h3>}
      {all > 0 && (
        <div className={`flex items-center gap-1 ${compact ? "sticky top-0 z-1 bg-bg px-2 py-1 border-b border-line" : "px-1 pb-1"}`}>
          <button className={chip(warnings)} aria-pressed={warnings} onClick={() => setWarnings(!warnings)}>
            {t("review.events.warnings")}
          </button>
          {compact && (
            <button className={chip(inView)} aria-pressed={inView} title={t("review.events.inViewTip")} onClick={() => setInView(!inView)}>
              {t("review.events.inView")}
            </button>
          )}
          <label className={`relative min-w-0 ${compact ? "flex-1" : "w-[220px]"}`}>
            <Search size={11} className="absolute start-1.5 top-1/2 -translate-y-1/2 text-dim" />
            <input className="input w-full h-5 ps-5 text-[11px]" placeholder={t("review.events.search")} aria-label={t("review.events.search")} value={text} onChange={(e) => setText(e.target.value)} />
          </label>
        </div>
      )}
      {list.length === 0 ? (
        <p className={`text-[11.5px] text-dim ${compact ? "px-2 py-1.5" : "px-1"}`}>{t(all ? "review.events.noMatch" : "review.events.none")}</p>
      ) : (
        <div className={`text-[11.5px] ${compact ? "" : "rounded-lg border border-line"}`}>
          <EventRows list={list} />
        </div>
      )}
    </div>
  );
}
