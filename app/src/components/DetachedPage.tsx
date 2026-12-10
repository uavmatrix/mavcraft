// A Setup, Tools or Parameters page in its own window (right-click the page
// in the navigation > Open in new window; lib/pageWindows.ts). The page is the
// same component the main window shows, without the page list. Menus, the
// palette, the confirm dialog and toasts come from the shared window shell, so
// a write or a calibration started here asks for confirmation on this monitor.
import { useEffect } from "react";
import { inTauri } from "../lib/core";
import { startJoyBridge } from "../lib/joystick";
import { pageWindowTitle, type PageRef } from "../lib/pageWindows";
import { useApp } from "../lib/store";
import { ParamsView } from "../views/ParamsView";
import { SetupView, type SetupPage } from "../views/SetupView";
import { ToolsView } from "../views/ToolsView";
import { PopoutShell } from "./WindowShell";

export function DetachedPage({ page }: { page: PageRef }) {
  // The Setup page names differ on PX4: follow the vehicle in the title bar.
  const fw = useApp((s) => s.t?.firmware);
  useEffect(() => {
    document.title = pageWindowTitle(page);
  }, [page, fw]);
  // The joystick page shows the device state the joystick bridge keeps.
  useEffect(() => {
    if (inTauri && page.view === "setup" && page.page === "joystick") void startJoyBridge();
  }, [page]);

  return (
    // isolate: a page's map (log review, CAN bus) keeps Leaflet's z-indexes under the menus.
    <PopoutShell className="bg-bg text-fg overflow-hidden isolate" data-page-window={page.view === "params" ? "params" : `${page.view}:${page.page}`}>
      {page.view === "params" ? <ParamsView windowed /> : page.view === "tools" ? <ToolsView only={page.page} /> : <SetupView only={page.page as SetupPage} />}
    </PopoutShell>
  );
}
