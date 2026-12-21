// Live stats over a video stream: a small chip (health dot, resolution, fps,
// bitrate, loss) that opens a card with a minute of fps and bitrate history
// and everything else measured on this computer. Off by default; turned on
// per stream from the video right-click menu. Nothing is drawn into the
// video and nothing runs on the vehicle.
import { SourceName } from "./SourceName";
import { memo, useState } from "react";
import { useTranslation } from "react-i18next";
import { X } from "lucide-react";
import { hardwareDecoderName } from "../lib/videoSink";
import { decoderInUseLabel, decoderInUseWhy } from "../lib/videoDecoder";
import { useApp } from "../lib/store";
import { setVideoStats } from "../lib/video";
import { useVideoLabelSpot } from "./HudOverlay";
import {
  codecLabel,
  codecShort,
  health,
  mean,
  rateLabel,
  resolutionLabel,
  sparkPath,
  uptimeLabel,
  type Health,
  type StatsSample,
  type StreamStats,
} from "../lib/videoStats";
import { isolate } from "../lib/bidi";

/** Health dot colours; fixed, because the overlay always sits on video. */
const DOT: Record<Health, string> = {
  good: "#4ade80",
  fair: "#fbbf24",
  poor: "#f87171",
  idle: "rgb(255 255 255 / 35%)",
};

interface Props {
  url: string;
  stats: StreamStats;
  /** A small tile: the chip shows fewer numbers. */
  compact?: boolean;
  /** Name the stream's vehicle and camera above the chip (full view, where no title bar does). */
  label?: boolean;
}

export const VideoStats = memo(function VideoStats({ url, stats, compact = false, label = false }: Props) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const h = stats.history;
  const last = h[h.length - 1];
  const grade = health(stats);
  const fps = Math.round(mean(h, "fps", 2) ?? 0);
  const rate = rateLabel(mean(h, "mbps", 2) ?? 0);
  const loss = mean(h, "lossPct", 3);
  const res = resolutionLabel(stats.width, stats.height);
  const sep = <span className="text-white/35">·</span>;
  // On the main video: the telemetry strip, the cards and the HUD keep clear of the chip.
  const spot = useVideoLabelSpot<HTMLDivElement>(label, "videoStats");

  return (
    <div
      ref={spot}
      className="absolute start-2 bottom-2 flex flex-col items-start gap-1.5 pointer-events-auto num text-white"
      onContextMenu={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
    >
      {open && <Card url={url} stats={stats} grade={grade} onClose={() => setOpen(false)} />}
      {label && (
        <div className="max-w-full rounded-sm bg-black/40 px-1.5 py-0.5 text-[10px] text-white/90">
          <SourceName url={url} />
        </div>
      )}
      <button
        className={`flex items-center gap-1.5 h-[22px] rounded-md border px-2 text-[10.5px] leading-none backdrop-blur-sm transition-colors ${
          grade === "poor" ? "border-[#f87171]/40 bg-[#450a0a]/60" : grade === "fair" ? "border-[#fbbf24]/30 bg-black/60" : "border-white/10 bg-black/55"
        } hover:border-white/25`}
        aria-expanded={open}
        title={t("video.stats.chipHelp")}
        onClick={() => setOpen((o) => !o)}
      >
        <span className="h-1.5 w-1.5 rounded-full shrink-0" style={{ background: DOT[grade], boxShadow: grade === "idle" ? undefined : `0 0 6px ${DOT[grade]}` }} />
        {!compact && (
          <>
            <span className="text-white/90">{res}</span>
            {sep}
            {codecShort(stats.codec) && (
              <>
                <span className="text-white/70">{codecShort(stats.codec)}</span>
                {sep}
              </>
            )}
          </>
        )}
        <span>
          {fps}
          <span className="text-white/55 ms-0.5">{t("video.stats.fpsUnit")}</span>
        </span>
        {/* A capture device hands over pictures, not a bitstream: no bit rate. */}
        {stats.transport !== "capture" && (
          <>
            {sep}
            <span>
              {rate.value}
              <span className="text-white/55 ms-0.5">{rate.unit}</span>
            </span>
          </>
        )}
        {!compact && loss !== null && loss >= 0.1 && (
          <>
            {sep}
            <span className={loss > 3 ? "text-[#fca5a5]" : "text-[#fde68a]"}>{t("video.stats.lossShort", { p: loss.toFixed(1) })}</span>
          </>
        )}
        {last && last.errors > 0 && (
          <>
            {sep}
            <span className="text-[#fca5a5]">{t("video.stats.errorsShort", { count: last.errors })}</span>
          </>
        )}
      </button>
    </div>
  );
});

