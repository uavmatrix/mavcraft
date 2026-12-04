// Video source handling shared by the drawer, the right-click menu and startup
// auto-detection.
import i18n from "../i18n";
import { core, type VideoSource } from "./core";
import { useApp } from "./store";

/** Set once the user stops video, so auto-detect doesn't start it again this session. */
let userStopped = false;
let timer: ReturnType<typeof setTimeout> | null = null;

export function showVideo(url: string) {
  const s = useApp.getState();
  const recent = [url, ...s.settings.recentVideo.filter((u) => u !== url)].slice(0, 6);
  userStopped = false;
  s.setSettings({ videoUrl: url, videoAutoStart: true, recentVideo: recent });
}

export function stopVideo() {
  userStopped = true;
  useApp.getState().setSettings({ videoAutoStart: false });
}

/** Probe for sources. With `autoStart`, show the first one if no video is on. */
export async function detectVideo(autoStart: boolean): Promise<VideoSource[]> {
  const s = useApp.getState();
  if (s.videoDetecting) return s.videoSources;
  s.set({ videoDetecting: true });
  try {
    const on = s.settings.videoAutoStart ? s.settings.videoUrl : undefined;
    const found = await core.videoDetect(on);
    const st = useApp.getState();
    st.set({ videoSources: found });
    if (autoStart && found.length && !st.settings.videoAutoStart && !userStopped && st.settings.videoAuto) {
      showVideo(found[0].url);
      st.toast("ok", i18n.t("video.autoFound", { url: found[0].url }));
    }
    return found;
  } catch {
    return [];
  } finally {
    useApp.getState().set({ videoDetecting: false });
  }
}

/**
 * Look for video a few times after connecting (companions often start
 * streaming later than the autopilot), until something plays.
 */
export function scheduleVideoDetect() {
  if (timer) clearTimeout(timer);
  const delays = [0, 4000, 10000, 20000, 40000];
  const step = (k: number) => {
    timer = null;
    const s = useApp.getState();
    if (!s.settings.videoAuto || userStopped || s.settings.videoAutoStart || k >= delays.length) return;
    void detectVideo(true).then(() => {
      if (!useApp.getState().settings.videoAutoStart) timer = setTimeout(() => step(k + 1), delays[k + 1] ?? 0);
    });
  };
  timer = setTimeout(() => step(0), delays[0]);
}
