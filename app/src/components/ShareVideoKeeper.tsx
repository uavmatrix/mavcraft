// Keeps the shared and live streamed video going while another page than Fly
// is open: the streams Fly would show are decoded here off screen and offered
// to the encoders like a view on screen (lib/shareKeep.ts). Mounted by App only
// when Fly isn't shown, and only does anything while a share is sending video
// to at least one viewer or a live stream is on, so it costs nothing otherwise.
import { useEffect } from "react";
import { core, videoStart } from "../lib/core";
import { isSharing, useShare, useSharePrefs } from "../lib/share";
import { keepStream, keptStreams, type KeepIo } from "../lib/shareKeep";
import { wantVideo } from "../lib/shareVideo";
import { useApp } from "../lib/store";
import { useGoLive } from "../lib/goLive";
import { createVideoSink, hasWebCodecs } from "../lib/videoSink";
import { coreStreamLimit } from "../lib/video";
import { isPhone } from "../lib/platform";

const io: KeepIo = {
  canvas: () => document.createElement("canvas"),
  sink: (canvas, onStatus) =>
    createVideoSink(canvas, onStatus, {
      prefs: () => ({ decoder: useApp.getState().settings.videoDecoder, lowLatency: useApp.getState().settings.videoLowLatency }),
    }),
  start: (url, onMessage) => videoStart(url, onMessage, useApp.getState().settings.videoSource[url], coreStreamLimit()),
  stop: (id) => core.videoStop(id),
};

export function ShareVideoKeeper() {
  const videoOn = useSharePrefs((p) => p.video);
  const want = useShare((s) => wantVideo(isSharing(s.info), videoOn, s.info?.status.viewers ?? 0));
  // A live stream sends the main video; the HUD alone needs none.
  const live = useGoLive((s) => s.running && s.content !== "hud");
  const urls = useApp((s) => {
    if (!want && !live) return "";
    const kept = keptStreams(s.settings, s.detached, { mapDetached: s.mapDetached, phone: isPhone });
    return (want ? kept : kept.filter((u) => u === s.settings.videoUrl)).join("\n");
  });
  if (!urls || !hasWebCodecs) return null;
  return (
    <>
      {urls.split("\n").map((url) => (
        <KeptStream key={url} url={url} />
      ))}
    </>
  );
}

function KeptStream({ url }: { url: string }) {
  useEffect(() => keepStream(url, io), [url]);
  return null;
}
