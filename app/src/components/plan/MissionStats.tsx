// Mission stats in the Plan view: a summary line in the toolbar (items,
// distance, time, battery left at landing) that folds out a dense table of
// flight time by phase, distances, heights over the ground, photos and the
// battery estimate. Numbers come from lib/missionStats.ts.
import { useEffect, useMemo, useRef } from "react";
import { create } from "zustand";
import { useTranslation } from "react-i18next";
import { BatteryMedium, ChevronDown, ChevronRight } from "lucide-react";
import type { MissionItem } from "../../lib/core";
import { useApp } from "../../lib/store";
import { fmtDist, fmtUnit, unitOf, toDisplay, useUnits } from "../../lib/units";
import { fmtDuration } from "../../lib/mission";
import { batteryEstimate, batteryParams, heightOverGround, missionStats, newTrack, vehicleSpeeds, type BatteryEstimate } from "../../lib/missionStats";
import { useEnergy, vehicleKey } from "../../lib/energyLearn";
import { returnPlace, useReturnTo } from "../../lib/returnTo";
import { computeProfile, returnFlight, useFlightKey, useMissingGround, useProfilePrefs, type Profile } from "../../lib/terrainProfile";
import { groundElevation } from "../../lib/offline";
import { useVehicleHomeKey, withVehicleHome } from "../../lib/homeItem";
import { usePlanVehicle, useSurfaceVehicle } from "../../lib/surveyState";
import { isolate } from "../../lib/bidi";
import { lowestClearance, useLowLegs } from "../../lib/clearance";

/** Speeds, stats and battery for the mission in the store, recomputed on edits. */
export function useMissionStats() {
  const items = useApp((s) => s.mission);
  const planSpeed = useApp((s) => s.settings.planSpeed);
  const params = useApp((s) => s.params);
  const vehicleSeen = useApp((s) => s.vehicleSeen);
  // Its speeds and way home: of the vehicle picked to plan for while none is connected.
  const flown = usePlanVehicle();
  const firmware = useApp((s) => s.t?.firmware ?? null);
  const cls = useApp((s) => s.t?.class ?? null);
  const sysid = useApp((s) => s.t?.sysid ?? 0);
  const armed = useApp((s) => s.t?.armed ?? false);
  const remaining = useApp((s) => s.t?.battery_remaining ?? -1);
  // A home row planned with no drone measures from the vehicle's home once one is known (lib/homeItem.ts).
  const vHome = useVehicleHomeKey();
  const learnedAll = useEnergy((e) => e.learned);
  const manualA = useEnergy((e) => e.manualA);

  const profile = useStatsProfile((p) => (p.items === items ? p.profile : null));
  const groundAt = useMemo(() => groundLookup(profile), [profile]);
  // A rover or boat drives at the height of the ground or water: no climb, descent or heights.
  const surface = useSurfaceVehicle();
  const own = useMemo(() => vehicleSpeeds(flown.params, flown.firmware, flown.class, flown.vtol), [flown]);
  const speeds = vehicleSeen ? own : null;
  const backTo = useReturnTo();
  const { stats, track } = useMemo(() => {
    const model = { ...own.model, cruise: planSpeed };
    // The same walk gives the preview's timeline (MissionPreview.tsx).
    const track = newTrack();
    const [lat, lon, alt] = vHome.split(",").map(Number);
    const plan = withVehicleHome(items, vHome ? { lat, lon, alt } : null);
    return { stats: missionStats(plan, model, { groundAt, track, surface, returnPlace: returnPlace(backTo, returnFlight(), plan) }), track };
  }, [items, vHome, own, planSpeed, groundAt, surface, backTo]);

  const learned = vehicleSeen && firmware ? learnedAll[vehicleKey({ firmware, class: cls, sysid })] : undefined;
  const amps = manualA > 0 ? manualA : (learned?.amps ?? null);
  const ampsFrom: "manual" | "learned" | null = manualA > 0 ? "manual" : learned ? "learned" : null;
  // Charge at the start: what the battery says now, while it sits on the ground; else full.
  const startPct = vehicleSeen && !armed && remaining >= 0 && remaining <= 100 ? remaining : 100;
  const bp = useMemo(() => (vehicleSeen ? batteryParams(params, firmware) : { capacity: null, lowMah: null, critMah: null }), [vehicleSeen, params, firmware]);
  const battery = stats ? batteryEstimate(stats.time.total, { ...bp, amps, startPct }) : null;
  return { items, stats, track, speeds, battery, amps, ampsFrom, learned, startPct, capacity: bp.capacity, profile, surface };
}

