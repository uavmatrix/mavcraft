// Help page data: the keyboard shortcuts (the real bindings from App.tsx and
// the replay bar), external links from branding.toml, and the diagnostics
// text that "Report a problem" copies to the clipboard.
import branding from "../branding.json";
import { inTauri, core } from "./core";
import { isIOS, isMobile } from "./platform";
import { useLogs } from "./logs";
import { scrubText } from "./diag";
import { useApp } from "./store";

export type ShortcutGroup = "general" | "views" | "replay";

/** Dialog sections, in the order they are shown. */
export const SHORTCUT_GROUPS: ShortcutGroup[] = ["general", "views", "replay"];

export interface Shortcut {
  keys: string;
  label: string; // i18n key
  group: ShortcutGroup;
}

/** Keep in step with the key handler in windowKeys.ts and the replay bar. */
export const SHORTCUTS: Shortcut[] = [
  { keys: "⌘K / Ctrl K", label: "app.keys.palette", group: "general" },
  { keys: "?", label: "app.keys.shortcuts", group: "general" },
  { keys: "H", label: "app.keys.hud", group: "general" },
  { keys: "V", label: "app.keys.swap", group: "general" },
  { keys: "F11", label: "app.keys.fullscreen", group: "general" },
  { keys: "B", label: "app.keys.bookmark", group: "general" },
  { keys: "Esc", label: "app.keys.close", group: "general" },
  // Only pop-out windows (video, HUD, map…) take these, see lib/windowKeys.ts.
  { keys: "F", label: "app.keys.popFullscreen", group: "general" },
  { keys: "Esc", label: "app.keys.popLeave", group: "general" },
  { keys: "1–5", label: "app.keys.views", group: "views" },
  // Plan view only (components/plan/PlanHistory.tsx).
  { keys: "⌘Z / Ctrl Z", label: "planHistory.keyUndo", group: "views" },
  { keys: "⌘⇧Z / Ctrl Y", label: "planHistory.keyRedo", group: "views" },
  { keys: "Space", label: "app.keys.replayPlay", group: "replay" },
  { keys: "← →", label: "app.keys.replaySeek", group: "replay" },
  { keys: "[ ]", label: "app.keys.replaySpeed", group: "replay" },
  { keys: ", .", label: "app.keys.replayBookmarks", group: "replay" },
];

export interface HelpLink {
  id: "docs" | "forum" | "issues" | "store" | "support" | "privacy";
  label: string; // i18n key
  url: string;
}

/** What decides which links this app may show. */
export interface HelpLinkApp {
  mobile: boolean;
  ios: boolean;
  /** The Android app from Google Play (vite.config.ts sets it). */
  googlePlay: boolean;
}

const THIS_APP: HelpLinkApp = { mobile: isMobile, ios: isIOS, googlePlay: import.meta.env.GOOGLE_PLAY === true };

/**
 * Links with an empty value in branding.toml are left out. The App Store and
 * Google Play want the privacy policy in the app, and no link to a shop.
 */
export function helpLinks(app: HelpLinkApp = THIS_APP): HelpLink[] {
  const l = branding.links;
  const all: HelpLink[] = [
    { id: "docs", label: "help.docs", url: l.docs },
    { id: "forum", label: "help.forum", url: l.forum },
    { id: "issues", label: "help.issues", url: l.issues },
    { id: "store", label: "help.store", url: app.ios || app.googlePlay ? "" : l.store },
    { id: "support", label: "help.support", url: l.supportEmail ? `mailto:${l.supportEmail}` : "" },
    { id: "privacy", label: "help.privacy", url: app.mobile ? `${branding.website}/privacy-policy#mavcraft` : "" },
  ];
  return all.filter((x) => x.url);
}

/** Open an https or mailto link: the system browser inside the app, a new tab in dev. */
export async function openExternal(url: string): Promise<void> {
  if (inTauri) {
    try {
      await core.openUrl(url);
      return;
    } catch (e) {
      useApp.getState().toast("error", String(e));
      return;
    }
  }
  window.open(url, "_blank", "noopener");
}

function severityLabel(sev: number): string {
  if (sev <= 3) return "ERR ";
  if (sev === 4) return "WARN";
  return "INFO";
}

/** Plain text for a bug report. English on purpose: it is read by developers. */
export function buildDiagnostics(): string {
  const s = useApp.getState();
  const logPath = useLogs.getState().status?.path ?? "none";
  const v = s.settings;
  const lines = [
    `${branding.name} ${s.version?.version ?? "unknown"} (build ${s.version?.git || "unknown"})`,
    `Platform: ${navigator.platform || "unknown"}`,
    `User agent: ${navigator.userAgent}`,
    `Connection: ${s.connected ? s.linkUrl ?? "connected" : "not connected"}${s.demo ? " (simulator)" : ""}`,
    `Vehicle seen: ${s.vehicleSeen ? "yes" : "no"}`,
    `Armed: ${s.t ? (s.t.armed ? "yes" : "no") : "n/a"}`,
    `Telemetry log: ${logPath}`,
    `Language: ${document.documentElement.lang || navigator.language}`,
    `Window: ${window.innerWidth}×${window.innerHeight} @${window.devicePixelRatio}x, screen ${screen.width}×${screen.height}`,
    `View: ${s.view}, main: ${s.settings.mainView}`,
    `Video: ${v.videoUrl || "none"} (auto start ${v.videoAutoStart ? "on" : "off"}, find automatically ${v.videoAuto ? "on" : "off"}, decoder ${v.videoDecoder}, low latency ${v.videoLowLatency ? "on" : "off"})`,
    ...v.videoTiles.map((tile, i) => `Video tile ${i + 1}: ${tile.url}`),
    `WebCodecs: ${"VideoDecoder" in window ? "yes" : "no"}`,
    "",
    `Recent log (last ${Math.min(s.messages.length, 50)} status messages):`,
  ];
  const recent = s.messages.slice(-50);
  if (recent.length === 0) lines.push("  (none)");
  for (const m of recent) lines.push(`  [${severityLabel(m.severity)}] ${m.text}`);
  return scrubText(lines.join("\n"));
}

/** Copy diagnostics; returns false when the clipboard is not available. */
export async function copyDiagnostics(): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(buildDiagnostics());
    return true;
  } catch {
    return false;
  }
}
