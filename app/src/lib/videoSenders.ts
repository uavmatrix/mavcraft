// Several senders pushing video to one UDP port (two vehicles that both send
// to the ground station's 5600). The core shows one; the UI warns once per
// stream and port, unless the user chose "Do not show again" (`mavcraft.videoSenders`).
import { definePrefs } from "./prefs";
import type { VideoSources } from "./videoSink";

export interface VideoSendersPrefs {
  /** The user ticked "Do not show again". */
  hide: boolean;
}

export const useVideoSendersPrefs = definePrefs<VideoSendersPrefs>("videoSenders", { hide: false });

/** Identifies one warning: the same stream and port is not warned about twice. */
export const warningKey = (url: string, s: VideoSources) => `${url}|${s.port}`;

/** The stream to warn about now, if any: one with several senders whose warning was not closed. */
export function senderWarning(senders: Record<string, VideoSources>, closed: ReadonlySet<string>, hide: boolean): { url: string; senders: VideoSources } | null {
  if (hide) return null;
  for (const [url, s] of Object.entries(senders)) {
    if (s.sources.length > 1 && !closed.has(warningKey(url, s))) return { url, senders: s };
  }
  return null;
}
