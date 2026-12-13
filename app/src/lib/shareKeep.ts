// Share video off the Fly page: the share sends the video views on screen,
// and they live in the Fly page. Opening Setup, Params, Plan or Tools unmounts
// them, so viewers of a share link lost the picture. While a share is sending
// video and Fly is not shown, the streams Fly would show keep running here,
// decoded off screen (components/ShareVideoKeeper.tsx), so the share goes on.
import type { Settings } from "./store";
import { setHudVideoSource } from "./hudOutput";
import { isCapture } from "./capture";
import { isSynthView } from "./synthView";
import { isDemoCamera } from "./video";
import { SHARE_MAX_STREAMS } from "./shareVideo";
import { SOURCES, STATS } from "./videoSink";

/** A stream the core sends here as encoded frames (RTSP, RTP/UDP, MPEG-TS),
 *  which can be decoded with no view on screen. */
export const keepable = (url: string) => !!url && !/^https?:\/\//i.test(url) && !isDemoCamera(url) && !isCapture(url) && !isSynthView(url);

/** The streams Fly shows in this window, main first, as the share would send
 *  them: not minimized, not in their own window (popped-out windows aren't
 *  shared), at most three. Mirrors FlyView: the main video shows on the main
 *  surface (swapped there, or the map in its own window) or in the panel when
 *  that isn't minimized; a phone shows no tiles. */
export function keptStreams(
  settings: Pick<Settings, "videoUrl" | "videoAutoStart" | "videoTiles" | "minimized" | "mainView">,
  detached: string[],
  opts: { mapDetached?: boolean; phone?: boolean } = {},
  max = SHARE_MAX_STREAMS,
): string[] {
  const out: string[] = [];
  const main = settings.videoAutoStart && settings.videoUrl ? settings.videoUrl : null;
  const onMainSurface = !!opts.mapDetached || settings.mainView === "video";
  if (main && (onMainSurface || !settings.minimized.includes("mainPanel"))) out.push(main);
  if (!opts.phone) for (const t of settings.videoTiles) if (!settings.minimized.includes(t.url)) out.push(t.url);
  return [...new Set(out)].filter((u) => !detached.includes(u) && keepable(u)).slice(0, max);
}

/** Status notices that say nothing about whether the picture plays. */
const NOT_PLAYBACK = new Set([STATS, SOURCES]);

export interface KeepIo {
  /** Where the decoded picture goes (an off-screen canvas). */
  canvas: () => HTMLCanvasElement;
  /** A decoder drawing onto `canvas`; reports "video.playing" and other states. */
  sink: (canvas: HTMLCanvasElement, onStatus: (s: { code: string }) => void) => { push: (buf: ArrayBuffer) => void; close: () => void };
  /** Starts the stream in the core; resolves to its id. */
  start: (url: string, onMessage: (buf: ArrayBuffer) => void) => Promise<number>;
  stop: (id: number) => Promise<unknown>;
}

/** Run `url` off screen and offer its picture to the share like a view on
 *  screen would; returns the function that stops it. */
export function keepStream(url: string, io: KeepIo): () => void {
  let alive = true;
  let playing = false;
  const canvas = io.canvas();
  const sink = io.sink(canvas, (st) => {
    // Stats, sender lists and recording notices come while it plays: they don't change that.
    if (!alive || NOT_PLAYBACK.has(st.code) || st.code.startsWith("video.record")) return;
    playing = st.code === "video.playing";
  });
  // Only a playing picture goes out: a stalled stream's last frame isn't live.
  const get = () => (playing ? canvas : null);
  setHudVideoSource(url, get, false);
  let id: number | undefined;
  const started = io.start(url, (buf) => alive && sink.push(buf));
  started.then((n) => (id = n)).catch(() => {});
  return () => {
    alive = false;
    setHudVideoSource(url, null, false, get);
    // Stopped at once when its id is known, so Fly opening again gets the port sooner.
    void (id !== undefined ? io.stop(id) : started.then((n) => io.stop(n))).catch(() => {});
    sink.close();
  };
}
