// The shared video: every video view on screen (up to three), each encoded to
// H.264 here (WebCodecs) and handed to the core, which seals it with the
// link's key and sends it over the share's socket. Runs only while sharing
// with Video on and someone is watching; otherwise nothing is encoded or sent.
//
// Wire form (inside the sealed frames, so the relay never sees it):
// - config: JSON { v: 2, streams: [{ name, color, codec, description, width, height } | null, …] },
//   by stream number; sent before every key frame of any stream.
// - frame: [timestamp µs i64 LE][stream u8][AVC data].
import { invoke } from "@tauri-apps/api/core";
import { fitRect, pictureOf, pickEncoder, sourceSize, videoViewUrls, wireFrame } from "./hudOutput";
import { shownStreams, sourceName } from "./video";
import { videoOwner } from "./videoOwner";
import { workerClock } from "./workerClock";

/** At most this many streams go out at once. */
export const SHARE_MAX_STREAMS = 3;

export interface StreamPlan {
  width: number;
  height: number;
  fps: number;
  kbps: number;
}

/** Size and rate per stream: one stream gets 720p; with more, each is smaller
 * so the total stays around 2 Mbit/s and within the relay's limits. */
export function streamPlan(count: number): StreamPlan {
  if (count <= 1) return { width: 1280, height: 720, fps: 20, kbps: 1000 };
  return { width: 854, height: 480, fps: 15, kbps: 650 };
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
  const json = new TextEncoder().encode(JSON.stringify({ v: 2, streams }));
  const out = new Uint8Array(1 + json.length);
  out.set(json, 1);
  return out;
}

const push = (b: Uint8Array) => invoke("share_video_push", b);

interface Run {
  url: string;
  stop: () => void;
  key: () => void;
}

let runs: Run[] = [];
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
  if (urls.length === runs.length && urls.every((u, i) => runs[i].url === u)) return;
  stopAll();
  if (!urls.length) return;
  starting = true;
  try {
    const plan = streamPlan(urls.length);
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

function start(url: string, stream: number, config: VideoEncoderConfig, fps: number, ended: () => void): Run {
  const { width: w, height: h } = config;
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d", { alpha: false })!;
  let closed = false;
  let forceKey = false;
  const encoder = new VideoEncoder({
    output: (chunk, meta) => {
      if (closed) return;
      const dc = meta?.decoderConfig;
      if (dc?.description) {
        const d = dc.description;
        const desc = ArrayBuffer.isView(d) ? new Uint8Array(d.buffer, d.byteOffset, d.byteLength) : new Uint8Array(d);
        const owner = videoOwner(url);
        configs[stream] = {
          name: sourceName(url).text,
          color: owner?.color ?? null,
          codec: dc.codec,
          description: Array.from(desc),
          width: dc.codedWidth ?? w,
          height: dc.codedHeight ?? h,
        };
      }
      if (!configs[stream]) return;
      if (chunk.type === "key") send(wireConfigs(configs));
      const data = new Uint8Array(1 + chunk.byteLength);
      data[0] = stream;
      chunk.copyTo(data.subarray(1));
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
