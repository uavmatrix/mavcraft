// Video source handling shared by the drawer, the right-click menu and startup
// auto-detection.
import { endHiddenHint, startHiddenHint } from "./hiddenHint";
import i18n from "../i18n";
import { windowTitle } from "./windowTitle";
import { core, type VideoSource } from "./core";
import { useApp, type AppStore, type Settings } from "./store";
import { VERTICAL, placementBounds, settle } from "./placement";
import { mainOnly } from "./popout";
import { isStaleLinkVideo, linkCameraKey, linkCameraLabel, linkCamOf, linkCamPending, linkCamUrl } from "./uavlink";
import { videoTitle } from "./videoOwner";
import { captureUrl, isCapture, listCaptureDevices, parseCapture } from "./capture";
import { isSynthView, SYNTH_VIEW } from "./synthView";
import { forgetHudWindow, noteHudWindow } from "./hudGuard";

/** Set once the user stops video, so auto-detect doesn't start it again this session. */
let userStopped = false;
let timer: ReturnType<typeof setTimeout> | null = null;

export function showVideo(url: string) {
  const s = useApp.getState();
  const recent = [url, ...s.settings.recentVideo.filter((u) => u !== url)].slice(0, 6);
  userStopped = false;
  s.setSettings({ videoUrl: url, videoAutoStart: true, recentVideo: recent });
}

/**
 * Show `url` in the HUD's panel, on a person's request. While no video plays, that panel
 * shows the HUD alone, whatever "HUD over video" says, so an "Off" set long ago
 * stays invisible. Starting video there would then move the HUD to a second
 * panel. The person asked for video in the HUD they are looking at, so the HUD
 * goes over it. A HUD in its own window stays there. A minimized panel comes
 * back, so the video is on screen and not a chip in the rail. Runs in the main
 * window, which alone knows whether the HUD is out in its own window.
 * False when the stream didn't fit.
 */
function showVideoUnderHudHere(url: string): boolean {
  const s = useApp.getState();
  const wasOff = !(s.settings.videoAutoStart && !!s.settings.videoUrl);
  if (!makeMain(url)) return false;
  if (wasOff && s.settings.hudOverVideo === "off" && !hudWindowShown(s)) s.setSettings({ hudOverVideo: "full" });
  // Swapped, the panel holds the map and the video is the big view: a hidden map stays hidden.
  if (s.settings.mainView !== "video" && s.settings.minimized.includes("mainPanel")) setMinimized("mainPanel", false);
  return true;
}

export const showVideoUnderHud = mainOnly("showVideoUnderHud", showVideoUnderHudHere);

export function stopVideo() {
  userStopped = true;
  useApp.getState().setSettings({ videoAutoStart: false });
}

/** Probe for sources. With `autoStart`, show the first one if no video is on. */
export async function detectVideo(autoStart: boolean): Promise<VideoSource[]> {
  const s = useApp.getState();
  if (s.videoDetecting) return s.videoSources;
  s.set({ videoDetecting: true });
  try {
    const on = s.settings.videoAutoStart && !isSynthView(s.settings.videoUrl) ? s.settings.videoUrl : undefined;
    const [net, cams] = await Promise.all([core.videoDetect(on), captureSources(false)]);
    // Now, not when the devices were listed: the format may have changed while the network was probed.
    const found = [...net, ...cams.map(captureAsShown)];
    const st = useApp.getState();
    st.set({ videoSources: withPlaying(found, st) });
    // Only video from the vehicle starts by itself: never a laptop's webcam.
    // Not a direct link camera that is to go back where it was (or whose link isn't known here yet).
    // Nor one already on screen (a card) or in its own window.
    const first = net.find((v) => !waitsForLink(v) && !shownStreams().includes(v.url) && !st.detached.includes(v.url));
    if (autoStart && first && !st.settings.videoAutoStart && !userStopped && st.settings.videoAuto && roomForStream(first.url)) {
      showVideo(first.url);
      st.toast("ok", i18n.t("video.autoFound", { url: first.url }));
    }
    if (st.settings.videoAuto) showNewCameras(net);
    return found;
  } catch {
    return [];
  } finally {
    useApp.getState().set({ videoDetecting: false });
  }
}

/**
 * A direct link camera that goes back where it was before its link closed
 * (lib/uavlink.ts tidyLinkVideo), or whose link this window hasn't heard about
 * yet: it waits for the next look rather than start or show on its own.
 */
function waitsForLink(v: VideoSource): boolean {
  const pending = linkCamPending(v.url);
  return pending === true || (pending === null && v.kind === "uavcast");
}

/** UDP ports the core listens on for video without a URL (`UDP_PORTS` in mavcraft-video's detect.rs). */
const DETECT_UDP_PORTS = [5600, 5601, 5602];

/**
 * The sources just found, plus the ones that play now. A UDP port can't be
 * probed while a stream here holds it, so a camera on screen (in the Fly
 * panel, a card or its own window) would drop out of the list as soon as it
 * played, taking its place chips and Stop with it. A camera found earlier
 * keeps its row and place in the list; a stream on one of the probed ports
 * (restored after a restart, say) gets one too.
 */
