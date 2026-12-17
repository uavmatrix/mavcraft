// UAVcast direct link: reach a UAVcast-Pro drone by its Connect ID over any
// network. The core does the work; this keeps its state fresh for the UI and
// names drones the way the user named them.
import { create } from "zustand";
import i18n from "../i18n";
import { core, type UavLink } from "./core";
import { DEFAULT_SETTINGS, useApp, type Settings } from "./store";
import { dropOpenLink } from "./savedFleets";
import { cleanLinkName, linkName } from "./linkNames";

export type { UavLink };

export const UAVLINK_PREFIX = "uavlink:";

export const isUavlink = (url: string | null | undefined): url is string => !!url?.startsWith(UAVLINK_PREFIX);

export const uavlinkId = (url: string) => url.slice(UAVLINK_PREFIX.length);

/** A Connect ID as typed or pasted: trimmed, lower case, or null if it isn't one. */
export function parseConnectId(text: string): string | null {
  const id = text.trim().toLowerCase();
  return /^[0-9a-f]{64}$/.test(id) ? id : null;
}

/**
 * What a drone's QR code carries (UAVcast Remote Access page):
 * `uavcast-link:<connect id>?name=<board name>`. A bare Connect ID works too.
 * Approval is unchanged: the drone's owner still approves this ground station.
 */
export function parseConnectQr(text: string): { id: string; name: string } | null {
  const t = text.trim();
  const m = /^uavcast-link:([0-9a-fA-F]{64})(?:\?(.*))?$/.exec(t);
  if (!m) {
    const id = parseConnectId(t);
    return id ? { id, name: "" } : null;
  }
  const name = new URLSearchParams(m[2] ?? "").get("name") ?? "";
  return { id: m[1].toLowerCase(), name: name.slice(0, 60) };
}

/** "a3f9…e1c07b2d": enough to tell IDs apart at a glance. */
export const shortId = (id: string) => `${id.slice(0, 4)}…${id.slice(-8)}`;

/** The name the user gave a drone, else the board name from UAVcast, else its short ID. */
export function droneName(id: string): string {
  return linkName(`${UAVLINK_PREFIX}${id}`) || shortId(id);
}

/** The word for the drone software when no drone has said which brand it is. */
export const DEFAULT_BRAND = "UAVcast";

/** Longest brand kept; it sits in front of every link label. */
const MAX_BRAND = 24;

const cleanBrand = (brand: unknown) => cleanLinkName(brand).slice(0, MAX_BRAND).trim();

/**
 * The brand to show where no particular drone is meant (the tab, help texts):
 * the one brand every remembered drone reported, else "UAVcast". So someone who
 * only flies Acme drones reads "Acme" everywhere.
 */
export function defaultBrand(): string {
  return brandOf(useApp.getState().settings.uavcastDrones);
}

/** {@link defaultBrand} for a component: re-renders when a drone reports a new brand. */
export const useDefaultBrand = () => useApp((s) => brandOf(s.settings.uavcastDrones));

/** A drone that never said (older UAVcast) counts as UAVcast, so a mixed fleet reads UAVcast. */
function brandOf(drones: Settings["uavcastDrones"]): string {
  const brands = new Set(drones.map((d) => d.brand || DEFAULT_BRAND));
  return brands.size === 1 ? [...brands][0] : DEFAULT_BRAND;
}

/**
 * The brand of drone `id`'s software ("Acme · Reaching the vehicle…"): what it
 * reports now, else what it reported last time, else {@link defaultBrand}.
 * Drones only tell approved computers, and older UAVcast never does.
 */
export function droneBrand(id: string | null | undefined): string {
  if (!id) return defaultBrand();
  const live = cleanBrand(useUavlink.getState().links.find((l) => l.id === id)?.brandName);
  return live || useApp.getState().settings.uavcastDrones.find((d) => d.id === id)?.brand || defaultBrand();
}

/**
 * Keep the board name ("DF1") and brand ("Acme") each drone sends, so they name
 * the drone while the link is down too. A name the user typed here still wins.
 */
export function learnBoardNames(links: UavLink[]) {
  const s = useApp.getState();
  let drones = s.settings.uavcastDrones;
  for (const l of links) {
    const learned: { boardName?: string; brand?: string } = {};
    const board = cleanLinkName(l.droneName);
    const brand = cleanBrand(l.brandName);
    if (board) learned.boardName = board;
    if (brand) learned.brand = brand;
    if (!board && !brand) continue;
    const old = drones.find((d) => d.id === l.id);
    if (old && (!board || old.boardName === board) && (!brand || old.brand === brand)) continue;
    drones = old ? drones.map((d) => (d.id === l.id ? { ...d, ...learned } : d)) : [{ id: l.id, name: "", ...learned }, ...drones].slice(0, 20);
  }
  if (drones !== s.settings.uavcastDrones) s.setSettings({ uavcastDrones: drones });
}

