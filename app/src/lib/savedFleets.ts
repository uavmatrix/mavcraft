// Several drones at once, kept: the links open when the app closed come back on
// start, and a set of links can be saved as a named fleet (or a file) and
// opened again in one step. Only link addresses and Connect IDs are kept,
// never keys: each UAVcast drone still decides whether this computer may connect.
import i18n from "../i18n";
import { core } from "./core";
import { errorText, rememberLink } from "./actions";
import { definePrefs } from "./prefs";
import { guardLinkChange } from "./safety";
import { useApp } from "./store";
import { UAVLINK_PREFIX, isUavlink, parseConnectId, rememberDrone, uavlinkId } from "./uavlink";
import { cleanLinkName, linkName, linkNamesFor, setLinkName } from "./linkNames";

/** Most links one fleet may hold; a file with more is refused. */
export const MAX_FLEET_LINKS = 32;
export const FLEET_FILE_FORMAT = "mavcraft-fleet";

export interface SavedFleet {
  id: string;
  name: string;
  /** Link URLs; the first opens as the main link. */
  links: string[];
  /** Names the user gave the UAVcast drones in it, by Connect ID. */
  drones: { id: string; name: string }[];
  /** Names the user gave its other links (UDP, TCP, serial), by link URL. */
  names?: Record<string, string>;
  /** ms since epoch. */
  saved: number;
}

export const useSavedFleets = definePrefs("fleets", {
  /** Every link open when the app last ran, main link first. */
  lastOpen: [] as string[],
  fleets: [] as SavedFleet[],
  /** Links that were open when a log replay started; they reopen when it ends. */
  beforeReplay: [] as string[],
});

/** A replay of a recorded log, not a live link. */
/** Links of simulators the app started (lib/sitl.ts); kept out of "last time". */
export const simLinks = new Set<string>();

export const isReplayLink = (url: string) => url.startsWith("replay:");

const LINK_RE = /^(udp|udpin|udpout|tcp|tcpout|serial):\S+:\d{1,7}$|^udp:\d{1,5}$/;

/** A link URL as the core takes it, or null. Connect IDs are checked strictly. */
export function cleanLink(url: unknown): string | null {
  if (typeof url !== "string") return null;
  const u = url.trim();
  if (u.length > 300) return null;
  if (u.startsWith(UAVLINK_PREFIX)) {
    const id = parseConnectId(u.slice(UAVLINK_PREFIX.length));
    return id ? `${UAVLINK_PREFIX}${id}` : null;
  }
  return LINK_RE.test(u) ? u : null;
}

/** Links without repeats or junk, in order, at most MAX_FLEET_LINKS. */
export function cleanLinks(urls: unknown, max = MAX_FLEET_LINKS): string[] {
  if (!Array.isArray(urls)) return [];
  const out: string[] = [];
  for (const u of urls) {
    const c = cleanLink(u);
    if (c && !out.includes(c)) out.push(c);
  }
  return out.slice(0, max);
}

// ---------------------------------------------------------------- last time

/** Set while links are being reopened, so the half-open set isn't saved as "last time". */
let restoring = false;
/**
 * Links from last time that did not open on start (the drone may be off). They
 * stay on the "last time" list until they open, or the user disconnects or
 * switches link.
 */
let pending: string[] = [];
/** Bumped whenever the user leaves the current links; a reopen in progress stops at the next step. */
let session = 0;

/** Stop tracking "last time" while links are being reopened (from before the main link opens). */
export function holdOpenLinks(on: boolean) {
  restoring = on;
}

/** Keep the links open now as the ones to reopen next start. Called whenever the core's list changes. */
export function noteOpenLinks(links: string[], connected: boolean, demo: boolean) {
  // Simulators are gone after a restart: never reopen their links.
  links = links.filter((u) => !simLinks.has(u));
  if (restoring || demo || !connected || links.length === 0) return;
  // A replay stands in for the live links only for a while: they stay "last time".
  if (links.some(isReplayLink)) return;
  pending = pending.filter((u) => !links.includes(u));
  const clean = cleanLinks([...links, ...pending]);
  const prev = useSavedFleets.getState().lastOpen;
  if (clean.length === prev.length && clean.every((u, i) => u === prev[i])) return;
  useSavedFleets.getState().set({ lastOpen: clean });
}

/** The user disconnected or switched link: start with nothing extra next time, and stop any reopen. */
export function forgetOpenLinks() {
  session++;
  pending = [];
  useSavedFleets.getState().set({ lastOpen: [], beforeReplay: [] });
}

