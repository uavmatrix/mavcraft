// Shown when more than one sender pushes video to the same UDP port: only one
// can be shown, so this says which and lets the user pick. Closed once per
// stream and port; "Do not show again" is saved in lib/videoSenders.ts. The
// picker stays in the corner notice and the video right-click menu.
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { ExternalLink, TriangleAlert } from "lucide-react";
import { useApp } from "../lib/store";
import { openOtherSenderWindows, openSenderWindow, setVideoSource } from "../lib/video";
import { senderWarning, useVideoSendersPrefs, warningKey } from "../lib/videoSenders";

export function SendersWarning() {
  const { t } = useTranslation();
  const senders = useApp((s) => s.videoSenders);
  const hide = useVideoSendersPrefs((s) => s.hide);
  const setPrefs = useVideoSendersPrefs((s) => s.set);
  const [closed, setClosed] = useState<ReadonlySet<string>>(new Set());
  const [dontShow, setDontShow] = useState(false);
  const warn = senderWarning(senders, closed, hide);
  if (!warn) return null;
  const { url, senders: s } = warn;

  const close = () => {
    if (dontShow) setPrefs({ hide: true });
    setClosed(new Set([...closed, warningKey(url, s)]));
  };

  return (
    <div className="fixed inset-0 z-2950 bg-black/45 grid place-items-center p-4" onKeyDown={(e) => e.key === "Escape" && close()}>
      <div role="dialog" aria-modal="true" aria-labelledby="senders-title" aria-describedby="senders-body" className="panel bg-panel shadow-2xl w-full max-w-[440px]">
        <div className="flex items-start gap-2.5 px-4 pt-3.5 pb-2">
          <TriangleAlert size={16} className="mt-0.5 shrink-0 text-warn" aria-hidden />
          <div className="min-w-0">
            <div id="senders-title" className="text-[14px] font-semibold">
              {t("video.senders.title", { count: s.sources.length, port: s.port })}
            </div>
            <p id="senders-body" className="text-[12px] text-muted mt-1">
              {t("video.senders.body", { port: s.port, next: s.port + 1 })}
            </p>
          </div>
        </div>
        <div className="px-4 pb-3" role="radiogroup" aria-label={t("video.senders.pick")}>
          <div className="text-[11px] text-dim mb-1">{t("video.senders.pick")}</div>
          {s.sources.map((src) => (
            <div key={src} className="flex items-center gap-2 py-0.5">
              <label className="flex-1 flex items-center gap-2 text-[12.5px] num cursor-pointer">
                <input type="radio" name="video-sender" checked={src === s.shown} onChange={() => setVideoSource(url, src)} />
                {src}
              </label>
              <button className="btn h-6 text-[11.5px] gap-1" onClick={() => (openSenderWindow(url, src), close())}>
                <ExternalLink size={12} aria-hidden />
                {t("video.senders.ownWindowShort")}
              </button>
            </div>
          ))}
        </div>
        <div className="flex items-center justify-between gap-2 px-4 pb-3.5">
          <label className="flex items-center gap-2 text-[12px] text-muted cursor-pointer select-none">
            <input type="checkbox" checked={dontShow} onChange={(e) => setDontShow(e.target.checked)} />
            {t("video.senders.dontShow")}
          </label>
          <div className="flex items-center gap-2">
            <button className="btn" onClick={() => (openOtherSenderWindows(url), close())}>
              {t("video.senders.showAll")}
            </button>
            <button autoFocus className="btn btn-primary" onClick={close}>
              {t("video.senders.ok")}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
