// Geofence zones and rally points on the map. Drawn on every map; editable in
// the Plan view while its Fence or Rally list is open:
//   fence: click a zone to select it, drag corners, drag the faint midpoint
//          handles to add a corner, right-click a corner to remove it, click
//          the map to add a corner to the selected polygon on its nearest
//          edge; circles have a centre and a radius handle.
//   rally: click the map to add a point, drag to move, right-click to remove.
// Leaflet is driven imperatively; a drag moves the shape directly and writes
// the store once, on release.
import L from "leaflet";
import i18n from "../i18n";
import { distanceM } from "../lib/geo";
import { insertIndex, setPlanView, updateRally, updateZone, useGeo, type FenceZone, type LatLon } from "../lib/geofence";
import { useApp } from "../lib/store";
import { fmtNum, unitOf } from "../lib/units";

const IN = "#22c55e";
const OUT = "#ef4444";
const RALLY = "#facc15";

const ll = (p: LatLon): L.LatLngTuple => [p.lat, p.lon];
const pt = (l: L.LatLng): LatLon => ({ lat: l.lat, lon: l.lng });

function handleIcon(color: string, size: number, faint = false) {
  return L.divIcon({
    className: "",
    html: `<div style="width:${size}px;height:${size}px;border-radius:2px;background:${faint ? "rgba(255,255,255,.55)" : "#fff"};border:2px solid ${color};box-shadow:0 0 0 1px rgba(0,0,0,.5);cursor:move"></div>`,
    iconSize: [size + 4, size + 4],
    iconAnchor: [(size + 4) / 2, (size + 4) / 2],
  });
}

function rallyIcon(n: number, selected: boolean) {
  const ring = selected ? "box-shadow:0 0 0 3px #fff;" : "box-shadow:0 0 0 2px rgba(0,0,0,.6);";
  return L.divIcon({
    className: "",
    html: `<div style="width:20px;height:20px;border-radius:5px;background:${RALLY};color:#0a0a0a;font:800 10px Inter,sans-serif;display:grid;place-items:center;${ring}">R${n}</div>`,
    iconSize: [20, 20],
    iconAnchor: [10, 10],
  });
}

/** East of `c` by `m` metres. */
function eastOf(c: LatLon, m: number): L.LatLngTuple {
  return [c.lat, c.lon + m / (111_320 * Math.cos((c.lat * Math.PI) / 180))];
}

/**
 * Add the geofence layer to `map`. `editable` is the Plan map. Returns the
 * cleanup function.
 */
