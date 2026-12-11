// One camera at a time on a phone: the cameras to step through with the Cam
// chip or a swipe on the video. Two streams are never shown at once
// automatically there, they would hide the view.

/** Every camera the phone can switch to, the main one first, without repeats. */
export function cameraList(main: string, tiles: string[], found: string[]): string[] {
  const out: string[] = [];
  for (const u of [main, ...tiles, ...found]) if (u && !out.includes(u)) out.push(u);
  return out;
}

/**
 * `next` in a stable order: cameras keep the place they were first seen in
 * `prev`, new ones go at the end and gone ones drop out. Switching the main
 * camera reorders `cameraList` (the main one goes first), and the steps must
 * not follow that, or Next would only flip between two cameras.
 */
export function stableOrder(prev: string[], next: string[]): string[] {
  return [...prev.filter((u) => next.includes(u)), ...next.filter((u) => !prev.includes(u))];
}

/** The camera `dir` steps from `cur`, wrapping round; null when there is nothing else to switch to. */
export function nextCamera(list: string[], cur: string, dir: 1 | -1): string | null {
  if (list.length < 2) return null;
  const i = list.indexOf(cur);
  if (i < 0) return list[0];
  return list[(i + dir + list.length) % list.length];
}

/** A horizontal swipe: long enough, fast enough and mostly sideways. Returns its direction (next = left swipe). */
export function swipeDir(dx: number, dy: number, ms: number): 1 | -1 | 0 {
  if (Math.abs(dx) < 60 || Math.abs(dx) < Math.abs(dy) * 2 || ms > 600) return 0;
  return dx < 0 ? 1 : -1;
}
