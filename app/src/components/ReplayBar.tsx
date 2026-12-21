// The replay transport: play/pause, speed, a timeline of modes, arming,
// errors and bookmarks, and scrubbing. Also owns the replay keys and the
// B (bookmark) key, which works live too.
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Bookmark, ChevronLeft, ChevronRight, Download, FolderOpen, Pause, Play, X } from "lucide-react";
import {
  SPEEDS,
  addBookmark,
  closeReplay,
  exportLog,
  fmtClock,
  fmtDur,
  jumpBookmark,
  modeColor,
  opText,
  openReplay,
  replayControl,
  replayPos,
  seekBy,
  stepSpeed,
  togglePlay,
  useLogs,
  type ExportFormat,
  type OpEntry,
} from "../lib/logs";
import { useApp } from "../lib/store";
import { shortcutKey } from "../lib/windowKeys";

export const REPLAY_BAR_H = 58;

function useKeys() {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const app = useApp.getState();
      const target = e.target as HTMLElement;
      if (app.paletteOpen || target.closest("input, select, textarea") || e.metaKey || e.ctrlKey || e.altKey) return;
      if (shortcutKey(e) === "b") {
        e.preventDefault();
        void addBookmark();
        return;
      }
      if (!useLogs.getState().replay) return;
      const step = e.shiftKey ? 30 : 5;
      const handled = (() => {
        switch (e.key) {
          case " ":
            togglePlay();
            return true;
          case "ArrowLeft":
            seekBy(-step);
            return true;
          case "ArrowRight":
            seekBy(step);
            return true;
          case "[":
            stepSpeed(-1);
            return true;
          case "]":
            stepSpeed(1);
            return true;
          case ",":
            jumpBookmark(-1);
            return true;
          case ".":
            jumpBookmark(1);
            return true;
          case "Home":
            void replayControl({ seekUs: useLogs.getState().state?.start_us });
            return true;
          case "End":
            void replayControl({ seekUs: useLogs.getState().state?.end_us });
            return true;
        }
        return false;
      })();
      if (handled) {
        e.preventDefault();
        e.stopPropagation();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);
}

export function ReplayBar() {
  useKeys();
  const replay = useLogs((s) => s.replay);
  if (!replay) return null;
  return <Bar />;
}

function Bar() {
  const { t } = useTranslation();
  const replay = useLogs((s) => s.replay)!;
  const st = useLogs((s) => s.state);
  const [exportOpen, setExportOpen] = useState(false);
  const clock = useRef<HTMLSpanElement>(null);
  const wall = useRef<HTMLSpanElement>(null);
  const dur = replay.end_us - replay.start_us;

  // Time readouts follow the playhead every frame without re-rendering React.
  useEffect(() => {
    let raf = 0;
    let last = "";
    const frame = () => {
      raf = requestAnimationFrame(frame);
      // Before the first position arrives there is none: show the log's start.
      const p = useLogs.getState().state ? replayPos() : replay.start_us;
      // Redraw when either readout changes: the elapsed tenth or the clock's
      // second. Keyed on the elapsed text alone, the wall clock kept 00:00:00
      // (from position 0) when the first position was the start, as both
      // read 0:00.0.
      const key = `${Math.floor((p - replay.start_us) / 100_000)}|${Math.floor(p / 1_000_000)}`;
      if (key !== last && clock.current && wall.current) {
        last = key;
        clock.current.textContent = fmtDur(p - replay.start_us, true);
        wall.current.textContent = fmtClock(p);
      }
    };
    raf = requestAnimationFrame(frame);
    return () => cancelAnimationFrame(raf);
  }, [replay.start_us]);

  return (
    <div
      className="absolute start-[52px] end-(--rail-w) bottom-(--status-h) bg-panel border-t border-line z-30 flex flex-col select-none"
      style={{ height: REPLAY_BAR_H }}
    >
      <div className="flex items-center gap-1.5 px-2 h-[30px]">
        <span className="text-[10px] font-bold tracking-wider text-primary px-1.5 py-0.5 rounded-sm bg-primary/15">{t("replay.badge")}</span>
        <button className="btn btn-primary h-6 w-7 p-0" title={t(st?.playing ? "replay.pause" : "replay.play")} onClick={togglePlay}>
          {st?.playing ? <Pause size={13} /> : <Play size={13} />}
        </button>
        <button className="btn btn-ghost h-6 w-6 p-0" title={t("replay.prevBookmark")} onClick={() => jumpBookmark(-1)}>
          <ChevronLeft size={14} />
        </button>
        <button className="btn btn-ghost h-6 w-6 p-0" title={t("replay.nextBookmark")} onClick={() => jumpBookmark(1)}>
          <ChevronRight size={14} />
        </button>
        <span className="num text-[12.5px] min-w-[64px] text-end" ref={clock} />
        <span className="num text-[12.5px] text-dim">/ {fmtDur(dur)}</span>
        <span className="num text-[11px] text-muted ms-1" ref={wall} title={t("replay.wallClock")} />
        <div className="seg ms-2" title={t("replay.speedHint")}>
          {SPEEDS.map((s) => (
            <button key={s} data-on={!!st && Math.abs(st.speed - s) < 1e-6} onClick={() => void replayControl({ speed: s })}>
              {s === 0.25 ? "¼" : s === 0.5 ? "½" : s}×
            </button>
          ))}
        </div>
        <button className="btn h-6 ms-1" title={t("replay.bookmarkHint")} onClick={() => void addBookmark()}>
          <Bookmark size={12} /> <span className="text-xs">{t("replay.bookmark")}</span>
        </button>
        <span className="flex-1 min-w-0 truncate text-[11.5px] text-muted text-end num" title={replay.path}>
          {replay.name}
        </span>
        <div className="relative">
          <button className="btn btn-ghost h-6 w-6 p-0" title={t("logs.export")} onClick={() => setExportOpen(!exportOpen)}>
            <Download size={13} />
          </button>
          {exportOpen && <ExportMenu path={replay.path} up onClose={() => setExportOpen(false)} />}
        </div>
        <button className="btn btn-ghost h-6 w-6 p-0" title={t("replay.openOther")} onClick={() => void openReplay()}>
          <FolderOpen size={13} />
        </button>
        <button className="btn btn-ghost h-6 w-6 p-0" title={t("replay.close")} onClick={() => void closeReplay()}>
          <X size={14} />
        </button>
      </div>
      <Timeline />
    </div>
  );
}

