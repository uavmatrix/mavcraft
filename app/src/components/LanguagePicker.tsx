import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { setLanguage } from "../i18n";
import { LANGUAGES, languageMatches, type LangCode } from "../lib/language";

/** Language picker with search: a button that opens a filterable list of languages. */
export function LanguagePicker() {
  const { t, i18n } = useTranslation();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const root = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);

  const current = LANGUAGES.find((l) => l.code === i18n.language) ?? LANGUAGES[0];
  const shown = useMemo(() => LANGUAGES.filter((l) => languageMatches(l, query)), [query]);

  useEffect(() => {
    if (!open) return;
    input.current?.focus();
    const onDown = (e: MouseEvent) => {
      if (root.current && !root.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [open]);

  useEffect(() => setActive(0), [query, open]);

  const pick = (code: LangCode) => {
    setLanguage(code);
    setOpen(false);
    setQuery("");
  };

  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") {
      setOpen(false);
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      setActive((a) => Math.min(a + 1, shown.length - 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActive((a) => Math.max(a - 1, 0));
    } else if (e.key === "Enter" && shown[active]) {
      e.preventDefault();
      pick(shown[active].code);
    }
  };

  return (
    <div ref={root} className="relative w-full">
      <button
        type="button"
        className="input h-7 w-full text-xs flex items-center justify-between gap-2 text-left"
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
      >
        <span className="truncate">{current.native}</span>
        <span className="text-muted">{current.name}</span>
      </button>
      {open && (
        <div className="absolute right-0 z-50 mt-1 w-full min-w-56 rounded border border-line bg-panel shadow-lg">
          <input
            ref={input}
            className="input h-7 w-full text-xs rounded-b-none border-0 border-b border-line"
            placeholder={t("app.searchLanguages")}
            aria-label={t("app.searchLanguages")}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={onKey}
          />
          <ul role="listbox" className="max-h-64 overflow-auto py-1">
            {shown.length === 0 && <li className="px-2 py-1 text-xs text-muted">{t("app.noLanguageMatch")}</li>}
            {shown.map((l, i) => (
              <li
                key={l.code}
                role="option"
                aria-selected={l.code === current.code}
                data-active={i === active}
                className="flex cursor-pointer items-center justify-between gap-2 px-2 py-1 text-xs data-[active=true]:bg-raised"
                onMouseEnter={() => setActive(i)}
                onMouseDown={(e) => {
                  e.preventDefault();
                  pick(l.code);
                }}
              >
                <span>{l.native}</span>
                <span className="text-muted">{l.name}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
