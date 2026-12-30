// Several drones at once, kept: the links open when the app closed come back on
// start, and a set of links can be saved as a named fleet (or a file) and
// opened again in one step. Only link addresses and Connect IDs are kept,
// never keys: each UAVcast drone still decides whether this computer may connect.
import { create } from "zustand";
import i18n from "../i18n";
import { core } from "./core";
import { errorText, rememberLink } from "./actions";
import { definePrefs } from "./prefs";
import { guardLinkChange } from "./safety";
import { useApp } from "./store";
import { UAVLINK_PREFIX, isUavlink, parseConnectId, rememberDrone, uavlinkId } from "./uavlink";
import { cleanLinkName, linkName, linkNamesFor, setLinkName } from "./linkNames";
import { simLinks } from "./simLinks";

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
  /** The file it was opened from or last saved to on this computer; Update writes it too. */
  file?: string;
}

export const useSavedFleets = definePrefs("fleets", {
  /** Every link open when the app last ran, main link first. */
  lastOpen: [] as string[],
  fleets: [] as SavedFleet[],
  /** The saved fleet opened last, while its links are still the ones in use: Save offers to update it. */
  loadedId: "",
  /** Links that were open when a log replay started; they reopen when it ends. */
  beforeReplay: [] as string[],
});

/** A replay of a recorded log, not a live link. */
/** Links of simulators the app started (lib/sitl.ts); kept out of "last time". */
export { simLinks };

export const isReplayLink = (url: string) => url.startsWith("replay:");

// INAV and Betaflight boards: "msp:serial:COM5:115200", "msp:tcp:127.0.0.1:5761".
const LINK_RE = /^(udp|udpin|udpout|tcp|tcpout|serial|msp:serial|msp:tcp):\S+:\d{1,7}$|^udp:\d{1,5}$/;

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

/** How reopening links goes, for Connections. */
export const useReopen = create(() => ({
  /** Set while links are being reopened, so the half-open set isn't saved as "last time". */
  restoring: false,
  /**
   * Links from last time that did not open on start (the drone may be off). They
   * stay on the "last time" list until they open, or the user disconnects or
   * switches link.
   */
  pending: [] as string[],
}));
const setRestoring = (restoring: boolean) => useReopen.setState({ restoring });
const pending = () => useReopen.getState().pending;
const setPending = (pending: string[]) => useReopen.setState({ pending });
/** Bumped whenever the user leaves the current links; a reopen in progress stops at the next step. */
let session = 0;

/** Links the user removed while others were being opened: skipped, and closed again when they were just opening. */
const dropped = new Set<string>();

/** A new round of opening links starts: what was removed before it may be opened again. */
export const allowRemoved = () => dropped.clear();

/** Close `url` again if the user removed it while it was opening. True when they did. */
export async function closeIfRemoved(url: string, main: boolean): Promise<boolean> {
  if (!dropped.has(url)) return false;
  await (main ? core.disconnect() : core.removeLink(url)).catch(() => {});
  if (main) useApp.getState().set({ connected: false });
  return true;
}

/** Stop tracking "last time" while links are being reopened (from before the main link opens). */
export function holdOpenLinks(on: boolean) {
  setRestoring(on);
  if (on) allowRemoved();
}

/** Keep the links open now as the ones to reopen next start. Called whenever the core's list changes. */
export function noteOpenLinks(links: string[], connected: boolean, demo: boolean, sims: string[] = []) {
  // Simulators are gone after a restart: never reopen their links. The core
  // knows its own (the demo's links open before it reports `demo`).
  links = links.filter((u) => !simLinks.has(u) && !sims.includes(u));
  if (useReopen.getState().restoring || demo || !connected || links.length === 0) return;
  // A replay stands in for the live links only for a while: they stay "last time".
  if (links.some(isReplayLink)) return;
  setPending(pending().filter((u) => !links.includes(u)));
  const clean = cleanLinks([...links, ...pending()]);
  const prev = useSavedFleets.getState().lastOpen;
  if (clean.length === prev.length && clean.every((u, i) => u === prev[i])) return;
  useSavedFleets.getState().set({ lastOpen: clean });
}

/** Other links replace the open fleet's (Find vehicle, a simulator): Save no longer offers to update it. */
export function forgetLoadedFleet() {
  if (useSavedFleets.getState().loadedId) useSavedFleets.getState().set({ loadedId: "" });
}

/** Stop a reopen in progress. What it had not opened yet stays on the list for next start. */
export function stopReopening() {
  session++;
}

