import { useTranslation } from "react-i18next";
import { ArrowLeftRight, Eye, EyeOff } from "lucide-react";
import { FlyMap } from "../components/FlyMap";
import { Hud } from "../components/Hud";
import { Messages } from "../components/Messages";
import { VehicleActions } from "../components/VehicleActions";
import { VideoView } from "../components/VideoView";
import { fmtDistance } from "../lib/geo";
import { useApp } from "../lib/store";

export function FlyView() {
  const { t } = useTranslation();
  const s = useApp();
  const videoOn = s.settings.videoAutoStart && !!s.settings.videoUrl;
  const videoMain = videoOn && s.mainView === "video";
  const hudMode = s.settings.hudOverVideo;
  return (
    <div className="absolute inset-0">
      {/* main surface */}
      {videoMain ? <VideoView url={s.settings.videoUrl} hud={hudMode} /> : <FlyMap />}

      {/* left column */}
      <div className="absolute left-2.5 top-2.5 w-[380px] flex flex-col gap-2 z-[600] max-h-[calc(100%-20px)]">
        <div className="panel overflow-hidden relative h-[250px]">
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
        {videoOn && !videoMain && (
          <div className="panel overflow-hidden h-[160px] relative">
            <Hud mode="full" />
          </div>
        )}
        <div className="panel py-2">
          <VehicleActions compact />
        </div>
        <Messages />
      </div>

      <TelemetryStrip />
    </div>
  );
}

function TelemetryStrip() {
  const { t } = useTranslation();
  const tel = useApp((s) => s.t);
  if (!tel) return null;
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
  return (
    <div className="absolute left-[400px] right-12 bottom-2.5 z-[600] flex justify-center pointer-events-none">
      <div className="panel flex gap-4 px-3 py-1.5 pointer-events-auto">
        {cells.map(([label, value, unit]) => (
          <div key={label}>
            <span className="block text-[10px] text-dim leading-tight">{label}</span>
            <b className="num font-medium text-[14px] whitespace-nowrap">
              {value}
              {unit && <small className="text-[10px] text-muted ml-0.5">{unit}</small>}
            </b>
          </div>
        ))}
      </div>
    </div>
  );
}
