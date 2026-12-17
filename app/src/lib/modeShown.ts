// Whether a vehicle has a flight mode to show. A balloon, rocket or other
// vehicle without an autopilot the core knows has no modes: its mode is
// always UNKNOWN, which says nothing, so the top bar and HUD leave it out.
import type { Telemetry } from "./core";

export function modeShown(t: Pick<Telemetry, "mode" | "firmware"> | null | undefined): boolean {
  if (!t?.mode) return false;
  return !(t.mode === "UNKNOWN" && (t.firmware === "generic" || t.firmware === null));
}
