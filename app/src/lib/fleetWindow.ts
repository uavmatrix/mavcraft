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

/** A pick from another window, as this window's store takes it: only ids it knows (when it knows any yet). */
export function applyPick(p: FleetPick) {
  if (!p || !Array.isArray(p.selection)) return;
  const f = useFleet.getState();
  const known = new Set(f.vehicles.map((v) => v.sysid));
  const selection = p.selection.filter((x) => typeof x === "number" && (!known.size || known.has(x)));
  const next = { selection, follow: typeof p.follow === "number" ? p.follow : null, fitAll: !!p.fitAll };
  if (!samePick(next, pickOf(f))) f.set(next);
}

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
  useFleet.subscribe((s, prev) => {
    if (applying || samePick(pickOf(s), pickOf(prev))) return;
    void emit(PICK, { ...pickOf(s), from: me } satisfies Msg);
  });
  if (WINDOW.kind !== "main") await emit(WANT);
}
