// One lost link is one piece of news. For the active vehicle the core sends
// two events about it: "fleetLink" for its row in the fleet, then
// "vehicleLost" (and "vehicleFound" when it is heard again). The fleet's
// message names the vehicle, so the second event stays quiet once that is up.

const told = new Map<number, "lost" | "back">();

/** The fleet said that this vehicle's link is lost. */
export const noteLinkLost = (sysid: number) => void told.set(sysid, "lost");

/** Its link is back: true when its loss was told, so its return is too. */
export function noteLinkBack(sysid: number): boolean {
  const was = told.get(sysid) === "lost";
  if (was) told.set(sysid, "back");
  return was;
}

/** It left the fleet or joined it anew: whatever is next is news again. */
export const forgetLinkNews = (sysid: number) => void told.delete(sysid);

/** The fleet's message covers this "vehicleLost". */
export const lossTold = (sysid: number) => told.get(sysid) === "lost";

/** The fleet's message covers this "vehicleFound" (asked once per return). */
export function returnTold(sysid: number): boolean {
  const was = told.get(sysid) === "back";
  if (was) told.delete(sysid);
  return was;
}
