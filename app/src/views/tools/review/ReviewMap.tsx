// The flight path on the map, in step with the graph: the visible time range
// is bright, the rest faint, and a dot follows the cursor. Click near the path
// to put the cursor (and the graph) there. Geotagging adds the photos as dots.
import L from "leaflet";
import { guardCanvas } from "../../../lib/canvasGuard";
import { useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { Route } from "lucide-react";
import { inTauri } from "../../../lib/core";
import { resolveMap, type ResolvedLayer } from "../../../lib/maps";
import { importedSets, tileBase, useOffline } from "../../../lib/offline";
import { cursorHome, nearestOnTrack, pushZoom, trackAt, useReview, type Matched } from "../../../lib/review";
import { useApp } from "../../../lib/store";
import { onPage } from "./picture";

// A redraw that reaches a canvas renderer after its map was removed must not throw (lib/canvasGuard.ts).
guardCanvas(L.Canvas.prototype);

function tileLayer(l: ResolvedLayer, opts: L.TileLayerOptions): L.TileLayer {
  const url = inTauri ? `${tileBase}${l.key}/{z}/{x}/{y}` : l.url.replace("{zoom}", "{z}");
  const big = l.tileSize === 512;
  return L.tileLayer(url, {
    maxZoom: 20,
    tileSize: l.tileSize,
    zoomOffset: big ? -1 : 0,
    maxNativeZoom: l.maxNativeZoom,
    minNativeZoom: Math.max(l.minNativeZoom, big ? 1 : 0),
    crossOrigin: true,
    ...opts,
  });
}

export function ReviewMap({ photos, selected, onPhoto }: { photos?: Matched[]; selected?: string | null; onPhoto?: (p: Matched) => void }) {
  const { t } = useTranslation();
  const el = useRef<HTMLDivElement>(null);
  /** The operator moved or zoomed the map: leave it there when the panel changes size. */
  const moved = useRef(false);
  const map = useRef<L.Map | null>(null);
  const layers = useRef<{ all: L.Polyline; vis: L.Polyline; dot: L.CircleMarker; photos: L.LayerGroup } | null>(null);
  const track = useReview((s) => s.track);
  const view = useReview((s) => s.view);
  const cursor = useReview((s) => s.cursor);
  const mapKey = useApp((s) => {
    const m = s.settings;
    return JSON.stringify([m.mapProvider, m.mapType, m.mapDark, m.mapTokens, m.mapboxAccount, m.mapboxStyle, m.customTileUrl, m.customTileAttribution]);
  });
  const importedKey = useOffline((s) => JSON.stringify(importedSets(s.sets)));

  const fitPath = () => {
    const b = layers.current?.all.getBounds();
    if (map.current && b?.isValid()) map.current.fitBounds(b, { padding: [24, 24], animate: false });
  };

  useEffect(() => {
    const m = L.map(el.current!, { zoomControl: false, attributionControl: true, preferCanvas: true }).setView([59.91, 10.75], 3);
    map.current = m;
    onPage.map = m;
    const all = L.polyline([], { color: "#f97316", weight: 2, opacity: 0.3, interactive: false }).addTo(m);
    const vis = L.polyline([], { color: "#f97316", weight: 3, opacity: 0.95, interactive: false }).addTo(m);
    const dot = L.circleMarker([0, 0], { radius: 6, color: "#fff", weight: 2, fillColor: "#f97316", fillOpacity: 1, interactive: false });
    const ph = L.layerGroup().addTo(m);
    layers.current = { all, vis, dot, photos: ph };
    m.on("click", (e: L.LeafletMouseEvent) => {
      const tr = useReview.getState().track;
      if (!tr) return;
      const t = nearestOnTrack(tr, e.latlng.lat, e.latlng.lng);
      if (t === null) return;
      const st = useReview.getState();
      const [a, b] = st.view;
      const span = b - a;
      const dur = st.info?.duration_s ?? b;
      const view: [number, number] = t < a || t > b ? [Math.max(0, Math.min(dur - span, t - span / 2)), 0] : [a, b];
      if (view[1] === 0) view[1] = view[0] + span;
      if (view[0] !== a) pushZoom();
      st.set({ cursor: t, pin: t, view });
    });
    // Hovering near the path moves the shared cursor, so the graph follows the map.
    m.on("mousemove", (e: L.LeafletMouseEvent) => {
      const tr = useReview.getState().track;
      if (!tr) return;
      const t = nearestOnTrack(tr, e.latlng.lat, e.latlng.lng);
      const p = t === null ? null : trackAt(tr, t);
      if (t === null || !p) return;
      if (m.latLngToContainerPoint(L.latLng(p[0], p[1])).distanceTo(e.containerPoint) <= 24) useReview.getState().set({ cursor: t });
    });
    m.on("mouseout", cursorHome);
    m.on("dragstart", () => (moved.current = true));
    const box = el.current!;
    const wheel = () => (moved.current = true);
    box.addEventListener("wheel", wheel, { passive: true });
    box.addEventListener("dblclick", wheel);
    const ro = new ResizeObserver(() => {
      m.invalidateSize();
      if (!moved.current) fitPath();
    });
    ro.observe(box);
    return () => {
      ro.disconnect();
      box.removeEventListener("wheel", wheel);
      box.removeEventListener("dblclick", wheel);
      if (onPage.map === m) onPage.map = null;
      m.remove();
      map.current = null;
    };
  }, []);

  useEffect(() => {
    const m = map.current!;
    const r = resolveMap(useApp.getState().settings, JSON.parse(importedKey));
    m.getContainer().classList.toggle("mvx-map-dark", useApp.getState().settings.mapDark);
    if (!r.base || r.problem) return;
    const layer = tileLayer(r.base, { attribution: r.attribution, zIndex: 1, className: r.filterDark ? "mvx-dark-tiles" : "", keepBuffer: 4 });
    const overlay = r.overlay ? tileLayer(r.overlay, { zIndex: 2 }) : null;
    layer.addTo(m);
    overlay?.addTo(m);
    return () => {
      layer.remove();
      overlay?.remove();
    };
  }, [mapKey, importedKey]);

  // The whole path; fit the map to it when a log opens.
  useEffect(() => {
    const l = layers.current!;
    const pts: L.LatLngExpression[] = track ? track.t.map((_, i) => [track.lat[i], track.lon[i]]) : [];
    l.all.setLatLngs(pts);
    moved.current = false;
    if (pts.length > 1) fitPath();
  }, [track]);

  // The visible part, brighter.
  useEffect(() => {
    const l = layers.current!;
    if (!track) {
      l.vis.setLatLngs([]);
      return;
    }
    const pts: L.LatLngExpression[] = [];
    for (let i = 0; i < track.t.length; i++) if (track.t[i] >= view[0] && track.t[i] <= view[1]) pts.push([track.lat[i], track.lon[i]]);
    l.vis.setLatLngs(pts);
  }, [track, view]);

  useEffect(() => {
    const l = layers.current!;
    const p = track && cursor !== null ? trackAt(track, cursor) : null;
    if (!p) {
      l.dot.remove();
      return;
    }
    l.dot.setLatLng(p);
    if (!map.current!.hasLayer(l.dot)) l.dot.addTo(map.current!);
  }, [track, cursor]);

  useEffect(() => {
    const l = layers.current!;
    l.photos.clearLayers();
    for (const p of photos ?? []) {
      if (p.status !== "ok") continue;
      const sel = p.path === selected;
      const mk = L.circleMarker([p.lat, p.lon], {
        radius: sel ? 7 : 4.5,
        color: sel ? "#fff" : "#0b0b0b",
        weight: sel ? 2 : 1,
        fillColor: "#38bdf8",
        fillOpacity: 0.95,
      }).bindTooltip(p.name, { direction: "top", offset: [0, -4] });
      if (onPhoto) mk.on("click", (e) => {
        L.DomEvent.stopPropagation(e);
        onPhoto(p);
      });
      mk.addTo(l.photos);
    }
    if (!track?.t.length && photos?.some((p) => p.status === "ok")) {
      const b = L.latLngBounds(photos.filter((p) => p.status === "ok").map((p) => [p.lat, p.lon] as [number, number]));
      map.current!.fitBounds(b, { padding: [24, 24], animate: false });
    }
  }, [photos, selected, onPhoto, track]);

  return (
    // isolate: Leaflet's high z-indexes stay under the page's menus and dividers.
    <div className="absolute inset-0 isolate">
      <div ref={el} className="absolute inset-0 bg-raised" />
      {!!track?.t.length && (
        <button
          className="absolute top-2 end-2 z-[1000] btn h-6 w-6 px-0 bg-panel/90"
          title={t("review.map.fit")}
          aria-label={t("review.map.fit")}
          onClick={() => {
            moved.current = false;
            fitPath();
          }}
        >
          <Route size={12} />
        </button>
      )}
    </div>
  );
}
