// The Map drawer: provider and type, dark map, elevation, offline tile sets,
// API tokens, a custom tile server and the tile cache limits.
import { PlannerSection } from "./settings/PlannerSection";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { ResetSection } from "./ResetSection";
import { Download, FileDown, FileUp, Locate, Pencil, Plus, Trash2, X } from "lucide-react";
import { run } from "../lib/actions";
import { inTauri } from "../lib/core";
import { ELEVATION_PROVIDERS, PROVIDERS, TOKENS, fmtBytes, providerById, providerTypes, resolveMap, type MapType } from "../lib/maps";
import { TERRAIN_ONLY, clearMapForDrawing, importedSets, refreshOffline, startDraft, tiles, useOffline, type TileSet } from "../lib/offline";
import { live, useApp } from "../lib/store";
import { TELE_FIELDS } from "../lib/teleStrip";
import { Row } from "./ParamControls";
import { Fold } from "./Fold";
import { HeadingLinesSection, OnOff } from "./HeadingLegend";
import { VehicleLabelSection } from "./VehicleLabelSettings";
import { CursorInfoSettings } from "./CursorInfo";
import { AdsbSettings } from "./Drawers";
import { AirspaceSection } from "./AirspaceSection";
import { WeatherSection } from "./WeatherSection";
import { PluginLayersSection } from "./PluginLayersSection";
import { Map3DSection } from "./settings/Map3DSection";
import { SynthSection } from "./settings/SynthSection";
import { locale } from "../lib/locale";

/** A text field that saves on Enter or when it loses focus, so typing a token
 *  doesn't reload the map on every key. */
