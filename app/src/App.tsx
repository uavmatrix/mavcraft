import { SendersWarning } from "./components/SendersWarning";
import { useEffect } from "react";
import { CommandPalette, swapView, toggleHud } from "./components/CommandPalette";
import { Drawer, DrawerTabs } from "./components/Drawers";
import { Rail } from "./components/Rail";
import { UpdateNotice } from "./components/UpdateNotice";
import { Toasts } from "./components/Toasts";
import { VideoMenu } from "./components/VideoMenu";
import { AddCameraMenu } from "./components/AddCamera";
import { TopBar } from "./components/TopBar";
import { REPLAY_BAR_H, ReplayBar } from "./components/ReplayBar";
import { startLogsBridge, useLogs } from "./lib/logs";
import { startPreflight } from "./lib/preflight";
import { inTauri } from "./lib/core";
import { applyGroundStation } from "./lib/groundStation";
import { startSigning } from "./lib/signing";
import { startStreamRates } from "./lib/streamRates";
import { useApp, type View } from "./lib/store";
import { FlyView } from "./views/FlyView";
import { ParamsView } from "./views/ParamsView";
import { PlanView } from "./views/PlanView";
import { SetupView } from "./views/SetupView";
import { ToolsView } from "./views/ToolsView";
import { startToolsBridge } from "./lib/tools";
import { startJoyBridge } from "./lib/joystick";
import { startFleetBridge } from "./lib/fleet";
import { startAlerts } from "./lib/alertsBridge";
import { FleetOverlays } from "./components/FleetDialogs";
import { MapOverlays } from "./components/MapMenu";
import { ConfirmDialog } from "./components/ConfirmDialog";
import { BetaNotice } from "./components/BetaNotice";

const VIEWS: View[] = ["fly", "plan", "setup", "params", "tools"];

export function App() {
  const view = useApp((s) => s.view);
  const theme = useApp((s) => s.settings.theme);
  const replaying = useLogs((s) => !!s.replay);

  useEffect(() => {
    if (inTauri) {
      void startLogsBridge();
      void applyGroundStation().catch(() => {});
      startSigning();
      startStreamRates();
    }
    startPreflight();
  }, []);

  useEffect(() => {
    document.documentElement.classList.toggle("dark", theme === "dark");
  }, [theme]);

  // Tools listen from the start: logs can download after landing on any view.
  useEffect(() => void startToolsBridge(), []);
  // The top bar shows joystick state on every view.
  useEffect(() => void startJoyBridge(), []);
  useEffect(() => {
    if (inTauri) void startFleetBridge();
  }, []);
  useEffect(() => startAlerts(), []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const s = useApp.getState();
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        s.set({ paletteOpen: !s.paletteOpen });
        return;
      }
      if (e.key === "F11") {
        // True full screen (no title bar or taskbar); the app opens maximized.
        e.preventDefault();
        if (inTauri) void toggleFullscreen();
        return;
      }
      const target = e.target as HTMLElement;
      if (s.paletteOpen || target.closest("input, select, textarea") || e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === "h" || e.key === "H") toggleHud();
      else if (e.key === "v" || e.key === "V") swapView();
      else if (/^[1-5]$/.test(e.key)) s.set({ view: VIEWS[Number(e.key) - 1] });
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  return (
    <div className="h-full relative">
      <Rail />
      <TopBar />
      {/* isolate: keeps Leaflet's high z-indexes (400-1000) from covering the drawers */}
      <main className="absolute left-[52px] right-(--rail-w) top-[38px] bottom-0 isolate" style={replaying ? { bottom: REPLAY_BAR_H } : undefined}>
        {view === "fly" && <FlyView />}
        {view === "plan" && <PlanView />}
        {view === "setup" && <SetupView />}
        {view === "params" && <ParamsView />}
        {view === "tools" && <ToolsView />}
      </main>
      <ReplayBar />
      {/* App drawers open from the left navigation, flight drawers from the right rail. */}
      <Drawer side="left" />
      <DrawerTabs />
      <Drawer side="right" />
      <VideoMenu />
      <SendersWarning />
      <AddCameraMenu />
      <FleetOverlays />
      <MapOverlays />
      <CommandPalette />
      <ConfirmDialog />
      <Toasts />
      <UpdateNotice />
      <BetaNotice />
    </div>
  );
}

async function toggleFullscreen() {
  const { getCurrentWindow } = await import("@tauri-apps/api/window");
  const w = getCurrentWindow();
  await w.setFullscreen(!(await w.isFullscreen())).catch(() => {});
}
