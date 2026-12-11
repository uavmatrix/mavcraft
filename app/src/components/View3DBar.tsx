// The 2D/3D chip for the Fly and Plan maps, shown in the app's top bar.
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Box, Check, ChevronDown, Layers, Map as MapIcon, Mountain, Move3d } from "lucide-react";
import { CAMERAS, useMap3d } from "../lib/map3d";
import { useApp } from "../lib/store";
import { useBlocker } from "../lib/placement";

/**
 * The 2D/3D switch, the 3D camera modes (Fly) and the 3D sources, as one chip
 * glued into the app's top bar ("3D · Follow | ×1.0 · OSM buildings") with a
 * menu dropping down from it. The map's own window has no top bar: there it floats top right.
 */
export function View3DBar({ editable = false, windowed = false }: { editable?: boolean; windowed?: boolean }) {
  const { t } = useTranslation();
  const on = useMap3d((p) => (editable ? p.plan : p.fly));
  const camera = useMap3d((p) => p.camera);
  const exaggeration = useMap3d((p) => p.exaggeration);
  const buildings = useMap3d((p) => p.buildings);
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  // Only the floating copy in the map window takes room from the map.
  useBlocker(windowed ? "view3d" : "view3dTop", windowed ? box : NO_BOX);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => !box.current?.contains(e.target as Node) && setOpen(false);
    // Capture phase + preventDefault: the first Esc only closes this menu, so the
    // window shortcuts (full screen in the map window) leave it alone.
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      setOpen(false);
    };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [open]);
  const set = (v: boolean) => useMap3d.getState().set(editable ? { plan: v } : { fly: v });
  const openLayers = () => {
    setOpen(false);
    useApp.getState().set({ drawer: "map" });
  };
  const sources = t("map3d.chip", { x: exaggeration.toFixed(1), b: t(`map3d.buildingsShort.${buildings}`) });
  const label = on ? (editable ? "3D" : `3D · ${t(`map3d.camera.${camera}`)}`) : "2D";
  // Top bar: the same size and look as its other chips. Map window: a map button.
  const chip = windowed ? "h-7 rounded-md bg-panel/90 border border-line shadow-[0_4px_14px_rgba(0,0,0,.35)]" : "h-[22px] rounded-[5px] bg-raised";
  return (
    <div ref={box} className={`${windowed ? "absolute end-[48px] top-2.5 z-640" : "relative shrink-0"} flex items-center text-xs`} dir="ltr" data-view3d>
      <div className={`${chip} inline-flex items-stretch overflow-hidden whitespace-nowrap`}>
        <button
          type="button"
          className={`inline-flex items-center gap-1.5 px-2 hover:bg-line ${open ? "bg-line" : ""}`}
          title={t("map3d.switchTitle")}
          aria-expanded={open}
          aria-haspopup="menu"
          onClick={() => setOpen(!open)}
          data-testid="view3d-chip"
        >
          {on ? <Box size={12} className="text-primary" /> : <MapIcon size={12} className="text-muted" />}
          <span className="text-fg">{label}</span>
          <ChevronDown size={11} className={`text-muted transition-transform ${open ? "rotate-180" : ""}`} />
        </button>
        {on && (
          <button type="button" className={`${windowed ? "inline-flex" : "hidden xl:inline-flex"} items-center gap-1 px-2 border-s border-line/80 text-muted num hover:bg-line hover:text-fg`} title={t("map3d.layersTitle")} onClick={openLayers}>
            <Mountain size={11} />
            {sources}
          </button>
        )}
      </div>
      {open && (
        <div role="menu" className="absolute end-0 top-full mt-2 w-[260px] panel p-1.5 text-[12.5px] flex flex-col gap-1 z-[1000] shadow-2xl">
          <div className="seg h-7 w-full">
            <button data-on={!on} onClick={() => set(false)} className="flex-1 px-2.5">
              2D
            </button>
            <button data-on={on} onClick={() => set(true)} className="flex-1 px-2.5 flex items-center justify-center gap-1">
              <Box size={12} /> 3D
            </button>
          </div>
          {on && !editable && (
            <>
              <div className="px-1.5 pt-1 text-[10px] font-semibold uppercase tracking-wider text-dim">{t("map3d.cameraTitle")}</div>
              {CAMERAS.map((c) => (
                <button
                  key={c}
                  role="menuitemradio"
                  aria-checked={camera === c}
                  className={`w-full flex flex-col items-start px-2 py-1 rounded text-start hover:bg-raised ${camera === c ? "bg-raised" : ""}`}
                  onClick={() => {
                    useMap3d.getState().set({ camera: c });
                    setOpen(false);
                  }}
                >
                  <span className={`flex items-center gap-1.5 ${camera === c ? "text-primary font-semibold" : ""}`}>
                    <Check size={12} className={camera === c ? "" : "invisible"} />
                    {t(`map3d.camera.${c}`)}
                  </span>
                  <span className="ps-[18px] text-[11px] text-muted leading-tight">{t(`map3d.cameraHelp.${c}`)}</span>
                </button>
              ))}
            </>
          )}
          {on && editable && (
            <div className="px-2 py-1 text-[11px] text-muted leading-snug flex gap-1.5">
              <Move3d size={12} className="shrink-0 mt-px" /> {t("map3d.dragHint")}
            </div>
          )}
          {on && (
            <button className="w-full flex items-center gap-2 px-2 py-1.5 rounded text-start hover:bg-raised border-t border-line mt-0.5" title={t("map3d.layersTitle")} onClick={openLayers}>
              <Layers size={13} className="shrink-0" />
              <span className="flex flex-col leading-tight">
                {t("map3d.layers")}
                <span className="text-[11px] text-muted num">{sources}</span>
              </span>
            </button>
          )}
        </div>
      )}
    </div>
  );
}

/** useBlocker needs a ref; the top bar copy measures nothing. */
const NO_BOX = { current: null };
