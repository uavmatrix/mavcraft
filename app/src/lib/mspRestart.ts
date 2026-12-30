// INAV and Betaflight read their mixer, receiver and serial port settings when they start:
// a new value is saved at once and used after a restart. This remembers which
// boards wait for one, and for what, until they restart: rebooted from the app,
// or gone from their serial port meanwhile (over USB that is pulling the plug;
// the board can't tell how long it has been up). A network link that goes
// silent says nothing: the board flies on with the old settings.
import { create } from "zustand";
import type { FleetVehicle } from "./core";
import { useFleet } from "./fleet";
import { onRebootSent } from "./rebootWatch";
import { useApp } from "./store";

/** The Setup page whose settings wait. */
export type RestartFor = "frame" | "ports" | "radio";
type Waiting = Readonly<Record<number, readonly RestartFor[]>>;

// Shared by all windows (Setup pages open in their own), so kept in localStorage.
const KEY = "mavcraft.mspRestart";

function load(): Waiting {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(KEY) ?? "{}");
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Waiting) : {};
  } catch {
    return {};
  }
}

export const useMspRestart = create<{ waiting: Waiting }>(() => ({ waiting: load() }));

function save(waiting: Waiting) {
  useMspRestart.setState({ waiting });
  try {
    localStorage.setItem(KEY, JSON.stringify(waiting));
  } catch {
    /* storage full or off: this window still knows */
  }
}

if (typeof window !== "undefined") {
  window.addEventListener("storage", (e) => {
    if (e.key === KEY) useMspRestart.setState({ waiting: load() });
  });
}

/** A new app session (main window start): what was saved before it says nothing now. */
export const resetMspRestart = () => save({});

/** Settings the board uses only after a restart were saved on it. */
export function noteMspRestart(sysid: number, what: RestartFor) {
  const { waiting } = useMspRestart.getState();
  const has = waiting[sysid] ?? [];
  if (!has.includes(what)) save({ ...waiting, [sysid]: [...has, what] });
}

/** The board restarted: nothing waits any more. */
export function clearMspRestart(sysid: number) {
  const { [sysid]: was, ...rest } = useMspRestart.getState().waiting;
  if (was) save(rest);
}

type Seen = Pick<FleetVehicle, "sysid" | "health" | "link">;

/** Those of `waiting` that went away: lost on a serial port, or no longer listed. One this window hasn't seen yet says nothing. Pure. */
export function goneBoards(waiting: number[], fleet: Seen[], before: Seen[]): number[] {
  return waiting.filter((id) => {
    const v = fleet.find((x) => x.sysid === id);
    return v ? v.health === "lost" && v.link.startsWith("msp:serial:") : before.some((x) => x.sysid === id);
  });
}

/** Follows reboots and the fleet, once per window at its start. */
export function watchMspRestarts() {
  onRebootSent((sent) => {
    const sysid = useApp.getState().t?.sysid;
    if (sysid === undefined) return;
    sent.then(
      () => clearMspRestart(sysid),
      () => {},
    );
  });
  useFleet.subscribe((s, before) => {
    const ids = Object.keys(useMspRestart.getState().waiting).map(Number);
    if (ids.length) goneBoards(ids, s.vehicles, before.vehicles).forEach(clearMspRestart);
  });
}
