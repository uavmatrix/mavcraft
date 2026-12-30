// Log review: open an onboard log (.bin from ArduPilot, .ulg from PX4) and
// graph it with the map and flight timeline in step, read the automatic
// report, save pictures, values, the path or a part of the log, geotag
// photos and look up parameters and what changed them. The graph page's panels can be resized, hidden and shown full
// screen (lib/reviewLayout.ts).
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ArrowLeft, FolderOpen, Loader2, X } from "lucide-react";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { inTauri } from "../../lib/core";
import { fmtBytes } from "../../lib/tools";
import { useApp } from "../../lib/store";
import { openTools } from "../../lib/tools";
import { closeLog, fmtLogTime, fmtUtc, openLog, TABS, useReview, useReviewPrefs } from "../../lib/review";
import { FIELDS_MAX, FIELDS_MIN, clamp, clampShare, followPopoutFull, roomFor, setReviewFull, showBoth, shownPanels, useReviewFull, useReviewLayout } from "../../lib/reviewLayout";
import { POPOUT } from "../../lib/popout";
import { overlayOpen } from "../../lib/windowBridge";
import { shortcutKey } from "../../lib/windowKeys";
import { Header } from "./common";
import { CutDialog } from "./review/CutDialog";
import { FieldTree } from "./review/FieldTree";
import { GeotagPanel } from "./review/GeotagPanel";
import { LogGraph } from "./review/LogGraph";
import { ParamsPanel } from "./review/ParamsPanel";
import { Events, ReportPanel, StatusPill } from "./review/ReportPanel";
import { ReviewMap } from "./review/ReviewMap";
import { Splitter } from "./review/Splitter";
import { Timeline } from "./review/Timeline";
import { FullButton, LayoutControls, SaveMenu } from "./review/Toolbar";

const LOG_FILE = /\.(bin|ulg|tlog)$/i;

export function ReviewPage() {
  const { t } = useTranslation();
  const info = useReview((s) => s.info);
  const loading = useReview((s) => s.loading);
  const tab = useReview((s) => s.tab);
  const report = useReview((s) => s.report);
  const set = useReview((s) => s.set);
  const box = useRef<HTMLDivElement>(null);
  const { narrow, forced } = useRoom(box);
  useReviewKeys();

  // Drop a log on the window to open it.
  useEffect(() => {
    if (!inTauri) return;
    let un: (() => void) | undefined;
    void getCurrentWebview()
      .onDragDropEvent((e) => {
        if (e.payload.type !== "drop") return;
        const p = e.payload.paths.find((x) => LOG_FILE.test(x));
        if (p) void openLog(p);
      })
      .then((u) => (un = u));
    return () => un?.();
  }, []);

  return (
    <div ref={box} className="absolute inset-0 flex flex-col bg-bg" data-review>
      <Header title={t("review.title")}>
        <button className="btn btn-ghost h-7 px-2 order-first -ms-1 shrink-0 whitespace-nowrap" title={t("logLibrary.backTip")} onClick={() => void openTools("logs")}>
          <ArrowLeft size={13} />
          {t("logLibrary.back")}
        </button>
        {info && (
          <div className="flex items-center gap-2 basis-[120px] min-w-0 grow ms-2 text-[11.5px]">
            <span className="font-medium truncate shrink-0 max-w-[min(260px,70%)]" title={info.path}>
              {info.name}
            </span>
            <span className="text-dim truncate">
              {[info.firmware, fmtLogTime(info.duration_s), fmtBytes(info.size), info.start_utc_us ? fmtUtc(info.start_utc_us) : null].filter(Boolean).join(" · ")}
            </span>
          </div>
        )}
        {info && (
          <div className="seg me-2 shrink-0">
            {TABS.map((x) => (
              <button key={x} data-on={tab === x} onClick={() => set({ tab: x })} className="flex items-center gap-1">
                {t(`review.tabs.${x}`)}
                {x === "report" && report && report.overall !== "pass" && report.overall !== "na" && (
                  <i className={`inline-block w-1.5 h-1.5 rounded-full ${report.overall === "fail" ? "bg-bad" : "bg-warn"}`} />
                )}
              </button>
            ))}
          </div>
        )}
        {info && tab === "graph" && <LayoutControls forced={forced} />}
        {info && <SaveMenu />}
        {info && <FullButton />}
        <button className="btn h-7 shrink-0 whitespace-nowrap" onClick={() => void openLog()} disabled={!!loading}>
          {loading ? <Loader2 size={13} className="animate-spin" /> : <FolderOpen size={13} />}
          {t("review.open")}
        </button>
        {info && (
          <button className="btn btn-ghost h-7 w-7 px-0 shrink-0" title={t("review.close")} onClick={() => void closeLog()}>
            <X size={14} />
          </button>
        )}
      </Header>
      {!info ? (
        <Empty />
      ) : tab === "graph" ? (
        <GraphPage narrow={narrow} forced={forced} />
      ) : tab === "report" ? (
        <ReportPanel />
      ) : tab === "photos" ? (
        <GeotagPanel />
      ) : (
        <ParamsPanel />
      )}
      <CutDialog />
    </div>
  );
}

