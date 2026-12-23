// The automatic report: one line per check, PASS/WARN/FAIL in plain words,
// with a button to graph what the check looked at, around the moment it
// found. The flight's numbers and its events follow.
import { useTranslation } from "react-i18next";
import i18n from "../../../i18n";
import { LineChart } from "lucide-react";
import { eventSeverity, eventText, fmtLogTime, pushZoom, showCheck, useReview, zoomView, type Status } from "../../../lib/review";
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

/** Errors, warnings and messages; click one to see that moment in the graph. */
export function Events({ compact }: { compact?: boolean }) {
  const { t } = useTranslation();
  const info = useReview((s) => s.info);
  const set = useReview((s) => s.set);
  if (!info) return null;
  const list = info.events;
  const go = (tt: number) => {
    const dur = info.duration_s;
    pushZoom();
    set({ tab: "graph", cursor: tt, view: zoomView([0, dur], tt, Math.min(1, 60 / Math.max(dur, 1)), dur) });
  };
  return (
    <div className={compact ? "" : "flex flex-col gap-1"}>
      {!compact && <h3 className="text-[12px] font-semibold px-1">{t("review.events.title", { count: list.length })}</h3>}
      {list.length === 0 ? (
        <p className="text-[11.5px] text-dim px-1">{t("review.events.none")}</p>
      ) : (
        <div className={`text-[11.5px] ${compact ? "" : "rounded-lg border border-line"}`}>
          {list.map((e, i) => {
            const sev = eventSeverity(e);
            return (
              <button key={i} className="w-full flex items-start gap-2 px-2 py-[3px] text-start hover:bg-raised/60" onClick={() => go(e.t)}>
                <span className="num text-dim w-14 shrink-0">{fmtLogTime(e.t)}</span>
                <span className={`flex-1 min-w-0 ${sev === 2 ? "text-bad" : sev === 1 ? "text-warn" : "text-muted"}`}>{eventText(e)}</span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
