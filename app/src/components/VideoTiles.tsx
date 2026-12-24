// Extra video streams as floating tiles over the Fly view: drag by the title
// bar, resize from the corner (16:9), record, open in a window, or close.
import { swapsOnDoubleClick } from "../lib/swapView";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { CircleDot, SquareArrowOutUpRight, Maximize2, Minus, Square, X } from "lucide-react";
import { SoundButton } from "./SoundButton";
import { create } from "zustand";
import { useApp, type VideoTile } from "../lib/store";
import { isMobile } from "../lib/platform";
import { canRecord, DEMO_CAMERA_2, detachVideo, removeVideoTile, setMinimized, showVideoUnderHud, toggleRecording } from "../lib/video";
import { SourceName } from "./SourceName";
import { VideoView } from "./VideoView";
import { ORDER, settle, useFloating } from "../lib/placement";

const BAR_H = 24;
const MIN_W = 200;
/** Height of a tile `w` wide: a 16:9 picture under the title bar. */
export const tileH = (w: number) => (w * 9) / 16 + BAR_H;

/**
 * The demo's second camera: a tile beside the main panel, so the demo shows
 * that several streams can run at once. Kept for this run only, not saved.
 */
const useDemoTile = create<{ tile: VideoTile; closed: boolean }>(() => ({
  // Bottom right, clear of the top banners; the layout manager steps it around the map buttons.
  tile: { url: DEMO_CAMERA_2, x: 100_000, y: 100_000, w: 340 },
  closed: false,
}));

export function VideoTiles({ bottom }: { bottom: number }) {
  // Tiles open in their own window are hidden until that window closes.
  const detached = useApp((s) => s.detached);
  const tiles = useApp((s) => s.settings.videoTiles).filter((v) => !detached.includes(v.url));
  const demo = useApp((s) => s.demo);
  const demoTile = useDemoTile();
  // Each demo run starts with both cameras on screen.
  useEffect(() => {
    if (demo) useDemoTile.setState({ closed: false });
  }, [demo]);
  return (
    <>
      {tiles.map((v, i) => (
        <Tile key={v.url} tile={v} order={ORDER.videoTile + i} bottom={bottom} />
      ))}
      {/* A phone or tablet shows a second camera only when asked for. */}
      {demo && !isMobile && !demoTile.closed && (
        <Tile
          key={DEMO_CAMERA_2}
          tile={demoTile.tile}
          order={ORDER.videoTile + tiles.length}
          bottom={bottom}
          demo={{ onSave: (tile) => useDemoTile.setState({ tile }), onClose: () => useDemoTile.setState({ closed: true }) }}
        />
      )}
    </>
  );
}

