// The rows of a plan that are something to do, placed under the height profile
// between the points they come after and before.
import type { MissionItem } from "./core";
import { blockAt, deliveryBlocks } from "./delivery";

export interface ActionGroup {
  rows: number[];
  x: number;
  /** Px along the profile it has to itself. */
  room: number;
}

/** `marks`: the points on the profile, in order. `end`: the profile's right edge, for what comes after the last one. */
export function actionGroups(items: MissionItem[], marks: { seq: number; x: number }[], end: number): ActionGroup[] {
  if (!marks.length) return [];
  const on = new Set(marks.map((m) => m.seq));
  const blocks = deliveryBlocks(items);
  const sorted = [...marks].sort((a, b) => a.seq - b.seq);
  const out: ActionGroup[] = [];
  let k = -1;
  for (let i = 1; i < items.length; i++) {
    while (k + 1 < sorted.length && sorted[k + 1].seq <= i) k++;
    if (on.has(i) || blockAt(blocks, i)) continue;
    const a = sorted[k]?.x ?? sorted[0].x;
    const b = sorted[k + 1]?.x ?? end;
    const x = k < 0 ? a : Math.min((a + b) / 2, end);
    const last = out[out.length - 1];
    // Too close to the one before to stand beside it: one button for both.
    if (last && x - last.x < 44) last.rows.push(i);
    else out.push({ rows: [i], x, room: Math.max(0, b - a) });
  }
  return out;
}

/** Rows that start and stop a survey's photos. */
const PHOTOS = [203, 206, 2000, 2001];
/** More photo buttons than this side by side say nothing more than one does. */
const MAX_PHOTOS = 8;

/** The groups worth a button: in a long survey, where every line starts and stops the camera, not the photos. */
export function tellingGroups(items: MissionItem[], groups: ActionGroup[]): ActionGroup[] {
  const photos = (g: ActionGroup) => g.rows.every((r) => PHOTOS.includes(items[r].command));
  return groups.filter(photos).length > MAX_PHOTOS ? groups.filter((g) => !photos(g)) : groups;
}
