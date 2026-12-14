// Camera tools over a video, turned on per stream from the video menu:
// - Aim: a quiet crosshair at the centre; a click turns the gimbal so that
//   spot comes to the centre.
// - Track: draw a box around an object (or click it) and the camera follows
//   it; the box the camera reports is drawn, with Stop.
// - Find on map: click a spot and get where it is on the ground (from the
//   gimbal's attitude, the field of view and the elevation tiles); the spot
//   goes on every map and the map menu opens on it.
// The tool strip sits bottom left; Track is offered only for a camera that tracks.
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Crosshair, MapPinned, SquareDashedMousePointer, X } from "lucide-react";
import { useApp } from "../lib/store";
import { usePayload, watchPayload } from "../lib/payload";
import { aimAt, aimParts, imagePoint, pictureOf, setTapAimBinding, type Box } from "../lib/tapAim";
import { DRAG_PX, stopTracking, trackFrom, trackParts, trackState } from "../lib/camTrack";
import { locateFrom } from "../lib/videoPoint";

/** How long the ring at a clicked spot shows, ms. */
const RING_MS = 650;

export function TapAim({ url }: { url: string }) {
  const on = useApp((s) => !!s.settings.videoTapAim[url]);
  if (!on) return null;
  return <TapAimLayer url={url} />;
}

type Drag = { x0: number; y0: number; x1: number; y1: number; moved: boolean };

function TapAimLayer({ url }: { url: string }) {
  const { t } = useTranslation();
  const box = useRef<HTMLDivElement>(null);
  const [ring, setRing] = useState<{ x: number; y: number; n: number } | null>(null);
  const [drag, setDrag] = useState<Drag | null>(null);
  const [startedAt, setStartedAt] = useState<number | null>(null);
  const [, tick] = useState(0);
  const binding = useApp((s) => s.settings.videoTapAim[url]);
  const view = usePayload((s) => s.view);
  const aimReady = aimParts(binding, view).ok;
  const tp = trackParts(binding, view);
  const canTrack = tp.ok;
  const tool = binding?.tool === "track" && canTrack ? "track" : binding?.tool === "locate" ? "locate" : "aim";
  const ready = tool === "track" ? canTrack : aimReady;
  const ts = trackState(tp.ok ? tp.camera : null, startedAt === null ? null : Date.now() - startedAt);

  // The gimbal's attitude and the camera's tracking state: keep them fresh while on.
  useEffect(() => watchPayload(), []);
  useEffect(() => {
    if (!ring) return;
    const id = setTimeout(() => setRing(null), RING_MS);
    return () => clearTimeout(id);
  }, [ring]);
  // "Starting" turns into "no status" by itself.
  useEffect(() => {
    if (startedAt === null) return;
    const id = setTimeout(() => tick((n) => n + 1), 2600);
    return () => clearTimeout(id);
  }, [startedAt]);

  const area = () => box.current?.parentElement ?? null;
  const local = (e: { clientX: number; clientY: number }) => {
    const r = box.current!.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };

  const onClick = (e: React.MouseEvent) => {
    if (tool === "track") return;
    const a = area();
    if (!a || e.button !== 0) return;
    const pic = pictureOf(a);
    const p = pic && imagePoint(e.clientX, e.clientY, pic);
    if (!pic || !p) return;
    const l = local(e);
    setRing({ x: l.x, y: l.y, n: (ring?.n ?? 0) + 1 });
    if (tool === "locate") void locateFrom(url, p.x, p.y, pic.width / pic.height, { x: e.clientX, y: e.clientY });
    else void aimAt(url, p.x, p.y, pic.width / pic.height);
  };

  const onPointerDown = (e: React.PointerEvent) => {
    if (tool !== "track" || e.button !== 0) return;
    const l = local(e);
    e.currentTarget.setPointerCapture(e.pointerId);
    setDrag({ x0: l.x, y0: l.y, x1: l.x, y1: l.y, moved: false });
  };
  const onPointerMove = (e: React.PointerEvent) => {
    if (!drag) return;
    const l = local(e);
    const moved = drag.moved || Math.hypot(l.x - drag.x0, l.y - drag.y0) > DRAG_PX;
    setDrag({ ...drag, x1: l.x, y1: l.y, moved });
  };
  const onPointerUp = (e: React.PointerEvent) => {
    const d = drag;
    setDrag(null);
    const a = area();
    if (!d || !a || !box.current) return;
    const pic = pictureOf(a);
    if (!pic) return;
    const r = box.current.getBoundingClientRect();
    // Corners clamped to the picture, so a box drawn past its edge still counts.
    const at = (x: number, y: number) =>
      imagePoint(Math.min(pic.left + pic.width, Math.max(pic.left, x + r.left)), Math.min(pic.top + pic.height, Math.max(pic.top, y + r.top)), pic);
    const p0 = d.moved ? at(d.x0, d.y0) : imagePoint(e.clientX, e.clientY, pic);
    const p1 = d.moved ? at(d.x1, d.y1) : null;
    if (!p0) return;
    if (!d.moved) {
      const l = local(e);
      setRing({ x: l.x, y: l.y, n: (ring?.n ?? 0) + 1 });
    }
    void trackFrom(url, p0, p1, pic.width).then((ok) => ok && setStartedAt(Date.now()));
  };

  const onStop = () => {
    setStartedAt(null);
    void stopTracking(url);
  };

  // The tracked box on screen, from the camera's 0..1 picture position.
  const pic = ts.show && (ts.rect || ts.point) && area() ? pictureOf(area()!) : null;
  const shown = ts.show && pic && box.current ? screenShape(ts, pic, box.current.getBoundingClientRect()) : null;
  const tone = ts.show && ts.state === "error" ? "border-bad" : "border-primary";

  const line = ready ? "bg-white/55" : "bg-white/25";
  return (
    <div
      ref={box}
      className={`absolute inset-0 ${tool === "track" ? "cursor-cell" : "cursor-crosshair"}`}
      title={t(`${tool === "track" ? "video.track" : tool === "locate" ? "video.locate" : "video.tapAim"}.${ready ? "help" : "notReady"}`)}
      aria-label={t("video.tapAim.menu")}
      data-tap-aim
      data-tool={tool}
      onClick={onClick}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={() => setDrag(null)}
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
      {drag?.moved && (
        <div
          className="absolute pointer-events-none border-[1.5px] border-dashed border-primary bg-primary/10"
          style={{ left: Math.min(drag.x0, drag.x1), top: Math.min(drag.y0, drag.y1), width: Math.abs(drag.x1 - drag.x0), height: Math.abs(drag.y1 - drag.y0) }}
          data-track-drag
        />
      )}
      {shown && (
        <div
          className={`absolute pointer-events-none border-2 ${tone} ${ts.show && ts.state === "coasting" ? "border-dashed opacity-70" : ""} ${shown.round ? "rounded-full" : "rounded-[2px]"}`}
          style={{ left: shown.left, top: shown.top, width: shown.width, height: shown.height, boxShadow: "0 0 0 1px rgba(0,0,0,.55)" }}
          data-track-box
        />
      )}
      {/* Tools and tracking state, bottom left above the stream's name label. */}
      {(aimReady || canTrack || (binding?.tool ?? "aim") !== "aim" || ts.show) && (
        <div className="absolute left-1.5 bottom-9 flex items-center gap-0.5 p-0.5 rounded bg-black/60 backdrop-blur-sm" onClick={(e) => e.stopPropagation()} onPointerDown={(e) => e.stopPropagation()}>
          <ToolButton on={tool === "aim"} label={t("video.tools.aim")} onClick={() => setTapAimBinding(url, { tool: "aim" })}>
            <Crosshair size={13} />
          </ToolButton>
          <ToolButton on={tool === "track"} disabled={!canTrack} label={t("video.tools.track")} onClick={() => setTapAimBinding(url, { tool: "track" })}>
            <SquareDashedMousePointer size={13} />
          </ToolButton>
          <ToolButton on={tool === "locate"} label={t("video.tools.locate")} onClick={() => setTapAimBinding(url, { tool: "locate" })}>
            <MapPinned size={13} />
          </ToolButton>
          {ts.show && <TrackChip state={ts.state} onStop={onStop} />}
        </div>
      )}
    </div>
  );
}

