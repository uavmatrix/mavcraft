// The drone this window shows as the one Setup, Parameters and Tools act on.
// lib/fleet.ts sets where it comes from; lib/core.ts sends it with every
// vehicle-changing command (lib/boundCommands.ts). Its own module so neither
// has to import the other for it.
let source: () => number | null = () => null;

export function setShownVehicle(f: () => number | null) {
  source = f;
}

export function shownVehicle(): number | null {
  return source();
}
