// The gadget board window: gadgets popped out of the Fly view, plus any added
// here. Meant to live on its own monitor. Commands sent from its control
// panels ask through the same guard() and confirm dialog, in this window.
import { useEffect } from "react";
import { inTauri } from "../lib/core";
import { startFleetBridge } from "../lib/fleet";
import { trackBoardPosition } from "../lib/gadgetBoard";
import { AddGadgetButton, GadgetLayer } from "./Gadgets";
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
      <CockpitBar />
      <AddGadgetButton />
    </PopoutShell>
  );
}