function TextSetting({ value, onSave, placeholder, secret, className = "w-44" }: { value: string; onSave: (v: string) => void; placeholder?: string; secret?: boolean; className?: string }) {
  const [v, setV] = useState(value);
  useEffect(() => setV(value), [value]);
  const commit = () => v !== value && onSave(v.trim());
  return (
    <input
      className={`input num text-xs ${className}`}
      type={secret ? "password" : "text"}
      spellCheck={false}
      autoComplete="off"
      value={v}
      placeholder={placeholder}
      onChange={(e) => setV(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => e.key === "Enter" && commit()}
    />
  );
}

function NumberSetting({ value, onSave, min, max }: { value: number; onSave: (v: number) => void; min: number; max: number }) {
  const [v, setV] = useState(String(value));
  useEffect(() => setV(String(value)), [value]);
  const commit = () => {
    // An emptied box keeps the size: Number("") is 0, which became the minimum.
    const n = v.trim() === "" ? NaN : Math.round(Number(v));
    if (!isFinite(n)) return setV(String(value));
    const c = Math.min(max, Math.max(min, n));
    setV(String(c));
    if (c !== value) onSave(c);
  };
  return (
    <input
      className="input w-20 num text-end"
      inputMode="numeric"
      value={v}
      onChange={(e) => setV(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => e.key === "Enter" && commit()}
    />
  );
}

export function MapDrawer() {
  const { t } = useTranslation();
  const s = useApp((x) => x.settings);
  const setSettings = useApp((x) => x.setSettings);
  const sets = useOffline((x) => x.sets);
  const imported = importedSets(sets);
  const m = resolveMap(s, imported);
  const p = providerById(s.mapProvider);
  const types: MapType[] = p ? providerTypes(p, s) : ["custom"];
  const note = m.problem ?? p?.note;
  useEffect(() => {
    void refreshOffline().catch(() => {});
  }, []);
  // Short summaries for the collapsed section headers.
  const providerName = s.mapProvider === "custom" ? t("map.customProvider") : (p?.name ?? imported.find((i) => `imported:${i.id}` === s.mapProvider)?.name ?? s.mapProvider);
  const baseSummary = [providerName, p && types.length > 1 ? t(`map.types.${m.type}`) : null, s.mapDark ? t("map.summary.dark") : null].filter(Boolean).join(" · ");
  const tokensSet = TOKENS.filter((k) => s.mapTokens[k]?.trim()).length;
  const customHost = (() => {
    try {
      return s.customTileUrl ? new URL(s.customTileUrl.replace(/\{[^}]*\}/g, "0")).host : "";
    } catch {
      return s.customTileUrl;
    }
  })();

  return (
    <div>
      <Fold id="base" defaultOpen title={t("map.base")} summary={baseSummary}>
      <Row label={t("map.provider")}>
        <select className="input w-44 text-xs" value={s.mapProvider} onChange={(e) => setSettings({ mapProvider: e.target.value })}>
          {PROVIDERS.map((x) => (
            <option key={x.id} value={x.id}>
              {x.id === "custom" ? t("map.customProvider") : x.name}
            </option>
          ))}
          {imported.length > 0 && (
            <optgroup label={t("map.offline.imported")}>
              {imported.map((i) => (
                <option key={i.id} value={`imported:${i.id}`}>
                  {i.name}
                </option>
              ))}
            </optgroup>
          )}
        </select>
      </Row>
      {p && types.length > 0 && (
        <Row label={t("map.type")} help={note ? t(note) : undefined}>
          <div className="seg">
            {types.map((x) => (
              <button key={x} data-on={m.type === x} onClick={() => setSettings({ mapType: x })}>
                {t(`map.types.${x}`)}
              </button>
            ))}
          </div>
        </Row>
      )}
      <Row label={t("map.dark")} help={t(m.filterDark ? "map.darkFilter" : "map.darkHelp")}>
        <div className="seg">
          {[false, true].map((on) => (
            <button key={String(on)} data-on={s.mapDark === on} onClick={() => setSettings({ mapDark: on })}>
              {t(on ? "common.on" : "common.off")}
            </button>
          ))}
        </div>
      </Row>
      <Row label={t("map.elevation")} help={t(`map.elevationHelp.${s.elevationProvider}`)}>
        <select className="input w-44 text-xs" value={s.elevationProvider} onChange={(e) => setSettings({ elevationProvider: e.target.value as typeof s.elevationProvider })}>
          {ELEVATION_PROVIDERS.map((x) => (
            <option key={x} value={x}>
              {t(`map.elevationProviders.${x}`)}
            </option>
          ))}
        </select>
      </Row>

      <Row label={t("map.terrainServe")} help={t("map.terrainServeHelp")}>
        <div className="seg">
          {[false, true].map((on) => (
            <button key={String(on)} data-on={s.terrainServe === on} onClick={() => setSettings({ terrainServe: on })}>
              {t(on ? "common.on" : "common.off")}
            </button>
          ))}
        </div>
      </Row>
      <ResetSection app={["mapProvider", "mapType", "mapDark", "elevationProvider", "terrainServe"]} />
      </Fold>

      <Map3DSection />

      <SynthSection />

      <OfflineSection />

      <AirspaceSection />
      <WeatherSection />
      <PluginLayersSection />

      <Fold id="tokens" title={t("map.tokens")} summary={tokensSet ? t("map.summary.keys", { count: tokensSet }) : t("map.summary.notSet")}>
      <p className="px-3 -mt-0.5 pb-1 text-[10.5px] text-dim">{t("map.tokensHelp")}</p>
      {TOKENS.map((k) => (
        <Row key={k} label={t(`map.tokenNames.${k}`)}>
          <TextSetting secret value={s.mapTokens[k]} onSave={(v) => setSettings({ mapTokens: { ...s.mapTokens, [k]: v } })} />
        </Row>
      ))}
      </Fold>

      <Fold id="mapbox" title={t("map.mapboxStyle")} summary={s.mapboxAccount && s.mapboxStyle ? `${s.mapboxAccount}/${s.mapboxStyle}` : t("map.summary.notSet")}>
      <Row label={t("map.mapboxAccount")}>
        <TextSetting value={s.mapboxAccount} placeholder="username" onSave={(v) => setSettings({ mapboxAccount: v })} />
      </Row>
      <Row label={t("map.mapboxStyleId")} help={t("map.mapboxHelp")}>
        <TextSetting value={s.mapboxStyle} placeholder="style id" onSave={(v) => setSettings({ mapboxStyle: v })} />
      </Row>
      </Fold>

      <Fold id="custom" title={t("map.custom")} summary={customHost || t("map.summary.notSet")}>
      <div className="px-3 flex flex-col gap-1.5 pb-1">
        <TextSetting className="w-full" value={s.customTileUrl} placeholder="https://tiles.example.com/{z}/{x}/{y}.png" onSave={(v) => setSettings({ customTileUrl: v })} />
        <TextSetting className="w-full" value={s.customTileAttribution} placeholder={t("map.customAttribution")} onSave={(v) => setSettings({ customTileAttribution: v })} />
        <p className="text-[10.5px] text-dim">{t("map.customHelp")}</p>
        <button className="btn w-full" disabled={!/\{(z|zoom)\}/.test(s.customTileUrl)} onClick={() => setSettings({ mapProvider: "custom", mapType: "custom" })}>
          {t("map.useCustom")}
        </button>
      </div>
      </Fold>

      <Fold id="cache" title={t("map.cache")} summary={t("map.summary.cache", { disk: s.tileCacheDiskMb, mem: s.tileCacheMemMb })}>
      <Row label={t("map.cacheDisk")}>
        <NumberSetting value={s.tileCacheDiskMb} min={64} max={65536} onSave={(v) => setSettings({ tileCacheDiskMb: v })} />
        <span className="text-xs text-dim">MB</span>
      </Row>
      <Row label={t("map.cacheMem")} help={t("map.cacheHelp")}>
        <NumberSetting value={s.tileCacheMemMb} min={16} max={4096} onSave={(v) => setSettings({ tileCacheMemMb: v })} />
        <span className="text-xs text-dim">MB</span>
      </Row>
      </Fold>

      <Fold id="teleStrip" title={t("map.teleStrip")} summary={s.teleStrip ? `${t(`tele.size_${s.teleSize}`)} · ${t("map.summary.values", { count: s.teleFields.length })}` : t("common.off")}>
      <Row label={t("map.teleStripShow")} help={t("map.teleStripHelp")}>
        <OnOff on={s.teleStrip} set={(v) => setSettings({ teleStrip: v })} />
      </Row>
      <Row label={t("tele.size")}>
        <div className="seg">
          {(["small", "normal", "large"] as const).map((k) => (
            <button key={k} data-on={s.teleSize === k} disabled={!s.teleStrip} onClick={() => setSettings({ teleSize: k })}>
              {t(`tele.size_${k}`)}
            </button>
          ))}
        </div>
      </Row>
      {TELE_FIELDS.map((f) => (
        <Row key={f.key} label={t(f.label)}>
          <input
            type="checkbox"
            className="accent-primary"
            checked={s.teleFields.includes(f.key)}
            disabled={!s.teleStrip}
            onChange={(e) => setSettings({ teleFields: TELE_FIELDS.filter((x) => (x.key === f.key ? e.target.checked : s.teleFields.includes(x.key))).map((x) => x.key) })}
          />
        </Row>
      ))}
      <ResetSection app={["teleStrip", "teleSize", "teleFields"]} />
      </Fold>

      <HeadingLinesSection />
      <VehicleLabelSection />
      <AdsbSettings />
      <PlannerSection />
      <CursorInfoSettings />
    </div>
  );
}

function OfflineSection() {
  const { t } = useTranslation();
  const sets = useOffline((x) => x.sets);
  const stats = useOffline((x) => x.stats);
  const shade = useApp((x) => x.settings.mapShadeUncached);
  const [picking, setPicking] = useState<Set<number> | null>(null);
  const addArea = () => {
    startDraft(t("map.offline.defaultName", { n: sets.length + 1 }));
  };
  const doExport = async (ids: number[]) => {
    const path = await run(tiles.exportSets(ids));
    if (path) useApp.getState().toast("ok", t("map.offline.exported", { path }));
    setPicking(null);
  };
  const doImport = async () => {
    const ids = await run(tiles.importFile());
    if (ids?.length) {
      useApp.getState().toast("ok", t("map.offline.importedN", { count: ids.length }));
      void refreshOffline();
    }
  };
  return (
    <Fold id="offline" title={t("map.offline.title")} summary={[t("map.summary.areas", { count: sets.length }), stats?.bytes ? fmtBytes(stats.bytes) : null].filter(Boolean).join(" · ")}>
      <p className="px-3 -mt-0.5 pb-1 text-[10.5px] text-dim">{t("map.offline.help")}</p>
      <Row label={t("map.offline.cache")}>
        <span className="text-xs text-muted num">{stats ? `${fmtBytes(stats.bytes)} · ${t("map.offline.tiles", { count: stats.tiles })}` : "—"}</span>
        <button
          className="btn h-6 text-xs"
          disabled={!stats?.tiles}
          onClick={() => void run(tiles.clearCache(), "map.offline.cleared").then(() => refreshOffline())}
        >
          {t("map.offline.clear")}
        </button>
      </Row>
      <Row label={t("map.offline.shade")} help={t("map.offline.shadeHelp")}>
        <div className="seg">
          {(["offline", "always", "never"] as const).map((v) => (
            <button key={v} data-on={shade === v} onClick={() => useApp.getState().setSettings({ mapShadeUncached: v })}>
              {t(`map.offline.shadeWhen.${v}`)}
            </button>
          ))}
        </div>
      </Row>
      {sets.map((x) => (
        <SetRow key={x.id} set={x} picking={picking} setPicking={setPicking} />
      ))}
      {picking ? (
        <div className="flex gap-2 px-3 py-2">
          <button className="btn flex-1" onClick={() => setPicking(null)}>
            {t("common.cancel")}
          </button>
          <button className="btn btn-primary flex-1" disabled={picking.size === 0} onClick={() => void doExport([...picking])}>
            <FileDown size={13} />
            {t("map.offline.exportN", { count: picking.size })}
          </button>
        </div>
      ) : (
        <div className="flex flex-wrap gap-1.5 px-3 py-2">
          <button className="btn btn-primary flex-1 whitespace-nowrap" disabled={!inTauri} onClick={addArea}>
            <Plus size={13} />
            {t("map.offline.add")}
          </button>
          <button className="btn" disabled={!inTauri} onClick={() => void doImport()} title={t("map.offline.importHelp")}>
            <FileUp size={13} />
            {t("map.offline.import")}
          </button>
          <button
            className="btn"
            disabled={sets.length === 0}
            onClick={() => (sets.length === 1 ? void doExport([sets[0].id]) : setPicking(new Set(sets.map((x) => x.id))))}
          >
            <FileDown size={13} />
            {t("map.offline.export")}
          </button>
        </div>
      )}
    </Fold>
  );
}

function SetRow({ set, picking, setPicking }: { set: TileSet; picking: Set<number> | null; setPicking: (s: Set<number>) => void }) {
  const { t } = useTranslation();
  const progress = useOffline((x) => x.progress[set.id]);
  const [confirm, setConfirm] = useState(false);
  const running = set.downloading || (progress && !progress.finished);
  const imported = set.provider === "imported";
  const complete = imported || set.complete;
  // While downloading, count what is done so far.
  const have = running && progress ? Math.max(set.tiles, progress.done) : set.tiles;
  const pct = running && progress ? Math.floor(((progress.done + progress.failed) / Math.max(1, progress.total)) * 100) : null;
  const provider = imported ? t("map.offline.imported") : set.provider === TERRAIN_ONLY ? t("map.offline.terrainOnly") : (providerById(set.provider)?.name ?? set.provider);
  const off = useOffline.getState();
  return (
    <div className="px-3 py-1.5 border-b border-line/60">
      <div className="flex items-center gap-2">
        {picking ? (
          <input
            type="checkbox"
            checked={picking.has(set.id)}
            onChange={(e) => {
              const n = new Set(picking);
              if (e.target.checked) n.add(set.id);
              else n.delete(set.id);
              setPicking(n);
            }}
          />
        ) : (
          <i className={`w-2 h-2 rounded-full shrink-0 ${running ? "bg-primary animate-pulse" : complete ? "bg-ok" : "bg-warn"}`} title={t(running ? "map.offline.downloading" : complete ? "map.offline.complete" : "map.offline.incomplete")} />
        )}
        <div className="flex-1 min-w-0">
          <div className="truncate">{set.name}</div>
          <div className="text-[10.5px] text-dim num truncate" title={provider}>
            z{set.min_zoom}–{set.max_zoom} · {fmtBytes(running && progress ? Math.max(set.bytes, progress.bytes) : set.bytes)} ·{" "}
            {complete ? t("map.offline.tiles", { count: have }) : t("map.offline.tilesOf", { n: have.toLocaleString(locale()), total: set.planned.toLocaleString(locale()) })}
          </div>
        </div>
        {!picking && (
          <div className="flex items-center">
            <button className="btn btn-ghost h-6 w-6 p-0" title={t("map.offline.show")} onClick={() => (live.fitTo = [[set.bounds.south, set.bounds.west], [set.bounds.north, set.bounds.east]])}>
              <Locate size={13} />
            </button>
            {!running && (
              <button
                className="btn btn-ghost h-6 w-6 p-0"
                title={t("map.offline.edit")}
                onClick={() => {
                  clearMapForDrawing();
                  off.set({ draft: { id: set.id, name: set.name, bounds: set.bounds, minZoom: set.min_zoom, maxZoom: set.max_zoom, elevation: false } });
                }}
              >
                <Pencil size={12} />
              </button>
            )}
            {running ? (
              <button className="btn btn-ghost h-6 w-6 p-0" title={t("map.offline.stop")} onClick={() => void tiles.cancel(set.id)}>
                <X size={13} />
              </button>
            ) : (
              !complete && (
                <button className="btn btn-ghost h-6 w-6 p-0 text-primary" title={t("map.offline.resume")} onClick={() => void run(tiles.download(set.id)).then(() => refreshOffline())}>
                  <Download size={13} />
                </button>
              )
            )}
            {confirm ? (
              <button
                className="btn btn-danger h-6 text-xs px-1.5"
                onClick={() => {
                  setConfirm(false);
                  void run(tiles.remove(set.id), "map.offline.deleted").then(() => refreshOffline());
                }}
                onMouseLeave={() => setConfirm(false)}
              >
                {t("common.delete")}?
              </button>
            ) : (
              <button className="btn btn-ghost h-6 w-6 p-0 hover:text-bad" title={t("common.delete")} onClick={() => setConfirm(true)}>
                <Trash2 size={12} />
              </button>
            )}
          </div>
        )}
      </div>
      {pct !== null && (
        <div className="mt-1 flex items-center gap-2">
          <div className="flex-1 h-1 rounded-sm bg-raised overflow-hidden">
            <div className="h-full bg-primary transition-[width]" style={{ width: `${pct}%` }} />
          </div>
          <span className="text-[10px] text-dim num">
            {pct}%{progress && progress.failed > 0 ? ` · ${t("map.offline.failed", { count: progress.failed })}` : ""}
          </span>
        </div>
      )}
    </div>
  );
}
