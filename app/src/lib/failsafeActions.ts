import { docFor, valueList, type Docs } from "./paramDocs";
import type { VehicleClass } from "./core";

/**
 * Choices for a failsafe action parameter. The numbers mean different things
 * per vehicle (Copter BATT_FS_LOW_ACT 1 = Land, Plane 1 = RTL, Rover 2 = Hold),
 * so they come from this vehicle's own parameter docs. Our built-in names are
 * Copter's and only used on a copter; otherwise `null` (a plain number field).
 */
export function actionOptions(docs: Docs | null | undefined, cls: VehicleClass | undefined, name: string, copter: { v: number; label: string }[]): { v: number; label: string }[] | null {
  const own = valueList(docFor(docs, name));
  if (own.length) return own;
  return cls === "copter" ? copter : null;
}
