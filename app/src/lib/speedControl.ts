// Sending Change speed from the UI. Every path (Fly view, vehicle drawer, ⌘K)
// comes through `changeSpeed`, so the checks are the same.
import { create } from "zustand";
import { setFold } from "./folds";
import i18n from "../i18n";
import type { FleetVehicle } from "./core";
import { runPlan, useFleet, vehicleName } from "./fleet";
import { formationWingmen } from "./formation";
import { planAction } from "./fleetPlan";
import { mapTargets } from "./mapTools";
import { guarded } from "./safety";
import { MAX_SPEED, speedNow, validSpeed } from "./speed";
import { useApp } from "./store";
import { fmtUnit } from "./units";

/** A vehicle's speed now of the kind Change speed sets, m/s. Other fleet members report ground speed only. */
function nowOf(v: FleetVehicle): number {
  return speedNow(v.commands.speed, v) ?? v.groundspeed;
}

/**
 * Change the cruise speed to `ms` m/s on the vehicles map commands go to (the
 * selection, or the active vehicle), or on `targets` when given. Those
 * vehicles are fixed before asking, and the question covers each of them: a
 * big jump up on any armed one asks first. Returns false when nothing was sent.
 */
export async function changeSpeed(ms: number, targets: number[] = mapTargets()): Promise<boolean> {
  const s = useApp.getState();
  if (!validSpeed(ms)) {
    s.toast("warn", i18n.t("speed.bad", { max: fmtUnit("speed", MAX_SPEED, 0) }));
    return false;
  }
  const vs = useFleet.getState().vehicles.filter((v) => targets.includes(v.sysid));
  const plan = planAction("changeSpeed", vs, { speed: ms, wingmen: formationWingmen(vehicleName) });
  if (plan.sends === 0) {
    const r = plan.rows.find((x) => x.skip);
    s.toast("info", r?.skip ? i18n.t(r.skip.key, { ...r.skip.vars }) : i18n.t(vs.length ? "fleet.preview.nothing" : "mapMenu.noVehicle"));
    return false;
  }
  // Ask about the slowest armed recipient: the biggest jump up.
  const armed = vs.filter((v) => v.armed && plan.rows.some((r) => r.sysid === v.sysid && r.impact));
  const now = armed.length ? Math.min(...armed.map(nowOf)) : null;
  return guarded({ kind: "speed", to: ms, now }, armed.length > 0, () => runPlan(plan, true));
}

/** Change the speed of the vehicle on the HUD, which the vehicle drawer shows, whatever is selected on the map. */
export async function changeShownSpeed(ms: number): Promise<boolean> {
  const sysid = useApp.getState().t?.sysid;
  return sysid !== undefined && changeSpeed(ms, [sysid]);
}

/** Asks the Change speed control to open (from ⌘K or a shortcut). */
export const useSpeedUi = create<{ openAt: number }>(() => ({ openAt: 0 }));

/** Open the Change speed control: the vehicle drawer's speed row, focused. */
export function openSpeed() {
  useApp.getState().set({ drawer: "vehicle" });
  setFold("vehicle.actions", true);
  useSpeedUi.setState({ openAt: Date.now() });
}