// ---------------------------------------------------------------- log replay

/**
 * A log replay is about to take over the core: keep the live links (and any
 * from last time still waiting to open) so closing the replay brings them all
 * back. Nothing is kept when a replay is already running: its links are kept.
 */
export async function keepLinksForReplay() {
  const info = await core.linkInfo().catch(() => null);
  const open = info?.links ?? (info?.url ? [info.url] : []);
  if (open.some(isReplayLink)) return;
  // A startup reopen still running is left alone: if the replay doesn't start
  // it carries on, and if it does, what it hadn't opened is still in lastOpen.
  const live = info?.connected && !info.demo ? open : [];
  const links = cleanLinks([...live, ...useSavedFleets.getState().lastOpen]);
  useSavedFleets.getState().set({ beforeReplay: links });
}

/** The replay did not start after all: forget what was kept for it. */
export function dropLinksForReplay() {
  useSavedFleets.getState().set({ beforeReplay: [] });
}

/** Set while the live links are coming back after a replay. */
let reopening = false;

/**
 * A replay ended: open the links that were live before it, the first as the
 * main link. Does nothing when the core already has a link open again (the
 * user picked another log or another link) or nothing was kept.
 */
export async function reopenAfterReplay(settleMs = 400) {
  if (reopening) return;
  reopening = true;
  try {
    // Opening another log closes this one first: give it time to show up.
    if (settleMs) await new Promise((r) => setTimeout(r, settleMs));
    const info = await core.linkInfo().catch(() => null);
    const links = useSavedFleets.getState().beforeReplay;
    if (info?.connected) {
      // Another log is playing: keep the links for when it ends. A live link: they're replaced.
      const open = info.links ?? (info.url ? [info.url] : []);
      if (!open.some(isReplayLink)) dropLinksForReplay();
      return;
    }
    dropLinksForReplay();
    if (!links.length) return;
    // Back to the links from before; next start opens them too.
    useSavedFleets.getState().set({ lastOpen: links });
    session++;
    const mine = session;
    useApp.getState().set({ connected: false });
    const failed = await openLinks(links, mine);
    if (mine !== session) return;
    pending = failed;
    const after = await core.linkInfo().catch(() => null);
    if (mine !== session) return;
    if (after) noteOpenLinks(after.links ?? [], after.connected, after.demo);
    const st = useApp.getState();
    const opened = links.length - failed.length;
    if (opened) st.toast("ok", i18n.t("fleets.backAfterReplay", { count: opened }));
    if (failed.length) st.toast("warn", i18n.t("fleets.restoreFailed", { count: failed.length }));
  } finally {
    reopening = false;
  }
}

/**
 * Open `links` in order: the first that opens becomes the main link, the rest
 * are added next to it. Returns the ones that failed. Stops when `mine` is no
 * longer the current session.
 */
async function openLinks(links: string[], mine: number): Promise<string[]> {
  const failed: string[] = [];
  restoring = true;
  try {
    for (const u of links) {
      if (mine !== session) break;
      // Picked by the user: vehicles heard there join the fleet by themselves.
      // With the main link down, the first that opens becomes the main one.
      const main = !useApp.getState().connected;
      try {
        if (main) {
          await core.connect(u, true);
          if (mine !== session) break;
          useApp.getState().set({ connected: true, linkUrl: u, demo: false });
          rememberLink(u);
        } else {
          await core.addLink(u, true);
        }
      } catch (e) {
        failed.push(u);
        console.warn("open link", u, e);
      }
    }
  } finally {
    restoring = false;
  }
  return failed;
}

/** Drop one link from "last time" (a drone the user forgot). */
export function dropOpenLink(url: string) {
  pending = pending.filter((u) => u !== url);
  const { lastOpen, beforeReplay } = useSavedFleets.getState();
  if (lastOpen.includes(url)) useSavedFleets.getState().set({ lastOpen: lastOpen.filter((u) => u !== url) });
  // Forgotten during a replay: it must not come back when the replay closes.
  if (beforeReplay.includes(url)) useSavedFleets.getState().set({ beforeReplay: beforeReplay.filter((u) => u !== url) });
}

/**
 * After the startup connect opened `main`, add the other links of `want` (the
 * links open last time, read before connecting). Links that fail are reported
 * once and kept for next start. Call with tracking held (holdOpenLinks(true));
 * this releases it.
 */
