// "Flight access" on a flying plugin's page (Plugins view): the pilot's
// grant per vehicle. No grant: the plugin sees the drone but can't command
// it. "Ask each job": every job waits for Approve in the top bar. "Without
// asking": jobs start by themselves. Each grant is for this session or
// always (saved). Revoke stops the plugin's jobs (the drones hold) and drops
// its grants back to no. Only drones the gate has proven to be simulators
// can be granted (real, demo and not yet checked ones can't), and every
// grant is checked again in Rust on each of the plugin's calls.
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useFleet, vehicleName } from "../lib/fleet";
import { vehicleKey } from "../lib/agentControl";
import { flyingPlugins, grantable, GRANT_LEVELS, loadGrants, loadSimulators, revokeFlight, setGrant, simStatusOf, usePluginFlight, type GrantLevel, type SimStatus } from "../lib/pluginFlight";
import { useApp } from "../lib/store";
import { errorText } from "../lib/actions";
import type { InstalledPlugin } from "../lib/plugins";

const BADGE: Record<SimStatus, { text: string; title: string; cls: string }> = {
  sim: { text: "pluginFlight.sim", title: "pluginFlight.simTitle", cls: "border-ok/60 text-ok" },
  demo: { text: "pluginFlight.demo", title: "pluginFlight.demoRefused", cls: "border-warn/60 text-warn" },
  real: { text: "pluginFlight.real", title: "pluginFlight.realRefused", cls: "border-bad/60 text-bad" },
  checking: { text: "pluginFlight.checking", title: "pluginFlight.checkingTitle", cls: "border-line text-dim" },
};

const LABEL: Record<GrantLevel, string> = {
  read: "pluginFlight.level.read",
  supervised: "pluginFlight.level.supervised",
  autonomous: "pluginFlight.level.autonomous",
};

export function PluginFlightAccess({ inst }: { inst: InstalledPlugin }) {
  const { t } = useTranslation();
  const id = inst.id;
  const vehicles = useFleet((s) => s.vehicles);
  const grants = usePluginFlight((s) => s.grants[id]);
  const live = usePluginFlight((s) => flyingPlugins(s.jobs).get(id) ?? 0);
  const [busy, setBusy] = useState(false);
  const acked = inst.acked.includes("flight.command");
  const unverified = inst.source === "sideload";

  const sims = usePluginFlight((s) => s.simulators);
  const vehicleKeys = vehicles.map((v) => vehicleKey(v.sysid, v.link)).join(",");

  useEffect(() => {
    void loadGrants(id).catch(() => {});
  }, [id]);

  // The gate learns whether a drone is a simulator in the background, and
  // forgets it again after a gap or when another vehicle takes the same id:
  // ask again while the page is shown, more often while one is checked.
  const checking = vehicles.some((v) => simStatusOf(sims, vehicleKey(v.sysid, v.link)) === "checking");
  useEffect(() => {
    if (!vehicles.length) return;
    void loadSimulators().catch(() => {});
    const t = setInterval(() => void loadSimulators().catch(() => {}), checking ? 1500 : 4000);
    return () => clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [vehicleKeys, checking]);

  const act = (p: Promise<unknown>) => {
    setBusy(true);
    p.catch((e) => useApp.getState().toast("error", errorText(e))).finally(() => setBusy(false));
  };
  const granted = Object.keys(grants ?? {}).length;

  return (
    <div className="flex flex-col gap-1.5" data-testid="plugin-flight-access">
      <div className="flex items-center justify-between gap-2">
        <span className="text-[10px] font-semibold uppercase tracking-wider text-dim">{t("pluginFlight.title")}</span>
        <button className="btn btn-danger h-6 px-2 text-xs disabled:opacity-40" disabled={busy || (!granted && !live)} onClick={() => act(revokeFlight(id))} data-testid="plugin-flight-revoke-all">
          {t("pluginFlight.revokeAll")}
        </button>
      </div>
      <p className="text-[11px] text-muted leading-snug">{t("pluginFlight.help")}</p>
      {unverified && <p className="text-[11px] text-warn leading-snug">{t("pluginFlight.unverified")}</p>}
      {!acked && <p className="text-[11px] text-warn leading-snug">{t("pluginFlight.notAgreed")}</p>}
      {!inst.runs && <p className="text-[11px] text-dim leading-snug">{t("pluginFlight.off")}</p>}
      {vehicles.length === 0 && <p className="text-[11px] text-dim">{t("pluginFlight.noVehicles")}</p>}
      {vehicles.map((v) => {
        const key = vehicleKey(v.sysid, v.link);
        const g = grants?.[key];
        const level: GrantLevel = g && (g.level === "supervised" || g.level === "autonomous") ? g.level : "read";
        const status = simStatusOf(sims, key);
        const badge = BADGE[status];
        const may = grantable(status);
        return (
          <div key={key} className="flex items-center gap-1.5 flex-wrap text-[11.5px]" data-testid="plugin-flight-vehicle">
            <span className="font-semibold truncate max-w-[9rem]">{vehicleName(v.sysid)}</span>
            <span className={`rounded border px-1 text-[9.5px] h-4 inline-flex items-center ${badge.cls}`} title={t(badge.title)} data-testid="plugin-flight-sim" data-status={status}>
              {t(badge.text)}
            </span>
            <span className="flex-1" />
            <select
              className="input h-6 text-xs py-0"
              aria-label={t("pluginFlight.levelFor", { name: vehicleName(v.sysid) })}
              value={level}
              disabled={busy || !acked || (!may && level === "read")}
              title={may ? undefined : t(badge.title)}
              onChange={(e) => act(setGrant(id, key, e.target.value as GrantLevel, g?.always ?? false))}
            >
              {GRANT_LEVELS.map((l) => (
                <option key={l} value={l} disabled={l !== "read" && !may}>
                  {t(LABEL[l])}
                </option>
              ))}
            </select>
            {level !== "read" && (
              <>
                <select
                  className="input h-6 text-xs py-0"
                  aria-label={t("pluginFlight.howLong")}
                  value={g?.always ? "always" : "session"}
                  disabled={busy || !may}
                  onChange={(e) => act(setGrant(id, key, level, e.target.value === "always"))}
                >
                  <option value="session">{t("pluginFlight.session")}</option>
                  <option value="always">{t("pluginFlight.always")}</option>
                </select>
                <button className="btn h-6 px-2 text-xs text-bad" disabled={busy} onClick={() => act(revokeFlight(id, key))}>
                  {t("pluginFlight.revoke")}
                </button>
              </>
            )}
          </div>
        );
      })}
    </div>
  );
}