/** The terrain profile of the mission in the store, shared by the summary and the panel. */
const useStatsProfile = create<{ items: MissionItem[] | null; profile: Profile | null }>(() => ({ items: null, profile: null }));

/** Ground over home's ground at each terrain-frame row, from the profile's vertices. */
function groundLookup(p: Profile | null): ((seq: number) => number | null) | undefined {
  if (!p || p.homeGround === null || p.homeGuessed) return undefined;
  const by = new Map<number, number>();
  for (const v of p.vertices) if ((v.frame === 10 || v.frame === 11) && v.amsl !== null) by.set(v.seq, v.amsl - v.z - p.homeGround);
  return (seq) => by.get(seq) ?? null;
}

/**
 * Keep the shared profile up to date while it is needed: the panel is open, or
 * the mission has terrain-frame heights. Mounted once, with the summary.
 */
function useProfileSync(items: MissionItem[], needed: boolean) {
  const minClearance = useProfilePrefs((p) => p.minClearance);
  const provider = useApp((s) => s.settings.elevationProvider);
  const vHome = useVehicleHomeKey();
  const flight = useFlightKey();
  const retry = useMissingGround(useStatsProfile((s) => (needed && s.items === items ? s.profile : null)));
  const turn = useRef(0);
  useEffect(() => {
    if (!needed) return;
    const my = ++turn.current;
    const timer = window.setTimeout(async () => {
      const p = await computeProfile(items, minClearance, groundElevation).catch(() => null);
      if (my === turn.current) useStatsProfile.setState({ items, profile: p });
    }, 300);
    return () => window.clearTimeout(timer);
  }, [items, minClearance, provider, needed, vHome, flight, retry]);
}

const LEVEL_CLASS: Record<BatteryEstimate["level"], string> = { ok: "text-ok", low: "text-warn", crit: "text-bad" };

/** The plan in a few numbers, over the height profile. Clicking them opens the stats table over the map. */
export function PlanNumbers() {
  const { t } = useTranslation();
  useUnits((u) => `${u.dist}${u.alt}${u.speed}`);
  const { items, stats, battery, surface } = useMissionStats();
  const open = useEnergy((e) => e.open);
  useProfileSync(items, open || items.some((it) => it.frame === 10 || it.frame === 11));
  const minClearance = useProfilePrefs((p) => p.minClearance);
  const { profile, tops, mission } = useLowLegs();
  const least = useMemo(() => (profile && !surface && items.length > 1 ? lowestClearance(profile, tops) : null), [profile, tops, surface, items.length]);
  const left = battery?.leftPct ?? null;
  const cell = (value: string, label: string, o: { cls?: string; hint?: string; named?: boolean } = {}) => (
    <span className="flex items-baseline gap-1.5 shrink-0" title={o.hint ?? label} aria-label={`${label}: ${value}`}>
      <span className={`num text-[15px] text-fg ${o.cls ?? ""}`}>{value}</span>
      {o.named && <span className="text-xs text-muted max-xl:hidden">{label}</span>}
    </span>
  );
  return (
    <button
      className={`flex items-baseline gap-4 h-8 px-2.5 rounded-lg cursor-pointer transition-colors whitespace-nowrap ${open ? "bg-raised" : "hover:bg-raised/60"}`}
      onClick={() => useEnergy.getState().set({ open: !open })}
      title={t(open ? "missionStats.hide" : "missionStats.show")}
      aria-expanded={open}
      data-testid="plan-numbers"
    >
      <span className="self-center flex items-baseline gap-4">
        {cell(stats ? fmtDist(stats.distance) : "—", t("planList.stat.route"))}
        {cell(stats ? `${fmtDuration(stats.time.total) || "0:00"}${stats.endless || stats.open ? "+" : ""}` : "—", t("planList.stat.time"))}
        {left !== null && cell(isolate(`${Math.max(0, Math.round(left))}%`), t("planList.stat.left"), { cls: battery!.level !== "ok" ? LEVEL_CLASS[battery!.level] : "", hint: t("planList.stat.leftHint"), named: true })}
        {least !== null
          ? cell(fmtUnit("alt", least, 0), t("planList.stat.clearance"), { cls: `${least < 0 ? "!text-bad" : least < minClearance ? "!text-warn" : ""} ${mission === items ? "" : "opacity-60"}`, hint: t("planList.stat.clearanceHint"), named: true })
          : stats && !surface && cell(fmtUnit("alt", stats.maxAlt, 0), t("planList.stat.highest"), { named: true })}
      </span>
    </button>
  );
}

