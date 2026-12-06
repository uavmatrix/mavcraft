import { sourceName } from "../lib/video";
import { useUavlink } from "../lib/uavlink";

/**
 * A video source as people read it: a camera over a UAVcast direct link by
 * drone and number ("Egeland · Camera 1"), anything else by its URL. The URL
 * is always in the tooltip.
 */
export function SourceName({ url, className = "" }: { url: string; className?: string }) {
  // Re-render when links come and go, so names follow them.
  useUavlink((s) => s.links);
  const { text, named } = sourceName(url);
  return (
    <span className={`truncate ${named ? "" : "num"} ${className}`} title={url}>
      {text}
    </span>
  );
}
