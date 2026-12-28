// HUD output: the HUD over the main video (or the HUD alone) sent to other
// apps over RTSP or RTP/UDP, and recorded. Frames are composited on a canvas
// and encoded here with WebCodecs, on the GPU encoder where the system has
// one; the core only packetises and writes what comes out. "Video only"
// sends the received stream on as it is, with no encoding at all.
import { invoke } from "./vehicleInvoke";
import { create } from "zustand";
import i18n from "../i18n";
import { createHudPainter, hudLabels } from "../components/Hud";
import { definePrefs } from "./prefs";
import { hudPrefs, useApp } from "./store";
import { canRecord, recordingSaved } from "./video";
import { workerClock } from "./workerClock";

export type HudOutContent = "videoHud" | "hud" | "video";
export const HUD_OUT_SIZES = [480, 720, 1080] as const;
export const HUD_OUT_FPS = [15, 25, 30] as const;

export const useHudOutPrefs = definePrefs("hudOut", {
  content: "videoHud" as HudOutContent,
  /** Output height in pixels; the width follows the video's shape. */
  size: 720 as number,
  fps: 25 as number,
  kbps: 4000,
  hudMode: "full" as "full" | "minimal",
  rtsp: true,
  rtspPort: 8554,
  /** Let other computers on the network play the RTSP stream. */
  rtspLan: false,
  rtspPath: "hud",
  udp: false,
  udpTarget: "127.0.0.1:5700",
  record: false,
});
export type HudOutPrefs = Omit<ReturnType<typeof useHudOutPrefs.getState>, "set" | "reset">;

export interface HudOutStatus {
  frames: number;
  bytes: number;
  rtspClients: number;
  width: number;
  height: number;
  codec: string | null;
  recording: string | null;
  /** Why recording stopped, if it failed. */
  error: string | null;
  sdp: string | null;
}

interface Runtime {
  running: boolean;
  starting: boolean;
  /** When it started (ms since epoch). */
  since: number;
  content: HudOutContent | null;
  /** "hardware" or "software" encoder, null for video only. */
  encoder: "hardware" | "software" | null;
  status: HudOutStatus | null;
  kbps: number;
  fps: number;
  /** Frames skipped because the encoder or the core fell behind, last second. */
  skipped: number;
  /** This computer's network addresses, for the RTSP link. */
  addresses: string[];
  /** Video + HUD with no picture to draw: the HUD goes out alone. */
  noVideo: boolean;
  error: string | null;
}

export const useHudOut = create<Runtime>()(() => ({
  running: false,
  starting: false,
  since: 0,
  content: null,
  encoder: null,
  status: null,
  kbps: 0,
  fps: 0,
  skipped: 0,
  addresses: [],
  noVideo: false,
  error: null,
}));

// ---------------------------------------------------------------- pure helpers

/** Output size for a source of `srcW`×`srcH` at `height` lines: even numbers, 16:9 without a source. */
export function outputSize(srcW: number, srcH: number, height: number): { w: number; h: number } {
  const aspect = srcW > 0 && srcH > 0 ? srcW / srcH : 16 / 9;
  const even = (n: number) => Math.max(2, Math.round(n / 2) * 2);
  // A very wide source would make a huge frame: cap the width at 16:9.
  return { w: even(Math.min(height * aspect, (height * 16) / 9)), h: even(height) };
}

/** Where a `srcW`×`srcH` picture goes inside `w`×`h`, letterboxed. */
export function fitRect(srcW: number, srcH: number, w: number, h: number) {
  if (srcW <= 0 || srcH <= 0) return { x: 0, y: 0, w, h };
  const s = Math.min(w / srcW, h / srcH);
  const dw = srcW * s;
  const dh = srcH * s;
  return { x: (w - dw) / 2, y: (h - dh) / 2, w: dw, h: dh };
}

/** H.264 codec strings to try, best first. The level fits the frame size. */
export function encoderCodecs(w: number, h: number): string[] {
  const level = w * h > 1280 * 720 ? "28" : "1f"; // 4.0 or 3.1
  return [`avc1.6400${level}`, `avc1.4d00${level}`, `avc1.42e0${level}`];
}

