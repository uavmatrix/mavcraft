// The Fly map in its own window (opened from the map's top-right button), for
// a monitor that only shows the map and the fleet flying on it. F toggles full
// screen, Esc leaves it. Commands from its right-click menus go through the
// same guard() as in the main window, so this window renders the confirm dialog.
import { useEffect, useRef, useState } from "react";
import { inTauri } from "../lib/core";
import { startFleetBridge, useFleet } from "../lib/fleet";
import { joinMainWindow } from "../lib/mapWindow";
import { useMapTools } from "../lib/mapTools";
import { usePlacementRoot } from "../lib/placement";
import { useApp } from "../lib/store";
import { ConfirmDialog } from "./ConfirmDialog";
import { FleetOverlays } from "./FleetDialogs";
import { FlyMap, toggleWindowFullscreen } from "./FlyMap";
import { MapOverlays } from "./MapMenu";
import { Toasts } from "./Toasts";
import { TrafficBanner } from "./TrafficBanner";
import { TrafficPanel } from "./TrafficPanel";

export function DetachedMap() {
  const theme = useApp((s) => s.settings.theme);
  // The mission and the trails flown so far come from the main window first.
  const [ready, setReady] = useState(!inTauri);
  const root = useRef<HTMLDivElement>(null);
  usePlacementRoot(root, 0);

  useEffect(() => {
    document.documentElement.classList.toggle("dark", theme === "dark");
  }, [theme]);

  useEffect(() => {
    if (!inTauri) return;
    void joinMainWindow()
      .catch(() => {})
      .then(() => startFleetBridge(true))
      .finally(() => setReady(true));
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement;
      if (target.closest("input, select, textarea") || e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === "f" || e.key === "F" || e.key === "F11") {
        e.preventDefault();
        void toggleWindowFullscreen();
      } else if (e.key === "Escape" && !menuOpen()) void toggleWindowFullscreen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  return (
    <div ref={root} className="h-full relative bg-bg overflow-hidden isolate" data-map-window>
      {ready && <FlyMap windowed />}
      <TrafficBanner />
      <TrafficPanel />
      <FleetOverlays />
      <MapOverlays />
      <Toasts />
      <ConfirmDialog />
    </div>
  );
}

/** Esc closes an open menu or dialog first, and only then leaves full screen. */
function menuOpen() {
  const m = useMapTools.getState();
  const f = useFleet.getState();
  return !!(m.menu || m.coords || m.poiAt || m.measureFrom || f.menu || f.dialog || f.pairOpen);
}
