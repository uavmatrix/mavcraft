// Decodes the core's video messages (see VideoEvent::to_wire) with WebCodecs
// and draws them on a canvas. Kept apart from React so it can be tested alone.

export interface VideoStatus {
  code: string;
  detail?: string | null;
}

export interface VideoSink {
  push(buf: ArrayBuffer): void;
  /** Set up the decoder again with the current preferences (after a settings change). */
  reconfigure(): void;
  close(): void;
  /** Frames drawn since the last call. */
  takeFrameCount(): number;
}

/** Statuses that are news beside the picture, not a change of its state. */
const passesThrough = (code: unknown) => String(code).startsWith("video.record") || code === SOURCES;

/** Several senders push RTP to a UDP stream's port; the detail lists them (see `parseSources`). */
export const SOURCES = "video.sources";

export interface VideoSources {
  port: number;
  /** The sender shown. */
  shown: string;
  /** Every sender heard lately, the shown one included. */
  sources: string[];
}

/** The senders of a `video.sources` status, or null when only one is sending. */
export function parseSources(detail?: string | null): VideoSources | null {
  try {
    const v = JSON.parse(detail ?? "");
    if (!Array.isArray(v?.sources) || v.sources.length < 2) return null;
    return { port: Number(v.port), shown: String(v.shown ?? ""), sources: v.sources.map(String) };
  } catch {
    return null;
  }
}

export const hasWebCodecs = typeof window !== "undefined" && "VideoDecoder" in window;

export type DecoderPref = "auto" | "software" | "hardware";

export interface SinkPrefs {
  decoder: DecoderPref;
  lowLatency: boolean;
}

/** Order to try WebCodecs' hardware hints in, for a preference. */
const TRY_ORDER: Record<DecoderPref, HardwareAcceleration[]> = {
  auto: ["prefer-hardware", "no-preference", "prefer-software"],
  hardware: ["prefer-hardware"],
  software: ["prefer-software"],
};

let support: Promise<{ hardware: boolean; software: boolean }> | null = null;

/** Which forced decoders this computer has, checked once with a common H.264 profile. */
export function decoderSupport(): Promise<{ hardware: boolean; software: boolean }> {
  if (!hasWebCodecs) return Promise.resolve({ hardware: false, software: false });
  support ??= (async () => {
    const check = async (hw: HardwareAcceleration) => {
      try {
        return !!(await VideoDecoder.isConfigSupported({ codec: "avc1.64001f", codedWidth: 1280, codedHeight: 720, hardwareAcceleration: hw })).supported;
      } catch {
        return false;
      }
    };
    const [hardware, software] = await Promise.all([check("prefer-hardware"), check("prefer-software")]);
    return { hardware, software };
  })();
  return support;
}

/** The GPU decode path the system's web engine uses on this OS. */
export function hardwareDecoderName(): string {
  const ua = typeof navigator === "undefined" ? "" : navigator.userAgent;
  if (/Windows/i.test(ua)) return "Direct3D 11";
  if (/Mac OS X|Macintosh/i.test(ua)) return "VideoToolbox";
  return "VA-API";
}

/** `dropLate: false` decodes every frame even when the decoder falls behind
 *  (replayed recordings, where a seek sends a burst from the keyframe).
 *  `prefs` is read each time the decoder is set up; `onFallback` is called
 *  when a forced decoder fails and the automatic choice is used instead. */
export function createVideoSink(
  canvas: HTMLCanvasElement,
  onStatus: (s: VideoStatus) => void,
  opts: { dropLate?: boolean; prefs?: () => SinkPrefs; onFallback?: (pref: DecoderPref, detail: string) => void } = {},
): VideoSink {
  const prefs = (): SinkPrefs => opts.prefs?.() ?? { decoder: "auto", lowLatency: true };
  const dropLate = () => (opts.dropLate ?? true) && prefs().lowLatency;
  let lastCfg: Parameters<typeof configure>[0] | null = null;
  // Set when a forced decoder failed for this stream: use automatic from then on.
  let fellBack = false;
  let forced = false;
  const fallBack = (detail: string) => {
    if (!forced || fellBack) return false;
    fellBack = true;
    opts.onFallback?.(prefs().decoder, detail);
    if (lastCfg) void configure(lastCfg);
    return true;
  };
  const ctx = canvas.getContext("2d")!;
  const td = new TextDecoder();
  let decoder: VideoDecoder | null = null;
  let needKey = true;
  let frames = 0;
  let playing = false;
  // Config can arrive while an async support check is still running.
  let configId = 0;
  // Once closed, frames the old decoder still delivers must not reach this canvas.
  let closed = false;

  const makeDecoder = () =>
    new VideoDecoder({
      output: (frame) => {
        if (closed) {
          frame.close();
          return;
        }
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
        if (!fallBack(e.message)) onStatus({ code: "video.decodeError", detail: e.message });
      },
    });

  async function configure(cfg: { codec: string; description?: number[]; width?: number; height?: number }) {
    const id = ++configId;
    lastCfg = cfg;
    const p = prefs();
    const pref: DecoderPref = fellBack ? "auto" : p.decoder;
    forced = pref !== "auto";
    const conf: VideoDecoderConfig = { codec: cfg.codec, optimizeForLatency: p.lowLatency };
    if (cfg.description?.length) conf.description = new Uint8Array(cfg.description);
    if (cfg.width) {
      conf.codedWidth = cfg.width;
      conf.codedHeight = cfg.height;
    }
    // Automatic: prefer the GPU decoder, fall back to software if the platform has none.
    let chosen: VideoDecoderConfig | null = null;
    for (const hw of TRY_ORDER[pref]) {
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
      if (fallBack(cfg.codec)) return;
      onStatus({ code: cfg.codec.startsWith("hvc1") || cfg.codec.startsWith("hev1") ? "video.hevcUnsupported" : "video.codecUnsupported", detail: cfg.codec });
      return;
    }
    try {
      if (decoder && decoder.state !== "closed") decoder.close();
      decoder = makeDecoder();
      decoder.configure(chosen);
      needKey = true;
    } catch (e) {
      if (!fallBack(String(e))) onStatus({ code: "video.decodeError", detail: String(e) });
    }
  }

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
        if (dropLate() && decoder.decodeQueueSize > 3 && !key) needKey = true;
        if (needKey && !key) return;
        needKey = false;
        const ts = Number(new DataView(buf, b.byteOffset).getBigInt64(2, true));
        decoder.decode(new EncodedVideoChunk({ type: key ? "key" : "delta", timestamp: ts, data: b.subarray(10) }));
      } else {
        const st = JSON.parse(td.decode(b.subarray(1)));
        // Recording problems and the list of senders don't affect playback.
        if (passesThrough(st.code)) onStatus({ code: st.code, detail: st.detail });
        else if (st.code !== "video.playing") {
          playing = false;
          onStatus({ code: st.code, detail: st.detail });
        } else if (!playing) onStatus({ code: "video.waitingKey" });
      }
    },
    reconfigure() {
      fellBack = false;
      if (lastCfg) void configure(lastCfg);
    },
    close() {
      closed = true;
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
      if (passesThrough(st.code)) onStatus(st);
    },
    reconfigure() {},
    close() {},
    takeFrameCount: () => 0,
  };
}
