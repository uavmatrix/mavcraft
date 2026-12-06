// UAVcast direct link: reach a UAVcast-Pro drone by its Connect ID over any
// network. The core does the work; this keeps its state fresh for the UI and
// names drones the way the user named them.
import { create } from "zustand";
import i18n from "../i18n";
import { core, type UavLink } from "./core";
import { DEFAULT_SETTINGS, useApp } from "./store";

export type { UavLink };

export const UAVLINK_PREFIX = "uavlink:";

export const isUavlink = (url: string | null | undefined): url is string => !!url?.startsWith(UAVLINK_PREFIX);

export const uavlinkId = (url: string) => url.slice(UAVLINK_PREFIX.length);

/** A Connect ID as typed or pasted: trimmed, lower case, or null if it isn't one. */
export function parseConnectId(text: string): string | null {
  const id = text.trim().toLowerCase();
  return /^[0-9a-f]{64}$/.test(id) ? id : null;
}

/** "a3f9…e1c07b2d": enough to tell IDs apart at a glance. */
export const shortId = (id: string) => `${id.slice(0, 4)}…${id.slice(-8)}`;

/** The name the user gave a drone, else its short ID. */
export function droneName(id: string): string {
  return useApp.getState().settings.uavcastDrones.find((d) => d.id === id)?.name || shortId(id);
}

/** Remember (or rename) a drone; most recent first. */
export function rememberDrone(id: string, name: string) {
  const s = useApp.getState();
  const old = s.settings.uavcastDrones.find((d) => d.id === id);
  const entry = { id, name: name.trim() || old?.name || "" };
  s.setSettings({ uavcastDrones: [entry, ...s.settings.uavcastDrones.filter((d) => d.id !== id)].slice(0, 20) });
}

export function forgetDrone(id: string) {
  const s = useApp.getState();
  s.setSettings({
    uavcastDrones: s.settings.uavcastDrones.filter((d) => d.id !== id),
    recentLinks: s.settings.recentLinks.filter((u) => u !== `${UAVLINK_PREFIX}${id}`),
    // Never reconnect on startup to a drone the user forgot.
    ...(s.settings.lastLink === `${UAVLINK_PREFIX}${id}` ? { lastLink: DEFAULT_SETTINGS.lastLink } : {}),
  });
}

export const useUavlink = create<{ links: UavLink[] }>(() => ({ links: [] }));

/** The link to drone `id`, while it is open. */
export const useUavLinkFor = (id: string | null) => useUavlink((s) => (id ? s.links.find((l) => l.id === id) : undefined));

let timer: ReturnType<typeof setInterval> | null = null;
/** Bumped whenever polling starts or stops, so an answer to a stopped poll is dropped. */
let generation = 0;

/** Poll the core once a second while any UAVcast link is open. */
export function watchUavlinks(active: boolean) {
  if (active && !timer) {
    const mine = ++generation;
    const tick = () =>
      void core
        .uavlinkInfo()
        .then((i) => {
          if (mine === generation) useUavlink.setState({ links: i.links });
        })
        .catch(() => {});
    tick();
    timer = setInterval(tick, 1000);
  } else if (!active && timer) {
    clearInterval(timer);
    timer = null;
    generation++;
    useUavlink.setState({ links: [] });
  }
}

/** One line on how the link is doing, in plain words. */
export function linkSummary(l: UavLink | undefined): { text: string; tone: "ok" | "warn" | "bad" } {
  const t = i18n.t.bind(i18n);
  if (!l || l.state === "connecting") return { text: t("uavlink.state.reaching"), tone: "warn" };
  if (l.access === "denied") return { text: t("uavlink.state.denied"), tone: "bad" };
  if (l.access === "pending") return { text: t("uavlink.state.pending"), tone: "warn" };
  const path = l.path === "relay" ? t("uavlink.path.relay") : t("uavlink.path.direct");
  const rtt = l.rttMs != null ? ` · ${Math.round(l.rttMs)} ms` : "";
  const view = l.viewOnly ? ` · ${t("uavlink.viewOnly")}` : "";
  return { text: `${path}${rtt}${view}`, tone: l.path === "relay" ? "warn" : "ok" };
}
