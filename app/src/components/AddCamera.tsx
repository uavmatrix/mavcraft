// "Add camera view": pick a found camera, look for more, or type a URL. Also
// the "camera found" offer shown when a second camera turns up.
import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { useTranslation } from "react-i18next";
import { Camera, Loader2, Plus, Radar, X } from "lucide-react";
import { useApp } from "../lib/store";
import { addVideoTile, availableCameras, detectVideo, dismissCamera, MAX_STREAMS, offeredCamera, shownStreams } from "../lib/video";

export function AddCameraMenu() {
  const { t } = useTranslation();
  const at = useApp((s) => s.addCamera);
  const detecting = useApp((s) => s.videoDetecting);
  useApp((s) => s.videoSources);
  useApp((s) => s.settings.videoTiles);
  const set = useApp((s) => s.set);
  const box = useRef<HTMLDivElement>(null);
  const [url, setUrl] = useState("");
  const [pos, setPos] = useState<{ x: number; y: number } | null>(null);
  const close = () => set({ addCamera: null });

  useLayoutEffect(() => {
    if (!at || !box.current) return setPos(null);
    const r = box.current.getBoundingClientRect();
    setPos({ x: Math.max(6, Math.min(at.x, window.innerWidth - r.width - 32)), y: Math.min(at.y, window.innerHeight - r.height - 6) });
  }, [at, detecting]);

  useEffect(() => {
    if (!at) return;
    const onDown = (e: PointerEvent) => !box.current?.contains(e.target as Node) && close();
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && close();
    window.addEventListener("pointerdown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("pointerdown", onDown);
      window.removeEventListener("keydown", onKey);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [at]);

  // Drag by the title row. The position is kept while the menu is open.
  const dragHead = (e: ReactPointerEvent) => {
    if (e.button !== 0 || !at) return;
    e.preventDefault();
    const start = { x: e.clientX, y: e.clientY };
    const origin = { x: pos?.x ?? at.x, y: pos?.y ?? at.y };
    const move = (ev: PointerEvent) => {
      const r = box.current?.getBoundingClientRect();
      const w = r?.width ?? 300;
      const h = r?.height ?? 200;
      set({
        addCamera: {
          x: Math.max(6, Math.min(origin.x + ev.clientX - start.x, window.innerWidth - w - 6)),
          y: Math.max(6, Math.min(origin.y + ev.clientY - start.y, window.innerHeight - h - 6)),
        },
      });
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };

  if (!at) return null;
  const cams = availableCameras();
  const full = shownStreams().length >= MAX_STREAMS;
  const add = (u: string) => {
    addVideoTile(u.trim());
    close();
  };
  return (
    <div
      ref={box}
      className="fixed z-[2150] w-[300px] panel py-1.5 text-[12.5px] shadow-[0_12px_32px_rgba(0,0,0,.5)]"
      style={{ left: pos?.x ?? at.x, top: pos?.y ?? at.y, visibility: pos ? "visible" : "hidden" }}
    >
      <div
        className="px-3 pb-1 flex items-center gap-1.5 font-semibold cursor-grab active:cursor-grabbing touch-none select-none"
        title={t("video.panelDrag")}
        onPointerDown={dragHead}
      >
        <Camera size={13} className="text-primary" /> {t("video.addCamera")}
      </div>
      {full ? (
        <p className="px-3 py-1 text-xs text-warn">{t("video.maxStreams", { n: MAX_STREAMS })}</p>
      ) : (
        <>
          <div className="px-3 pt-1 pb-1 text-[10px] font-semibold uppercase tracking-wider text-dim">{t("video.sources")}</div>
          {cams.length === 0 && <p className="px-3 pb-1 text-xs text-dim">{detecting ? t("video.detecting") : t("video.noneFound")}</p>}
          {cams.map((c) => (
            <button key={c.url} className="w-full flex items-center gap-2 px-3 h-7 text-left hover:bg-raised" onClick={() => add(c.url)}>
              <Plus size={12} className="text-muted shrink-0" />
              <span className="num text-[11.5px] truncate">{c.url}</span>
              <span className="ml-auto pl-2 text-[10px] text-dim shrink-0">{t(`video.kind.${c.kind}`)}</span>
            </button>
          ))}
          <button className="w-full flex items-center gap-2 px-3 h-7 text-left hover:bg-raised disabled:opacity-50" disabled={detecting} onClick={() => void detectVideo(false)}>
            {detecting ? <Loader2 size={12} className="animate-spin text-muted" /> : <Radar size={12} className="text-muted" />}
            {detecting ? t("video.detecting") : t("video.detect")}
          </button>
          <form
            className="flex gap-1.5 px-3 pt-1.5"
            onSubmit={(e) => {
              e.preventDefault();
              if (url.trim()) add(url);
            }}
          >
            <input className="input flex-1 num text-[11.5px]" placeholder="rtsp://… udp://0.0.0.0:5601" value={url} onChange={(e) => setUrl(e.target.value)} />
            <button className="btn btn-primary" disabled={!url.trim()}>
              {t("video.add")}
            </button>
          </form>
        </>
      )}
    </div>
  );
}

/** "Camera found" offer, when another camera shows up while one already plays. */
export function CameraOffer() {
  const { t } = useTranslation();
  // Re-render when sources, tiles or dismissals change.
  useApp((s) => s.videoSources);
  useApp((s) => s.settings.videoTiles);
  useApp((s) => s.videoDismissed);
  useApp((s) => s.settings.videoUrl);
  const url = offeredCamera();
  if (!url) return null;
  return (
    <div className="panel flex items-center gap-2 pl-2.5 pr-1 py-1 text-[12px] border-primary/60">
      <Camera size={13} className="text-primary shrink-0" />
      <span className="min-w-0">
        <b className="font-semibold">{t("video.cameraFound")}</b>
        <span className="block num text-[10.5px] text-dim truncate">{url}</span>
      </span>
      <button className="btn btn-primary h-6 ml-auto shrink-0" onClick={() => addVideoTile(url)}>
        {t("video.showCamera")}
      </button>
      <button className="btn btn-ghost h-6 w-6 p-0 shrink-0" title={t("common.close")} onClick={() => dismissCamera(url)}>
        <X size={12} />
      </button>
    </div>
  );
}
