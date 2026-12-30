// The Plan toolbar's airspace chip: checks the mission against the airspace
// shown on the map (and the airport rings) whenever the mission changes, and
// lists what it enters. The map highlights the airspace it found. Plugins
// with plan.check (NOTAMs, for example) add their findings to the same list.
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { TriangleAlert } from "lucide-react";
import { COLORS, airspaceTitle, limitsText, useAirspaceCheck, useAirspacePrefs, worst, type Conflict } from "../../lib/airspace";
import { useAirspaceData } from "../../lib/airspaceData";
import { checkMissionAirspace } from "../../lib/airspaceCheck";
import { live as liveStore, useApp } from "../../lib/store";
import { fmtDistance } from "../../lib/geo";
import { useVehicleHomeKey } from "../../lib/homeItem";
import { usePluginLive, type FindingLevel } from "../../lib/pluginLive";
import { currentFindings } from "../../lib/pluginPlan";
import { isPhone } from "../../lib/platform";
import { useFlightKey } from "../../lib/terrainProfile";
import { PopList } from "./PopList";
import { installedOf, pluginName } from "../../lib/plugins";

const FINDING_COLOR: Record<FindingLevel, string> = { block: "var(--bad)", caution: "var(--warn)", info: "var(--dim)" };

/** Rows "3", "3–5". */
const row = (n: number) => (n === 0 ? "H" : `${n}`);
const rows = (from: number, to: number) => (from === to ? row(from) : `${row(from)}–${row(to)}`);

export function AirspaceCheck() {
  const { t } = useTranslation();
  const mission = useApp((s) => s.mission);
  const rev = useAirspaceData((s) => s.rev);
  const prefs = useAirspacePrefs();
  // The path starts at the vehicle's home when the plan has none of its own.
  const vHome = useVehicleHomeKey();
  // Its return height and the way it flies to a landing belong to the path too.
  const flight = useFlightKey();
  const { conflicts, near } = useAirspaceCheck();
  const [open, setOpen] = useState(false);
  // Findings of plugins for this very plan (none while they are still checking an edit).
  const live = usePluginLive();
  const found = currentFindings(mission, live);

  useEffect(() => {
    let stale = false;
    const timer = setTimeout(() => {
      void checkMissionAirspace(mission).then((r) => !stale && useAirspaceCheck.setState({ conflicts: r.conflicts, near: r.near }));
    }, 400);
    return () => {
      stale = true;
      clearTimeout(timer);
    };
    // prefs: any filter change re-checks.
  }, [mission, rev, prefs, vHome, flight]);

  // Leaving the Plan view clears the highlight.
  useEffect(() => () => useAirspaceCheck.setState({ conflicts: [], near: [] }), []);

  const chip = useRef<HTMLSpanElement>(null);
  const mine = prefs.planCheck ? conflicts.length + near.length : 0;
  if (!mine && !found.length) return null;
  const w = worst(conflicts);
  const severe = (prefs.planCheck && (w === "prohibited" || w === "restricted")) || found.some((f) => f.level === "block");
  const count = mine + found.filter((f) => f.level !== "info").length;
  const select = (seq: number) => {
    useApp.getState().set({ selectedWp: seq });
    setOpen(false);
  };
  const line = (c: Conflict) => (
    <button key={c.airspace.id} className="w-full text-start flex items-start gap-1.5 px-2 py-1 hover:bg-raised/50" onClick={() => select(c.from)}>
      <i className="mt-1 inline-block w-2 h-2 rounded-sm shrink-0" style={{ background: COLORS[c.airspace.category] }} />
      <span className="flex-1 min-w-0">
        <span className="block truncate font-semibold">{airspaceTitle(c.airspace)}</span>
        <span className="block text-dim num">
          {limitsText(c.airspace)} · {t("airspace.rows", { rows: rows(c.from, c.to) })}
          {!c.heightKnown && <> · {t("airspace.heightUnknown")}</>}
        </span>
      </span>
    </button>
  );

  return (
    <span ref={chip} className={`flex ${isPhone ? "shrink-0" : "me-2 min-w-0"}`}>
      <button
        className={`btn btn-ghost h-6 px-1.5 gap-1 whitespace-nowrap min-w-0 ${severe ? "text-bad" : "text-warn"}`}
        onClick={() => setOpen(!open)}
        title={`${t("airspace.chip", { count })}\n${t("airspace.chipHint")}`}
        data-testid="airspace-chip"
      >
        <TriangleAlert size={13} className="shrink-0" />
        <span className="truncate">{isPhone ? count : t("airspace.chip", { count })}</span>
      </button>
      {open && (
        <PopList anchor={chip.current} width={320} onClose={() => setOpen(false)}>
          {found.length > 0 && <div className="px-2 pb-1 text-dim">{t("airspace.fromPlugins")}</div>}
          {found.map((f, i) => (
            <button
              key={`${f.plugin}-${i}`}
              className="w-full text-start flex items-start gap-1.5 px-2 py-1 hover:bg-raised/50"
              data-finding={f.level}
              onClick={() => {
                if (f.at) liveStore.panTo = [f.at.lat, f.at.lon];
                setOpen(false);
              }}
            >
              <i className="mt-1 inline-block w-2 h-2 rounded-sm shrink-0" style={{ background: FINDING_COLOR[f.level] }} />
              <span className="flex-1 min-w-0">
                <span className="block font-semibold">
                  {t(`airspace.finding.${f.level}`)} · {f.text}
                </span>
                <span className="block text-dim">
                  {f.detail ? `${f.detail} · ` : ""}
                  {(() => {
                    const m = installedOf(f.plugin)?.manifest;
                    return m ? pluginName(m) : f.plugin;
                  })()}
                </span>
              </span>
            </button>
          ))}
          {prefs.planCheck && conflicts.length > 0 && <div className="px-2 pb-1 text-dim">{t("airspace.enters")}</div>}
          {prefs.planCheck && conflicts.map(line)}
          {prefs.planCheck && near.length > 0 && <div className="px-2 pt-1.5 pb-1 text-dim">{t("airspace.nearAirports", { dist: fmtDistance(prefs.ringKm * 1000) })}</div>}
          {prefs.planCheck && near.map((n) => (
            <button key={`${n.airport.ident}${n.airport.lat}`} className="w-full text-start flex items-center gap-1.5 px-2 py-1 hover:bg-raised/50" onClick={() => select(n.from)}>
              <span className="flex-1 truncate font-semibold">
                {n.airport.ident} · {n.airport.name}
              </span>
              <span className="num text-dim">{fmtDistance(n.distM)}</span>
            </button>
          ))}
          <div className="px-2 pt-1.5 text-[10.5px] text-dim">{t("airspace.checkNote")}</div>
        </PopList>
      )}
    </span>
  );
}
