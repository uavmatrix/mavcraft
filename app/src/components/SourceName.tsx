import { useTranslation } from "react-i18next";
import { sourceName } from "../lib/video";
import { useUavlink } from "../lib/uavlink";
import { useFleet } from "../lib/fleet";
import { useApp } from "../lib/store";
import { videoOwner } from "../lib/videoOwner";

/**
 * A video source as people read it: by the vehicle it comes from and its
 * camera ("DF3 · Camera 1"), with a dot in that vehicle's map colour; a
 * stream that can't be tied to a vehicle by its own name or URL. The URL is
 * always in the tooltip.
 */
export function SourceName({ url, className = "", dot = true }: { url: string; className?: string; dot?: boolean }) {
  const { t } = useTranslation();
  // Re-render when links, vehicles, names or colours change, so names follow them.
  useUavlink((s) => s.links);
  useFleet((s) => s.vehicles.length);
  useFleet((s) => s.vehicles.find((v) => v.active)?.sysid);
  useApp((s) => s.settings.vehicleMeta);
  useApp((s) => s.settings.videoNames);
  useApp((s) => s.settings.videoVehicle);
  useApp((s) => s.settings.uavcastDrones);
  useApp((s) => s.settings.linkNames);
  useApp((s) => s.videoSenders[url]?.shown);
  const { text, named } = sourceName(url);
  const owner = videoOwner(url);
  const tip = owner ? `${text}\n${t(`videoName.how.${owner.how}`)}\n${url}` : named ? `${text}\n${url}` : url;
  return (
    <span className={`min-w-0 inline-flex items-center gap-1.5 ${className}`} title={tip}>
      {dot && owner?.color && <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: owner.color }} aria-hidden />}
      <span className={`truncate ${named ? "" : "num"}`}>{text}</span>
    </span>
  );
}
