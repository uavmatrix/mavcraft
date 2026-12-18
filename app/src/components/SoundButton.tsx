// The sound button on a video: turns that stream's sound on and off, and
// says when sound is on but can't play.
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Volume2, VolumeX } from "lucide-react";
import { setVideoAudio } from "../lib/video";
import { resumeAudio, type SoundInfo } from "../lib/videoAudio";

/** Seconds with sound on and nothing heard before the button says so. */
const SILENT_S = 4;

/**
 * Turns this stream's sound on and off. Off, it shows while the pointer is
 * over the video; on, it stays, so it's clear which video is making noise.
 */
export function SoundButton({ url, on, info }: { url: string; on: boolean; info: SoundInfo }) {
  const { t } = useTranslation();
  const [quiet, setQuiet] = useState(false);
  const waiting = on && (info.state === "waiting" || info.state === null);
  useEffect(() => {
    setQuiet(false);
    if (!waiting) return;
    const id = setTimeout(() => setQuiet(true), SILENT_S * 1000);
    return () => clearTimeout(id);
  }, [waiting, url]);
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
          ? t("video.sound.none")
          : t("video.sound.turnOff");
  return (
    <button
      className={`flex items-center gap-1 rounded-sm px-1.5 py-0.5 pointer-events-auto transition-opacity ${
        on ? "bg-black/55 text-white" : "bg-black/45 text-white/80 hover:text-white opacity-0 group-hover:opacity-100 focus-visible:opacity-100"
      }`}
      title={hint}
      aria-label={hint}
      aria-pressed={on}
      onClick={(e) => {
        e.stopPropagation();
        // The click lets the web engine play sound.
        if (!on || blocked) resumeAudio();
        if (blocked) return;
        setVideoAudio(url, !on);
      }}
    >
      {on ? <Volume2 size={13} className={problem || (waiting && quiet) ? "opacity-50" : ""} /> : <VolumeX size={13} />}
      {(problem || blocked || (waiting && quiet)) && <span className={`h-1.5 w-1.5 rounded-full ${problem ? "bg-[#ef4444]" : "bg-[#f59e0b]"}`} />}
    </button>
  );
}