function ToolButton({ on, disabled, label, onClick, children }: { on: boolean; disabled?: boolean; label: string; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      className={`w-6 h-6 grid place-items-center rounded-sm ${on ? "bg-primary text-black" : "text-white/80 hover:bg-white/15"} ${disabled ? "opacity-40 cursor-default" : ""}`}
      title={label}
      aria-label={label}
      aria-pressed={on}
      disabled={disabled}
      onClick={onClick}
    >
      {children}
    </button>
  );
}

function TrackChip({ state, onStop }: { state: "tracking" | "coasting" | "error" | "starting" | "noStatus"; onStop: () => void }) {
  const { t } = useTranslation();
  const dot = state === "error" ? "bg-bad" : state === "tracking" ? "bg-primary" : "bg-white/50";
  return (
    <div
      className="flex items-center gap-1.5 ms-1 ps-2 border-s border-white/15 text-[11px] text-white whitespace-nowrap"
      data-track-chip={state}
      title={t(`video.track.stateHelp.${state}`)}
    >
      <span className={`w-1.5 h-1.5 rounded-full ${dot} ${state === "tracking" ? "animate-pulse" : ""}`} />
      <span>{t(`video.track.state.${state}`)}</span>
      <button className="flex items-center gap-0.5 px-1.5 py-0.5 rounded-sm hover:bg-white/15 font-semibold" onClick={onStop}>
        <X size={11} />
        {t("video.track.stop")}
      </button>
    </div>
  );
}

/** The tracked shape in the layer's pixels: a 0..1 picture box or spot placed over picture `pic` (screen) in layer `layer` (screen). */
function screenShape(
  ts: { rect: [number, number, number, number] | null; point: [number, number, number] | null },
  pic: Box,
  layer: Box,
): { left: number; top: number; width: number; height: number; round: boolean } | null {
  const ox = pic.left - layer.left;
  const oy = pic.top - layer.top;
  if (ts.rect) {
    const [x0, y0, x1, y1] = ts.rect;
    return { left: ox + x0 * pic.width, top: oy + y0 * pic.height, width: (x1 - x0) * pic.width, height: (y1 - y0) * pic.height, round: false };
  }
  if (ts.point) {
    const [x, y, r] = ts.point;
    // Radius is a share of the picture's width; an unknown (0) one gets a small ring.
    const rad = Math.max(10, r * pic.width);
    return { left: ox + x * pic.width - rad, top: oy + y * pic.height - rad, width: rad * 2, height: rad * 2, round: true };
  }
  return null;
}
