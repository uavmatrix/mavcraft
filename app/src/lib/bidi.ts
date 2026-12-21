// Right-to-left languages (Arabic, Hebrew) put "+86 m", "5 · 105 m" and "-3" in the wrong order: signs, spaces
// and units between numbers follow the sentence around them. These keep such a value reading left to right.
// In left-to-right languages they change nothing.

let rtl = false;

/** Called when the app's language changes (i18n.ts). */
export function setRtl(on: boolean) {
  rtl = on;
}

const LRI = "\u2066";
const PDI = "\u2069";

/** Right-to-left mark: invisible, and makes text without any letters of its own read right to left. */
const RLM = "\u200f";

const RTL_LETTER = /[\p{Script=Arabic}\p{Script=Hebrew}]/u;
/** Letters or a sign, not only digits: a plain number needs no help. */
const NEEDS_ISOLATE = /[^\d\s\p{Cc}]/u;

/** `s` as its own left-to-right island in right-to-left text. Text in a right-to-left script stays as it is. */
export function isolate(s: string): string {
  if (!rtl || !NEEDS_ISOLATE.test(s) || RTL_LETTER.test(s) || (s.startsWith(LRI) && s.endsWith(PDI))) return s;
  return LRI + s + PDI;
}

/** The arrow between an old and a new value, pointing the way the text reads. */
export function arrow(): string {
  return rtl ? `${RLM}←` : "→";
}
