// A calculated graph: type a formula on the log's fields ("ATT.DesRoll -
// ATT.Roll") and graph what it works out to. The core checks the formula
// against the open log while it is typed and says where a mistake is; a
// click on a field in the list puts its name in. Formulas can be kept for
// other logs, and a few ready-made ones are offered when the log has what
// they read.
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { BookOpen, Star, X } from "lucide-react";
import {
  api,
  closeFormula,
  FORMULA_EXAMPLES,
  formulaErrorText,
  keepFormula,
  plotFormula,
  useFormulaBar,
  useReview,
  useReviewPrefs,
  type FormulaChecked,
} from "../../../lib/review";

/** A formula to show how one looks; field names are the log's, not words to translate. */
const EXAMPLE = "ATT.DesRoll - ATT.Roll";
/** How long after the last key the formula is checked. */
const CHECK_MS = 140;

export function FormulaBar() {
  const { t } = useTranslation();
  const bar = useFormulaBar();
  const info = useReview((s) => s.info);
  const hasGraphs = useReview((s) => s.plotted.length > 0);
  const kept = useReviewPrefs((s) => s.formulas);
  const input = useRef<HTMLInputElement>(null);
  // What the core made of the text; `of` is the text it was asked about.
  const [checked, setChecked] = useState<{ of: string; res: FormulaChecked } | null>(null);
  const [own, setOwn] = useState(true);
  const text = bar.text.trim();
  const res = checked && checked.of === text ? checked.res : null;
  const ok = !!res && "ok" in res;
  // The core counts characters in the text without the spaces before it; the
  // spot and the character number are of the text as typed.
  const lead = [...bar.text].length - [...bar.text.trimStart()].length;
  const raw = res && "err" in res ? res.err : null;
  const err = raw && "at" in raw && lead ? { ...raw, at: raw.at + lead } : raw;

  // A field picked in the list, or a formula opened to change: the caret goes after it.
  useEffect(() => {
    const el = input.current;
    if (!el) return;
    el.focus({ preventScroll: true });
    const at = useFormulaBar.getState().caret;
    el.setSelectionRange(at, at);
  }, [bar.placed]);

  useEffect(() => {
    if (!text) return setChecked(null);
    let dead = false;
    const id = setTimeout(() => {
      api.formula([text]).then(
        (r) => !dead && r[0] && setChecked({ of: text, res: r[0] }),
        // The log was closed: nothing to say about the formula.
        () => !dead && setChecked(null),
      );
    }, CHECK_MS);
    return () => {
      dead = true;
      clearTimeout(id);
    };
  }, [text, info]);

  const add = () => {
    if (!ok) return;
    plotFormula(text, bar.editing, own);
    closeFormula();
  };
  const isKept = kept.includes(text);
  const caret = (el: HTMLInputElement) => useFormulaBar.setState({ caret: el.selectionStart ?? el.value.length });

  return (
    <div className="shrink-0 mx-2 mt-1 rounded border border-line bg-panel px-2 py-1.5 text-[11.5px]" data-formula-bar>
      <div className="flex items-center gap-1.5">
        <span className="num text-primary font-semibold text-[13px] leading-none">=</span>
        <input
          ref={input}
          className={`input flex-1 min-w-0 h-6 num text-[11.5px] ${err ? "border-bad/70" : ""}`}
          placeholder={EXAMPLE}
          aria-label={t("review.formula.tip")}
          aria-invalid={!!err}
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          value={bar.text}
          onChange={(e) => useFormulaBar.setState({ text: e.target.value, caret: e.target.selectionStart ?? e.target.value.length })}
          onSelect={(e) => caret(e.currentTarget)}
          onKeyDown={(e) => {
            if (e.key === "Enter") add();
            else if (e.key === "Escape") closeFormula();
            else return;
            e.preventDefault();
            e.stopPropagation();
          }}
        />
        {hasGraphs && !bar.editing && (
          <label className="flex items-center gap-1 text-muted whitespace-nowrap cursor-pointer" title={t("review.formula.ownTip")}>
            <input type="checkbox" className="accent-[var(--primary)]" checked={own} onChange={(e) => setOwn(e.target.checked)} />
            {t("review.formula.own")}
          </label>
        )}
        <button className="btn btn-primary h-6 px-2 text-[11px] whitespace-nowrap" disabled={!ok} onClick={add} data-formula-add>
          {t(bar.editing ? "review.formula.update" : "review.formula.add")}
        </button>
        <button
          className={`btn btn-ghost h-6 w-6 px-0 ${isKept ? "text-primary" : ""}`}
          title={t(isKept ? "review.formula.forget" : "review.formula.keep")}
          aria-label={t(isKept ? "review.formula.forget" : "review.formula.keep")}
          aria-pressed={isKept}
          disabled={!ok && !isKept}
          onClick={() => keepFormula(text, !isKept)}
        >
          <Star size={12} fill={isKept ? "currentColor" : "none"} />
        </button>
        <FormulaList />
        <button className="btn btn-ghost h-6 w-6 px-0" title={t("common.close")} aria-label={t("common.close")} onClick={() => closeFormula()}>
          <X size={12} />
        </button>
      </div>
      <div className={`mt-1 min-h-[16px] leading-4 text-[11px] ${err ? "text-bad" : "text-dim"}`} role={err ? "alert" : undefined} data-formula-state>
        {err ? (
          <>
            {formulaErrorText(err)}
            {"at" in err && <ErrorSpot text={bar.text} at={err.at} />}
          </>
        ) : ok && "ok" in res! ? (
          t("review.formula.reads", { what: [...res.ok.fields, ...res.ok.params.map((p) => `$${p}`)].join(", ") })
        ) : (
          t("review.formula.hint", { example: EXAMPLE })
        )}
      </div>
    </div>
  );
}

