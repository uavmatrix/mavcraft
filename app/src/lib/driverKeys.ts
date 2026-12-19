// Keys of driver plugin values in the raw field catalog, in a module with no
// imports so status.ts and fields.ts can name them (pluginDrivers.ts fills
// the names in). The core lists each number a driver publishes as the
// message `PLUGIN#<plugin id>/<value id>` with the one field `value`
// (src-tauri/plugin_drivers.rs), so gadgets, Status and warning rules see
// them like any other raw value.

export const DRIVER_MSG = "PLUGIN#";

/** What the app shows a driver value as. */
export interface DriverValueInfo {
  plugin: string;
  /** The plugin's name, in the app's language. */
  pluginName: string;
  name: string;
  unit: string;
}

/** `<plugin id>/<value id>` → its name and unit, for the installed drivers. */
export const driverValues = new Map<string, DriverValueInfo>();

/** Counts changes to `driverValues` (plugin list, language): fields named from it are built again. */
export let driverValuesRev = 0;
export function driverValuesChanged() {
  driverValuesRev++;
}

/** The gadget key of a driver value. */
export const driverValueKey = (plugin: string, value: string) => `mav:${DRIVER_MSG}${plugin}/${value}.value`;

/** `<plugin id>/<value id>` of a catalog message name, or undefined for other messages. */
export function driverMsgValue(msg: string): string | undefined {
  if (!msg.startsWith(DRIVER_MSG)) return undefined;
  const rest = msg.slice(DRIVER_MSG.length);
  return rest.includes("/") ? rest : undefined;
}
