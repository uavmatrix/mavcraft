import i18n from "../i18n";

/**
 * The language to format dates, times and numbers in: the app's own, never the
 * system's. Arabic gets the digits 0-9 that the rest of the app shows.
 */
export function locale(): string {
  return i18n.language === "ar" ? "ar-u-nu-latn" : i18n.language;
}
