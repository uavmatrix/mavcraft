// The UI languages, and how the first-run language is picked. The choice the
// user makes in Settings is saved and always wins over the system language.

export const LANGUAGES = [
  { code: "en", name: "English" },
  { code: "zh-Hans", name: "简体中文" },
  { code: "zh-Hant", name: "繁體中文" },
] as const;

export type LangCode = (typeof LANGUAGES)[number]["code"];

export const LANGUAGE_KEY = "oxide.language";

export function isLangCode(v: unknown): v is LangCode {
  return LANGUAGES.some((l) => l.code === v);
}

/**
 * Map one BCP 47 tag (for example "zh-TW" or "fr-FR") to a supported UI
 * language, or null when none fits. Traditional Chinese is used for Taiwan,
 * Hong Kong and Macau, and for explicit Hant tags. Other Chinese (mainland,
 * Singapore, Malaysia and bare "zh") gets Simplified.
 */
export function matchLanguage(tag: string | null | undefined): LangCode | null {
  if (!tag) return null;
  const t = tag.toLowerCase().replace(/_/g, "-");
  if (t === "en" || t.startsWith("en-")) return "en";
  if (t === "zh" || t.startsWith("zh-")) {
    if (t.startsWith("zh-hant") || /^zh-(tw|hk|mo)(-|$)/.test(t)) return "zh-Hant";
    return "zh-Hans";
  }
  return null;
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
