// Decodes the core's video messages (see VideoEvent::to_wire) with WebCodecs
// and draws them on a canvas. Kept apart from React so it can be tested alone.

export interface VideoStatus {
  code: string;
  detail?: string | null;
}

export interface VideoSink {
  push(buf: ArrayBuffer): void;
  close(): void;
  /** Frames drawn since the last call. */
  takeFrameCount(): number;
}

export const hasWebCodecs = typeof window !== "undefined" && "VideoDecoder" in window;

/** `dropLate: false` decodes every frame even when the decoder falls behind
 *  (replayed recordings, where a seek sends a burst from the keyframe). */
export function createVideoSink(canvas: HTMLCanvasElement, onStatus: (s: VideoStatus) => void, opts: { dropLate?: boolean } = {}): VideoSink {
  const dropLate = opts.dropLate ?? true;
  const ctx = canvas.getContext("2d")!;
  const td = new TextDecoder();
  let decoder: VideoDecoder | null = null;
  let needKey = true;
  let frames = 0;
  let playing = false;
  // Config can arrive while an async support check is still running.
  let configId = 0;

  const makeDecoder = () =>
    new VideoDecoder({
      output: (frame) => {
        if (canvas.width !== frame.displayWidth || canvas.height !== frame.displayHeight) {
          canvas.width = frame.displayWidth;
          canvas.height = frame.displayHeight;
        }
        ctx.drawImage(frame, 0, 0);
        frame.close();
        frames++;
        if (!playing) {
          playing = true;
          onStatus({ code: "video.playing" });
        }
      },
      error: (e) => {
        playing = false;
        needKey = true;
        onStatus({ code: "video.decodeError", detail: e.message });
      },
    });

  const configure = async (cfg: { codec: string; description?: number[]; width?: number; height?: number }) => {
    const id = ++configId;
    const conf: VideoDecoderConfig = { codec: cfg.codec, optimizeForLatency: true };
    if (cfg.description?.length) conf.description = new Uint8Array(cfg.description);
    if (cfg.width) {
      conf.codedWidth = cfg.width;
      conf.codedHeight = cfg.height;
    }
    // Prefer the GPU decoder; fall back to software if the platform has none.
    let chosen: VideoDecoderConfig | null = null;
    for (const hw of ["prefer-hardware", "no-preference", "prefer-software"] as HardwareAcceleration[]) {
      try {
        const r = await VideoDecoder.isConfigSupported({ ...conf, hardwareAcceleration: hw });
        if (r.supported) {
          chosen = { ...conf, hardwareAcceleration: hw };
          break;
        }
      } catch {
        /* try the next one */
      }
    }
    if (id !== configId) return;
    if (!chosen) {
      onStatus({ code: "video.codecUnsupported", detail: cfg.codec });
      return;
    }
    try {
      if (decoder && decoder.state !== "closed") decoder.close();
      decoder = makeDecoder();
      decoder.configure(chosen);
      needKey = true;
    } catch (e) {
      onStatus({ code: "video.decodeError", detail: String(e) });
    }
  };

  return {
    push(buf) {
      const b = new Uint8Array(buf);
      const kind = b[0];
      if (kind === 0) {
        void configure(JSON.parse(td.decode(b.subarray(1))));
      } else if (kind === 1) {
        if (!decoder || decoder.state !== "configured") return;
        const key = b[1] === 1;
        // Keep latency low: if the decoder falls behind, skip to the next keyframe.
        if (dropLate && decoder.decodeQueueSize > 3 && !key) needKey = true;
        if (needKey && !key) return;
        needKey = false;
        const ts = Number(new DataView(buf, b.byteOffset).getBigInt64(2, true));
        decoder.decode(new EncodedVideoChunk({ type: key ? "key" : "delta", timestamp: ts, data: b.subarray(10) }));
      } else {
        const st = JSON.parse(td.decode(b.subarray(1)));
        // Recording problems don't affect playback.
        if (String(st.code).startsWith("video.record")) onStatus({ code: st.code, detail: st.detail });
        else if (st.code !== "video.playing") {
          playing = false;
          onStatus({ code: st.code, detail: st.detail });
        } else if (!playing) onStatus({ code: "video.waitingKey" });
      }
    },
    close() {
      configId++;
      if (decoder && decoder.state !== "closed") decoder.close();
      decoder = null;
    },
    takeFrameCount() {
      const n = frames;
      frames = 0;
      return n;
    },
  };
}

/** For systems without WebCodecs: passes on only recording problems. */
export function statusOnlySink(onStatus: (s: VideoStatus) => void): VideoSink {
  const td = new TextDecoder();
  return {
    push(buf) {
      const b = new Uint8Array(buf);
      if (b[0] !== 2) return;
      const st = JSON.parse(td.decode(b.subarray(1)));
      if (String(st.code).startsWith("video.record")) onStatus(st);
    },
    close() {},
    takeFrameCount: () => 0,
  };
}
