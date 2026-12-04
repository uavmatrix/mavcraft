// The HUD in its own window (opened from "Open HUD in a window"), for a second
// monitor. F or a double-click toggles fullscreen.
import { useEffect } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { useApp } from "../lib/store";
import { Hud } from "./Hud";
import { Toasts } from "./Toasts";

export function DetachedHud() {
  const theme = useApp((s) => s.settings.theme);

  useEffect(() => {
    document.documentElement.classList.toggle("dark", theme === "dark");
  }, [theme]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "f" || e.key === "F") void toggleFullscreen();
      else if (e.key === "Escape") void getCurrentWindow().setFullscreen(false).catch(() => {});
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  return (
    <div className="h-full relative bg-black" onDoubleClick={() => void toggleFullscreen()}>
      <Hud mode="full" />
      <Toasts />
    </div>
  );
}

async function toggleFullscreen() {
  const w = getCurrentWindow();
  await w.setFullscreen(!(await w.isFullscreen())).catch(() => {});
}
