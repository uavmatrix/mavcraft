// One video stream. RTSP and RTP/UDP H.264/H.265 come from the core as encoded
// frames and are decoded here with WebCodecs (hardware decode where available).
// HTTP(S) URLs are treated as MJPEG and shown directly.
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { core, videoStart } from "../lib/core";
import { useApp, type HudMode } from "../lib/store";
import { createVideoSink, hasWebCodecs } from "../lib/videoSink";
import { openVideoMenu } from "./VideoMenu";
import { Hud } from "./Hud";

interface Props {
  url: string;
  hud: HudMode;
  /** Smaller chrome when shown as a picture-in-picture tile. */
  compact?: boolean;
}


export function VideoView({ url, hud, compact = false }: Props) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const { t } = useTranslation();
  const [status, setStatus] = useState<{ code: string; detail?: string | null }>({ code: "video.connecting" });
  const [fps, setFps] = useState(0);
  const isMjpeg = /^https?:\/\//i.test(url);

  useEffect(() => {
    if (!url || isMjpeg) return;
    if (!hasWebCodecs) {
      setStatus({ code: "video.noWebCodecs" });
      return;
    }
    let alive = true;
    const sink = createVideoSink(canvas.current!, (st) => {
      if (!alive) return;
      setStatus(st);
      useApp.getState().set({ videoState: st.code, videoDetail: st.detail ?? null });
    });
    const fpsTimer = setInterval(() => setFps(sink.takeFrameCount()), 1000);
    const started = videoStart(url, (buf) => alive && sink.push(buf));
    started.catch((e) => setStatus({ code: "video.error", detail: String(e?.detail ?? e) }));
    return () => {
      alive = false;
      clearInterval(fpsTimer);
      // Stop only this stream: a newer one may already have started.
      void started.then((id) => core.videoStop(id)).catch(() => {});
      sink.close();
      useApp.getState().set({ videoState: "video.off" });
    };
  }, [url, isMjpeg]);

  const playing = isMjpeg || status.code === "video.playing";
  return (
    <div className="absolute inset-0 bg-black overflow-hidden" onContextMenu={openVideoMenu}>
      {isMjpeg ? (
        <img src={url} className="absolute inset-0 w-full h-full object-contain" alt="" draggable={false} />
      ) : (
        <canvas ref={canvas} className="absolute inset-0 w-full h-full object-contain" />
      )}
      {!playing && (
        <div className="absolute inset-0 grid place-items-center text-center px-4">
          <div>
            <div className="text-muted text-sm">{t(status.code, { codec: status.detail })}</div>
            {status.detail && !compact && <div className="text-dim text-xs mt-1 num break-all">{status.detail}</div>}
            {!compact && <div className="text-dim text-xs mt-1 num">{url}</div>}
          </div>
        </div>
      )}
      {hud !== "off" && (
        <div className="absolute inset-0 pointer-events-none">
          <Hud mode={hud} transparent />
        </div>
      )}
      {playing && !compact && !isMjpeg && (
        <div className="absolute left-2 bottom-2 text-[10px] num text-white/70 bg-black/40 rounded px-1.5 py-0.5">{fps} fps</div>
      )}
    </div>
  );
}
