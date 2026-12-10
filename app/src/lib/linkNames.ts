// Names for connections. A UAVcast drone keeps its name with its Connect ID
// (settings.uavcastDrones); any other link (UDP, TCP, serial) by its URL in
// settings.linkNames. Renaming a row in the Connections drawer lands here.
import { useApp } from "./store";

const UAV = "uavlink:";

/** Longest name kept; longer ones are cut. */
export const MAX_LINK_NAME = 60;

export function cleanLinkName(name: unknown): string {
  return typeof name === "string" ? name.replace(/\s+/g, " ").trim().slice(0, MAX_LINK_NAME) : "";
}

/** The name the user gave this link, or "" when it has none. */
export function linkName(url: string): string {
  const s = useApp.getState().settings;
  if (url.startsWith(UAV)) {
    const id = url.slice(UAV.length);
    return s.uavcastDrones.find((d) => d.id === id)?.name ?? "";
  }
  return s.linkNames?.[url] ?? "";
}

/** Name a link; an empty name takes the name away so the link shows its address again. */
export function setLinkName(url: string, name: string) {
  const n = cleanLinkName(name);
  const app = useApp.getState();
  const s = app.settings;
  if (url.startsWith(UAV)) {
    const id = url.slice(UAV.length);
    const has = s.uavcastDrones.some((d) => d.id === id);
    const drones = has ? s.uavcastDrones.map((d) => (d.id === id ? { ...d, name: n } : d)) : [{ id, name: n }, ...s.uavcastDrones].slice(0, 20);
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
