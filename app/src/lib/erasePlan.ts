// Erase the flight plan the active vehicle holds, from the Plan toolbar. The
// plan on screen stays, so it can be written again.
import i18n from "../i18n";
import { run } from "./actions";
import { core } from "./core";
import { vehicleName } from "./fleet";
import { forgetResume } from "./missionResume";
import { usePlanOnVehicle, wrote } from "./planOnVehicle";
import { armedNow, guard } from "./safety";
import { useApp } from "./store";

/** Asks first. True once the vehicle has erased it. */
export async function erasePlan(): Promise<boolean> {
  const sysid = useApp.getState().t?.sysid;
  if (sysid == null) return false;
  const name = vehicleName(sysid);
  let done = false;
  await guard({ kind: "eraseMission", name, sysid }, async () => {
    const s = useApp.getState();
    // Another vehicle was picked while the question was open: it was about this one.
    if (s.t?.sysid !== sysid) return;
    // An armed vehicle may be about to fly it. ArduPilot refuses that itself, PX4 doesn't.
    if (armedNow()) return s.toast("warn", i18n.t("setup.disarmFirst"));
    const { epoch } = usePlanOnVehicle.getState();
    if (!(await run(core.missionClear("mission", sysid).then(() => true), "plan.erased", { name }))) return;
    done = true;
    wrote(sysid, [], 0, Date.now(), epoch);
    forgetResume([sysid]);
    // Until it is written again, the plan is only on screen.
    if (useApp.getState().mission.length > 1) useApp.getState().set({ missionDirty: true });
  });
  return done;
}
