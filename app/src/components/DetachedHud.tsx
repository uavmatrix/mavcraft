// The HUD in its own window (opened from "Open HUD in a window"), for a second
// monitor. Right-click opens the same HUD and video menu as in the main
// window. F or a double-click toggles full screen, Esc leaves it.
import { useEffect } from "react";
import { inTauri } from "../lib/core";
import { startFleetBridge } from "../lib/fleet";
import { Hud } from "./Hud";
import { openVideoMenu } from "./VideoMenu";
import { PopoutShell } from "./WindowShell";

export function DetachedHud() {
  // The fleet, read only: with two or more drones the HUD names the one it shows (and its pin).
  useEffect(() => {
    if (inTauri) void startFleetBridge(true).catch(() => {});
  }, []);
  return (
    <PopoutShell className="bg-black" dblFullscreen data-hud-window>
      <div className="absolute inset-0" onContextMenu={openVideoMenu}>
        <Hud mode="full" />
      </div>
    </PopoutShell>
  );
}