function withPlaying(found: VideoSource[], s: AppStore): VideoSource[] {
  const playing = (url: string) => videoPlaces(url, s).length > 0;
  const out: VideoSource[] = [];
  for (const v of s.videoSources) {
    const now = found.find((f) => f.url === v.url);
    if (now) out.push(now);
    else if (v.kind !== "capture" && playing(v.url)) out.push(v);
  }
  for (const f of found) if (!out.some((o) => o.url === f.url)) out.push(f);
  for (const url of [...shownStreams(), ...s.detached]) {
    if (out.some((o) => o.url === url)) continue;
    const m = /^udp:\/\/0\.0\.0\.0:(\d+)$/.exec(url);
    if (m && DETECT_UDP_PORTS.includes(Number(m[1]))) out.push({ url, kind: "udp", from: null });
  }
  return out;
}

/**
 * A capture device in the format it shows in now. The device is found
 * without one: its row would say that it doesn't play, and Show would open it
 * a second time.
 */
function captureAsShown(v: VideoSource): VideoSource {
  const { settings, detached } = useApp.getState();
  const id = parseCapture(v.url)?.id;
  // The main stream also while it is stopped: Show then keeps its format.
  const url = id && [...shownStreams(), ...detached, settings.videoUrl].find((u) => parseCapture(u)?.id === id);
  return url ? { ...v, url } : v;
}

/** Capture devices as sources. `ask`: may ask for camera access (a user's click). */
async function captureSources(ask: boolean): Promise<VideoSource[]> {
  try {
    const devs = await listCaptureDevices(ask);
    return devs.map((d) => ({ url: captureUrl(d), kind: "capture" as const, from: null }));
  } catch (e) {
    if (ask) throw e;
    return [];
  }
}

/** List USB capture devices (asking for camera access if needed) and add them to the sources. */
export async function findCaptureDevices(): Promise<number> {
  const s = useApp.getState();
  try {
    const cams = await captureSources(true);
    const st = useApp.getState();
    const keep = st.videoSources.filter((v) => v.kind !== "capture");
    st.set({ videoSources: [...keep, ...cams.map(captureAsShown)] });
    if (!cams.length) s.toast("info", i18n.t("video.capture.none"));
    return cams.length;
  } catch (e) {
    const name = (e as { name?: string })?.name;
    s.toast("warn", i18n.t(name === "NotAllowedError" ? "video.capture.denied" : "video.capture.none"));
    return 0;
  }
}

/**
 * Look for video a few times after connecting (companions often start
 * streaming later than the autopilot), until something plays.
 */
export function scheduleVideoDetect() {
  if (timer) clearTimeout(timer);
  const delays = [0, 4000, 10000, 20000, 40000];
  const step = (k: number) => {
    timer = null;
    const s = useApp.getState();
    // Keep looking after the first stream plays, so a second camera is offered too.
    if (!s.settings.videoAuto || userStopped || k >= delays.length) return;
    void detectVideo(true).then(() => {
      timer = setTimeout(() => step(k + 1), delays[k + 1] ?? 0);
    });
  };
  timer = setTimeout(() => step(0), delays[0]);
}

// ------------------------------------------------------------ several streams

/** Default for the most streams at once in the main window (setting `videoMaxStreams`). Pop-out windows have no limit. */
export const DEFAULT_MAX_STREAMS = 6;
/** The highest the setting goes: each stream is its own decoder. */
export const STREAMS_CEILING = 12;

/** Most streams at once in the main window: the setting, kept within 1..STREAMS_CEILING. */
export function maxStreams(settings: Pick<Settings, "videoMaxStreams"> = useApp.getState().settings): number {
  const n = Math.round(Number(settings.videoMaxStreams));
  return Number.isFinite(n) ? Math.min(STREAMS_CEILING, Math.max(1, n)) : DEFAULT_MAX_STREAMS;
}

/** Every stream URL on screen in this window: the main one, then the tiles. */
export function shownStreams(): string[] {
  const s = useApp.getState().settings;
  return [...(s.videoAutoStart && s.videoUrl ? [s.videoUrl] : []), ...s.videoTiles.map((v) => v.url)];
}

/**
 * The limit to give the core with each stream start. The core stops the main
 * window's oldest streams while more than that run there, so a limit lowered
 * below what is on screen froze cards that were already playing, at the next
 * swap or new card. Streams already on screen keep playing; the lower limit
 * applies to new ones (`roomForStream` refuses them until enough are closed).
 */
export function coreStreamLimit(): number {
  return Math.max(maxStreams(), shownStreams().length);
}

/**
 * Whether `url` fits in this window beside its other streams. A tile popped out
 * to its own window keeps its place here (it comes back to it), so it still
 * counts; streams opened straight into windows of their own don't: pop-out
 * windows have no limit.
 */
export function roomForStream(url: string): boolean {
  return shownStreams().filter((u) => u !== url).length < maxStreams();
}

