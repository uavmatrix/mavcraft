// Names, colours and icon sizes the user gave a vehicle belong to that vehicle
// on its link, not to its MAVLink id alone: two different drones can both be
// id 1 (a flight controller on USB, another drone on a direct link), and a
// name given to one must not show on the other.
//
// settings.vehicleMeta keeps them under "<sysid>@<link>" ("1@uavlink:dc1f…",
// "1@serial:COM5"). Entries from before this change are keyed by the id alone
// ("1"); such an entry applies to a vehicle with that id only while no link
// has its own entry for the id, and never when its name is another link's name
// (it was given to that link's drone). It is moved to one link the first time
// that link's drone is seen (adoptLegacyMeta).
import type { IconSize } from "./iconSize";

export interface VehicleMeta {
  name?: string;
  color?: string;
  iconSize?: IconSize;
}
export type MetaMap = Record<string, VehicleMeta>;

/** The link part of the key: a serial port (MAVLink or MSP) without its baud rate, any other link as it is. */
export function linkKey(link: string): string {
  if (link.startsWith("serial:") || link.startsWith("msp:serial:")) return link.replace(/:\d+$/, "");
  return link;
}

export function metaKey(sysid: number, link: string): string {
  return `${sysid}@${linkKey(link)}`;
}

/** The vehicle id a key is for ("1@udp://…" and "1" are both 1), NaN for anything else. */
export function metaSysid(key: string): number {
  const m = /^(\d+)(@|$)/.exec(key);
  return m ? Number(m[1]) : NaN;
}

/** The link of a "<sysid>@<link>" key, or null for an id-only key. */
export function metaLink(key: string): string | null {
  const at = key.indexOf("@");
  return at < 0 ? null : key.slice(at + 1);
}

/** Addresses of the built-in simulators, the demo and replayed logs: no real drone's. */
const PRETEND_LINK = /^(tcpout:127\.0\.0\.1:|udpin:127\.0\.0\.1:|replay:)/;

/** The "<sysid>@<link>" keys kept for this id. */
export function ownKeys(meta: MetaMap, sysid: number): string[] {
  const p = `${sysid}@`;
  return Object.keys(meta).filter((k) => k.startsWith(p));
}

/** Those given to a drone. A name on a simulator says nothing about the drone with that id. */
function droneKeys(meta: MetaMap, sysid: number): string[] {
  return ownKeys(meta, sysid).filter((k) => !PRETEND_LINK.test(metaLink(k) ?? ""));
}

/**
 * The link an id-only entry was given on, when its name is the name of one
 * link the user knows (a UAVcast drone, a renamed link): `linkNamed` finds it.
 */
function legacyHome(legacy: VehicleMeta, linkNamed: (name: string) => string | null): string | null {
  return legacy.name ? linkNamed(legacy.name) : null;
}

/**
 * What the user gave vehicle `sysid` on `link`. With no link (the vehicle is
 * not connected now) it is the id's only entry, if there is just one.
 * `linkNamed(name)` gives the one link that goes by `name`, or null.
 */
export function lookupMeta(meta: MetaMap, sysid: number, link: string | undefined, linkNamed: (name: string) => string | null = () => null): VehicleMeta | undefined {
  if (link !== undefined) {
    const own = meta[metaKey(sysid, link)];
    if (own) return own;
  }
  const legacy = meta[String(sysid)];
  const keyed = ownKeys(meta, sysid);
  if (link === undefined) {
    if (legacy) return legacy;
    return keyed.length === 1 ? meta[keyed[0]] : undefined;
  }
  if (!legacy || droneKeys(meta, sysid).length > 0) return undefined;
  const home = legacyHome(legacy, linkNamed);
  if (home !== null && linkKey(home) !== linkKey(link)) return undefined;
  return legacy;
}

/**
 * Moves id-only entries to "<sysid>@<link>": to the link whose name is the
 * entry's name, else to the link the vehicle with that id is on now (`seen`).
 * Returns the new map, or null when nothing changed.
 */
export function adoptLegacyMeta(meta: MetaMap, seen: { sysid: number; link: string }[], linkNamed: (name: string) => string | null): MetaMap | null {
  const out: MetaMap = { ...meta };
  let changed = false;
  for (const k of Object.keys(meta)) {
    if (!/^\d+$/.test(k)) continue;
    const sysid = Number(k);
    const legacy = meta[k];
    // A link with its own entry already: the old one no longer applies anywhere.
    if (droneKeys(out, sysid).length === 0) {
      const home = legacyHome(legacy, linkNamed);
      const here = seen.filter((v) => v.sysid === sysid);
      const target = home ?? (here.length === 1 ? here[0].link : null);
      if (target === null) continue;
      out[metaKey(sysid, target)] = legacy;
    }
    delete out[k];
    changed = true;
  }
  return changed ? out : null;
}
