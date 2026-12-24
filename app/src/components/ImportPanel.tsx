// Shapes from a KML, KMZ or shapefile, waiting for the user to say what they
// are: waypoints, a polygon for survey or fence, or a map overlay. A card over
// the Plan map, so the shapes stay visible (the map previews them dashed).
import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Layers, MapPin, Route, Spline, Hexagon, X } from "lucide-react";
import type { GeoFeature } from "../lib/core";
import { appendWaypoints, featuresToWaypoints, summarize, useImportTargets, useOverlays, usePendingImport, waypointPoints } from "../lib/planImport";
import { defaultFrameFor, framesFor } from "../lib/missionCommands";
import { fromDisplay, toDisplay, unitOf, useUnits } from "../lib/units";
import { leaveLibraryMission } from "../lib/missionLibrary";
import { useApp } from "../lib/store";

type Action = "waypoints" | "overlay" | string;

const ICON = { point: MapPin, line: Spline, polygon: Hexagon } as const;

export function ImportPanel() {
  const pending = usePendingImport((s) => s.pending);
  if (!pending) return null;
  return <Panel key={pending.name + pending.features.length} name={pending.name} features={pending.features} />;
}

function Panel({ name, features }: { name: string; features: GeoFeature[] }) {
  const { t } = useTranslation();
  useUnits((u) => u.alt);
  const s = useApp();
  const targets = useImportTargets((x) => x.targets);
  const [on, setOn] = useState<boolean[]>(() => features.map(() => true));
  const [action, setAction] = useState<Action>("waypoints");
  const [alt, setAlt] = useState(s.settings.defaultWpAlt);
  const [frame, setFrame] = useState(() => defaultFrameFor(s.settings.defaultFrame, s.t?.firmware));
  const [tol, setTol] = useState(2);
  const [fileAlt, setFileAlt] = useState(false);
  const [replace, setReplace] = useState(false);

  const chosen = useMemo(() => features.filter((_, i) => on[i]), [features, on]);
  const n = summarize(features);
  const hasAlt = features.some((f) => f.points.some((p) => p.alt !== null && p.alt !== 0));
  const wpCount = useMemo(() => (action === "waypoints" ? waypointPoints(chosen, tol).length : 0), [action, chosen, tol]);
  const target = targets.find((x) => x.id === action);
  const targetShape = target ? chosen.find((f) => f.shape === target.accepts) : undefined;
  // Waypoints follow the outline, and a keep-out zone is closed all over.
  const used = action === "waypoints" ? chosen : target && targetShape && !target.holes ? [targetShape] : [];
  const holesLeft = used.some((f) => f.holes?.length);
  const close = () => usePendingImport.setState({ pending: null });

  // Waypoints from a polygon only make sense for an outline flight; show that it closes.
  const ok = action === "waypoints" ? wpCount > 0 : action === "overlay" ? chosen.length > 0 : !!targetShape;

  const apply = () => {
    if (action === "waypoints") {
      const wps = featuresToWaypoints(chosen, { alt, frame, tolerance: tol, fileAlt: fileAlt && hasAlt });
      const kept = s.mission[0];
      const home = kept && (kept.x !== 0 || kept.y !== 0) ? kept : null;
      const mission = appendWaypoints(replace ? [] : s.mission, wps, home);
      if (replace) leaveLibraryMission();
      s.set({ mission, missionDirty: true, selectedWp: null });
      s.toast("ok", t("planImport.addedWaypoints", { count: wps.length }));
    } else if (action === "overlay") {
      const kept = useOverlays.getState().add(name, chosen);
      s.toast(kept ? "ok" : "warn", t(kept ? "planImport.addedOverlay" : "planImport.addedOverlayBig", { name }));
    } else if (target && targetShape) {
      const ring = (pts: GeoFeature["points"]) => pts.map((p) => ({ lat: p.lat, lon: p.lon }));
      target.use(ring(targetShape.points), targetShape.holes?.map(ring));
    }
    close();
  };

  return (
    <div className="absolute start-[calc(var(--plan-tools-w,0px)+0.75rem)] top-3 z-700 w-[340px] max-h-[calc(100%-24px)] panel bg-panel shadow-2xl flex flex-col text-xs">
      <div className="flex items-center gap-2 px-3 h-9 border-b border-line shrink-0">
        <Layers size={14} className="text-primary" />
        <b className="text-sm truncate flex-1" title={name}>
          {t("planImport.title", { name })}
        </b>
        <button className="text-dim hover:text-fg" onClick={close} title={t("common.cancel")}>
          <X size={14} />
        </button>
      </div>
      <div className="px-3 py-1.5 text-dim shrink-0 flex items-center gap-3 num">
        {(["point", "line", "polygon"] as const).map((k) => {
          const Icon = ICON[k];
          return (
            <span key={k} className="flex items-center gap-1" title={t(`planImport.shape.${k}`)}>
              <Icon size={12} /> {n[k]}
            </span>
          );
        })}
      </div>
      <div className="overflow-auto min-h-0 max-h-[180px] border-y border-line">
        {features.map((f, i) => {
          const Icon = ICON[f.shape];
          return (
            <label key={i} className="flex items-center gap-2 px-3 py-[3px] hover:bg-raised/50 cursor-pointer">
              <input type="checkbox" checked={on[i]} onChange={() => setOn(on.map((v, j) => (j === i ? !v : v)))} />
              <Icon size={12} className="text-dim shrink-0" />
              <span className="truncate flex-1">{f.name}</span>
              <span className="num text-dim">{f.shape === "point" ? "" : f.points.length}</span>
            </label>
          );
        })}
      </div>
      <div className="flex items-center gap-2 px-3 py-1 text-dim shrink-0">
        <button className="hover:text-fg" onClick={() => setOn(features.map(() => true))}>
          {t("planImport.all")}
        </button>
        <button className="hover:text-fg" onClick={() => setOn(features.map(() => false))}>
          {t("planImport.none")}
        </button>
      </div>

      <div className="px-3 pt-1 pb-2 flex flex-col gap-1.5 shrink-0">
        <span className="text-dim">{t("planImport.useAs")}</span>
        <div className="flex flex-wrap gap-1">
          <Choice on={action === "waypoints"} onClick={() => setAction("waypoints")} icon={<Route size={12} />} label={t("planImport.asWaypoints")} />
          {targets.map((x) => (
            <Choice key={x.id} on={action === x.id} onClick={() => setAction(x.id)} icon={<Hexagon size={12} />} label={t(x.labelKey)} disabled={!chosen.some((f) => f.shape === x.accepts)} />
          ))}
          <Choice on={action === "overlay"} onClick={() => setAction("overlay")} icon={<Layers size={12} />} label={t("planImport.asOverlay")} />
        </div>

        {action === "waypoints" && (
          <div className="grid grid-cols-[auto_1fr] gap-x-2 gap-y-1 items-center mt-1">
            <span className="text-dim">{t("plan.alt")}</span>
            <span className="flex items-center gap-1">
              <input className="input h-6 w-16 px-1 num text-end" type="number" value={+toDisplay("alt", alt).toFixed(1)} onChange={(e) => isFinite(+e.target.value) && setAlt(fromDisplay("alt", +e.target.value))} disabled={fileAlt && hasAlt} />
              {unitOf("alt")}
              <select className="input h-6 px-1" value={frame} onChange={(e) => setFrame(Number(e.target.value))}>
                {framesFor(s.t?.firmware).map((f) => (
                  <option key={f.id} value={f.id}>
                    {t(f.key)}
                  </option>
                ))}
              </select>
            </span>
            {hasAlt && (
              <>
                <span />
                <label className="flex items-center gap-1.5">
                  <input type="checkbox" checked={fileAlt} onChange={(e) => setFileAlt(e.target.checked)} />
                  {t("planImport.fileAlt")}
                </label>
              </>
            )}
            <span className="text-dim" title={t("planImport.simplifyHint")}>
              {t("planImport.simplify")}
            </span>
            <span className="flex items-center gap-1">
              <input className="input h-6 w-16 px-1 num text-end" type="number" min={0} value={tol} onChange={(e) => setTol(Math.max(0, +e.target.value || 0))} />m
              <span className="text-dim ms-1">{t("planImport.wpCount", { count: wpCount })}</span>
            </span>
            <span />
            <label className="flex items-center gap-1.5">
              <input type="checkbox" checked={replace} onChange={(e) => setReplace(e.target.checked)} />
              {t("planImport.replace")}
            </label>
          </div>
        )}
        {holesLeft && <p className="text-warn">{t("planImport.holesLeft")}</p>}
        {target && !targetShape && <p className="text-warn">{t(`planImport.need.${target.accepts}`)}</p>}
        {target && targetShape && chosen.filter((f) => f.shape === target.accepts).length > 1 && <p className="text-dim">{t("planImport.firstOnly", { name: targetShape.name })}</p>}
      </div>
      <div className="flex justify-end gap-2 px-3 py-2 border-t border-line shrink-0">
        <button className="btn h-7 px-3" onClick={close}>
          {t("common.cancel")}
        </button>
        <button className="btn btn-primary h-7 px-3" disabled={!ok} onClick={apply}>
          {t("planImport.import")}
        </button>
      </div>
    </div>
  );
}

function Choice({ on, onClick, icon, label, disabled }: { on: boolean; onClick: () => void; icon: React.ReactNode; label: string; disabled?: boolean }) {
  return (
    <button className={`btn h-6 px-2 ${on ? "border-primary text-primary bg-primary/10" : ""}`} onClick={onClick} disabled={disabled}>
      {icon}
      {label}
    </button>
  );
}