/** `demo`: the demo's own camera tile, which keeps its place in memory and has no stream actions. */
function Tile({
  tile,
  order,
  bottom,
  demo,
}: {
  tile: VideoTile;
  order: number;
  bottom: number;
  demo?: { onSave: (tile: VideoTile) => void; onClose: () => void };
}) {
  const { t } = useTranslation();
  const setSettings = useApp((s) => s.setSettings);
  const recording = useApp((s) => !!s.recording[tile.url]);
  const detached = useApp((s) => s.detached.includes(tile.url));
  const minimized = useApp((s) => s.settings.minimized.includes(tile.url));
  const box = useRef<HTMLDivElement>(null);
  // Live geometry while dragging or resizing; saved on release.
  const [live, setLive] = useState<{ x: number; y: number; w: number } | null>(null);
  // The layout manager keeps it inside the view and clear of the HUD, drawers and other cards.
  const w0 = Math.max(MIN_W, tile.w);
  const spot = useFloating(`tile:${tile.url}`, box, { at: tile, size: { w: w0, h: tileH(w0) }, order, off: minimized });

  // While dragging, only keep the tile inside the Fly view.
  const clamp = (x: number, y: number, w: number) => {
    const parent = box.current?.offsetParent as HTMLElement | null;
    if (!parent) return { x, y, w };
    const pw = parent.clientWidth;
    const ph = parent.clientHeight - bottom;
    w = Math.max(MIN_W, Math.min(w, pw - 8));
    const h = tileH(w);
    return { x: Math.max(0, Math.min(x, pw - w)), y: Math.max(0, Math.min(y, ph - h)), w };
  };
  const placed = live ?? (spot ? { x: spot.x, y: spot.y, w: w0 } : clamp(tile.x, tile.y, w0));

  // Dropped on something else: slide to the nearest free spot, and keep that.
  const save = (p: { x: number; y: number; w: number }) => {
    const r = settle(`tile:${tile.url}`, { ...p, h: tileH(p.w) });
    if (demo) return demo.onSave({ ...tile, x: Math.round(r.x), y: Math.round(r.y), w: p.w });
    const all = useApp.getState().settings.videoTiles;
    setSettings({ videoTiles: all.map((v) => (v.url === tile.url ? { ...v, x: Math.round(r.x), y: Math.round(r.y), w: p.w } : v)) });
  };

  const track = (e: React.PointerEvent, next: (dx: number, dy: number) => { x: number; y: number; w: number }) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const start = { x: e.clientX, y: e.clientY };
    let last = placed;
    const move = (ev: PointerEvent) => {
      last = next(ev.clientX - start.x, ev.clientY - start.y);
      setLive(last);
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      setLive(null);
      save(last);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };
  const onDrag = (e: React.PointerEvent) => {
    if ((e.target as HTMLElement).closest("button")) return;
    track(e, (dx, dy) => clamp(placed.x + dx, placed.y + dy, placed.w));
  };
  const onResize = (e: React.PointerEvent) => {
    e.stopPropagation();
    track(e, (dx, dy) => clamp(placed.x, placed.y, placed.w + Math.max(dx, (dy * 16) / 9)));
  };

  if (minimized) return null;
  return (
    <div
      ref={box}
      data-fly-view={tile.url}
      className={`absolute z-650 panel overflow-hidden flex flex-col shadow-[0_10px_28px_rgba(0,0,0,.45)] ${live ? "" : "transition-[left,top] duration-150"}`}
      style={{ left: placed.x, top: placed.y, width: placed.w }}
    >
      <div
        className="flex items-center gap-1 ps-2 pe-1 border-b border-line/60 cursor-grab active:cursor-grabbing select-none touch-none"
        style={{ height: BAR_H }}
        onPointerDown={onDrag}
        onDoubleClick={(e) => {
          if (!demo && swapsOnDoubleClick(e.target)) void showVideoUnderHud(tile.url);
        }}
        title={demo ? undefined : t("video.tileHint")}
      >
        {demo ? (
          <span className="text-[10.5px] text-muted truncate flex-1">{t("demo.camera2")}</span>
        ) : (
          <SourceName url={tile.url} className="text-[11px] text-white/85 flex-1" />
        )}
        {demo ? (
          <BarBtn title={t("video.closeTile")} onClick={demo.onClose}>
            <X size={12} />
          </BarBtn>
        ) : (
          <>
          <BarBtn
            title={recording ? t("video.stopRecord") : t("video.record")}
            disabled={!canRecord(tile.url) || detached}
            onClick={() => void toggleRecording(tile.url)}
            danger={recording}
          >
            {recording ? <Square size={11} /> : <CircleDot size={12} />}
          </BarBtn>
          <SoundButton
            url={tile.url}
            size={12}
            className="h-5 w-5 grid place-items-center rounded-sm hover:bg-raised text-muted hover:text-fg"
          />
          <BarBtn title={t("video.makeMain")} onClick={() => void showVideoUnderHud(tile.url)}>
            <Maximize2 size={11} />
          </BarBtn>
          <BarBtn title={t("video.detach")} onClick={() => void detachVideo(tile.url)}>
            <SquareArrowOutUpRight size={11} />
          </BarBtn>
          <BarBtn title={t("video.minimize")} onClick={() => setMinimized(tile.url, true)}>
            <Minus size={11} />
          </BarBtn>
          <BarBtn title={t("video.closeTile")} onClick={() => removeVideoTile(tile.url)}>
            <X size={12} />
          </BarBtn>
          </>
        )}
      </div>
      {/* Double-click the picture too (not its controls) to make it the main video. */}
      <div
        className="relative"
        style={{ height: (placed.w * 9) / 16 }}
        onDoubleClick={(e) => {
          if (!demo && swapsOnDoubleClick(e.target)) void showVideoUnderHud(tile.url);
        }}
      >
        <VideoView url={tile.url} hud="off" compact primary={false} />
        <div
          className="absolute right-0 bottom-0 w-4 h-4 cursor-nwse-resize z-10 touch-none"
          title={t("video.resize")}
          data-no-swap
          onPointerDown={onResize}
          style={{ background: "linear-gradient(135deg, transparent 50%, rgba(255,255,255,.35) 50%)" }}
        />
      </div>
    </div>
  );
}

function BarBtn({
  title,
  onClick,
  disabled,
  danger,
  children,
}: {
  title: string;
  onClick: () => void;
  disabled?: boolean;
  danger?: boolean;
  children: React.ReactNode;
}) {
  return (
    <button
      title={title}
      disabled={disabled}
      onClick={onClick}
      className={`h-5 w-5 grid place-items-center rounded-sm hover:bg-raised disabled:opacity-35 ${danger ? "text-[#ef4444]" : "text-muted hover:text-fg"}`}
    >
      {children}
    </button>
  );
}
