// The Fly map in its own window (opened from the map's top-right button), for
// a monitor that only shows the map and the fleet flying on it. F toggles full
// screen, Esc leaves it (after closing an open menu). Menus, the palette and
// the confirm dialog come from the shared window shell, so commands from its
// right-click menus go through the same guard() as in the main window.
// Gadgets and groups can be added here as on the Fly view (+ Gadget, top
// right): they are kept as this window's (board "map") and come back each
// time the map pops out again.
import { useEffect, useRef, useState } from "react";
import { inTauri } from "../lib/core";
import { startFleetBridge } from "../lib/fleet";
import { startFollowBridge } from "../lib/follow";
import { joinMainWindow } from "../lib/mapWindow";
import { usePlacementRoot } from "../lib/placement";
import { isPhone } from "../lib/platform";
import { FlyMap } from "./FlyMap";
import { AddGadgetButton } from "./AddGadget";
import { GadgetLayer } from "./Gadgets";
import { TrafficBanner } from "./TrafficBanner";
import { TrafficPanel } from "./TrafficPanel";
import { View3DBar } from "./View3DBar";
import { PopoutShell } from "./WindowShell";

export function DetachedMap() {
  // The mission and the trails flown so far come from the main window first.
  const [ready, setReady] = useState(!inTauri);
  const root = useRef<HTMLDivElement>(null);
  usePlacementRoot(root, 0);

  useEffect(() => {
    if (!inTauri) return;
    void joinMainWindow()
      .catch(() => {})
      .then(() => {
        startFollowBridge(false);
        return startFleetBridge(true);
      })
      .finally(() => setReady(true));
  }, []);

  return (
    <PopoutShell rootRef={root} className="bg-bg overflow-hidden isolate" data-map-window>
      {ready && <FlyMap windowed />}
      {ready && <GadgetLayer />}
      {/* The app's top bar holds the 2D/3D chip; this window has none, so it is here, beside + Gadget and left of
          the full screen button. A phone keeps the map clear: no 2D/3D switch. */}
      {ready && (
        <div className="absolute end-[48px] top-2.5 z-670 flex items-start gap-1.5">
          {!isPhone && <View3DBar windowed />}
          <AddGadgetButton inline />
        </div>
      )}
      <TrafficBanner />
      <TrafficPanel />
    </PopoutShell>
  );
}
