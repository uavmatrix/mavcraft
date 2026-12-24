// The UI languages, and how the first-run language is picked. The choice the
// user makes in Settings is saved and always wins over the system language.

export const LANGUAGES = [
  { code: "en", name: "English", native: "English" },
  { code: "es", name: "Spanish", native: "Español" },
  { code: "fr", name: "French", native: "Français" },
  { code: "de", name: "German", native: "Deutsch" },
  { code: "it", name: "Italian", native: "Italiano" },
  { code: "nl", name: "Dutch", native: "Nederlands" },
  { code: "pl", name: "Polish", native: "Polski" },
  { code: "pt", name: "Portuguese", native: "Português" },
  { code: "fi", name: "Finnish", native: "Suomi" },
  { code: "ru", name: "Russian", native: "Русский" },
  { code: "uk", name: "Ukrainian", native: "Українська" },
  { code: "tr", name: "Turkish", native: "Türkçe" },
  { code: "hi", name: "Hindi", native: "हिन्दी" },
  { code: "th", name: "Thai", native: "ไทย" },
  { code: "vi", name: "Vietnamese", native: "Tiếng Việt" },
  { code: "id", name: "Indonesian", native: "Bahasa Indonesia" },
  { code: "ms", name: "Malay", native: "Bahasa Melayu" },
  { code: "fil", name: "Filipino", native: "Filipino" },
  { code: "ja", name: "Japanese", native: "日本語" },
  { code: "ko", name: "Korean", native: "한국어" },
  { code: "sv", name: "Swedish", native: "Svenska" },
  { code: "da", name: "Danish", native: "Dansk" },
  { code: "nb", name: "Norwegian", native: "Norsk bokmål" },
  { code: "cs", name: "Czech", native: "Čeština" },
  { code: "sk", name: "Slovak", native: "Slovenčina" },
  { code: "hu", name: "Hungarian", native: "Magyar" },
  { code: "ro", name: "Romanian", native: "Română" },
  { code: "bg", name: "Bulgarian", native: "Български" },
  { code: "hr", name: "Croatian", native: "Hrvatski" },
  { code: "sr-Latn", name: "Serbian", native: "Srpski" },
  { code: "lt", name: "Lithuanian", native: "Lietuvių" },
  { code: "el", name: "Greek", native: "Ελληνικά" },
  { code: "he", name: "Hebrew", native: "עברית" },
  { code: "ar", name: "Arabic", native: "العربية" },
  { code: "zh-Hans", name: "Chinese (Simplified)", native: "简体中文" },
  { code: "zh-Hant", name: "Chinese (Traditional)", native: "繁體中文" },
] as const;

/** Languages written right to left: the document direction is set to rtl for them. */
export const RTL_LANGUAGES: readonly LangCode[] = ["he", "ar"];

export function isRtl(code: string): boolean {
  return (RTL_LANGUAGES as readonly string[]).includes(code);
}

export type LangCode = (typeof LANGUAGES)[number]["code"];

/** Does a language match the search text? Checks the native name, the English name and the code. */
export function languageMatches(l: (typeof LANGUAGES)[number], query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return [l.native, l.name, l.code].some((v) => v.toLowerCase().includes(q));
}


export const LANGUAGE_KEY = "mavcraft.language";

export function isLangCode(v: unknown): v is LangCode {
  return LANGUAGES.some((l) => l.code === v);
}

/**
 * Map one BCP 47 tag (for example "zh-TW", "pt-BR" or "fr-FR") to a supported
 * UI language, or null when none fits. Chinese: Taiwan, Hong Kong and Macau,
 * and Hant tags, give Traditional. Other Chinese (mainland, Singapore,
 * Malaysia and bare "zh") gives Simplified. Norwegian ("no", "nb", and
 * Nynorsk "nn", which reads Bokmål fine) gives Bokmål. Serbian is written in
 * Latin script here, for "sr" tags of either script ("sh" is the old tag for
 * it). Other languages match on their primary subtag.
 */
export function matchLanguage(tag: string | null | undefined): LangCode | null {
  if (!tag) return null;
  const t = tag.toLowerCase().replace(/_/g, "-");
  const base = t.split("-")[0];
  if (base === "zh") {
    if (t.startsWith("zh-hant") || /^zh-(tw|hk|mo)(-|$)/.test(t)) return "zh-Hant";
    return "zh-Hans";
  }
  if (base === "no" || base === "nn") return "nb";
  if (base === "sr" || base === "sh") return "sr-Latn";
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
