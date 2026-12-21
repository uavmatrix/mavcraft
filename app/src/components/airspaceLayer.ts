// Airspace outlines and airports on the Fly and Plan maps. Airspace is drawn
// on its own canvas under the mission and never takes clicks; resting the
// cursor over the map lists the airspace under it. Airports are small
// markers with their code when zoomed in, and an optional ring around each.
// The layer queries the core for the view after each pan or zoom and redraws
// only shapes that came or went.
import L from "leaflet";
import i18n from "../i18n";
import { AIRPORT_COLOR, COLORS, airportRankFor, airspaceTitle, contains, limitsText, sameAirspace, shown, useAirspaceCheck, useAirspacePrefs, type Airport, type Airspace } from "../lib/airspace";
import { ensureAirports, queryAirports, queryAirspace, useAirspaceData, type Bbox } from "../lib/airspaceData";
import { fmtUnit } from "../lib/units";

const PANE = "mvxAirspace";
const AP_PANE = "mvxAirports";
/** Below this zoom no airspace is drawn (too many shapes, too little use). */
const MIN_ZOOM = 6;
/** From this zoom openAIP areas are fetched (a few 2° cells per view). */
const FETCH_ZOOM = 7;

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function airportIcon(a: Airport, label: boolean) {
  const big = a.kind === "large" || a.kind === "medium";
  const s = big ? 14 : 11;
  const glyph =
    a.kind === "heliport"
      ? `<text x="7" y="10.5" text-anchor="middle" font-size="8.5" font-weight="800" fill="${AIRPORT_COLOR}">H</text>`
      : `<path d="M3.5 10.5 10.5 3.5" stroke="${AIRPORT_COLOR}" stroke-width="2" stroke-linecap="round"/>`;
  const svg = `<svg width="${s}" height="${s}" viewBox="0 0 14 14"><circle cx="7" cy="7" r="5.6" fill="rgba(10,10,10,.75)" stroke="${AIRPORT_COLOR}" stroke-width="${big ? 1.8 : 1.3}"/>${glyph}</svg>`;
  return L.divIcon({
    className: "",
    html: `<div class="mvx-apt">${svg}${label ? `<span>${esc(a.ident)}</span>` : ""}</div>`,
    iconSize: [s, s],
    iconAnchor: [s / 2, s / 2],
  });
}

function airportTip(a: Airport) {
  const code = a.iata ? `${a.ident} / ${a.iata}` : a.ident;
  const elev = a.elev_m !== null ? ` · ${i18n.t("airspace.elevation")} ${fmtUnit("alt", a.elev_m, 0)}` : "";
  return `<b>${esc(a.name)}</b><br><span class="num">${esc(code)}</span>${elev}`;
}

function airspaceTip(list: Airspace[]) {
  return list
    .map((a) => `<div><i style="background:${COLORS[a.category]}"></i><b>${esc(airspaceTitle(a))}</b> <span class="num">${esc(limitsText(a))}</span></div>`)
    .join("");
}

