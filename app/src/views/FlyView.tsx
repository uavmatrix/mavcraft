import { useTranslation } from "react-i18next";
import { useRef, useState } from "react";
import { ArrowLeftRight, CirclePlus, CircleDot, Eye, EyeOff, GripVertical, Maximize2, Minus, Square } from "lucide-react";
import { FlyMap } from "../components/FlyMap";
import { Hud } from "../components/Hud";
import { Messages, useLogHeight } from "../components/Messages";
import { VideoView } from "../components/VideoView";
import { VideoTiles } from "../components/VideoTiles";
import { canRecord, openAddCamera, toggleRecording } from "../lib/video";
import { CameraOffer } from "../components/AddCamera";
import { openVideoMenu } from "../components/VideoMenu";
import { AddGadgetButton, GadgetLayer, addGadget } from "../components/Gadgets";
import { fmtDistance } from "../lib/geo";
import { useApp } from "../lib/store";
import { useLogs } from "../lib/logs";
import { ReplayVideo, useReplayRecording } from "../components/ReplayVideo";
import { FleetPanel } from "../components/FleetPanel";
import { useFleetShown } from "../lib/fleet";

export function FlyView() {
  const { t } = useTranslation();
  const s = useApp();
  // Replaying a log shows its recordings instead of live video.
  const replaying = useLogs((l) => !!l.replay);
  const rec = useReplayRecording();
  const videoOn = replaying ? !!rec : s.settings.videoAutoStart && !!s.settings.videoUrl;
  const videoMain = videoOn && s.mainView === "video";
  const hudMode = s.settings.hudOverVideo;
  const logH = useLogHeight();
  const fleetShown = useFleetShown() && !replaying;
  const video = (compact: boolean) =>
    replaying && rec ? <ReplayVideo key={rec.path} rec={rec} hud={hudMode} compact={compact} /> : <VideoView url={s.settings.videoUrl} hud={hudMode} compact={compact} />;
  return (
    <div className="absolute inset-0" data-fly-view>
      {/* main surface, above the log strip */}
      <div className="absolute left-0 right-0 top-0" style={{ bottom: logH }}>
        {videoMain ? video(false) : <FlyMap />}
      </div>

      {/* left column */}
      <div className="absolute left-2.5 top-2.5 w-[380px] flex flex-col gap-2 z-[600] overflow-y-auto" style={{ maxHeight: `calc(100% - ${logH + 20}px)` }}>
        <div className="panel overflow-hidden relative h-[250px]" onContextMenu={openVideoMenu}>
          {videoMain ? <FlyMap /> : videoOn ? video(true) : <Hud />}
          <div className="absolute right-1.5 top-1.5 flex gap-1 z-[700]">
            <button
              className="btn h-6 w-6 p-0 bg-black/50 border-white/15 text-white"
              title={t(videoOn ? "video.addCamera" : "video.show")}
              onClick={(e) => openAddCamera(e.currentTarget)}
            >
              <CirclePlus size={12} />
            </button>
            {videoOn && !replaying && canRecord(s.settings.videoUrl) && !s.detached.includes(s.settings.videoUrl) && (
              <button
                className={`btn h-6 w-6 p-0 bg-black/50 border-white/15 ${s.recording[s.settings.videoUrl] ? "text-[#ef4444]" : "text-white"}`}
                title={t(s.recording[s.settings.videoUrl] ? "video.stopRecord" : "video.record")}
                onClick={() => void toggleRecording(s.settings.videoUrl)}
              >
                {s.recording[s.settings.videoUrl] ? <Square size={11} /> : <CircleDot size={12} />}
              </button>
            )}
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
        <CameraOffer />
        {/* One HUD only: over the video, or standalone when the overlay is off. */}
        {videoOn && hudMode === "off" && (
          <div className="panel overflow-hidden h-[160px] relative" onContextMenu={openVideoMenu}>
            <Hud mode="full" />
          </div>
        )}
        {fleetShown && <FleetPanel />}
      </div>

      {!replaying && <VideoTiles bottom={logH} />}
      <GadgetLayer />
      <AddGadgetButton />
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
  const [menu, setMenu] = useState<{ x: number; y: number; field: string } | null>(null);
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

  const cells: [string, string, string | undefined, string][] = [
    [t("tele.alt"), tel.alt_rel.toFixed(1), "m", "alt_rel"],
    [t("tele.gs"), tel.groundspeed.toFixed(1), "m/s", "groundspeed"],
    [t("tele.vs"), tel.climb.toFixed(1), "m/s", "climb"],
    [t("tele.hdg"), tel.heading.toFixed(0), "°", "heading"],
    [t("tele.home"), fmtDistance(tel.dist_to_home), undefined, "dist_to_home"],
    [t("tele.wp"), tel.wp_current ? `${tel.wp_current} · ${fmtDistance(tel.wp_dist)}` : "—", undefined, "wp_dist"],
    [t("tele.thr"), String(tel.throttle), "%", "throttle"],
    [t("tele.current"), tel.battery_current.toFixed(1), "A", "battery_current"],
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
        {shown.map(([label, value, unit, key]) => (
          <div
            key={label}
            title={t("gadget.cellHint")}
            onContextMenu={(e) => {
              e.preventDefault();
              setMenu({ x: e.clientX, y: e.clientY, field: key });
            }}
          >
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
      {menu && (
        <div className="fixed inset-0 z-[2100]" onMouseDown={() => setMenu(null)} onContextMenu={(e) => (e.preventDefault(), setMenu(null))}>
          <div className="absolute panel py-1 w-[190px] text-[12.5px]" style={{ left: menu.x, top: menu.y - 4, transform: "translateY(-100%)" }} onMouseDown={(e) => e.stopPropagation()}>
            <div className="px-3 pt-1 pb-1 text-[10px] font-semibold uppercase tracking-wider text-dim">{t("gadget.addAs")}</div>
            {(["dial", "readout", "bar", "spark"] as const).map((k) => (
              <button
                key={k}
                className="w-full text-left px-3 h-7 hover:bg-raised"
                onClick={() => {
                  addGadget(k, menu.field);
                  setMenu(null);
                }}
              >
                {t(`gadget.kind.${k}`)}
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
