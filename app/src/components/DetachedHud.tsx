// The HUD in its own window (opened from "Open HUD in a window"), for a second
// monitor. Right-click opens the same HUD and video menu as in the main
// window. F or a double-click toggles full screen, Esc leaves it.
import { Hud } from "./Hud";
import { openVideoMenu } from "./VideoMenu";
import { PopoutShell } from "./WindowShell";

export function DetachedHud() {
  return (
    <PopoutShell className="bg-black" dblFullscreen data-hud-window>
      <div className="absolute inset-0" onContextMenu={openVideoMenu}>
        <Hud mode="full" />
      </div>
    </PopoutShell>
  );
}
