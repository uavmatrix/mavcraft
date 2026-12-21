// Natural voice: alerts said with recorded clips instead of the system's
// text-to-speech. A voice pack maps normalised text to short MP3 clips:
// whole sentences for common callouts ("Mode Loiter", "Battery low, 25
// percent") and the pieces others are built from (each alert template's
// words, numbers, unit words). The packs are generated from phrases.json and
// the alerts.say strings (uavmatrix/mavcraft-plugins voices/gen.py, whose
// norm() must stay the same as the one here).
//
// English is bundled (public/voices/en); other languages come as voice packs
// from the plugin store and register here with addPack().
import i18n from "../../i18n";
import phrases from "./phrases.json";

export interface PackIndex {
  format: number;
  lang: string;
  voice: string;
  /** Display name of the voice ("Ava"). */
  name: string;
  /** norm(text) -> clip file, relative to the pack. */
  clips: Record<string, string>;
}

export interface VoicePack {
  index: PackIndex;
  /** The bytes of one clip file. */
  read: (file: string) => Promise<ArrayBuffer>;
  /** Where it came from: built in, or the plugin id. */
  source: "builtin" | string;
}

/** Lower case, single spaces, no punctuation or spaces at either end. */
export function norm(s: string): string {
  return s
    .normalize("NFC")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/^[\s\p{P}]+|[\s\p{P}]+$/gu, "");
}

/** A flight mode as said aloud ("ALT_HOLD" -> "Altitude hold"). */
export function spokenMode(mode: string): string {
  const m = (phrases.modes as Record<string, string>)[mode];
  if (m) return m;
  // Unknown mode: words, not underscores.
  return mode.replace(/_/g, " ").toLowerCase().replace(/^./, (c) => c.toUpperCase());
}

/** Loaded packs by source; a plugin's pack wins over the built-in one for its language. */
const packs = new Map<string, VoicePack>();
const listeners = new Set<() => void>();
const changed = () => {
  for (const l of listeners) l();
};

/** Adds (or replaces) a voice pack. */
export function addPack(p: VoicePack) {
  packs.set(p.source, p);
  changed();
}

/** Removes the pack from `source`. */
export function removePacks(source: string) {
  if (packs.delete(source)) changed();
}

export function onPacksChanged(cb: () => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

/** The pack for a language, if one is loaded (a plugin's before the built-in one). */
export function packFor(lang: string): VoicePack | undefined {
  let found: VoicePack | undefined;
  for (const p of packs.values()) {
    if (p.index.lang !== lang) continue;
    if (p.source !== "builtin") return p;
    found = p;
  }
  return found;
}

export function loadedPacks(): VoicePack[] {
  return [...packs.values()];
}

let builtin: Promise<void> | null = null;

/** Loads the bundled English voice once. Safe to call often. */
export function loadBuiltin(base = "/voices/en/"): Promise<void> {
  builtin ??= fetch(base + "voice.json")
    .then((r) => (r.ok ? (r.json() as Promise<PackIndex>) : Promise.reject(new Error(String(r.status)))))
    .then((index) =>
      addPack({
        index,
        source: "builtin",
        read: (file) => fetch(base + file).then((r) => (r.ok ? r.arrayBuffer() : Promise.reject(new Error(String(r.status))))),
      }),
    )
    .catch(() => {
      builtin = null; // try again next time
    });
  return builtin;
}

const VAR = /\{\{\s*(\w+)\s*\}\}/;

function template(lang: string, key: string): string | null {
  const own = i18n.getResource(lang, "translation", `alerts.say.${key}`);
  if (typeof own === "string") return own;
  const en = i18n.getResource("en", "translation", `alerts.say.${key}`);
  return typeof en === "string" ? en : null;
}

function pointWord(lang: string): string | null {
  const w = i18n.getResource(lang, "translation", "alerts.voicePoint") ?? i18n.getResource("en", "translation", "alerts.voicePoint");
  return typeof w === "string" ? w : null;
}

/**
 * Clips for a number: a whole clip when the pack has one, else thousands +
 * hundreds + 0-99 (packs carry 0-99, 100..900 and 1000..9000 to stay small),
 * one point word plus digits for decimals; up to 999,999 and negative ones
 * where the pack has "thousand" and "minus" (English).
 */
export function numberClips(p: PackIndex, lang: string, v: string): string[] | null {
  const t = v.trim();
  if (t.startsWith("-")) {
    const minus = p.clips[norm("minus")];
    const rest = minus ? numberClips(p, lang, t.slice(1)) : null;
    return rest ? [minus!, ...rest] : null;
  }
  const m = /^(\d+)(?:[.,](\d+))?$/.exec(t);
  if (!m) return null;
  const whole = Number(m[1]);
  const out: string[] = [];
  const add = (t: string) => {
    const f = p.clips[norm(t)];
    if (!f) return false;
    out.push(f);
    return true;
  };
  // Above 9999 (baud rates, mAh): the thousands like a number, then "thousand".
  if (whole > 9999) {
    if (whole > 999_999) return null;
    const head = numberClips(p, lang, String(Math.floor(whole / 1000)));
    if (!head || !add("thousand")) return null;
    out.unshift(...head);
    const rest = whole % 1000;
    if (rest) {
      const tail = numberClips(p, lang, String(rest));
      if (!tail) return null;
      out.push(...tail);
    }
  } else if (!add(String(whole))) {
    const th = Math.floor(whole / 1000) * 1000;
    const hu = Math.floor((whole - th) / 100) * 100;
    const rest = whole - th - hu;
    if (th && !add(String(th))) return null;
    if (hu && !add(String(hu))) return null;
    if (rest && !add(String(rest))) return null;
  }
  if (m[2]) {
    const pw = pointWord(lang);
    if (!pw || !add(pw)) return null;
    for (const d of m[2]) if (!add(d)) return null;
  }
  return out;
}

/**
 * The clips that say alert `key` with `vars` (already in spoken form: unit
 * words, spoken mode names), or null when the pack can't say all of it, so
 * the whole line goes to the system voice instead of mixing two voices.
 */
export function planAlert(pack: PackIndex, lang: string, key: string, vars: Record<string, string | number>, fullText: string): string[] | null {
  const whole = pack.clips[norm(fullText)];
  if (whole) return [whole];
  const tpl = template(lang, key);
  if (!tpl) return null;
  const parts = tpl.split(VAR);
  const out: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    if (i % 2 === 0) {
      const n = norm(parts[i]);
      if (!n) continue;
      const f = pack.clips[n];
      if (!f) return null;
      out.push(f);
    } else {
      const v = String(vars[parts[i]] ?? "");
      if (!norm(v)) continue;
      const nums = numberClips(pack, lang, v);
      if (nums) {
        out.push(...nums);
        continue;
      }
      const f = pack.clips[norm(v)];
      if (!f) return null;
      out.push(f);
    }
  }
  return out.length ? out : null;
}

/** Clips for a free text (an autopilot message): only a whole-line match. */
export function planText(pack: PackIndex, text: string): string[] | null {
  const f = pack.clips[norm(text)];
  return f ? [f] : null;
}
