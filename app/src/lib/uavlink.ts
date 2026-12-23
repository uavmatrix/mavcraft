// UAVcast direct link: reach a UAVcast-Pro drone by its Connect ID over any
// network. The core does the work; this keeps its state fresh for the UI and
// names drones the way the user named them.
import { create } from "zustand";
import i18n from "../i18n";
import { core, type UavLink } from "./core";
import { DEFAULT_SETTINGS, useApp, type LinkCam, type LinkCamPlace, type Settings } from "./store";
import { dropOpenLink } from "./savedFleets";
import { cleanLinkName, linkName, MAX_REMEMBERED_DRONES } from "./linkNames";
import { isolate } from "./bidi";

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
    drones = old ? drones.map((d) => (d.id === l.id ? { ...d, ...learned } : d)) : [{ id: l.id, name: "", ...learned }, ...drones].slice(0, MAX_REMEMBERED_DRONES);
  }
  if (drones !== s.settings.uavcastDrones) s.setSettings({ uavcastDrones: drones });
}

/** Remember (or rename) a drone; most recent first. */
/** Drones forgotten in this run: none of their cameras' places is noted again (until added back). */
const forgottenDrones = new Set<string>();

export function rememberDrone(id: string, name: string) {
  forgottenDrones.delete(id);
  const s = useApp.getState();
  const old = s.settings.uavcastDrones.find((d) => d.id === id);
  // Keep what the drone told us about itself (board name, brand).
  const entry = { ...old, id, name: name.trim() || old?.name || "" };
  s.setSettings({ uavcastDrones: [entry, ...s.settings.uavcastDrones.filter((d) => d.id !== id)].slice(0, MAX_REMEMBERED_DRONES) });
}

export function forgetDrone(id: string) {
  forgottenDrones.add(id);
  const s = useApp.getState();
  s.setSettings({
    uavcastDrones: s.settings.uavcastDrones.filter((d) => d.id !== id),
    recentLinks: s.settings.recentLinks.filter((u) => u !== `${UAVLINK_PREFIX}${id}`),
    // Its cameras are not to come back either.
    linkVideoRestore: s.settings.linkVideoRestore.filter((p) => p.id !== id),
    // Never reconnect on startup to a drone the user forgot.
    ...(s.settings.lastLink === `${UAVLINK_PREFIX}${id}` ? { lastLink: DEFAULT_SETTINGS.lastLink } : {}),
  });
  dropOpenLink(`${UAVLINK_PREFIX}${id}`);
}

/** The user took back forgetting it (lib/removeConnection.ts restores the rest). */
export const unforgetDrone = (id: string) => void forgottenDrones.delete(id);

export const useUavlink = create<{ links: UavLink[] }>(() => ({ links: [] }));

/** The link to drone `id`, while it is open. */
export const useUavLinkFor = (id: string | null) => useUavlink((s) => (id ? s.links.find((l) => l.id === id) : undefined));

let timer: ReturnType<typeof setInterval> | null = null;
/** Bumped whenever polling starts or stops, so an answer to a stopped poll is dropped. */
let generation = 0;
/** Whether the running poll only reads the list (a pop-out window). */
let watchReadOnly = false;

