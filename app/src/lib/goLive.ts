// Go live: the main video with the HUD (or either alone) published to
// YouTube, another RTMP(S) server or an SRT receiver. The picture is
// composited and encoded as for the HUD output (lib/hudOutput.ts) but in an
// encoder of its own; the core connects, sends, and connects again after a
// break (crates/mavcraft-video/src/live). Keys and passphrases go straight to
// the OS keychain and never into these settings.
import { create } from "zustand";
import i18n from "../i18n";
import { invoke } from "./vehicleInvoke";
import { definePrefs } from "./prefs";
import { useApp } from "./store";
import { outputSize, picture, pickEncoder, runEncoder, sourceSize, type HudOutContent } from "./hudOutput";
import { canRecord } from "./video";
import { sendMic } from "./liveMic";
import { canHaveSound, resumeAudio } from "./videoAudio";

export type LiveService = "youtube" | "rtmp" | "srt";
export const LIVE_SERVICES: readonly LiveService[] = ["youtube", "rtmp", "srt"];
export const YOUTUBE_URL = "rtmps://a.rtmps.youtube.com/live2";
export const YOUTUBE_STUDIO = "https://studio.youtube.com/";

export const useGoLivePrefs = definePrefs("goLive", {
  service: "youtube" as LiveService,
  /** Server address without the key, e.g. rtmps://host/app. */
  rtmpUrl: "",
  /** host:port of the SRT receiver. */
  srtHost: "",
  srtLatencyMs: 200,
  content: "videoHud" as HudOutContent,
  size: 720 as number,
  fps: 30 as number,
  kbps: 4000,
  hudMode: "full" as "full" | "minimal",
  /** Send the main video's own sound. Off, the stream's sound track is silent. */
  sound: true,
});
export type GoLivePrefs = Omit<ReturnType<typeof useGoLivePrefs.getState>, "set" | "reset">;

export interface LiveProblem {
  code: string;
  detail: string | null;
}

export interface LiveStatus {
  frames: number;
  width: number;
  height: number;
  state: "waiting" | "connecting" | "live" | "retrying" | "failed";
  error: LiveProblem | null;
  /** Bytes handed to the network. */
  sent: number;
  /** Frames thrown away because the connection couldn't keep up. */
  dropped: number;
  slow: boolean;
  reconnects: number;
  rttMs: number | null;
  resent: number | null;
  /** The main video's sound: `none` while none comes in. */
  sound: "on" | "none" | "unsupported";
}

interface Runtime {
  /** On, from the button until it is stopped or gives up: also while reconnecting. */
  running: boolean;
  starting: boolean;
  /** When it first went live (ms since epoch), 0 before that. */
  since: number;
  content: HudOutContent | null;
  encoder: "hardware" | "software" | null;
  status: LiveStatus | null;
  kbps: number;
  fps: number;
  skipped: number;
  /** Seconds in a row in which this computer left out a third of the frames or more. */
  choppy: number;
  noVideo: boolean;
  error: string | null;
}

const IDLE: Runtime = {
  running: false,
  starting: false,
  since: 0,
  content: null,
  encoder: null,
  status: null,
  kbps: 0,
  fps: 0,
  skipped: 0,
  choppy: 0,
  noVideo: false,
  error: null,
};
export const useGoLive = create<Runtime>()(() => IDLE);

// ---------------------------------------------------------------- pure helpers