function useRoom(el: React.RefObject<HTMLElement | null>) {
  const [room, setRoom] = useState(roomFor(Infinity, Infinity));
  useEffect(() => {
    const ro = new ResizeObserver(() => {
      if (!el.current) return;
      const now = roomFor(el.current.clientWidth, el.current.clientHeight);
      setRoom((was) => (was.narrow === now.narrow && was.forced === now.forced ? was : now));
    });
    ro.observe(el.current!);
    return () => ro.disconnect();
  }, [el]);
  return room;
}

/** F full screen, G graph only, M measure, Escape out of full screen; and out of it when the page is left. */
function useReviewKeys() {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const st = useReview.getState();
      const app = useApp.getState();
      if (e.defaultPrevented || !st.info || e.ctrlKey || e.metaKey || e.altKey || app.shortcutsOpen || overlayOpen()) return;
      if ((e.target as HTMLElement | null)?.closest?.("input, select, textarea")) return;
      const full = useReviewFull.getState().on;
      const k = shortcutKey(e);
      // A pop-out's own F and Escape do the same for its window.
      if (POPOUT && (k === "f" || (e.key === "Escape" && !st.measure))) return;
      if (k === "f") void setReviewFull(!full);
      else if (e.key === "Escape" && st.measure) st.set({ measure: null });
      else if (e.key === "Escape" && full) void setReviewFull(false);
      else if (k === "g" && st.tab === "graph") {
        const l = useReviewLayout.getState();
        l.set(l.view === "graph" ? showBoth(l) : { view: "graph" });
      } else if (k === "m" && st.tab === "graph" && st.plotted.length) st.set({ measure: st.measure ? null : [null, null] });
      else return;
      e.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    if (POPOUT) {
      const stop = followPopoutFull();
      return () => {
        window.removeEventListener("keydown", onKey);
        stop();
      };
    }
    // Settings opened from the palette, or another view, must not stay hidden behind the page.
    const un = useApp.subscribe((s, p) => {
      if ((s.view !== p.view || (s.drawer && s.drawer !== p.drawer) || (s.appDrawer && s.appDrawer !== p.appDrawer)) && useReviewFull.getState().on) void setReviewFull(false);
    });
    return () => {
      window.removeEventListener("keydown", onKey);
      un();
      void setReviewFull(false);
    };
  }, []);
}