/** The toolbar summary. Clicking it folds the stats table out or in. */
export function StatsSummary({ onOpen }: { onOpen: () => void }) {
  const { t } = useTranslation();
  const { items, stats, battery } = useMissionStats();
  const open = useEnergy((e) => e.open);
  useProfileSync(items, open || items.some((it) => it.frame === 10 || it.frame === 11));
  useUnits((u) => `${u.dist}${u.alt}${u.speed}`);
  const count = Math.max(0, items.length - 1);
  return (
    <button
      className="btn btn-ghost h-6 px-1.5 num text-muted gap-1 whitespace-nowrap shrink-0 max-[700px]:hidden"
      onClick={() => {
        const next = !open;
        useEnergy.getState().set({ open: next });
        if (next) onOpen();
      }}
      title={t(open ? "missionStats.hide" : "missionStats.show")}
      aria-expanded={open}
    >
      {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
      <span>
        {t("plan.items", { count })}
        {stats && (
          // In the narrowest windows only the count fits; a press shows the rest.
          <span className="max-[900px]:hidden">
            {" · "}
            {fmtDist(stats.distance)} · {fmtDuration(stats.time.total)}
            {stats.endless && "+"}
          </span>
        )}
      </span>
      {battery && battery.leftPct !== null && (
        <span className={`inline-flex items-center gap-0.5 ms-1 ${LEVEL_CLASS[battery.level]}`} title={t("missionStats.leftAtEnd")}>
          <BatteryMedium size={13} />
          {Math.round(battery.leftPct)}%
        </span>
      )}
    </button>
  );
}

function Cell({ label, value, hint, cls = "" }: { label: string; value: string; hint?: string; cls?: string }) {
  return (
    <div className="flex items-baseline justify-between gap-2 min-w-0" title={hint}>
      <span className="text-dim truncate">{label}</span>
      <span className={`num text-end whitespace-nowrap ${cls}`}>{value}</span>
    </div>
  );
}

function Group({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-0.5 min-w-0">
      <div className="text-[10.5px] uppercase tracking-wide text-dim/80 mb-0.5">{title}</div>
      {children}
    </div>
  );
}

/** The folded-out stats table. */
export function MissionStatsPanel() {
  const { t } = useTranslation();
  useUnits((u) => `${u.dist}${u.alt}${u.speed}`);
  const { stats, speeds, battery, amps, ampsFrom, learned, startPct, capacity, profile, surface } = useMissionStats();
  const hog = useMemo(() => heightOverGround(profile), [profile]);
  const planSpeed = useApp((s) => s.settings.planSpeed);
  const setSettings = useApp((s) => s.setSettings);
  const manualA = useEnergy((e) => e.manualA);

  if (!stats) return <div className="px-3 py-2 text-xs text-dim border-b border-line shrink-0">{t("missionStats.empty")}</div>;

  const dur = (s: number) => fmtDuration(s) || "0:00";
  const alt = (m: number) => fmtUnit("alt", m, 0);
  const vehicleCruise = speeds?.cruise ?? null;
  // A rover or boat that runs out of mission stops where it is (ArduRover holds), nothing to warn about.
  const endKey = stats.end === "rtl" ? "rtl" : stats.end === "land" ? "land" : stats.end === "loiter" ? "loiter" : surface ? "stop" : "air";

  return (
    <div className="grid gap-x-6 gap-y-2 px-3 py-2 text-xs border-b border-line shrink-0 bg-panel" style={{ gridTemplateColumns: "repeat(auto-fill, minmax(200px, 250px))" }}>
      <Group title={t("missionStats.time")}>
        <Cell
          label={t("missionStats.total")}
          value={(stats.terrainGuessed ? "≈" : "") + dur(stats.time.total) + (stats.endless || stats.open ? "+" : "")}
          hint={[stats.endless && t("missionStats.endless"), stats.open && t("missionStats.openHint"), stats.terrainGuessed && t("missionStats.terrainGuessed")].filter(Boolean).join(" ") || undefined}
          cls="font-semibold"
        />
        <Cell label={t("missionStats.cruise")} value={dur(stats.time.cruise)} />
        <Cell label={t("missionStats.climb")} value={dur(stats.time.climb)} />
        <Cell label={t("missionStats.descent")} value={dur(stats.time.descent)} />
        <Cell label={t("missionStats.hold")} value={dur(stats.time.hold)} />
        <Cell label={t("missionStats.return")} value={dur(stats.time.ret)} />
      </Group>
      <Group title={t("missionStats.route")}>
        <Cell label={t("missionStats.distance")} value={fmtDist(stats.distance)} cls="font-semibold" />
        <Cell label={t("missionStats.returnDistance")} value={fmtDist(stats.returnDistance)} />
        <Cell label={t("missionStats.maxFromHome")} value={fmtDist(stats.maxFromHome)} />
        {/* A rover or boat has no height to show. */}
        {!surface && (
          <>
            <Cell label={t("missionStats.maxAlt")} value={alt(stats.maxAlt)} />
            <Cell label={t("missionStats.minAgl")} value={hog ? alt(hog.min) : "—"} hint={t("missionStats.aglHint")} />
            <Cell label={t("missionStats.maxAgl")} value={hog ? alt(hog.max) : "—"} hint={t("missionStats.aglHint")} />
          </>
        )}
      </Group>
      <Group title={t("missionStats.battery")}>
        {battery ? (
          <>
            <Cell label={t("missionStats.used")} value={`${Math.round(battery.usedMah)} mAh${battery.usedPct !== null ? ` · ${isolate(`${Math.round(battery.usedPct)}%`)}` : ""}`} cls="font-semibold" />
            <Cell
              label={t("missionStats.leftAtEnd")}
              value={battery.leftMah !== null ? `${Math.round(battery.leftMah)} mAh · ${Math.round(battery.leftPct!)}%` : "—"}
              cls={LEVEL_CLASS[battery.level]}
              hint={battery.leftMah === null ? t("missionStats.noCapacity") : battery.level !== "ok" ? t(battery.fromFailsafe ? `missionStats.under.${battery.level}` : `missionStats.underDefault.${battery.level}`) : undefined}
            />
            <Cell label={t("missionStats.start")} value={`${Math.round(startPct)}%${capacity ? ` · ${isolate(`${capacity} mAh`)}` : ""}`} />
          </>
        ) : (
          <p className="text-dim leading-snug">{t("missionStats.noCurrent")}</p>
        )}
        <label className="flex items-baseline justify-between gap-2" title={t("missionStats.ampsHint")}>
          <span className="text-dim truncate">{t(ampsFrom === "learned" ? "missionStats.ampsLearned" : "missionStats.amps", { count: learned?.flights ?? 0 })}</span>
          <span className="flex items-center gap-1">
            <input
              className="input h-5 w-14 px-1 text-xs num text-end"
              type="number"
              min={0}
              step={0.5}
              placeholder={amps !== null ? amps.toFixed(1) : "—"}
              value={manualA > 0 ? manualA : ""}
              onChange={(e) => {
                const v = Number(e.target.value);
                useEnergy.getState().set({ manualA: isFinite(v) && v > 0 ? v : 0 });
              }}
            />
            A
          </span>
        </label>
      </Group>
      <Group title={t("missionStats.more")}>
        <Cell label={t("missionStats.photos")} value={String(stats.photos)} />
        <Cell label={t("missionStats.ends")} value={t(`missionStats.end.${endKey}`)} cls={endKey === "air" ? "text-warn" : ""} />
        {!surface && (
          <Cell label={t("missionStats.rates")} value={speeds ? `↑${fmtUnit("vspeed", speeds.model.up)} ↓${fmtUnit("vspeed", speeds.model.down)}` : t("missionStats.defaults")} hint={t(speeds ? "missionStats.ratesVehicle" : "missionStats.ratesDefault")} />
        )}
        {vehicleCruise !== null && Math.abs(vehicleCruise - planSpeed) > 0.05 && (
          <button className="btn btn-ghost h-5 px-1 text-xs justify-start text-primary" onClick={() => setSettings({ planSpeed: vehicleCruise })} title={t("missionStats.useVehicleSpeedHint")}>
            {t("missionStats.useVehicleSpeed", { speed: `${toDisplay("speed", vehicleCruise).toFixed(1)} ${unitOf("speed")}` })}
          </button>
        )}
      </Group>
    </div>
  );
}
