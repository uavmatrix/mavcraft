// Over a video: that it records, and what it is being sent to.
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useApp } from "../lib/store";
import { LiveBadge } from "./GoLive";
import { HudOutBadge } from "./HudOutput";

/** What the main video is being sent to right now, side by side. */
export function OutputBadges() {
  return (
    <div className="absolute inset-x-0 bottom-8 flex flex-wrap-reverse justify-center gap-1 pointer-events-none">
      <LiveBadge />
      <HudOutBadge />
    </div>
  );
}

/**
 * That this stream records, and what it is being sent to. Without a picture
 * all of it goes on one line. In a small panel (up to 21rem high) that line is
 * at the bottom: the notice that the video is lost (VideoNotice) stands where
 * the outputs are otherwise.
 */
export function StreamBadges({ url, primary, lost }: { url: string; primary: boolean; lost: boolean }) {
  if (lost)
    return (
      <div className="absolute inset-x-0 bottom-8 [@container(max-height:21rem)]:bottom-3 flex justify-center gap-1 pointer-events-none">
        <RecBadge url={url} />
        {primary && <LiveBadge />}
        {primary && <HudOutBadge />}
      </div>
    );
  return (
    <>
      <div className="absolute inset-x-0 bottom-2 flex justify-center pointer-events-none">
        <RecBadge url={url} />
      </div>
      {primary && <OutputBadges />}
    </>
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
      className="flex items-center gap-1.5 rounded-sm bg-black/55 px-1.5 py-0.5 text-[10.5px] num font-semibold text-white whitespace-nowrap pointer-events-none"
      title={rec.path}
    >
      <span className="h-2 w-2 rounded-full bg-[#ef4444] animate-pulse" />
      {t("video.rec")} {mmss}
    </div>
  );
}
