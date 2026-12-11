// Ground station settings the core needs: our MAVLink system ID, whether we
// send the GCS heartbeat, view only, and UDP forwarding of vehicle traffic. They are kept
// in the app settings and pushed to the core at startup and on every change.
// Cursor-on-Target output (TAK) is started the same way.

import { invoke } from "@tauri-apps/api/core";
import { useApp } from "./store";

/** Push the saved ground station settings to the core. Forwarding errors reject. */
export async function applyGroundStation(): Promise<void> {
  const s = useApp.getState().settings;
  await invoke("gcs_set_identity", { sysid: s.gcsSysid, heartbeat: s.gcsHeartbeat });
  // View only first refuses in the core, so nothing slips through while the rest applies.
  await invoke("set_view_only", { on: !!s.viewOnly });
  await invoke("gcs_set_forward", { target: s.mavForward ? s.mavForwardHost : null });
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
