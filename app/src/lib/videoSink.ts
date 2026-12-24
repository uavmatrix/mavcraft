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
  /** What the decoder saw since the last call (for the stats overlay). */
  takeStats(): DecodeStats;
  /** The decoder this stream uses now, and why; null before it is set up. */
  decoderInUse(): DecoderInUse | null;
}

/** Why a stream uses the decoder it does (see `DecoderInUse`). */
export type DecoderWhy =
  /** Automatic picked the graphics card. */
  | "auto"
  /** The user forced this decoder in Video decoder. */
  | "setting"
  /** Automatic, but the graphics card can't decode this codec/size, so software. */
  | "noHardware"
  /** Automatic, but the hardware decoder kept failing on this stream (`HW_ERRORS_TO_SOFTWARE`). */
  | "hwErrors"
  /** The forced decoder failed on this stream, so automatic took over. */
  | "forcedFailed";

/** The decoder a stream really uses, which "Automatic" doesn't say. */
export interface DecoderInUse {
  /** True for the graphics card, false for software, null where the web
   *  engine was left to choose ("no-preference") and doesn't say which. */
  hardware: boolean | null;
  why: DecoderWhy;
  codec: string;
  /** The decoder error behind a fallback ("hwErrors", "forcedFailed"). */
  error?: string;
}

/** Decoder-side numbers for one interval; see `takeStats`. */
export interface DecodeStats {
  /** Encoded frames that arrived from the core. */
  received: number;
  /** Frames drawn. */
  drawn: number;
  /** Frames skipped: to catch up when the decoder fell behind, or while waiting for a keyframe. */
  skipped: number;
  keyframes: number;
  /** Encoded bytes received. */
  bytes: number;
  /** Mean and worst time from handing a frame to the decoder to drawing it, ms. */
  decodeMs: number | null;
  decodeMaxMs: number | null;
  /** Frames between the last two keyframes (the GOP length). */
  gop: number | null;
  /** Decoder errors. */
  errors: number;
  codec: string | null;
  width: number;
  height: number;
  /** Hardware decoder in use; null before the decoder is set up. */
  hardware: boolean | null;
}

/** Status the core sends about once a second with what the network delivered (see `parseNetStats`). */
export const STATS = "video.stats";

/** The `video.stats` report from the core (mavcraft-video `stats::Report`). */
export interface NetStats {
  transport: string;
  from?: string;
  secs: number;
  /** RTP packets received (UDP only). */
  packets?: number;
  lost: number;
  bytes: number;
  jitterMs?: number;
}

export function parseNetStats(detail?: string | null): NetStats | null {
  try {
    const v = JSON.parse(detail ?? "");
    if (typeof v?.transport !== "string" || !(Number(v.secs) > 0)) return null;
    return {
      transport: v.transport,
      from: typeof v.from === "string" ? v.from : undefined,
      secs: Number(v.secs),
      packets: typeof v.packets === "number" ? v.packets : undefined,
      lost: Number(v.lost) || 0,
      bytes: Number(v.bytes) || 0,
      jitterMs: typeof v.jitterMs === "number" ? v.jitterMs : undefined,
    };
  } catch {
    return null;
  }
}

/** Statuses that are news beside the picture, not a change of its state. */
/** The core stopped the stream for good (more than its limit ran): the
 *  sink stops too, so a frame still in the decoder can't say "playing". */
export const TOO_MANY = "video.tooMany";

const passesThrough = (code: unknown) =>
  String(code).startsWith("video.record") || String(code).startsWith("audio.") || code === SOURCES || code === STATS;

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

/** The codec of an MJPEG stream's config: its frames are JPEG pictures (mavcraft-video's mjpeg.rs). */
const MJPEG = "mjpeg";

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

/** The hardware decoder as people read it: "Direct3D 11 (NVIDIA GeForce RTX 3060)". */
export function hardwareDecoderLabel(): string {
  const g = gpuName();
  return g ? `${hardwareDecoderName()} (${g})` : hardwareDecoderName();
}