/** Remember (or rename) a drone; most recent first. */
export function rememberDrone(id: string, name: string) {
  const s = useApp.getState();
  const old = s.settings.uavcastDrones.find((d) => d.id === id);
  // Keep what the drone told us about itself (board name, brand).
  const entry = { ...old, id, name: name.trim() || old?.name || "" };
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
  dropOpenLink(`${UAVLINK_PREFIX}${id}`);
}

export const useUavlink = create<{ links: UavLink[] }>(() => ({ links: [] }));

/** The link to drone `id`, while it is open. */
export const useUavLinkFor = (id: string | null) => useUavlink((s) => (id ? s.links.find((l) => l.id === id) : undefined));

let timer: ReturnType<typeof setInterval> | null = null;
/** The running poll is a pop-out's, which changes no settings. */
let watchReadOnly = false;
/** Bumped whenever polling starts or stops, so an answer to a stopped poll is dropped. */
let generation = 0;

/** Poll the core once a second while any UAVcast link is open. `readOnly`: only keep the list, change no settings (pop-out windows). */
export function watchUavlinks(active: boolean, readOnly = false) {
  if (active && !timer) {
    const mine = ++generation;
    const tick = () =>
      void core
        .uavlinkInfo()
        .then((i) => {
          if (mine !== generation) return;
          useUavlink.setState({ links: i.links });
          // A pop-out window only reads the links (to name its video); the main window keeps settings tidy.
          if (readOnly) return;
          learnBoardNames(i.links);
          rememberLinkVideo(i.links);
          tidyLinkVideo(i.links);
        })
        .catch(() => {});
    tick();
    timer = setInterval(tick, 1000);
  } else if (!active && timer) {
    clearInterval(timer);
    timer = null;
    generation++;
    useUavlink.setState({ links: [] });
    // Every direct link closed (Disconnect all, or the last one): its camera
    // ports are gone, so their views would only wait for video.
    if (!watchReadOnly) tidyLinkVideo([]);
  }
  if (active) watchReadOnly = readOnly;
}

/** The drone answers, but no MAVLink comes from it (no flight controller talking, or telemetry not shared). */
export const noTelemetry = (l: UavLink | undefined): boolean =>
  !!l && l.state === "connected" && l.access === "granted" && !l.telemetryActive;

/**
 * One line on how the link is doing, in plain words. `link` is the path and
 * latency alone; `text` adds "No telemetry" when the drone sends no MAVLink,
 * so a live round trip never reads as a working vehicle.
 */
export function linkSummary(l: UavLink | undefined): {
  text: string;
  tone: "ok" | "warn" | "bad";
  link: string;
  noTelemetry: boolean;
  /** How the link is routed once it is up, and that word as shown ("Direct"), so it can be coloured. */
  path: "direct" | "relay" | null;
  pathLabel: string;
} {
  const t = i18n.t.bind(i18n);
  const only = (text: string, tone: "warn" | "bad") => ({ text, tone, link: text, noTelemetry: false, path: null, pathLabel: "" });
  if (!l || l.state === "connecting") return only(t("uavlink.state.reaching"), "warn");
  if (l.access === "denied") return only(t("uavlink.state.denied"), "bad");
  if (l.access === "pending") return only(t("uavlink.state.pending"), "warn");
  const path = l.path === "relay" ? t("uavlink.path.relay") : t("uavlink.path.direct");
  const rtt = l.rttMs != null ? ` · ${Math.round(l.rttMs)} ms` : "";
  const view = l.viewOnly ? ` · ${t("uavlink.viewOnly")}` : "";
  const link = `${path}${rtt}${view}`;
  const quiet = noTelemetry(l);
  return {
    text: quiet ? `${link} · ${t("uavlink.noTelemetry")}` : link,
    tone: quiet || l.path === "relay" ? "warn" : "ok",
    link,
    noTelemetry: quiet,
    path: l.path === "relay" ? "relay" : "direct",
    pathLabel: path,
  };
}

