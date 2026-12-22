// "2 hours ago", "yesterday": how long ago something was, in the app's language.
import { locale } from "./locale";

const STEPS: [Intl.RelativeTimeFormatUnit, number][] = [
  ["year", 365 * 86400],
  ["month", 30 * 86400],
  ["week", 7 * 86400],
  ["day", 86400],
  ["hour", 3600],
  ["minute", 60],
];

/** `ms` since epoch, as seen at `now`. Under a minute, and a clock that is behind, is "now". Days go by the calendar: "yesterday" is the day before. */
export function ago(ms: number, now = Date.now(), lang = locale()): string {
  const f = new Intl.RelativeTimeFormat(lang, { numeric: "auto" });
  const day = (x: number) => {
    const d = new Date(x);
    return Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / 86_400_000;
  };
  const s = Math.max(0, (now - ms) / 1000);
  const days = day(now) - day(ms);
  // Late last night is hours ago, not yet "yesterday".
  if (s >= 12 * 3600 && days >= 1 && days < 7) return f.format(-days, "day");
  for (const [unit, len] of STEPS) if (s >= len && !(unit === "day" && days < 1)) return f.format(-Math.floor(s / len), unit);
  return f.format(0, "second");
}

/** "38 min", "1 hr 12 min": how long something took, in the app's language. */
export function took(seconds: number, lang = locale()): string {
  const unit = (n: number, u: "hour" | "minute") => new Intl.NumberFormat(lang, { style: "unit", unit: u, unitDisplay: "short" }).format(n);
  const min = Math.round(seconds / 60);
  if (min < 1) return `<${unit(1, "minute")}`;
  return [min >= 60 && unit(Math.floor(min / 60), "hour"), min % 60 > 0 && unit(min % 60, "minute")].filter(Boolean).join(" ");
}
