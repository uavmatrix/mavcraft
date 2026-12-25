// The UI languages, and how the first-run language is picked. The choice the
// user makes in Settings is saved and always wins over the system language.

export const LANGUAGES = [
  { code: "en", flag: "gb", name: "English", native: "English" },
  { code: "es", flag: "es", name: "Spanish", native: "Español" },
  { code: "fr", flag: "fr", name: "French", native: "Français" },
  { code: "de", flag: "de", name: "German", native: "Deutsch" },
  { code: "it", flag: "it", name: "Italian", native: "Italiano" },
  { code: "nl", flag: "nl", name: "Dutch", native: "Nederlands" },
  { code: "pl", flag: "pl", name: "Polish", native: "Polski" },
  { code: "pt", flag: "br", name: "Portuguese", native: "Português" },
  { code: "fi", flag: "fi", name: "Finnish", native: "Suomi" },
  { code: "ru", flag: "ru", name: "Russian", native: "Русский" },
  { code: "uk", flag: "ua", name: "Ukrainian", native: "Українська" },
  { code: "tr", flag: "tr", name: "Turkish", native: "Türkçe" },
  { code: "hi", flag: "in", name: "Hindi", native: "हिन्दी" },
  { code: "th", flag: "th", name: "Thai", native: "ไทย" },
  { code: "vi", flag: "vn", name: "Vietnamese", native: "Tiếng Việt" },
  { code: "id", flag: "id", name: "Indonesian", native: "Bahasa Indonesia" },
  { code: "ms", flag: "my", name: "Malay", native: "Bahasa Melayu" },
  { code: "fil", flag: "ph", name: "Filipino", native: "Filipino" },
  { code: "ja", flag: "jp", name: "Japanese", native: "日本語" },
  { code: "ko", flag: "kr", name: "Korean", native: "한국어" },
  { code: "sv", flag: "se", name: "Swedish", native: "Svenska" },
  { code: "da", flag: "dk", name: "Danish", native: "Dansk" },
  { code: "nb", flag: "no", name: "Norwegian", native: "Norsk bokmål" },
  { code: "cs", flag: "cz", name: "Czech", native: "Čeština" },
  { code: "sk", flag: "sk", name: "Slovak", native: "Slovenčina" },
  { code: "hu", flag: "hu", name: "Hungarian", native: "Magyar" },
  { code: "ro", flag: "ro", name: "Romanian", native: "Română" },
  { code: "bg", flag: "bg", name: "Bulgarian", native: "Български" },
  { code: "hr", flag: "hr", name: "Croatian", native: "Hrvatski" },
  { code: "sr-Latn", flag: "rs", name: "Serbian", native: "Srpski" },
  { code: "lt", flag: "lt", name: "Lithuanian", native: "Lietuvių" },
  { code: "el", flag: "gr", name: "Greek", native: "Ελληνικά" },
  { code: "he", flag: "il", name: "Hebrew", native: "עברית" },
  { code: "ar", flag: "sa", name: "Arabic", native: "العربية" },
  { code: "zh-Hans", flag: "cn", name: "Chinese (Simplified)", native: "简体中文" },
  { code: "zh-Hant", flag: "tw", name: "Chinese (Traditional)", native: "繁體中文" },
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