/** RTSP links other apps open: this computer, then its network addresses when shared. */
export function rtspUrls(port: number, path: string, lan: boolean, addresses: string[]): string[] {
  const p = path.replace(/^\/+|\/+$/g, "");
  const hosts = lan && addresses.length ? addresses : ["127.0.0.1"];
  return hosts.map((h) => `rtsp://${h.includes(":") ? `[${h}]` : h}:${port}/${p}`);
}

/** `host:port` with a port in range. */
export function validTarget(s: string): boolean {
  const m = /^(\[[0-9a-fA-F:]+\]|[^\s:/]+):(\d{1,5})$/.exec(s.trim());
  return !!m && +m[2] > 0 && +m[2] < 65536;
}

/** What `hud_out_start` gets. */
export function startOptions(p: HudOutPrefs, tap: string | null, recordFormat: string, maxMb: number | null) {
  return {
    udp: p.udp ? p.udpTarget.trim() : null,
    rtsp: p.rtsp ? { port: p.rtspPort, lan: p.rtspLan, path: p.rtspPath } : null,
    record: p.record ? recordFormat : null,
    maxMb: p.record ? maxMb : null,
    tap,
  };
}

/** A decoder config in the video channel's binary form (byte 0 = 0, then JSON). */
export function wireConfig(codec: string, description: Uint8Array, width: number, height: number): Uint8Array {
  const json = new TextEncoder().encode(JSON.stringify({ codec, description: Array.from(description), width, height }));
  const out = new Uint8Array(1 + json.length);
  out.set(json, 1);
  return out;
}

/** An encoded frame in the video channel's binary form: [1, key, ts µs i64 LE, data…]. */
export function wireFrame(key: boolean, timestampUs: number, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(10 + data.byteLength);
  out[0] = 1;
  out[1] = key ? 1 : 0;
  new DataView(out.buffer).setBigInt64(2, BigInt(Math.round(timestampUs)), true);
  out.set(data, 10);
  return out;
}

// ---------------------------------------------------------------- video source

export type Picture = HTMLCanvasElement | HTMLVideoElement;

/** The main stream's picture: the decoded stream's canvas or the demo camera. */
let source: { url: string; get: () => Picture | null } | null = null;

/** Every video view on screen, by URL (a stream can be shown in more than one place). */
const allSources = new Map<string, Set<() => Picture | null>>();

/** Video views register where their picture is; `get` null when the view goes.
 * The main view (`primary`) is also what the HUD output sends. */
export function setHudVideoSource(url: string, get: (() => Picture | null) | null, primary = true, own?: () => Picture | null) {
  if (get) {
    if (primary) source = { url, get };
    const set = allSources.get(url) ?? new Set();
    set.add(get);
    allSources.set(url, set);
  } else {
    if (primary && source?.url === url) source = null;
    if (own) {
      const set = allSources.get(url);
      set?.delete(own);
      if (set && !set.size) allSources.delete(url);
    }
  }
}

/** The picture of a stream shown anywhere, if it has one to draw now. */
export function pictureOf(url: string): Picture | null {
  for (const get of allSources.get(url) ?? []) {
    const el = drawable(get());
    if (el) return el;
  }
  return null;
}

/** URLs with a video view on screen. */
export function videoViewUrls(): string[] {
  return [...allSources.keys()];
}

function sourceSize(el: Picture): [number, number] {
  if (el instanceof HTMLVideoElement) return [el.videoWidth, el.videoHeight];
  return [el.width, el.height];
}

/** The size to draw a picture of `url` in: its own, or stretched to the aspect ratio
 * picked for that stream, as on screen. Without `url`: the main stream's picture. */
export function shownSize(el: Picture, url?: string): [number, number] {
  const [w, h] = sourceSize(el);
  const { videoAspect, videoUrl } = useApp.getState().settings;
  const r = videoAspect[url ?? source?.url ?? videoUrl];
  return r ? [h * r, h] : [w, h];
}

/** The source's element when it has a picture to draw. Off the Fly page the
 * main stream can be running off screen (components/ShareVideoKeeper.tsx). */
export function picture(): Picture | null {
  return drawable(source?.get() ?? null) ?? (source ? null : pictureOf(useApp.getState().settings.videoUrl));
}

