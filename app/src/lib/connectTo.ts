import { core, isCoreError } from "./core";
import { makeActive, useFleet } from "./fleet";
import { run, rememberLink } from "./actions";
import { guardLinkChange } from "./safety";
import { useApp } from "./store";
import { closeIfRemoved, forgetOpenLinks, openTogether } from "./savedFleets";

/** "cancelled": the user disconnected or picked another link while this one was opening, and that counts. */
const quietIfCancelled = (e: unknown) => (isCoreError(e) && e.code === "cancelled" ? undefined : Promise.reject(e));

/** Open `url` next to the links that are open, for one more drone. True once it is open. */
export const connectAnother = async (url: string, join?: boolean): Promise<boolean> =>
  (await run(
    core
      .addLink(url, join)
      .then(() => true)
      .catch(quietIfCancelled),
  )) === true;

/** Close the current link (if any) and open `url`, remembering it on success. */
export async function connectTo(url: string, sysid?: number) {
  stopWaiting();
  await guardLinkChange(async () => {
    // A new link replaces the set: next start reopens this one, not last time's drones.
    forgetOpenLinks();
    if (useApp.getState().connected) await core.disconnect().catch(() => {});
    // Picked by the user: the vehicle heard there joins the fleet by itself.
    const ok = await run(core.connect(url, true).catch(quietIfCancelled));
    if (ok === undefined || (await closeIfRemoved(url, true))) return;
    rememberLink(url);
    if (sysid !== undefined) stopWaiting = whenHeard(url, sysid);
  });
}

/**
 * Close every open link and open it again, for settings that count from the
 * next connect (signing). The drone in use stays the one in use.
 */
export async function reconnect() {
  const { links, vehicles } = useFleet.getState();
  const own = vehicles.find((v) => v.active);
  const first = own && links.includes(own.link) ? own.link : (links[0] ?? useApp.getState().linkUrl);
  if (!first) return;
  if (links.length < 2) return connectTo(first, own?.sysid);
  stopWaiting();
  await openTogether([first, ...links.filter((u) => u !== first)], true);
  if (own?.link === first) stopWaiting = whenHeard(first, own.sysid);
}

const WAIT_MS = 60_000;
let stopWaiting = () => {};

/**
 * The first drone heard becomes the one in use, and several can share a link or
 * open together: switch to `sysid` when it is heard on `url`. Not once the user
 * picked another drone or link in the meantime.
 */
function whenHeard(url: string, sysid: number): () => void {
  let first: number | null = null;
  let open = false;
  const look = () => {
    // The address comes a moment after the connect; another one after that is another link.
    if (useApp.getState().linkUrl === url) open = true;
    else if (open) return stop();
    const { vehicles } = useFleet.getState();
    const active = vehicles.find((v) => v.active)?.sysid ?? null;
    if (active === sysid || (first !== null && active !== null && active !== first)) return stop();
    first ??= active;
    if (active === null || !vehicles.some((v) => v.sysid === sysid && v.link === url)) return;
    stop();
    void makeActive(sysid);
  };
  const off = useFleet.subscribe(look);
  const timer = setTimeout(() => stop(), WAIT_MS);
  const stop = () => {
    off();
    clearTimeout(timer);
  };
  return stop;
}