export function airspaceLayer(map: L.Map) {
  if (!map.getPane(PANE)) {
    const p = map.createPane(PANE);
    // Over the tiles (200), under mission lines and fences (overlay pane 400).
    p.style.zIndex = "350";
    p.style.pointerEvents = "none";
  }
  if (!map.getPane(AP_PANE)) {
    // Over the mission lines, under vehicle and waypoint markers (600).
    map.createPane(AP_PANE).style.zIndex = "450";
  }
  const renderer = L.canvas({ pane: PANE, padding: 0.3 });
  const shapes = new Map<string, { a: Airspace; layer: L.Polygon }>();
  const airports = new Map<string, { a: Airport; m: L.Marker; label: boolean }>();
  const rings = L.layerGroup().addTo(map);
  let ringKey = "";
  /** Data revision the shapes were last compared with. */
  let drawnRev = useAirspaceData.getState().rev;
  let seq = 0;
  let timer = 0;
  const tip = L.tooltip({ className: "mvx-astip", direction: "right", offset: [14, 0], opacity: 1 });

  const style = (a: Airspace, hl: boolean): L.PathOptions => {
    const p = useAirspacePrefs.getState();
    const c = COLORS[a.category];
    return {
      renderer,
      pane: PANE,
      interactive: false,
      color: c,
      weight: hl ? 3 : a.category === "other" ? 1 : 1.6,
      opacity: hl ? 1 : 0.85,
      dashArray: a.category === "danger" || a.category === "other" ? "6 4" : undefined,
      fillColor: c,
      fillOpacity: Math.min(0.6, (hl ? 2 : a.category === "prohibited" ? 1.6 : 1) * p.fill),
    };
  };

  const highlighted = () => new Set(useAirspaceCheck.getState().conflicts.map((c) => c.airspace.id));

  const restyle = () => {
    const hl = highlighted();
    for (const { a, layer } of shapes.values()) layer.setStyle(style(a, hl.has(a.id)));
  };

  const drawAirspace = (list: Airspace[], rev: number) => {
    const p = useAirspacePrefs.getState();
    const want = new Map(list.filter((a) => shown(a, p)).map((a) => [a.id, a]));
    // A file imported again keeps its ids, so a changed area is drawn anew.
    const check = rev !== drawnRev;
    drawnRev = rev;
    for (const [id, s] of shapes) {
      const now = want.get(id);
      if (!now || (check && !sameAirspace(s.a, now))) {
        s.layer.remove();
        shapes.delete(id);
      }
    }
    const hl = highlighted();
    // Big, high, harmless first; small and severe on top.
    const order = [...want.values()].filter((a) => !shapes.has(a.id)).sort((x, y) => (y.bbox[2] - y.bbox[0]) * (y.bbox[3] - y.bbox[1]) - (x.bbox[2] - x.bbox[0]) * (x.bbox[3] - x.bbox[1]));
    for (const a of order) shapes.set(a.id, { a, layer: L.polygon(a.rings, style(a, hl.has(a.id))).addTo(map) });
  };

  const drawAirports = (list: Airport[]) => {
    const p = useAirspacePrefs.getState();
    const z = map.getZoom();
    const want = new Map(list.filter((a) => p.heliports || a.kind !== "heliport").map((a) => [`${a.ident}|${a.lat}|${a.lon}`, a]));
    for (const [k, s] of airports) {
      const label = z >= 10 || (z >= 8 && s.a.kind === "large");
      if (!want.has(k)) {
        s.m.remove();
        airports.delete(k);
      } else if (label !== s.label) {
        s.m.setIcon(airportIcon(s.a, label));
        s.label = label;
      }
    }
    for (const [k, a] of want) {
      if (airports.has(k)) continue;
      const label = z >= 10 || (z >= 8 && a.kind === "large");
      const m = L.marker([a.lat, a.lon], { pane: AP_PANE, icon: airportIcon(a, label), keyboard: false, bubblingMouseEvents: true })
        .bindTooltip(airportTip(a), { className: "mvx-vtip", direction: "top", offset: [0, -8] })
        .addTo(map);
      airports.set(k, { a, m, label });
    }
    const key = `${p.ringKm}|${[...want.keys()].join(",")}`;
    if (key !== ringKey) {
      ringKey = key;
      rings.clearLayers();
      if (p.ringKm > 0)
        for (const a of want.values())
          if (a.kind !== "heliport" && a.kind !== "seaplane")
            rings.addLayer(L.circle([a.lat, a.lon], { renderer, pane: PANE, radius: p.ringKm * 1000, color: AIRPORT_COLOR, weight: 1.2, opacity: 0.8, dashArray: "3 5", fill: false, interactive: false }));
    }
  };

  const refresh = async () => {
    const my = ++seq;
    const rev = useAirspaceData.getState().rev;
    const p = useAirspacePrefs.getState();
    const z = map.getZoom();
    const b = map.getBounds().pad(0.15);
    const bbox: Bbox = [b.getSouth(), b.getWest(), b.getNorth(), b.getEast()];
    const [sp, ap] = await Promise.all([
      p.show && z >= MIN_ZOOM ? queryAirspace(bbox, p.autoFetch && z >= FETCH_ZOOM) : Promise.resolve([]),
      p.airports && z >= 5 ? queryAirports(bbox, airportRankFor(z)) : Promise.resolve([]),
    ]);
    if (my !== seq) return;
    drawAirspace(sp, rev);
    drawAirports(ap);
    // The airport list also tells which countries' airspace to fetch.
    if (p.airports || p.show) ensureAirports();
  };

  const later = () => {
    clearTimeout(timer);
    timer = window.setTimeout(() => void refresh(), 250);
  };

  // Resting the cursor lists the airspace under it.
  let hoverTimer = 0;
  const hideTip = () => {
    clearTimeout(hoverTimer);
    tip.remove();
  };
  const onMove = (e: L.LeafletMouseEvent) => {
    hideTip();
    if (!shapes.size) return;
    hoverTimer = window.setTimeout(() => {
      const here = [...shapes.values()].map((s) => s.a).filter((a) => contains(a, e.latlng.lat, e.latlng.lng));
      if (!here.length) return;
      here.sort((x, y) => x.lower.m - y.lower.m);
      tip.setLatLng(e.latlng).setContent(airspaceTip(here.slice(0, 6))).addTo(map);
    }, 350);
  };

  map.on("moveend", later);
  map.on("mousemove", onMove);
  map.on("mouseout mousedown", hideTip);
  const unsub = [
    useAirspacePrefs.subscribe(() => {
      // Style or filter changes: redraw everything.
      for (const s of shapes.values()) s.layer.remove();
      shapes.clear();
      for (const s of airports.values()) s.m.remove();
      airports.clear();
      ringKey = "";
      later();
    }),
    useAirspaceData.subscribe((s, prev) => s.rev !== prev.rev && later()),
    useAirspaceCheck.subscribe(restyle),
  ];
  void refresh();

  return () => {
    clearTimeout(timer);
    hideTip();
    seq++;
    map.off("moveend", later);
    map.off("mousemove", onMove);
    map.off("mouseout mousedown", hideTip);
    unsub.forEach((u) => u());
    for (const s of shapes.values()) s.layer.remove();
    for (const s of airports.values()) s.m.remove();
    rings.remove();
  };
}