/** The user disconnected or switched link: start with nothing extra next time, and stop any reopen. */
export function forgetOpenLinks() {
  stopReopening();
  allowRemoved();
  setPending([]);
  useSavedFleets.getState().set({ lastOpen: [], beforeReplay: [], loadedId: "" });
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
    setPending(failed);
    const after = await core.linkInfo().catch(() => null);
    if (mine !== session) return;
    if (after) noteOpenLinks(after.links ?? [], after.connected, after.demo, after.simLinks);
    const st = useApp.getState();
    const opened = links.filter((u) => !dropped.has(u)).length - failed.length;
    if (opened) st.toast("ok", i18n.t("fleets.backAfterReplay", { count: opened }));
    if (failed.length) st.toast("warn", i18n.t("fleets.restoreFailed", { count: failed.length }));
  } finally {
    reopening = false;
  }
}

/**
 * Open `links` in order: the first that opens becomes the main link, the rest
 * are added next to it. Returns the ones that are not open. Stops when `mine` is no
 * longer the current session.
 */
async function openLinks(links: string[], mine: number): Promise<string[]> {
  const failed: string[] = [];
  setRestoring(true);
  dropped.clear();
  try {
    for (const u of links) {
      if (mine !== session) break;
      if (dropped.has(u)) {
        failed.push(u);
        continue;
      }
      // Picked by the user: vehicles heard there join the fleet by themselves.
      // With the main link down, the first that opens becomes the main one.
      const main = !useApp.getState().connected;
      // A simulator's link (back after a replay) takes its own simulator only.
      const sim = simLinks.get(u);
      try {
        if (main) {
          await (sim === undefined ? core.connect(u, true) : core.connect(u, false, sim));
          if (mine !== session) break;
          if (!(await closeIfRemoved(u, true))) {
            useApp.getState().set({ connected: true, linkUrl: u, demo: false });
            rememberLink(u);
          } else failed.push(u);
        } else {
          await (sim === undefined ? core.addLink(u, true) : core.addLink(u, false, sim));
          if (await closeIfRemoved(u, false)) failed.push(u);
        }
      } catch (e) {
        failed.push(u);
        console.warn("open link", u, e);
      }
    }
  } finally {
    setRestoring(false);
  }
  // Still removed: not a failure. Removed and taken back: kept for next start.
  return failed.filter((u) => !dropped.has(u));
}

/** Drop one link from "last time" (a drone the user forgot). */
export function dropOpenLink(url: string) {
  dropped.add(url);
  setPending(pending().filter((u) => u !== url));
  const { lastOpen, beforeReplay } = useSavedFleets.getState();
  if (lastOpen.includes(url)) useSavedFleets.getState().set({ lastOpen: lastOpen.filter((u) => u !== url) });
  // Forgotten during a replay: it must not come back when the replay closes.
  if (beforeReplay.includes(url)) useSavedFleets.getState().set({ beforeReplay: beforeReplay.filter((u) => u !== url) });
}

