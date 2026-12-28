// Aircraft as both maps draw them: a filled top-down silhouette shaped and sized
// by the ADS-B emitter category, coloured by how close it is.
import type { TrafficTarget } from "../lib/core";
import { trafficColor } from "../lib/traffic";

// ---------------------------------------------------------------- silhouettes
// Our own drawings, nose up (north), centred on 0,0, about 24 px across at scale 1.

const JET = new Path2D(
  "M0 -12 C1.1 -12 1.7 -10.6 1.7 -9 L1.7 -3.4 L11 2 L11 3.9 L1.7 1.4 L1.4 7.6 L4.6 9.9 L4.6 11.3 L0.5 10.4 L0 11.6 L-0.5 10.4 L-4.6 11.3 L-4.6 9.9 L-1.4 7.6 L-1.7 1.4 L-11 3.9 L-11 2 L-1.7 -3.4 L-1.7 -9 C-1.7 -10.6 -1.1 -12 0 -12 Z",
);
// Wide-body: the jet plus four engine pods.
const HEAVY_ENGINES = new Path2D("M3.6 -1.6 h1.6 v3 h-1.6 Z M7.2 0.5 h1.5 v2.8 h-1.5 Z M-5.2 -1.6 h1.6 v3 h-1.6 Z M-8.7 0.5 h1.5 v2.8 h-1.5 Z");
// Straight wing and a propeller: light aircraft and ultralights.
const LIGHT = new Path2D(
  "M0 -9.5 C0.9 -9.5 1.4 -8.6 1.4 -7 L1.4 -4.4 L10.5 -4 L10.5 -1.4 L1.4 -1 L1 5.6 L4.2 6.5 L4.2 8.1 L0 7.6 L-4.2 8.1 L-4.2 6.5 L-1 5.6 L-1.4 -1 L-10.5 -1.4 L-10.5 -4 L-1.4 -4.4 L-1.4 -7 C-1.4 -8.6 -0.9 -9.5 0 -9.5 Z M-3 -10.6 h6 v1 h-6 Z",
);
// Very long, slender wings.
const GLIDER = new Path2D(
  "M0 -6.5 C0.8 -6.5 1 -5.4 1 -4.3 L1 -2.6 L14 -2.1 L14 -0.9 L1 -0.6 L0.6 8 L3.2 8.6 L3.2 9.7 L-3.2 9.7 L-3.2 8.6 L-0.6 8 L-1 -0.6 L-14 -0.9 L-14 -2.1 L-1 -2.6 L-1 -4.3 C-1 -5.4 -0.8 -6.5 0 -6.5 Z",
);
// Swept delta: highly manoeuvrable aircraft.
const FAST = new Path2D("M0 -12 L1.5 -6 L1.9 -1.2 L9 5 L9 7 L1.9 5.4 L1.5 8 L4 10.4 L4 11.5 L0 10.6 L-4 11.5 L-4 10.4 L-1.5 8 L-1.9 5.4 L-9 7 L-9 5 L-1.9 -1.2 L-1.5 -6 Z");
const HELI_BODY = new Path2D(
  "M0 -6 C3 -6 3.6 -2 3.4 1 C3.2 3.6 1.6 5 0.9 5 L0.7 11 L2.6 11.6 L2.6 12.8 L-2.6 12.8 L-2.6 11.6 L-0.7 11 L-0.9 5 C-1.6 5 -3.2 3.6 -3.4 1 C-3.6 -2 -3 -6 0 -6 Z",
);
const BALLOON = new Path2D("M0 -9 C5 -9 7 -5.5 7 -2.5 C7 1.5 3 4 1.5 6 L1.5 7.5 L-1.5 7.5 L-1.5 6 C-3 4 -7 1.5 -7 -2.5 C-7 -5.5 -5 -9 0 -9 Z M-1.8 8.5 h3.6 v2.6 h-3.6 Z");
const UAV = new Path2D("M-1.6 -1.6 L-6 -6 M1.6 -1.6 L6 -6 M-1.6 1.6 L-6 6 M1.6 1.6 L6 6");
const UAV_FILL = new Path2D("M-2.4 -2.4 h4.8 v4.8 h-4.8 Z M-6 -9.2 a3.2 3.2 0 1 0 0.01 0 Z M6 -9.2 a3.2 3.2 0 1 0 0.01 0 Z M-6 2.8 a3.2 3.2 0 1 0 0.01 0 Z M6 2.8 a3.2 3.2 0 1 0 0.01 0 Z");
const GROUND = new Path2D("M-3.5 -5 h7 v10 h-7 Z");

