// The shared video: every video view on screen (up to three), each encoded to
// H.264 here (WebCodecs) and handed to the core, which seals it with the
// link's key and sends it over the share's socket. Runs only while sharing
// with Video on and someone is watching; otherwise nothing is encoded or sent.
//
// Wire form (inside the sealed frames, so the relay never sees it):
// - config: JSON { v: 3, streams: [{ name, color, vehicle, codec, description, width, height } | null, …] },
//   by stream number; sent before every key frame of any stream.
// - frame: [timestamp µs i64 LE][stream u8][frame number u16 LE, per stream][AVC data].
import { invoke } from "@tauri-apps/api/core";
import { fitRect, pictureOf, pickEncoder, sourceSize, videoViewUrls, wireFrame } from "./hudOutput";
import { shownStreams, sourceName } from "./video";
import { videoOwner } from "./videoOwner";
import { workerClock } from "./workerClock";

/** At most this many streams go out at once. */
export const SHARE_MAX_STREAMS = 3;

/** Picked in the Share drawer. */
export type ShareQuality = "auto" | "low" | "medium" | "high";
export const SHARE_QUALITIES: ShareQuality[] = ["auto", "low", "medium", "high"];

/** Quality steps, best first; Auto moves between `medium` (1) and `minimal` (3). */
const LEVELS = {
  one: [
    { width: 1920, height: 1080, fps: 25, kbps: 2500 },
    { width: 1280, height: 720, fps: 20, kbps: 1000 },
    { width: 854, height: 480, fps: 15, kbps: 500 },
    { width: 640, height: 360, fps: 10, kbps: 250 },
  ],
  many: [
    { width: 1280, height: 720, fps: 20, kbps: 1100 },
    { width: 854, height: 480, fps: 15, kbps: 650 },
    { width: 640, height: 360, fps: 12, kbps: 300 },
    { width: 426, height: 240, fps: 10, kbps: 150 },
  ],
};
export const AUTO_BEST = 1;
export const AUTO_WORST = 3;

/** The step a quality starts at. */
export function qualityLevel(q: ShareQuality): number {
  return q === "high" ? 0 : q === "low" ? 2 : 1;
}

export interface StreamPlan {
  width: number;
  height: number;
  fps: number;
  kbps: number;
}

/** Size and rate per stream at a quality step: with more streams each is
 * smaller, so the total stays within the relay's limits (~4 Mbit/s). */
export function streamPlan(count: number, level = 1): StreamPlan {
  const steps = count <= 1 ? LEVELS.one : LEVELS.many;
  return steps[Math.max(0, Math.min(steps.length - 1, level))];
}

/** Auto: one step down when the upload fell behind since the last check
 * (video dropped, or a long queue), one step up after `upAfter` good checks. */
export function autoStep(level: number, behind: boolean, goodChecks: number, upAfter = 15): { level: number; good: number } {
  if (behind) return { level: Math.min(AUTO_WORST, level + 1), good: 0 };
  const good = goodChecks + 1;
  if (good >= upAfter && level > AUTO_BEST) return { level: level - 1, good: 0 };
  return { level, good };
}

/** Whether the encoders should run now. */
export function wantVideo(sharing: boolean, videoOn: boolean, viewers: number): boolean {
  return sharing && videoOn && viewers > 0;
}

/** Which streams to share: the ones on screen, main first, at most three. */
export function pickStreams(shown: string[], onScreen: string[], max = SHARE_MAX_STREAMS): string[] {
  const set = new Set(onScreen);
  const out: string[] = [];
  for (const u of [...shown, ...onScreen]) if (set.has(u) && !out.includes(u)) out.push(u);
  return out.slice(0, max);
}

/** The config message for the core: [0, JSON…]. */
export function wireConfigs(streams: (object | null)[]): Uint8Array {
  const json = new TextEncoder().encode(JSON.stringify({ v: 3, streams }));
  const out = new Uint8Array(1 + json.length);
  out.set(json, 1);
  return out;
}

/** A frame's bytes after the timestamp: [stream][frame number u16 LE][AVC].
 * A gap in a stream's numbers tells the viewer a frame was dropped on the way,
 * so it waits for that camera's next key frame instead of showing garbage. */
export function framePayload(stream: number, seq: number, length: number, fill: (avc: Uint8Array) => void): Uint8Array {
  const data = new Uint8Array(3 + length);
  data[0] = stream;
  data[1] = seq & 0xff;
  data[2] = (seq >> 8) & 0xff;
  fill(data.subarray(3));
  return data;
}

const push = (b: Uint8Array) => invoke("share_video_push", b);

interface Run {
  url: string;
  stop: () => void;
  key: () => void;
}

let runs: Run[] = [];
let runLevel = -1;
let level = 1;

/** The quality step to send at (Auto changes it as the upload copes). */
export function setShareVideoLevel(l: number) {
  level = l;
}
export function shareVideoLevel(): number {
  return level;
}
let wanted = false;
let starting = false;
let inFlight = 0;
/** Decoder setup per stream number; all of it goes out before each key frame. */
let configs: (object | null)[] = [];