export async function restoreOtherLinks(main: string, want: string[]) {
  const mine = session;
  // If startup found the vehicle on another link, the rest still comes back.
  const rest = want.filter((u) => u !== main);
  const failed: string[] = [];
  try {
    for (const u of rest) {
      if (mine !== session || !useApp.getState().connected) break;
      await core.addLink(u).catch((e) => {
        failed.push(u);
        console.warn("restore link", u, e);
      });
    }
  } finally {
    restoring = false;
  }
  if (mine !== session) return;
  // Keep the failed ones for next start: the drone may just be off now.
  pending = failed;
  const info = await core.linkInfo().catch(() => null);
  if (mine !== session) return;
  if (info) noteOpenLinks(info.links ?? [], info.connected, info.demo);
  const opened = rest.length - failed.length;
  const s = useApp.getState();
  if (opened) s.toast("ok", i18n.t("fleets.restored", { count: opened }));
  if (failed.length) s.toast("warn", i18n.t("fleets.restoreFailed", { count: failed.length }));
}

// ---------------------------------------------------------------- saved fleets

/** "Fleet 3": the first free default name. */
export function defaultFleetName(fleets: SavedFleet[]): string {
  const base = i18n.t("fleets.defaultName");
  for (let n = 1; ; n++) {
    const name = `${base} ${n}`;
    if (!fleets.some((f) => f.name === name)) return name;
  }
}

/** `name`, or "name (2)", "name (3)"… when a fleet already has it. */
export function uniqueFleetName(name: string, fleets: SavedFleet[]): string {
  const taken = (n: string) => fleets.some((f) => f.name.toLowerCase() === n.toLowerCase());
  if (!taken(name)) return name;
  for (let n = 2; ; n++) {
    const next = `${name.slice(0, 54)} (${n})`;
    if (!taken(next)) return next;
  }
}

function dronesFor(links: string[]): SavedFleet["drones"] {
  const known = useApp.getState().settings.uavcastDrones;
  return links.filter(isUavlink).map((u) => {
    const id = uavlinkId(u);
    return { id, name: known.find((d) => d.id === id)?.name ?? "" };
  });
}

/** Save `links` under `name`; a fleet with the same name is replaced. */
export function saveFleet(name: string, links: string[], drones?: SavedFleet["drones"], names?: SavedFleet["names"]): SavedFleet | null {
  const clean = cleanLinks(links);
  const n = name.trim().slice(0, 60);
  if (!clean.length || !n) return null;
  const { fleets } = useSavedFleets.getState();
  const old = fleets.find((f) => f.name.toLowerCase() === n.toLowerCase());
  const fleet: SavedFleet = { id: old?.id ?? newId(), name: n, links: clean, drones: drones ?? dronesFor(clean), names: names ?? linkNamesFor(clean), saved: Date.now() };
  useSavedFleets.getState().set({ fleets: [fleet, ...fleets.filter((f) => f.id !== fleet.id)] });
  return fleet;
}

export function deleteFleet(id: string) {
  const { fleets } = useSavedFleets.getState();
  useSavedFleets.getState().set({ fleets: fleets.filter((f) => f.id !== id) });
}