/** The formula around a mistake, with the spot underlined. */
function ErrorSpot({ text, at }: { text: string; at: number }) {
  // Positions count characters, as the core does, not UTF-16 units.
  const chars = [...text];
  if (at > chars.length) return null;
  const from = Math.max(0, at - 14);
  return (
    <span className="ms-2 num text-muted">
      {from > 0 && "…"}
      {chars.slice(from, at).join("")}
      <span className="text-bad underline decoration-2 underline-offset-2">{chars[at] ?? " "}</span>
      {chars.slice(at + 1, at + 10).join("")}
      {at + 10 < chars.length && "…"}
    </span>
  );
}

/** Kept formulas, the ready-made ones this log can work out, and what can be written in a formula. */
function FormulaList() {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const kept = useReviewPrefs((s) => s.formulas);
  const info = useReview((s) => s.info);
  // Which of the listed formulas this log can work out.
  const [usable, setUsable] = useState<Set<string>>(new Set());
  useEffect(() => {
    if (!open) return;
    const down = (e: PointerEvent) => !box.current?.contains(e.target as Node) && setOpen(false);
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      setOpen(false);
    };
    window.addEventListener("pointerdown", down, true);
    window.addEventListener("keydown", key, true);
    return () => {
      window.removeEventListener("pointerdown", down, true);
      window.removeEventListener("keydown", key, true);
    };
  }, [open]);
  useEffect(() => {
    if (!open) return;
    let dead = false;
    const all = [...kept, ...FORMULA_EXAMPLES.flatMap((e) => e.formulas)];
    api.formula(all).then(
      (r) => !dead && setUsable(new Set(all.filter((_, i) => r[i] && "ok" in r[i]))),
      () => !dead && setUsable(new Set()),
    );
    return () => {
      dead = true;
    };
  }, [open, kept, info]);
  const pick = (f: string) => {
    useFormulaBar.setState((s) => ({ text: f, caret: f.length, placed: s.placed + 1 }));
    setOpen(false);
  };
  const examples = FORMULA_EXAMPLES.map((e) => ({ id: e.id, formula: e.formulas.find((f) => usable.has(f)) })).filter((e) => e.formula);
  const head = "px-2.5 pt-2 pb-0.5 text-[10px] uppercase tracking-wide text-dim";
  const row = "w-full flex items-baseline gap-2 px-2.5 py-[3px] text-start hover:bg-raised disabled:opacity-45 disabled:hover:bg-transparent";
  return (
    <div ref={box} className="relative">
      <button className="btn btn-ghost h-6 w-6 px-0" title={t("review.formula.list")} aria-label={t("review.formula.list")} aria-expanded={open} onClick={() => setOpen(!open)} data-formula-list>
        <BookOpen size={12} />
      </button>
      {open && (
        <div className="absolute end-0 top-7 z-30 w-[min(440px,86vw)] max-h-[min(460px,70vh)] overflow-y-auto rounded-md border border-line bg-panel shadow-lg pb-2 text-[11px] leading-[17px]">
          {kept.length > 0 && (
            <>
              <div className={head}>{t("review.formula.kept")}</div>
              {kept.map((f) => (
                <div key={f} className="flex items-center">
                  <button className={`${row} num min-w-0`} disabled={!usable.has(f)} title={usable.has(f) ? f : t("review.formula.notHere")} onClick={() => pick(f)}>
                    <span className="truncate">{f}</span>
                  </button>
                  <button className="shrink-0 px-2 text-dim hover:text-fg" title={t("review.formula.forget")} aria-label={t("review.formula.forget")} onClick={() => keepFormula(f, false)}>
                    <X size={11} />
                  </button>
                </div>
              ))}
            </>
          )}
          {examples.length > 0 && (
            <>
              <div className={head}>{t("review.formula.ready")}</div>
              {examples.map((e) => (
                <button key={e.id} className={row} onClick={() => pick(e.formula!)}>
                  <span className="shrink-0 w-[34%] truncate">{t(`review.formula.example.${e.id}`)}</span>
                  <span className="num text-muted truncate">{e.formula}</span>
                </button>
              ))}
            </>
          )}
          <div className={head}>{t("review.formula.how")}</div>
          {(["fields", "maths", "funcs", "angles", "time", "smooth", "param", "pick"] as const).map((k) => (
            <div key={k} className="px-2.5 text-muted">
              {t(`review.formula.help.${k}`)}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
