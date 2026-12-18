// A Setup, Tools or Parameters page (or the Fly view's Messages or Fleet panel or telemetry strip) in its own window (right-click the page
// in the navigation > Open in new window; lib/pageWindows.ts). The page is the
// same component the main window shows, without the page list. Menus, the
// palette, the confirm dialog and toasts come from the shared window shell, so
// a write or a calibration started here asks for confirmation on this monitor.
import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { ArrowLeft } from "lucide-react";
import { inTauri } from "../lib/core";
import { startFleetBridge } from "../lib/fleet";
import { startFollowBridge } from "../lib/follow";
import { startJoyBridge } from "../lib/joystick";
import { backHome, samePage, shownPage, usePageNav } from "../lib/pageNav";
import { pageKey, pageTitle, pageWindowTitle, type PageRef } from "../lib/pageWindows";
import { useApp } from "../lib/store";
import { ParamsView } from "../views/ParamsView";
import { SetupView } from "../views/SetupView";
import { ToolsView } from "../views/ToolsView";
import { SLIM } from "../lib/slimToasts";
import { AlarmStrip } from "./AlarmStrip";
import { FleetPanel } from "./FleetPanel";
import { TelemetryStrip } from "../views/FlyView";
import { Messages } from "./Messages";
import { PopoutShell } from "./WindowShell";

// A link on the page to another page opens it here (lib/pageNav.ts); a bar
// at the top goes back to the page the window was opened for.

/** Review is what a log on the Logs page opens into, with its own "Logs" button back. */
const isLogsReview = (home: PageRef, shown: PageRef) =>
  home.view === "tools" && shown.view === "tools" && ((home.page === "logs" && shown.page === "review") || (home.page === "review" && shown.page === "logs"));

export function DetachedPage({ page: home }: { page: PageRef }) {
  const { t } = useTranslation();
  const page = shownPage(home, usePageNav((s) => s.shown));
  const paramFilter = usePageNav((s) => s.paramFilter);
  const filterSeq = usePageNav((s) => s.seq);
  const away = !samePage(page, home) && !isLogsReview(home, page);
  // The Setup page names differ on PX4: follow the vehicle in the title bar.
  const fw = useApp((s) => s.t?.firmware);
  useEffect(() => {
    document.title = pageWindowTitle(page);
  }, [page, fw]);
  // The joystick page shows the device state the joystick bridge keeps.
  useEffect(() => {
    if (inTauri && page.view === "setup" && page.page === "joystick") void startJoyBridge();
  }, [page]);

  // The Fleet panel watches the fleet as the Fly map window does; the main window owns pairing.
  // Setup, Parameters and Tools windows watch it too: their selector names the drone they act on.
  // Messages too: Active now drops a PreArm refusal once that drone is armed, active or not.
  useEffect(() => {
    if (!inTauri) return;
    if (home.view === "fleet") startFollowBridge(false);
    void startFleetBridge(true).catch(() => {});
  }, [home]);

  return (
    // isolate: a page's map (log review, CAN bus) keeps Leaflet's z-indexes under the menus.
    <PopoutShell className="bg-bg text-fg overflow-hidden isolate flex flex-col" data-page-window={pageKey(home)}>
      {away && (
        <div className="h-8 shrink-0 flex items-center gap-2 px-2 border-b border-line bg-panel text-[12px]" data-page-shown={pageKey(page)}>
          <button className="btn btn-ghost h-6 px-2" onClick={() => void backHome(home)} title={t("pageWindow.backTip")}>
            <ArrowLeft size={13} aria-hidden /> {pageTitle(home)}
          </button>
          <span className="text-dim">/</span>
          <span className="text-fg">{pageTitle(page)}</span>
        </div>
      )}
      <div className="relative flex-1 min-h-0">
        {page.view === "messages" ? (
          <Messages windowed />
        ) : page.view === "fleet" ? (
          <FleetPanel windowed />
        ) : page.view === "telemetry" ? (
          <TelemetryStrip windowed />
        ) : page.view === "params" ? (
          <ParamsView windowed filter={paramFilter ?? undefined} filterSeq={filterSeq} />
        ) : page.view === "tools" ? (
          <ToolsView only={page.page} />
        ) : (
          <SetupView only={page.page} />
        )}
      </div>
      {/* Small panel windows: alarms under the rows instead of pop-ups over them. */}
      {SLIM && <AlarmStrip />}
    </PopoutShell>
  );
}
