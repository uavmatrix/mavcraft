// The gadget board window: gadgets popped out of the Fly view, plus any added
// here. Meant to live on its own monitor. Commands sent from its control
// panels ask through the same guard() and confirm dialog, in this window.
import { useEffect } from "react";
import { trackBoardPosition } from "../lib/gadgetBoard";
import { AddGadgetButton, GadgetLayer } from "./Gadgets";
import { CockpitBar } from "./Cockpits";
import { PopoutShell } from "./WindowShell";

export function GadgetBoard() {
  useEffect(() => {
    void trackBoardPosition();
  }, []);
  return (
    <PopoutShell className="bg-bg overflow-hidden" data-gadget-board>
      <GadgetLayer />
      <CockpitBar />
      <AddGadgetButton />
    </PopoutShell>
  );
}
