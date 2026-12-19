// Commands plugins add to the maps' right-click menu and a vehicle's menu,
// marked with the plugin's name so the pilot knows what isn't MavCraft's own.
import { Puzzle } from "lucide-react";
import { usePlugins, type CommandPlace } from "../lib/plugins";
import { pluginCommands, runPluginCommand } from "../lib/pluginCommands";
import type { CommandContext } from "../lib/pluginHost";
import { Item, Sep } from "./menuRows";

export function PluginMenuItems({ place, ctx, onDone }: { place: Exclude<CommandPlace, "palette">; ctx: CommandContext; onDone: () => void }) {
  const st = usePlugins((s) => s.state);
  const list = pluginCommands(place, st);
  if (!list.length) return null;
  return (
    <>
      <Sep />
      {list.map((pc) => (
        <Item
          key={pc.key}
          icon={<Puzzle size={13} />}
          label={pc.name}
          hint={pc.plugin}
          onClick={() => {
            onDone();
            void runPluginCommand(pc.m, pc.c, ctx);
          }}
        />
      ))}
    </>
  );
}