const send = (b: Uint8Array) => {
  inFlight++;
  void push(b)
    .catch(() => {})
    .finally(() => inFlight--);
};

function stopAll() {
  for (const r of runs) r.stop();
  runs = [];
  configs = [];
}

/** Start, stop or change the encoders to match `want` and the streams on screen. Safe to call often. */
export async function syncShareVideo(want: boolean) {
  wanted = want;
  if (!want) return stopAll();
  if (starting) return;
  const urls = pickStreams(shownStreams(), videoViewUrls());
  if (runLevel === level && urls.length === runs.length && urls.every((u, i) => runs[i].url === u)) return;
  stopAll();
  if (!urls.length) return;
  starting = true;
  try {
    runLevel = level;
    const plan = streamPlan(urls.length, level);
    const enc = await pickEncoder(plan.width, plan.height, plan.fps, plan.kbps);
    // Video may have been turned off, or the last viewer left, meanwhile.
    if (!enc || !wanted || runs.length) return;
    configs = urls.map(() => null);
    runs = urls.map((url, i) => {
      const run: Run = start(url, i, enc.config, plan.fps, () => {
        // An encoder failed: drop it; the next sync starts everything again.
        runs = runs.filter((r) => r !== run);
      });
      return run;
    });
  } finally {
    starting = false;
  }
}

/** A new viewer joined: send key frames now instead of at the next interval. */
export function shareVideoKeyFrame() {
  for (const r of runs) r.key();
}

/** How viewers see a stream: its MavCraft name (never a raw URL, which can
 * hold passwords or tokens), its vehicle's colour and system id. */
export function describe(url: string, stream: number): { name: string; color: string | null; sysid: number | null } {
  const { text, named } = sourceName(url);
  const owner = videoOwner(url);
  return {
    name: named ? text : `Camera ${stream + 1}`,
    color: owner?.color ?? null,
    // The core turns this into the share's own vehicle number.
    sysid: owner?.sysid ?? null,
  };
}

function start(url: string, stream: number, config: VideoEncoderConfig, fps: number, ended: () => void): Run {
  const { width: w, height: h } = config;
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d", { alpha: false })!;
  let closed = false;
  let forceKey = false;
  let decoder: { codec: string; description: number[]; width: number; height: number } | null = null;
  let seq = 0;
  const encoder = new VideoEncoder({
    output: (chunk, meta) => {
      if (closed) return;
      const dc = meta?.decoderConfig;
      if (dc?.description) {
        const d = dc.description;
        const desc = ArrayBuffer.isView(d) ? new Uint8Array(d.buffer, d.byteOffset, d.byteLength) : new Uint8Array(d);
        decoder = { codec: dc.codec, description: Array.from(desc), width: dc.codedWidth ?? w, height: dc.codedHeight ?? h };
      }
      if (!decoder) return;
      if (chunk.type === "key") {
        // Name and vehicle are looked up again at each key frame, so renames follow.
        configs[stream] = { ...describe(url, stream), ...decoder };
        send(wireConfigs(configs));
      }
      const data = framePayload(stream, seq, chunk.byteLength, (out) => chunk.copyTo(out));
      seq = (seq + 1) & 0xffff;
      send(wireFrame(chunk.type === "key", chunk.timestamp, data));
    },
    error: () => fail(),
  });
  encoder.configure(config);
  const gop = fps * 2;
  let n = 0;
  let hadPicture = false;
  const tick = () => {
    if (closed || encoder.state !== "configured") return;
    if (encoder.encodeQueueSize > 2 || inFlight > 6 * runs.length) return;
    const pic = pictureOf(url);
    // No picture: send nothing; the viewer says it's waiting. Start again on a key frame.
    if (!pic) {
      hadPicture = false;
      return;
    }
    const [sw, sh] = sourceSize(pic);
    const r = fitRect(sw, sh, w, h);
    ctx.fillStyle = "#000";
    ctx.fillRect(0, 0, w, h);
    ctx.drawImage(pic, r.x, r.y, r.w, r.h);
    const key = !hadPicture || forceKey || n % gop === 0;
    hadPicture = true;
    forceKey = false;
    try {
      const frame = new VideoFrame(canvas, { timestamp: Math.round(performance.now() * 1000) });
      try {
        encoder.encode(frame, { keyFrame: key });
      } finally {
        frame.close();
      }
    } catch {
      fail();
      return;
    }
    n = key ? 1 : n + 1;
  };
  const stopClock = workerClock(Math.round(1000 / fps), tick);
  const release = () => {
    if (closed) return;
    closed = true;
    stopClock();
    if (encoder.state !== "closed") encoder.close();
  };
  function fail() {
    release();
    ended();
  }
  return { url, stop: release, key: () => (forceKey = true) };
}
