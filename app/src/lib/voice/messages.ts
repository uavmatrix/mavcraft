// Autopilot messages (STATUSTEXT) said with recorded clips. messages.json
// holds every message format ArduPilot and PX4 send, from their source
// (scripts/voice-messages.py): literal pieces with numbers and texts between
// them. The packs record each piece, so "PreArm: GPS 1: Bad fix" is said as
// "PreArm" + "GPS" + "1" + "Bad fix" even though nobody recorded that line.
import { norm, numberClips, spokenMode, type PackIndex } from "./clips";

/** A literal piece, or 1 = number, 2 = text, 3 = hex (never said). */
export type Part = string | 1 | 2 | 3;

interface Compiled {
  re: RegExp;
  parts: Part[];
}

let compiled: Compiled[] | null = null;
let loading: Promise<void> | null = null;

// Spaces in a format are at least one space in the message; next to a value, any.
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+");

/** Builds the matchers for a list of patterns (exported for tests). */
export function compile(patterns: Part[][]): Compiled[] {
  return patterns.map((parts) => {
    const src = parts
      .map((p) => (p === 1 ? "\\s*(-?\\d+(?:[.,]\\d+)?)\\s*" : p === 2 ? "\\s*(.+?)\\s*" : p === 3 ? "\\s*(?:0x)?([0-9a-fA-F]+)\\s*" : esc(p)))
      .join("");
    return { re: new RegExp(`^\\s*${src}\\s*$`, "i"), parts };
  });
}

/** Loads messages.json (once, in its own chunk). */
export function loadMessages(): Promise<void> {
  loading ??= import("./messages.json").then((m) => {
    compiled = compile((m.default as { patterns: Part[][] }).patterns);
  });
  return loading;
}

/** For tests: use these patterns instead of messages.json. */
export function setPatterns(patterns: Part[][]) {
  compiled = compile(patterns);
  loading = Promise.resolve();
}

export const messagesReady = () => compiled !== null;

/** A text inside a message: its own clip, a mode name, a number, or another pattern. */
function planPart(pack: PackIndex, lang: string, text: string, depth: number): string[] | null {
  const n = norm(text);
  if (!n) return [];
  // "-3": norm() drops the sign, so the clip for 3 must not be used.
  if (/^\s*-\s*\d/.test(text)) return numberClips(pack, lang, text);
  const whole = pack.clips[n];
  if (whole) return [whole];
  const num = numberClips(pack, lang, text);
  if (num) return num;
  // A flight mode by its name ("LAND", "Land") as the voice says it.
  const mode = pack.clips[norm(spokenMode(text.trim().toUpperCase().replace(/\s+/g, "_")))];
  if (mode) return [mode];
  return depth < 3 ? planPatterns(pack, lang, text, depth + 1) : null;
}

function planPatterns(pack: PackIndex, lang: string, text: string, depth: number): string[] | null {
  if (!compiled) return null;
  for (const c of compiled) {
    const m = c.re.exec(text);
    if (!m) continue;
    const out: string[] = [];
    let g = 1;
    let ok = true;
    for (const p of c.parts) {
      if (typeof p === "string") {
        const n = norm(p);
        if (!n) continue;
        const f = pack.clips[n];
        if (!f) {
          ok = false;
          break;
        }
        out.push(f);
        continue;
      }
      const v = m[g++];
      if (p === 3) {
        ok = false;
        break;
      }
      const sub = planPart(pack, lang, v, depth);
      if (!sub) {
        ok = false;
        break;
      }
      out.push(...sub);
    }
    if (ok && out.length) return out;
  }
  return null;
}

/**
 * The clips that say an autopilot message, or null when the pack can't say
 * all of it (then the whole line goes to another voice).
 */
export function planMessage(pack: PackIndex, lang: string, text: string): string[] | null {
  const whole = pack.clips[norm(text)];
  if (whole) return [whole];
  return planPatterns(pack, lang, text, 0);
}
