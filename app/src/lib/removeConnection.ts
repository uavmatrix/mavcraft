// Removing a connection removes it everywhere it is offered: the Start screen,
// the recent links, the UAVcast drones, what reopens on start, and the saved
// fleets it is in, with the names the user gave it. Recorded flights, the
// logbook and fleet files on disk are the user's data and stay.
import { create } from "zustand";
import i18n from "../i18n";
import { errorText } from "./actions";
import { isolate } from "./bidi";
import { core } from "./core";
import { userDisconnected } from "./demo";
import { refreshLinks, useFleet } from "./fleet";
import { useKnownDrones } from "./knownDrones";
import { linkText } from "./linkLabel";
import { guarded } from "./safety";
import { dropOpenLink, forgetOpenLinks, isReplayLink, useSavedFleets, type SavedFleet } from "./savedFleets";
import { DEFAULT_SETTINGS, useApp } from "./store";
import { forgetDrone, isUavlink, unforgetDrone, uavlinkId } from "./uavlink";
import { linkKey, metaLink } from "./vehicleMetaKey";

/** Connections removed in this run. The Start screen holds on to the links it opened with, except these. */
export const useRemoved = create<{ links: string[] }>(() => ({ links: [] }));

/** The live links open now. */
function openLinks(): string[] {
  const s = useApp.getState();
  if (!s.connected || s.demo) return [];
  const { links } = useFleet.getState();
  return (links.length ? links : [s.linkUrl ?? ""]).filter((u) => u && !isReplayLink(u));
}

/**
 * What `was` had of the removed connection (`mine`), back in `now` at its old
 * place. Anything else that changed since stays as it is now.
 */
export function putBack<T>(now: T[], was: T[], mine: (x: T) => boolean): T[] {
  if (now.some(mine)) return now;
  const out = [...now];
  was.forEach((x, i) => {
    if (mine(x)) out.splice(Math.min(i, out.length), 0, x);
  });
  return out;
}

const pick = <V>(o: Record<string, V>, keep: (k: string) => boolean): Record<string, V> => Object.fromEntries(Object.entries(o).filter(([k]) => keep(k)));

/** `f` without the link, or null when that was its only one. */
export function withoutLink(f: SavedFleet, url: string): SavedFleet | null {
  const links = f.links.filter((u) => u !== url);
  if (!links.length) return null;
  return {
    ...f,
    links,
    drones: isUavlink(url) ? f.drones.filter((d) => d.id !== uavlinkId(url)) : f.drones,
    ...(f.names ? { names: pick(f.names, (u) => u !== url) } : {}),
  };
}

