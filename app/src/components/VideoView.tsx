// One video stream. RTSP and RTP/UDP H.264/H.265 come from the core as encoded
// frames and are decoded here with WebCodecs (hardware decode where available).
// HTTP(S) URLs are treated as MJPEG and shown directly; capture devices
// (`capture:`) play through the webview's camera support (CaptureStream).
import { lazy, Suspense, useEffect, useRef, useState, type CSSProperties } from "react";
import { useTranslation } from "react-i18next";
import { SquareArrowOutUpRight } from "lucide-react";
import { core, videoStart } from "../lib/core";
import { useApp, type HudMode } from "../lib/store";
import i18n from "../i18n";
import { attachVideo, coreStreamLimit, DEMO_CAMERA_2, isDemoCamera, openSenderWindow, recordingFailed, recordingSaved, setVideoSource, streamEnding, streamStarted } from "../lib/video";
import { DemoCamera } from "./DemoCamera";
import { createVideoSink, hasWebCodecs, parseNetStats, parseSources, SOURCES, STATS, statusOnlySink, type DecoderInUse, type NetStats, type VideoSources } from "../lib/videoSink";
import { addSample, emptyStreamStats, type StreamStats } from "../lib/videoStats";
import { VideoStats } from "./VideoStats";
import { SourceName } from "./SourceName";
import { TapAim } from "./TapAim";
import { openVideoMenu } from "./VideoMenu";
import { HudOverlay, useVideoLabelSpot } from "./HudOverlay";
import { ErrorBoundary } from "./ErrorBoundary";
import { setHudVideoSource } from "../lib/hudOutput";
import { HudOutBadge } from "./HudOutput";
import { LiveBadge } from "./GoLive";
import { reportUiError } from "../lib/diag";
import { isCapture } from "../lib/capture";
import { CaptureStream } from "./CaptureStream";
import { useResumed } from "../lib/resumed";
import { isSynthView } from "../lib/synthView";
import { createAudioPlayer, NO_SOUND_INFO, publishSound, soundStatus, type AudioPlayer, type SoundInfo } from "../lib/videoAudio";

const SynthView = lazy(() => import("./map3d/SynthView"));

interface Props {
  url: string;
  hud: HudMode;
  /** Smaller chrome when shown as a picture-in-picture tile. */
  compact?: boolean;
  /** Report this stream's state as the main video state (drawer, menu). */
  primary?: boolean;
  /** Shown in its own window: never replaced by the "detached" placeholder. */
  standalone?: boolean;
  /** Name the stream's vehicle and camera in the corner (where no title bar does). */
  label?: boolean;
}

/** A video that fails to render shows a message in its own area, not a black window. */
export function VideoView(props: Props) {
  const { t } = useTranslation();
  return (
    <ErrorBoundary
      resetKey={props.url}
      fallback={(_e, reset) => (
        <div className="absolute inset-0 bg-black grid place-items-center text-center px-3">
          <div>
            <div className="text-muted text-sm">{t("video.crashed")}</div>
            {!props.compact && <div className="text-dim text-xs mt-1 num break-all">{props.url}</div>}
            <button className="btn h-6 mt-2 text-[11.5px]" onClick={reset}>
              {t("common.retry")}
            </button>
          </div>
        </div>
      )}
    >
      {isSynthView(props.url) ? <SynthStream {...props} /> : isDemoCamera(props.url) ? <DemoStream {...props} /> : isCapture(props.url) ? <CaptureView {...props} /> : <Stream {...props} />}
    </ErrorBoundary>
  );
}

/** What the main video is being sent to right now, side by side. */
function OutputBadges() {
  return (
    <div className="absolute inset-x-0 bottom-8 flex flex-wrap-reverse justify-center gap-1 pointer-events-none">
      <LiveBadge />
      <HudOutBadge />
    </div>
  );
}