/** Keep the local camera URLs links have used, newest first, so stale ones can be hidden. */
function rememberLinkVideo(links: UavLink[]) {
  const s = useApp.getState();
  const known = s.settings.linkVideoUrls;
  const fresh = links.flatMap((l) => l.videoUrls).filter((u) => !known.includes(u));
  if (fresh.length) s.setSettings({ linkVideoUrls: [...fresh, ...known].slice(0, 40) });
}

/** A camera arriving over a direct link, by name: "Egeland · Camera 1". Null for any other URL. */
export function linkCameraLabel(url: string): string | null {
  for (const l of useUavlink.getState().links) {
    const i = l.videoUrls.indexOf(url);
    if (i >= 0) return i18n.t("uavlink.cameraLabel", { drone: droneName(l.id), n: i + 1 });
  }
  return null;
}

/** The brand of the drone a direct-link camera comes from ("Acme"), for the source list. */
export function linkCameraBrand(url: string): string {
  return droneBrand(useUavlink.getState().links.find((l) => l.videoUrls.includes(url))?.id);
}

/** The lowest port any desktop system hands out for a socket bound to port 0. */
const EPHEMERAL_PORTS_FROM = 32768;

/** A local port an earlier direct link used, which no open link serves now. */
export function isStaleLinkVideo(url: string): boolean {
  if (useUavlink.getState().links.some((l) => l.videoUrls.includes(url))) return false;
  if (useApp.getState().settings.linkVideoUrls.includes(url)) return true;
  // Links from before these were remembered: a local port the system handed out
  // is a link camera, never a stream someone set up by hand. Windows and macOS
  // hand out 49152 and up, Linux 32768 and up.
  const port = /^udp:\/\/127\.0\.0\.1:(\d+)\/?$/.exec(url)?.[1];
  return !!port && Number(port) >= EPHEMERAL_PORTS_FROM;
}

/** Links whose camera has gone to the HUD already, by their first camera URL
 *  (each time a link opens it gets new local ports). Once per link, so a stream
 *  the user picks afterwards stays where they put it. */
const handedToHud = new Set<string>();

/**
 * Keep direct link video tidy: views of local ports that no open link serves
 * any more go away (each link gets new ports, so they would only ever wait for
 * video), and when a link's first camera starts arriving it plays in the HUD,
 * in place of whatever stream was there, rather than in a view of its own.
 * Call with no links at startup, before any link opens.
 */
export function tidyLinkVideo(links: UavLink[]) {
  const s = useApp.getState();
  const st = s.settings;
  const live = new Set(links.flatMap((l) => l.videoUrls));
  const stale = (u: string) => !live.has(u) && isStaleLinkVideo(u);
  const patch: Partial<Settings> = {};
  let tiles = st.videoTiles.filter((v) => !stale(v.url));
  // The HUD's own stream stops too, rather than retrying a port nothing listens
  // on: only a port a link is known to have used, never a guess by port number
  // (a stream set up by hand on a high loopback port keeps playing).
  const mainStale = st.videoAutoStart && !live.has(st.videoUrl) && st.linkVideoUrls.includes(st.videoUrl);
  if (mainStale) patch.videoAutoStart = false;
  const main = st.videoAutoStart && !mainStale ? st.videoUrl : "";
  for (const l of links) {
    if (l.access !== "granted" || !l.videoUrls.length || handedToHud.has(l.videoUrls[0])) continue;
    const first = l.videoUrls.find((_, i) => l.camerasActive[i]);
    if (!first) continue;
    handedToHud.add(l.videoUrls[0]);
    // The HUD already shows a camera of an open link (this drone's or another's).
    if (!st.videoAuto || (main && live.has(main))) continue;
    tiles = tiles.filter((v) => v.url !== first);
    patch.videoUrl = first;
    patch.videoAutoStart = true;
    patch.recentVideo = [first, ...st.recentVideo.filter((u) => u !== first)].slice(0, 6);
    break;
  }
  if (tiles.length !== st.videoTiles.length) {
    const gone = new Set(st.videoTiles.filter((v) => !tiles.includes(v)).map((v) => v.url));
    patch.videoTiles = tiles;
    patch.minimized = st.minimized.filter((m) => !gone.has(m));
  }
  if (Object.keys(patch).length) s.setSettings(patch);
}

/** The first UDP port from 14551 up that no open link listens on: one port per drone. */
export function nextUdpPort(links: string[]): string {
  const used = new Set(links.map((u) => u.match(/^udp\w*:.*:(\d+)$/)?.[1]).filter(Boolean));
  let p = 14551;
  while (used.has(String(p))) p++;
  return String(p);
}
