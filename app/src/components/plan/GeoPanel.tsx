// The Plan view's Fence and Rally lists: the toolbar (read, write, load, save,
// add) and the rows under it. The map side is components/geofenceLayer.ts.
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Circle, Download, FolderOpen, Hexagon, House, Save, Trash2, TriangleAlert, Upload, X } from "lucide-react";
import { core, type MissionItem } from "../../lib/core";
import { run, runSave } from "../../lib/actions";
import {
  fenceProblems,
  fenceToItems,
  fenceUnion,
  fileKind,
  fenceHome,
  geoFileItems,
  homeBreach,
  itemsToFence,
  itemsToRally,
  markWritten,
  openGeoItems,
  placeZones,
  polygonArea,
  rallyIn,
  rallyToItems,
  updateRally,
  updateZone,
  useGeo,
  type PlanLayer,
} from "../../lib/geofence";
import { FRAMES, framesFor } from "../../lib/missionCommands";
import { paramValue } from "../../lib/paramNames";
import { drawZone } from "../../lib/planDraw";
import { isPhone } from "../../lib/platform";
import { useApp } from "../../lib/store";
import { useUnits } from "../../lib/units";
import { NumInput, Sep } from "../../views/PlanView";

/** Mission | Fence | Rally, at the start of the Plan toolbar. */
export function LayerSwitch() {
  const { t } = useTranslation();
  const layer = useGeo((s) => s.layer);
  const set = useGeo((s) => s.set);
  const fenceDirty = useGeo((s) => s.fenceDirty);
  const rallyDirty = useGeo((s) => s.rallyDirty);
  const missionDirty = useApp((s) => s.missionDirty);
  const marks: Record<PlanLayer, boolean> = {
    mission: missionDirty,
    fence: fenceDirty,
    rally: rallyDirty,
  };
  return (
    <div className="seg seg-quiet me-1" role="tablist">
      {(["mission", "fence", "rally"] as const).map((l) => (
        <button key={l} role="tab" data-on={layer === l} aria-selected={layer === l} onClick={() => set({ layer: l, sel: null })} title={t(`geofence.layerHint.${l}`)}>
          {t(`geofence.layer.${l}`)}
          {marks[l] && <span className="ms-1 inline-block w-1.5 h-1.5 rounded-full bg-warn align-middle" title={t("plan.unsaved")} />}
        </button>
      ))}
    </div>
  );
}

