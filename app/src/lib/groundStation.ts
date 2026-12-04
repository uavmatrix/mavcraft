// Ground station settings the core needs: our MAVLink system ID, whether we
// send the GCS heartbeat, and UDP forwarding of vehicle traffic. They are kept
// in the app settings and pushed to the core at startup and on every change.

import { invoke } from "@tauri-apps/api/core";
import { useApp } from "./store";

/** Push the saved ground station settings to the core. Forwarding errors reject. */
export async function applyGroundStation(): Promise<void> {
  const s = useApp.getState().settings;
  await invoke("gcs_set_identity", { sysid: s.gcsSysid, heartbeat: s.gcsHeartbeat });
  await invoke("gcs_set_forward", { target: s.mavForward ? s.mavForwardHost : null });
}
