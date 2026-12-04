import { useTranslation } from "react-i18next";
import { useRef, useState } from "react";
import { ArrowLeftRight, Eye, EyeOff, GripVertical, Maximize2, Minus } from "lucide-react";
import { FlyMap } from "../components/FlyMap";
import { Hud } from "../components/Hud";
import { LOG_CLOSED_H, LOG_OPEN_H, Messages } from "../components/Messages";
import { VehicleActions } from "../components/VehicleActions";
import { VideoView } from "../components/VideoView";
import { openVideoMenu } from "../components/VideoMenu";
import { fmtDistance } from "../lib/geo";
import { useApp } from "../lib/store";

export function FlyView() {
  const { t } = useTranslation();
  const s = useApp();
  const videoOn = s.settings.videoAutoStart && !!s.settings.videoUrl;
  const videoMain = videoOn && s.mainView === "video";
  const hudMode = s.settings.hudOverVideo;
  const logH = s.settings.logOpen ? LOG_OPEN_H : LOG_CLOSED_H;
  return (
    <div className="absolute inset-0">
      {/* main surface, above the log strip */}
      <div className="absolute left-0 right-0 top-0" style={{ bottom: logH }}>
        {videoMain ? <VideoView url={s.settings.videoUrl} hud={hudMode} /> : <FlyMap />}
      </div>

      {/* left column */}
      <div className="absolute left-2.5 top-2.5 w-[380px] flex flex-col gap-2 z-[600] overflow-y-auto" style={{ maxHeight: `calc(100% - ${logH + 20}px)` }}>
        <div className="panel overflow-hidden relative h-[250px]" onContextMenu={openVideoMenu}>
          {videoMain ? <FlyMap /> : videoOn ? <VideoView url={s.settings.videoUrl} hud={hudMode} compact /> : <Hud />}
          <div className="absolute right-1.5 top-1.5 flex gap-1 z-[700]">
            {videoOn && (
              <button className="btn h-6 w-6 p-0 bg-black/50 border-white/15 text-white" title={t("video.swap")} onClick={() => s.set({ mainView: videoMain ? "map" : "video" })}>
                <ArrowLeftRight size={12} />
              </button>
            )}
            {videoOn && (
              <button
                className="btn h-6 w-6 p-0 bg-black/50 border-white/15 text-white"
                title={t("video.toggleHud")}
                onClick={() => s.setSettings({ hudOverVideo: hudMode === "off" ? "full" : "off" })}
              >
                {hudMode === "off" ? <EyeOff size={12} /> : <Eye size={12} />}
              </button>
            )}
          </div>
        </div>
        {/* One HUD only: over the video, or standalone when the overlay is off. */}
        {videoOn && hudMode === "off" && (
          <div className="panel overflow-hidden h-[160px] relative" onContextMenu={openVideoMenu}>
            <Hud mode="full" />
          </div>
        )}
        <div className="panel py-2">
          <VehicleActions compact />
        </div>
      </div>

      <TelemetryStrip bottom={logH + 10} />
      <Messages />
    </div>
  );
}

function TelemetryStrip({ bottom }: { bottom: number }) {
  const { t } = useTranslation();
  const tel = useApp((s) => s.t);
  const pos = useApp((s) => s.settings.teleCard);
  const min = useApp((s) => s.settings.teleCardMin);
  const setSettings = useApp((s) => s.setSettings);
  const card = useRef<HTMLDivElement>(null);
  const [drag, setDrag] = useState<{ x: number; y: number } | null>(null);
  if (!tel) return null;

  // Keep the card inside the Fly view, also after the window shrinks.
  const clamp = (x: number, y: number) => {
    const el = card.current;
    const parent = el?.offsetParent as HTMLElement | null;
    if (!el || !parent) return { x, y };
    return {
      x: Math.max(0, Math.min(x, parent.clientWidth - el.offsetWidth)),
      y: Math.max(0, Math.min(y, parent.clientHeight - bottom + 10 - el.offsetHeight)),
    };
  };
  const onDown = (e: React.PointerEvent) => {
    const el = card.current!;
    const parent = el.offsetParent as HTMLElement;
    const r = el.getBoundingClientRect();
    const pr = parent.getBoundingClientRect();
    const off = { x: e.clientX - r.left, y: e.clientY - r.top };
    (e.target as HTMLElement).setPointerCapture(e.pointerId);
    let last = { x: r.left - pr.left, y: r.top - pr.top };
    setDrag(last);
    const move = (ev: PointerEvent) => {
      last = clamp(ev.clientX - pr.left - off.x, ev.clientY - pr.top - off.y);
      setDrag(last);
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      setDrag(null);
      setSettings({ teleCard: last });
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };
  const at = drag ?? pos;
  const placed = at ? clamp(at.x, at.y) : null;
  const style: React.CSSProperties = placed ? { left: placed.x, top: placed.y } : { left: "50%", bottom, transform: "translateX(-50%)" };

  const cells: [string, string, string?][] = [
    [t("tele.alt"), tel.alt_rel.toFixed(1), "m"],
    [t("tele.gs"), tel.groundspeed.toFixed(1), "m/s"],
    [t("tele.vs"), tel.climb.toFixed(1), "m/s"],
    [t("tele.hdg"), tel.heading.toFixed(0), "°"],
    [t("tele.home"), fmtDistance(tel.dist_to_home)],
    [t("tele.wp"), tel.wp_current ? `${tel.wp_current} · ${fmtDistance(tel.wp_dist)}` : "—"],
    [t("tele.thr"), String(tel.throttle), "%"],
    [t("tele.current"), tel.battery_current.toFixed(1), "A"],
  ];
  const shown = min ? cells.slice(0, 2) : cells;
  return (
    <div ref={card} className="absolute z-[600] panel flex items-stretch select-none" style={style}>
      <div
        className="w-3.5 flex items-center justify-center cursor-grab active:cursor-grabbing text-dim hover:text-fg border-r border-line/60 touch-none"
        title={t("tele.drag")}
        onPointerDown={onDown}
        onDoubleClick={() => setSettings({ teleCard: null })}
      >
        <GripVertical size={12} />
      </div>
      <div className="flex gap-4 px-3 py-1.5">
        {shown.map(([label, value, unit]) => (
          <div key={label}>
            <span className="block text-[10px] text-dim leading-tight">{label}</span>
            <b className="num font-medium text-[14px] whitespace-nowrap">
              {value}
              {unit && <small className="text-[10px] text-muted ml-0.5">{unit}</small>}
            </b>
          </div>
        ))}
      </div>
      <button
        className="w-5 flex items-center justify-center text-dim hover:text-fg border-l border-line/60"
        title={t(min ? "tele.expand" : "tele.minimize")}
        onClick={() => setSettings({ teleCardMin: !min })}
      >
        {min ? <Maximize2 size={11} /> : <Minus size={12} />}
      </button>
    </div>
  );
}
