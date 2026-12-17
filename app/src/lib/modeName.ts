// A flight mode's name for the operator, by vehicle type. The core names modes
// the way the firmware does (ALT_HOLD); pilots of some vehicles know a mode by
// another name (ArduSub's ALT_HOLD holds depth: "Depth hold"). Every place that
// shows a vehicle's mode names it the same way, through here or `modeLabelOf`
// (lib/modeLabel.ts, which finds the vehicle by its id). No store imports
// here: modules the store itself imports use this.
import i18n from "../i18n";
import type { Firmware, VehicleClass } from "./core";

/** What tells the mode names apart: the firmware and the vehicle class. */
export interface ModeKind {
  firmware?: Firmware | null;
  class?: VehicleClass | null;
}

/** The i18n key group a vehicle's mode names come from first, before `mode.`. */
function ownKeys(kind: ModeKind | null | undefined): string | null {
  if (kind?.firmware === "ardupilot" && kind.class === "sub") return "sub.mode";
  return null;
}

/** `mode` as the operator knows it on a vehicle of `kind` (the raw name when nothing fits). */
export function modeLabel(mode: string, kind?: ModeKind | null): string {
  const own = ownKeys(kind);
  if (own && i18n.exists(`${own}.${mode}`)) return i18n.t(`${own}.${mode}`);
  return i18n.t(`mode.${mode}`, { defaultValue: mode });
}
