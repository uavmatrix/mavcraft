// Parameter values the user chose to stage from an assistant card. The
// Params page picks them up as unsaved edits (marked "from assistant"); only
// its own Write button sends them to the vehicle, the same as a typed edit.
import { create } from "zustand";

interface StageStore {
  /** name -> value waiting to be put into the Params page's edits. */
  pending: Record<string, number>;
  /** Names whose current edit came from the assistant (for the chip). */
  fromAssistant: Record<string, true>;
  set: (p: Partial<StageStore>) => void;
}

export const useParamStage = create<StageStore>((set) => ({ pending: {}, fromAssistant: {}, set: (p) => set(p) }));

export function stageParam(name: string, value: number) {
  const s = useParamStage.getState();
  s.set({ pending: { ...s.pending, [name]: value }, fromAssistant: { ...s.fromAssistant, [name]: true } });
}

/** Take the waiting values (the Params page calls this). */
export function takeStaged(): Record<string, number> {
  const s = useParamStage.getState();
  const out = s.pending;
  if (Object.keys(out).length) s.set({ pending: {} });
  return out;
}

export function forgetStaged(name?: string) {
  const s = useParamStage.getState();
  if (!name) return s.set({ pending: {}, fromAssistant: {} });
  const { [name]: _a, ...pending } = s.pending;
  const { [name]: _b, ...fromAssistant } = s.fromAssistant;
  s.set({ pending, fromAssistant });
}
