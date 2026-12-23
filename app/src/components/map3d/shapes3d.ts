// Shapes the 2D map draws that the 3D view draws too, draped on the ground
// and buildings: geofence zones and rally points, imported overlays
// (KML/KMZ/shapefile), and on the Fly map the replay's whole-flight track and
// the EKF origin. Same stores as the 2D layers; redrawn only when they change.
import { ClassificationType, ColorMaterialProperty, ConstantPositionProperty, ConstantProperty, type Entity, HeightReference, HorizontalOrigin, PolylineDashMaterialProperty, VerticalOrigin } from "@cesium/engine";
import { Cartesian2, Cartesian3, Color, PolygonHierarchy } from "@cesium/core";
import i18n from "../../i18n";
import type { GeoFeature } from "../../lib/core";
import { onFenceHome, placedZones, useGeo, type FenceZone } from "../../lib/geofence";
import { useOverlays } from "../../lib/planImport";
import { live } from "../../lib/store";
import type { Scene3D } from "./scene";
import { ringPoints } from "./tools3d";

const IN = Color.fromCssColorString("#22c55e");
const OUT = Color.fromCssColorString("#ef4444");
const OVERLAY = Color.fromCssColorString("#22d3ee");
const GHOST = Color.fromCssColorString("#f97316");
const FONT = "500 12px 'JetBrains Mono', ui-monospace, monospace";
const BG = new Color(0.04, 0.04, 0.04, 0.78);
const svgUrl = (svg: string) => `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
const rallyIcon = (n: number, selected: boolean) =>
  svgUrl(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="24" height="24"><rect x="2" y="2" width="20" height="20" rx="5" fill="#facc15" stroke="${selected ? "#fff" : "#0a0a0a"}" stroke-width="${selected ? 2.5 : 1.5}"/><text x="12" y="16" text-anchor="middle" font-family="Inter, sans-serif" font-size="10" font-weight="800" fill="#0a0a0a">R${n}</text></svg>`,
  );
const ORIGIN = svgUrl(
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20" width="20" height="20"><circle cx="10" cy="10" r="7" fill="none" stroke="#a78bfa" stroke-width="2"/><path d="M10 1v6M10 13v6M1 10h6M13 10h6" stroke="#a78bfa" stroke-width="2"/></svg>`,
);

const ground = (lat: number, lon: number) => Cartesian3.fromDegrees(lon, lat);

