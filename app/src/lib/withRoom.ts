/**
 * Which of `pts` (screen px, the ones to keep first in front) can be shown with
 * at least `gap` px between them: the indexes kept, in the order given.
 */
export function withRoom(pts: { x: number; y: number }[], gap: number): number[] {
  // Kept points by square of `gap`: only the nine squares around a point can hold one too close.
  const grid = new Map<string, { x: number; y: number }[]>();
  const kept: number[] = [];
  pts.forEach((p, i) => {
    const [cx, cy] = [Math.floor(p.x / gap), Math.floor(p.y / gap)];
    for (let dx = -1; dx <= 1; dx++)
      for (let dy = -1; dy <= 1; dy++)
        for (const q of grid.get(`${cx + dx},${cy + dy}`) ?? []) if (Math.hypot(p.x - q.x, p.y - q.y) < gap) return;
    const key = `${cx},${cy}`;
    const cell = grid.get(key);
    if (cell) cell.push(p);
    else grid.set(key, [p]);
    kept.push(i);
  });
  return kept;
}
