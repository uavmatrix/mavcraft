// One video stream. RTSP and RTP/UDP H.264/H.265 come from the core as encoded
// frames and are decoded here with WebCodecs (hardware decode where available).
// HTTP(S) URLs are treated as MJPEG and shown directly.
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { core, videoStart } from "../lib/core";
import { useApp, type HudMode } from "../lib/store";
import { Hud } from "./Hud";

interface Props {
  url: string;
  hud: HudMode;
  /** Smaller chrome when shown as a picture-in-picture tile. */
  compact?: boolean;
}

const hasWebCodecs = typeof window !== "undefined" && "VideoDecoder" in window;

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
    let decoder: VideoDecoder | null = null;
    let needKey = true;
    let frames = 0;
    let alive = true;
    const fpsTimer = setInterval(() => {
      setFps(frames);
      frames = 0;
    }, 1000);
    const ctx = canvas.current!.getContext("2d")!;
    const makeDecoder = () =>
      new VideoDecoder({
        output: (frame) => {
          const c = canvas.current;
          if (c) {
            if (c.width !== frame.displayWidth || c.height !== frame.displayHeight) {
              c.width = frame.displayWidth;
              c.height = frame.displayHeight;
            }
            ctx.drawImage(frame, 0, 0);
          }
          frame.close();
          frames++;
        },
        error: (e) => {
          setStatus({ code: "video.decodeError", detail: e.message });
          needKey = true;
        },
      });
    const td = new TextDecoder();
    videoStart(url, (buf) => {
      if (!alive) return;
      const b = new Uint8Array(buf);
      const kind = b[0];
      if (kind === 0) {
        const cfg = JSON.parse(td.decode(b.subarray(1)));
        try {
          if (decoder && decoder.state !== "closed") decoder.close();
          decoder = makeDecoder();
          const conf: VideoDecoderConfig = {
            codec: cfg.codec,
            optimizeForLatency: true,
            hardwareAcceleration: "no-preference",
          };
          if (cfg.description?.length) conf.description = new Uint8Array(cfg.description);
          if (cfg.width) {
            conf.codedWidth = cfg.width;
            conf.codedHeight = cfg.height;
          }
          decoder.configure(conf);
          needKey = true;
        } catch (e) {
          setStatus({ code: "video.decodeError", detail: String(e) });
        }
      } else if (kind === 1) {
        if (!decoder || decoder.state !== "configured") return;
        const key = b[1] === 1;
        // Keep latency low: if the decoder falls behind, skip to the next keyframe.
        if (decoder.decodeQueueSize > 4 && !key) needKey = true;
        if (needKey && !key) return;
        needKey = false;
        const ts = Number(new DataView(buf).getBigInt64(2, true));
        decoder.decode(new EncodedVideoChunk({ type: key ? "key" : "delta", timestamp: ts, data: b.subarray(10) }));
        setStatus((s) => (s.code === "video.playing" ? s : { code: "video.playing" }));
      } else {
        const st = JSON.parse(td.decode(b.subarray(1)));
        setStatus({ code: st.code, detail: st.detail });
        useApp.getState().set({ videoState: st.code });
      }
    }).catch((e) => setStatus({ code: "video.error", detail: String(e?.detail ?? e) }));
    return () => {
      alive = false;
      clearInterval(fpsTimer);
      void core.videoStop();
      if (decoder && decoder.state !== "closed") decoder.close();
      useApp.getState().set({ videoState: "video.off" });
    };
  }, [url, isMjpeg]);

  const playing = isMjpeg || status.code === "video.playing";
  return (
    <div className="absolute inset-0 bg-black overflow-hidden">
      {isMjpeg ? (
        <img src={url} className="absolute inset-0 w-full h-full object-contain" alt="" draggable={false} />
      ) : (
        <canvas ref={canvas} className="absolute inset-0 w-full h-full object-contain" />
      )}
      {!playing && (
        <div className="absolute inset-0 grid place-items-center text-center px-4">
          <div>
            <div className="text-muted text-sm">{t(status.code)}</div>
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
