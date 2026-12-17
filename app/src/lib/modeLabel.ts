// Mode names by vehicle id: finds the vehicle's firmware and class (active
// vehicle or fleet) and names the mode the way its pilots know it (modeName.ts).
import { useApp } from "./store";
import { useFleet } from "./fleet";
import { modeLabel, type ModeKind } from "./modeName";

export { modeLabel, type ModeKind } from "./modeName";

/** The kind of vehicle `sysid` (the active one when left out or when it is that one). */
export function vehicleKind(sysid?: number | null): ModeKind | null {
  const t = useApp.getState().t;
  if (sysid == null || t?.sysid === sysid) return t ? { firmware: t.firmware, class: t.class } : null;
  const v = useFleet.getState().vehicles.find((x) => x.sysid === sysid);
  return v ? { firmware: v.firmware, class: v.class } : null;
}

/** `modeLabel` for vehicle `sysid`, or the active vehicle. */
export const modeLabelOf = (mode: string, sysid?: number | null) => modeLabel(mode, vehicleKind(sysid));
