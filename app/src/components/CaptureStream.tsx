// A USB capture device or webcam, shown by a <video> fed by the webview's
// camera support (see lib/capture.ts). The OS delivers decoded frames, so
// there's no WebCodecs decoder here; the HUD, tap-to-aim, aspect, the stats
// overlay and own-window work as for network streams. Recording isn't offered.
import { useEffect, useRef, useState, type CSSProperties } from "react";
import { useTranslation } from "react-i18next";
import { useApp, type HudMode } from "../lib/store";
import { captureError, constraints, hasCapture, parseCapture, rememberDevice, resolveDevice } from "../lib/capture";
import { addSample, emptyStreamStats, type StreamStats } from "../lib/videoStats";
import type { DecodeStats } from "../lib/videoSink";
import { VideoStats } from "./VideoStats";
import { StreamBadges } from "./StreamBadges";
import { LOST_PICTURE, VideoNotice } from "./VideoNotice";
import { SourceName } from "./SourceName";
import { TapAim } from "./TapAim";
import { openVideoMenu } from "./VideoMenu";
import { HudOverlay, useVideoLabelSpot } from "./HudOverlay";
import { setHudVideoSource } from "../lib/hudOutput";
import { micOf, playMediaStream, publishSound, type SoundInfo } from "../lib/videoAudio";

/** Seconds between attempts to open a device that is missing, busy or was unplugged. */
const RETRY_S = 3;

interface Props {
  url: string;
  hud: HudMode;
  compact: boolean;
  primary: boolean;
  aspectBox: (r: number | undefined) => CSSProperties | undefined;
  /** Name the stream's vehicle and camera in the corner (full view, where no title bar does). */
  label?: boolean;
}

