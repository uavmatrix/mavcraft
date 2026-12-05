// The gadget board window: gadgets popped out of the Fly view, plus any added
// here. Meant to live on its own monitor.
import { useEffect } from "react";
import { useApp } from "../lib/store";
import { trackBoardPosition } from "../lib/gadgetBoard";
import { AddGadgetButton, GadgetLayer } from "./Gadgets";
import { CockpitBar } from "./Cockpits";
import { Toasts } from "./Toasts";
import { ConfirmDialog } from "./ConfirmDialog";

export function GadgetBoard() {
  const theme = useApp((s) => s.settings.theme);
  useEffect(() => {
    document.documentElement.classList.toggle("dark", theme === "dark");
  }, [theme]);
  useEffect(() => {
    void trackBoardPosition();
  }, []);
  return (
    <div className="h-full relative bg-bg overflow-hidden" data-gadget-board>
      <GadgetLayer />
      <CockpitBar />
      <AddGadgetButton />
      <Toasts />
      {/* Commands sent from this window (control panels) ask here, through the same guard. */}
      <ConfirmDialog />
    </div>
  );
}