/** The user took back removing a link. If it was open last time (`last`), it stays on that list until it opens. */
export function undropOpenLink(url: string, last: boolean) {
  dropped.delete(url);
  if (last && !pending().includes(url)) setPending([...pending(), url]);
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
  let failed: string[] = [];
  let opened = 0;
  try {
    for (const u of rest) {
      if (mine !== session || !useApp.getState().connected) break;
      if (dropped.has(u)) {
        failed.push(u);
        continue;
      }
      try {
        await core.addLink(u);
        if (await closeIfRemoved(u, false)) failed.push(u);
        else opened++;
      } catch (e) {
        failed.push(u);
        console.warn("restore link", u, e);
      }
    }
  } finally {
    setRestoring(false);
  }
  if (mine !== session) return;
  // Keep the failed ones for next start: the drone may just be off now.
  failed = failed.filter((u) => !dropped.has(u));
  setPending(failed);
  const info = await core.linkInfo().catch(() => null);
  if (mine !== session) return;
  if (info) noteOpenLinks(info.links ?? [], info.connected, info.demo, info.simLinks);
  const s = useApp.getState();
  // Links, not drones: nothing may have been heard on them yet.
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

export function dronesFor(links: string[]): SavedFleet["drones"] {
  const known = useApp.getState().settings.uavcastDrones;
  return links.filter(isUavlink).map((u) => {
    const id = uavlinkId(u);
    return { id, name: known.find((d) => d.id === id)?.name ?? "" };
  });
}

/** What a drone or link in a saved fleet is called: its name now, else the one kept with the fleet, or "". */
export function fleetLinkName(f: Pick<SavedFleet, "drones" | "names">, url: string): string {
  return linkName(url) || (isUavlink(url) ? f.drones.find((d) => d.id === uavlinkId(url))?.name : f.names?.[url]) || "";
}

/** The saved fleet `name` would replace (same name, any case), other than `except`. */
export function fleetNamed(name: string, fleets: SavedFleet[], except?: string): SavedFleet | undefined {
  const n = name.trim().toLowerCase();
  return fleets.find((f) => f.id !== except && f.name.toLowerCase() === n);
}

export interface SaveOptions {
  drones?: SavedFleet["drones"];
  names?: SavedFleet["names"];
  /** Overwrite this saved fleet (it may get a new name too). */
  id?: string;
  /** The file it now lives in. */
  file?: string;
}

/**
 * Save `links` under `name`. With `id`, that fleet is overwritten (and renamed
 * to `name`); otherwise a fleet with the same name is replaced. Another fleet
 * that already has the new name is replaced too, so names stay unique.
 */
export function saveFleet(name: string, links: string[], opts: SaveOptions = {}): SavedFleet | null {
  const clean = cleanLinks(links);
  const n = name.trim().slice(0, 60);
  if (!clean.length || !n) return null;
  const { fleets } = useSavedFleets.getState();
  const target = opts.id ? fleets.find((f) => f.id === opts.id) : undefined;
  const same = fleetNamed(n, fleets, target?.id);
  const old = target ?? same;
  const fleet: SavedFleet = {
    id: old?.id ?? newId(),
    name: n,
    links: clean,
    drones: opts.drones ?? dronesFor(clean),
    names: opts.names ?? linkNamesFor(clean),
    saved: Date.now(),
  };
  const file = opts.file ?? old?.file;
  if (file) fleet.file = file;
  const gone = new Set([fleet.id, same?.id]);
  useSavedFleets.getState().set({ fleets: [fleet, ...fleets.filter((f) => !gone.has(f.id))] });
  // The fleet that replaced the open one by name is the open one now.
  const { loadedId } = useSavedFleets.getState();
  if (same && loadedId === same.id && same.id !== fleet.id) useSavedFleets.getState().set({ loadedId: fleet.id });
  return fleet;
}

export function deleteFleet(id: string) {
  const { fleets, loadedId } = useSavedFleets.getState();
  useSavedFleets.getState().set({ fleets: fleets.filter((f) => f.id !== id), ...(loadedId === id ? { loadedId: "" } : {}) });
}

/** What saving `links` over `fleet` changes: links added and removed. */
export function fleetChanges(fleet: Pick<SavedFleet, "links">, links: string[]): { added: string[]; removed: string[] } {
  const clean = cleanLinks(links);
  return { added: clean.filter((u) => !fleet.links.includes(u)), removed: fleet.links.filter((u) => !clean.includes(u)) };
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
  // One renamed since the fleet was saved keeps its new name, as the lists show it.
  for (const d of fleet.drones) if (d.name) rememberDrone(d.id, linkName(`${UAVLINK_PREFIX}${d.id}`) ? "" : d.name);
  applyLinkNames(fleet.names);
  if (useApp.getState().connected) await core.disconnect().catch(() => {});
  useApp.getState().set({ connected: false });
  const failed = await openLinks(fleet.links, mine);
  if (mine !== session) return;
  const total = fleet.links.filter((u) => !dropped.has(u)).length;
  if (!total) return;
  // Until the user leaves these links, Save offers to update this fleet.
  if (failed.length < total) useSavedFleets.getState().set({ loadedId: fleet.id });
  const info = await core.linkInfo().catch(() => null);
  if (mine !== session) return;
  if (info) noteOpenLinks(info.links ?? [], info.connected, info.demo, info.simLinks);
  const st = useApp.getState();
  if (failed.length === total) st.toast("error", i18n.t("fleets.openFailedAll", { name: fleet.name }));
  else if (failed.length) st.toast("warn", i18n.t("fleets.openedSome", { name: fleet.name, count: total - failed.length, total }));
  else st.toast("ok", i18n.t("fleets.opened", { name: fleet.name, count: total }));
}

/**
 * Open these links together, as last time: the first as the main link. Asks
 * first while any vehicle is armed. `again`: they are the ones open now, so
 * they are still the saved fleet they were opened from.
 */
export async function openTogether(links: string[], again = false) {
  if (opening) return;
  opening = true;
  try {
    await guardLinkChange(async () => {
      const { loadedId } = useSavedFleets.getState();
      forgetOpenLinks();
      if (again) useSavedFleets.getState().set({ loadedId });
      const mine = session;
      // Kept from the start: with every drone still off, the list is there for the next try or the next start.
      const kept = (l: string[]) => l.filter((u) => !simLinks.has(u));
      setPending(kept(cleanLinks(links)));
      useSavedFleets.getState().set({ lastOpen: pending() });
      if (useApp.getState().connected) await core.disconnect().catch(() => {});
      useApp.getState().set({ connected: false });
      const failed = await openLinks(cleanLinks(links), mine);
      if (mine !== session) return;
      // The ones that didn't open stay on the list for next start: the drone may just be off.
      setPending(kept(failed));
      const info = await core.linkInfo().catch(() => null);
      if (mine !== session) return;
      if (info) noteOpenLinks(info.links ?? [], info.connected, info.demo, info.simLinks);
      if (failed.length) useApp.getState().toast("warn", i18n.t("fleets.restoreFailed", { count: failed.length }));
    });
  } finally {
    opening = false;
  }
}

/** Give links without a name the one a fleet kept for them. */
function applyLinkNames(names: SavedFleet["names"]) {
  for (const [u, n] of Object.entries(names ?? {})) if (n && !linkName(u)) setLinkName(u, n);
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

export const fileName = (name: string) => `${name.replace(/[^\p{L}\p{N} _-]+/gu, "").trim() || "fleet"}.json`;

const fileText = (f: Pick<SavedFleet, "name" | "links" | "drones" | "names">) => JSON.stringify(fleetToFile(f), null, 2);

/** The last part of a file path, for messages: "DF Fleet.json". */
export const baseName = (path: string) => path.split(/[\\/]/).pop() || path;

/**
 * Save a fleet to a file through the save dialog, which starts at the file it
 * came from (pick it to overwrite it; the system asks first). A saved fleet
 * remembers the file, so its next Update writes there too. Returns the path.
 */
export async function exportFleet(f: Pick<SavedFleet, "name" | "links" | "drones" | "names"> & { id?: string; file?: string }): Promise<string | null> {
  try {
    const path = await core.fleetFileSaveAs(fileName(f.name), f.file ?? null, fileText(f));
    if (!path) return null;
    if (f.id) {
      const { fleets } = useSavedFleets.getState();
      useSavedFleets.getState().set({ fleets: fleets.map((x) => (x.id === f.id ? { ...x, file: path } : x)) });
    }
    useApp.getState().toast("ok", i18n.t("fleets.exported", { name: f.name, file: baseName(path) }));
    return path;
  } catch (e) {
    useApp.getState().toast("error", errorText(e));
    return null;
  }
}

/**
 * Write a saved fleet back to the file it came from. Returns false (and says
 * why) when that file can't be written; the fleet in the app is saved anyway.
 */
export async function writeFleetFile(f: SavedFleet): Promise<boolean> {
  if (!f.file) return false;
  try {
    await core.fleetFileWrite(f.file, fileText(f));
    return true;
  } catch (e) {
    useApp.getState().toast("warn", i18n.t("fleets.fileWriteFailed", { file: baseName(f.file), error: errorText(e) }));
    return false;
  }
}

/**
 * Pick a fleet file and add it to the saved fleets. Opening the same file again
 * refreshes the fleet that came from it instead of adding a copy.
 */
export async function importFleet(): Promise<SavedFleet | null> {
  try {
    const picked = await core.fleetFileOpen();
    if (picked == null) return null;
    const f = fleetFromFile(picked.text);
    for (const d of f.drones) if (d.name) rememberDrone(d.id, d.name);
    applyLinkNames(f.names);
    const { fleets } = useSavedFleets.getState();
    const from = fleets.find((x) => x.file === picked.path);
    const name = from && !fleetNamed(f.name, fleets, from.id) ? f.name : uniqueFleetName(f.name, fleets.filter((x) => x.id !== from?.id));
    const saved = saveFleet(name, f.links, { drones: f.drones, names: f.names, id: from?.id, file: picked.path });
    if (saved) useApp.getState().toast("ok", i18n.t("fleets.imported", { name: saved.name, count: saved.links.length }));
    return saved;
  } catch (e) {
    useApp.getState().toast("error", e instanceof Error ? e.message : errorText(e));
    return null;
  }
}
