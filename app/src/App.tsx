import { useEffect, useState, type CSSProperties } from "react";
import { SharedOverlays, useTheme, useWindowKeys } from "./components/WindowShell";
import { PluginServices } from "./components/PluginServices";
import { PluginProposals } from "./components/PluginProposals";
import { Drawer, DrawerTabs } from "./components/Drawers";
import { isFullPage, StatusBar, STATUS_BAR_H } from "./components/StatusBar";
import { Rail } from "./components/Rail";
import { TouchRail } from "./components/TouchRail";
import { UpdateNotice } from "./components/UpdateNotice";
import { TopBar } from "./components/TopBar";
import { REPLAY_BAR_H, ReplayBar } from "./components/ReplayBar";
import { startLogsBridge, useLogs } from "./lib/logs";
import { startPreflight } from "./lib/preflight";
import { inTauri } from "./lib/core";
import { isMobile } from "./lib/platform";
import { applyCot, applyGroundStationOrSay } from "./lib/groundStation";
import { startFollowBridge } from "./lib/follow";
import { startRemoteIdBridge } from "./lib/remoteId";
import { startSigning } from "./lib/signing";
import { startHighLatency } from "./lib/highLatency";
import { startStreamRates } from "./lib/streamRates";
import { live, useApp } from "./lib/store";
import { startKnownDrones } from "./lib/knownDrones";
import { startStartScreen, useStartShown } from "./lib/startScreen";
import { FlyView } from "./views/FlyView";
import { StartView } from "./views/StartView";
import { ParamsView } from "./views/ParamsView";
import { PlanView } from "./views/PlanView";
import { SetupView } from "./views/SetupView";
import { ToolsView } from "./views/ToolsView";
import { PluginsView } from "./views/PluginsView";
import { PluginInstallDialog } from "./components/PluginInstall";
import { ReplacedView, useReplacement } from "./components/PluginView";
import { SafetyLayer } from "./components/SafetyLayer";
import { startPlugins } from "./lib/plugins";
import { startToolsBridge } from "./lib/tools";
import { startUavcastLinkListener } from "./lib/uavcastLink";
import { startJoyBridge } from "./lib/joystick";
import { startFleetBridge } from "./lib/fleet";
import { startAlerts } from "./lib/alertsBridge";
import { startSubWatch } from "./lib/sub";
import { startEnergyLearning } from "./lib/energyLearn";
import { startWarnRules } from "./lib/warnRulesBridge";
import { startLogbook } from "./lib/logbook";
import { startBatteryLog } from "./lib/battery";
import { startMissionResume } from "./lib/missionResumeBridge";
import { startPlanHome } from "./lib/planHome";
import { startVehicleMission } from "./lib/vehicleMission";
import { startVideoFollow } from "./lib/videoFollow";
import { BetaNotice } from "./components/BetaNotice";
import { ShareVideoKeeper } from "./components/ShareVideoKeeper";
import { AppRoot } from "./lib/planDock";
import { useReviewFull } from "./lib/reviewLayout";
import { startOpenedFiles } from "./lib/openedFiles";
import i18n from "./i18n";
import { errorText } from "./lib/actions";
import { startAgentControl } from "./lib/agentControl";
import { startPluginFlight } from "./lib/pluginFlight";

