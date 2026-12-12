// The shared video: the main video view's picture, encoded to H.264 here
// (WebCodecs) and handed to the core, which seals it with the link's key and
// sends it over the share's socket. Runs only while sharing with Video on and
// someone is watching; otherwise nothing is encoded or sent.
import { invoke } from "@tauri-apps/api/core";
import {
  fitRect,
  picture,
  pickEncoder,
  sourceSize,
  wireConfig,
  wireFrame,
} from "./hudOutput";
import { workerClock } from "./workerClock";

export const SHARE_VIDEO = {
  width: 1280,
  height: 720,
  fps: 20,
  kbps: 1000,
} as const;

/** Whether the encoder should run now. */
export function wantVideo(
  sharing: boolean,
  videoOn: boolean,
  viewers: number,
): boolean {
  return sharing && videoOn && viewers > 0;
}

const push = (b: Uint8Array) => invoke("share_video_push", b);

let stop: (() => void) | null = null;
let starting = false;
let wanted = false;
let forceKey = false;

/** Start or stop the encoder to match `want`. Safe to call often. */
export async function syncShareVideo(want: boolean) {
  wanted = want;
  if (!want) {
    stop?.();
    stop = null;
    return;
  }
  if (stop || starting) return;
  starting = true;
  try {
    const { width, height, fps, kbps } = SHARE_VIDEO;
    const enc = await pickEncoder(width, height, fps, kbps);
    // Video may have been turned off, or the last viewer left, meanwhile.
    if (enc && wanted && !stop) {
      const own = run(enc.config, () => {
        if (stop === own) stop = null;
      });
      stop = own;
    }
  } finally {
    starting = false;
  }
}

/** A new viewer joined: send a key frame now instead of at the next interval. */
export function shareVideoKeyFrame() {
  forceKey = true;
}

/** Encode at the set rate until the returned function is called, or an error
 * ends the run (then everything is released and `ended` is called). */
function run(config: VideoEncoderConfig, ended: () => void): () => void {
  const { width: w, height: h } = config;
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d", { alpha: false })!;
  let closed = false;
  let inFlight = 0;
  // The decoder setup goes out before every key frame: cheap, and a viewer
  // (or a core that dropped an earlier copy) can always start decoding.
  let config_: Uint8Array | null = null;
  const send = (b: Uint8Array) => {
    inFlight++;
    void push(b)
      .catch(() => {})
      .finally(() => inFlight--);
  };
  const encoder = new VideoEncoder({
    output: (chunk, meta) => {
      if (closed) return;
      const dc = meta?.decoderConfig;
      if (dc?.description) {
        const d = dc.description;
        const desc = ArrayBuffer.isView(d)
          ? new Uint8Array(d.buffer, d.byteOffset, d.byteLength)
          : new Uint8Array(d);
        config_ = wireConfig(
          dc.codec,
          desc,
          dc.codedWidth ?? w,
          dc.codedHeight ?? h,
        );
      }
      if (!config_) return;
      if (chunk.type === "key") send(config_);
      const data = new Uint8Array(chunk.byteLength);
      chunk.copyTo(data);
      send(wireFrame(chunk.type === "key", chunk.timestamp, data));
    },
    // Start over on the next sync with a fresh encoder.
    error: () => fail(),
  });
  encoder.configure(config);
  const gop = SHARE_VIDEO.fps * 2;
  let n = 0;
  let hadPicture = false;
  const tick = () => {
    if (closed || encoder.state !== "configured") return;
    if (encoder.encodeQueueSize > 2 || inFlight > 6) return;
    const pic = picture();
    // No stream: send nothing; the viewer says it's waiting. Start again on a key frame.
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
      const frame = new VideoFrame(canvas, {
        timestamp: Math.round(performance.now() * 1000),
      });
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
  const stopClock = workerClock(Math.round(1000 / SHARE_VIDEO.fps), tick);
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
  return release;
}
