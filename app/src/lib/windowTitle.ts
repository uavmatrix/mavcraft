// A pop-out window's title bar (taskbar, window switcher): what it shows, then
// the app, like "Map · <app name>", so every window of the app reads the same.
import branding from "../branding.json";

export function windowTitle(what: string): string {
  const name = what.trim();
  return name ? `${name} · ${branding.name}` : branding.name;
}
