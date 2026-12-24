// When the Start screen stands in for the Fly view: while no drone has been
// heard, until the user opens the Fly view from it. Never after a flight cut
// short, whose last values stay on screen, and never over a demo or a replay.
import { create } from "zustand";
import { goView } from "./calCancel";
import { useLogs } from "./logs";
import { useApp, type AppStore } from "./store";

export const useStart = create<{ left: boolean }>(() => ({ left: false }));

type S = Pick<AppStore, "view" | "connected" | "vehicleSeen" | "demo"> & { settings: Pick<AppStore["settings"], "startScreen"> };
export const startShown = (s: S, left: boolean, replaying: boolean) => s.view === "fly" && s.settings.startScreen && !left && !(s.connected && s.vehicleSeen) && !s.demo && !replaying;

/** The Fly view is waiting for a drone and the Start screen could be there. */
export const startPossible = (s: S, replaying: boolean) => startShown(s, false, replaying);

export function useStartShown() {
  const left = useStart((s) => s.left);
  const replaying = useLogs((s) => !!s.replay);
  return useApp((s) => startShown(s, left, replaying));
}

/** The logo on phones and tablets: the Start screen, or the Fly view while a drone is connected, a demo runs or a log is replayed. */
export async function goHome() {
  if (!(await goView("fly"))) return;
  useApp.getState().set({ drawer: null, appDrawer: null });
  useStart.setState({ left: false });
}

/** A link that closes on a flying drone leaves the pilot on the Fly view. Runs from the app's start. */
export function startStartScreen() {
  return useApp.subscribe((s, p) => {
    if (p.vehicleSeen && !s.vehicleSeen && !p.demo) useStart.setState({ left: !!p.t?.armed });
  });
}