let gpu: string | null | undefined;

/**
 * The graphics card the app's web engine draws with ("NVIDIA GeForce RTX
 * 3060"), read once from WebGL; null where it isn't told. On a laptop with
 * two GPUs the video decoder normally runs on this one too.
 */
export function gpuName(): string | null {
  if (gpu !== undefined) return gpu;
  gpu = null;
  try {
    const gl = document.createElement("canvas").getContext("webgl");
    const ext = gl?.getExtension("WEBGL_debug_renderer_info");
    const raw = gl && ext ? String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) ?? "") : "";
    gpu = cleanGpuName(raw);
    gl?.getExtension("WEBGL_lose_context")?.loseContext();
  } catch {
    /* no WebGL: no name */
  }
  return gpu;
}

/** "ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 (0x00002503) Direct3D11 vs_5_0 ps_5_0, D3D11)" → "NVIDIA GeForce RTX 3060". */
export function cleanGpuName(raw: string): string | null {
  let s = raw.trim();
  const angle = /^ANGLE \((.*)\)$/.exec(s);
  if (angle) {
    const parts = angle[1].split(", ");
    s = parts.length >= 2 ? parts[1] : parts[0];
  }
  s = s
    .replace(/^ANGLE Metal Renderer:\s*/i, "")
    .replace(/\s*\(0x[0-9a-f]+\)/gi, "")
    .replace(/\s+(Direct3D|OpenGL|Vulkan|Metal).*$/i, "")
    .replace(/\s*\/PCIe\/SSE2$/i, "")
    .replace(/\((R|TM)\)/gi, "")
    .replace(/\s{2,}/g, " ")
    .trim();
  if (!s || /^(SwiftShader|llvmpipe|Software|Microsoft Basic Render)/i.test(s) || /swiftshader|llvmpipe/i.test(s)) return null;
  // WebKit (macOS, and WebKitGTK on Linux) hides the real card behind this
  // name on every computer, so it says nothing (an "Apple GPU" on a Linux PC).
  if (/^Apple GPU$/i.test(s)) return null;
  return s;
}

/** Decoder errors within this window that make an automatic stream give up
 *  on the hardware decoder and use the software one. */
export const HW_ERRORS_TO_SOFTWARE = 3;
const HW_ERROR_WINDOW_MS = 60_000;
/** Times the decoder is set up again after errors with no picture in between. */
const MAX_FAILS_IN_A_ROW = 5;

/** `dropLate: false` decodes every frame even when the decoder falls behind
 *  (replayed recordings, where a seek sends a burst from the keyframe).
 *  `prefs` is read each time the decoder is set up; `onFallback` is called
 *  when a forced decoder fails and the automatic choice is used instead;
 *  `onSoftware` when an automatic stream moves to the software decoder
 *  because the hardware one kept failing. `onLog` gets decoder problems for
 *  the app log.
 *
 *  A decoder error closes a WebCodecs decoder for good. Hardware decoders
 *  (Direct3D 11 on Windows) fail on frames damaged by lost packets, which
 *  the software decoder conceals, so after an error the decoder is set up
 *  again at once and playback resumes at the next keyframe. */