/**
 * Show `url` as another stream tile, beside the main one. False when it didn't fit.
 * With nothing on screen it becomes the main stream instead, unless `card` asks for a card.
 */
export function addVideoTile(url: string, card = false): boolean {
  const s = useApp.getState();
  const shown = shownStreams();
  if (shown.includes(url)) return (s.toast("info", i18n.t("video.alreadyShown")), true);
  if (!roomForStream(url)) return (s.toast("warn", i18n.t("video.maxStreams", { n: maxStreams() })), false);
  if (!shown.length && !card) return (showVideo(url), true);
  const recent = [url, ...s.settings.recentVideo.filter((u) => u !== url)].slice(0, 6);
  // Stack new tiles down the left side of the Fly view: the first free spot
  // under the HUD panel, or beside it once that column is full.
  const n = s.settings.videoTiles.length;
  const w = 360;
  const spot = placementBounds()
    ? settle(`tile:${url}`, { x: 10, y: 10, w, h: (w * 9) / 16 + 24 }, VERTICAL)
    : { x: 12, y: 12 + n * (Math.round((w * 9) / 16) + 40) };
  s.setSettings({ videoTiles: [...s.settings.videoTiles, { url, x: Math.round(spot.x), y: Math.round(spot.y), w }], recentVideo: recent });
  return true;
}

export function removeVideoTile(url: string) {
  const s = useApp.getState();
  s.setSettings({ videoTiles: s.settings.videoTiles.filter((v) => v.url !== url), minimized: s.settings.minimized.filter((m) => m !== url) });
}

/** Minimize a view to a chip by the left rail, or restore it. */
export function setMinimized(id: string, on: boolean) {
  const s = useApp.getState();
  const rest = s.settings.minimized.filter((m) => m !== id);
  // Before the view goes: the slide to the navigation starts from where it is.
  if (on && rest.length === s.settings.minimized.length) startHiddenHint(id);
  else if (!on) endHiddenHint(id);
  s.setSettings({ minimized: on ? [...rest, id] : rest });
}

/** Stop a stream wherever it shows: a tile goes away, the main stream stops. */
export function closeStream(url: string) {
  const s = useApp.getState();
  if (s.settings.videoTiles.some((v) => v.url === url)) removeVideoTile(url);
  else if (s.settings.videoUrl === url) stopVideo();
}

// ------------------------------------------------------------ recording

/** Core stream id for each URL playing in this window. */
const streamIds = new Map<string, number>();
/** Streams that were recording when they ended, in case they start over at once. */
const resume = new Map<string, number>();

export const canRecord = (url: string) => !/^https?:\/\//i.test(url) && !isDemoCamera(url) && !isCapture(url) && !isSynthView(url);
/** The demo's main camera, shown while the demo runs and no other video is on. */
export const DEMO_CAMERA = "demo:camera";
/** The demo's second camera, a tile beside the main one, to show that several streams can run at once. */
export const DEMO_CAMERA_2 = "demo:camera-2";
export const isDemoCamera = (url: string) => url.startsWith("demo:");
export const streamId = (url: string) => streamIds.get(url);

export function streamStarted(url: string, id: number) {
  streamIds.set(url, id);
  // A stream that started over: carry on recording into a new file.
  const at = resume.get(url);
  resume.delete(url);
  if (at && performance.now() - at < 3000) void setRecording(url, true);
}

/**
 * Stream `url` ends (lib/streamKeep.ts). Call synchronously from its view's cleanup,
 * so one that starts over at once sees that it should resume recording.
 */
export function streamEnding(url: string, id: number | undefined) {
  if (id !== undefined && streamIds.get(url) === id) streamIds.delete(url);
  const s = useApp.getState();
  if (s.recording[url]) {
    resume.set(url, performance.now());
    const { [url]: _, ...rest } = s.recording;
    s.set({ recording: rest });
  }
}

/** The core finished a recording when its stream stopped. */
export function recordingSaved(path: string | null) {
  if (path) useApp.getState().toast("ok", i18n.t("video.saved", { path }));
}

export async function setRecording(url: string, on: boolean) {
  const s = useApp.getState();
  const id = streamIds.get(url);
  if (!canRecord(url)) return s.toast("warn", i18n.t("video.recordUnsupported"));
  if (id === undefined) return s.toast("warn", i18n.t("video.recordNotPlaying"));
  try {
    const { recordFormat, recordAutoDelete, recordMaxGB } = s.settings;
    const maxMb = recordAutoDelete && recordMaxGB > 0 ? Math.round(recordMaxGB * 1024) : null;
    const path = await core.videoRecord(id, on, recordFormat, maxMb);
    const st = useApp.getState();
    if (on && path) {
      st.set({ recording: { ...st.recording, [url]: { since: Date.now(), path } }, recordFailed: false });
    } else {
      const { [url]: _, ...rest } = st.recording;
      st.set({ recording: rest });
      if (path) st.toast("ok", i18n.t("video.saved", { path }));
    }
  } catch (e) {
    const detail = (e as { detail?: string })?.detail ?? String(e);
    s.toast("error", `${i18n.t("video.recordFailed")}: ${detail}`);
  }
}