/** Take `url` out of everything kept on this computer. Returns the saved fleets it was in, and what puts it all back. */
export function forgetConnection(url: string): { fleets: string[]; undo: () => void } {
  const app = useApp.getState();
  const was = app.settings;
  const known = useKnownDrones.getState();
  const saved = useSavedFleets.getState();
  const id = isUavlink(url) ? uavlinkId(url) : null;

  const changed = saved.fleets.flatMap((old, at) => (old.links.includes(url) ? [{ old, at, now: withoutLink(old, url) }] : []));
  const left = saved.fleets.flatMap((f) => {
    const c = changed.find((x) => x.old === f);
    return c ? (c.now ? [c.now] : []) : [f];
  });
  const loadedGone = changed.some((c) => !c.now && c.old.id === saved.loadedId);

  if (id) forgetDrone(id);
  else dropOpenLink(url);
  useSavedFleets.getState().set({ fleets: left, ...(loadedGone ? { loadedId: "" } : {}) });
  useKnownDrones.getState().set({ list: known.list.filter((d) => d.link !== url), hidden: known.hidden.filter((u) => u !== url) });

  const s = useApp.getState().settings;
  // Names and colours are kept per port, whatever its speed: they go with the
  // last connection on it.
  const key = linkKey(url);
  const stillOn = [...s.recentLinks, ...known.list.map((d) => d.link), ...saved.lastOpen, ...left.flatMap((f) => f.links), ...Object.keys(s.linkNames)].some((u) => u !== url && linkKey(u) === key);
  const mineMeta = (k: string) => !stillOn && metaLink(k) === key;
  app.setSettings({
    recentLinks: s.recentLinks.filter((u) => u !== url),
    linkNames: pick(s.linkNames, (u) => u !== url),
    highLatencyLinks: s.highLatencyLinks.filter((u) => u !== url),
    vehicleMeta: pick(s.vehicleMeta, (k) => !mineMeta(k)),
    ...(s.lastLink === url ? { lastLink: DEFAULT_SETTINGS.lastLink } : {}),
  });

  useRemoved.setState((r) => ({ links: [...r.links, url] }));

  const undo = () => {
    useRemoved.setState((r) => ({ links: r.links.filter((u) => u !== url) }));
    if (id) unforgetDrone(id);
    const n = useApp.getState().settings;
    const is = (u: string) => u === url;
    app.setSettings({
      recentLinks: putBack(n.recentLinks, was.recentLinks, is).slice(0, 5),
      highLatencyLinks: putBack(n.highLatencyLinks, was.highLatencyLinks, is),
      linkNames: { ...pick(was.linkNames, is), ...n.linkNames },
      vehicleMeta: { ...pick(was.vehicleMeta, mineMeta), ...n.vehicleMeta },
      uavcastDrones: putBack(n.uavcastDrones, was.uavcastDrones, (d) => d.id === id),
      linkVideoRestore: putBack(n.linkVideoRestore, was.linkVideoRestore, (p) => p.id === id),
      ...(was.lastLink === url && n.lastLink === DEFAULT_SETTINGS.lastLink ? { lastLink: url } : {}),
    });
    const k = useKnownDrones.getState();
    k.set({ list: putBack(k.list, known.list, (d) => d.link === url) });
    const f = useSavedFleets.getState();
    // A fleet saved again or deleted since stays as the user left it.
    const fleets = f.fleets.map((x) => changed.find((c) => c.now === x)?.old ?? x);
    for (const c of changed) if (!c.now && !fleets.some((x) => x.id === c.old.id || x.name.toLowerCase() === c.old.name.toLowerCase())) fleets.splice(Math.min(c.at, fleets.length), 0, c.old);
    f.set({ fleets, lastOpen: putBack(f.lastOpen, saved.lastOpen, is), beforeReplay: putBack(f.beforeReplay, saved.beforeReplay, is) });
  };
  return { fleets: changed.map((c) => c.old.name), undo };
}

/**
 * The user removes a connection: close it when it is open (asks first while a
 * drone on it is armed), forget it everywhere and offer Undo. `name` is what
 * it was shown as.
 */
export async function removeConnection(url: string, name = linkText(url)) {
  const open = openLinks();
  if (open.includes(url)) {
    const armed = useFleet.getState().vehicles.some((v) => v.link === url && v.armed);
    let closed = false;
    await guarded({ kind: "disconnect" }, armed, async () => {
      try {
        if (open.length > 1) await core.removeLink(url);
        else {
          forgetOpenLinks();
          userDisconnected();
          await core.disconnect();
        }
        closed = true;
      } catch (e) {
        useApp.getState().toast("error", errorText(e));
      }
    });
    if (!closed) return;
  }
  const { fleets, undo } = forgetConnection(url);
  if (open.length > 1) void refreshLinks();
  sayRemoved(name, fleets, undo);
}

/** Take one drone off the Start screen: its connection too, unless other drones known here use the same one. */
export async function removeDrone(link: string, sysid: number | undefined, name: string) {
  const { list, set } = useKnownDrones.getState();
  const mine = (d: (typeof list)[number]) => d.link === link && d.sysid === sysid;
  if (!list.some((d) => d.link === link && !mine(d))) return removeConnection(link, name);
  set({ list: list.filter((d) => !mine(d)) });
  sayRemoved(name, [], () => {
    const k = useKnownDrones.getState();
    k.set({ list: putBack(k.list, list, mine) });
  });
}

function sayRemoved(name: string, fleets: string[], undo: () => void) {
  const t = i18n.t.bind(i18n);
  const text = fleets.length ? t("connections.removedFleets", { name: isolate(name), fleets: fleets.map(isolate).join(", ") }) : t("connections.removed", { name: isolate(name) });
  useApp.getState().toast("ok", text, { action: { label: t("common.undo"), run: undo } });
}
