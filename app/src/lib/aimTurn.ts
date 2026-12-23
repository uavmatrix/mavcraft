// Who aimed a vehicle's camera last. "Point camera here" first looks up the
// ground, which can take seconds: if the pilot aims somewhere else or stops
// pointing meanwhile, the late answer must not turn the camera back.
const turns = new Map<number, number>();

/** The camera of `sysid` is being aimed (or let go) now. Returns this aim's turn. */
export function noteAim(sysid: number): number {
  const turn = (turns.get(sysid) ?? 0) + 1;
  turns.set(sysid, turn);
  return turn;
}

/** Whether nothing has aimed the camera of `sysid` since `turn`. */
export const lastAim = (sysid: number, turn: number) => turns.get(sysid) === turn;