/** A demo camera, with the HUD over it like a real stream. */
function DemoStream({ url, hud, compact = false, primary = true }: Props) {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // The footage, or the synthetic view that stands in for it (it comes before the HUD's canvas).
    const get = () => box.current?.querySelector<HTMLVideoElement | HTMLCanvasElement>("video, canvas") ?? null;
    setHudVideoSource(url, get, primary);
    return () => setHudVideoSource(url, null, primary, get);
  }, [url, primary]);
  // The second demo camera is a fixed part of the demo: no stream menu for it.
  return (
    <div
      ref={box}
      className="absolute inset-0 bg-black overflow-hidden"
      onContextMenu={(e) => (url === DEMO_CAMERA_2 ? e.preventDefault() : openVideoMenu(e, url))}
    >
      {/* The second camera's tile names it in its title bar. */}
      <DemoCamera compact={compact} label={hud === "off" && url !== DEMO_CAMERA_2} clip={url === DEMO_CAMERA_2 ? 2 : 1} />
      {hud !== "off" && (
        <HudOverlay mode={hud} />
      )}
      {url !== DEMO_CAMERA_2 && <TapAim url={url} />}
      {primary && url !== DEMO_CAMERA_2 && <OutputBadges />}
    </div>
  );
}

/** A capture device: shown here, or a placeholder while it is in its own window. */
function CaptureView({ url, hud, compact = false, primary = true, standalone = false, label = false }: Props) {
  const away = useApp((s) => !standalone && s.detached.includes(url));
  if (away) return <Detached url={url} compact={compact} />;
  return <CaptureStream url={url} hud={hud} compact={compact} primary={primary} aspectBox={aspectBox} label={label} />;
}

/** In place of a stream that shows in its own window. */
function Detached({ url, compact }: { url: string; compact: boolean }) {
  const { t } = useTranslation();
  return (
    <div className="absolute inset-0 bg-black grid place-items-center text-center px-3" onContextMenu={(e) => openVideoMenu(e, url)}>
      <div>
        <div className="text-muted text-sm flex items-center gap-1.5 justify-center">
          <SquareArrowOutUpRight size={13} /> {t("video.detached")}
        </div>
        {!compact && <div className="text-dim text-xs mt-1 num break-all">{url}</div>}
        <button className="btn h-6 mt-2 text-[11.5px] pointer-events-auto" onClick={() => void attachVideo(url)}>
          {t("video.bringBack")}
        </button>
      </div>
    </div>
  );
}

/** The synthetic terrain camera: the terrain seen from the vehicle, with the HUD over it like a real stream. */
function SynthStream({ url, hud, compact = false }: Props) {
  const { t } = useTranslation();
  const [ready, setReady] = useState(false);
  return (
    <div className="absolute inset-0 bg-black overflow-hidden" onContextMenu={(e) => openVideoMenu(e, url)}>
      <Suspense fallback={null}>
        <SynthView asCamera onReady={setReady} />
      </Suspense>
      {!ready && <div className="absolute inset-0 grid place-items-center text-muted text-sm pointer-events-none">{t("synth.waiting")}</div>}
      {hud !== "off" && (
        <HudOverlay mode={hud} />
      )}
      {hud === "off" && !compact && (
        <span className="absolute start-2 top-2 px-1.5 rounded-[3px] bg-black/60 text-white/80 text-[10.5px] pointer-events-none">{t("synth.tag")}</span>
      )}
    </div>
  );
}

/** Seconds without frames before a playing stream counts as stalled. */
const STALL_S = 3;

