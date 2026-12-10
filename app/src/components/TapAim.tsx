// Tap to aim over a video: a quiet crosshair at the centre of the picture, and
// a click anywhere on the picture turns the gimbal so that spot comes to the
// centre. Shown only on streams where it is turned on (video menu).
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useApp } from "../lib/store";
import { usePayload, watchPayload } from "../lib/payload";
import { aimAt, aimParts, imagePoint, pictureOf } from "../lib/tapAim";

/** How long the ring at a clicked spot shows, ms. */
const RING_MS = 650;

export function TapAim({ url }: { url: string }) {
  const on = useApp((s) => !!s.settings.videoTapAim[url]);
  if (!on) return null;
  return <TapAimLayer url={url} />;
}

function TapAimLayer({ url }: { url: string }) {
  const { t } = useTranslation();
  const box = useRef<HTMLDivElement>(null);
  const [ring, setRing] = useState<{ x: number; y: number; n: number } | null>(null);
  const binding = useApp((s) => s.settings.videoTapAim[url]);
  const view = usePayload((s) => s.view);
  // Dimmed while this stream's vehicle isn't the active one or has no gimbal.
  const ready = aimParts(binding, view).ok;

  // The gimbal's attitude is needed to aim from: keep it fresh while on.
  useEffect(() => watchPayload(), []);
  useEffect(() => {
    if (!ring) return;
    const id = setTimeout(() => setRing(null), RING_MS);
    return () => clearTimeout(id);
  }, [ring]);

  const onClick = (e: React.MouseEvent) => {
    const area = box.current?.parentElement;
    if (!area || e.button !== 0) return;
    const pic = pictureOf(area);
    const p = pic && imagePoint(e.clientX, e.clientY, pic);
    if (!pic || !p) return;
    const r = area.getBoundingClientRect();
    setRing({ x: e.clientX - r.left, y: e.clientY - r.top, n: (ring?.n ?? 0) + 1 });
    void aimAt(url, p.x, p.y, pic.width / pic.height);
  };

  const line = ready ? "bg-white/55" : "bg-white/25";
  return (
    <div
      ref={box}
      className="absolute inset-0 cursor-crosshair"
      title={t(ready ? "video.tapAim.help" : "video.tapAim.notReady")}
      aria-label={t("video.tapAim.menu")}
      data-tap-aim
      onClick={onClick}
    >
      {/* Crosshair: four short strokes around an open centre, so it never hides the target. */}
      <div className="absolute left-1/2 top-1/2 pointer-events-none" style={{ filter: "drop-shadow(0 0 1px rgba(0,0,0,.8))" }}>
        <div className={`absolute h-px w-[11px] ${line}`} style={{ left: -18, top: 0 }} />
        <div className={`absolute h-px w-[11px] ${line}`} style={{ left: 7, top: 0 }} />
        <div className={`absolute w-px h-[11px] ${line}`} style={{ left: 0, top: -18 }} />
        <div className={`absolute w-px h-[11px] ${line}`} style={{ left: 0, top: 7 }} />
        <div className={`absolute h-[3px] w-[3px] rounded-full ${ready ? "bg-primary" : "bg-white/25"}`} style={{ left: -1, top: -1 }} />
      </div>
      {ring && (
        <div
          key={ring.n}
          className="absolute pointer-events-none rounded-full border-[1.5px] border-primary tap-aim-ring"
          style={{ left: ring.x - 14, top: ring.y - 14, width: 28, height: 28 }}
        />
      )}
    </div>
  );
}