/** The core stopped a recording on its own (e.g. a codec it can't write). */
export function recordingFailed(url: string, detail?: string | null) {
  const s = useApp.getState();
  const { [url]: _, ...rest } = s.recording;
  s.set({ recording: rest, recordFailed: true });
  s.toast("error", `${i18n.t("video.recordFailed")}${detail ? `: ${detail}` : ""}`);
}

/** Common display aspect ratios (width / height). */
export const ASPECTS = [
  { id: "16:9", r: 16 / 9 },
  { id: "4:3", r: 4 / 3 },
  { id: "21:9", r: 21 / 9 },
];

/** Set stream `url`'s aspect ratio, or null to use the stream's own. */
/** Show or hide the live stats overlay on one stream. */
export function setVideoStats(url: string, on: boolean) {
  const s = useApp.getState();
  const rest = s.settings.videoStats.filter((u) => u !== url);
  s.setSettings({ videoStats: on ? [...rest, url] : rest });
}

/** Turn one stream's sound on or off (remembered per stream). */
export function setVideoAudio(url: string, on: boolean) {
  const s = useApp.getState();
  const rest = s.settings.videoAudio.filter((u) => u !== url);
  s.setSettings({ videoAudio: on ? [...rest, url] : rest });
}

export function setAspect(url: string, r: number | null) {
  const s = useApp.getState();
  const { [url]: _, ...rest } = s.settings.videoAspect;
  s.setSettings({ videoAspect: r ? { ...rest, [url]: r } : rest });
}

/** Show `source` on stream `url` when several senders push to its port,
 *  remembered for next time; null shows whichever sends first. */
export function setVideoSource(url: string, source: string | null) {
  const s = useApp.getState();
  const { [url]: _, ...rest } = s.settings.videoSource;
  s.setSettings({ videoSource: source ? { ...rest, [url]: source } : rest });
}

// ------------------------------------------------------------ one sender per view

/** A stream that shows only `sender` of the senders pushing to `url`'s UDP
 *  port: `udp://0.0.0.0:5600?from=192.168.1.20`. The port's other views
 *  leave that sender out, so each vehicle can have a view of its own. */
