import { listen } from "@tauri-apps/api/event";
import i18n from "../i18n";
import { core, inTauri } from "./core";
import { openAddDrone, useFleet } from "./fleet";
import { setFold } from "./folds";
import { useApp } from "./store";
import { parseConnectQr } from "./uavlink";

/** When the last "link is ready" toast was shown, to rate-limit it. */
let lastLinkToastAt = 0;

/**
 * A `uavcast-link:<connect id>?name=<board>` deep link handed to the app by the
 * operating system — from Fleet Manager's "Open in MavCraft", a shared link or a
 * QR code. Only the Connect ID is taken from the link (never the name, which a
 * web page could use to impersonate a drone the user already has); it fills the
 * "Add vehicle" panel for the user to review and press Connect. The app never
 * connects on its own from a link, and ignores anything that is not a valid
 * Connect ID.
 *
 * While a vehicle is in use (connected or armed, not the demo's) the panel is not forced open
 * and the view is not taken over — a link must not disturb the current
 * connection or cover the flight controls; the Connect ID waits in the panel
 * and a toast says it is ready, at most once every few seconds so a web page
 * can't spam the view.
 *
 * Returns true when a Connect ID was accepted.
 */
export function handleUavcastLinkUrl(url: string): boolean {
  // Some platforms hand over the scheme as `uavcast-link://<id>`; the QR and
  // Fleet Manager use `uavcast-link:<id>`. Accept both. The `name` is dropped.
  const parsed = parseConnectQr(url.replace(/^uavcast-link:\/\//, "uavcast-link:"));
  if (!parsed) return false;
  useFleet.getState().set({ addDronePrefill: parsed.id });
  const { connected, demo } = useApp.getState();
  const inUse = !demo && (connected || useFleet.getState().vehicles.some((v) => v.armed));
  if (inUse) {
    const now = Date.now();
    if (now - lastLinkToastAt > 4000) {
      lastLinkToastAt = now;
      useApp.getState().toast("info", i18n.t("uavlink.linkReady"));
    }
    return true;
  }
  // Safe to open. Show the UAVcast tab (where the Connect ID goes) only when
  // opening the panel fresh — never steal the tab from someone who already has
  // the panel open and may be typing another connection on the UDP/TCP tab.
  if (!useFleet.getState().addDrone) {
    useApp.getState().setSettings({ connectTab: "uavcast" });
    // The section may be closed, as the user left it (during the demo it always starts closed).
    setFold(demo ? "link.switch" : "link.connect", true);
  }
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
