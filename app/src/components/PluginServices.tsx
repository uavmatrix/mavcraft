// Plugin service pages: a UI plugin's page with no window (`service` in
// plugin.toml), run in the main window for as long as the plugin is on and
// the pilot agreed to the service permission. Same sandbox and broker as a
// gadget; it gets the plugin's commands first. Pop-out windows run none, so
// each service runs once.
import { usePlugins, pluginName, unverifiedMayRun } from "../lib/plugins";
import { useFleet } from "../lib/fleet";
import { useApp } from "../lib/store";
import { POPOUT } from "../lib/popout";
import { PluginFrame } from "./PluginGadget";

export function PluginServices() {
  const st = usePlugins((s) => s.state);
  // Re-checked when drones come and go: an unverified plugin stops when a real drone connects.
  useFleet((s) => s.vehicles.map((v) => (v.sim ? "s" : "r")).join(""));
  useApp((s) => s.demo);
  if (POPOUT || !st) return null;
  const mayUnverified = unverifiedMayRun();
  const running = st.installed.filter((p) => p.runs && p.manifest?.kind === "ui" && p.manifest.service && p.acked.includes("service") && (p.source !== "sideload" || mayUnverified));
  if (!running.length) return null;
  return (
    // Laid out (so timers and layout run as in a gadget), but off screen and never focusable.
    <div aria-hidden className="fixed -left-[10000px] top-0 w-[320px] h-[200px] overflow-hidden pointer-events-none" data-plugin-services>
      {running.map((p) => (
        <div key={p.id} className="relative w-full h-full" inert>
          <PluginFrame id={p.id} entry={p.manifest!.service!} version={`${p.version}/${p.installedAt}`} gadget={null} service title={pluginName(p.manifest)} />
        </div>
      ))}
    </div>
  );
}
