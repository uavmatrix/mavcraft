import { core } from "./core";
import { run, rememberLink } from "./actions";
import { guardLinkChange } from "./safety";
import { useApp } from "./store";

/** Close the current link (if any) and open `url`, remembering it on success. */
export async function connectTo(url: string) {
  await guardLinkChange(async () => {
    if (useApp.getState().connected) await core.disconnect().catch(() => {});
    const ok = await run(core.connect(url));
    if (ok !== undefined) rememberLink(url);
  });
}
