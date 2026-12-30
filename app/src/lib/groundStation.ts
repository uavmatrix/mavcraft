// Ground station settings the core needs: our MAVLink system ID, whether we
// send the GCS heartbeat, view only, and UDP forwarding of vehicle traffic. They are kept
// in the app settings and pushed to the core at startup and on every change.
// Cursor-on-Target output (TAK) is started the same way.

import { invoke } from "./vehicleInvoke";
import { useApp, type Settings } from "./store";
import { errorText } from "./actions";
import i18n from "../i18n";

/** The system ID of the heartbeat in view only (core: view_only.rs). */
const VIEW_ONLY_SYSID = 253;

type Identity = Pick<Settings, "gcsSysid" | "gcsHeartbeat" | "viewOnly">;

/**
 * Whether vehicles stop hearing our heartbeat when the settings go from `now`
 * to `next`: it is turned off, or comes from another system ID (view only
 * has its own). A vehicle that follows this ground station then runs into its
 * GCS failsafe a few seconds later.
 */
export function stopsHeartbeat(now: Identity, next: Identity): boolean {
  const from = (s: Identity) => (!s.gcsHeartbeat ? null : s.viewOnly ? VIEW_ONLY_SYSID : s.gcsSysid);
  if (from(now) === null) return false;
  // PX4 takes any ground station's heartbeat, so it misses the view-only one too.
  if (from(next) === null) return true;
  return !now.viewOnly && from(next) !== from(now);
}

/** Push the saved ground station settings to the core. Forwarding errors reject. */
export async function applyGroundStation(): Promise<void> {
  const s = useApp.getState().settings;
  await invoke("gcs_set_identity", { sysid: s.gcsSysid, heartbeat: s.gcsHeartbeat });
  // View only first refuses in the core, so nothing slips through while the rest applies.
  await invoke("set_view_only", { on: !!s.viewOnly });
  // The number tells the core which address was asked for last: looking one up can take a while.
  const asked = await invoke<number>("gcs_stop_forward");
  if (s.mavForward && s.mavForwardHost.trim()) await invoke("gcs_set_forward", { target: s.mavForwardHost, asked });
}

/** `applyGroundStation`, turning forwarding off and saying why when its target can't be used. */
export async function applyGroundStationOrSay(): Promise<void> {
  const sent = useApp.getState().settings;
  try {
    await applyGroundStation();
  } catch (e) {
    const s = useApp.getState();
    // A slow name lookup that failed after the user typed another address: that one counts.
    if (!s.settings.mavForward || s.settings.mavForwardHost !== sent.mavForwardHost) return;
    s.setSettings({ mavForward: false });
    s.toast("error", i18n.t("groundStation.forwardError", { error: errorText(e) }));
  }
}

/** Start, restart or stop the Cursor-on-Target output from the saved settings. Errors reject. */
export async function applyCot(): Promise<void> {
  const s = useApp.getState().settings;
  await invoke("cot_set", {
    target: s.cotOut ? s.cotTarget : null,
    callsign: s.cotCallsign,
    affiliation: s.cotAffiliation,
  });
}

export interface CotStatus {
  running: boolean;
  target: string;
  sent: number;
  vehicles: number;
  error: string | null;
}

export const cotStatus = () => invoke<CotStatus>("cot_status");
