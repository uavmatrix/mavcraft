// The Plan toolbar's terrain chip: checks the route against the ground (and
// buildings the 3D view measured) whenever the mission changes, whether or
// not the terrain profile or the 3D view is open, and lists the legs that go
// into the ground or come closer than the minimum clearance. It is the one
// that fills useLowLegs, which the Plan table's badges and the 2D Plan map's
// red legs read.
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Mountain } from "lucide-react";
import { useApp } from "../../lib/store";
import { groundElevation } from "../../lib/offline";
import { computeProfile, useProfilePrefs, type Profile } from "../../lib/terrainProfile";
import { legClearance, topsFor, useBuildingTops, useLowLegs, type LegClearance } from "../../lib/clearance";
import { useMap3d } from "../../lib/map3d";
import { fmtNum, unitOf, useUnits } from "../../lib/units";

/** Legs that go into the ground or a building (clearance under zero). */
export const hitsGround = (legs: LegClearance[]) => legs.filter((l) => l.clearance < 0);

export function TerrainCheck() {
  const { t } = useTranslation();
  useUnits((u) => u.alt);
  const mission = useApp((s) => s.mission);
  const provider = useApp((s) => s.settings.elevationProvider);
  const minClearance = useProfilePrefs((p) => p.minClearance);
  const buildings = useMap3d((s) => s.buildings);
  const [profile, setProfile] = useState<Profile | null>(null);
  const [open, setOpen] = useState(false);

  // Recompute after edits settle; a newer run wins.
  useEffect(() => {
    let stale = false;
    const timer = window.setTimeout(async () => {
      const p = provider !== "off" && mission.length > 1 ? await computeProfile(mission, minClearance, groundElevation).catch(() => null) : null;
      if (!stale) setProfile(p);
    }, 400);
    return () => {
      stale = true;
      window.clearTimeout(timer);
    };
  }, [mission, minClearance, provider]);

  const tops = useBuildingTops((st) => topsFor(profile, st, buildings));
  const legs = useMemo(() => (profile ? legClearance(profile, tops, minClearance, (seq) => mission[seq]?.z ?? 0) : []), [profile, tops, minClearance, mission]);
  useEffect(() => useLowLegs.setState({ legs }), [legs]);
  // Leaving the Plan view clears the badges and red legs.
  useEffect(() => () => useLowLegs.setState({ legs: [] }), []);

  if (!legs.length) return null;
  const hit = hitsGround(legs).length;
  const alt = (m: number) => `${fmtNum("alt", m, 0)} ${unitOf("alt")}`;
  const select = (seq: number) => {
    useApp.getState().set({ selectedWp: seq });
    setOpen(false);
  };
  const raise = (l: LegClearance) => {
    const f = l.fix;
    if (!f) return;
    const s = useApp.getState();
    s.set({ mission: s.mission.map((x, i) => (i === f.seq ? { ...x, z: f.z } : x)), missionDirty: true, selectedWp: f.seq });
  };

  return (
    <span className="relative me-2">
      <button
        className={`btn btn-ghost h-6 px-1.5 gap-1 whitespace-nowrap ${hit ? "text-bad" : "text-warn"}`}
        onClick={() => setOpen(!open)}
        title={t("profile.chipHint")}
        data-testid="terrain-chip"
      >
        <Mountain size={13} />
        {hit ? t("profile.hit", { count: hit }) : t("profile.low", { count: legs.length })}
      </button>
      {open && (
        <div className="absolute start-0 bottom-7 z-800 w-[340px] max-h-[360px] overflow-y-auto overflow-x-hidden whitespace-normal panel bg-panel shadow-xl py-1 text-xs" onMouseLeave={() => setOpen(false)}>
          {legs.map((l) => (
            <div key={l.seq} className="flex items-start gap-1.5 px-2 py-1 hover:bg-raised/50">
              <i className={`mt-1 inline-block w-2 h-2 rounded-sm shrink-0 ${l.clearance < 0 ? "bg-bad" : "bg-warn"}`} />
              <button className="flex-1 min-w-0 text-start" onClick={() => select(l.seq)}>
                {t("map3d.leg", { from: l.fromSeq, to: l.seq, clear: alt(l.clearance), what: t(`map3d.what.${l.by}`), min: alt(minClearance) })}
              </button>
              {l.fix && (
                <button className="text-primary font-semibold hover:underline whitespace-nowrap" onClick={() => raise(l)}>
                  {t("map3d.fix", { seq: l.fix.seq, z: alt(l.fix.z) })}
                </button>
              )}
            </div>
          ))}
          <div className="px-2 pt-1.5 text-[10.5px] text-dim">{t("profile.checkNote")}</div>
        </div>
      )}
    </span>
  );
}
