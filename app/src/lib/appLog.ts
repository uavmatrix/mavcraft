// The live app log viewer (Tools > App log, also in a window of its own): the
// core keeps the newest lines in memory (diag_recent); the viewer polls them
// and keeps its own longer tail, so a log window left open during a flight
// holds more than the core's last few hundred lines.

/** How many lines the viewer keeps. */
export const APP_LOG_KEEP = 5000;

export type AppLogLevel = "error" | "warn" | "info" | "debug";

/** What the level filter shows: everything, or from a level up. */
export type AppLogFilter = "all" | "info" | "warn" | "error";

/** "2026-12-11 15:47:34 WARN  mavcraft::link: text" → "warn". Lines without a level (a wrapped stack) are "info". */
export function lineLevel(line: string): AppLogLevel {
  const m = /^\S+ \S+ (ERROR|WARN|INFO|DEBUG|TRACE)\b/.exec(line);
  if (!m) return "info";
  return m[1] === "ERROR" ? "error" : m[1] === "WARN" ? "warn" : m[1] === "INFO" ? "info" : "debug";
}

const RANK: Record<AppLogLevel, number> = { debug: 0, info: 1, warn: 2, error: 3 };
const MIN: Record<AppLogFilter, number> = { all: 0, info: 1, warn: 2, error: 3 };

/** The lines the filter and search keep. Search is plain text, any case. */
export function filterLines(lines: readonly string[], filter: AppLogFilter, search: string): string[] {
  const q = search.trim().toLowerCase();
  const min = MIN[filter];
  return lines.filter((l) => RANK[lineLevel(l)] >= min && (!q || l.toLowerCase().includes(q)));
}

/**
 * Add a fresh batch of the newest lines (oldest first) to what the viewer
 * already has. The batch overlaps the end of `prev`; only the lines after the
 * overlap are new. With no overlap (the viewer was paused longer than the
 * core keeps lines), the batch is appended whole.
 */
export function mergeTail(prev: readonly string[], next: readonly string[], keep = APP_LOG_KEEP): string[] {
  if (prev.length === 0) return next.slice(-keep);
  if (next.length === 0) return prev as string[];
  // The longest end of prev that is also a start of next.
  const max = Math.min(prev.length, next.length);
  let overlap = 0;
  for (let k = max; k > 0; k--) {
    let same = true;
    for (let i = 0; i < k; i++) {
      if (prev[prev.length - k + i] !== next[i]) {
        same = false;
        break;
      }
    }
    if (same) {
      overlap = k;
      break;
    }
  }
  const added = next.slice(overlap);
  if (added.length === 0) return prev as string[];
  const out = prev.concat(added);
  return out.length > keep ? out.slice(out.length - keep) : out;
}
