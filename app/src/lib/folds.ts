// Collapsible settings sections ("folds"). A section starts closed unless it
// is its drawer's first one or holds flight controls (defaultOpen); once the user opens or closes it,
// that choice is remembered across restarts. Ids are scoped by drawer
// ("map.base", "video.source"…), so one drawer's Collapse all / Expand all
// only touches its own sections.
import { definePrefs } from "./prefs";

export const useFolds = definePrefs("folds", { open: {} as Record<string, boolean> });

/** Fold ids on screen now, with their default state. */
const mounted = new Map<string, boolean>();

export function registerFold(id: string, defaultOpen = false): () => void {
  mounted.set(id, defaultOpen);
  return () => {
    mounted.delete(id);
  };
}

export const foldOpen = (open: Record<string, boolean>, id: string, defaultOpen = false) => open[id] ?? defaultOpen;

export const isFoldOpen = (id: string) => foldOpen(useFolds.getState().open, id, mounted.get(id) ?? false);

export function setFold(id: string, open: boolean) {
  const cur = useFolds.getState().open;
  if (cur[id] === open) return;
  useFolds.getState().set({ open: { ...cur, [id]: open } });
}

export const toggleFold = (id: string) => setFold(id, !isFoldOpen(id));

/** Open or close every fold of one drawer (ids starting with `scope.`). */
export function setAllFolds(scope: string, open: boolean) {
  const next = { ...useFolds.getState().open };
  for (const id of mounted.keys()) if (id.startsWith(scope + ".")) next[id] = open;
  // Remembered sections that aren't on screen now follow too.
  for (const id of Object.keys(next)) if (id.startsWith(scope + ".")) next[id] = open;
  useFolds.getState().set({ open: next });
}