/** Poll the core once a second while any UAVcast link is open. `readOnly`: only keep the list, change no settings (pop-out windows). */
export function watchUavlinks(active: boolean, readOnly = false) {
  if (active && !timer) {
    watchReadOnly = readOnly;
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
    // The last link closed (Disconnect all, or a switch to another link): its
    // camera views would only ever wait for video now.
    if (!watchReadOnly) tidyLinkVideo([]);
  }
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
  const rtt = l.rttMs != null ? ` · ${isolate(`${Math.round(l.rttMs)} ms`)}` : "";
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

/** Keep the local camera URLs links have used, newest first, so stale ones can be hidden,
 *  and which drone and camera each one was, so a view of it can come back on the next port. */
function rememberLinkVideo(links: UavLink[]) {
  const s = useApp.getState();
  const known = s.settings.linkVideoUrls;
  const cams: LinkCam[] = links.flatMap((l) => l.videoUrls.map((url, n) => ({ url, id: l.id, n })));
  const fresh = cams.map((c) => c.url).filter((u) => !known.includes(u));
  const newCams = cams.filter((c) => !s.settings.linkVideoCams.some((k) => k.url === c.url && k.id === c.id && k.n === c.n));
  const patch: Partial<Settings> = {};
  if (fresh.length) patch.linkVideoUrls = [...fresh, ...known].slice(0, 40);
  // Sound turned on for a drone camera stays on when its link comes back on another port.
  const soundOn = s.settings.videoAudio;
  // Every current camera, also one back on a URL it had before (ports 41000 -> 42000 -> 41000).
  const carried = cams.filter(
    (c) =>
      !soundOn.includes(c.url) &&
      s.settings.linkVideoCams.some((k) => k.id === c.id && k.n === c.n && k.url !== c.url && soundOn.includes(k.url)),
  );
  if (carried.length) {
    const old = new Set(
      s.settings.linkVideoCams
        .filter((k) => carried.some((c) => c.id === k.id && c.n === k.n && c.url !== k.url))
        .map((k) => k.url),
    );
    patch.videoAudio = [...soundOn.filter((u) => !old.has(u)), ...carried.map((c) => c.url)];
  }
  if (newCams.length) {
    const urls = new Set(newCams.map((c) => c.url));
    patch.linkVideoCams = [...newCams, ...s.settings.linkVideoCams.filter((k) => !urls.has(k.url))].slice(0, 40);
  }
  if (Object.keys(patch).length) s.setSettings(patch);
}

/** The drone and camera a direct link camera URL is (or was, on an earlier run). */
export function linkCamOf(url: string): { id: string; n: number } | null {
  for (const l of useUavlink.getState().links) {
    const n = l.videoUrls.indexOf(url);
    if (n >= 0) return { id: l.id, n };
  }
  const k = useApp.getState().settings.linkVideoCams.find((c) => c.url === url);
  return k ? { id: k.id, n: k.n } : null;
}

/** The local URL of drone `id`'s camera `n` (0-based): now, or the last one it had. */
export function linkCamUrl(id: string, n: number): string | null {
  const l = useUavlink.getState().links.find((k) => k.id === id);
  if (l?.videoUrls[n]) return l.videoUrls[n];
  return useApp.getState().settings.linkVideoCams.find((c) => c.id === id && c.n === n)?.url ?? null;
}

/** Drone cameras ("<id>#<n>") whose own window is queued to open again. */
const queuedWindows = new Set<string>();
/** Drone cameras whose window failed to open, by the URL tried: not tried again on that URL
 *  (each poll would), only once the link brings the camera on another port. */
const failedWindows = new Map<string, string>();

/**
 * For a camera that turns up: whether it is a direct link camera that has yet
 * to go back where it was (lib/video.ts starts or shows new cameras, which would
 * take its place first): its drone has places still to restore (a window's
 * place stays noted until the window is open; one that failed to open on this
 * port holds nothing back). Null when no open link known here has it: not a direct link
 * camera, or one whose link this window hasn't heard about yet.
 */
export function linkCamPending(url: string): boolean | null {
  const l = useUavlink.getState().links.find((k) => k.videoUrls.includes(url));
  if (!l) return null;
  // A window that failed to open on this port isn't tried again here: it holds nothing back.
  const failed = (p: LinkCamPlace) => p.place === "window" && failedWindows.get(`${p.id}#${p.n}`) === l.videoUrls[p.n];
  return useApp.getState().settings.linkVideoRestore.some((p) => p.id === l.id && !failed(p));
}

/** How many places to bring back are kept. */
const RESTORE_KEEP = 24;

/** Places that, with `add`, show the same drone camera in the same kind of place only once. */
function withPlace(list: LinkCamPlace[], add: LinkCamPlace[]): LinkCamPlace[] {
  const same = (a: LinkCamPlace, b: LinkCamPlace) => a.id === b.id && a.n === b.n && a.place === b.place;
  return [...add, ...list.filter((p) => !add.some((a) => same(a, p)))].slice(0, RESTORE_KEEP);
}

/**
 * Note that a direct link camera, shown at `place`, is to come back there once
 * its drone's link opens again (on new local ports). False for a URL that was
 * never a known link camera. Main window only.
 */
export function keepLinkCamPlace(url: string, place: Omit<LinkCamPlace, "id" | "n">): boolean {
  const cam = linkCamOf(url);
  if (!cam || forgottenDrones.has(cam.id)) return false;
  const s = useApp.getState();
  s.setSettings({ linkVideoRestore: withPlace(s.settings.linkVideoRestore, [{ ...cam, ...place }]) });
  return true;
}

/** A camera arriving over a direct link, by name: "Egeland · Camera 1". Null for any other URL. */
export function linkCameraLabel(url: string): string | null {
  for (const l of useUavlink.getState().links) {
    const i = l.videoUrls.indexOf(url);
    if (i >= 0) return i18n.t("uavlink.cameraLabel", { drone: droneName(l.id), n: i + 1 });
  }
  return null;
}

/** A direct link camera by drone and number ("<drone id>#2"), the same on every run while
 *  its local port changes. Null for any other URL. */
export function linkCameraKey(url: string): string | null {
  for (const l of useUavlink.getState().links) {
    const i = l.videoUrls.indexOf(url);
    if (i >= 0) return `${l.id}#${i + 1}`;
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
 * video). Where they were shown is noted by drone and camera number, and when
 * that drone's link opens again they come back there on its new ports. When a
 * link's first camera starts arriving (and nothing was noted for the Fly
 * panel) it plays in the HUD,
 * in place of whatever stream was there, rather than in a view of its own.
 * Call with no links at startup, before any link opens.
 */
export function tidyLinkVideo(links: UavLink[]) {
  const s = useApp.getState();
  const st = s.settings;
  const live = new Set(links.flatMap((l) => l.videoUrls));
  const stale = (u: string) => !live.has(u) && isStaleLinkVideo(u);
  const patch: Partial<Settings> = {};
  // Where the cameras going away were shown, to show them there again when their drone is back.
  const keep: LinkCamPlace[] = [];
  const keepAt = (url: string, place: Omit<LinkCamPlace, "id" | "n">) => {
    const cam = linkCamOf(url);
    if (cam && !forgottenDrones.has(cam.id)) keep.push({ ...cam, ...place });
  };
  let tiles = st.videoTiles.filter((v) => {
    if (!stale(v.url)) return true;
    keepAt(v.url, { place: "tile", x: v.x, y: v.y, w: v.w, min: st.minimized.includes(v.url) });
    return false;
  });
  // The HUD's video from a link that has closed would only ever wait for video: stop it.
  // Only a camera a link is known to have used: a stream set up by hand on a local port stays.
  const mainStale = st.videoAutoStart && !live.has(st.videoUrl) && st.linkVideoUrls.includes(st.videoUrl);
  if (mainStale) {
    patch.videoAutoStart = false;
    keepAt(st.videoUrl, { place: "main" });
  }
  // Its cameras' own windows close; they open again with the link.
  const closing: string[] = [];
  for (const url of s.detached) {
    if (!stale(url) || !linkCamOf(url)) continue;
    keepAt(url, { place: "window", hud: st.videoWindowHudFor?.[url] });
    closing.push(url);
  }
  let main = st.videoAutoStart && !mainStale ? st.videoUrl : "";
  let restore = keep.length ? withPlace(st.linkVideoRestore, keep) : st.linkVideoRestore;
  const windows: { id: string; n: number; hud?: boolean }[] = [];
  const minimized = new Set(st.minimized);
  for (const l of links) {
    if (l.access !== "granted" || !l.videoUrls.length) continue;
    const back = restore.filter((p) => p.id === l.id);
    if (!back.length) continue;
    // A window's place stays noted until the window is open: nothing takes its place meanwhile,
    // even if the link comes back on other ports before then.
    restore = restore.filter((p) => p.id !== l.id || (p.place === "window" && !!l.videoUrls[p.n]));
    // The drone's cameras are back where the user had them: none goes to the HUD on its own.
    handedToHud.add(l.videoUrls[0]);
    for (const p of [...back].sort((a, b) => (a.place === "main" ? -1 : b.place === "main" ? 1 : 0))) {
      const url = l.videoUrls[p.n];
      // The drone has fewer cameras now.
      if (!url) continue;
      if (p.place === "main") {
        // Not over a camera of an open link the user (or the link before) put there.
        if (main && live.has(main)) continue;
        main = url;
        tiles = tiles.filter((v) => v.url !== url);
        patch.videoUrl = url;
        patch.videoAutoStart = true;
      } else if (p.place === "tile") {
        if (url === main || tiles.some((v) => v.url === url)) continue;
        tiles = [...tiles, { url, x: p.x ?? 12, y: p.y ?? 12, w: p.w ?? 360 }];
        if (p.min) minimized.add(url);
      } else {
        const k = `${l.id}#${p.n}`;
        if (queuedWindows.has(k) || failedWindows.get(k) === url) continue;
        queuedWindows.add(k);
        windows.push({ id: l.id, n: p.n, hud: p.hud });
      }
    }
  }
  if (restore !== st.linkVideoRestore) patch.linkVideoRestore = restore;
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
  if (tiles.length !== st.videoTiles.length || tiles.some((v, i) => v !== st.videoTiles[i])) {
    const on = new Set(tiles.map((v) => v.url));
    const gone = new Set(st.videoTiles.filter((v) => !on.has(v.url)).map((v) => v.url));
    patch.videoTiles = tiles;
    const min = [...minimized].filter((m) => !gone.has(m));
    if (min.length !== st.minimized.length || min.some((m, i) => m !== st.minimized[i])) patch.minimized = min;
  }
  if (Object.keys(patch).length) s.setSettings(patch);
  // Streams that were in windows of their own open there again, and the windows of a closed
  // link's cameras close (the video module imports this one).
  if (windows.length || closing.length)
    void import("./video").then(async (v) => {
      for (const url of closing) await v.attachVideo(url).catch(() => {});
      // One at a time: each notes its window in the store when it opens. A window of the
      // same camera on its old port (same label) must be gone first, or it would just be focused.
      let retry = false;
      for (const w of windows) {
        const same = (p: LinkCamPlace) => p.id === w.id && p.n === w.n && p.place === "window";
        // Where the camera is now; none once its link has closed or its place was dropped (Forget).
        const urlNow = () => (useApp.getState().settings.linkVideoRestore.some(same) ? servedUrl(w.id, w.n) : null);
        let url = urlNow();
        if (url) {
          await v.videoWindowGone(url).catch(() => {});
          url = urlNow();
        }
        let opened = false;
        if (url) {
          await v.detachVideo(url, w.hud).catch(() => {});
          opened = await v.videoWindowOpen(url).catch(() => false);
        }
        queuedWindows.delete(`${w.id}#${w.n}`);
        // Checked again after opening: the link may have closed, or the drone been forgotten, meanwhile.
        const now = urlNow();
        if (opened) failedWindows.delete(`${w.id}#${w.n}`);
        if (opened && now === url) {
          const st = useApp.getState();
          st.setSettings({ linkVideoRestore: st.settings.linkVideoRestore.filter((p) => !same(p)) });
          continue;
        }
        // Not wanted there any more: it closes. Its place stays noted for the drone's next link
        // (unless forgotten), also when the window failed to open.
        if (opened && url) await v.attachVideo(url).catch(() => {});
        else if (url && now === url) failedWindows.set(`${w.id}#${w.n}`, url);
        // The link came back on other ports meanwhile: open it there.
        if (now && now !== url) retry = true;
      }
      // A link that came back while these waited gets its windows now.
      if (retry) tidyLinkVideo(useUavlink.getState().links);
    });
}

/** Drone `id`'s camera `n` on its open, granted link, if it has one. */
function servedUrl(id: string, n: number): string | null {
  return useUavlink.getState().links.find((l) => l.id === id && l.access === "granted")?.videoUrls[n] ?? null;
}

/** The first UDP port from 14551 up that no open link listens on: one port per drone. */
export function nextUdpPort(links: string[]): string {
  const used = new Set(links.map((u) => u.match(/^udp\w*:.*:(\d+)$/)?.[1]).filter(Boolean));
  let p = 14551;
  while (used.has(String(p))) p++;
  return String(p);
}
