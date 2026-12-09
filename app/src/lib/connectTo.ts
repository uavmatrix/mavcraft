import { core } from "./core";
import { run, rememberLink } from "./actions";
import { guardLinkChange } from "./safety";
import { useApp } from "./store";
import { forgetOpenLinks } from "./savedFleets";

/** Close the current link (if any) and open `url`, remembering it on success. */
export async function connectTo(url: string) {
  await guardLinkChange(async () => {
    // A new link replaces the set: next start reopens this one, not last time's drones.
    forgetOpenLinks();
    if (useApp.getState().connected) await core.disconnect().catch(() => {});
    // Picked by the user: the vehicle heard there joins the fleet by itself.
    const ok = await run(core.connect(url, true));
    if (ok !== undefined) rememberLink(url);
  });
}