export function CaptureStream({ url, hud, compact, primary, aspectBox, label = false }: Props) {
  const { t } = useTranslation();
  const video = useRef<HTMLVideoElement>(null);
  const [code, setCode] = useState("video.connecting");
  const [fps, setFps] = useState(0);
  const [attempt, setAttempt] = useState(0);
  const aspect = useApp((s) => s.settings.videoAspect[url]);
  const statsOn = useApp((s) => s.settings.videoStats.includes(url));
  const [stats, setStats] = useState<StreamStats | null>(null);
  const spec = parseCapture(url);
  // Sound: the device's own microphone (a capture card's HDMI audio, a webcam's mic), when turned on.
  const soundOn = useApp((s) => s.settings.videoAudio.includes(url));
  const volume = useApp((s) => s.settings.videoVolume);
  const [sound, setSound] = useState<SoundInfo>({ available: null, state: null });
  const [deviceId, setDeviceId] = useState<string | null>(null);
  // The primary feed is what the HUD output and the shared view send.
  useEffect(() => {
    const get = () => video.current;
    setHudVideoSource(url, get, !!primary);
    return () => setHudVideoSource(url, null, !!primary, get);
  }, [url, primary]);

  // Open the device; on failure or unplug, try again every few seconds and
  // as soon as a device is plugged in.
  useEffect(() => {
    if (!spec) return;
    let alive = true;
    let stream: MediaStream | null = null;
    let retry: ReturnType<typeof setTimeout> | null = null;
    const report = (c: string) => {
      if (!alive) return;
      setCode(c);
      if (primary) useApp.getState().set({ videoState: c, videoDetail: null });
    };
    const again = () => {
      if (!alive || retry) return;
      retry = setTimeout(() => {
        retry = null;
        if (alive) setAttempt((a) => a + 1);
      }, RETRY_S * 1000);
    };
    const onDeviceChange = () => {
      if (retry) {
        clearTimeout(retry);
        retry = null;
        setAttempt((a) => a + 1);
      }
    };
    report("video.connecting");
    if (!hasCapture()) {
      report("video.capture.unsupported");
      return;
    }
    navigator.mediaDevices.addEventListener?.("devicechange", onDeviceChange);
    void (async () => {
      try {
        const id = await resolveDevice(spec);
        if (!alive) return;
        if (id === null) {
          report("video.capture.notFound");
          return again();
        }
        stream = await navigator.mediaDevices.getUserMedia(constraints(spec, id));
        if (!alive) return void stream.getTracks().forEach((tr) => tr.stop());
        const track = stream.getVideoTracks()[0];
        const got = track?.getSettings();
        if (got?.deviceId) rememberDevice({ id: got.deviceId, name: track.label || spec.name });
        setDeviceId(got?.deviceId ?? id);
        track?.addEventListener("ended", () => {
          report("video.capture.lost");
          again();
        });
        const el = video.current;
        if (!el) return;
        el.srcObject = stream;
        await el.play().catch(() => {});
      } catch (e) {
        report(captureError(e));
        again();
      }
    })();
    return () => {
      alive = false;
      // Drops the mic with the session: a reconnect or another device
      // opens its own again.
      setDeviceId(null);
      if (retry) clearTimeout(retry);
      navigator.mediaDevices?.removeEventListener?.("devicechange", onDeviceChange);
      stream?.getTracks().forEach((tr) => tr.stop());
      if (video.current) video.current.srcObject = null;
      if (primary) useApp.getState().set({ videoState: "video.off" });
    };
    // spec is derived from url.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [url, attempt, primary]);

  // The device's microphone while sound is on.
  const volRef = useRef(volume);
  volRef.current = volume;
  const playerRef = useRef<ReturnType<typeof playMediaStream> | null>(null);
  useEffect(() => {
    if (!soundOn || !deviceId) return;
    let alive = true;
    let mic: MediaStream | null = null;
    setSound((o) => ({ ...o, state: "waiting", failed: false }));
    void (async () => {
      try {
        const id = await micOf(deviceId);
        if (!alive) return;
        if (!id) return setSound({ available: false, state: null, failed: true, detail: "mic" });
        mic = await navigator.mediaDevices.getUserMedia({
          // The sound as the device sends it: no call-style processing.
          audio: { deviceId: { exact: id }, echoCancellation: false, noiseSuppression: false, autoGainControl: false },
        });
        if (!alive) return void mic.getTracks().forEach((tr) => tr.stop());
        const p = playMediaStream(mic, (state, detail) => alive && setSound((o) => ({ ...o, available: true, state, detail: detail ?? o.detail })));
        p.setVolume(volRef.current);
        playerRef.current = p;
      } catch (e) {
        if (alive) setSound((o) => ({ ...o, state: "error", detail: String(e) }));
      }
    })();
    return () => {
      alive = false;
      playerRef.current?.close();
      playerRef.current = null;
      mic?.getTracks().forEach((tr) => tr.stop());
      setSound((o) => ({ ...o, state: null }));
    };
  }, [soundOn, deviceId]);
  useEffect(() => playerRef.current?.setVolume(volume), [volume]);
  // The title bars' sound buttons show what this view knows.
  useEffect(() => {
    const st = useApp.getState();
    publishSound(url, sound, st.set, st.videoSound);
  }, [url, sound]);
  useEffect(
    () => () => {
      const st = useApp.getState();
      publishSound(url, null, st.set, st.videoSound);
    },
    [url],
  );

  // Count frames as they are shown, for the fps label and stats overlay.
  useEffect(() => {
    const el = video.current;
    if (!el) return;
    let frames = 0;
    let handle = 0;
    let alive = true;
    let acc: StreamStats | null = null;
    const rvfc: boolean = typeof el.requestVideoFrameCallback === "function";
    const onFrame = () => {
      // A callback already queued when the view went away must not queue another.
      if (!alive) return;
      frames++;
      handle = el.requestVideoFrameCallback(onFrame);
    };
    if (rvfc) handle = el.requestVideoFrameCallback(onFrame);
    const onPlaying = () => {
      setCode("video.playing");
      if (primary) useApp.getState().set({ videoState: "video.playing", videoDetail: null });
    };
    el.addEventListener("playing", onPlaying);
    const timer = setInterval(() => {
      // Without frame callbacks, a playing video counts as its asked frame rate.
      const n = rvfc ? frames : el.paused ? 0 : Math.round(spec?.fps || 30);
      frames = 0;
      setFps(n);
      if (useApp.getState().settings.videoStats.includes(url)) {
        const dec: DecodeStats = {
          received: n,
          drawn: n,
          skipped: 0,
          keyframes: 0,
          bytes: 0,
          decodeMs: null,
          decodeMaxMs: null,
          gop: null,
          errors: 0,
          codec: null,
          width: el.videoWidth,
          height: el.videoHeight,
          hardware: null,
        };
        acc = addSample(acc ?? emptyStreamStats(), dec, null, Infinity);
        acc = { ...acc, transport: "capture", from: spec?.name ?? null, netStale: false };
        setStats(acc);
      } else if (acc) {
        acc = null;
        setStats(null);
      }
    }, 1000);
    return () => {
      alive = false;
      clearInterval(timer);
      el.removeEventListener("playing", onPlaying);
      if (rvfc) el.cancelVideoFrameCallback(handle);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [url, primary]);

  const playing = code === "video.playing";
  // The frame rate in a corner, unless the HUD is over the picture: there it
  // covered the HUD's battery line (Stream stats still show it).
  const showFps = playing && !compact && hud === "off";
  // The Fly view's main video: the telemetry strip, cards and HUD keep clear of its name in the corner.
  const labelSpot = useVideoLabelSpot<HTMLDivElement>(label);
  return (
    <div className="absolute inset-0 bg-black overflow-hidden" style={{ containerType: "size" }} onContextMenu={(e) => openVideoMenu(e, url)}>
      <video
        ref={video}
        className={`absolute inset-0 m-auto ${aspect ? "object-fill" : "w-full h-full object-contain"} ${playing ? "" : LOST_PICTURE}`}
        style={aspectBox(aspect)}
        muted
        playsInline
        autoPlay
        disablePictureInPicture
      />
      {hud !== "off" && (
        <HudOverlay mode={hud} />
      )}
      {!playing && <VideoNotice text={t(code)} lines={compact ? [] : [spec?.name]} hud={hud !== "off"} />}
      {playing && <TapAim url={url} />}
      <StreamBadges url={url} primary={!!primary} lost={!playing} />
      {statsOn && stats ? (
        <VideoStats url={url} stats={stats} compact={compact} label={label} />
      ) : (
        (showFps || label) && (
          <div ref={labelSpot} className="absolute start-2 bottom-2 max-w-[60%] flex items-center gap-1.5 text-[10px] text-white/70 bg-black/40 rounded-sm px-1.5 py-0.5">
            {label && <SourceName url={url} className="text-white/90" />}
            {showFps && <span className="num shrink-0">{fps} fps</span>}
          </div>
        )
      )}
    </div>
  );
}
