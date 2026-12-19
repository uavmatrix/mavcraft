// Commands plugins add to Ctrl+K, the maps' right-click menu and a vehicle's
// menu ([[commands]] in plugin.toml). A command is a link into the app, or a
// `command` event for the plugin's own code (its service page, or its shown
// gadgets), with the place or vehicle it was picked on. Plugin code can't do
// more from a command than from anywhere else: the broker still checks every
// call against its permissions.
import i18n from "../i18n";
import { commandName, commandPlaces, pluginName, runningManifests, usePlugins, type CommandDef, type CommandPlace, type Manifest, type PluginsState } from "./plugins";
import { sendCommand, type CommandContext } from "./pluginHost";
import { useApp } from "./store";
import { mainOnly } from "./popout";

export interface PluginCommand {
  key: string;
  m: Manifest;
  c: CommandDef;
  name: string;
  plugin: string;
}

/** Commands of the plugins that run now, offered in `place`. */
export function pluginCommands(place: CommandPlace, st: PluginsState | null = usePlugins.getState().state): PluginCommand[] {
  return runningManifests(st).flatMap((m) =>
    (m.commands ?? []).filter((c) => commandPlaces(c).includes(place)).map((c) => ({ key: `${m.id}/${c.id}`, m, c, name: commandName(m, c), plugin: pluginName(m) })),
  );
}

async function runHere(pluginId: string, commandId: string, ctx: CommandContext): Promise<void> {
  const m = runningManifests().find((x) => x.id === pluginId);
  const c = m?.commands?.find((x) => x.id === commandId);
  if (!m || !c) return;
  if (c.open) {
    const { openAdd } = await import("../components/PluginAdds");
    await openAdd(m, c.open);
    return;
  }
  if (sendCommand(m.id, c.id, ctx) === 0) useApp.getState().toast("warn", i18n.t("plugins.commandNoFrame", { plugin: pluginName(m) }));
}

/**
 * Run a picked command, in the main window (where service pages run and links
 * open): a pop-out's map menu or palette sends it there. Gadgets the plugin
 * shows in the main window get it when it has no service page.
 */
const runInMain = mainOnly("runPluginCommand", runHere);
export const runPluginCommand = (m: Manifest, c: CommandDef, ctx: CommandContext = {}) => runInMain(m.id, c.id, { at: ctx.at ?? null, vehicle: ctx.vehicle ?? null });
