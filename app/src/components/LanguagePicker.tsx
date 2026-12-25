import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { setLanguage } from "../i18n";
import { Flag } from "./Flag";
import { LANGUAGES, languageMatches, type LangCode } from "../lib/language";

/**
 * What a key does in the list: close it, pick the marked language, or mark
 * another one; null for typing. A key it uses goes no further, so Escape
 * doesn't also close the drawer around it.
 */
export function pickerKey(e: Pick<KeyboardEvent, "key" | "preventDefault">, active: number, count: number): "close" | "pick" | number | null {
  const does =
    e.key === "Escape" ? "close" : e.key === "ArrowDown" ? Math.max(0, Math.min(active + 1, count - 1)) : e.key === "ArrowUp" ? Math.max(active - 1, 0) : e.key === "Enter" && active < count ? "pick" : null;
  if (does !== null) e.preventDefault();
  return does;
}

/** Language picker with search: a button that opens a filterable list of languages. */
export function LanguagePicker() {
  const { t, i18n } = useTranslation();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const root = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLUListElement>(null);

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

  // Keep the marked language in view when the arrow keys move past the edge.
  useEffect(() => {
    if (open) list.current?.querySelector("[data-active=true]")?.scrollIntoView({ block: "nearest" });
  }, [open, active, query]);

  const pick = (code: LangCode) => {
    setLanguage(code);
    setOpen(false);
  };

  const onKey = (e: React.KeyboardEvent) => {
    const does = pickerKey(e, active, shown.length);
    if (does === "close") setOpen(false);
    else if (does === "pick") pick(shown[active].code);
    else if (does !== null) setActive(does);
  };

  return (
    <div ref={root} className="relative w-full">
      <button
        type="button"
        className="input h-7 w-full text-xs flex items-center gap-2 text-start"
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => {
          setQuery("");
          setActive(LANGUAGES.indexOf(current));
          setOpen(!open);
        }}
      >
        <Flag code={current.flag} />
        <span className="truncate">{current.native}</span>
        <span className="ms-auto text-muted">{current.name}</span>
      </button>
      {open && (
        <div className="absolute end-0 z-50 mt-1 w-full min-w-56 rounded border border-line bg-panel shadow-lg">
          <input
            ref={input}
            className="input h-7 w-full text-xs rounded-b-none border-0 border-b border-line"
            placeholder={t("app.searchLanguages")}
            aria-label={t("app.searchLanguages")}
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setActive(0);
            }}
            onKeyDown={onKey}
          />
          <ul ref={list} role="listbox" className="max-h-64 overflow-auto py-1">
            {shown.length === 0 && <li className="px-2 py-1 text-xs text-muted">{t("app.noLanguageMatch")}</li>}
            {shown.map((l, i) => (
              <li
                key={l.code}
                role="option"
                aria-selected={l.code === current.code}
                data-active={i === active}
                className="flex cursor-pointer items-center gap-2 px-2 py-1 text-xs data-[active=true]:bg-raised"
                onMouseEnter={() => setActive(i)}
                onMouseDown={(e) => {
                  e.preventDefault();
                  pick(l.code);
                }}
              >
                <Flag code={l.flag} />
                <span>{l.native}</span>
                <span className="ms-auto text-muted">{l.name}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
