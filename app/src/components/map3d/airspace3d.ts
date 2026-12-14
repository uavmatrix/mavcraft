// Airspace and airports in 3D, like the 2D map's airspace layer: outlines
// draped on the ground (danger and other areas dashed, fill by the user's
// setting), airports with their code and the optional ring. Queried for what
// the camera sees after it stops moving.
import { Math as CMath, Rectangle } from "@cesium/core";
import { AIRPORT_COLOR, COLORS, airportRankFor, shown, useAirspaceCheck, useAirspacePrefs } from "../../lib/airspace";
import { ensureAirports, queryAirports, queryAirspace, useAirspaceData, type Bbox } from "../../lib/airspaceData";
import { Draw3D, type Item } from "./extras3d";
import type { Scene3D } from "./scene";
import { destination } from "../../lib/mapTools";

const svgUrl = (svg: string) => `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
const AIRPORT = (heli: boolean) =>
  svgUrl(
    `<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 14 14"><circle cx="7" cy="7" r="5.6" fill="rgba(10,10,10,.75)" stroke="${AIRPORT_COLOR}" stroke-width="1.6"/>${heli ? `<text x="7" y="10.5" text-anchor="middle" font-size="8.5" font-weight="800" fill="${AIRPORT_COLOR}">H</text>` : `<path d="M3.5 10.5 10.5 3.5" stroke="${AIRPORT_COLOR}" stroke-width="2" stroke-linecap="round"/>`}</svg>`,
  );

/** The 2D map's zoom that shows about as much as the camera does from this height (m). */
export const zoomFor = (height: number) => Math.max(0, Math.min(20, 26 - Math.log2(Math.max(1, height))));

export function airspace3d(scene: Scene3D) {
  const draw = new Draw3D(scene);
  let seq = 0;
  let timer = 0;
  const refresh = async () => {
    const my = ++seq;
    const cam = scene.widget.scene.camera;
    const rect = cam.computeViewRectangle();
    const p = useAirspacePrefs.getState();
    if (!rect) return;
    const z = zoomFor(cam.positionCartographic.height);
    const bbox: Bbox = [CMath.toDegrees(rect.south), CMath.toDegrees(rect.west), CMath.toDegrees(rect.north), CMath.toDegrees(rect.east)];
    // A tilted view sees to the horizon: no more than the 2D map would at this height.
    if (Rectangle.computeWidth(rect) > 0.35 || Rectangle.computeHeight(rect) > 0.35) {
      const c = cam.positionCartographic;
      const lat = CMath.toDegrees(c.latitude);
      const lon = CMath.toDegrees(c.longitude);
      const span = Math.max(20_000, c.height * 6);
      const sw = destination(lat, lon, span, 225);
      const ne = destination(lat, lon, span, 45);
      bbox.splice(0, 4, sw[0], sw[1], ne[0], ne[1]);
    }
    const [sp, ap] = await Promise.all([
      p.show && z >= 6 ? queryAirspace(bbox, p.autoFetch && z >= 7) : Promise.resolve([]),
      p.airports && z >= 5 ? queryAirports(bbox, airportRankFor(z)) : Promise.resolve([]),
    ]);
    if (my !== seq) return;
    const hl = new Set(useAirspaceCheck.getState().conflicts.map((c) => c.airspace.id));
    const items: Item[] = [];
    for (const a of sp) {
      if (!shown(a, p)) continue;
      const c = COLORS[a.category];
      const outline = a.rings[0];
      if (!outline || outline.length < 3) continue;
      const dashed = a.category === "danger" || a.category === "other";
      const holes = a.rings.slice(1).filter((h) => h.length >= 3);
      items.push({ k: `as-f-${a.id}`, poly: outline, holes, color: c, alpha: Math.min(0.6, (hl.has(a.id) ? 2 : a.category === "prohibited" ? 1.6 : 1) * p.fill) });
      a.rings.forEach((r, j) => {
        if (r.length >= 3) items.push({ k: `as-l-${a.id}-${j}`, line: [...r, r[0]], color: c, width: hl.has(a.id) ? 3 : 1.6, dash: dashed ? 12 : undefined, alpha: 0.85 });
      });
    }
    for (const a of ap) {
      if (!p.heliports && a.kind === "heliport") continue;
      const label = z >= 10 || (z >= 8 && a.kind === "large");
      items.push({ k: `ap-${a.ident}|${a.lat}|${a.lon}`, icon: AIRPORT(a.kind === "heliport"), at: [a.lat, a.lon], size: 14, label: label ? a.ident : undefined });
      if (p.ringKm > 0 && a.kind !== "heliport" && a.kind !== "seaplane") {
        const ring: [number, number][] = Array.from({ length: 49 }, (_, i) => destination(a.lat, a.lon, p.ringKm * 1000, (i * 360) / 48));
        items.push({ k: `ap-r-${a.ident}|${a.lat}|${a.lon}`, line: ring, color: AIRPORT_COLOR, width: 1.2, dash: 8, alpha: 0.8 });
      }
    }
    if (draw.set(items)) scene.widget.scene.requestRender();
    if (p.airports || p.show) ensureAirports();
  };
  const later = () => {
    clearTimeout(timer);
    timer = window.setTimeout(() => void refresh(), 300);
  };
  const offMove = scene.widget.scene.camera.moveEnd.addEventListener(later);
  const unsub = [useAirspacePrefs.subscribe(later), useAirspaceData.subscribe((s, prev) => s.rev !== prev.rev && later()), useAirspaceCheck.subscribe(later)];
  later();
  return {
    remove: () => {
      clearTimeout(timer);
      seq++;
      offMove();
      unsub.forEach((u) => u());
      draw.remove();
    },
  };
}
