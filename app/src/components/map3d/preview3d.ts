// The mission preview in 3D, like the 2D Plan map and the map window: a
// see-through ghost of the vehicle at its height on the timeline, the ground
// its camera sees, and a faint footprint under every picture taken so far.
// Drawn from usePreviewFrame; the timeline bar and its maths are shared.
import { usePreviewFrame, type PreviewFrame } from "../../lib/missionPreview";
import { vehicleIconSvg, type FrameIcon } from "../vehicleIcon";
import { Draw3D, type Item } from "./extras3d";
import type { Scene3D } from "./scene";

const GHOST = "#f5f5f5";
const FOOT = "#facc15";
const SIZE = 34;
// As an image (not inline HTML) an SVG needs its namespace.
const svgUrl = (svg: string) =>
  `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg.includes("xmlns=") ? svg : svg.replace("<svg ", '<svg xmlns="http://www.w3.org/2000/svg" '))}`;
const round = (v: number, d = 7) => Math.round(v * 10 ** d) / 10 ** d;

export function preview3d(scene: Scene3D) {
  const draw = new Draw3D(scene);
  let icon = "";
  let iconUrl = "";
  let drawn: PreviewFrame | null | undefined;
  let camHeading = NaN;

  const items = (f: PreviewFrame): Item[] => {
    if (f.icon !== icon) {
      icon = f.icon;
      iconUrl = svgUrl(vehicleIconSvg(f.icon as FrameIcon, GHOST, SIZE, "outline"));
    }
    const out: Item[] = [];
    f.shots.forEach((s, i) => out.push({ k: `pv-shot-${i}`, poly: s.map(([a, b]) => [round(a), round(b)]), color: FOOT, alpha: 0.08 }));
    if (f.foot) out.push({ k: "pv-foot", poly: f.foot.map(([a, b]) => [round(a), round(b)]), color: FOOT, alpha: 0.22 });
    // Billboards turn on the screen: the heading counts from the camera's.
    const rot = -(f.heading * Math.PI) / 180 + scene.widget.scene.camera.heading;
    out.push({
      k: "pv-ghost",
      icon: iconUrl,
      at: [round(f.lat), round(f.lon)],
      size: SIZE,
      // Over the ground when the height above sea level is not known.
      h: f.amsl === null ? undefined : Math.round(f.amsl * 10) / 10,
      rotation: Math.round(rot * 100) / 100,
    });
    return out;
  };

  /** Call every frame: redraws when the timeline or the camera's heading moved. */
  const frame = () => {
    const f = usePreviewFrame.getState().frame;
    const h = scene.widget.scene.camera.heading;
    if (f === drawn && (!f || Math.abs(h - camHeading) < 0.005)) return;
    drawn = f;
    camHeading = h;
    if (draw.set(f ? items(f) : [])) scene.widget.scene.requestRender();
  };

  return {
    frame,
    remove: () => draw.remove(),
  };
}