/** The graph with its field list, timeline, map and messages, each as big as the operator made it. */
function GraphPage({ narrow, forced }: ReturnType<typeof roomFor>) {
  const { t } = useTranslation();
  const report = useReview((s) => s.report);
  const set = useReview((s) => s.set);
  const saved = useReviewLayout();
  // Sizes while a line is dragged; saved when it is dropped.
  const [live, setLive] = useState<Partial<Record<Sized, number>>>({});
  const page = useRef<HTMLDivElement>(null);
  const work = useRef<HTMLDivElement>(null);
  const side = useRef<HTMLDivElement>(null);
  const show = shownPanels(saved);
  const below = forced ? forced === "below" : saved.below;
  const l = { ...saved, ...live };
  // On a phone the field list lies over the graph, and is closed until asked for.
  const [fieldsOpen, setFieldsOpen] = useState(false);
  const fields = narrow ? fieldsOpen && show.graph : show.fields;

  const sideKey = below ? "sideBelow" : "side";
  const mapKey = below ? "mapPartBelow" : "mapPart";
  const sized = (key: Sized, fit: (v: number) => number) => ({
    onLive: (v: number) => setLive({ [key]: fit(v) }),
    onDone: (v: number | undefined) => {
      setLive({});
      saved.set({ [key]: v === undefined ? useReviewLayout.defaults[key] : fit(v) });
    },
  });
  const pageW = () => page.current?.clientWidth || 1;
  const fieldsAt = sized("fieldsW", (v) => Math.round(clamp(v * pageW(), FIELDS_MIN, FIELDS_MAX)));
  const pct = (v: number) => `${(clampShare(v) * 100).toFixed(2)}%`;
  const sideOpen = show.map || show.messages;

  return (
    // isolate: the map's and the dividers' z-indexes stay under the header's menus.
    <div ref={page} className="relative flex-1 flex min-h-0 isolate">
      {fields && (
        <div className={narrow ? "absolute inset-y-0 start-0 z-20 flex bg-bg shadow-2xl" : "relative flex shrink-0 max-w-[45%]"} style={{ width: narrow ? "min(280px, 85%)" : l.fieldsW }} data-review-panel="fields">
          <FieldTree />
          {!narrow && (
            <Splitter
              axis="x"
              before
              within={page}
              value={l.fieldsW / pageW()}
              onLive={fieldsAt.onLive}
              onDone={(v) => (v === undefined ? saved.set({ fieldsW: useReviewLayout.defaults.fieldsW }) : fieldsAt.onDone(v))}
              className="end-0 me-[-6px]"
            />
          )}
        </div>
      )}
      <div ref={work} className={`flex-1 min-w-0 min-h-0 flex ${below || !show.graph ? "flex-col" : ""}`}>
        {show.graph && (
          <div className={`relative flex-1 min-h-0 flex flex-col ${narrow ? "min-w-0" : "min-w-[260px]"}`} data-review-panel="graph">
            <LogGraph
              lead={
                narrow && (
                  <button className="btn h-6 px-2 text-[11.5px]" aria-expanded={fieldsOpen} onClick={() => setFieldsOpen(!fieldsOpen)}>
                    {t("review.layout.panel.fields")}
                  </button>
                )
              }
            />
            <Timeline />
            {narrow && fieldsOpen && <button className="absolute inset-0 z-10 bg-black/40" aria-label={t("common.close")} onClick={() => setFieldsOpen(false)} />}
          </div>
        )}
        {sideOpen && (
          <div
            ref={side}
            className={`relative min-h-0 flex ${below ? "min-w-0" : show.graph ? "flex-col min-w-[200px]" : "flex-col min-w-0"} ${show.graph ? `shrink-0 border-line ${below ? "border-t" : "border-s"}` : "flex-1"}`}
            style={show.graph ? { flexBasis: pct(l[sideKey]) } : undefined}
          >
            {show.graph && (
              <Splitter
                axis={below ? "y" : "x"}
                within={work}
                value={l[sideKey]}
                {...sized(sideKey, clampShare)}
                className={below ? "top-[-6px]" : "start-0 ms-[-6px]"}
              />
            )}
            {show.map && (
              <div className={`relative min-w-0 min-h-0 ${show.messages ? "shrink-0" : "flex-1"}`} style={show.messages ? { flexBasis: pct(l[mapKey]) } : undefined} data-review-panel="map">
                <ReviewMap />
              </div>
            )}
            {show.messages && (
              <div className={`relative flex-1 min-w-0 min-h-0 border-line ${show.map ? (below ? "border-s" : "border-t") : ""}`} data-review-panel="messages">
                {show.map && (
                  <Splitter
                    axis={below ? "x" : "y"}
                    before
                    within={side}
                    value={l[mapKey]}
                    {...sized(mapKey, clampShare)}
                    className={below ? "start-0 ms-[-6px]" : "top-[-6px]"}
                  />
                )}
                <div className="absolute inset-0 overflow-y-auto">
                  {report && (
                    <button className="w-full flex items-center gap-2 px-2 py-1.5 border-b border-line text-start text-[11.5px] hover:bg-raised/60" onClick={() => set({ tab: "report" })}>
                      <StatusPill s={report.overall} />
                      <span className="text-muted">{t(`review.overall.${report.overall}`)}</span>
                    </button>
                  )}
                  <Events compact />
                </div>
              </div>
            )}
          </div>
        )}
        {/* The map on its own keeps the flight's timeline, to move through it. */}
        {!show.graph && <Timeline />}
      </div>
    </div>
  );
}
type Sized = "fieldsW" | "side" | "sideBelow" | "mapPart" | "mapPartBelow";

function Empty() {
  const { t } = useTranslation();
  const loading = useReview((s) => s.loading);
  const recent = useReviewPrefs((s) => s.recent);
  return (
    <div className="flex-1 flex items-start justify-center pt-[12vh]">
      <div className="w-[min(460px,92%)] flex flex-col gap-3 text-[12px]">
        <h3 className="text-[14px] font-semibold">{t("review.empty.title")}</h3>
        <p className="text-muted">{t("review.empty.body")}</p>
        <div>
          <button className="btn btn-primary" onClick={() => void openLog()} disabled={!!loading}>
            {loading ? <Loader2 size={13} className="animate-spin" /> : <FolderOpen size={13} />}
            {loading ? t("review.loading", { name: loading }) : t("review.open")}
          </button>
        </div>
        {recent.length > 0 && (
          <div className="flex flex-col gap-0.5 pt-2">
            <span className="label">{t("review.empty.recent")}</span>
            {recent.map((p) => (
              <button key={p} className="text-start truncate text-muted hover:text-fg num text-[11.5px]" title={p} onClick={() => void openLog(p)}>
                {p.split(/[\\/]/).pop()}
                <span className="text-dim ms-2">{p.slice(0, Math.max(0, p.length - (p.split(/[\\/]/).pop()?.length ?? 0) - 1))}</span>
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
