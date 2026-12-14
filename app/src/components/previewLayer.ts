// The mission preview on a 2D map: a see-through ghost of the vehicle where
// the timeline is, the ground its camera sees, and a faint footprint under
// every picture taken so far. Drawn from usePreviewFrame, outside React, so
// playing the preview touches only these few layers. Every map shows it: the
// Plan map, and the map window (which gets the frames from the main window).
import L from "leaflet";
import { usePreviewFrame, type PreviewFrame } from "../lib/missionPreview";
import { vehicleIconSvg, type FrameIcon } from "./vehicleIcon";

const GHOST = "#f5f5f5";
const FOOT = "#facc15";
const SIZE = 34;

export function previewLayer(map: L.Map): () => void {
  const group = L.layerGroup();
  const shots = L.layerGroup().addTo(group);
  const foot = L.polygon([], { color: FOOT, weight: 1.5, opacity: 0.95, fillColor: FOOT, fillOpacity: 0.14, interactive: false }).addTo(group);
  const ghost = L.marker([0, 0], { interactive: false, keyboard: false, zIndexOffset: 1200 }).addTo(group);
  let iconKey = "";
  let drawnShots = 0;
  let shotsRef: PreviewFrame["shots"] | null = null;

  const draw = (f: PreviewFrame | null) => {
    if (!f) {
      if (map.hasLayer(group)) group.remove();
      shots.clearLayers();
      drawnShots = 0;
      shotsRef = null;
      return;
    }
    if (!map.hasLayer(group)) group.addTo(map);
    if (f.icon !== iconKey) {
      iconKey = f.icon;
      ghost.setIcon(
        L.divIcon({
          className: "",
          html: `<div class="mvx-preview-ghost" style="width:${SIZE}px;height:${SIZE}px">${vehicleIconSvg(f.icon as FrameIcon, GHOST, SIZE, "outline")}</div>`,
          iconSize: [SIZE, SIZE],
          iconAnchor: [SIZE / 2, SIZE / 2],
        }),
      );
    }
    ghost.setLatLng([f.lat, f.lon]);
    const el = ghost.getElement()?.firstElementChild as HTMLElement | null | undefined;
    if (el) el.style.transform = `rotate(${f.heading}deg)`;
    foot.setLatLngs(f.foot ?? []);
    // Pictures only ever add up while playing forward; redraw all when scrubbed back.
    if (f.shots !== shotsRef && (f.shots.length < drawnShots || (shotsRef && f.shots[0] !== shotsRef[0]))) {
      shots.clearLayers();
      drawnShots = 0;
    }
    shotsRef = f.shots;
    for (; drawnShots < f.shots.length; drawnShots++)
      L.polygon(f.shots[drawnShots], { color: FOOT, weight: 0.8, opacity: 0.55, fillColor: FOOT, fillOpacity: 0.05, interactive: false }).addTo(shots);
  };
  draw(usePreviewFrame.getState().frame);
  const off = usePreviewFrame.subscribe((s, p) => s.frame !== p.frame && draw(s.frame));
  // The layers go with the map: removing canvas paths just before map.remove() leaves Leaflet a redraw on a dead canvas.
  return off;
}