/** Toolbar buttons for the open fence or rally list. `undo`: the undo buttons, when this is the bar over the map. */
export function GeoToolbar({ layer, undo }: { layer: "fence" | "rally"; undo?: ReactNode }) {
  const { t } = useTranslation();
  const g = useGeo();
  const vehicleSeen = useApp((s) => s.vehicleSeen);
  const toast = useApp((s) => s.toast);
  const fence = layer === "fence";
  const count = fence ? g.zones.length : g.rally.length;
  const dirty = fence ? g.fenceDirty : g.rallyDirty;

  const read = async () => {
    const items = await run(core.missionDownload(layer), fence ? "geofence.fenceRead" : "geofence.rallyRead");
    if (!items) return;
    if (fence) {
      const f = itemsToFence(items);
      g.set({ zones: f.zones, ret: f.ret, fenceDirty: false, sel: null });
      if (f.skipped) toast("warn", t("geofence.skipped", { count: f.skipped }));
    } else g.set({ rally: itemsToRally(items), rallyDirty: false, sel: null });
  };
  const write = async () => {
    if (fence) {
      const problems = fenceProblems(g.zones);
      if (problems.length) {
        g.set({ sel: { kind: "zone", i: problems[0].zone } });
        return toast("warn", t(`geofence.problem.${problems[0].key}`, { n: problems[0].zone + 1 }));
      }
    }
    const items = fence ? fenceToItems(g.zones, g.ret) : rallyToItems(g.rally);
    // An empty list clears what the vehicle has.
    const p: Promise<unknown> = items.length ? core.missionUpload(items, layer) : core.missionClear(layer);
    const ok = await run(p, fence ? "geofence.fenceWritten" : "geofence.rallyWritten", { count });
    if (ok !== undefined) markWritten(layer, g);
  };
  const load = async () => {
    const items = await run(core.missionLoad());
    if (!items) return;
    const kind = fileKind(items);
    if (kind !== layer) return toast("warn", t("geofence.wrongFile", { kind: t(`geofence.layer.${kind}`) }));
    const skipped = openGeoItems(items)?.skipped;
    if (skipped) toast("warn", t("geofence.skipped", { count: skipped }));
  };
  const save = () => {
    const items: MissionItem[] = fence ? fenceToItems(g.zones, g.ret) : rallyToItems(g.rally);
    void runSave(core.missionSave(geoFileItems(items, fenceHome(useApp.getState())), layer), "plan.saved");
  };
  const clear = () => g.set(fence ? { zones: [], ret: null, fenceDirty: true, sel: null } : { rally: [], rallyDirty: true, sel: null });

  const unsaved = dirty && <span className="text-warn me-2">{t("plan.unsaved")}</span>;
  const readWrite = (
    <>
      <button className="btn h-6 px-2" onClick={read} disabled={!vehicleSeen} title={t(fence ? "geofence.readFence" : "geofence.readRally")}>
        <Download size={13} /> {!isPhone && t("plan.read")}
      </button>
      <button className="btn btn-primary h-6 px-2" onClick={write} disabled={!vehicleSeen} title={t(fence ? "geofence.writeFence" : "geofence.writeRally")}>
        <Upload size={13} /> {!isPhone && t("plan.write")}
      </button>
    </>
  );
  const files = (
    <>
      <button className="btn btn-ghost h-6 px-1.5" onClick={load} title={t("plan.load")}>
        <FolderOpen size={13} />
      </button>
      <button className="btn btn-ghost h-6 px-1.5" onClick={save} disabled={!count} title={t("plan.save")}>
        <Save size={13} />
      </button>
    </>
  );
  const adds = fence ? (
    <>
      <button className="btn btn-ghost h-6 px-1.5" onClick={() => drawZone("polygon", true)} title={t("geofence.addHint")}>
        <Hexagon size={13} className="text-ok" /> {t("geofence.addKeepInPolygon")}
      </button>
      <button className="btn btn-ghost h-6 px-1.5" onClick={() => drawZone("circle", true)} title={t("geofence.addHint")}>
        <Circle size={13} className="text-ok" /> {t("geofence.addKeepInCircle")}
      </button>
      <button className="btn btn-ghost h-6 px-1.5" onClick={() => drawZone("polygon", false)} title={t("geofence.addHint")}>
        <Hexagon size={13} className="text-bad" /> {t("geofence.addKeepOutPolygon")}
      </button>
      <button className="btn btn-ghost h-6 px-1.5" onClick={() => drawZone("circle", false)} title={t("geofence.addHint")}>
        <Circle size={13} className="text-bad" /> {t("geofence.addKeepOutCircle")}
      </button>
    </>
  ) : null;
  const counted = <span className="num text-muted">{fence ? t("geofence.zones", { count }) : t("geofence.points", { count })}</span>;
  const bin = (
    <button className="btn btn-ghost h-6 w-6 p-0 text-bad ms-1" title={t("plan.clearLocal")} onClick={clear} disabled={!count}>
      <Trash2 size={13} />
    </button>
  );
  // Over the map: everything where the mission's bar has it, Read and Write last.
  if (undo)
    return (
      <>
        {adds}
        <span className="flex-1" />
        {unsaved}
        {counted}
        {bin}
        {files}
        <Sep />
        {undo}
        <Sep />
        {readWrite}
      </>
    );
  // The zones to draw have to be in view; the dot on the tab says that it isn't saved.
  if (isPhone)
    return (
      <>
        {readWrite}
        {adds}
        {files}
        {counted}
        {bin}
      </>
    );
  return (
    <>
      {unsaved}
      {readWrite}
      <Sep />
      {files}
      <Sep />
      {adds}
      <span className="flex-1" />
      {counted}
      {bin}
    </>
  );
}

