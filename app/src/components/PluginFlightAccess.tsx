// "Flight access" on a flying plugin's page (Plugins view): the pilot's
// grant per vehicle. No grant: the plugin sees the drone but can't command
// it. "Ask each job": every job waits for Approve in the top bar. "Without
// asking": jobs start by themselves. Each grant is for this session or
// always (saved). Revoke stops the plugin's jobs (the drones hold) and drops
// its grants back to no. Every grant is checked again in Rust on each of
// the plugin's calls, and real drones are refused whatever is granted.
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useFleet, vehicleName } from "../lib/fleet";
import { isSimLink } from "../lib/simLinks";
import { vehicleKey } from "../lib/agentControl";
import { flyingPlugins, GRANT_LEVELS, loadGrants, revokeFlight, setGrant, usePluginFlight, type GrantLevel } from "../lib/pluginFlight";
import { useApp } from "../lib/store";
import { errorText } from "../lib/actions";
import type { InstalledPlugin } from "../lib/plugins";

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

  useEffect(() => {
    void loadGrants(id).catch(() => {});
  }, [id]);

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
        const sim = v.sim || isSimLink(v.link);
        return (
          <div key={key} className="flex items-center gap-1.5 flex-wrap text-[11.5px]" data-testid="plugin-flight-vehicle">
            <span className="font-semibold truncate max-w-[9rem]">{vehicleName(v.sysid)}</span>
            {sim ? (
              <span className="rounded border border-ok/60 text-ok px-1 text-[9.5px] h-4 inline-flex items-center">{t("pluginFlight.sim")}</span>
            ) : (
              <span className="rounded border border-bad/60 text-bad px-1 text-[9.5px] h-4 inline-flex items-center" title={t("pluginFlight.realRefused")}>
                {t("pluginFlight.real")}
              </span>
            )}
            <span className="flex-1" />
            <select
              className="input h-6 text-xs py-0"
              aria-label={t("pluginFlight.levelFor", { name: vehicleName(v.sysid) })}
              value={level}
              disabled={busy || !acked}
              onChange={(e) => act(setGrant(id, key, e.target.value as GrantLevel, g?.always ?? false))}
            >
              {GRANT_LEVELS.map((l) => (
                <option key={l} value={l}>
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
                  disabled={busy}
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
