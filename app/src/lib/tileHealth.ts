// Tells a map whose tiles all fail (no network, a dead server, a bad custom
// URL) from one that is just missing a few (zooms or areas a source lacks):
// only a run of failures with no tile loading in between counts. Shared by the
// 2D and 3D maps, so both say so the same way instead of showing a blank map.

/** Failed tiles in a row, with none loading, before the map says its tiles aren't loading. */
export const FAILING_AFTER = 12;

export interface TileHealth {
  /** Failures since the last tile that loaded. */
  streak: number;
}

export const newTileHealth = (): TileHealth => ({ streak: 0 });

/** Count one tile; true when the map's tiles are failing now. */
export function noteTile(h: TileHealth, ok: boolean): boolean {
  h.streak = ok ? 0 : h.streak + 1;
  return h.streak >= FAILING_AFTER;
}