function Stream({ url, hud, compact = false, primary = true, standalone = false, label = false }: Props) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const { t } = useTranslation();
  const [status, setStatus] = useState<{ code: string; detail?: string | null }>({ code: "video.connecting" });
  const [fps, setFps] = useState(0);
  const isMjpeg = /^https?:\/\//i.test(url);
  const away = useApp((s) => !standalone && s.detached.includes(url));
  // The Fly view's main video: the telemetry strip, cards and HUD keep clear of its name in the corner.
  const labelSpot = useVideoLabelSpot<HTMLDivElement>(label);
  const mjpeg = useMjpeg(isMjpeg && !away ? url : null);
  const aspect = useApp((s) => s.settings.videoAspect[url]);
  const decoderPref = useApp((s) => s.settings.videoDecoder);
  const lowLatency = useApp((s) => s.settings.videoLowLatency);
  const sinkRef = useRef<ReturnType<typeof createVideoSink> | null>(null);
  // Several senders on a UDP port: one is shown, the user can pick another.
  const senders = useApp((s) => s.videoSenders[url] ?? null);
  const picked = useApp((s) => s.settings.videoSource[url] ?? null);
  const idRef = useRef<number | undefined>(undefined);
  // Live stats overlay, when turned on for this stream.
  const statsOn = useApp((s) => s.settings.videoStats.includes(url));
  const [stats, setStats] = useState<StreamStats | null>(null);
  // Sound: on per stream (remembered), whether the stream has any, and what the player does.
  const soundOn = useApp((s) => s.settings.videoAudio.includes(url));
  const volume = useApp((s) => s.settings.videoVolume);
  const [sound, setSound] = useState<SoundInfo>(NO_SOUND_INFO);
  const playerRef = useRef<AudioPlayer | null>(null);
  // iPhone and iPad: back from the background, the stream starts over.
  const resumed = useResumed((s) => s.times);

  useEffect(() => {
    if (!url || isMjpeg || away) return;
    setSound(NO_SOUND_INFO);
    let alive = true;
    const net: { r: NetStats | null; at: number } = { r: null, at: 0 };
    let acc: StreamStats | null = null;
    const setSenders = (v: VideoSources | null) => {
      const { [url]: _, ...rest } = useApp.getState().videoSenders;
      useApp.getState().set({ videoSenders: v ? { ...rest, [url]: v } : rest });
    };
    const setDecoder = (d: DecoderInUse | null) => {
      const { [url]: _, ...rest } = useApp.getState().videoDecoders;
      useApp.getState().set({ videoDecoders: d ? { ...rest, [url]: d } : rest });
    };
    const onStatus = (st: { code: string; detail?: string | null }) => {
      if (!alive) return;
      if (st.code === SOURCES) return setSenders(parseSources(st.detail));
      if (st.code === STATS) {
        net.r = parseNetStats(st.detail);
        net.at = performance.now();
        return;
      }
      if (st.code.startsWith("video.record")) return recordingFailed(url, st.detail);
      if (st.code.startsWith("audio.")) return setSound((o) => soundStatus(o, st.code, st.detail));
      setStatus(st);
      if (primary) useApp.getState().set({ videoState: st.code, videoDetail: st.detail ?? null });
    };
    // Without WebCodecs the stream still runs, so it can be recorded.
    const sink = hasWebCodecs
      ? createVideoSink(canvas.current!, onStatus, {
          prefs: () => ({ decoder: useApp.getState().settings.videoDecoder, lowLatency: useApp.getState().settings.videoLowLatency }),
          onFallback: (pref, detail) =>
            alive && useApp.getState().toast("warn", i18n.t("video.decoderFallback", { decoder: i18n.t(`video.decoder.${pref}`) }) + (detail ? ` (${detail})` : "")),
          onSoftware: () => alive && useApp.getState().toast("warn", i18n.t("video.decoderSoftware")),
          onLog: (m) => reportUiError(m),
          onDecoder: (d) => alive && setDecoder(d),
          onAudio: (b) => {
            if (!alive) return;
            playerRef.current?.push(b);
            // Sound arrived: the stream has some.
            if (b[0] === 3) setSound((o) => (o.available ? o : { ...o, available: true }));
          },
        })
      : statusOnlySink(onStatus);
    sinkRef.current = sink;
    if (!hasWebCodecs) onStatus({ code: "video.noWebCodecs" });
    // A playing stream that delivers no frames for STALL_S seconds is "stalled" (main stream only).
    let idle = 0;
    const fpsTimer = setInterval(() => {
      const n = sink.takeFrameCount();
      setFps(n);
      // Stats cost nothing while the overlay is off: they're only gathered here.
      const dec = sink.takeStats();
      if (useApp.getState().settings.videoStats.includes(url)) {
        acc = addSample(acc ?? emptyStreamStats(), dec, net.r, net.r ? (performance.now() - net.at) / 1000 : Infinity);
        setStats(acc);
      } else if (acc) {
        acc = null;
        setStats(null);
      }
      if (!primary) return;
      const st = useApp.getState();
      idle = n > 0 ? 0 : idle + 1;
      if (n === 0 && idle >= STALL_S && st.videoState === "video.playing") st.set({ videoState: "video.stalled" });
      else if (n > 0 && st.videoState === "video.stalled") st.set({ videoState: "video.playing" });
    }, 1000);
    let streamId: number | undefined;
    const audioAtStart = useApp.getState().settings.videoAudio.includes(url);
    const started = videoStart(url, (buf) => alive && sink.push(buf), useApp.getState().settings.videoSource[url], coreStreamLimit(), audioAtStart);
    started
      .then((id) => {
        streamId = id;
        if (!alive) return;
        idRef.current = id;
        streamStarted(url, id);
        // A pick made while the stream was starting.
        const now = useApp.getState().settings.videoSource[url] ?? null;
        if (now) void core.videoSource(id, now).catch(() => {});
        // Sound switched while the stream was starting.
        const audioNow = useApp.getState().settings.videoAudio.includes(url);
        if (audioNow !== audioAtStart) void core.videoAudio(id, audioNow).catch(() => {});
      })
      .catch((e) => setStatus({ code: "video.error", detail: String(e?.detail ?? e) }));
    return () => {
      alive = false;
      idRef.current = undefined;
      setSenders(null);
      setDecoder(null);
      clearInterval(fpsTimer);
      setStats(null);
      streamEnding(url, streamId);
      // Stop only this stream: a newer one may already have started. Stop it
      // now when its id is known, so a view taking over the same port (the
      // swap button) gets it sooner.
      void (streamId !== undefined ? core.videoStop(streamId) : started.then((id) => core.videoStop(id)))
        .then(recordingSaved)
        .catch(() => {});
      sink.close();
      sinkRef.current = null;
      if (primary) useApp.getState().set({ videoState: "video.off" });
    };
  }, [url, isMjpeg, away, primary, resumed]);

  // The HUD output draws the main stream's picture under its HUD.
  // Only while it plays: a stalled or reconnecting stream keeps its last
  // picture on the canvas, which must not go out as live. MJPEG comes from
  // another origin and can't be read back, so the output sends the HUD alone.
  const playingRef = useRef(false);
  playingRef.current = status.code === "video.playing";
  useEffect(() => {
    if (away || isMjpeg) return;
    const get = () => (playingRef.current ? canvas.current : null);
    setHudVideoSource(url, get, primary);
    return () => setHudVideoSource(url, null, primary, get);
  }, [url, primary, away, isMjpeg]);

  // Sound on: a player for this view, and the core passes the stream's sound on.
  useEffect(() => {
    if (!soundOn || !url || isMjpeg || away) return;
    const player = createAudioPlayer((state, detail) => setSound((o) => ({ ...o, state, detail: detail ?? o.detail })));
    player.setVolume(useApp.getState().settings.videoVolume);
    playerRef.current = player;
    if (idRef.current !== undefined) void core.videoAudio(idRef.current, true).catch(() => {});
    return () => {
      player.close();
      if (playerRef.current === player) playerRef.current = null;
      setSound((o) => ({ ...o, state: null }));
      if (idRef.current !== undefined) void core.videoAudio(idRef.current, false).catch(() => {});
    };
  }, [soundOn, url, isMjpeg, away]);
  useEffect(() => playerRef.current?.setVolume(volume), [volume, soundOn]);
  // The title bars' sound buttons show what this view knows.
  useEffect(() => {
    if (isMjpeg || away) return;
    const st = useApp.getState();
    publishSound(url, sound, st.set, st.videoSound);
  }, [url, sound, isMjpeg, away]);
  useEffect(() => {
    if (isMjpeg || away) return;
    return () => {
      const st = useApp.getState();
      publishSound(url, null, st.set, st.videoSound);
    };
  }, [url, isMjpeg, away]);

  // A sender picked here or in another window switches the running stream.
  useEffect(() => {
    if (idRef.current !== undefined) void core.videoSource(idRef.current, picked).catch(() => {});
  }, [picked]);

  // A new decoder choice applies to the running stream without restarting it.
  const firstPrefs = useRef(true);
  useEffect(() => {
    if (firstPrefs.current) return void (firstPrefs.current = false);
    sinkRef.current?.reconfigure();
  }, [decoderPref, lowLatency]);

  if (away) return <Detached url={url} compact={compact} />;

  const shown = isMjpeg ? { code: mjpeg.code, detail: null } : status;
  const playing = shown.code === "video.playing";
  // The frame rate in a corner, unless the HUD is over the picture: there it
  // covered the HUD's battery line (Stream stats still show it).
  const showFps = playing && !compact && hud === "off";
  return (
    <div className="absolute inset-0 bg-black overflow-hidden" style={{ containerType: "size" }} onContextMenu={(e) => openVideoMenu(e, url)}>
      {isMjpeg ? (
        <img
          key={mjpeg.attempt}
          ref={mjpeg.img}
          src={url}
          className={`absolute inset-0 m-auto ${aspect ? "object-fill" : "w-full h-full object-contain"} ${mjpeg.code === "video.mjpegError" ? "invisible" : ""}`}
          style={aspectBox(aspect)}
          alt=""
          draggable={false}
          onError={mjpeg.onError}
        />
      ) : (
        <canvas ref={canvas} className={`absolute inset-0 m-auto ${aspect ? "object-fill" : "w-full h-full object-contain"}`} style={aspectBox(aspect)} />
      )}
      {!playing && (
        <div className="absolute inset-0 grid place-items-center text-center px-4">
          <div>
            <div className="text-muted text-sm">{t(shown.code, { codec: shown.detail })}</div>
            {shown.detail && !compact && <div className="text-dim text-xs mt-1 num break-all">{shown.detail}</div>}
            {!compact && <div className="text-dim text-xs mt-1 num">{url}</div>}
          </div>
        </div>
      )}
      {hud !== "off" && (
        <HudOverlay mode={hud} />
      )}
      {playing && <TapAim url={url} />}
      <RecBadge url={url} />
      {primary && <OutputBadges />}
      {senders && !isMjpeg && <SendersNotice url={url} senders={senders} compact={compact} />}
      {statsOn && stats && !isMjpeg ? (
        <VideoStats url={url} stats={stats} compact={compact} label={label} />
      ) : (
        ((showFps && !isMjpeg) || label) && (
          <div ref={labelSpot} className="absolute start-2 bottom-2 max-w-[60%] flex items-center gap-1.5 text-[10px] text-white/70 bg-black/40 rounded-sm px-1.5 py-0.5">
            {label && <SourceName url={url} className="text-white/90" />}
            {showFps && !isMjpeg && <span className="num shrink-0">{fps} fps</span>}
          </div>
        )
      )}
    </div>
  );
}

