// Collapsible settings sections ("folds"). Every section starts collapsed;
// which ones the user opened is remembered across restarts. Ids are scoped by
// drawer ("map.base", "map.3d"…), so one drawer's Collapse all / Expand all
// only touches its own sections.
import { definePrefs } from "./prefs";

export const useFolds = definePrefs("folds", {
  open: {} as Record<string, boolean>,
});

/** Fold ids currently on screen, so Expand all knows what to open. */
const mounted = new Set<string>();

export function registerFold(id: string): () => void {
  mounted.add(id);
  return () => mounted.delete(id);
}

export const isFoldOpen = (id: string) => !!useFolds.getState().open[id];

export function setFold(id: string, open: boolean) {
  const cur = useFolds.getState().open;
  if (!!cur[id] === open) return;
  const next = { ...cur };
  if (open) next[id] = true;
  else delete next[id];
  useFolds.getState().set({ open: next });
}

export const toggleFold = (id: string) => setFold(id, !isFoldOpen(id));

/** Open or close every mounted fold whose id starts with `scope.`. */
export function setAllFolds(scope: string, open: boolean) {
  const next = { ...useFolds.getState().open };
  for (const id of mounted) {
    if (!id.startsWith(scope + ".")) continue;
    if (open) next[id] = true;
    else delete next[id];
  }
  // Also close remembered ones that are not on screen right now.
  if (!open)
    for (const id of Object.keys(next))
      if (id.startsWith(scope + ".")) delete next[id];
  useFolds.getState().set({ open: next });
}
