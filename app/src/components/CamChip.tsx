// Phone: one camera full screen; this chip names it and steps to the next
// (also by swiping the video sideways). A second camera is never opened on
// its own beside the first.
import { ChevronLeft, ChevronRight, Video } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useApp } from "../lib/store";
import { cameraList, nextCamera, stableOrder } from "../lib/camSwitch";
import { makeMain, sourceName } from "../lib/video";

/** Order the cameras were first seen in, shared by the chip and the swipe. */
let order: string[] = [];

/** The cameras a phone steps through, in the order first seen. */
export function usePhoneCameras(): string[] {
  const main = useApp((s) => (s.settings.videoAutoStart ? s.settings.videoUrl : ""));
  const tiles = useApp((s) => s.settings.videoTiles);
  const found = useApp((s) => s.videoSources);
  const now = cameraList(
    main,
    tiles.map((v) => v.url),
    found.map((v) => v.url),
  );
  order = stableOrder(order, now);
  return order;
}

/** Switch the phone's one camera `dir` steps on. */
export function stepCamera(list: string[], dir: 1 | -1) {
  const cur = useApp.getState().settings.videoUrl;
  const next = nextCamera(list, cur, dir);
  if (next) makeMain(next);
}

export function CamChip() {
  const { t } = useTranslation();
  const list = usePhoneCameras();
  const cur = useApp((s) => s.settings.videoUrl);
  if (list.length < 2) return null;
  const i = Math.max(0, list.indexOf(cur));
  const btn = "grid place-items-center w-9 h-9 rounded-full text-white/90 active:bg-white/20";
  return (
    <div className="absolute top-2 start-1/2 -translate-x-1/2 z-640 flex items-center gap-1 rounded-full bg-black/60 px-1 text-white text-[12px] backdrop-blur-sm" data-cam-chip>
      <button className={btn} aria-label={t("video.phone.prev")} onClick={() => stepCamera(list, -1)}>
        <ChevronLeft size={18} />
      </button>
      <span className="inline-flex items-center gap-1.5 px-1 max-w-[46vw] truncate">
        <Video size={13} />
        <span className="truncate">{sourceName(list[i]).text}</span>
        <span className="text-white/60 num">
          {i + 1}/{list.length}
        </span>
      </span>
      <button className={btn} aria-label={t("video.phone.next")} onClick={() => stepCamera(list, 1)}>
        <ChevronRight size={18} />
      </button>
    </div>
  );
}
