// The Fly view's Fleet panel in a window of its own (lib/pageWindows.ts,
// "fleet"). Every window keeps its own copy of the fleet (lib/fleet.ts), so
// what the user picks must reach the others: the selection the group
// commands act on, the vehicle the map follows and whether the map keeps the
// whole fleet in view. Each window sends its pick when it changes; a window
// that opens asks the others for theirs.
import { useFleet } from "./fleet";
import { FLEET_PAGE } from "./pageWindows";
import { WINDOW } from "./popout";

const PICK = "mavcraft://fleet-pick";
const WANT = "mavcraft://fleet-pick-want";

export type FleetPick = { selection: number[]; follow: number | null; fitAll: boolean };

/** Is this window the popped-out Fleet panel? */
export const isFleetWindow = () => WINDOW.kind === "page" && WINDOW.page === FLEET_PAGE;

/** Is the Fleet panel popped out (main window: its card is hidden then)? */
export const fleetPoppedOut = (open: readonly string[]) => open.includes(FLEET_PAGE);

const pickOf = (f: FleetPick): FleetPick => ({ selection: f.selection, follow: f.follow, fitAll: f.fitAll });

export const samePick = (a: FleetPick, b: FleetPick) =>
  a.follow === b.follow && a.fitAll === b.fitAll && a.selection.length === b.selection.length && a.selection.every((x, i) => x === b.selection[i]);

/**
 * The pick the user made last, in any window. A window shows the part of it
 * whose vehicles it knows: a vehicle that joined and is not in this window's
 * fleet list yet is kept here and selected once the list catches up, so the
 * windows never end up with different command targets.
 */
let wanted: FleetPick = { selection: [], follow: null, fitAll: true };

/** The pick as a window with these vehicles shows it. */
export const pickFor = (p: FleetPick, vehicles: readonly { sysid: number }[]): FleetPick => {
  const here = new Set(vehicles.map((v) => v.sysid));
  return { ...p, selection: p.selection.filter((x) => here.has(x)) };
};

/** A pick from another window: remember it, and show what this window can. */
export function applyPick(p: FleetPick) {
  if (!p || !Array.isArray(p.selection)) return;
  wanted = { selection: p.selection.filter((x) => typeof x === "number"), follow: typeof p.follow === "number" ? p.follow : null, fitAll: !!p.fitAll };
  const f = useFleet.getState();
  const next = pickFor(wanted, f.vehicles);
  if (!samePick(next, pickOf(f))) f.set(next);
}

/**
 * A change in this window's fleet store. Returns the pick to send to the other
 * windows when the user changed it here, or null. Pruning to the vehicles this
 * window knows is not sent (another window may know them already), and a fleet
 * list that caught up gets the wanted vehicles selected again.
 */
export function onFleetChange(s: FleetPick & { vehicles: readonly { sysid: number }[] }, prev: FleetPick & { vehicles: readonly { sysid: number }[] }): FleetPick | null {
  const now = pickOf(s);
  const want = pickFor(wanted, s.vehicles);
  if (samePick(now, want)) return null;
  if (s.vehicles !== prev.vehicles && samePick(pickOf(prev), pickFor(wanted, prev.vehicles))) {
    // The list changed under a pick that was in step: show the wanted one.
    useFleet.getState().set(want);
    return null;
  }
  wanted = now;
  return now;
}

/** For tests: forget the wanted pick. */
export const resetWanted = (p: FleetPick = { selection: [], follow: null, fitAll: true }) => void (wanted = p);

let started = false;

/** Call once per window, in Tauri: the main window, the Fleet window and the Fly map window take part. */
export async function startFleetPickSync() {
  if (started) return;
  if (WINDOW.kind !== "main" && WINDOW.kind !== "map" && !isFleetWindow()) return;
  started = true;
  const { emit, listen } = await import("@tauri-apps/api/event");
  const { getCurrentWindow } = await import("@tauri-apps/api/window");
  const me = getCurrentWindow().label;
  let applying = false;
  type Msg = FleetPick & { from: string };
  await listen<Msg>(PICK, (e) => {
    if (e.payload?.from === me) return;
    applying = true;
    applyPick(e.payload);
    applying = false;
  });
  // Only the main window answers a new window, so it hears one pick.
  if (WINDOW.kind === "main") await listen(WANT, () => void emit(PICK, { ...pickOf(useFleet.getState()), from: me } satisfies Msg));
  wanted = pickOf(useFleet.getState());
  useFleet.subscribe((s, prev) => {
    if (applying) return;
    applying = true;
    const send = onFleetChange(s, prev);
    applying = false;
    if (send) void emit(PICK, { ...send, from: me } satisfies Msg);
  });
  if (WINDOW.kind !== "main") await emit(WANT);
}