function Card({ url, stats, grade, onClose }: { url: string; stats: StreamStats; grade: Health; onClose: () => void }) {
  const { t } = useTranslation();
  const h = stats.history;
  const fps = mean(h, "fps", 2) ?? 0;
  const inFps = mean(h, "inFps", 2) ?? 0;
  const mbps = mean(h, "mbps", 2) ?? 0;
  const rate = rateLabel(mbps);
  const loss = mean(h, "lossPct", 5);
  const jitter = mean(h, "jitterMs", 5);
  const decode = mean(h, "decodeMs", 5);
  const decodeMax = h.slice(-5).reduce((a, x) => Math.max(a, x.decodeMaxMs ?? 0), 0);
  const skipped = h.slice(-5).reduce((a, x) => a + x.skipped, 0);
  const errors = h.reduce((a, x) => a + x.errors, 0);
  const gopSecs = stats.gop && inFps > 0 ? stats.gop / inFps : null;
  // The sink's own report says why (moved to software after errors, etc.).
  const inUse = useApp((s) => s.videoDecoders[url]);
  const why = inUse ? decoderInUseWhy(inUse, t) : null;
  const decoder = inUse ? (
    <Warn on={inUse.why === "hwErrors" || inUse.why === "forcedFailed"}>{decoderInUseLabel(inUse, t)}</Warn>
  ) : stats.hardware === null ? (
    "–"
  ) : stats.hardware ? (
    `${t("video.stats.hardware")} · ${hardwareDecoderName()}`
  ) : (
    t("video.stats.software")
  );
  const transport = stats.transport ? t(`video.stats.transport.${stats.transport.replace("/", "_")}`, { defaultValue: stats.transport.toUpperCase() }) : "–";

  const rows: [string, React.ReactNode, string?][] = [
    [t("video.stats.resolution"), stats.width ? `${stats.width}×${stats.height}` : "–"],
    [t("video.stats.codec"), codecLabel(stats.codec), stats.codec ?? undefined],
    [t("video.stats.decoder"), decoder, inUse ? [decoderInUseLabel(inUse, t), why, inUse.error].filter(Boolean).join("\n") : undefined],
    [
      t("video.stats.keyframes"),
      stats.gop ? t("video.stats.gop", { n: stats.gop, s: gopSecs !== null ? gopSecs.toFixed(1) : "–" }) : "–",
      t("video.stats.keyframesHelp"),
    ],
    [
      t("video.stats.loss"),
      loss === null ? (
        "–"
      ) : (
        <Warn on={loss > 0.5} bad={loss > 3}>
          {isolate(`${loss.toFixed(loss < 10 ? 2 : 1)} %`)}
          <span className="text-white/45">{` · ${t("video.stats.lostTotal", { count: stats.lostTotal })}`}</span>
        </Warn>
      ),
      t("video.stats.lossHelp"),
    ],
    [t("video.stats.jitter"), jitter === null ? "–" : <Warn on={jitter > 30}>{isolate(`${jitter.toFixed(1)} ms`)}</Warn>, t("video.stats.jitterHelp")],
    [
      t("video.stats.decode"),
      decode === null ? "–" : <Warn on={decode > 50}>{isolate(`${decode.toFixed(1)} ms`)}<span className="text-white/45">{` · ${t("video.stats.max", { v: decodeMax.toFixed(0) })}`}</span></Warn>,
      t("video.stats.decodeHelp"),
    ],
    [
      t("video.stats.skipped"),
      <Warn on={skipped > 0 || errors > 0} bad={errors > 0}>
        {t("video.stats.skippedValue", { n: skipped })}
        {errors > 0 && <span>{` · ${t("video.stats.errors", { count: errors })}`}</span>}
      </Warn>,
      t("video.stats.skippedHelp"),
    ],
    [t("video.stats.transportLabel"), stats.from ? `${transport} · ${stats.from}` : transport, url],
    [t("video.stats.uptime"), uptimeLabel(stats.uptime)],
  ];

  return (
    <div
      className="w-[268px] rounded-lg border border-white/10 bg-[#0c0c0e]/80 backdrop-blur-md shadow-[0_10px_30px_rgba(0,0,0,.45)] text-[10.5px] overflow-hidden"
      role="dialog"
      aria-label={t("video.stats.title")}
    >
      <div className="flex items-center gap-1.5 px-2.5 pt-2 pb-1.5">
        <span className="h-1.5 w-1.5 rounded-full" style={{ background: DOT[grade] }} />
        <span className="font-sans text-[11px] font-semibold tracking-wide text-white/90">{t("video.stats.title")}</span>
        <span className="font-sans text-[10.5px] text-white/50">{t(`video.stats.health.${grade}`)}</span>
        <button className="ms-auto -me-1 p-0.5 rounded text-white/45 hover:text-white hover:bg-white/10" title={t("video.stats.hide")} aria-label={t("video.stats.hide")} onClick={() => setVideoStats(url, false)}>
          <X size={12} />
        </button>
      </div>
      <div className="grid grid-cols-2 gap-px bg-white/[.06] border-y border-white/[.06]">
        <Spark
          label={t("video.stats.fps")}
          value={fps.toFixed(fps < 10 ? 1 : 0)}
          unit={t("video.stats.fpsUnit")}
          sub={inFps > fps + 0.5 ? t("video.stats.arriving", { n: inFps.toFixed(0) }) : undefined}
          data={h.map((x) => x.fps)}
        />
        <Spark label={t("video.stats.bitrate")} value={rate.value} unit={rate.unit} data={h.map((x) => x.mbps)} />
      </div>
      <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-[3px] px-2.5 py-2">
        {rows.map(([k, v, title]) => (
          <div key={k} className="contents" title={title}>
            <dt className="font-sans text-white/50">{k}</dt>
            <dd className="text-white/90 text-end truncate">{v}</dd>
          </div>
        ))}
      </dl>
      <button className="sr-only" onClick={onClose}>
        {t("common.close")}
      </button>
    </div>
  );
}