/** The stream URL of the main video view, if there is one. */
export const mainSourceUrl = (): string | null => source?.url ?? null;

function drawable(el: Picture | null): Picture | null {
  if (!el) return null;
  const [w, h] = sourceSize(el);
  if (w <= 1 || h <= 1) return null;
  if (el instanceof HTMLVideoElement && el.readyState < 2) return null;
  return el;
}

// ---------------------------------------------------------------- engine

export async function pickEncoder(w: number, h: number, fps: number, kbps: number, software = false): Promise<{ config: VideoEncoderConfig; hardware: boolean } | null> {
  if (typeof VideoEncoder === "undefined") return null;
  for (const hw of software ? (["prefer-software", "no-preference"] as const) : (["prefer-hardware", "no-preference"] as const)) {
    for (const codec of encoderCodecs(w, h)) {
      const config: VideoEncoderConfig = {
        codec,
        width: w,
        height: h,
        bitrate: kbps * 1000,
        framerate: fps,
        latencyMode: "realtime",
        hardwareAcceleration: hw,
        avc: { format: "avc" },
      };
      try {
        const r = await VideoEncoder.isConfigSupported(config);
        if (r.supported) return { config, hardware: hw === "prefer-hardware" };
      } catch {
        /* try the next one */
      }
    }
  }
  return null;
}

let stopEngine: (() => void) | null = null;
let statusTimer: ReturnType<typeof setInterval> | null = null;

/** Start sending with the saved settings. */
export async function startHudOutput() {
  const rt = useHudOut.getState();
  if (rt.running || rt.starting) return;
  const p = useHudOutPrefs.getState();
  const app = useApp.getState();
  if (!p.rtsp && !p.udp && !p.record) return fail(i18n.t("hudOut.nothingOn"));
  if (p.udp && !validTarget(p.udpTarget)) return fail(i18n.t("hudOut.badTarget"));
  let tap: string | null = null;
  if (p.content === "video") {
    tap = source?.url ?? null;
    if (!tap || !canRecord(tap)) return fail(i18n.t("hudOut.videoOnlyNeedsStream"));
  }
  useHudOut.setState({ starting: true, error: null });
  const { recordFormat, recordAutoDelete, recordMaxGB } = app.settings;
  const maxMb = recordAutoDelete && recordMaxGB > 0 ? Math.round(recordMaxGB * 1024) : null;
  try {
    let stopEnc: (() => void) | null = null;
    let encoder: "hardware" | "software" | null = null;
    if (p.content !== "video") {
      const pic = picture();
      const [sw, sh] = pic ? shownSize(pic) : [0, 0];
      const { w, h } = outputSize(p.content === "hud" ? 0 : sw, sh, p.size);
      const enc = await pickEncoder(w, h, p.fps, p.kbps);
      if (!enc) return fail(i18n.t("hudOut.noEncoder"));
      encoder = enc.hardware ? "hardware" : "software";
      await invoke("hud_out_start", { opts: startOptions(p, null, recordFormat, maxMb) });
      stopEnc = runEncoder(enc.config, p, {
        push: (b) => invoke("hud_out_push", b),
        failed: stopWithError,
        skipped: () => skippedLastSecond++,
        noVideo: (noVideo) => useHudOut.getState().noVideo !== noVideo && useHudOut.setState({ noVideo }),
      });
    } else {
      await invoke("hud_out_start", { opts: startOptions(p, tap, recordFormat, maxMb) });
    }
    stopEngine = stopEnc;
    const addresses = p.rtsp && p.rtspLan ? await invoke<string[]>("hud_out_addresses").catch(() => []) : [];
    useHudOut.setState({ running: true, starting: false, since: Date.now(), content: p.content, encoder, addresses, status: null, kbps: 0, fps: 0 });
    pollStatus(tap);
  } catch (e) {
    stopEngine?.();
    stopEngine = null;
    void invoke("hud_out_stop").catch(() => {});
    const err = e as { code?: string; detail?: string } | string;
    if (typeof err === "object" && err.code === "hudOut.noStream") return fail(i18n.t("hudOut.videoOnlyNeedsStream"));
    fail(typeof err === "string" ? err : (err.detail ?? err.code ?? String(e)));
  }
}