/** Fit a picture of aspect `r` (width / height) inside the stream area, stretched to that shape. */
function aspectBox(r: number | undefined): CSSProperties | undefined {
  if (!r) return undefined;
  return { width: `min(100cqw, ${100 * r}cqh)`, height: `min(100cqh, ${100 / r}cqw)` };
}

/**
 * More than one sender pushes video to this stream's UDP port (two vehicles
 * on the same ground station port, say). Only one is shown; this says so,
 * quietly, and lets the user pick which.
 */
function SendersNotice({ url, senders, compact }: { url: string; senders: VideoSources; compact: boolean }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const label = t("video.senders.notice", { count: senders.sources.length, port: senders.port });
  return (
    <div className="absolute end-2 bottom-2 flex flex-col items-end gap-1 pointer-events-auto text-[10.5px]" onContextMenu={(e) => e.stopPropagation()}>
      {open && (
        <div className="rounded-sm bg-black/80 border border-white/10 py-1 min-w-[170px]" role="menu">
          <div className="px-2 pb-1 text-white/60">{t("video.senders.pick")}</div>
          {senders.sources.map((s) => (
            <div key={s} className="flex items-center hover:bg-white/10">
              <button
                role="menuitemradio"
                aria-checked={s === senders.shown}
                className="flex-1 flex items-center gap-1.5 ps-2 pe-1 py-0.5 text-start num text-white"
                onClick={() => {
                  setVideoSource(url, s);
                  setOpen(false);
                }}
              >
                <span className={`h-1.5 w-1.5 rounded-full ${s === senders.shown ? "bg-primary" : "bg-transparent border border-white/40"}`} />
                {s}
              </button>
              <button
                role="menuitem"
                className="px-1.5 py-0.5 text-white/60 hover:text-white"
                title={t("video.senders.ownWindow", { sender: s })}
                aria-label={t("video.senders.ownWindow", { sender: s })}
                onClick={() => {
                  openSenderWindow(url, s);
                  setOpen(false);
                }}
              >
                <SquareArrowOutUpRight size={11} />
              </button>
            </div>
          ))}
        </div>
      )}
      <button
        className="flex items-center gap-1.5 rounded-sm bg-black/55 px-1.5 py-0.5 text-white/85 hover:text-white"
        title={`${label}. ${t("video.senders.help", { shown: senders.shown })}`}
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
      >
        <span className="h-1.5 w-1.5 rounded-full bg-[#f59e0b]" />
        {compact ? senders.sources.length : label}
      </button>
    </div>
  );
}

