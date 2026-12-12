// What the buttons on an assistant card do. Each runs only from the user's
// click. A parameter is staged in the Params page as an unsaved edit; the
// page's own Write button is the only thing that sends it to the vehicle.
// A MavCraft setting changes this computer's settings, never the vehicle.
import { revealSetting } from "../settingsIndex";
import { useApp } from "../store";
import { vehicleKey } from "./context";
import { stageParam } from "./stage";
import type { Proposal } from "./tools";

/** Stage parameter proposals in the Params page and open it on them. */
export function stageInParams(ps: Proposal[]): boolean {
  // Only suggestions checked against the vehicle shown now.
  const here = vehicleKey();
  const params = ps.filter((p): p is Extract<Proposal, { kind: "param" }> => p.kind === "param" && p.vehicle === here);
  if (!params.length) return false;
  for (const p of params) stageParam(p.name, p.to, p.vehicle);
  const s = useApp.getState();
  const filter = params.length === 1 ? params[0].name : commonPrefix(params.map((p) => p.name));
  // An unpinned assistant drawer would cover the page's Write button.
  s.set({ view: "params", paramFilter: filter, ...(s.drawerPinned ? {} : { drawer: null }) });
  return true;
}

/** Apply a MavCraft setting the user accepted. */
export function applySetting(p: Extract<Proposal, { kind: "setting" }>) {
  useApp.getState().setSettings({ [p.key]: p.to } as never);
}

/** Open the drawer where a setting lives and point at it. */
export function openSetting(p: Extract<Proposal, { kind: "open" }>) {
  useApp.getState().showDrawer(p.drawer);
  revealSetting(p.label);
}

function commonPrefix(names: string[]): string {
  let pre = names[0] ?? "";
  for (const n of names) while (!n.startsWith(pre)) pre = pre.slice(0, -1);
  return pre.replace(/_+$/, "");
}