function fail(msg: string) {
  useHudOut.setState({ starting: false, running: false, error: msg });
  useApp.getState().toast("warn", i18n.t("hudOut.failed", { error: msg }));
}

/** Stop because something went wrong, and say why (once). */
function stopWithError(msg: string) {
  if (!useHudOut.getState().running) return;
  void stopHudOutput().then(() => fail(msg));
}

/** Stop sending; a recording is saved. */
export async function stopHudOutput() {
  stopEngine?.();
  stopEngine = null;
  if (statusTimer) clearInterval(statusTimer);
  statusTimer = null;
  useHudOut.setState({ running: false, starting: false, status: null, encoder: null, content: null, kbps: 0, fps: 0, skipped: 0, noVideo: false });
  const saved = await invoke<string[]>("hud_out_stop").catch(() => [] as string[]);
  for (const s of saved) recordingSaved(s);
}

/** Whether `url` runs in this window: in a view, or off screen while another page than Fly is open. */
const hasView = (url: string) => allSources.has(url);

function pollStatus(tap: string | null) {
  let last: { at: number; bytes: number; frames: number } | null = null;
  let sourceGone = 0;
  statusTimer = setInterval(async () => {
    const st = await invoke<HudOutStatus | null>("hud_out_status").catch(() => null);
    const rt = useHudOut.getState();
    if (!rt.running) return;
    // A recording that failed stopped saving: say so instead of carrying on.
    if (st?.error) return stopWithError(st.error);
    // Video only needs the stream running (it stops when its view closes).
    // A few seconds' grace covers a swap remounting it.
    if (tap) {
      sourceGone = source || hasView(tap) ? 0 : sourceGone + 1;
      if (sourceGone >= 3) return stopWithError(i18n.t("hudOut.videoClosed"));
    }
    const now = performance.now();
    let kbps = 0;
    let fps = 0;
    if (st && last) {
      const dt = (now - last.at) / 1000;
      kbps = Math.round(((st.bytes - last.bytes) * 8) / 1000 / dt);
      fps = Math.round((st.frames - last.frames) / dt);
    }
    if (st) last = { at: now, bytes: st.bytes, frames: st.frames };
    useHudOut.setState({ status: st, kbps, fps, skipped: skippedLastSecond });
    skippedLastSecond = 0;
  }, 1000);
}

let skippedLastSecond = 0;

/** The demo's "simulated" tag, drawn where the on-screen HUD shows it. */
export function drawDemoTag(c: CanvasRenderingContext2D, w: number, h: number, text: string) {
  const s = Math.min(w / 560, h / 360);
  c.save();
  c.font = `700 ${Math.round(9.5 * s * 10) / 10}px Inter, system-ui, sans-serif`;
  const tw = c.measureText(text).width;
  const pw = tw + 12 * s;
  const ph = 14 * s;
  const x = w / 2 - pw / 2;
  const y = h * 0.78 - ph;
  c.fillStyle = "rgba(245,158,11,0.85)";
  c.beginPath();
  c.roundRect(x, y, pw, ph, 3 * s);
  c.fill();
  c.fillStyle = "#1a1200";
  c.textAlign = "center";
  c.textBaseline = "middle";
  c.fillText(text, w / 2, y + ph / 2 + 0.5);
  c.restore();
}

/** Where the composited stream goes and who hears about it. */
export interface EncoderIo {
  /** Hand one message in the binary wire form to the core. */
  push: (b: Uint8Array) => Promise<unknown>;
  /** The encoder or the core gave up; called once. */
  failed: (msg: string) => void;
  /** A frame was skipped because the encoder, the core or this window is behind. */
  skipped: () => void;
  /** Called for every frame: whether the picture is missing. */
  noVideo: (none: boolean) => void;
}

/** Longest time between keyframes. YouTube wants at most 4 s; a frame count
 * alone stretches when the computer can't keep the frame rate. */
const KEY_MS = 2000;

/** How long to leave the window alone after a frame that took `ms` to draw.
 * A few ms, as on any computer with working graphics, need no pause. Without
 * them a frame can take 100 ms or more, and then the stream gets fewer frames
 * instead of the HUD on screen. */