function newId() {
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

/** Set while a fleet is opening, so a second Open waits its turn instead of overlapping. */
let opening = false;

/**
 * Close what is open and open every link of the fleet: the first as the main
 * link, the rest added next to it. Asks first while any vehicle is armed.
 */
export async function openFleet(fleet: SavedFleet) {
  if (opening) return;
  opening = true;
  try {
    await guardLinkChange(() => openAll(fleet));
  } finally {
    opening = false;
  }
}

async function openAll(fleet: SavedFleet) {
  forgetOpenLinks();
  const mine = session;
  for (const d of fleet.drones) if (d.name) rememberDrone(d.id, d.name);
  applyLinkNames(fleet.names);
  if (useApp.getState().connected) await core.disconnect().catch(() => {});
  useApp.getState().set({ connected: false });
  const failed = await openLinks(fleet.links, mine);
  if (mine !== session) return;
  const info = await core.linkInfo().catch(() => null);
  if (mine !== session) return;
  if (info) noteOpenLinks(info.links ?? [], info.connected, info.demo);
  const st = useApp.getState();
  if (failed.length === fleet.links.length) st.toast("error", i18n.t("fleets.openFailedAll", { name: fleet.name }));
  else if (failed.length) st.toast("warn", i18n.t("fleets.openedSome", { name: fleet.name, count: fleet.links.length - failed.length, total: fleet.links.length }));
  else st.toast("ok", i18n.t("fleets.opened", { name: fleet.name, count: fleet.links.length }));
}

/** Give links the names a fleet kept for them, without clearing names it doesn't know. */
function applyLinkNames(names: SavedFleet["names"]) {
  for (const [u, n] of Object.entries(names ?? {})) if (n && linkName(u) !== n) setLinkName(u, n);
}

// ---------------------------------------------------------------- files

export interface FleetFile {
  format: typeof FLEET_FILE_FORMAT;
  version: 1;
  name: string;
  links: string[];
  drones: { id: string; name: string }[];
  /** Names of the other links, by URL. Optional: older files have none. */
  names?: Record<string, string>;
}

export function fleetToFile(f: Pick<SavedFleet, "name" | "links" | "drones" | "names">): FleetFile {
  const file: FleetFile = { format: FLEET_FILE_FORMAT, version: 1, name: f.name, links: f.links, drones: f.drones };
  if (f.names && Object.keys(f.names).length) file.names = f.names;
  return file;
}

/** Read a fleet file; throws a translated message when it isn't one. */
export function fleetFromFile(text: string): Pick<SavedFleet, "name" | "links" | "drones" | "names"> {
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    throw new Error(i18n.t("fleets.fileNotJson"));
  }
  const d = doc as Partial<FleetFile> | null;
  if (!d || typeof d !== "object" || d.format !== FLEET_FILE_FORMAT) throw new Error(i18n.t("fleets.fileWrongKind"));
  if (typeof d.version !== "number" || d.version > 1) throw new Error(i18n.t("fleets.fileTooNew"));
  const all = cleanLinks(d.links, Infinity);
  if (!all.length) throw new Error(i18n.t("fleets.fileEmpty"));
  if (all.length > MAX_FLEET_LINKS) throw new Error(i18n.t("fleets.fileTooBig", { max: MAX_FLEET_LINKS }));
  const links = all;
  const ids = new Set(links.filter(isUavlink).map(uavlinkId));
  const drones = (Array.isArray(d.drones) ? d.drones : [])
    .map((x) => ({ id: parseConnectId(String((x as { id?: unknown })?.id ?? "")), name: String((x as { name?: unknown })?.name ?? "").slice(0, 60) }))
    .filter((x): x is { id: string; name: string } => !!x.id && ids.has(x.id));
  const names: Record<string, string> = {};
  if (d.names && typeof d.names === "object" && !Array.isArray(d.names)) {
    for (const [u, n] of Object.entries(d.names as Record<string, unknown>)) {
      const url = cleanLink(u);
      const clean = cleanLinkName(n);
      if (url && clean && !isUavlink(url) && links.includes(url)) names[url] = clean;
    }
  }
  const name = (typeof d.name === "string" ? d.name.trim().slice(0, 60) : "") || defaultFleetName(useSavedFleets.getState().fleets);
  return { name, links, drones, ...(Object.keys(names).length ? { names } : {}) };
}

const fileName = (name: string) => `${name.replace(/[^\p{L}\p{N} _-]+/gu, "").trim() || "fleet"}.json`;

export async function exportFleet(f: Pick<SavedFleet, "name" | "links" | "drones" | "names">) {
  try {
    const ok = await core.jsonSave(fileName(f.name), JSON.stringify(fleetToFile(f), null, 2));
    if (ok) useApp.getState().toast("ok", i18n.t("fleets.exported", { name: f.name }));
  } catch (e) {
    useApp.getState().toast("error", errorText(e));
  }
}

/** Pick a fleet file and add it to the saved fleets. */
export async function importFleet(): Promise<SavedFleet | null> {
  try {
    const text = await core.jsonOpen();
    if (text == null) return null;
    const f = fleetFromFile(text);
    for (const d of f.drones) if (d.name) rememberDrone(d.id, d.name);
    applyLinkNames(f.names);
    const saved = saveFleet(uniqueFleetName(f.name, useSavedFleets.getState().fleets), f.links, f.drones, f.names);
    if (saved) useApp.getState().toast("ok", i18n.t("fleets.imported", { name: saved.name, count: saved.links.length }));
    return saved;
  } catch (e) {
    useApp.getState().toast("error", e instanceof Error ? e.message : errorText(e));
    return null;
  }
}