export function geofenceLayer(map: L.Map, editable: boolean): () => void {
  const group = L.layerGroup().addTo(map);
  // Edit handles sit above the shapes and the mission markers.
  const handles = L.layerGroup().addTo(map);

  if (editable) {
    setPlanView(() => {
      const b = map.getBounds();
      const c = map.getCenter();
      const span = Math.min(map.distance(b.getNorthWest(), b.getNorthEast()), map.distance(b.getNorthWest(), b.getSouthWest())) / 4;
      return { center: pt(c), span };
    });
  }

  const draw = () => {
    group.clearLayers();
    handles.clearLayers();
    const g = useGeo.getState();
    const editing = editable ? g.layer : "mission";
    const fenceEdit = editing === "fence";
    const rallyEdit = editing === "rally";
    // While the flight plan is edited the fence stays visible but quiet.
    const quiet = editable && editing !== "fence";

    g.zones.forEach((z, i) => {
      const color = z.inclusion ? IN : OUT;
      const selected = fenceEdit && g.sel?.kind === "zone" && g.sel.i === i;
      const style: L.PathOptions = {
        color,
        weight: selected ? 3 : 2,
        opacity: quiet ? 0.6 : 0.95,
        dashArray: z.inclusion ? undefined : "6 4",
        fillColor: color,
        fillOpacity: z.inclusion ? 0.04 : quiet ? 0.08 : 0.16,
        interactive: fenceEdit,
        bubblingMouseEvents: false,
      };
      const shape = z.kind === "circle" ? (z.points[0] ? L.circle(ll(z.points[0]), { ...style, radius: z.radius }) : null) : L.polygon(z.points.map(ll), style);
      if (!shape) return;
      if (fenceEdit) {
        shape.on("click", () => useGeo.getState().set({ sel: { kind: "zone", i } }));
        shape.bindTooltip(i18n.t(z.inclusion ? "geofence.keepIn" : "geofence.keepOut"), { sticky: true, direction: "top" });
      }
      group.addLayer(shape);
      if (selected) addHandles(z, i, shape, color);
    });

    g.rally.forEach((r, i) => {
      const selected = rallyEdit && g.sel?.kind === "rally" && g.sel.i === i;
      const m = L.marker(ll(r), {
        icon: rallyIcon(i + 1, selected),
        draggable: rallyEdit,
        interactive: rallyEdit || !editable,
        zIndexOffset: 600,
        opacity: editable && !rallyEdit ? 0.7 : 1,
      });
      m.bindTooltip(`${i18n.t("geofence.rallyPoint", { n: i + 1 })} · ${fmtNum("alt", r.alt, 0)} ${unitOf("alt")}`, { direction: "top", offset: [0, -10] });
      if (rallyEdit) {
        m.on("click", (e) => {
          L.DomEvent.stopPropagation(e);
          useGeo.getState().set({ sel: { kind: "rally", i } });
        });
        m.on("dragend", () => updateRally(i, { ...r, ...pt(m.getLatLng()) }));
        m.on("contextmenu", (e) => {
          L.DomEvent.stopPropagation(e);
          updateRally(i, null);
        });
      }
      (rallyEdit ? handles : group).addLayer(m);
    });
  };

  /** Corner, midpoint, centre and radius handles for the selected zone. */
  const addHandles = (z: FenceZone, i: number, shape: L.Polygon | L.Circle, color: string) => {
    if (z.kind === "circle") {
      const circle = shape as L.Circle;
      const c = z.points[0];
      const centre = L.marker(ll(c), {
        icon: handleIcon(color, 10),
        draggable: true,
        zIndexOffset: 1000,
      });
      const edge = L.marker(eastOf(c, z.radius), {
        icon: handleIcon(color, 8),
        draggable: true,
        zIndexOffset: 1000,
      });
      edge.bindTooltip(() => `${fmtNum("dist", circle.getRadius(), 0)} ${unitOf("dist")}`, { direction: "right", permanent: false });
      centre.on("drag", () => {
        circle.setLatLng(centre.getLatLng());
        edge.setLatLng(eastOf(pt(centre.getLatLng()), circle.getRadius()));
      });
      centre.on("dragend", () => updateZone(i, { ...z, points: [pt(centre.getLatLng())] }));
      const radius = () => {
        const p = edge.getLatLng();
        return Math.max(1, Math.round(distanceM(c.lat, c.lon, p.lat, p.lng)));
      };
      edge.on("drag", () => {
        circle.setRadius(radius());
        edge.openTooltip();
      });
      edge.on("dragend", () => updateZone(i, { ...z, radius: radius() }));
      handles.addLayer(centre);
      handles.addLayer(edge);
      return;
    }
    const poly = shape as L.Polygon;
    const pts = z.points.map(ll);
    pts.forEach((p, k) => {
      const corner = L.marker(p, {
        icon: handleIcon(color, 9),
        draggable: true,
        zIndexOffset: 1000,
      });
      corner.on("drag", () => {
        const next = [...pts];
        next[k] = [corner.getLatLng().lat, corner.getLatLng().lng];
        poly.setLatLngs(next);
      });
      corner.on("dragend", () =>
        updateZone(i, {
          ...z,
          points: z.points.map((q, j) => (j === k ? pt(corner.getLatLng()) : q)),
        }),
      );
      corner.on("contextmenu", (e) => {
        L.DomEvent.stopPropagation(e);
        if (z.points.length > 3) updateZone(i, { ...z, points: z.points.filter((_, j) => j !== k) });
        else useApp.getState().toast("warn", i18n.t("geofence.minPoints"));
      });
      corner.bindTooltip(i18n.t("geofence.cornerHint"), {
        direction: "top",
        offset: [0, -6],
      });
      handles.addLayer(corner);
      // Midpoint handle: drag it to add a corner between k and k+1.
      const q = pts[(k + 1) % pts.length];
      const mid = L.marker([(p[0] + q[0]) / 2, (p[1] + q[1]) / 2], {
        icon: handleIcon(color, 7, true),
        draggable: true,
        zIndexOffset: 900,
      });
      mid.on("drag", () => {
        const next = [...pts];
        next.splice(k + 1, 0, [mid.getLatLng().lat, mid.getLatLng().lng]);
        poly.setLatLngs(next);
      });
      mid.on("dragend", () => {
        const next = [...z.points];
        next.splice(k + 1, 0, pt(mid.getLatLng()));
        updateZone(i, { ...z, points: next });
      });
      handles.addLayer(mid);
    });
  };

  const onClick = (e: L.LeafletMouseEvent) => {
    if (!editable) return;
    const g = useGeo.getState();
    if (g.layer === "rally") {
      const alt = useApp.getState().settings.defaultWpAlt;
      g.set({
        rally: [...g.rally, { lat: e.latlng.lat, lon: e.latlng.lng, alt }],
        rallyDirty: true,
        sel: { kind: "rally", i: g.rally.length },
      });
    } else if (g.layer === "fence") {
      const z = g.sel?.kind === "zone" ? g.zones[g.sel.i] : undefined;
      if (z?.kind === "polygon") {
        const p = pt(e.latlng);
        const at = insertIndex(z.points, p);
        const next = [...z.points];
        next.splice(at, 0, p);
        updateZone(g.sel!.i, { ...z, points: next });
      } else if (g.sel) g.set({ sel: null });
    }
  };
  map.on("click", onClick);

  draw();
  const unsub = useGeo.subscribe((s, p) => {
    if (s.zones !== p.zones || s.rally !== p.rally || s.sel !== p.sel || s.layer !== p.layer) draw();
  });

  return () => {
    unsub();
    map.off("click", onClick);
    group.remove();
    handles.remove();
  };
}
