// The Plan toolbar's terrain chip: checks the route against the ground (and
// buildings the 3D view measured) whenever the mission changes, whether or
// not the terrain profile or the 3D view is open, and lists the legs that go
// into the ground or come closer than the minimum clearance. It is the one
// that fills useLowLegs, which the Plan table's badges and the 2D Plan map's
// red legs read.
import { isPhone } from "../../lib/platform";
import { PopList } from "./PopList";
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Mountain } from "lucide-react";
import { useApp } from "../../lib/store";
import type { MissionItem } from "../../lib/core";
import { groundElevation } from "../../lib/offline";
import { useVehicleHomeKey, vehicleHomeKey } from "../../lib/homeItem";
import { computeProfile, groundMissing, returnFlightKey, useFlightKey, useGroundRetry, useProfilePrefs, type Profile } from "../../lib/terrainProfile";
import { legClearance, topsFor, useBuildingTops, useLowLegs, type LegClearance } from "../../lib/clearance";
import { useMap3d } from "../../lib/map3d";
import { fmtNum, unitOf, useUnits } from "../../lib/units";

/** Legs that go into the ground or a building (clearance under zero). */
export const hitsGround = (legs: LegClearance[]) => legs.filter((l) => l.clearance < 0);

/** How long until ground that couldn't be read is asked for again. */
const RETRY_MS = 15_000;

/** How many legs of `mission` go into the ground. Uses the chip's check when it was made for this
 *  very mission, else checks now (a check still running must not let Write through unwarned).
 *  Null when the ground isn't known in time, or not everywhere and no leg goes into what is known. */
export async function groundHits(mission: MissionItem[], waitMs = 3000): Promise<number | null> {
  if (useApp.getState().settings.elevationProvider === "off" || mission.length < 2) return 0;
  const low = useLowLegs.getState();
  if (low.mission === mission && low.home === vehicleHomeKey() && low.ret === returnFlightKey()) return hitsGround(low.legs).length || (low.profile && groundMissing(low.profile) ? null : 0);
  const minClearance = useProfilePrefs.getState().minClearance;
  const timeout = new Promise<null>((r) => window.setTimeout(() => r(null), waitMs));
  const p = await Promise.race([computeProfile(mission, minClearance, groundElevation).catch(() => null), timeout]);
  if (!p) return null;
  const tops = topsFor(p, useBuildingTops.getState(), useMap3d.getState().buildings);
  return hitsGround(legClearance(p, tops, minClearance, (seq) => mission[seq]?.z ?? 0)).length || (groundMissing(p) ? null : 0);
}

/** Legs named one by one in the list. */
const LISTED = 100;

export function TerrainCheck() {
  const { t } = useTranslation();
  useUnits((u) => u.alt);
  const mission = useApp((s) => s.mission);
  const provider = useApp((s) => s.settings.elevationProvider);
  const minClearance = useProfilePrefs((p) => p.minClearance);
  const buildings = useMap3d((s) => s.buildings);
  // The last check and what it was made for: while a newer one runs, its legs still show, but
  // its fixes (heights and row numbers of the plan before the edit) are not offered.
  const [checked, setChecked] = useState<{ profile: Profile; mission: MissionItem[]; minClearance: number; home: string; ret: string } | null>(null);
  const vHome = useVehicleHomeKey();
  // How the vehicle flies home after a Return row and to a landing: another vehicle, or another return height, is another flight to check.
  // So is another vehicle picked to plan for while none is connected.
  const ret = useFlightKey();
  const retry = useGroundRetry((r) => r.n);
  const [open, setOpen] = useState(false);
  const fresh = !!checked && checked.mission === mission && checked.minClearance === minClearance && checked.home === vHome && checked.ret === ret;

  // Recompute after edits settle; a newer run wins.
  useEffect(() => {
    let stale = false;
    const timer = window.setTimeout(async () => {
      const p = provider !== "off" && mission.length > 1 ? await computeProfile(mission, minClearance, groundElevation).catch(() => null) : null;
      if (!stale) setChecked(p ? { profile: p, mission, minClearance, home: vHome, ret } : null);
    }, 200);
    return () => {
      stale = true;
      window.clearTimeout(timer);
    };
  }, [mission, minClearance, provider, vHome, ret, retry]);
  // No internet yet: ask again for the ground that is missing, so the check comes by itself once it is back.
  useEffect(() => {
    if (!checked || !groundMissing(checked.profile)) return;
    const again = () => useGroundRetry.setState((r) => ({ n: r.n + 1 }));
    const timer = window.setTimeout(again, RETRY_MS);
    window.addEventListener("online", again);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("online", again);
    };
  }, [checked]);

  const profile = checked?.profile ?? null;
  const tops = useBuildingTops((st) => topsFor(profile, st, buildings));
  const legs = useMemo(
    () => (checked ? legClearance(checked.profile, tops, checked.minClearance, (seq) => checked.mission[seq]?.z ?? 0) : []),
    [checked, tops],
  );
  useEffect(() => {
    if (fresh || !checked) useLowLegs.setState({ legs, mission: checked?.mission ?? null, home: checked?.home ?? "", ret: checked?.ret ?? "", profile: checked?.profile ?? null, tops });
  }, [legs, fresh, checked, tops]);
  // Leaving the Plan view clears the badges and red legs.
  useEffect(() => () => useLowLegs.setState({ legs: [], mission: null, home: "", ret: "", profile: null, tops: null }), []);

  const chip = useRef<HTMLSpanElement>(null);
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

  const label = hit ? t("profile.hit", { count: hit }) : t("profile.low", { count: legs.length });
  return (
    <span ref={chip} className={`flex ${isPhone ? "shrink-0" : "me-2 min-w-0"}`}>
      <button
        className={`btn btn-ghost h-6 px-1.5 gap-1 whitespace-nowrap min-w-0 ${hit ? "text-bad" : "text-warn"}`}
        onClick={() => setOpen(!open)}
        title={`${label}\n${t("profile.chipHint")}`}
        data-testid="terrain-chip"
      >
        <Mountain size={13} className="shrink-0" />
        <span className="truncate">{isPhone ? hit || legs.length : label}</span>
      </button>
      {open && (
        <PopList anchor={chip.current} width={340} onClose={() => setOpen(false)}>
          {legs.slice(0, LISTED).map((l) => (
            <div key={`${l.fromSeq}-${l.seq}`} className="flex items-start gap-1.5 px-2 py-1 hover:bg-raised/50">
              <i className={`mt-1 inline-block w-2 h-2 rounded-sm shrink-0 ${l.clearance < 0 ? "bg-bad" : "bg-warn"}`} />
              <button className="flex-1 min-w-0 text-start" onClick={() => select(l.seq)}>
                {t("map3d.leg", { from: l.fromSeq, to: l.seq, clear: alt(l.clearance), what: t(`map3d.what.${l.by}`), min: alt(minClearance) })}
              </button>
              {l.fix && fresh && (
                <button className="text-primary font-semibold hover:underline whitespace-nowrap" onClick={() => raise(l)}>
                  {t("map3d.fix", { seq: l.fix.seq, z: alt(l.fix.z) })}
                </button>
              )}
            </div>
          ))}
          {legs.length > LISTED && <div className="px-2 py-1 text-dim">{t("planList.height.more", { count: legs.length - LISTED })}</div>}
          {profile?.homeGuessed && <div className="px-2 pt-1.5 text-[10.5px] text-dim">{t("profile.homeGuessed")}</div>}
          <div className="px-2 pt-1.5 text-[10.5px] text-dim">{t("profile.checkNote")}</div>
        </PopList>
      )}
    </span>
  );
}
