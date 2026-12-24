// Keeps the shared, live streamed and HUD output video going while another page than Fly
// is open: the streams Fly would show are decoded here off screen and offered
// to the encoders like a view on screen (lib/shareKeep.ts). Mounted by App only
// when Fly isn't shown, and only does anything while a share is sending video
// to at least one viewer, or a live stream or the HUD output is on, so it costs
// nothing otherwise.
import { useEffect } from "react";
import { isSharing, useShare, useSharePrefs } from "../lib/share";
import { keepable, keepStream, keptStreams, type KeepIo } from "../lib/shareKeep";
import { wantVideo } from "../lib/shareVideo";
import { useApp } from "../lib/store";
import { useGoLive, useGoLivePrefs } from "../lib/goLive";
import { useHudOut } from "../lib/hudOutput";
import { createVideoSink, hasWebCodecs } from "../lib/videoSink";
import { DEMO_CAMERA, mainPanelOut } from "../lib/video";
import { openStream } from "../lib/streamKeep";
import { VideoView } from "./VideoView";
import { isPhone } from "../lib/platform";

const io: KeepIo = {
  canvas: () => document.createElement("canvas"),
  sink: (canvas, onStatus) =>
    createVideoSink(canvas, onStatus, {
      prefs: () => ({ decoder: useApp.getState().settings.videoDecoder, lowLatency: useApp.getState().settings.videoLowLatency }),
    }),
  open: (url, onMessage) => openStream(url, onMessage).close,
};

export function ShareVideoKeeper() {
  const videoOn = useSharePrefs((p) => p.video);
  const want = useShare((s) => wantVideo(isSharing(s.info), videoOn, s.info?.status.viewers ?? 0));
  // A live stream sends the main video, or its sound; the HUD alone without sound needs none.
  const sound = useGoLivePrefs((p) => p.sound);
  const broadcast = useGoLive((s) => s.running && (s.content !== "hud" || sound));
  // The HUD output (RTSP, RTP/UDP, a recording) sends the main video too.
  const output = useHudOut((s) => s.running && s.content !== "hud");
  const live = broadcast || output;
  const urls = useApp((s) => {
    if (!want && !live) return "";
    const kept = keptStreams(s.settings, s.detached, { mapDetached: s.mapDetached, phone: isPhone });
    return (want ? kept : kept.filter((u) => u === s.settings.videoUrl)).join("\n");
  });
  // A USB camera or the demo's has no encoded stream to decode: its view itself goes on, unseen.
  // So does a stream this webview can't decode, for a HUD output that sends it on as it is.
  const view = useApp((s) => {
    if (!live) return "";
    const url = s.settings.videoAutoStart && s.settings.videoUrl && !s.detached.includes(s.settings.videoUrl) ? s.settings.videoUrl : s.demo && !mainPanelOut(s) ? DEMO_CAMERA : "";
    if (keepable(url)) return output && !hasWebCodecs ? url : "";
    return /^https?:/i.test(url) ? "" : url;
  });
  if (!(urls && hasWebCodecs) && !view) return null;
  return (
    <>
      {view && (
        <div className="fixed top-0 start-0 w-[640px] h-[360px] opacity-0 pointer-events-none -z-10" aria-hidden inert data-testid="kept-view">
          <VideoView url={view} hud="off" compact />
        </div>
      )}
      {hasWebCodecs && urls && urls.split("\n").map((url) => (
        <KeptStream key={url} url={url} />
      ))}
    </>
  );
}

function KeptStream({ url }: { url: string }) {
  useEffect(() => keepStream(url, io), [url]);
  return null;
}
