// What every window has, so a feature added here works in the main window and
// in every pop-out (HUD, video streams, the Fly map, the gadget board, page
// windows):
//
// - SharedOverlays: right-click menus, the ⌘K palette, the confirm dialog that
//   guard() asks through, and toasts. A vehicle command sent from a pop-out
//   asks for confirmation in that window, on that monitor.
// - useWindowKeys: the same keyboard shortcuts everywhere (lib/windowKeys.ts).
// - useTheme: light or dark, following the setting from any window.
//
// PopoutShell wraps a pop-out's content in all of it. New overlays go into
// SharedOverlays (windowShell.test.ts checks that pop-outs use the shell).
import { useEffect, useRef, type ReactNode, type Ref } from "react";
import { inTauri } from "../lib/core";
import { startFlightBridge } from "../lib/flight";
import { watchArmed } from "../lib/armedWatch";
import { POPOUT } from "../lib/popout";
import { useApp } from "../lib/store";
import { usePlugins } from "../lib/plugins";
import { syncPluginLook } from "../lib/pluginContent";
import { keepMenusOffHeldControls } from "../lib/heldControl";
import { overlayOpen } from "../lib/windowBridge";
import { useModalFocus } from "../lib/modalFocus";
import { keyAction, swallowsKey, type KeyAction } from "../lib/windowKeys";
import { ShortcutsDialog } from "./ShortcutsDialog";
import { goView } from "../lib/calCancel";
import { AddCameraMenu } from "./AddCamera";
import { CommandPalette, swapView, toggleHud } from "./CommandPalette";
import { ArmFirstDialog } from "./ArmFirstDialog";
import { ConfirmDialog } from "./ConfirmDialog";
import { FleetOverlays } from "./FleetDialogs";
import { HudEditor } from "./HudEditor";
import { MapOverlays } from "./MapMenu";
import { PageMenu } from "./PageMenu";
import { SilenceMenu } from "./SilenceMenu";
import { SendersWarning } from "./SendersWarning";
import { Toasts } from "./Toasts";
import { VideoMenu } from "./VideoMenu";

/** Menus, dialogs and notices every window can open. */
export function SharedOverlays() {
  // Balloon and rocket flights: the HUD, gadgets and map of every window use them.
  useEffect(() => startFlightBridge(), []);
  // Armed state for safety alarms (pop up with pop-ups off, short silences only) in this window too.
  useEffect(() => watchArmed(), []);
  // A finger holding a stick or the gimbal pad still never opens a menu over the flight.
  useEffect(() => keepMenusOffHeldControls(document), []);
  useModalFocus();
  // Never the webview's own menu (Back, Refresh, Print) over a map, 2D or 3D:
  // places with a menu of their own open it, the rest of the map shows nothing.
  useEffect(() => {
    const onMenu = (e: MouseEvent) => {
      const el = e.target instanceof Element ? e.target : null;
      if (el?.closest(".leaflet-container, .cesium-widget") && !el.closest("input, textarea, [contenteditable]")) e.preventDefault();
    };
    document.addEventListener("contextmenu", onMenu);
    return () => document.removeEventListener("contextmenu", onMenu);
  }, []);
  return (
    <>
      <VideoMenu />
      <HudEditor />
      <SendersWarning />
      <AddCameraMenu />
      <FleetOverlays />
      <MapOverlays />
      <PageMenu />
      <SilenceMenu />
      <CommandPalette />
      <ShortcutsDialog />
      <ConfirmDialog />
      <ArmFirstDialog />
      <Toasts />
    </>
  );
}

export function useTheme() {
  const theme = useApp((s) => s.settings.theme);
  const key = useApp((s) => s.settings.pluginTheme);
  // A plugin theme counts only while its plugin runs (safe start, switched off, removed: the plain look).
  const plugin = usePlugins((s) => s.state);
  useEffect(() => {
    document.documentElement.classList.toggle("dark", theme === "dark");
  }, [theme]);
  // Its colours and style sheet: the main window decides and saves them, every
  // window shows the saved look (lib/themeBoot.ts, before the first paint too).
  useEffect(() => {
    if (!POPOUT) void syncPluginLook(key, plugin);
  }, [key, plugin]);
}

/** Toggle (or set) true full screen for this window. */
export async function toggleFullscreen(on?: boolean) {
  if (!inTauri) return;
  const { getCurrentWindow } = await import("@tauri-apps/api/window");
  const w = getCurrentWindow();
  await w.setFullscreen(on ?? !(await w.isFullscreen())).catch(() => {});
}

export function runKeyAction(a: KeyAction) {
  const s = useApp.getState();
  switch (a.kind) {
    case "palette":
      // The palette sits under the shortcuts dialog's backdrop, so close the dialog first.
      return s.set({ shortcutsOpen: false, paletteOpen: !s.paletteOpen });
    case "shortcuts":
      return s.set({ shortcutsOpen: !s.shortcutsOpen });
    case "fullscreen":
      return void toggleFullscreen();
    case "leaveFullscreen":
      return void toggleFullscreen(false);
    case "hud":
      return toggleHud();
    case "swap":
      return swapView();
    case "view":
      // In a pop-out this goes to the main window (lib/windowBridge.ts).
      return void (POPOUT ? s.set({ view: a.view }) : goView(a.view));
  }
}

/**
 * The shared shortcuts. `claim` sees each key first and returns true to keep
 * it (a window's own use of a key).
 */
export function useWindowKeys(claim?: (e: KeyboardEvent) => boolean) {
  const claimRef = useRef(claim);
  claimRef.current = claim;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      const target = e.target as HTMLElement | null;
      const inField = !!target?.closest?.("input, select, textarea");
      const s = useApp.getState();
      if (!inField && !s.paletteOpen && !e.metaKey && !e.ctrlKey && !e.altKey && claimRef.current?.(e)) return;
      const a = keyAction(e, { popout: POPOUT, inField, paletteOpen: s.paletteOpen, overlay: overlayOpen() });
      if (!a) return;
      if (swallowsKey(a)) e.preventDefault();
      runKeyAction(a);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
}

interface ShellProps {
  children: ReactNode;
  className?: string;
  /** A window's own use of a key, before the shared shortcuts. */
  claimKey?: (e: KeyboardEvent) => boolean;
  /** Double-click toggles full screen (HUD and video windows). */
  dblFullscreen?: boolean;
  rootRef?: Ref<HTMLDivElement>;
  [data: `data-${string}`]: boolean | string | undefined;
}

/** The frame of every pop-out window. */
export function PopoutShell({ children, className = "", claimKey, dblFullscreen, rootRef, ...data }: ShellProps) {
  useTheme();
  useWindowKeys(claimKey);
  return (
    <div ref={rootRef} className={`h-full relative ${className}`} {...data}>
      {/* Only the content: a double-click in a menu or dialog is not for the window. */}
      <div className="contents" onDoubleClick={dblFullscreen ? () => void toggleFullscreen() : undefined}>
        {children}
      </div>
      <SharedOverlays />
    </div>
  );
}
