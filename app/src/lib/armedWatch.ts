// Keeps silence.ts's armed state current in this window, main or pop-out:
// from the fleet list where the window has it, and from the active vehicle's
// telemetry (a HUD pop-out has only that). A safety alarm from an armed
// vehicle then pops up even with pop-ups off, and can't be silenced for long,
// in every window.
import { useFleet } from "./fleet";
import { seeArmed } from "./silence";
import { useApp } from "./store";

type T = { sysid: number; armed: boolean } | null | undefined;

export function watchArmed(): () => void {
  const fromFleet = (vs: { sysid: number; armed: boolean }[]) => {
    for (const v of vs) seeArmed(v.sysid, v.armed);
  };
  const fromT = (t: T) => {
    if (t?.sysid) seeArmed(t.sysid, !!t.armed);
  };
  fromFleet(useFleet.getState().vehicles);
  fromT(useApp.getState().t);
  const offFleet = useFleet.subscribe((f, p) => {
    if (f.vehicles !== p.vehicles) fromFleet(f.vehicles);
  });
  const offT = useApp.subscribe((s, p) => {
    if (s.t?.sysid !== p.t?.sysid || s.t?.armed !== p.t?.armed) fromT(s.t);
  });
  return () => {
    offFleet();
    offT();
  };
}
