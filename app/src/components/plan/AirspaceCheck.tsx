// The Plan toolbar's airspace chip: checks the mission against the airspace
// shown on the map (and the airport rings) whenever the mission changes, and
// lists what it enters. The map highlights the airspace it found.
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { TriangleAlert } from "lucide-react";
import { COLORS, airspaceTitle, checkMission, limitsText, missionBbox, missionPath, nearAirports, shown, useAirspaceCheck, useAirspacePrefs, worst, type Conflict } from "../../lib/airspace";
import { queryAirports, queryAirspace, useAirspaceData } from "../../lib/airspaceData";
import { isNavWithPosition } from "../../lib/mission";
import { groundElevation } from "../../lib/offline";
import { live, useApp } from "../../lib/store";
import { fmtDistance } from "../../lib/geo";
import type { MissionItem } from "../../lib/core";

const FRAME_GLOBAL = 0;

/** Home's height AMSL: the mission's home row, else the vehicle's home. */
function homeAmsl(items: MissionItem[]): number | null {
  const h = items[0];
  if (h && h.frame === FRAME_GLOBAL && h.z !== 0 && (h.x !== 0 || h.y !== 0)) return h.z;
  const t = live.t;
  return t?.has_home && Number.isFinite(t.home_alt) ? t.home_alt : null;
}

async function run(items: MissionItem[]) {
  const p = useAirspacePrefs.getState();
  const bbox = missionBbox(items, 1000);
  if (!p.planCheck || !bbox || items.length < 2) return { conflicts: [], near: [] };
  const [airspace, airports] = await Promise.all([
    p.show ? queryAirspace(bbox, p.autoFetch) : Promise.resolve([]),
    p.airports && p.ringKm ? queryAirports(missionBbox(items, p.ringKm * 1000 + 1000)!, 1) : Promise.resolve([]),
  ]);
  // Ground under the rows that have a position (and home), for floors measured from the ground.
  const ground = new Map<string, number | null>();
  const key = (lat: number, lon: number) => `${lat.toFixed(6)},${lon.toFixed(6)}`;
  await Promise.all(
    items
      .filter((it, i) => (i === 0 || isNavWithPosition(it)) && (it.x !== 0 || it.y !== 0))
      .map(async (it) => ground.set(key(it.x, it.y), await groundElevation(it.x, it.y).catch(() => null))),
  );
  const path = missionPath(items, homeAmsl(items), (lat, lon) => ground.get(key(lat, lon)) ?? null);
  return { conflicts: checkMission(path, airspace, (a) => shown(a, p)), near: nearAirports(path, airports, p.ringKm) };
}

/** Rows "3", "3–5". */
const row = (n: number) => (n === 0 ? "H" : `${n}`);
const rows = (from: number, to: number) => (from === to ? row(from) : `${row(from)}–${row(to)}`);

export function AirspaceCheck() {
  const { t } = useTranslation();
  const mission = useApp((s) => s.mission);
  const rev = useAirspaceData((s) => s.rev);
  const prefs = useAirspacePrefs();
  const { conflicts, near } = useAirspaceCheck();
  const [open, setOpen] = useState(false);

  useEffect(() => {
    let stale = false;
    const timer = setTimeout(() => {
      void run(mission).then((r) => !stale && useAirspaceCheck.setState(r));
    }, 400);
    return () => {
      stale = true;
      clearTimeout(timer);
    };
    // prefs: any filter change re-checks.
  }, [mission, rev, prefs]);

  // Leaving the Plan view clears the highlight.
  useEffect(() => () => useAirspaceCheck.setState({ conflicts: [], near: [] }), []);

  if (!prefs.planCheck || (!conflicts.length && !near.length)) return null;
  const w = worst(conflicts);
  const severe = w === "prohibited" || w === "restricted";
  const count = conflicts.length + near.length;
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
    <span className="relative me-2">
      <button
        className={`btn btn-ghost h-6 px-1.5 gap-1 whitespace-nowrap ${severe ? "text-bad" : "text-warn"}`}
        onClick={() => setOpen(!open)}
        title={t("airspace.chipHint")}
        data-testid="airspace-chip"
      >
        <TriangleAlert size={13} />
        {t("airspace.chip", { count })}
      </button>
      {open && (
        <div className="absolute start-0 bottom-7 z-800 w-[320px] max-h-[360px] overflow-auto panel bg-panel shadow-xl py-1 text-xs" onMouseLeave={() => setOpen(false)}>
          {conflicts.length > 0 && <div className="px-2 pb-1 text-dim">{t("airspace.enters")}</div>}
          {conflicts.map(line)}
          {near.length > 0 && <div className="px-2 pt-1.5 pb-1 text-dim">{t("airspace.nearAirports", { dist: fmtDistance(prefs.ringKm * 1000) })}</div>}
          {near.map((n) => (
            <button key={`${n.airport.ident}${n.airport.lat}`} className="w-full text-start flex items-center gap-1.5 px-2 py-1 hover:bg-raised/50" onClick={() => select(n.from)}>
              <span className="flex-1 truncate font-semibold">
                {n.airport.ident} · {n.airport.name}
              </span>
              <span className="num text-dim">{fmtDistance(n.distM)}</span>
            </button>
          ))}
          <div className="px-2 pt-1.5 text-[10.5px] text-dim">{t("airspace.checkNote")}</div>
        </div>
      )}
    </span>
  );
}