export function ExportMenu({ path, up = false, onClose }: { path: string; up?: boolean; onClose: () => void }) {
  const { t } = useTranslation();
  const formats: ExportFormat[] = ["csv", "messagesCsv", "kml", "gpx"];
  return (
    <div className="fixed inset-0 z-2100" onMouseDown={onClose}>
      <MenuAt up={up}>
        <div className="panel py-1 w-[220px] text-[12.5px]" onMouseDown={(e) => e.stopPropagation()}>
          <div className="px-3 pt-1 pb-1 text-[10px] font-semibold uppercase tracking-wider text-dim">{t("logs.exportAs")}</div>
          {formats.map((f) => (
            <button
              key={f}
              className="w-full text-start px-3 py-1 hover:bg-raised"
              onClick={() => {
                onClose();
                void exportLog(path, f);
              }}
            >
              <span className="block">{t(`logs.format.${f}`)}</span>
              <span className="block text-[10.5px] text-dim">{t(`logs.formatHelp.${f}`)}</span>
            </button>
          ))}
        </div>
      </MenuAt>
    </div>
  );
}

/** Places a menu next to the button that opened it (the last clicked point). */
function MenuAt({ up, children }: { up: boolean; children: React.ReactNode }) {
  const [at] = useState(() => lastClick);
  return (
    <div className="absolute" style={{ left: Math.max(8, at.x - 220), top: at.y, transform: up ? "translateY(calc(-100% - 8px))" : "translateY(8px)" }}>
      {children}
    </div>
  );
}

let lastClick = { x: 0, y: 0 };
if (typeof window !== "undefined") window.addEventListener("mousedown", (e) => (lastClick = { x: e.clientX, y: e.clientY }), true);

// ---------------------------------------------------------------- timeline

interface Mark {
  t: number;
  kind: "bookmark" | "error" | "warn" | "op";
  text: string;
}