function Warn({ on, bad = false, children }: { on: boolean; bad?: boolean; children: React.ReactNode }) {
  return <span className={on ? (bad ? "text-[#fca5a5]" : "text-[#fde68a]") : undefined}>{children}</span>;
}

/** A number over a minute-long sparkline. */
function Spark({ label, value, unit, sub, data }: { label: string; value: string; unit: string; sub?: string; data: StatsSample[keyof StatsSample][] }) {
  const W = 120;
  const H = 22;
  const v = data.map((x) => (typeof x === "number" ? x : null));
  // Headroom above the peak, so a steady line doesn't sit on the edge.
  const line = sparkPath(v, W, H, Math.max(...v.map((x) => x ?? 0)) * 1.3);
  return (
    <div className="bg-[#0c0c0e]/70 px-2.5 pt-1.5 pb-1">
      <div className="font-sans text-white/50 whitespace-nowrap">{label}</div>
      <div className="flex items-baseline gap-1 mt-0.5 whitespace-nowrap">
        <span className="text-[15px] font-semibold text-white leading-none">{value}</span>
        <span className="text-white/50">{unit}</span>
        {sub && <span className="ms-auto text-[9.5px] text-[#fde68a]">{sub}</span>}
      </div>
      <svg width="100%" height={H} viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" className="mt-1 block" aria-hidden>
        {line && (
          <>
            <path d={`${line}L${W} ${H}L${W - (v.length - 1) * (W / 59)} ${H}Z`} fill="var(--primary)" opacity={0.14} />
            <path d={line} fill="none" stroke="var(--primary)" strokeWidth={1.25} vectorEffect="non-scaling-stroke" strokeLinejoin="round" />
          </>
        )}
      </svg>
    </div>
  );
}
