// Parameter values the user chose to stage from an assistant card. The
// Params page picks them up as unsaved edits (marked "from assistant"); only
// its own Write button sends them to the vehicle, the same as a typed edit.
// Each value is bound to the vehicle it was checked against: it is never
// put into the edits of another vehicle, and leaves them when the vehicle
// changes.
import { create } from "zustand";

interface StageStore {
  /** name -> value waiting to be put into the Params page's edits, and its vehicle. */
  pending: Record<string, { value: number; vehicle: string }>;
  /** Names whose current edit came from the assistant -> the vehicle it is for. */
  fromAssistant: Record<string, string>;
  /** Names proposed by a plugin rather than the assistant -> the plugin's name (shown on the edit). */
  sources: Record<string, string>;
  set: (p: Partial<StageStore>) => void;
}

export const useParamStage = create<StageStore>((set) => ({ pending: {}, fromAssistant: {}, sources: {}, set: (p) => set(p) }));

/** Stage a value; `source` names the plugin that proposed it (none: the assistant). */
export function stageParam(name: string, value: number, vehicle: string, source?: string) {
  const s = useParamStage.getState();
  const { [name]: _old, ...sources } = s.sources;
  s.set({ pending: { ...s.pending, [name]: { value, vehicle } }, fromAssistant: { ...s.fromAssistant, [name]: vehicle }, sources: source ? { ...sources, [name]: source } : sources });
}

/** Take the waiting values for this vehicle (the Params page calls this); others are dropped. */
export function takeStaged(vehicle: string | null): Record<string, number> {
  const s = useParamStage.getState();
  const out: Record<string, number> = {};
  const fromAssistant = { ...s.fromAssistant };
  for (const [name, p] of Object.entries(s.pending)) {
    if (vehicle !== null && p.vehicle === vehicle) out[name] = p.value;
    else if (fromAssistant[name] === p.vehicle) delete fromAssistant[name];
  }
  if (Object.keys(s.pending).length) s.set({ pending: {}, fromAssistant });
  return out;
}

export function forgetStaged(name?: string) {
  const s = useParamStage.getState();
  if (!name) return s.set({ pending: {}, fromAssistant: {}, sources: {} });
  const { [name]: _a, ...pending } = s.pending;
  const { [name]: _b, ...fromAssistant } = s.fromAssistant;
  const { [name]: _c, ...sources } = s.sources;
  s.set({ pending, fromAssistant, sources });
}
