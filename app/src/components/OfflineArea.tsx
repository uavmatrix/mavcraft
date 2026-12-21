// The floating panel shown while an offline area is drawn on the map: name,
// zoom range, size estimate, and download. Drag the corners or the middle
// handle on the map to change the area.
import { useState } from "react";
import { useTranslation } from "react-i18next";
import type L from "leaflet";
import { Download, Frame, X } from "lucide-react";
import { run } from "../lib/actions";
import {
  ELEVATION_SET_LAYER,
  MAX_SET_TILES,
  countTiles,
  estimateBytes,
  fmtBytes,
  providerById,
  resolveMap,
  setLayer,
  type SetLayer,
} from "../lib/maps";
import { TERRAIN_ONLY, importedSets, refreshOffline, tiles, useOffline } from "../lib/offline";
import { useApp } from "../lib/store";
import { locale } from "../lib/locale";

const ZOOMS = Array.from({ length: 21 }, (_, i) => i);

export function OfflineAreaPanel({ zoom, viewBounds }: { zoom: number; viewBounds: () => L.LatLngBounds | null }) {
  const { t } = useTranslation();
  const draft = useOffline((s) => s.draft)!;
  const sets = useOffline((s) => s.sets);
  const settings = useApp((s) => s.settings);
  const [busy, setBusy] = useState(false);
  const editing = draft.id !== undefined ? sets.find((x) => x.id === draft.id) : undefined;
  const imported = editing?.provider === "imported";
  const m = resolveMap(settings, importedSets(sets));
  const pid = editing?.provider ?? m.provider?.id ?? "";
  const providerName = pid === "custom" ? t("map.customProvider") : pid === "imported" ? t("map.offline.imported") : pid === TERRAIN_ONLY ? t("map.offline.terrainOnly") : (providerById(pid)?.name ?? pid);

  // A new set takes the layers on screen; an existing one keeps its own.
  let layers: SetLayer[] = editing?.layers ?? [];
  if (!editing && m.base) {
    layers = [setLayer(m.base), ...(m.overlay ? [setLayer(m.overlay)] : [])];
    if (draft.elevation) layers.push(ELEVATION_SET_LAYER);
  }
  const notAllowed = !editing && (!m.offline || !!m.problem || !m.base || settings.mapProvider.startsWith("imported:"));
  // The map may not be kept offline, but the elevation may: offer that alone.
  const terrainOnly = notAllowed && draft.elevation;
  if (terrainOnly) layers = [ELEVATION_SET_LAYER];
  const n = countTiles(draft.bounds, draft.minZoom, draft.maxZoom, layers);
  const bytes = estimateBytes(draft.bounds, draft.minZoom, draft.maxZoom, layers);
  const tooBig = !imported && n > MAX_SET_TILES;
  const patch = (p: Partial<typeof draft>) => useOffline.getState().set({ draft: { ...draft, ...p } });
  const close = () => useOffline.getState().set({ draft: null });

  const save = async () => {
    setBusy(true);
    const spec = {
      name: draft.name.trim() || t("map.offline.untitled"),
      provider: editing?.provider ?? (terrainOnly ? TERRAIN_ONLY : settings.mapProvider),
      map_type: editing?.map_type ?? (terrainOnly ? "elevation" : m.type),
      layers,
      bounds: draft.bounds,
      min_zoom: Math.min(draft.minZoom, draft.maxZoom),
      max_zoom: Math.max(draft.minZoom, draft.maxZoom),
    };
    const ok = await run(editing ? tiles.update(editing.id, spec, !imported).then(() => editing.id) : tiles.create(spec));
    setBusy(false);
    if (ok !== undefined) {
      close();
      void refreshOffline();
    }
  };

  return (
    <div className="absolute start-1/2 -translate-x-1/2 top-3 z-600 w-[330px] panel shadow-2xl p-2.5 flex flex-col gap-2 text-sm">
      <div className="flex items-center gap-2">
        <b className="flex-1">{editing ? t("map.offline.editArea") : t("map.offline.newArea")}</b>
        <span className="text-[10.5px] text-dim">{providerName}</span>
        <button className="btn btn-ghost h-6 w-6 p-0" title={t("common.close")} onClick={close}>
          <X size={13} />
        </button>
      </div>
      <input className="input w-full" value={draft.name} placeholder={t("map.offline.name")} onChange={(e) => patch({ name: e.target.value })} />
      {!imported && (
        <div className="flex items-center gap-1.5">
          <span className="text-xs text-muted flex-1">{t("map.offline.zooms")}</span>
          <select className="input h-6 w-16 num text-xs" value={draft.minZoom} onChange={(e) => patch({ minZoom: Number(e.target.value) })}>
            {ZOOMS.map((z) => (
              <option key={z}>{z}</option>
            ))}
          </select>
          <span className="text-dim">–</span>
          <select className="input h-6 w-16 num text-xs" value={draft.maxZoom} onChange={(e) => patch({ maxZoom: Number(e.target.value) })}>
            {ZOOMS.map((z) => (
              <option key={z}>{z}</option>
            ))}
          </select>
          <span className="text-[10.5px] text-dim num w-[54px] text-end">{t("map.offline.nowZoom", { z: Math.round(zoom) })}</span>
        </div>
      )}
      {!editing && (
        <label className="flex items-center gap-2 text-xs text-muted">
          <input type="checkbox" checked={draft.elevation} onChange={(e) => patch({ elevation: e.target.checked })} />
          {t("map.offline.withElevation")}
        </label>
      )}
      <div className="flex items-center gap-2 text-xs">
        <span className="num">
          {t("map.offline.tiles", { count: n })} · ≈ {fmtBytes(bytes)}
        </span>
        <span className="flex-1" />
        {!imported && (
          <button
            className="btn h-6 text-xs"
            onClick={() => {
              const b = viewBounds();
              if (b) patch({ bounds: { north: b.getNorth(), south: b.getSouth(), east: b.getEast(), west: b.getWest() }, viewRev: (draft.viewRev ?? 0) + 1 });
            }}
          >
            <Frame size={12} />
            {t("map.offline.useView")}
          </button>
        )}
      </div>
      {notAllowed && <p className="text-[11px] text-warn">{t(m.problem ?? "map.offline.notAllowed")}</p>}
      {terrainOnly && <p className="text-[11px] text-muted">{t("map.offline.terrainOnlyHelp")}</p>}
      {tooBig && <p className="text-[11px] text-warn">{t("map.offline.tooBig", { max: MAX_SET_TILES.toLocaleString(locale()) })}</p>}
      {!editing && !notAllowed && settings.mapProvider === "custom" && <p className="text-[10.5px] text-dim">{t("map.notes.custom")}</p>}
      <p className="text-[10.5px] text-dim">{t("map.offline.dragHint")}</p>
      <div className="flex gap-2">
        <button className="btn flex-1" onClick={close}>
          {t("common.cancel")}
        </button>
        <button className="btn btn-primary flex-1" disabled={busy || (notAllowed && !terrainOnly) || tooBig || n === 0} onClick={() => void save()}>
          <Download size={13} />
          {editing ? t("map.offline.saveArea") : terrainOnly ? t("map.offline.downloadTerrain") : t("map.offline.download")}
        </button>
      </div>
    </div>
  );
}
