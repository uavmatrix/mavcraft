// Two compass changes wait for a reboot, and the parameters don't tell when it
// has been. ArduPilot won't arm after a compass calibration was started, saved
// or not, until it reboots ("Compass calibrated requires reboot"), and it uses
// a new priority order from the next boot. This remembers which vehicles wait
// for which, so the Compass page can say so, however the vehicle is restarted.
import { create } from "zustand";
import type { FleetVehicle } from "./core";
import { useFleet } from "./fleet";
import { onRebootSent } from "./rebootWatch";
import { useApp } from "./store";

// Shared by all windows (Setup pages open in their own), so kept in localStorage.
const KEY = "mavcraft.compassCalReboot";
const ORDER_KEY = "mavcraft.compassOrderReboot";

function load(key: string): number[] {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(key) ?? "[]");
    return Array.isArray(v) ? v.filter((x) => typeof x === "number") : [];
  } catch {
    return [];
  }
}

export const useCompassCalReboot = create<{ sysids: readonly number[]; orders: readonly number[]; rebooting: readonly number[] }>(() => ({ sysids: load(KEY), orders: load(ORDER_KEY), rebooting: [] }));

function keep(key: string, sysids: readonly number[]) {
  try {
    localStorage.setItem(key, JSON.stringify(sysids));
  } catch {
    /* storage full or off: this window still knows */
  }
}

/** Vehicles whose calibration waits. */
function save(sysids: readonly number[]) {
  useCompassCalReboot.setState({ sysids });
  keep(KEY, sysids);
}

/** Vehicles whose saved priority order waits. */
function saveOrders(orders: readonly number[]) {
  useCompassCalReboot.setState({ orders });
  keep(ORDER_KEY, orders);
}

if (typeof window !== "undefined") {
  window.addEventListener("storage", (e) => {
    if (e.key === KEY) useCompassCalReboot.setState({ sysids: load(KEY) });
    if (e.key === ORDER_KEY) useCompassCalReboot.setState({ orders: load(ORDER_KEY) });
  });
}

/** A new app session (main window start): what happened before it says nothing now. */
export function resetCompassCal() {
  save([]);
  saveOrders([]);
}

/** The vehicle accepted the start of a compass calibration. */
export function noteCompassCal(sysid: number) {
  const { sysids } = useCompassCalReboot.getState();
  if (!sysids.includes(sysid)) save([...sysids, sysid]);
}

/** A new priority order was saved on the vehicle. */
export function noteCompassOrder(sysid: number) {
  const { orders } = useCompassCalReboot.getState();
  if (!orders.includes(sysid)) saveOrders([...orders, sysid]);
}

/** The vehicle restarted: nothing waits any more. */
export function clearCompassCal(sysid: number) {
  const { sysids, orders } = useCompassCalReboot.getState();
  if (sysids.includes(sysid)) save(sysids.filter((x) => x !== sysid));
  if (orders.includes(sysid)) saveOrders(orders.filter((x) => x !== sysid));
}

/** Whether a reboot asked for on the Compass page is under way: one at a time per vehicle. */
export function setCompassRebooting(sysid: number, on: boolean) {
  useCompassCalReboot.setState((s) => ({ rebooting: on ? [...new Set([...s.rebooting, sysid])] : s.rebooting.filter((x) => x !== sysid) }));
}

type Seen = Pick<FleetVehicle, "sysid" | "health" | "armed">;

/** The ones that may still wait: a vehicle that went away may have been
 *  restarted by hand, and one that is armed plainly has been. One this window
 *  hasn't seen yet (it just opened) says nothing. Pure. */
export function stillWaiting(sysids: readonly number[], fleet: Seen[], before: Seen[]): number[] {
  return sysids.filter((id) => {
    const v = fleet.find((x) => x.sysid === id);
    return v ? v.health !== "lost" && !v.armed : !before.some((x) => x.sysid === id);
  });
}

/** Follows reboots and the fleet, once per window at its start. Not done on
 *  import: lib/actions.ts, lib/fleet.ts and this file import each other. */
export function watchCompassReboots() {
  onRebootSent((sent) => {
    const sysid = useApp.getState().t?.sysid;
    if (sysid === undefined) return;
    sent.then(
      () => clearCompassCal(sysid),
      () => {},
    );
  });

  useFleet.subscribe((s, before) => {
    const { sysids, orders } = useCompassCalReboot.getState();
    if (!sysids.length && !orders.length) return;
    // For the vehicle in use the core tells a restart by its boot clock
    // ("vehicleRestarted"): a lost link says little then, and it reads armed
    // during a motor test too. Others have no such clock here, and with its
    // link closed there is none for the vehicle in use either.
    const active = useApp.getState().t?.sysid;
    const leftOf = (ids: readonly number[], fleet: Seen[]) => {
      const clocked = (id: number) => id === active && fleet.some((v) => v.sysid === id);
      const others = stillWaiting(ids.filter((id) => !clocked(id)), fleet, before.vehicles);
      return ids.filter((id) => clocked(id) || others.includes(id));
    };
    const left = leftOf(sysids, s.vehicles);
    if (left.length !== sysids.length) save(left);
    // Unlike a calibration, a new order doesn't always stop it from arming.
    const leftOrders = leftOf(orders, s.vehicles.map((v) => ({ ...v, armed: false })));
    if (leftOrders.length !== orders.length) saveOrders(leftOrders);
  });
}