/** Red REC dot and running time while this stream records. */
function RecBadge({ url }: { url: string }) {
  const { t } = useTranslation();
  const rec = useApp((s) => s.recording[url]);
  const [, tick] = useState(0);
  useEffect(() => {
    if (!rec) return;
    const id = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(id);
  }, [rec]);
  if (!rec) return null;
  const s = Math.floor((Date.now() - rec.since) / 1000);
  const mmss = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
  return (
    <div
      className="absolute left-1/2 -translate-x-1/2 bottom-2 flex items-center gap-1.5 rounded-sm bg-black/55 px-1.5 py-0.5 text-[10.5px] num font-semibold text-white pointer-events-none"
      title={rec.path}
    >
      <span className="h-2 w-2 rounded-full bg-[#ef4444] animate-pulse" />
      {t("video.rec")} {mmss}
    </div>
  );
}

/**
 * MJPEG over HTTP is shown by an <img>. It counts as playing once a frame has
 * arrived; a failed load shows a message and tries again every few seconds.
 */
function useMjpeg(url: string | null) {
  const img = useRef<HTMLImageElement>(null);
  const [code, setCode] = useState("video.connecting");
  const [attempt, setAttempt] = useState(0);
  const resumed = useResumed((s) => s.times);

  useEffect(() => {
    setCode("video.connecting");
    setAttempt((a) => (resumed ? a + 1 : 0));
  }, [url, resumed]);

  // A multipart stream doesn't fire "load" everywhere, so look for a frame.
  useEffect(() => {
    if (!url || code === "video.playing") return;
    const id = setInterval(() => {
      if ((img.current?.naturalWidth ?? 0) > 0) setCode("video.playing");
    }, 300);
    return () => clearInterval(id);
  }, [url, code, attempt]);

  // After an error, load again (a fresh <img>) in a few seconds.
  useEffect(() => {
    if (!url || code !== "video.mjpegError") return;
    const id = setTimeout(() => setAttempt((a) => a + 1), 3000);
    return () => clearTimeout(id);
  }, [url, code, attempt]);

  return { img, code, attempt, onError: () => setCode("video.mjpegError") };
}
