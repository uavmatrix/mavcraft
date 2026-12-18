// The sound button in a video's title bar (card, Fly panel, own window):
// turns that stream's sound on and off, and says when sound is on but can't play.
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Volume2, VolumeX } from "lucide-react";
import { useApp } from "../lib/store";
import { setVideoAudio } from "../lib/video";
import { canHaveSound, resumeAudio, NO_SOUND_INFO } from "../lib/videoAudio";
import { useUavlink } from "../lib/uavlink";

/** Seconds with sound on and nothing heard before the button says so. */
const SILENT_S = 4;

/**
 * Sound on/off for stream `url`. Hidden for streams that can't carry sound
 * (MJPEG, demo, terrain view) and for an RTSP stream known to have none
 * (unless it is on, so it can be turned off). `className` styles the button
 * like the bar's other buttons; `size` is the icon size.
 */
export function SoundButton({ url, className, size = 12 }: { url: string; className: string; size?: number }) {
  const { t } = useTranslation();
  const on = useApp((s) => s.settings.videoAudio.includes(url));
  const info = useApp((s) => s.videoSound[url]) ?? NO_SOUND_INFO;
  // A drone camera over the UAVcast direct link: its sound is switched on in UAVcast.
  const fromLink = useUavlink((s) => s.links.some((l) => l.videoUrls.includes(url)));
  const [quiet, setQuiet] = useState(false);
  const waiting = on && (info.state === "waiting" || info.state === null);
  useEffect(() => {
    setQuiet(false);
    if (!waiting) return;
    const id = setTimeout(() => setQuiet(true), SILENT_S * 1000);
    return () => clearTimeout(id);
  }, [waiting, url]);
  if (!canHaveSound(url) || (info.available === false && !on)) return null;
  const problem = on && (info.failed || info.state === "unsupported" || info.state === "error");
  const blocked = on && info.state === "blocked";
  const hint = !on
    ? t("video.sound.turnOn")
    : problem
      ? info.detail === "mic"
        ? t("video.sound.noMic")
        : t(info.state === "unsupported" ? "video.sound.unsupported" : "video.sound.failed", { detail: info.detail ?? "" })
      : blocked
        ? t("video.sound.blocked")
        : waiting && quiet
          ? t(fromLink ? "video.sound.noneLink" : "video.sound.none")
          : t("video.sound.turnOff");
  return (
    <button
      className={`relative ${className}`}
      title={hint}
      aria-label={hint}
      aria-pressed={on}
      data-no-swap
      onClick={(e) => {
        e.stopPropagation();
        // The click lets the web engine play sound.
        if (!on || blocked) resumeAudio();
        if (blocked) return;
        setVideoAudio(url, !on);
      }}
      onDoubleClick={(e) => e.stopPropagation()}
    >
      {on ? <Volume2 size={size} className={problem || (waiting && quiet) ? "opacity-50" : "text-primary"} /> : <VolumeX size={size} />}
      {(problem || blocked || (waiting && quiet)) && (
        <span className={`absolute end-0.5 top-0.5 h-1.5 w-1.5 rounded-full ${problem ? "bg-[#ef4444]" : "bg-[#f59e0b]"}`} />
      )}
    </button>
  );
}
