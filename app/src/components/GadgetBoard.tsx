// The gadget board window: gadgets popped out of the Fly view, plus any added
// here. Meant to live on its own monitor. Commands sent from its control
// panels ask through the same guard() and confirm dialog, in this window.
import { useEffect } from "react";
import { inTauri } from "../lib/core";
import { startFleetBridge } from "../lib/fleet";
import { trackBoardPosition } from "../lib/gadgetBoard";
import { AddGadgetButton } from "./AddGadget";
import { GadgetLayer } from "./Gadgets";
import { CockpitBar } from "./Cockpits";
import { PopoutShell } from "./WindowShell";

export function GadgetBoard() {
  useEffect(() => {
    void trackBoardPosition();
    // The fleet, read only: control panel buttons (Speed) and gadgets that act
    // on or show the fleet need its list here as in the Fly view.
    if (inTauri) void startFleetBridge(true).catch(() => {});
  }, []);
  return (
    <PopoutShell className="bg-bg overflow-hidden" data-gadget-board>
      <GadgetLayer />
      {/* One row, so nothing covers Save in a narrow window. */}
      <div className="@container absolute inset-x-2.5 top-2.5 z-640 pointer-events-none">
        <div className="flex items-start justify-between gap-1.5 *:pointer-events-auto">
          <CockpitBar />
          <AddGadgetButton inline />
        </div>
      </div>
    </PopoutShell>
  );
}