export const restAfter = (ms: number) => Math.max(0, ms - 8) * 4;

/** Composite and encode at the set rate. Returns a stop function. */
export function runEncoder(config: VideoEncoderConfig, p: Pick<HudOutPrefs, "content" | "fps" | "hudMode">, io: EncoderIo): () => void {
  const w = config.width;
  const h = config.height;
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d", { alpha: false })!;
  const paint = createHudPainter();
  const user = hudPrefs(useApp.getState().settings).user;
  let labels = hudLabels(i18n.t, user);
  let labelsAt = 0;
  let demoLabel = i18n.t("demo.hudTag");
  let closed = false;
  // Pushes on their way to the core: past a few, skip frames instead of queueing.
  let inFlight = 0;
  let configSent = "";
  const send = (b: Uint8Array) => {
    inFlight++;
    void io
      .push(b)
      .catch((e: { detail?: string; code?: string } | string) => {
        if (closed) return;
        closed = true;
        io.failed(typeof e === "string" ? e : (e?.detail ?? e?.code ?? String(e)));
      })
      .finally(() => inFlight--);
  };
  const encoder = new VideoEncoder({
    output: (chunk, meta) => {
      if (closed) return;
      const dc = meta?.decoderConfig;
      if (dc?.description) {
        const d = dc.description;
        const desc = ArrayBuffer.isView(d) ? new Uint8Array(d.buffer, d.byteOffset, d.byteLength) : new Uint8Array(d);
        const key = `${dc.codec}:${desc.join(",")}`;
        if (key !== configSent) {
          configSent = key;
          send(wireConfig(dc.codec, desc, dc.codedWidth ?? w, dc.codedHeight ?? h));
        }
      }
      if (!configSent) return;
      const data = new Uint8Array(chunk.byteLength);
      chunk.copyTo(data);
      send(wireFrame(chunk.type === "key", chunk.timestamp, data));
    },
    error: (e) => {
      if (closed) return;
      closed = true;
      io.failed(e.message);
    },
  });
  encoder.configure(config);
  let keyAt = -Infinity;
  let restUntil = 0;
  const tick = () => {
    if (closed || encoder.state !== "configured") return;
    const now = performance.now();
    if (encoder.encodeQueueSize > 2 || inFlight > 6 || now < restUntil) {
      io.skipped();
      return;
    }
    // Labels follow the language and the user's HUD items, checked now and then.
    if (now - labelsAt > 2000) {
      labelsAt = now;
      labels = hudLabels(i18n.t, hudPrefs(useApp.getState().settings).user);
      demoLabel = i18n.t("demo.hudTag");
    }
    ctx.fillStyle = "#000";
    ctx.fillRect(0, 0, w, h);
    const video = p.content === "videoHud" ? picture() : null;
    if (video) {
      const [sw, sh] = shownSize(video);
      const r = fitRect(sw, sh, w, h);
      ctx.drawImage(video, r.x, r.y, r.w, r.h);
    }
    const noVideo = p.content === "videoHud" && !video;
    io.noVideo(noVideo);
    // Without video (HUD only, or the stream is down) the HUD gets its sky and ground.
    paint(ctx, w, h, now, p.hudMode, !!video, labels, { clear: false });
    // A simulated vehicle is never sent out as a real one.
    if (useApp.getState().demo) drawDemoTag(ctx, w, h, demoLabel);
    try {
      const frame = new VideoFrame(canvas, { timestamp: Math.round(now * 1000) });
      try {
        // Half a frame of slack, so the timer's jitter doesn't push it a frame later.
        const keyFrame = now - keyAt >= KEY_MS - 500 / p.fps;
        if (keyFrame) keyAt = now;
        encoder.encode(frame, { keyFrame });
      } finally {
        frame.close();
      }
    } catch (e) {
      closed = true;
      io.failed(e instanceof Error ? e.message : String(e));
    }
    const done = performance.now();
    restUntil = done + restAfter(done - now);
  };
  const stopClock = workerClock(Math.round(1000 / p.fps), tick);
  return () => {
    closed = true;
    stopClock();
    if (encoder.state !== "closed") encoder.close();
  };
}
