// The parameters the vehicle logged, searchable: the value each one ended
// with, and every change the log saw (when, from what to what), which can be
// shown in the graph at its moment or graphed as a line of its own.
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { LineChart, Search } from "lucide-react";
import { api, fmtLogTime, fmtParam, plotFormula, showMoment, useReview, type ParamChange } from "../../../lib/review";
import { PARAM_COLOR } from "./graphDraw";

type Show = "all" | "changed";

/** The changes to list: those matching the search, with the autopilot's own counters only when asked for. */
export function listChanges(changes: readonly ParamChange[], query: string, counters: boolean): ParamChange[] {
  const s = query.trim().toUpperCase();
  return changes.filter((c) => (counters || !c.counter) && (!s || c.name.toUpperCase().includes(s)));
}

/** How many times each parameter changed. */
export function changeCounts(changes: readonly ParamChange[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const c of changes) out.set(c.name, (out.get(c.name) ?? 0) + 1);
  return out;
}

export function ParamsPanel() {
  const { t } = useTranslation();
  const info = useReview((s) => s.info);
  const changes = useReview((s) => s.changes);
  const [params, setParams] = useState<[string, number | null][] | null>(null);
  const [q, setQ] = useState("");
  const [counters, setCounters] = useState(false);
  const settings = useMemo(() => changes.filter((c) => !c.counter), [changes]);
  // A log with changes opens on them: that is what the tab is looked at for.
  const [show, setShow] = useState<Show | null>(null);
  const tab: Show = show ?? (settings.length ? "changed" : "all");
  useEffect(() => {
    let dead = false;
    setShow(null);
    void api.params().then(
      (p) => !dead && setParams(p),
      () => !dead && setParams([]),
    );
    return () => {
      dead = true;
    };
  }, [info]);
  const counts = useMemo(() => changeCounts(changes), [changes]);
  const list = useMemo(() => {
    const s = q.trim().toUpperCase();
    return (params ?? []).filter(([n]) => !s || n.toUpperCase().includes(s));
  }, [params, q]);
  const changed = useMemo(() => listChanges(changes, q, counters), [changes, q, counters]);
  const hasCounters = changes.length > settings.length;
  /** Who changed it, where the log can tell: a telemetry log has the ground station's requests. */
  const by = (c: ParamChange) => (c.counter ? t("review.params.byCounter") : c.asked ? t("review.params.byGcs") : info?.format === "tlog" ? t("review.params.byVehicle") : "");
  const showBy = changed.some((c) => by(c));
  const graph = (name: string) => {
    plotFormula(`$${name}`, null, true);
    useReview.getState().set({ tab: "graph" });
  };

  return (
    <div className="flex-1 flex flex-col min-h-0" data-review-params>
      <div className="p-2 border-b border-line flex flex-wrap items-center gap-x-3 gap-y-1.5">
        <div className="seg shrink-0">
          <button data-on={tab === "all"} onClick={() => setShow("all")}>
            {t("review.params.all")}
            <span className="num text-dim ms-1.5">{params?.length ?? 0}</span>
          </button>
          <button data-on={tab === "changed"} onClick={() => setShow("changed")} data-params-changed>
            {t("review.params.changed")}
            <span className="num ms-1.5" style={settings.length && tab !== "changed" ? { color: PARAM_COLOR } : undefined}>
              {settings.length}
            </span>
          </button>
        </div>
        <label className="relative w-[260px] max-w-full">
          <Search size={12} className="absolute start-2 top-1/2 -translate-y-1/2 text-dim" />
          <input className="input w-full h-6 ps-6 text-[11.5px]" placeholder={t("review.params.search")} value={q} onChange={(e) => setQ(e.target.value)} />
        </label>
        {tab === "all" ? (
          <span className="text-[11px] text-dim">{t("review.params.count", { count: list.length })}</span>
        ) : (
          hasCounters && (
            <label className="flex items-center gap-1.5 text-[11px] text-muted cursor-pointer" title={t("review.params.countersTip")}>
              <input type="checkbox" className="accent-[var(--primary)]" checked={counters} onChange={(e) => setCounters(e.target.checked)} />
              {t("review.params.counters")}
            </label>
          )
        )}
      </div>
      {tab === "all" ? (
        <div className="flex-1 overflow-y-auto">
          <div className="grid grid-cols-[repeat(auto-fill,minmax(260px,1fr))] text-[11.5px]">
            {list.map(([n, v]) => {
              const times = counts.get(n);
              return (
                <div key={n} className="flex items-center justify-between gap-2 px-3 py-[3px] border-b border-line/40">
                  <span className="truncate text-muted">{n}</span>
                  <span className="flex items-center gap-1.5 shrink-0">
                    {times && (
                      <button
                        className="rounded px-1 text-[10px] leading-[14px] num hover:brightness-125"
                        style={{ color: PARAM_COLOR, background: `${PARAM_COLOR}22` }}
                        title={t("review.params.changedTimes", { n: times })}
                        onClick={() => {
                          setQ(n);
                          setShow("changed");
                          setCounters(true);
                        }}
                      >
                        ◆ {times}
                      </button>
                    )}
                    <span className="num">{fmtParam(v)}</span>
                  </span>
                </div>
              );
            })}
          </div>
        </div>
      ) : changed.length === 0 ? (
        <div className="flex-1 flex items-start justify-center pt-[10vh] px-6 text-center text-[12px] text-dim">
          {t(changes.length === 0 ? "review.params.noChanges" : q.trim() ? "review.params.noMatch" : "review.params.onlyCounters")}
        </div>
      ) : (
        <div className="flex-1 overflow-y-auto">
          <table className="w-full text-[11.5px] leading-[20px]" data-param-changes>
            <thead className="sticky top-0 bg-bg z-10">
              <tr className="border-b border-line text-dim text-start">
                <th className="font-normal text-start px-3 w-[84px]">{t("review.params.time")}</th>
                <th className="font-normal text-start px-2">{t("review.params.name")}</th>
                <th className="font-normal text-end px-2">{t("review.params.from")}</th>
                <th className="w-5" />
                <th className="font-normal text-start px-2">{t("review.params.to")}</th>
                {showBy && <th className="font-normal text-start px-2">{t("review.params.by")}</th>}
                <th />
              </tr>
            </thead>
            <tbody>
              {changed.map((c, i) => (
                <tr key={`${c.t}|${c.name}|${i}`} className={`border-b border-line/40 hover:bg-raised/50 ${c.counter ? "text-dim" : ""}`}>
                  <td className="px-3">
                    <button className="num text-primary hover:underline" title={t("review.params.showTip")} onClick={() => showMoment(c.t)}>
                      {fmtLogTime(c.t, true)}
                    </button>
                  </td>
                  <td className="px-2">
                    <span className="inline-block w-[7px] h-[7px] rotate-45 me-2 align-middle" style={{ background: c.counter ? "var(--line)" : PARAM_COLOR }} />
                    <span className={c.counter ? "" : "text-fg"}>{c.name}</span>
                  </td>
                  <td className="px-2 num text-end text-muted">{fmtParam(c.from)}</td>
                  <td className="text-dim text-center">→</td>
                  <td className={`px-2 num ${c.counter ? "" : "text-fg font-medium"}`}>{fmtParam(c.to)}</td>
                  {showBy && <td className="px-2 text-muted whitespace-nowrap">{by(c)}</td>}
                  <td className="px-2 text-end whitespace-nowrap">
                    <button className="btn btn-ghost h-5 px-1.5 text-[11px]" title={t("review.params.graphTip", { name: c.name })} onClick={() => graph(c.name)}>
                      <LineChart size={11} />
                      {t("review.params.graph")}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="px-3 py-2 text-[11px] text-dim">{t(`review.params.note.${info?.format === "tlog" ? "tlog" : info?.format === "ulog" ? "ulog" : "bin"}`)}</p>
        </div>
      )}
    </div>
  );
}