/** What a pasted SRT address says: host and port, and the parts that have their own fields. */
export function readSrt(text: string): { host: string; streamId?: string; passphrase?: string; latencyMs?: number } {
  const s = text.trim().replace(/^srt:\/\//i, "");
  const [host, query] = s.split(/\/?\?/, 2);
  const q = new URLSearchParams(query ?? "");
  const get = (k: string) => [...q].find(([n]) => n.toLowerCase() === k)?.[1] || undefined;
  const latency = Number(get("latency"));
  return {
    host: host.replace(/\/+$/, ""),
    streamId: get("streamid"),
    passphrase: get("passphrase"),
    latencyMs: latency > 0 ? latency : undefined,
  };
}

/** Host and port, as the core needs them. */
export function validSrtHost(s: string): boolean {
  const m = /^(\[[0-9a-fA-F:]+\]|[^\s:/?]+):(\d{1,5})$/.exec(s.trim());
  return !!m && +m[2] > 0 && +m[2] < 65536;
}

/** Without a query: that is part of the key, and has no place in the settings. */
export function validRtmpUrl(s: string): boolean {
  return /^rtmps?:\/\/(\[[0-9a-fA-F:]+\]|[^\s:/?@]+)(:\d{1,5})?(\/[^\s?]*)?$/i.test(s.trim());
}

/** The key at the end of a whole RTMP address (rtmp://host/app/key); null when
 * there is none to take. An app name with a slash in it ends in one too
 * (rtmp://host/app/room/). */
export function splitRtmp(url: string): { url: string; key: string } | null {
  const m = /^(rtmps?:\/\/[^/\s]+\/[^?\s]*[^/?\s])\/([^/?\s]+(?:\?\S*)?)$/i.exec(url.trim());
  return m ? { url: m[1], key: m[2] } : null;
}

/** The keychain entries a service uses. */
export const LIVE_SECRETS = {
  youtube: ["youtube.key"],
  rtmp: ["rtmp.key"],
  srt: ["srt.streamId", "srt.passphrase"],
} as const satisfies Record<LiveService, readonly string[]>;
export type LiveSecret = (typeof LIVE_SECRETS)[LiveService][number];

/** What `live_start` gets. */
export function liveOptions(p: GoLivePrefs, tap: string | null, sound: string | null = null) {
  return {
    service: p.service,
    url: p.service === "youtube" ? YOUTUBE_URL : p.service === "rtmp" ? p.rtmpUrl.trim() : `srt://${p.srtHost.trim()}`,
    latencyMs: Math.round(p.srtLatencyMs),
    tap,
    sound,
  };
}

/** A problem in words: ours, then what the server said. */
export function problemText(e: LiveProblem): string {
  const key = `goLive.problem.${e.code}`;
  const text = i18n.exists(key) ? i18n.t(key) : e.code;
  return e.detail ? `${text} (${e.detail})` : text;
}

// ---------------------------------------------------------------- secrets

/** Saves under way: starting waits for them, because pressing Go live is what
 * takes the focus out of a field and saves it. */
const saving = new Set<Promise<unknown>>();
function whileSaving<T>(p: Promise<T>): Promise<T> {
  saving.add(p);
  void p.catch(() => {}).finally(() => saving.delete(p));
  return p;
}

export const saveLiveSecret = (id: LiveSecret, value: string) => whileSaving(invoke<"keychain" | "session">("live_secret_set", { id, value }));

/** Save the server field. Keys and passphrases in a pasted address go to the
 * keychain first, so they never reach the saved settings. True when it had any. */
export function saveServer(service: "rtmp" | "srt", text: string): Promise<boolean> {
  const p = useGoLivePrefs.getState();
  const save = async () => {
    if (service === "rtmp") {
      const whole = splitRtmp(text);
      if (whole) await saveLiveSecret("rtmp.key", whole.key);
      p.set({ rtmpUrl: whole?.url ?? text.trim() });
      return !!whole;
    }
    const s = readSrt(text);
    if (s.streamId) await saveLiveSecret("srt.streamId", s.streamId);
    if (s.passphrase) await saveLiveSecret("srt.passphrase", s.passphrase);
    p.set({ srtHost: s.host, ...(s.latencyMs ? { srtLatencyMs: Math.min(8000, Math.max(20, s.latencyMs)) } : {}) });
    return !!(s.streamId || s.passphrase);
  };
  return whileSaving(save());
}

export const hasLiveSecret = (id: LiveSecret) => invoke<"keychain" | "session" | null>("live_secret_has", { id });

// ---------------------------------------------------------------- sound

/** The stream whose sound goes out: the main video's, when it can have any. */
function soundUrl(): string | null {
  const url = useApp.getState().settings.videoUrl;
  return useGoLivePrefs.getState().sound && url && canHaveSound(url) ? url : null;
}

/** What the core was last told, and the capture device being read. */
let sounding: string | null = null;
let stopMic: (() => void) | null = null;

function soundFrom(url: string | null) {
  sounding = url;
  stopMic?.();
  stopMic = url && /^capture:/i.test(url) ? sendMic(url, (b) => invoke("live_push", b)) : null;
}

/** Follow the setting and the main video while live. */
function updateSound() {
  const url = soundUrl();
  if (!useGoLive.getState().running || url === sounding) return;
  soundFrom(url);
  const mine = session;
  void inTurn(async () => void (mine === session && (await invoke("live_sound", { url })))).catch(() => {});
}

/** Turn the live stream's sound on or off, also while live. */
export function setLiveSound(sound: boolean) {
  useGoLivePrefs.getState().set({ sound });
  if (sound) resumeAudio();
  updateSound();
}

// ---------------------------------------------------------------- engine

let stopEngine: (() => void) | null = null;
let timer: ReturnType<typeof setInterval> | null = null;
let skipped = 0;
/** Bumped by every start and stop, so a slow start can tell it was cancelled. */
let session = 0;
/** Starts and stops reach the core one at a time and in order, so a cancelled
 * start can't replace or end the one after it. */
let queue: Promise<unknown> = Promise.resolve();
const inTurn = <T>(f: () => Promise<T>): Promise<T> => {
  const p = queue.then(f);
  queue = p.catch(() => {});
  return p;
};

function fail(msg: string) {
  useGoLive.setState({ ...IDLE, error: msg });
  useApp.getState().toast("warn", i18n.t("goLive.failed", { error: msg }));
}

function commandProblem(e: unknown): string {
  const err = e as { code?: string; detail?: string | null } | string;
  if (typeof err === "string") return err;
  if (err?.code?.startsWith("goLive.")) return problemText({ code: err.code.slice(7), detail: err.detail ?? null });
  return err?.detail ?? err?.code ?? String(e);
}

export async function startGoLive() {
  const rt = useGoLive.getState();
  if (rt.running || rt.starting) return;
  const mine = ++session;
  // A capture device's sound needs the click that starts the stream.
  if (/^capture:/i.test(soundUrl() ?? "")) resumeAudio();
  useGoLive.setState({ ...IDLE, starting: true });
  try {
    while (saving.size) await Promise.allSettled([...saving]);
    const p = useGoLivePrefs.getState();
    if (p.service === "rtmp" && !validRtmpUrl(p.rtmpUrl)) return fail(i18n.t("goLive.badRtmp"));
    if (p.service === "srt" && !validSrtHost(p.srtHost)) return fail(i18n.t("goLive.badSrt"));
    if (p.service !== "srt" && !(await hasLiveSecret(`${p.service}.key`))) {
      if (mine !== session) return;
      return fail(problemText({ code: "noKey", detail: null }));
    }
    let tap: string | null = null;
    if (p.content === "video") {
      tap = useApp.getState().settings.videoUrl;
      if (!tap || !canRecord(tap)) return fail(i18n.t("hudOut.videoOnlyNeedsStream"));
    }
    if (mine !== session) return;
    let encoder: Runtime["encoder"] = null;
    const sound = soundUrl();
    const start = (opts: ReturnType<typeof liveOptions>) => inTurn(async () => void (mine === session && (await invoke("live_start", { opts }))));
    if (tap) {
      await start(liveOptions(p, tap, sound));
    } else {
      const pic = picture();
      const [sw, sh] = pic ? sourceSize(pic) : [0, 0];
      const { w, h } = outputSize(p.content === "hud" ? 0 : sw, sh, p.size);
      const enc = await pickEncoder(w, h, p.fps, p.kbps);
      if (mine !== session) return;
      if (!enc) return fail(i18n.t("hudOut.noEncoder"));
      encoder = enc.hardware ? "hardware" : "software";
      await start(liveOptions(p, null, sound));
      if (mine === session) encode(enc.config, p, mine);
    }
    // Stopped meanwhile: that stop is behind this start in the queue.
    if (mine !== session) return;
    useGoLive.setState({ running: true, starting: false, content: p.content, encoder });
    soundFrom(sound);
    updateSound();
    poll(tap);
  } catch (e) {
    if (mine !== session) return;
    end();
    fail(commandProblem(e));
  } finally {
    if (mine === session && useGoLive.getState().starting) useGoLive.setState({ starting: false });
  }
}

/** Run the encoder. One that fails (a graphics driver restarting, say) is
 * replaced, on the processor the second time; only repeated failures end the
 * stream. */
function encode(config: VideoEncoderConfig, p: GoLivePrefs, mine: number, failures: number[] = []) {
  const stop = runEncoder(config, p, {
    push: (b) => invoke("live_push", b),
    skipped: () => skipped++,
    noVideo: (noVideo) => useGoLive.getState().noVideo !== noVideo && useGoLive.setState({ noVideo }),
    failed: (msg) => {
      if (mine !== session) return;
      stop();
      const now = Date.now();
      const recent = [...failures.filter((t) => now - t < 60_000), now];
      if (recent.length > 3) return stopWithError(msg);
      const software = recent.length > 1;
      setTimeout(() => {
        if (mine !== session) return;
        void pickEncoder(config.width, config.height, p.fps, p.kbps, software).then((enc) => {
          if (mine !== session) return;
          if (!enc) return stopWithError(msg);
          useGoLive.setState({ encoder: enc.hardware ? "hardware" : "software" });
          encode(enc.config, p, mine, recent);
        });
      }, 500);
    },
  });
  stopEngine = stop;
}

function end() {
  session++;
  stopEngine?.();
  stopEngine = null;
  soundFrom(null);
  if (timer) clearInterval(timer);
  timer = null;
  void inTurn(() => invoke("live_stop")).catch(() => {});
}

function stopWithError(msg: string) {
  end();
  fail(msg);
}

export function stopGoLive() {
  end();
  useGoLive.setState(IDLE);
}

function poll(tap: string | null) {
  let last: { at: number; sent: number; frames: number } | null = null;
  /** Seconds in a row without a frame. */
  let empty = 0;
  const mine = session;
  const want = useGoLivePrefs.getState().fps;
  timer = setInterval(async () => {
    const st = await invoke<LiveStatus | null>("live_status").catch(() => null);
    const rt = useGoLive.getState();
    if (mine !== session || !rt.running || !st) return;
    if (st.state === "failed" && st.error) return stopWithError(problemText(st.error));
    // Video only follows the main video to another stream.
    if (tap) {
      const url = useApp.getState().settings.videoUrl;
      if (url !== tap && url && !canRecord(url)) return stopWithError(i18n.t("hudOut.videoOnlyNeedsStream"));
      if (url !== tap && url && (await invoke<boolean>("live_retap", { url }).catch(() => false))) tap = url;
    }
    updateSound();
    const now = performance.now();
    let { kbps, fps } = rt;
    if (last) {
      const dt = (now - last.at) / 1000;
      // Frames leave in bursts, so the rate is smoothed a little.
      const rate = ((st.sent - last.sent) * 8) / 1000 / dt;
      kbps = Math.round(kbps ? kbps * 0.6 + rate * 0.4 : rate);
      fps = Math.round((st.frames - last.frames) / dt);
    }
    empty = last && st.frames === last.frames ? empty + 1 : 0;
    last = { at: now, sent: st.sent, frames: st.frames };
    useGoLive.setState({
      status: st,
      kbps,
      fps,
      skipped,
      choppy: skipped > want / 3 ? rt.choppy + 1 : 0,
      since: rt.since || (st.state === "live" ? Date.now() : 0),
      ...(tap ? { noVideo: empty >= 3 } : {}),
    });
    skipped = 0;
  }, 1000);
}