export function createVideoSink(
  canvas: HTMLCanvasElement,
  onStatus: (s: VideoStatus) => void,
  opts: {
    dropLate?: boolean;
    prefs?: () => SinkPrefs;
    onFallback?: (pref: DecoderPref, detail: string) => void;
    onSoftware?: (detail: string) => void;
    onLog?: (message: string) => void;
    /** The decoder in use changed (set up, moved to software, closed: null). */
    onDecoder?: (d: DecoderInUse | null) => void;
    /** Sound messages (kinds 3 and 4), for the stream's audio player. */
    onAudio?: (b: Uint8Array) => void;
  } = {},
): VideoSink {
  const prefs = (): SinkPrefs => opts.prefs?.() ?? { decoder: "auto", lowLatency: true };
  const dropLate = () => (opts.dropLate ?? true) && prefs().lowLatency;
  let lastCfg: Parameters<typeof configure>[0] | null = null;
  // Set when a forced decoder failed for this stream: use automatic from then on.
  let fellBack = false;
  let forced = false;
  // Set when the hardware decoder kept failing on an automatic stream.
  let softwareOnly = false;
  let hwErrors: number[] = [];
  let usingHw = false;
  let inUse: DecoderInUse | null = null;
  // The error that moved this stream off its decoder, for "why".
  let fallbackError: string | undefined;
  let hwError: string | undefined;
  // Errors in a row without a picture in between: stop setting the decoder up
  // again past a few, so a config it rejects outright can't loop.
  let failsInARow = 0;
  const fallBack = (detail: string) => {
    if (!forced || fellBack) return false;
    fellBack = true;
    fallbackError = detail;
    opts.onFallback?.(prefs().decoder, detail);
    if (lastCfg) void configure(lastCfg);
    return true;
  };
  // No decoder runs (gave up, or none fits): nothing to report as in use.
  const noDecoder = () => {
    if (!inUse) return;
    inUse = null;
    opts.onDecoder?.(null);
  };
  const ctx = canvas.getContext("2d")!;
  const td = new TextDecoder();
  let decoder: VideoDecoder | null = null;
  // MJPEG: every frame is a whole picture, which needs no VideoDecoder.
  let jpeg = false;
  let drawing = false;
  let waiting: { data: Uint8Array; at: number } | null = null;
  let needKey = true;
  let frames = 0;
  let playing = false;
  // Stats overlay counters (reset by takeStats).
  const st = { received: 0, drawn: 0, skipped: 0, keyframes: 0, bytes: 0, decodeSum: 0, decodeN: 0, decodeMax: 0, errors: 0 };
  let sinceKey = 0;
  let gop: number | null = null;
  let size = { w: 0, h: 0 };
  // When each frame went to the decoder, by timestamp, to time the decode.
  const sentAt = new Map<number, number>();
  // Config can arrive while an async support check is still running.
  let configId = 0;
  // Once closed, frames the old decoder still delivers must not reach this canvas.
  let closed = false;

  const drawn = (w: number, h: number, ms?: number) => {
    if (ms !== undefined) {
      st.decodeSum += ms;
      st.decodeN++;
      if (ms > st.decodeMax) st.decodeMax = ms;
    }
    size = { w, h };
    frames++;
    st.drawn++;
    failsInARow = 0;
    if (!playing) {
      playing = true;
      onStatus({ code: "video.playing" });
    }
  };

  /** Draw one JPEG. While one is being decoded only the newest waits, so a slow computer skips instead of lagging. */
  function drawJpeg(data: Uint8Array, at = performance.now()) {
    if (drawing) {
      if (waiting) st.skipped++;
      waiting = { data, at };
      return;
    }
    drawing = true;
    const id = configId;
    void createImageBitmap(new Blob([data as BlobPart], { type: "image/jpeg" }))
      .then(
        (img) => {
          if (!closed && id === configId) {
            if (canvas.width !== img.width || canvas.height !== img.height) {
              canvas.width = img.width;
              canvas.height = img.height;
            }
            ctx.drawImage(img, 0, 0);
            drawn(img.width, img.height, performance.now() - at);
          }
          img.close();
        },
        (e) => {
          // One damaged picture: the last one stays until the next.
          if (closed || id !== configId) return;
          st.errors++;
          if (!playing) onStatus({ code: "video.decodeError", detail: String(e?.message ?? e) });
        },
      )
      .finally(() => {
        drawing = false;
        const next = waiting;
        waiting = null;
        if (next && !closed && jpeg) drawJpeg(next.data, next.at);
      });
  }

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
        const at = sentAt.get(frame.timestamp);
        if (at !== undefined) sentAt.delete(frame.timestamp);
        const [w, h] = [frame.displayWidth, frame.displayHeight];
        frame.close();
        drawn(w, h, at === undefined ? undefined : performance.now() - at);
      },
      error: (e) => {
        if (closed) return;
        playing = false;
        needKey = true;
        st.errors++;
        const how = usingHw ? "hardware" : "software";
        opts.onLog?.(`video: ${how} decoder failed (${e.message}); setting it up again`);
        if (fallBack(e.message)) return;
        onStatus({ code: "video.decodeError", detail: e.message });
        if (usingHw && !forced) {
          const now = Date.now();
          hwErrors = [...hwErrors.filter((t) => now - t < HW_ERROR_WINDOW_MS), now];
          if (hwErrors.length >= HW_ERRORS_TO_SOFTWARE) {
            softwareOnly = true;
            hwError = e.message;
            opts.onLog?.(`video: hardware decoder failed ${hwErrors.length} times in a minute; using the software decoder for this stream`);
            opts.onSoftware?.(e.message);
          }
        }
        // The closed decoder takes no more frames: set it up again with the
        // same config; the next keyframe starts the picture.
        if (lastCfg && ++failsInARow <= MAX_FAILS_IN_A_ROW) void configure(lastCfg);
        else noDecoder();
      },
    });

  async function configure(cfg: { codec: string; description?: number[]; width?: number; height?: number }) {
    const id = ++configId;
    lastCfg = cfg;
    jpeg = cfg.codec === MJPEG;
    if (jpeg) return;
    const p = prefs();
    const pref: DecoderPref = fellBack ? "auto" : p.decoder;
    forced = pref !== "auto";
    const order = !forced && softwareOnly ? TRY_ORDER.software : TRY_ORDER[pref];
    const conf: VideoDecoderConfig = { codec: cfg.codec, optimizeForLatency: p.lowLatency };
    if (cfg.description?.length) conf.description = new Uint8Array(cfg.description);
    if (cfg.width) {
      conf.codedWidth = cfg.width;
      conf.codedHeight = cfg.height;
    }
    // Automatic: prefer the GPU decoder, fall back to software if the platform has none.
    let chosen: VideoDecoderConfig | null = null;
    for (const hw of order) {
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
      noDecoder();
      onStatus({ code: cfg.codec.startsWith("hvc1") || cfg.codec.startsWith("hev1") ? "video.hevcUnsupported" : "video.codecUnsupported", detail: cfg.codec });
      return;
    }
    try {
      if (decoder && decoder.state !== "closed") decoder.close();
      decoder = makeDecoder();
      decoder.configure(chosen);
      // WebCodecs never says which decoder it picked. Chromium (WebView2,
      // Android) only accepts "prefer-hardware" with a hardware decoder and
      // "prefer-software" with a software one; "no-preference" leaves the
      // choice to the engine, so it is reported as unknown.
      const hint = chosen.hardwareAcceleration;
      const hardware = hint === "prefer-hardware" ? true : hint === "prefer-software" ? false : null;
      usingHw = hardware !== false;
      needKey = true;
      // The reason that explains the decoder running now comes first.
      const why: DecoderWhy = forced ? "setting" : softwareOnly ? "hwErrors" : fellBack ? "forcedFailed" : hardware === false ? "noHardware" : "auto";
      const error = why === "forcedFailed" ? fallbackError : why === "hwErrors" ? hwError : undefined;
      const next: DecoderInUse = { hardware, why, codec: cfg.codec, ...(error ? { error } : {}) };
      if (!inUse || inUse.hardware !== next.hardware || inUse.why !== next.why || inUse.codec !== next.codec || inUse.error !== next.error) {
        inUse = next;
        opts.onDecoder?.(next);
      }
    } catch (e) {
      if (fallBack(String(e))) return;
      noDecoder();
      onStatus({ code: "video.decodeError", detail: String(e) });
    }
  }

  const sink: VideoSink = {
    push(buf) {
      const b = new Uint8Array(buf);
      const kind = b[0];
      if (kind === 3 || kind === 4) {
        if (!closed) opts.onAudio?.(b);
        return;
      }
      if (kind === 0) {
        failsInARow = 0;
        void configure(JSON.parse(td.decode(b.subarray(1))));
      } else if (kind === 1) {
        const key = b[1] === 1;
        st.received++;
        st.bytes += b.length - 10;
        if (key) {
          st.keyframes++;
          if (sinceKey > 0) gop = sinceKey;
          sinceKey = 1;
        } else if (sinceKey > 0) sinceKey++;
        if (jpeg) return drawJpeg(b.subarray(10));
        if (!decoder || decoder.state !== "configured") return void st.skipped++;
        // Keep latency low: if the decoder falls behind, skip to the next keyframe.
        if (dropLate() && decoder.decodeQueueSize > 3 && !key) needKey = true;
        if (needKey && !key) return void st.skipped++;
        needKey = false;
        const ts = Number(new DataView(buf, b.byteOffset).getBigInt64(2, true));
        // Bounded: frames a failed decoder never returns must not pile up.
        if (sentAt.size > 120) sentAt.clear();
        sentAt.set(ts, performance.now());
        decoder.decode(new EncodedVideoChunk({ type: key ? "key" : "delta", timestamp: ts, data: b.subarray(10) }));
      } else {
        const st = JSON.parse(td.decode(b.subarray(1)));
        // Recording problems and the list of senders don't affect playback.
        if (passesThrough(st.code)) onStatus({ code: st.code, detail: st.detail });
        else if (st.code === TOO_MANY) {
          playing = false;
          sink.close();
          onStatus({ code: st.code, detail: st.detail });
        } else if (st.code !== "video.playing") {
          playing = false;
          // A picture still being decoded must not turn a dropped camera live again.
          if (jpeg) {
            configId++;
            waiting = null;
          }
          onStatus({ code: st.code, detail: st.detail });
        } else if (!playing) onStatus({ code: "video.waitingKey" });
      }
    },
    reconfigure() {
      fellBack = false;
      failsInARow = 0;
      softwareOnly = false;
      hwErrors = [];
      fallbackError = hwError = undefined;
      if (lastCfg) void configure(lastCfg);
    },
    close() {
      closed = true;
      configId++;
      if (decoder && decoder.state !== "closed") decoder.close();
      decoder = null;
      noDecoder();
    },
    decoderInUse: () => inUse,
    takeFrameCount() {
      const n = frames;
      frames = 0;
      return n;
    },
    takeStats() {
      const out: DecodeStats = {
        received: st.received,
        drawn: st.drawn,
        skipped: st.skipped,
        keyframes: st.keyframes,
        bytes: st.bytes,
        decodeMs: st.decodeN ? st.decodeSum / st.decodeN : null,
        decodeMaxMs: st.decodeN ? st.decodeMax : null,
        gop,
        errors: st.errors,
        codec: lastCfg?.codec ?? null,
        width: size.w || lastCfg?.width || 0,
        height: size.h || lastCfg?.height || 0,
        hardware: decoder && decoder.state === "configured" ? usingHw : null,
      };
      Object.assign(st, { received: 0, drawn: 0, skipped: 0, keyframes: 0, bytes: 0, decodeSum: 0, decodeN: 0, decodeMax: 0, errors: 0 });
      return out;
    },
  };
  return sink;
}

/** Stats with nothing measured (no decoder on this system). */
export const emptyDecodeStats = (): DecodeStats => ({
  received: 0,
  drawn: 0,
  skipped: 0,
  keyframes: 0,
  bytes: 0,
  decodeMs: null,
  decodeMaxMs: null,
  gop: null,
  errors: 0,
  codec: null,
  width: 0,
  height: 0,
  hardware: null,
});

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
    takeStats: emptyDecodeStats,
    decoderInUse: () => null,
  };
}
