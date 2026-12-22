// Still pictures of 3D drones for small cards: one stage draws them all, one
// after the other, and is given back when it has been idle for a while.
import type { DroneModel } from "../../lib/droneModel";
import { Stage } from "./scene";

let stage: Stage | null = null;
let idle: ReturnType<typeof setTimeout> | undefined;
const made = new Map<string, string>();

export function snapshot(m: DroneModel, accent: string, light: boolean, w: number, h: number): string {
  const key = JSON.stringify([m, accent, light, w, h]);
  const had = made.get(key);
  if (had) return had;
  stage ??= new Stage(document.createElement("canvas"));
  const url = stage.picture(m, accent, light, w, h);
  if (made.size > 60) made.clear();
  made.set(key, url);
  clearTimeout(idle);
  idle = setTimeout(() => {
    stage?.dispose();
    stage = null;
  }, 3000);
  return url;
}
