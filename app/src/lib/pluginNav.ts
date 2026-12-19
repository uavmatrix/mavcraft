// Show one plugin on the Plugins page, and optionally a setting on it (a
// built-in plugin's settings live there). Always runs in the main window: a
// pop-out's palette or assistant sends it there.
import { goView } from "./calCancel";
import { mainOnly } from "./popout";
import { usePlugins } from "./plugins";
import { revealSetting } from "./settingsIndex";

async function openPluginPageHere(id?: string, label?: string) {
  // A new request each time, so the page picks it even when it is already open.
  usePlugins.getState().set({ pick: id ?? null, pickSeq: usePlugins.getState().pickSeq + 1 });
  if (!(await goView("plugins"))) return;
  if (label) await revealSetting(label);
}

export const openPluginPage = mainOnly("openPluginPage", openPluginPageHere);
