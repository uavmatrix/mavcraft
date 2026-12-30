// While the plan on screen is the one the vehicle holds, it is flown from the
// vehicle's home, so it is shown and checked from there: when that home moves
// (ArduPilot sets it where the drone arms, or "Set home here"), and when the
// same plan is opened again from a file made at another place.
import { fromVehicleHome, vehicleHome, vehicleHomeKey } from "./homeItem";
import { asPartOfLastStep } from "./planHistory";
import { holdsPlan, usePlanOnVehicle } from "./planOnVehicle";
import { useApp } from "./store";

let started = false;
export function startPlanHome() {
  if (started) return;
  started = true;
  useApp.subscribe((s, prev) => {
    if (s.mission === prev.mission && (s.t === prev.t || vehicleHomeKey(s.t) === vehicleHomeKey(prev.t))) return;
    if (!s.t || !holdsPlan(usePlanOnVehicle.getState().synced, s.t.sysid, s.mission)) return;
    const mission = fromVehicleHome(s.mission, vehicleHome(s.t));
    if (mission !== s.mission) asPartOfLastStep(() => s.set({ mission }));
  });
}