type Kind = "jet" | "heavy" | "light" | "glider" | "fast" | "heli" | "balloon" | "uav" | "ground";

/** ADSB_EMITTER_TYPE → silhouette and scale. */
function shapeOf(emitter: number): [Kind, number] {
  switch (emitter) {
    case 1: return ["light", 0.85];
    case 2: return ["jet", 0.85];
    case 3: return ["jet", 1.0];
    case 4: return ["heavy", 1.15];
    case 5: return ["heavy", 1.25];
    case 6: return ["fast", 0.95];
    case 7: return ["heli", 0.95];
    case 9: return ["glider", 0.9];
    case 10: case 11: return ["balloon", 0.85];
    case 12: return ["light", 0.75];
    case 14: return ["uav", 0.85];
    case 15: case 16: case 17: case 18: case 19: return ["ground", 0.8];
    default: return ["jet", 0.95];
  }
}

function drawShape(ctx: CanvasRenderingContext2D, kind: Kind, fill: string) {
  ctx.fillStyle = fill;
  const both = (p: Path2D) => {
    ctx.stroke(p);
    ctx.fill(p);
  };
  switch (kind) {
    case "jet": both(JET); break;
    case "heavy": both(JET); ctx.fill(HEAVY_ENGINES); break;
    case "light": both(LIGHT); break;
    case "glider": both(GLIDER); break;
    case "fast": both(FAST); break;
    case "balloon": both(BALLOON); break;
    case "ground": both(GROUND); break;
    case "heli": {
      both(HELI_BODY);
      const w = ctx.lineWidth;
      ctx.beginPath();
      ctx.arc(0, -1, 9, 0, Math.PI * 2);
      ctx.lineWidth = 1.2;
      ctx.strokeStyle = fill;
      ctx.stroke();
      ctx.lineWidth = w;
      break;
    }
    case "uav": {
      const s = ctx.strokeStyle;
      ctx.lineWidth = 2;
      ctx.strokeStyle = fill;
      ctx.stroke(UAV);
      ctx.strokeStyle = s;
      ctx.lineWidth = 1.4;
      both(UAV_FILL);
      break;
    }
  }
}

/** Shapes that look the same whichever way they fly. */
const turns = (kind: Kind) => kind !== "balloon" && kind !== "uav";

/** Draw an aircraft centred on 0,0, turned `track` degrees, on a disc when it is close or selected. */
export function drawAircraft(ctx: CanvasRenderingContext2D, t: TrafficTarget, selected: boolean, track = t.track ?? 0) {
  const [kind, scale] = shapeOf(t.emitter);
  const color = trafficColor(t);
  const threat = t.threat !== "none";
  if (threat || selected) {
    ctx.beginPath();
    ctx.arc(0, 0, 16 * scale, 0, Math.PI * 2);
    ctx.fillStyle = selected && !threat ? "rgba(255,255,255,.22)" : color + "38";
    ctx.fill();
  }
  const s = scale * (t.on_ground ? 0.75 : selected ? 1.2 : 1);
  ctx.scale(s, s);
  if (turns(kind)) ctx.rotate((track * Math.PI) / 180);
  ctx.strokeStyle = selected ? "#ffffff" : "rgba(15,15,15,.9)";
  ctx.lineWidth = (selected ? 2.2 : 1.3) / s;
  drawShape(ctx, kind, color);
}

/** Width of an aircraft's picture on the 3D map, px: room for the largest shape and its disc. */
const SIZE = 44;

/** The same aircraft as a picture for the 3D map, nose up. Pictures with one key are the same. */
export function trafficIcon(t: TrafficTarget, selected: boolean) {
  const [kind, scale] = shapeOf(t.emitter);
  return {
    key: `traffic ${kind} ${scale} ${t.threat} ${t.on_ground} ${selected}`,
    size: SIZE,
    color: trafficColor(t),
    turns: turns(kind),
    canvas: () => {
      const c = document.createElement("canvas");
      c.width = c.height = SIZE * 2;
      const ctx = c.getContext("2d");
      if (ctx) {
        ctx.setTransform(2, 0, 0, 2, SIZE, SIZE);
        ctx.lineJoin = "round";
        ctx.lineCap = "round";
        drawAircraft(ctx, t, selected, 0);
      }
      return c;
    },
  };
}