function Timeline() {
  const { t } = useTranslation();
  const replay = useLogs((s) => s.replay)!;
  const recordings = useLogs((s) => s.recordings);
  const el = useRef<HTMLDivElement>(null);
  const head = useRef<HTMLDivElement>(null);
  const [hover, setHover] = useState<{ x: number; t: number } | null>(null);
  const start = replay.start_us;
  const span = Math.max(1, replay.end_us - start);
  const pct = (tu: number) => `${(((tu - start) / span) * 100).toFixed(4)}%`;

  const segments = useMemo(
    () =>
      replay.modes.map((m, i) => ({
        ...m,
        end: replay.modes[i + 1]?.t_us ?? replay.end_us,
      })),
    [replay],
  );
  const marks = useMemo<Mark[]>(() => {
    const out: Mark[] = replay.messages.map((m) => ({ t: m.t_us, kind: m.severity <= 3 ? "error" : "warn", text: m.text }));
    for (const o of replay.ops) {
      if (o.kind === "bookmark") out.push({ t: o.t_us, kind: "bookmark", text: opText(o) });
      else if (o.kind === "command" || o.kind === "param" || o.kind === "mission") out.push({ t: o.t_us, kind: "op", text: opText(o) });
    }
    return out;
  }, [replay]);

  // Playhead every frame.
  useEffect(() => {
    let raf = 0;
    const frame = () => {
      raf = requestAnimationFrame(frame);
      if (head.current) head.current.style.left = pct(replayPos());
    };
    raf = requestAnimationFrame(frame);
    return () => cancelAnimationFrame(raf);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [start, span]);

  const timeAt = (clientX: number) => {
    const r = el.current!.getBoundingClientRect();
    const f = Math.max(0, Math.min(1, (clientX - r.left) / r.width));
    return Math.round(start + f * span);
  };

  // Drag to scrub; seeks are throttled to the display rate.
  const onDown = (e: React.PointerEvent) => {
    (e.target as HTMLElement).setPointerCapture(e.pointerId);
    let pending: number | null = timeAt(e.clientX);
    let raf = 0;
    const flush = () => {
      raf = 0;
      if (pending !== null) {
        void replayControl({ seekUs: pending });
        pending = null;
      }
    };
    flush();
    const move = (ev: PointerEvent) => {
      pending = timeAt(ev.clientX);
      setHover({ x: ev.clientX - el.current!.getBoundingClientRect().left, t: pending });
      if (!raf) raf = requestAnimationFrame(flush);
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };

  const near = hover ? nearest(marks, hover.t, span / 120) : null;
  const modeAt = hover ? [...segments].reverse().find((s) => s.t_us <= hover.t) : null;

  return (
    <div className="px-2 pb-1.5 flex-1 flex items-stretch">
      <div
        ref={el}
        className="relative flex-1 rounded-[4px] bg-raised overflow-visible cursor-pointer"
        onPointerDown={onDown}
        onPointerMove={(e) => setHover({ x: e.clientX - el.current!.getBoundingClientRect().left, t: timeAt(e.clientX) })}
        onPointerLeave={() => setHover(null)}
      >
        {/* modes */}
        {segments.map((s) => (
          <div
            key={s.t_us}
            className="absolute top-0 bottom-0 overflow-hidden text-[9.5px] leading-[20px] ps-1 text-white/85 whitespace-nowrap border-s border-black/30"
            style={{ left: pct(s.t_us), width: `calc(${pct(s.end)} - ${pct(s.t_us)})`, background: modeColor(s.mode) }}
          >
            {s.mode}
          </div>
        ))}
        {/* armed */}
        {segments
          .filter((s) => s.armed)
          .map((s) => (
            <div key={`a${s.t_us}`} className="absolute top-0 h-[3px] bg-primary" style={{ left: pct(s.t_us), width: `calc(${pct(s.end)} - ${pct(s.t_us)})` }} />
          ))}
        {/* recordings */}
        {recordings.map((r) => (
          <div
            key={r.path}
            className="absolute bottom-0 h-[3px] bg-sky-400/80"
            style={{ left: pct(Math.max(start, r.start_us)), width: `calc(${pct(Math.min(replay.end_us, r.start_us + r.duration_us))} - ${pct(Math.max(start, r.start_us))})` }}
            title={t("replay.recording")}
          />
        ))}
        {/* markers */}
        {marks.map((m, i) => (
          <MarkTick key={i} m={m} left={pct(m.t)} />
        ))}
        <div ref={head} className="absolute top-[-3px] bottom-[-3px] w-[2px] -ms-px bg-primary shadow-[0_0_0_1px_rgba(0,0,0,.5)] pointer-events-none">
          <i className="absolute top-[-3px] start-[-4px] w-[10px] h-[6px] bg-primary [clip-path:polygon(0_0,100%_0,50%_100%)]" />
        </div>
        {hover && (
          <div
            className="absolute bottom-[calc(100%+6px)] -translate-x-1/2 panel px-2 py-1 text-[11px] whitespace-nowrap pointer-events-none z-10"
            style={{ left: Math.max(60, Math.min(hover.x, (el.current?.clientWidth ?? 0) - 60)) }}
          >
            <b className="num">{fmtDur(hover.t - start, true)}</b> <span className="text-dim num">{fmtClock(hover.t)}</span>
            {modeAt && <span className="ms-1.5 text-muted">{modeAt.mode}{modeAt.armed ? "" : ` · ${t("hud.disarmed")}`}</span>}
            {near && <div className={near.kind === "error" ? "text-bad" : near.kind === "bookmark" ? "text-primary" : "text-muted"}>{near.text}</div>}
          </div>
        )}
      </div>
    </div>
  );
}

function MarkTick({ m, left }: { m: Mark; left: string }) {
  if (m.kind === "bookmark")
    return <i className="absolute top-[-2px] w-[8px] h-[9px] ms-[-4px] bg-primary [clip-path:polygon(0_0,100%_0,100%_100%,50%_70%,0_100%)] pointer-events-none" style={{ left }} />;
  const cls = m.kind === "error" ? "bg-bad h-full" : m.kind === "warn" ? "bg-warn h-1/2 top-1/4" : "bg-white/70 h-[6px] bottom-0";
  return <i className={`absolute w-[2px] -ms-px pointer-events-none ${cls}`} style={{ left }} />;
}

function nearest(marks: Mark[], t: number, within: number): Mark | null {
  let best: Mark | null = null;
  let d = within;
  for (const m of marks) {
    const x = Math.abs(m.t - t);
    // Bookmarks win ties: they are what people look for.
    if (x < d || (best && x === d && m.kind === "bookmark")) {
      d = x;
      best = m;
    }
  }
  return best;
}

export type { OpEntry };
