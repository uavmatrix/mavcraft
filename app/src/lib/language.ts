// The UI languages, and how the first-run language is picked. The choice the
// user makes in Settings is saved and always wins over the system language.

export const LANGUAGES = [
  { code: "en", name: "English" },
  { code: "es", name: "Español" },
  { code: "it", name: "Italiano" },
  { code: "nl", name: "Nederlands" },
  { code: "pl", name: "Polski" },
  { code: "pt", name: "Português" },
  { code: "ru", name: "Русский" },
  { code: "tr", name: "Türkçe" },
  { code: "zh-Hans", name: "简体中文" },
  { code: "zh-Hant", name: "繁體中文" },
] as const;

export type LangCode = (typeof LANGUAGES)[number]["code"];

export const LANGUAGE_KEY = "mavcraft.language";

export function isLangCode(v: unknown): v is LangCode {
  return LANGUAGES.some((l) => l.code === v);
}

/**
 * Map one BCP 47 tag (for example "zh-TW", "pt-BR" or "fr-FR") to a supported
 * UI language, or null when none fits. Chinese: Taiwan, Hong Kong and Macau,
 * and Hant tags, give Traditional. Other Chinese (mainland, Singapore,
 * Malaysia and bare "zh") gives Simplified. Other languages match on their
 * primary subtag.
 */
export function matchLanguage(tag: string | null | undefined): LangCode | null {
  if (!tag) return null;
  const t = tag.toLowerCase().replace(/_/g, "-");
  const base = t.split("-")[0];
  if (base === "zh") {
    if (t.startsWith("zh-hant") || /^zh-(tw|hk|mo)(-|$)/.test(t)) return "zh-Hant";
    return "zh-Hans";
  }
  const hit = LANGUAGES.find((l) => l.code === base);
  return hit ? hit.code : null;
}

/**
 * The language to start in: the saved choice if there is one, else the first
 * system language that has a locale, else English.
 */
export function initialLanguage(saved: string | null | undefined, systemLangs: readonly string[] | null | undefined): LangCode {
  if (isLangCode(saved)) return saved;
  for (const tag of systemLangs ?? []) {
    const m = matchLanguage(tag);
    if (m) return m;
  }
  return "en";
}
