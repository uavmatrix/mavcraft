// Title-bar labels that say which vehicle a video and a HUD belong to.
// Videos: "● DF3 · Camera 1" (SourceName). The HUD always shows the active
// vehicle, so where it sits over another vehicle's video a small chip says so
// and makes that vehicle active on a click.
import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { makeActive, useFleet, vehicleName } from "../lib/fleet";
import { useApp } from "../lib/store";
import { useUavlink } from "../lib/uavlink";
import { mapColor, videoOwner } from "../lib/videoOwner";
import { sourceName } from "../lib/video";
import { SourceName } from "./SourceName";

/** The active vehicle (the HUD's), or null. */
function useActive() {
  return useFleet((s) => s.vehicles.find((v) => v.active)?.sysid ?? null);
}

/** Re-render when what names vehicles changes. */
function useNames() {
  useApp((s) => s.settings.vehicleMeta);
  useApp((s) => s.settings.videoVehicle);
  useApp((s) => s.settings.uavcastDrones);
  useApp((s) => s.settings.linkNames);
  useUavlink((s) => s.links);
}

/** A dot in the vehicle's map colour, then its name. */
export function VehicleTag({ sysid, className = "" }: { sysid: number; className?: string }) {
  return (
    <span className={`min-w-0 inline-flex items-center gap-1.5 ${className}`}>
      <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: mapColor(sysid) }} aria-hidden />
      <span className="truncate">{vehicleName(sysid)}</span>
    </span>
  );
}

/**
 * The HUD is over video from another vehicle than the one it shows. Says
 * which vehicle the HUD shows; a click makes the video's vehicle active.
 */
export function HudOtherChip({ url }: { url: string }) {
  const { t } = useTranslation();
  useNames();
  const active = useActive();
  useApp((s) => s.videoSenders[url]?.shown);
  useFleet((s) => s.vehicles.length);
  const owner = videoOwner(url);
  if (active === null || !owner?.sysid || owner.sysid === active) return null;
  const video = owner.sysid;
  return (
    <button
      className="shrink-0 inline-flex items-center gap-1.5 h-5 px-1.5 rounded-sm border border-warn/40 bg-warn/10 text-[10.5px] text-white/85 hover:bg-warn/20"
      title={t("videoName.hudOtherHelp", { hud: vehicleName(active), video: vehicleName(video) })}
      onClick={() => void makeActive(video)}
    >
      <span className="text-warn">{t("videoName.hud")}</span>
      <VehicleTag sysid={active} />
    </button>
  );
}

/**
 * Left side of a video's title bar: the stream by vehicle and camera, and
 * the HUD chip when the HUD over it shows another vehicle.
 */
export function VideoTitle({ url, hudOver, className = "" }: { url: string; hudOver: boolean; className?: string }) {
  return (
    <div className={`min-w-0 flex-1 flex items-center gap-2 ${className}`}>
      <SourceName url={url} className="text-[11px] text-white/85" />
      {hudOver && <HudOtherChip url={url} />}
    </div>
  );
}

/** Left side of a HUD-only title bar: which vehicle it shows, once there are several. */
export function HudTitle({ className = "" }: { className?: string }) {
  useNames();
  const active = useActive();
  const many = useFleet((s) => s.vehicles.length > 1);
  if (!many || active === null) return <div className="flex-1" />;
  return (
    <div className={`min-w-0 flex-1 flex items-center ${className}`}>
      <VehicleTag sysid={active} className="text-[11px] text-white/85" />
    </div>
  );
}

/** Keep a stream window's own title (taskbar, window switcher) on the stream's name. */
export function useWindowTitle(url: string) {
  useNames();
  useFleet((s) => s.vehicles.length);
  useApp((s) => s.settings.videoNames);
  useApp((s) => s.videoSenders[url]?.shown);
  const text = sourceName(url).text;
  useEffect(() => {
    document.title = text;
    void import("@tauri-apps/api/window")
      .then((m) => m.getCurrentWindow().setTitle(text))
      .catch(() => {});
  }, [text]);
}
