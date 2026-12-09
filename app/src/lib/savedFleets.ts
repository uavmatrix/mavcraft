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
  /** ms since epoch. */
  saved: number;
}

export const useSavedFleets = definePrefs("fleets", {
  /** Every link open when the app last ran, main link first. */
  lastOpen: [] as string[],
  fleets: [] as SavedFleet[],
});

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
export function cleanLinks(urls: unknown): string[] {
  if (!Array.isArray(urls)) return [];
  const out: string[] = [];
  for (const u of urls) {
    const c = cleanLink(u);
    if (c && !out.includes(c)) out.push(c);
  }
  return out.slice(0, MAX_FLEET_LINKS);
}

// ---------------------------------------------------------------- last time

/** Set while links are being reopened, so the half-open set isn't saved as "last time". */
let restoring = false;

/** Keep the links open now as the ones to reopen next start. Called whenever the core's list changes. */
export function noteOpenLinks(links: string[], connected: boolean, demo: boolean) {
  if (restoring || demo || !connected || links.length === 0) return;
  const clean = cleanLinks(links);
  const prev = useSavedFleets.getState().lastOpen;
  if (clean.length === prev.length && clean.every((u, i) => u === prev[i])) return;
  useSavedFleets.getState().set({ lastOpen: clean });
}

/** The user disconnected everything: start with nothing extra next time. */
export function forgetOpenLinks() {
  useSavedFleets.getState().set({ lastOpen: [] });
}

/**
 * After the startup connect opened `main`, add the other links of `want` (the
 * links open last time, read before connecting). Links that fail are reported
 * once and kept for next start.
 */
export async function restoreOtherLinks(main: string, want: string[]) {
  // If startup found the vehicle on another link, the rest still comes back.
  const rest = want.filter((u) => u !== main);
  if (!rest.length) return;
  restoring = true;
  const failed: string[] = [];
  try {
    for (const u of rest) {
      if (!useApp.getState().connected) break;
      await core.addLink(u).catch((e) => {
        failed.push(u);
        console.warn("restore link", u, e);
      });
    }
  } finally {
    restoring = false;
  }
  // Keep the failed ones for next start: the drone may just be off now.
  const links = await core.linkInfo().then((i) => i.links ?? []).catch(() => [] as string[]);
  if (links.length) useSavedFleets.getState().set({ lastOpen: cleanLinks([...links, ...failed]) });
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

function dronesFor(links: string[]): SavedFleet["drones"] {
  const known = useApp.getState().settings.uavcastDrones;
  return links.filter(isUavlink).map((u) => {
    const id = uavlinkId(u);
    return { id, name: known.find((d) => d.id === id)?.name ?? "" };
  });
}

/** Save `links` under `name`; a fleet with the same name is replaced. */
export function saveFleet(name: string, links: string[]): SavedFleet | null {
  const clean = cleanLinks(links);
  const n = name.trim().slice(0, 60);
  if (!clean.length || !n) return null;
  const { fleets } = useSavedFleets.getState();
  const old = fleets.find((f) => f.name.toLowerCase() === n.toLowerCase());
  const fleet: SavedFleet = { id: old?.id ?? newId(), name: n, links: clean, drones: dronesFor(clean), saved: Date.now() };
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

/**
 * Close what is open and open every link of the fleet: the first as the main
 * link, the rest added next to it. Asks first while a vehicle is armed.
 */
export async function openFleet(fleet: SavedFleet) {
  await guardLinkChange(async () => {
    const s = useApp.getState();
    for (const d of fleet.drones) if (d.name) rememberDrone(d.id, d.name);
    if (s.connected) await core.disconnect().catch(() => {});
    useApp.getState().set({ connected: false });
    const [main, ...rest] = fleet.links;
    if (!main) return;
    const failed: string[] = [];
    restoring = true;
    try {
      try {
        await core.connect(main);
        useApp.getState().set({ connected: true, linkUrl: main, demo: false });
        rememberLink(main);
      } catch (e) {
        failed.push(main);
        console.warn("open fleet", main, e);
      }
      for (const u of rest) {
        // With the main link down, the first that opens becomes the main one.
        const p = useApp.getState().connected ? core.addLink(u) : core.connect(u).then(() => useApp.getState().set({ connected: true, linkUrl: u, demo: false }));
        await p.catch((e) => {
          failed.push(u);
          console.warn("open fleet", u, e);
        });
      }
    } finally {
      restoring = false;
    }
    const links = await core.linkInfo().then((i) => i.links ?? []).catch(() => [] as string[]);
    noteOpenLinks(links, useApp.getState().connected, false);
    const st = useApp.getState();
    if (failed.length === fleet.links.length) st.toast("error", i18n.t("fleets.openFailedAll", { name: fleet.name }));
    else if (failed.length) st.toast("warn", i18n.t("fleets.openedSome", { name: fleet.name, count: fleet.links.length - failed.length, total: fleet.links.length }));
    else st.toast("ok", i18n.t("fleets.opened", { name: fleet.name, count: fleet.links.length }));
  });
}

// ---------------------------------------------------------------- files

export interface FleetFile {
  format: typeof FLEET_FILE_FORMAT;
  version: 1;
  name: string;
  links: string[];
  drones: { id: string; name: string }[];
}

export function fleetToFile(f: Pick<SavedFleet, "name" | "links" | "drones">): FleetFile {
  return { format: FLEET_FILE_FORMAT, version: 1, name: f.name, links: f.links, drones: f.drones };
}

/** Read a fleet file; throws a translated message when it isn't one. */
export function fleetFromFile(text: string): Pick<SavedFleet, "name" | "links" | "drones"> {
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    throw new Error(i18n.t("fleets.fileNotJson"));
  }
  const d = doc as Partial<FleetFile> | null;
  if (!d || typeof d !== "object" || d.format !== FLEET_FILE_FORMAT) throw new Error(i18n.t("fleets.fileWrongKind"));
  if (typeof d.version !== "number" || d.version > 1) throw new Error(i18n.t("fleets.fileTooNew"));
  const links = cleanLinks(d.links);
  if (!links.length) throw new Error(i18n.t("fleets.fileEmpty"));
  const ids = new Set(links.filter(isUavlink).map(uavlinkId));
  const drones = (Array.isArray(d.drones) ? d.drones : [])
    .map((x) => ({ id: parseConnectId(String((x as { id?: unknown })?.id ?? "")), name: String((x as { name?: unknown })?.name ?? "").slice(0, 60) }))
    .filter((x): x is { id: string; name: string } => !!x.id && ids.has(x.id));
  const name = (typeof d.name === "string" ? d.name.trim().slice(0, 60) : "") || defaultFleetName(useSavedFleets.getState().fleets);
  return { name, links, drones };
}

const fileName = (name: string) => `${name.replace(/[^\p{L}\p{N} _-]+/gu, "").trim() || "fleet"}.json`;

export async function exportFleet(f: Pick<SavedFleet, "name" | "links" | "drones">) {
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
    const saved = saveFleet(f.name, f.links);
    if (saved) useApp.getState().toast("ok", i18n.t("fleets.imported", { name: saved.name, count: saved.links.length }));
    return saved;
  } catch (e) {
    useApp.getState().toast("error", e instanceof Error ? e.message : errorText(e));
    return null;
  }
}