export function shapes3d(scene: Scene3D, fly: boolean) {
  const ents = scene.widget.entities;
  const render = () => scene.widget.scene.requestRender();
  let geo: Entity[] = [];
  let overlays: Entity[] = [];

  const zoneOutline = (z: FenceZone) => (z.kind === "circle" ? (z.points[0] ? ringPoints(z.points[0].lat, z.points[0].lon, z.radius) : []) : [...z.points, z.points[0]].filter(Boolean).map((p) => ground(p.lat, p.lon)));

  const drawGeo = () => {
    for (const e of geo) ents.remove(e);
    geo = [];
    const g = useGeo.getState();
    placedZones().forEach((z, i) => {
      const line = zoneOutline(z);
      if (line.length < 3) return;
      const color = z.inclusion ? IN : OUT;
      const selected = !fly && g.layer === "fence" && g.sel?.kind === "zone" && g.sel.i === i;
      const fill = ents.add({ polygon: { hierarchy: line.slice(0, -1), material: color.withAlpha(z.inclusion ? 0.05 : 0.16), classificationType: ClassificationType.BOTH } });
      // While the fence list is open on the Plan map, a click on a zone selects it (plan3d.ts), as on 2D.
      if (!fly && g.layer === "fence") (fill as Entity & { click?: string }).click = `gz-${i}`;
      geo.push(
        fill,
        ents.add({
          polyline: {
            positions: line,
            width: selected ? 3.5 : 2.5,
            clampToGround: true,
            material: z.inclusion ? new ColorMaterialProperty(color) : new PolylineDashMaterialProperty({ color, dashLength: 12 }),
          },
        }),
      );
    });
    // On the Plan map, the rally list draws its own draggable points while open (plan3d.ts).
    if (!fly && g.layer === "rally") {
      render();
      return;
    }
    g.rally.forEach((r, i) => {
      const selected = !fly && g.layer === "rally" && g.sel?.kind === "rally" && g.sel.i === i;
      geo.push(
        ents.add({
          position: ground(r.lat, r.lon),
          billboard: { image: rallyIcon(i + 1, selected), width: 22, height: 22, heightReference: HeightReference.CLAMP_TO_GROUND, disableDepthTestDistance: Number.POSITIVE_INFINITY },
        }),
      );
    });
    render();
  };

  const feature = (f: GeoFeature): Entity[] => {
    const pts = f.points.map((p) => ground(p.lat, p.lon));
    if (!pts.length) return [];
    if (f.shape === "point")
      return [
        ents.add({
          position: pts[0],
          point: { pixelSize: 8, color: OVERLAY, outlineColor: Color.BLACK, outlineWidth: 1, heightReference: HeightReference.CLAMP_TO_GROUND, disableDepthTestDistance: Number.POSITIVE_INFINITY },
          label: f.name
            ? { text: f.name, font: FONT, showBackground: true, backgroundColor: BG, fillColor: Color.WHITE, pixelOffset: new Cartesian2(10, 0), horizontalOrigin: HorizontalOrigin.LEFT, verticalOrigin: VerticalOrigin.CENTER, heightReference: HeightReference.CLAMP_TO_GROUND, disableDepthTestDistance: Number.POSITIVE_INFINITY }
            : undefined,
        }),
      ];
    if (f.shape === "line") return pts.length > 1 ? [ents.add({ polyline: { positions: pts, width: 2, clampToGround: true, material: new ColorMaterialProperty(OVERLAY.withAlpha(0.9)) } })] : [];
    if (pts.length < 3) return [];
    const holes = (f.holes ?? []).map((h) => h.map((p) => ground(p.lat, p.lon)));
    const outline = (ring: Cartesian3[]) => ents.add({ polyline: { positions: [...ring, ring[0]], width: 2, clampToGround: true, material: new ColorMaterialProperty(OVERLAY.withAlpha(0.9)) } });
    const hierarchy = new PolygonHierarchy(pts, holes.map((h) => new PolygonHierarchy(h)));
    return [
      ents.add({ polygon: { hierarchy, material: OVERLAY.withAlpha(0.07), classificationType: ClassificationType.BOTH } }),
      ...[pts, ...holes].map(outline),
    ];
  };
  const drawOverlays = () => {
    for (const e of overlays) ents.remove(e);
    overlays = useOverlays
      .getState()
      .overlays.filter((o) => o.visible)
      .flatMap((o) => o.features.flatMap(feature));
    render();
  };

  // Replay: the whole flight, dashed; the EKF origin when it isn't under home.
  const ghost = ents.add({ show: false, polyline: { positions: [], width: 2, clampToGround: true, material: new PolylineDashMaterialProperty({ color: GHOST.withAlpha(0.45), dashLength: 12 }) } });
  const origin = ents.add({
    show: false,
    position: Cartesian3.ZERO,
    billboard: { image: ORIGIN, width: 18, height: 18, heightReference: HeightReference.CLAMP_TO_GROUND, disableDepthTestDistance: Number.POSITIVE_INFINITY },
    label: { text: "", font: FONT, showBackground: true, backgroundColor: BG, fillColor: Color.WHITE, pixelOffset: new Cartesian2(0, -16), verticalOrigin: VerticalOrigin.BOTTOM, heightReference: HeightReference.CLAMP_TO_GROUND, disableDepthTestDistance: Number.POSITIVE_INFINITY },
  });
  let lastGhost: [number, number][] | null = null;
  let originKey = "";

  drawGeo();
  drawOverlays();
  const unsub = [
    useGeo.subscribe((s, p) => {
      if (s.zones !== p.zones || s.rally !== p.rally || s.sel !== p.sel || s.layer !== p.layer) drawGeo();
    }),
    onFenceHome(drawGeo),
    useOverlays.subscribe((s, p) => s.overlays !== p.overlays && drawOverlays()),
  ];

  /** Fly map, every frame: follow the replay track and the EKF origin. */
  const frame = () => {
    if (!fly) return;
    let changed = false;
    if (live.ghost !== lastGhost) {
      lastGhost = live.ghost;
      ghost.polyline!.positions = new ConstantProperty(lastGhost.map(([la, lo]) => ground(la, lo)));
      ghost.show = lastGhost.length > 1;
      changed = true;
    }
    const t = live.t;
    const far = t?.has_origin && (!t.has_home || Math.hypot(t.home_lat - t.origin_lat, (t.home_lon - t.origin_lon) * Math.cos((t.origin_lat * Math.PI) / 180)) * 111_320 > ORIGIN_UNDER_HOME_M);
    const key = far && t ? `${t.origin_lat},${t.origin_lon},${Math.round(t.origin_alt)}` : "";
    if (key !== originKey) {
      originKey = key;
      if (t && far) {
        origin.position = new ConstantPositionProperty(ground(t.origin_lat, t.origin_lon));
        origin.label!.text = new ConstantProperty(i18n.t("map.ekfOriginTip", { alt: Math.round(t.origin_alt) }));
      }
      origin.show = !!key;
      changed = true;
    }
    if (changed) render();
  };

  return {
    frame,
    remove: () => unsub.forEach((u) => u()),
  };
}

/** Like the 2D map: the origin is drawn only when it is this far from home (m). */
const ORIGIN_UNDER_HOME_M = 3;