function fmtArea(m2: number, imperial: boolean) {
  if (imperial) return `${(m2 / 4046.856).toFixed(m2 < 40_000 ? 2 : 1)} ac`;
  return m2 >= 10_000 ? `${(m2 / 10_000).toFixed(m2 < 100_000 ? 2 : 1)} ha` : `${Math.round(m2)} m²`;
}

/** The rows under the toolbar. */
export function GeoList({ layer }: { layer: "fence" | "rally" }) {
  return layer === "fence" ? <FenceList /> : <RallyList />;
}

function FenceList() {
  const { t } = useTranslation();
  const g = useGeo();
  const imperial = useUnits((u) => u.dist === "ft");
  const problems = fenceProblems(g.zones);
  const homeLat = useApp((s) => (s.t?.has_home ? s.t.home_lat : null));
  const homeLon = useApp((s) => (s.t?.has_home ? s.t.home_lon : null));
  const home = homeLat !== null && homeLon !== null ? { lat: homeLat, lon: homeLon } : null;
  const fw = useApp((s) => s.t?.firmware);
  const fenceType = useApp((s) => paramValue(s.params, "FENCE_TYPE", s.t?.firmware));
  const fenceEnable = useApp((s) => paramValue(s.params, "FENCE_ENABLE", s.t?.firmware));
  const hasPolys = g.zones.length > 0;
  // ArduPilot ignores uploaded zones unless FENCE_TYPE has its polygon bit (4).
  const polyOff = fw !== "px4" && hasPolys && fenceType !== undefined && (fenceType & 4) === 0;
  const fenceOptions = useApp((s) => paramValue(s.params, "FENCE_OPTIONS", s.t?.firmware));
  const homeKnown = useApp((s) => fenceHome(s) !== null);
  const breach = homeBreach(placeZones(g.zones, home), home, fenceUnion(fw, fenceOptions));

  return (
    <div className="flex-1 overflow-auto min-h-0 text-xs">
      {(polyOff || breach || (fw !== "px4" && hasPolys && fenceEnable === 0)) && (
        <div className="flex flex-col gap-1 px-2 py-1.5 border-b border-line">
          {polyOff && (
            <Note>
              {t("geofence.polygonBitOff")}
              <button
                className="btn h-5 px-1.5 ms-2"
                onClick={() => run(core.setParam("FENCE_TYPE", (fenceType ?? 0) | 4), "params.saved", { name: "FENCE_TYPE", value: (fenceType ?? 0) | 4 })}
              >
                {t("geofence.turnOn")}
              </button>
            </Note>
          )}
          {fw !== "px4" && hasPolys && fenceEnable === 0 && <Note>{t("geofence.fenceDisabled")}</Note>}
          {breach && <Note>{t(breach === "overlap" ? "geofence.homeOverlap" : "geofence.homeOutside")}</Note>}
        </div>
      )}
      {g.zones.length === 0 && <p className="p-3 text-sm text-dim">{t("geofence.emptyFence")}</p>}
      {g.zones.map((z, i) => {
        const selected = g.sel?.kind === "zone" && g.sel.i === i;
        const problem = problems.find((p) => p.zone === i);
        return (
          <div
            key={i}
            onClick={() => g.set({ sel: { kind: "zone", i } })}
            className={`grid grid-cols-[24px_20px_minmax(120px,240px)_auto_150px_80px_28px] justify-start items-center gap-2 px-2 h-8 border-b border-line/60 cursor-pointer ${selected ? "bg-raised" : "hover:bg-raised/50"}`}
          >
            <span className="num text-dim">{i + 1}</span>
            {z.home ? <House size={14} className="text-ok" /> : z.kind === "circle" ? <Circle size={14} className={z.inclusion ? "text-ok" : "text-bad"} /> : <Hexagon size={14} className={z.inclusion ? "text-ok" : "text-bad"} />}
            <span className="truncate" title={z.home && !homeKnown ? t("geofence.homeCircleUnknown") : undefined}>
              {t(z.home ? "geofence.homeCircle" : z.kind === "circle" ? "geofence.circle" : "geofence.polygon")}
              {problem && (
                <span className="ms-2 text-warn inline-flex items-center gap-1">
                  <TriangleAlert size={12} /> {t(`geofence.problem.${problem.key}`, { n: i + 1 })}
                </span>
              )}
            </span>
            <div className="seg" onClick={(e) => e.stopPropagation()}>
              <button data-on={z.inclusion} onClick={() => !z.inclusion && updateZone(i, { ...z, inclusion: true })}>
                {t("geofence.keepIn")}
              </button>
              <button data-on={!z.inclusion} disabled={z.home} onClick={() => z.inclusion && updateZone(i, { ...z, inclusion: false })}>
                {t("geofence.keepOut")}
              </button>
            </div>
            {z.kind === "circle" ? (
              <label className="flex items-center gap-1 text-dim" onClick={(e) => e.stopPropagation()}>
                {t("geofence.radius")}
                <NumInput className="w-16" dim="dist" digits={0} value={z.radius} onCommit={(v) => v > 0 && updateZone(i, { ...z, radius: v })} />
              </label>
            ) : (
              <span className="text-dim">{t("geofence.corners", { count: z.points.length })}</span>
            )}
            <span className="num text-muted text-end">{fmtArea(z.kind === "circle" ? Math.PI * z.radius * z.radius : polygonArea(z.points), imperial)}</span>
            <button
              className="btn btn-ghost h-6 w-6 p-0 text-bad"
              title={t("common.delete")}
              onClick={(e) => {
                e.stopPropagation();
                updateZone(i, null);
              }}
            >
              <X size={13} />
            </button>
          </div>
        );
      })}
      {g.zones.length > 0 && <p className="px-3 py-2 text-[11px] text-dim">{t("geofence.editHint")}</p>}
    </div>
  );
}

