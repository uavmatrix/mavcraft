import { listen } from "@tauri-apps/api/event";
import { core, inTauri } from "./core";
import { openAddDrone, useFleet } from "./fleet";
import { parseConnectQr } from "./uavlink";

/**
 * A `uavcast-link:<connect id>?name=<board>` deep link handed to the app by the
 * operating system — from Fleet Manager's "Open in MavCraft", a shared link or a
 * QR code. It only fills the Connect ID into the "Add vehicle" panel and opens
 * it; the user reviews it and presses Connect. The app never connects on its own
 * from a link, and ignores anything that is not a valid Connect ID.
 *
 * Returns true when a Connect ID was accepted and the panel opened.
 */
export function handleUavcastLinkUrl(url: string): boolean {
  // Some platforms hand over the scheme as `uavcast-link://<id>`; the QR and
  // Fleet Manager use `uavcast-link:<id>`. Accept both.
  const parsed = parseConnectQr(url.replace(/^uavcast-link:\/\//, "uavcast-link:"));
  if (!parsed) return false;
  useFleet.getState().set({ addDronePrefill: { id: parsed.id, name: parsed.name } });
  openAddDrone();
  return true;
}

/** Ask the shell for a `uavcast-link:` deep link waiting since launch, and fill
 * it in. The shell holds the link until we ask, so one that arrives before the
 * UI has loaded is not lost. */
async function takePendingLink(): Promise<void> {
  if (!inTauri) return;
  try {
    const url = await core.uavlinkTakePendingLink();
    if (url) handleUavcastLinkUrl(url);
  } catch {
    // No link waiting, or the command is unavailable: nothing to fill in.
  }
}

/**
 * Listen for `uavcast-link:` deep links. The shell forwards one as a
 * `uavcast-link` nudge once it has stored it (first launch via the deep-link
 * plugin, a second launch whose argument the single-instance plugin forwards,
 * and macOS/iOS open-URL); we also drain anything waiting at start.
 */
export function startUavcastLinkListener(): () => void {
  let off = () => {};
  void takePendingLink();
  void listen("uavcast-link", () => {
    void takePendingLink();
  }).then((u) => {
    off = u;
  });
  return () => off();
}