export function App() {
  const view = useApp((s) => s.view);
  const replaying = useLogs((s) => !!s.replay);
  const replaced = useReplacement(view);

  useEffect(() => {
    if (inTauri) {
      void startLogsBridge();
      void applyGroundStationOrSay();
      if (useApp.getState().settings.cotOut) {
        // A saved target that no longer resolves: turn it off and say why,
        // as the drawer does, rather than show it on with nothing sent.
        applyCot().catch((e) => {
          const s = useApp.getState();
          s.setSettings({ cotOut: false });
          s.toast("error", i18n.t("cot.error", { error: errorText(e) }));
        });
      }
      startSigning();
      startStreamRates();
      startHighLatency();
      startAgentControl();
      startPluginFlight();
      startPlugins();
    }
    startPreflight();
  }, []);

  useTheme();
  // ⌘K, F11, H, V and 1-5: the same in every window (components/WindowShell.tsx).
  useWindowKeys();

  // A `uavcast-link:` deep link fills the Add-vehicle panel with a Connect ID
  // for the user to review and confirm; it never connects on its own.
  useEffect(() => startUavcastLinkListener(), []);
  // Tools listen from the start: logs can download after landing on any view.
  useEffect(() => void startToolsBridge(), []);
  // The top bar shows joystick state on every view.
  useEffect(() => void startJoyBridge(), []);
  useEffect(() => {
    if (inTauri) void startFleetBridge();
  }, []);
  // Your position, follow-me and trackers: the map and the fleet list show them.
  useEffect(() => startFollowBridge(true), []);
  // Remote ID: the operator's setup goes to the core, which sends it to vehicles.
  useEffect(() => startRemoteIdBridge(), []);
  useEffect(() => startAlerts(), []);
  useEffect(() => startSubWatch(), []);
  useEffect(() => void startEnergyLearning(), []);
  useEffect(() => startWarnRules(), []);
  // The logbook feeds the Preflight service-due row and the Tools dot, page open or not.
  useEffect(() => startLogbook(), []);
  // The battery logbook notes every smart pack seen and counts its flights.
  useEffect(() => startBatteryLog(() => (live.t?.sysid ? { sysid: live.t.sysid, armed: live.t.armed } : null), () => !!useLogs.getState().replay), []);
  // The Start screen shows the drones connected before.
  useEffect(() => startKnownDrones(), []);
  useEffect(() => startStartScreen(), []);
  useEffect(() => startMissionResume(), []);
  useEffect(() => startVehicleMission(), []);
  useEffect(() => startPlanHome(), []);
  // The video under the HUD follows the active vehicle to its camera.
  useEffect(() => startVideoFollow(), []);
  // Logs and missions opened from Explorer/Finder ("Open with MavCraft").
  useEffect(() => {
    if (inTauri) void startOpenedFiles();
  }, []);

  // The Plan view portals its mission dock here, in front of the drawers.
  const [root, setRoot] = useState<HTMLDivElement | null>(null);
  // Full-page views have no right tab rail: the status bar at the bottom opens the flight
  // drawers there, so --rail-w is 0 for everything inside (drawer, toasts, replay bar).
  const start = useStartShown() && !replaced;
  const fullPage = isFullPage(view) || start;
  // Phones and tablets have neither: their drawers open from the More page of the left rail.
  const edge = isMobile ? undefined : fullPage ? <StatusBar /> : <DrawerTabs />;
  const reviewFull = useReviewFull((s) => s.on) && view === "tools" && !replaced;

  return (
    <AppRoot.Provider value={root}>
      <div ref={setRoot} className="h-full relative" style={fullPage && !isMobile ? ({ "--rail-w": "0px", "--status-h": `${STATUS_BAR_H}px` } as CSSProperties) : undefined}>
        {isMobile ? <TouchRail /> : <Rail />}
        <TopBar />
        {/* isolate: keeps Leaflet's high z-indexes (400-1000) from covering the drawers.
            Full pages run to the window's edge and stop above the status bar. Fly keeps
            its floating cards clear of the rail and lets only its map run under it. */}
        <main
          // Log review in full screen covers the bars and drawers; alarms, menus and dialogs still come on top.
          className={`absolute isolate ${reviewFull ? "inset-0 z-40" : `start-[52px] top-[38px] ${fullPage ? "end-0" : "end-(--rail-w)"}`}`}
          style={reviewFull ? undefined : { bottom: `calc(${replaying ? REPLAY_BAR_H : 0}px + var(--status-h))` }}
        >
          {/* A plugin the pilot picked can stand in for a built-in view (lib/pluginViews.ts). */}
          {replaced ? (
            <ReplacedView key={`${replaced.view}/${replaced.m.id}`} rep={replaced} />
          ) : (
            <>
              {view === "fly" && (start ? <StartView /> : <FlyView />)}
              {view === "plan" && <PlanView />}
              {view === "setup" && <SetupView />}
              {view === "params" && <ParamsView />}
              {view === "tools" && <ToolsView />}
            </>
          )}
          {view === "plugins" && <PluginsView />}
        </main>
        {/* Off Fly (or Fly shown by a plugin), a share, a live stream or the HUD output keeps its video running off screen. */}
        {(view !== "fly" || replaced || start) && <ShareVideoKeeper />}
        <ReplayBar />
        {/* App drawers open from the left navigation, flight drawers from the right rail. */}
        <Drawer side="left" />
        {edge}
        <Drawer side="right" />
        <SharedOverlays />
        <PluginServices />
        <PluginProposals />
        <UpdateNotice />
        <BetaNotice />
        <PluginInstallDialog />
        {/* Last and on top: what no theme or plugin view can hide. */}
        <SafetyLayer />
      </div>
    </AppRoot.Provider>
  );
}

