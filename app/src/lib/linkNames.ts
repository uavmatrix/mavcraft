// Names for connections. A UAVcast drone keeps its name with its Connect ID
// (settings.uavcastDrones); any other link (UDP, TCP, serial) by its URL in
// settings.linkNames. Renaming a row in the Connections drawer lands here.
import { useApp } from "./store";

const UAV = "uavlink:";

/** Longest name kept; longer ones are cut. */
export const MAX_LINK_NAME = 60;

/**
 * How many UAVcast drones are remembered, with their names. Well above the
 * links one saved fleet can hold, so opening a big fleet drops nobody's name.
 */
export const MAX_REMEMBERED_DRONES = 200;

export function cleanLinkName(name: unknown): string {
  return typeof name === "string" ? name.replace(/\s+/g, " ").trim().slice(0, MAX_LINK_NAME) : "";
}

/**
 * The name the user gave this link, or "" when it has none. A UAVcast drone
 * the user hasn't named goes by the board name its owner set in UAVcast.
 */
export function linkName(url: string): string {
  const s = useApp.getState().settings;
  if (url.startsWith(UAV)) {
    const id = url.slice(UAV.length);
    const d = s.uavcastDrones.find((x) => x.id === id);
    return d?.name || d?.boardName || "";
  }
  return s.linkNames?.[url] ?? "";
}

/** Name a link; an empty name takes the name away so the link shows its board name or address again. */
export function setLinkName(url: string, name: string) {
  const n = cleanLinkName(name);
  const app = useApp.getState();
  const s = app.settings;
  if (url.startsWith(UAV)) {
    const id = url.slice(UAV.length);
    const old = s.uavcastDrones.find((d) => d.id === id);
    // Keeping the board name as it is: no name of our own, so a rename in UAVcast still shows.
    const own = old?.boardName && n === old.boardName ? "" : n;
    const drones = old ? s.uavcastDrones.map((d) => (d.id === id ? { ...d, name: own } : d)) : [{ id, name: own }, ...s.uavcastDrones].slice(0, MAX_REMEMBERED_DRONES);
    app.setSettings({ uavcastDrones: drones });
    return;
  }
  const names = { ...(s.linkNames ?? {}) };
  if (n) names[url] = n;
  else delete names[url];
  app.setSettings({ linkNames: names });
}

/** Names for these non-UAVcast links, for a saved fleet or a fleet file. */
export function linkNamesFor(links: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const u of links) {
    if (u.startsWith(UAV)) continue;
    const n = linkName(u);
    if (n) out[u] = n;
  }
  return out;
}

/**
 * The one link that goes by `name` (a UAVcast drone by its name or board
 * name, another link by the name it was given), or null when none or more
 * than one does.
 */
export function linkNamed(name: string): string | null {
  const want = cleanLinkName(name).toLowerCase();
  if (!want) return null;
  const s = useApp.getState().settings;
  const hits = new Set<string>();
  for (const d of s.uavcastDrones) {
    if ([d.name, d.boardName].some((n) => cleanLinkName(n).toLowerCase() === want)) hits.add(`${UAV}${d.id}`);
  }
  for (const [u, n] of Object.entries(s.linkNames ?? {})) if (cleanLinkName(n).toLowerCase() === want) hits.add(u);
  return hits.size === 1 ? [...hits][0] : null;
}
