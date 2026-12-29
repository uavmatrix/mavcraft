// High latency (satellite) links: which links the user marked, kept in
// settings.highLatencyLinks by URL and handed to the core, and their byte
// counters for the Connections drawer and the top bar's Satellite chip.
import { create } from "zustand";
import i18n from "../i18n";
import { core, type HighLatencyLink } from "./core";
import { useFleet } from "./fleet";
import { endLinkLoss } from "./messageLog";
import { guarded } from "./safety";
import { useApp } from "./store";
import { isolate } from "./bidi";

export function isHighLatency(url: string): boolean {
  return (useApp.getState().settings.highLatencyLinks ?? []).includes(url);
}

/** Mark a link as high latency (satellite), or back to a normal link. */
export function setHighLatency(url: string, on: boolean) {
  const app = useApp.getState();
  const list = (app.settings.highLatencyLinks ?? []).filter((u) => u !== url);
  app.setSettings({ highLatencyLinks: on ? [...list, url] : list });
}

/**
 * The link menu's switch. A marked link carries commands only: the heartbeat
 * stops going out on it at once, and a vehicle that hears the ground station
 * only there runs into its GCS failsafe a few seconds later. So marking a
 * link asks first while a vehicle on it is armed. Unmarking never asks: it
 * brings the heartbeat back. Resolves false when the user cancels.
 */
export function toggleHighLatency(url: string): Promise<boolean> {
  const on = !isHighLatency(url);
  const armed = on && useFleet.getState().vehicles.some((v) => v.link === url && v.armed);
  return guarded({ kind: "satelliteLink" }, armed, () => setHighLatency(url, on));
}

export const useHighLatency = create<{ links: HighLatencyLink[] }>(() => ({ links: [] }));

/** The counters of one high latency link, if it is one. */
export function hlLinkFor(links: HighLatencyLink[], url: string): HighLatencyLink | undefined {
  return links.find((l) => l.url === url);
}

/** "812 B", "3.4 kB", "1.2 MB". */
export function formatBytes(n: number): string {
  if (n < 1000) return isolate(`${n} B`);
  if (n < 1_000_000) return isolate(`${(n / 1000).toFixed(n < 10_000 ? 1 : 0)} kB`);
  return isolate(`${(n / 1_000_000).toFixed(1)} MB`);
}

/** Bytes both ways on a link. */
export function totalBytes(l: Pick<HighLatencyLink, "rx_bytes" | "tx_bytes">): number {
  return l.rx_bytes + l.tx_bytes;
}

/**
 * What a high latency link is doing, for its row: sending (`vehicles` are on
 * it now; `s` is the age of the last update in seconds), or standing by (the
 * vehicle's other link is fine, so the modem stays quiet). The core calls it
 * active for a minute after the last update, also once the vehicle is back on
 * its other link.
 */
export function hlState(l: HighLatencyLink | undefined, vehicles: number): { key: "active" | "standby"; s: number } {
  if (vehicles > 0 && l?.open && l.active && l.hl2_age_ms != null) return { key: "active", s: Math.round(l.hl2_age_ms / 1000) };
  return { key: "standby", s: 0 };
}

/** What the satellite toast last said, for one vehicle. */
export interface HlSeen {
  sys: number | null;
  on: boolean;
}

/**
 * Whether to tell the user that the active vehicle moved to or off the
 * satellite link. A switch to another vehicle resets silently, and "back on
 * the main link" waits until telemetry is actually flowing again (a vehicle
 * lost on both links is not "back").
 */
export function hlToast(
  prev: HlSeen,
  now: { sys: number | null; on: boolean; flowing: boolean },
): { seen: HlSeen; toast: "on" | "off" | null } {
  if (now.sys !== prev.sys) return { seen: { sys: now.sys, on: now.on }, toast: null };
  if (now.on === prev.on) return { seen: prev, toast: null };
  if (now.on) return { seen: { sys: now.sys, on: true }, toast: "on" };
  if (!now.flowing) return { seen: prev, toast: null };
  return { seen: { sys: now.sys, on: false }, toast: "off" };
}

let started = false;

/** Main window: hand the marked links to the core, and poll the counters while there are any. */
export function startHighLatency() {
  if (started) return;
  started = true;
  const sync = (urls: string[]) => void core.setHighLatencyLinks(urls).catch(() => {});
  sync(useApp.getState().settings.highLatencyLinks ?? []);
  let seen: HlSeen = { sys: null, on: false };
  useApp.subscribe((s, p) => {
    if (s.settings.highLatencyLinks !== p.settings.highLatencyLinks) sync(s.settings.highLatencyLinks ?? []);
    // The active vehicle moved to (or off) the satellite link: say so once.
    if (!s.t) return;
    const r = hlToast(seen, {
      sys: s.t.sysid,
      on: !!s.t.high_latency,
      flowing: !s.telemetryStale && !s.vehicleLost,
    });
    seen = r.seen;
    if (r.toast === "on") s.toast("warn", i18n.t("highLatency.toastOn"), { sysid: s.t.sysid, linkLoss: "satellite" });
    if (r.toast === "off") s.toast("info", i18n.t("highLatency.toastOff"));
  });
  // Back on its main link: that message is over, also when another vehicle is the active one by then.
  useFleet.subscribe((f, p) => {
    if (f.vehicles === p.vehicles) return;
    for (const v of f.vehicles) if (v.health === "ok" && !v.high_latency) endLinkLoss(v.sysid, "satellite");
  });
  const poll = async () => {
    if (!(useApp.getState().settings.highLatencyLinks ?? []).length) {
      if (useHighLatency.getState().links.length) useHighLatency.setState({ links: [] });
      return;
    }
    try {
      useHighLatency.setState({ links: await core.highLatencyLinks() });
    } catch {
      // The core answers again on the next poll.
    }
  };
  void poll();
  setInterval(() => void poll(), 2000);
}
