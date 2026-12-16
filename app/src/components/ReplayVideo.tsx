// A recording played in step with the replayed log. Frames come from the
// core on the replay clock and are decoded like a live stream.
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Minus, Plus } from "lucide-react";
import type { HudMode } from "../lib/store";
import { fmtClock, logsApi, replayPos, replayVideoStart, useLogs, type Recording } from "../lib/logs";
import { createVideoSink, hasWebCodecs } from "../lib/videoSink";
import { Hud } from "./Hud";

/** The recording to show now: the one playing at the replay position, else the next. */
export function useReplayRecording(): Recording | null {
  const recs = useLogs((s) => s.recordings);
  const [pick, setPick] = useState<Recording | null>(recs[0] ?? null);
  useEffect(() => {
    if (!recs.length) return setPick(null);
    const choose = () => {
      const p = replayPos();
      const now = recs.find((r) => p >= r.start_us && p <= r.start_us + r.duration_us);
      const next = recs.find((r) => r.start_us > p);
      const r = now ?? next ?? recs[recs.length - 1];
      setPick((old) => (old?.path === r.path ? old : r));
    };
    choose();
    const id = setInterval(choose, 500);
    return () => clearInterval(id);
  }, [recs]);
  return pick;
}

export function ReplayVideo({ rec, hud, compact = false }: { rec: Recording; hud: HudMode; compact?: boolean }) {
  const { t } = useTranslation();
  const canvas = useRef<HTMLCanvasElement>(null);
  const [status, setStatus] = useState<{ code: string; detail?: string | null }>({ code: "video.connecting" });
  const [id, setId] = useState<number | null>(null);
  const offset = useLogs((s) => s.offsets[rec.path] ?? 0);

  useEffect(() => {
    if (!hasWebCodecs) {
      setStatus({ code: "video.noWebCodecs" });
      return;
    }
    let alive = true;
    const sink = createVideoSink(canvas.current!, (st) => alive && setStatus(st), { dropLate: false });
    const started = replayVideoStart(rec.path, rec.start_us, (buf) => alive && sink.push(buf));
    started.then((i) => alive && setId(i)).catch((e) => setStatus({ code: "video.error", detail: String(e?.detail ?? e) }));
    return () => {
      alive = false;
      void started.then((i) => logsApi.videoStop(i)).catch(() => {});
      sink.close();
    };
  }, [rec.path, rec.start_us]);

  useEffect(() => {
    if (id !== null) void logsApi.videoOffset(id, offset);
  }, [id, offset]);

  const nudge = (ms: number) => {
    const s = useLogs.getState();
    s.set({ offsets: { ...s.offsets, [rec.path]: (s.offsets[rec.path] ?? 0) + ms } });
  };

  const playing = status.code === "video.playing";
  const note =
    status.code === "replay.videoNotYet" ? t("replay.videoNotYet", { time: fmtClock(rec.start_us + offset * 1000) }) : t(status.code, { codec: status.detail });
  return (
    <div className="absolute inset-0 bg-black overflow-hidden group">
      <canvas ref={canvas} className={`absolute inset-0 w-full h-full object-contain ${playing ? "" : "opacity-40"}`} />
      {!playing && (
        <div className="absolute inset-0 grid place-items-center text-center px-4 pointer-events-none">
          <div className="text-muted text-sm">{note}</div>
        </div>
      )}
      {hud !== "off" && (
        <div className="absolute inset-0 pointer-events-none">
          <Hud mode={hud} transparent />
        </div>
      )}
      {!compact && (
        <div className="absolute start-2 bottom-2 flex items-center gap-1 rounded-sm bg-black/55 px-1 py-0.5 text-[10.5px] num text-white/80 opacity-0 group-hover:opacity-100 transition-opacity">
          <span className="px-1" title={rec.path}>
            {t("replay.videoSync")}
          </span>
          <button className="h-5 w-5 grid place-items-center hover:text-white" title={t("replay.videoEarlier")} onClick={() => nudge(-100)}>
            <Minus size={11} />
          </button>
          <span className="w-[52px] text-center">{(offset / 1000).toFixed(1)} s</span>
          <button className="h-5 w-5 grid place-items-center hover:text-white" title={t("replay.videoLater")} onClick={() => nudge(100)}>
            <Plus size={11} />
          </button>
        </div>
      )}
    </div>
  );
}