function RallyList() {
  const { t } = useTranslation();
  const g = useGeo();
  const frames = framesFor(useApp((s) => s.t?.firmware));
  return (
    <div className="flex-1 overflow-auto min-h-0 text-xs">
      {g.rally.length === 0 && <p className="p-3 text-sm text-dim">{t("geofence.emptyRally")}</p>}
      {g.rally.map((r, i) => {
        const selected = g.sel?.kind === "rally" && g.sel.i === i;
        return (
          <div
            key={i}
            onClick={() => g.set({ sel: { kind: "rally", i } })}
            className={`grid grid-cols-[34px_110px_110px_auto_auto_28px] justify-start items-center gap-2 px-2 h-8 border-b border-line/60 cursor-pointer ${selected ? "bg-raised" : "hover:bg-raised/50"}`}
          >
            <span className="num font-semibold text-[#a16207] dark:text-[#facc15]">R{i + 1}</span>
            <NumInput value={r.lat} digits={7} title={t("plan.lat")} onCommit={(v) => Math.abs(v) <= 90 && updateRally(i, { ...r, lat: v })} />
            <NumInput value={r.lon} digits={7} title={t("plan.lon")} onCommit={(v) => Math.abs(v) <= 180 && updateRally(i, { ...r, lon: v })} />
            <label className="flex items-center gap-1 text-dim">
              {t("plan.alt")}
              <NumInput className="w-14" dim="alt" digits={1} value={r.alt} onCommit={(v) => updateRally(i, { ...r, alt: v })} />
            </label>
            <select className="input h-6 px-1 text-xs" title={t("plan.frameCol")} value={r.frame ?? 3} onChange={(e) => updateRally(i, rallyIn(r, Number(e.target.value)))}>
              {FRAMES.filter((f) => frames.includes(f) || f.id === r.frame).map((f) => (
                <option key={f.id} value={f.id}>
                  {t(f.key)}
                </option>
              ))}
            </select>
            <button
              className="btn btn-ghost h-6 w-6 p-0 text-bad"
              title={t("common.delete")}
              onClick={(e) => {
                e.stopPropagation();
                updateRally(i, null);
              }}
            >
              <X size={13} />
            </button>
          </div>
        );
      })}
    </div>
  );
}

function Note({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex items-center gap-1.5 text-[11.5px] text-fg">
      <TriangleAlert size={13} className="text-warn shrink-0" />
      <span className="flex items-center">{children}</span>
    </div>
  );
}
