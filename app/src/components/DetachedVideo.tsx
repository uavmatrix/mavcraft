// A stream in its own window (opened from "Open video in a window"): just the
// video (with the HUD over it when popped out from the Fly panel with its HUD),
// and a small toolbar in a strip above it. Right-click opens the same
// video menu as in the main window. H or the eye button shows the HUD over it
// (remembered for the next video window), F or a double-click toggles full screen.
import { useCallback, useEffect } from "react";
import { useTranslation } from "react-i18next";
import { CircleDot, Eye, EyeOff, Maximize, PictureInPicture2, Square } from "lucide-react";
import { SoundButton } from "./SoundButton";
import { useApp } from "../lib/store";
import { inTauri } from "../lib/core";
import { startFleetBridge } from "../lib/fleet";
import { watchUavlinks } from "../lib/uavlink";
import { canRecord, DOCK_REFUSED, dockVideo, setVideoWindowHud, toggleRecording, videoWindowHasHud } from "../lib/video";
import { VideoView } from "./VideoView";
import { useWindowTitle, VideoTitle } from "./VideoTitle";
import { PopoutShell, toggleFullscreen } from "./WindowShell";
import { shortcutKey } from "../lib/windowKeys";

export function DetachedVideo({ url }: { url: string }) {
  const { t } = useTranslation();
  const hud = useApp((s) => s.settings.hudOverVideo);
  const recording = useApp((s) => !!s.recording[url]);
  // This window's own HUD choice (set when the Fly panel popped out with its HUD), else the last one made.
  const hudOn = useApp((s) => videoWindowHasHud(url, s.settings));
  const setHudOn = (on: boolean) => setVideoWindowHud(url, on);
  // The fleet and direct links, read only, so the video and the HUD chip can name their vehicles here too.
  useEffect(() => {
    if (!inTauri) return;
    void startFleetBridge(true).catch(() => {});
    watchUavlinks(true, true);
    return () => watchUavlinks(false);
  }, []);
  // "Put in main window" refused there (it is full): say so here, where it was clicked.
  useEffect(() => {
    if (!inTauri) return;
    let off: (() => void) | undefined;
    let gone = false;
    void import("@tauri-apps/api/event").then(({ listen }) =>
      listen<{ url: string; n: number }>(DOCK_REFUSED, (e) => {
        if (e.payload.url === url) useApp.getState().toast("warn", t("video.maxStreams", { n: e.payload.n }));
      }).then((u) => (gone ? u() : (off = u))),
    );
    return () => {
      gone = true;
      off?.();
    };
  }, [url, t]);
  // The window's own title follows the stream's name ("DF3 · Camera 1"), for the taskbar.
  useWindowTitle(url);

  // H is the video window's HUD, not the main window's HUD setting.
  const claimKey = useCallback((e: KeyboardEvent) => {
    if (shortcutKey(e) !== "h") return false;
    setVideoWindowHud(url, !videoWindowHasHud(url));
    return true;
  }, [url]);

  const btn = "btn h-7 w-7 p-0 bg-black/55 border-white/15 text-white";
  return (
    <PopoutShell className="group bg-black" claimKey={claimKey} dblFullscreen data-video-window>
      {/* The toolbar has its own strip above the video, so it never covers the HUD heading tape. */}
      <div className="absolute inset-x-0 bottom-0 top-8">
        <VideoView url={url} hud={hudOn ? (hud === "off" ? "full" : hud) : "off"} standalone />
      </div>
      <div className="absolute inset-x-0 top-0 h-8 flex items-center justify-end gap-1 px-2 bg-black/80 z-10" onDoubleClick={(e) => e.stopPropagation()}>
        <VideoTitle url={url} hudOver={hudOn} />
        {canRecord(url) && (
          <button className={`${btn} ${recording ? "text-[#ef4444]!" : ""}`} title={t(recording ? "video.stopRecord" : "video.record")} onClick={() => void toggleRecording(url)}>
            {recording ? <Square size={12} /> : <CircleDot size={13} />}
          </button>
        )}
        <SoundButton url={url} className={btn} size={13} />
        <button
          className={btn}
          title={t("video.toggleHud")}
          onClick={() => setHudOn(!hudOn)}
        >
          {hudOn ? <Eye size={13} /> : <EyeOff size={13} />}
        </button>
        <button className={btn} title={t("video.dock")} onClick={() => void dockVideo(url)}>
          <PictureInPicture2 size={13} />
        </button>
        <button className={btn} title={t("video.fullscreen")} onClick={() => void toggleFullscreen()}>
          <Maximize size={13} />
        </button>
      </div>
    </PopoutShell>
  );
}