export function senderUrl(url: string, sender: string): string {
  const base = url.replace(/[?#].*$/, "");
  return `${base}?from=${sender}`;
}

/** The sender and port of a stream made by `senderUrl`, or null. */
export function senderOf(url: string): { sender: string; port: number } | null {
  const m = /^(?:udp|rtp):\/\/[^/?#]*?:(\d+)\/?\?(?:.*&)?from=([^&#]+)/i.exec(url);
  return m ? { sender: decodeURIComponent(m[2]), port: Number(m[1]) } : null;
}

/** Show `sender` from `url`'s port in its own window. When the view of
 *  `url` shows that sender now, it moves on to another one straight away. */
export function openSenderWindow(url: string, sender: string) {
  const s = useApp.getState();
  const senders = s.videoSenders[url];
  if (senders && senders.shown === sender) {
    const next = senders.sources.find((v) => v !== sender);
    if (next) setVideoSource(url, next);
  } else if (s.settings.videoSource[url] === sender) {
    setVideoSource(url, null);
  }
  void detachVideo(senderUrl(url, sender));
}

/** Every sender on `url`'s port, each in its own window but the one `url` shows. */
export function openOtherSenderWindows(url: string) {
  const senders = useApp.getState().videoSenders[url];
  if (!senders) return;
  for (const v of senders.sources) if (v !== senders.shown) openSenderWindow(url, v);
}

export const toggleRecording = (url: string) => setRecording(url, !useApp.getState().recording[url]);

/** Start or stop recording `url` in the main window (from a pop-out that doesn't play it). */
export const setRecordingInMain = mainOnly("setRecording", setRecording);

/** Record / stop `url` from any window: here if this window plays it, else where it plays. */
export function toggleRecordingAnywhere(url: string) {
  const s = useApp.getState();
  if (streamIds.has(url) || s.recording[url]) return toggleRecording(url);
  return setRecordingInMain(url, !s.recordingElsewhere[url]);
}

// ------------------------------------------------------------ own window

/** A stream window's label: the same for the same stream, so its size and
 *  place on screen are remembered between runs. Labels allow only a few
 *  characters, so the URL is written in hex. A direct link camera, whose local
 *  port changes on every run, goes by its drone and number instead. */
export function videoWindowLabel(url: string): string {
  const cam = linkCamOf(url);
  if (cam && /^[0-9a-z]+$/.test(cam.id)) return `video-cam-${cam.id}-${cam.n}`;
  let hex = "";
  for (const b of new TextEncoder().encode(url)) hex += b.toString(16).padStart(2, "0");
  return `video-${hex}`;
}

/** The stream a window label made by `videoWindowLabel` shows, or null. */
export function videoWindowUrl(label: string): string | null {
  const cam = /^video-cam-([0-9a-z]+)-(\d+)$/.exec(label);
  if (cam) return linkCamUrl(cam[1], Number(cam[2]));
  const m = /^video-((?:[0-9a-f]{2})+)$/.exec(label);
  if (!m) return null;
  const bytes = new Uint8Array(m[1].length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(m[1].slice(i * 2, i * 2 + 2), 16);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

/** Whether `url`'s own window shows the HUD over it: its own choice, else the last one made. */
export function videoWindowHasHud(url: string, st: Pick<Settings, "videoWindowHud" | "videoWindowHudFor"> = useApp.getState().settings): boolean {
  return st.videoWindowHudFor?.[url] ?? st.videoWindowHud;
}

/** Streams that keep their own HUD choice; older ones are forgotten. */
const HUD_FOR_MAX = 20;

/** Show or hide the HUD in `url`'s own window. By hand (`asDefault`) it is also the start for windows with no choice of their own. */
export function setVideoWindowHud(url: string, on: boolean, asDefault = true) {
  const st = useApp.getState();
  const rest = Object.entries(st.settings.videoWindowHudFor ?? {}).filter(([u]) => u !== url);
  const kept = Object.fromEntries([...rest.slice(-(HUD_FOR_MAX - 1)), [url, on]]);
  st.setSettings(asDefault ? { videoWindowHud: on, videoWindowHudFor: kept } : { videoWindowHudFor: kept });
}

/**
 * The Fly view's main panel in its own window: the video with the HUD over it.
 * While that window shows the HUD, the panel (and the separate HUD panel) leave
 * the main view completely (`mainPanelOut`), and come back when it closes.
 * "Open HUD in a window" in the right-click menu still pops out the HUD alone.
 */
export function detachMainPanel() {
  const url = useApp.getState().settings.videoUrl;
  if (!url) return;
  return detachVideo(url, true);
}

/** The main stream is in its own window with the HUD over it: the Fly panel would only repeat it.
 *  Not while that window has stopped answering (lib/hudGuard.ts): the HUD is never lost. */
export function mainPanelOut(s: Pick<AppStore, "detached" | "settings" | "hudStale">): boolean {
  const url = s.settings.videoUrl;
  return (
    !!url && s.settings.videoAutoStart && s.detached.includes(url) && videoWindowHasHud(url, s.settings) && !(s.hudStale ?? []).includes(videoWindowLabel(url))
  );
}

/** The HUD window is open and answering, so the HUD in this window steps aside. */
export function hudWindowShown(s: Pick<AppStore, "hudDetached" | "hudStale">): boolean {
  return s.hudDetached && !(s.hudStale ?? []).includes(HUD_LABEL);
}

/** The HUD is out in a window that answers: the HUD window, or the main stream's window with the HUD over it. */
export function hudOut(s: Pick<AppStore, "hudDetached" | "hudStale" | "detached" | "settings">): boolean {
  return hudWindowShown(s) || mainPanelOut(s);
}

/** Bring the HUD back into the main window: close whichever window has it. */
export async function bringHudBack() {
  const s = useApp.getState();
  if (mainPanelOut(s)) await attachVideo(s.settings.videoUrl);
  if (s.hudDetached) await attachHud();
}

/** Show `url` in its own window. `hud` sets whether the HUD shows over it there (missing: as last time).
 *  The main window shows a placeholder until it closes.
 *  From a pop-out, the main window opens it (it keeps track of its stream windows). */
export const detachVideo = mainOnly("detachVideo", detachVideoHere);

async function detachVideoHere(url: string, hud?: boolean) {
  const s = useApp.getState();
  // Each window keeps the look it opened with, so a later default can't change it or its restore.
  if (typeof hud === "boolean") setVideoWindowHud(url, hud, false);
  else if (s.settings.videoWindowHudFor?.[url] === undefined) setVideoWindowHud(url, videoWindowHasHud(url), false);
  if (s.detached.includes(url)) return focusDetached(url);
  const { WebviewWindow } = await import("@tauri-apps/api/webviewWindow");
  const label = videoWindowLabel(url);
  // Already open while this window doesn't know it (this page was loaded again
  // after its web process died): take it back on, so its stream isn't also shown
  // here and closing it still brings the stream back.
  const open = await WebviewWindow.getByLabel(label).catch(() => null);
  if (open) {
    trackDetached(url, label, open);
    return void (await open.setFocus());
  }
  const w = new WebviewWindow(label, {
    url: `index.html#video=${encodeURIComponent(url)}`,
    title: windowTitle(sourceName(url).text),
    width: 960,
    height: 540,
    minWidth: 320,
    minHeight: 180,
  });
  trackDetached(url, label, w);
}

/** Note `url`'s own window `w` as open, until it closes. */
function trackDetached(url: string, label: string, w: import("@tauri-apps/api/webviewWindow").WebviewWindow) {
  detachedWindows.set(url, label);
  noteHudWindow(label);
  const s = useApp.getState();
  if (!s.detached.includes(url)) s.set({ detached: [...s.detached, url] });
  const back = () => {
    detachedWindows.delete(url);
    forgetHudWindow(label);
    const st = useApp.getState();
    st.set({ detached: st.detached.filter((u) => u !== url) });
  };
  void w.once("tauri://destroyed", back);
  void w.once("tauri://error", (e) => {
    back();
    useApp.getState().toast("error", String(e.payload));
  });
}

const detachedWindows = new Map<string, string>();

async function focusDetached(url: string) {
  const label = detachedWindows.get(url);
  if (!label) return;
  const { WebviewWindow } = await import("@tauri-apps/api/webviewWindow");
  const w = await WebviewWindow.getByLabel(label);
  await w?.setFocus();
}

/**
 * Whether `url`'s own window opened: waits until it exists (true) or opening it
 * failed and it was taken off the list again (false). No time limit, so a
 * window that is slow to come is still known about when it does.
 */
export async function videoWindowOpen(url: string): Promise<boolean> {
  const { WebviewWindow } = await import("@tauri-apps/api/webviewWindow");
  const label = videoWindowLabel(url);
  for (;;) {
    if (await WebviewWindow.getByLabel(label).catch(() => null)) return true;
    if (!useApp.getState().detached.includes(url)) return false;
    await new Promise((r) => setTimeout(r, 100));
  }
}

/** Wait (up to `ms`) until no window has `url`'s label any more: one closing under the same
 *  label (a direct link camera's, on its old port) would otherwise be focused instead of opened. */
export async function videoWindowGone(url: string, ms = 3000) {
  const { WebviewWindow } = await import("@tauri-apps/api/webviewWindow");
  const label = videoWindowLabel(url);
  const end = Date.now() + ms;
  while (Date.now() < end && (await WebviewWindow.getByLabel(label).catch(() => null))) await new Promise((r) => setTimeout(r, 100));
}

/** Close a stream's own window, so it shows here again. */
export async function attachVideo(url: string) {
  const label = detachedWindows.get(url) ?? videoWindowLabel(url);
  const { WebviewWindow } = await import("@tauri-apps/api/webviewWindow");
  const w = await WebviewWindow.getByLabel(label).catch(() => null);
  await w?.close();
}

/**
 * Put a stream from its own window into the main window as a floating card,
 * then close that window. A stream that already has its place here (the Fly
 * panel's, or a tile that was popped out) just goes back to it.
 * From a pop-out, the main window does it.
 */
export const dockVideo = mainOnly("dockVideo", dockVideoHere);

/** Sent to every window when the main window can't take a stream: the pop-out showing it says why. */
export const DOCK_REFUSED = "mavcraft://video-dock-refused";

/** `card`: with nothing else on screen it still lands as a card, not in the Fly panel. */
async function dockVideoHere(url: string, card = false) {
  const s = useApp.getState();
  // Also for a popped-out tile: the limit may have been lowered while it was out,
  // and the core would then stop another of this window's streams for it.
  if (!roomForStream(url)) {
    const n = maxStreams();
    s.toast("warn", i18n.t("video.maxStreams", { n }));
    const { emit } = await import("@tauri-apps/api/event");
    await emit(DOCK_REFUSED, { url, n }).catch(() => {});
    return;
  }
  // Asked for a card while it was the Fly panel's stream: it leaves the panel and becomes a card.
  const st0 = useApp.getState().settings;
  if (card && st0.videoAutoStart && st0.videoUrl === url) stopVideo();
  if (!shownStreams().includes(url)) addVideoTile(url, card);
  // Wherever it lands (the Fly panel or a tile), it must be on screen, not a chip in the rail.
  const st = useApp.getState().settings;
  const place = st.videoUrl === url ? "mainPanel" : url;
  if (st.minimized.includes(place)) setMinimized(place, false);
  await attachVideo(url);
}

/** What the user set for a stream, kept by its URL. */
const BY_URL = ["videoAspect", "videoNames", "videoVehicle", "videoTapAim", "videoSource", "videoWindowHudFor"] as const;
const URL_LISTS = ["videoStats", "videoAudio", "minimized"] as const;

/** `st`'s settings for `url` moved to `next`, for the same camera under another URL. Anything `next` had from before goes. */
function movedSettings(st: Settings, url: string, next: string): Partial<Settings> {
  const patch: Partial<Settings> = {};
  for (const k of BY_URL) {
    const { [url]: own, [next]: _, ...rest } = (st[k] ?? {}) as Record<string, unknown>;
    Object.assign(patch, { [k]: own === undefined ? rest : { ...rest, [next]: own } });
  }
  for (const k of URL_LISTS) {
    const rest = st[k].filter((u) => u !== url && u !== next);
    patch[k] = st[k].includes(url) ? [...rest, next] : rest;
  }
  return patch;
}

/**
 * Show `next` where `url` shows now: the same device in another format. What
 * the user set for the camera (its name, vehicle, sound...) goes with it, and
 * its own window opens again with the new one. From a pop-out, the main window
 * does it.
 */
export const replaceStream = mainOnly("replaceStream", replaceStreamHere);

async function replaceStreamHere(url: string, next: string) {
  if (url === next) return;
  const out = useApp.getState().detached.includes(url);
  // First, so the device is free: two windows can't always open it at once.
  if (out) {
    await attachVideo(url);
    await videoWindowGone(url);
  }
  const s = useApp.getState();
  const st = s.settings;
  s.setSettings({
    ...movedSettings(st, url, next),
    videoTiles: st.videoTiles.map((v) => (v.url === url ? { ...v, url: next } : v)),
    ...(st.videoUrl === url ? { videoUrl: next } : {}),
    recentVideo: [next, ...st.recentVideo.filter((u) => u !== next && u !== url)].slice(0, 6),
  });
  s.set({ videoSources: s.videoSources.map((v) => (v.url === url ? { ...v, url: next } : v)) });
  if (out) await detachVideoHere(next);
}

/**
 * Make `url` the main stream. A tile showing it swaps places with the old main stream.
 * False when it didn't fit: with the Fly panel empty it is one more stream, and
 * the main window may already show as many as it can (the core would stop its oldest).
 */
export function makeMain(url: string): boolean {
  const s = useApp.getState();
  const tile = s.settings.videoTiles.find((v) => v.url === url);
  const old = s.settings.videoAutoStart ? s.settings.videoUrl : "";
  if (!old && !tile && !roomForStream(url)) {
    s.toast("warn", i18n.t("video.maxStreams", { n: maxStreams() }));
    return false;
  }
  if (tile) {
    const tiles = s.settings.videoTiles.flatMap((v) => (v.url !== url ? [v] : old && old !== url ? [{ ...v, url: old }] : []));
    s.setSettings({ videoTiles: tiles });
  }
  showVideo(url);
  return true;
}

/** Where a stream plays from the main window's point of view. */
export type VideoPlace = "panel" | "card" | "window";

/** Where `url` plays now: the Fly panel (under the HUD), a card in the main window, or its own window. */
export function videoPlaces(url: string, s: Pick<AppStore, "detached" | "settings"> = useApp.getState()): VideoPlace[] {
  if (s.detached.includes(url)) return ["window"];
  const out: VideoPlace[] = [];
  if (s.settings.videoAutoStart && s.settings.videoUrl === url) out.push("panel");
  if (s.settings.videoTiles.some((v) => v.url === url)) out.push("card");
  return out;
}

/**
 * Show `url` in the Fly panel, under the HUD (the drawer's Show). A card showing
 * it swaps places with the panel's stream; its own window closes, so it plays here.
 * Main window only.
 */
export async function showInPanel(url: string) {
  const s = useApp.getState();
  const out = s.detached.includes(url);
  // Replacing the panel's stream keeps the count; a new stream needs room (makeMain says so).
  if (!showVideoUnderHudHere(url)) return;
  if (out) await attachVideo(url);
}

/**
 * Show `url` as a floating card in the main window. From its own window it
 * comes back here (dockVideo). Main window only.
 */
export async function showAsCard(url: string) {
  const s = useApp.getState();
  if (s.detached.includes(url)) return dockVideo(url, true);
  const tile = s.settings.videoTiles.some((v) => v.url === url);
  if (tile) {
    if (s.settings.minimized.includes(url)) setMinimized(url, false);
    return;
  }
  addVideoTile(url, true);
}

/** Show `url` in its own window, wherever it plays now. Pop-out windows have no stream limit. */
export function showInWindow(url: string) {
  return detachVideo(url);
}

/** Stop `url` wherever it plays: its window closes, its card goes, the panel's stream stops. */
export async function stopEverywhere(url: string) {
  const s = useApp.getState();
  const out = s.detached.includes(url);
  closeStream(url);
  if (out) await attachVideo(url);
}

/** Recently used stream URLs, without local ports of direct links that have closed. */
export function recentSources(): string[] {
  return useApp.getState().settings.recentVideo.filter((u) => !isStaleLinkVideo(u));
}

/** How to show a source URL: a direct link camera by drone and number, else the URL itself. */
export function sourceName(url: string): { text: string; named: boolean } {
  if (url === SYNTH_VIEW) return { text: i18n.t("synth.name"), named: true };
  const title = videoTitle(url);
  if (title) return { text: title, named: true };
  const label = linkCameraLabel(url);
  if (label) return { text: label, named: true };
  const one = senderOf(url);
  if (one) return { text: i18n.t("video.senders.named", one), named: true };
  const cap = parseCapture(url);
  if (cap) {
    const fmt = cap.w && cap.h ? ` · ${cap.h}p${cap.fps || ""}` : "";
    return { text: (cap.name || i18n.t("video.capture.device")) + fmt, named: true };
  }
  return { text: url, named: false };
}

/** Found or recent cameras not on screen, for "Add camera view". */
export function availableCameras(): { url: string; kind: string }[] {
  const s = useApp.getState();
  const shown = new Set(shownStreams());
  const out: { url: string; kind: string }[] = s.videoSources.filter((v) => !shown.has(v.url)).map((v) => ({ url: v.url, kind: v.kind }));
  for (const u of recentSources()) if (!shown.has(u) && !out.some((o) => o.url === u)) out.push({ url: u, kind: "recent" });
  return out;
}

/** How many cameras the "shown once" list keeps. */
const AUTO_SHOWN_KEEP = 50;

/**
 * A camera that turns up while a stream is already playing is shown as a tile
 * straight away, if there is room. Each camera only once, also across restarts
 * (settings.videoAutoShown; a direct link camera by drone and number, since its
 * local port changes): once the user closes that tile it is not shown
 * again, it goes back to the "camera found" offer, so they can bring it back.
 */
function showNewCameras(found: VideoSource[]) {
  const s = useApp.getState();
  const before = s.settings.videoAutoShown;
  // A direct link camera gets a new local port on every run: it goes by drone and number.
  // One whose link this window hasn't heard about yet, or that goes back where it was, waits.
  const key = (v: VideoSource) => linkCameraKey(v.url) ?? (v.kind === "uavcast" ? null : v.url);
  const fresh = found.filter((v) => v.kind !== "capture" && !waitsForLink(v) && key(v) !== null && !before.includes(key(v)!));
  if (!fresh.length) return;
  const keys: string[] = [];
  for (const v of fresh) {
    const st = useApp.getState().settings;
    const onScreen = useApp.getState().detached.includes(v.url) || shownStreams().includes(v.url);
    // No room for it now (stream limit, cards included): it gets its card once there is, so not noted yet.
    if (!onScreen && !roomForStream(v.url)) continue;
    if (!onScreen && st.videoAutoStart && !!st.videoUrl && !addVideoTile(v.url)) continue;
    keys.push(key(v)!);
  }
  if (!keys.length) return;
  const now = useApp.getState().settings.videoAutoShown;
  useApp.getState().setSettings({ videoAutoShown: [...keys, ...now.filter((k) => !keys.includes(k))].slice(0, AUTO_SHOWN_KEEP) });
}

/** A camera that was found but isn't showing yet, to offer once a stream already plays. */
export function offeredCamera(): string | null {
  return offeredCameras()[0] ?? null;
}

/**
 * Every found camera that is not on screen. Stopping the main stream does not hide them:
 * Show then starts one as the main stream.
 */
export function offeredCameras(): string[] {
  const s = useApp.getState();
  if (shownStreams().length >= maxStreams()) return [];
  const shown = new Set(shownStreams());
  // Capture devices are the user's own to pick, not news from the vehicle.
  return s.videoSources.filter((v) => v.kind !== "capture" && !shown.has(v.url) && !s.videoDismissed.includes(v.url)).map((v) => v.url);
}

export function dismissCamera(url: string) {
  const s = useApp.getState();
  s.set({ videoDismissed: [...s.videoDismissed, url] });
}

/** Open the "Add camera view" popover, below `el` or centred near the top. */
export function openAddCamera(el?: HTMLElement | null) {
  const r = el?.getBoundingClientRect();
  useApp.getState().set({ addCamera: r ? { x: r.left, y: r.bottom + 6 } : { x: window.innerWidth / 2 - 150, y: 90 } });
  void detectVideo(false);
}

// ------------------------------------------------------------ HUD window

export const HUD_LABEL = "hud-1";

/** Show the HUD in its own window (or focus it if it is already open). From a
 *  pop-out the main window opens it, so its own HUD steps aside. */
export const detachHud = mainOnly("detachHud", detachHudHere);

async function detachHudHere() {
  const { WebviewWindow } = await import("@tauri-apps/api/webviewWindow");
  const open = await WebviewWindow.getByLabel(HUD_LABEL);
  // Open and known here: bring it forward. Open but not known (this page was
  // loaded again after its web process died): take it back on below.
  if (open && useApp.getState().hudDetached) return void (await open.setFocus());
  if (open) void open.setFocus();
  const w = open ?? new WebviewWindow(HUD_LABEL, {
    url: "index.html#hud",
    title: windowTitle(i18n.t("video.hudWindow")),
    width: 760,
    height: 500,
    minWidth: 320,
    minHeight: 210,
  });
  // The HUD leaves this window's views while its own window is open, and comes back when that closes.
  useApp.getState().set({ hudDetached: true });
  noteHudWindow(HUD_LABEL);
  const back = () => {
    forgetHudWindow(HUD_LABEL);
    useApp.getState().set({ hudDetached: false });
  };
  void w.once("tauri://destroyed", back);
  void w.once("tauri://error", (e) => {
    back();
    useApp.getState().toast("error", String(e.payload));
  });
}

/** Close the HUD's own window, so the HUD shows here again. */
export async function attachHud() {
  const { WebviewWindow } = await import("@tauri-apps/api/webviewWindow");
  const w = await WebviewWindow.getByLabel(HUD_LABEL).catch(() => null);
  if (w) await w.close().catch(() => {});
  else useApp.getState().set({ hudDetached: false });
}
