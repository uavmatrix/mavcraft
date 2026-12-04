// A stream in its own window (opened from "Open in a window"): the video with
// the HUD over it, and a small toolbar that shows on hover.
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { CircleDot, Eye, EyeOff, Maximize, Square } from "lucide-react";
import { useApp } from "../lib/store";
import { canRecord, toggleRecording } from "../lib/video";
import { Toasts } from "./Toasts";
import { VideoView } from "./VideoView";

export function DetachedVideo({ url }: { url: string }) {
  const { t } = useTranslation();
  const hud = useApp((s) => s.settings.hudOverVideo);
  const theme = useApp((s) => s.settings.theme);
  const setSettings = useApp((s) => s.setSettings);
  const recording = useApp((s) => !!s.recording[url]);
  const [hudOn, setHudOn] = useState(hud !== "off");

  useEffect(() => {
    document.documentElement.classList.toggle("dark", theme === "dark");
  }, [theme]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "h" || e.key === "H") setHudOn((v) => !v);
      else if (e.key === "f" || e.key === "F") void toggleFullscreen();
      else if (e.key === "Escape") void getCurrentWindow().setFullscreen(false).catch(() => {});
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const btn = "btn h-7 w-7 p-0 bg-black/55 border-white/15 text-white";
  return (
    <div className="h-full relative group bg-black" onDoubleClick={() => void toggleFullscreen()}>
      <VideoView url={url} hud={hudOn ? (hud === "off" ? "full" : hud) : "off"} standalone />
      <div className="absolute right-2 top-2 flex gap-1 opacity-0 group-hover:opacity-100 transition-opacity z-10" onDoubleClick={(e) => e.stopPropagation()}>
        {canRecord(url) && (
          <button className={`${btn} ${recording ? "!text-[#ef4444]" : ""}`} title={t(recording ? "video.stopRecord" : "video.record")} onClick={() => void toggleRecording(url)}>
            {recording ? <Square size={12} /> : <CircleDot size={13} />}
          </button>
        )}
        <button
          className={btn}
          title={t("video.toggleHud")}
          onClick={() => {
            setHudOn(!hudOn);
            if (!hudOn && hud === "off") setSettings({ hudOverVideo: "full" });
          }}
        >
          {hudOn ? <Eye size={13} /> : <EyeOff size={13} />}
        </button>
        <button className={btn} title={t("video.fullscreen")} onClick={() => void toggleFullscreen()}>
          <Maximize size={13} />
        </button>
      </div>
      <Toasts />
    </div>
  );
}

async function toggleFullscreen() {
  const w = getCurrentWindow();
  await w.setFullscreen(!(await w.isFullscreen())).catch(() => {});
}
