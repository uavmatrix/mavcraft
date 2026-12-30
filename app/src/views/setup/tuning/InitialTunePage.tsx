// Setup > Tuning > Initial tune: starting values for a new multicopter from
// its propeller size and battery, shown next to the vehicle's own values.
// The ticked ones go through the tuning review like any other tuning edit.
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { ArrowRight, Calculator, Check, Info } from "lucide-react";
import { SectionTitle } from "../../../components/ParamControls";
import {
  afterHover,
  hoverWait,
  changed,
  CHEMISTRY,
  DEFAULT_INPUTS,
  inputErrors,
  suggest,
  tunePrefix,
  type Chemistry,
  type Suggestion,
  type SuggestionGroup,
  type TuneInputs,
} from "../../../lib/initialTune";
import { definePrefs } from "../../../lib/prefs";
import { useApp } from "../../../lib/store";
import { discard, edit, openReview, useTune } from "../../../lib/tuneStore";
import { paramValue } from "../../../lib/paramNames";
import { defFor, pctChange, shownValue } from "../../../lib/tuning";
import { Lead } from "../common";
import { PendingBar, ReviewDialog } from "./TuneControls";
import { isolate } from "../../../lib/bidi";

const usePrefs = definePrefs<TuneInputs>("initialTune", DEFAULT_INPUTS);

const GROUPS: SuggestionGroup[] = ["filters", "accel", "motors", "battery", "safety"];
const CHEMISTRIES: Chemistry[] = ["lipo", "lipohv", "liion", "custom"];

/** What this page staged last, so unticked rows don't stay staged after a cancelled review. */
let staged = new Set<string>();

/** Stage the ticked suggestions and open the review. */
function stage(list: Suggestion[]) {
  const names = new Set(list.map((s) => s.name));
  for (const n of staged) if (!names.has(n)) discard(n);
  for (const s of list) edit(s.name, s.value);
  staged = names;
  openReview();
}

export function InitialTunePage() {
  const { t } = useTranslation();
  const params = useApp((s) => s.params);
  const fw = useApp((s) => s.t?.firmware);
  const prefs = usePrefs();
  const inputs: TuneInputs = {
    prop: prefs.prop,
    cells: prefs.cells,
    chemistry: prefs.chemistry,
    cellMax: prefs.cellMax,
    cellMin: prefs.cellMin,
    flameEsc: prefs.flameEsc,
    safety: prefs.safety,
  };
  const [draft, setDraft] = useState<TuneInputs>(inputs);
  const errors = inputErrors(draft);
  // Valid inputs are remembered for next time.
  useEffect(() => {
    if (inputErrors(draft).length === 0) prefs.set(draft);
  }, [draft]);

  const pre = tunePrefix(params, fw);
  const list = useMemo(() => (errors.length ? [] : suggest(draft, params, fw)), [errors.length, draft, params, fw]);
  const toChange = changed(list);
  const [off, setOff] = useState<Record<string, true>>({});
  const picked = toChange.filter((s) => !off[s.name]);
  const writing = useTune((s) => s.writing);
  const defaults = useApp((s) => s.paramDefaults);
  const hover = afterHover(params, fw, defaults);
  const wait = hoverWait(params, fw, defaults);
  const hoverChanges = changed(hover);

  const set = (p: Partial<TuneInputs>) => setDraft((d) => ({ ...d, ...p }));
  const setChem = (c: Chemistry) => set(c === "custom" ? { chemistry: c } : { chemistry: c, cellMax: CHEMISTRY[c].max, cellMin: CHEMISTRY[c].min });

  if (!pre)
    return (
      <div>
        <SectionTitle>{t("setup.pages.tuningInitial")}</SectionTitle>
        <Lead>{t("initialTune.notMulti")}</Lead>
      </div>
    );

  const quad = pre.atc === "Q_A";
  return (
    <div>
      <SectionTitle>{t("setup.pages.tuningInitial")}</SectionTitle>
      <Lead>{t(pre.atc === "Q_A" ? "initialTune.leadQuadPlane" : "initialTune.lead")}</Lead>

      <div className="mx-3 mb-2 max-w-[760px] rounded-lg border border-line bg-panel/60 px-3 py-2.5" data-testid="initial-tune-inputs">
        <div className="grid grid-cols-[auto_1fr_auto_auto] gap-x-3 gap-y-2 items-center text-[12px]">
          <label htmlFor="it-prop" className="text-muted">{t("initialTune.in.prop")}</label>
          <NumField id="it-prop" value={draft.prop} unit={t("initialTune.inch")} bad={errors.includes("prop")} onChange={(v) => set({ prop: v })} />
          <label htmlFor="it-cells" className="text-muted">{t("initialTune.in.cells")}</label>
          <NumField id="it-cells" value={draft.cells} unit="S" bad={errors.includes("cells")} onChange={(v) => set({ cells: v })} />
          <label htmlFor="it-chem" className="text-muted">{t("initialTune.in.chemistry")}</label>
          <select id="it-chem" className="input h-6 pe-6 w-full max-w-[180px]" value={draft.chemistry} onChange={(e) => setChem(e.target.value as Chemistry)}>
            {CHEMISTRIES.map((c) => (
              <option key={c} value={c}>
                {t(`initialTune.chem.${c}`)}
              </option>
            ))}
          </select>
          <span className="text-muted">{t("initialTune.in.cellVolts")}</span>
          <div className="flex items-center gap-1.5">
            <NumField
              id="it-cmax"
              label={t("initialTune.in.cellMax")}
              value={draft.cellMax}
              unit="V"
              bad={errors.includes("cellMax") || errors.includes("cellOrder")}
              onChange={(v) => set({ cellMax: v, chemistry: "custom" })}
            />
            <NumField
              id="it-cmin"
              label={t("initialTune.in.cellMin")}
              value={draft.cellMin}
              unit="V"
              bad={errors.includes("cellMin") || errors.includes("cellOrder")}
              onChange={(v) => set({ cellMin: v, chemistry: "custom" })}
            />
          </div>
        </div>
        <div className="mt-2.5 flex flex-wrap gap-x-5 gap-y-1.5 text-[12px]">
          <label className="flex items-center gap-1.5">
            <input type="checkbox" checked={draft.flameEsc} onChange={(e) => set({ flameEsc: e.target.checked })} />
            <span>{t("initialTune.in.flameEsc")}</span>
            <span className="text-dim">{t("initialTune.in.flameEscHelp")}</span>
          </label>
          {pre.atc !== "Q_A" && (
            <label className="flex items-center gap-1.5">
              <input type="checkbox" checked={draft.safety} onChange={(e) => set({ safety: e.target.checked })} />
              <span>{t("initialTune.in.safety")}</span>
            </label>
          )}
        </div>
        {errors.length > 0 && (
          <div className="mt-2 text-[11.5px] text-bad" role="alert">
            {errors.map((e) => (
              <div key={e}>{t(`initialTune.err.${e}`)}</div>
            ))}
          </div>
        )}
      </div>

      {list.length > 0 && (
        <div className="px-3">
          <table className="w-full max-w-[760px] text-[12px] border-separate border-spacing-0">
            <thead>
              <tr className="text-[10px] uppercase tracking-wider text-dim">
                <th className="w-6" />
                <th className="text-start font-semibold py-1">{t("initialTune.col.param")}</th>
                <th className="text-end font-semibold py-1 px-2">{t("initialTune.col.vehicle")}</th>
                <th className="w-4" />
                <th className="text-end font-semibold py-1 px-2">{t("initialTune.col.suggested")}</th>
                <th className="text-end font-semibold py-1 w-[64px]">{t("initialTune.col.change")}</th>
              </tr>
            </thead>
            {GROUPS.map((g) => {
              const rows = list.filter((s) => s.group === g);
              if (!rows.length) return null;
              return (
                <tbody key={g}>
                  <tr>
                    <td colSpan={6} className="pt-3 pb-1 text-[10.5px] font-semibold uppercase tracking-wider text-dim">
                      {t(`initialTune.group.${g}`)}
                    </td>
                  </tr>
                  {rows.map((s) => (
                    <SuggestionRow
                      key={s.name}
                      s={s}
                      on={!off[s.name]}
                      setOn={(v) =>
                        setOff((o) => {
                          const n = { ...o };
                          if (v) delete n[s.name];
                          else n[s.name] = true;
                          return n;
                        })
                      }
                    />
                  ))}
                </tbody>
              );
            })}
          </table>
          <div className="mt-3 flex items-center gap-2 max-w-[760px]">
            <span className="text-[12px] text-muted">
              {toChange.length === 0 ? t("initialTune.allSet") : t("initialTune.picked", { count: picked.length, total: toChange.length })}
            </span>
            <button
              className="btn btn-primary ms-auto"
              data-testid="initial-tune-review"
              disabled={!picked.length || writing}
              onClick={() => stage(picked)}
            >
              <Calculator size={13} aria-hidden /> {t("initialTune.reviewWrite", { count: picked.length })}
            </button>
          </div>
        </div>
      )}

      <SectionTitle>{t("initialTune.next")}</SectionTitle>
      <ol className="px-3 ps-7 list-decimal text-[12px] text-muted leading-relaxed max-w-[620px] space-y-1">
        <li>{t(quad ? "initialTune.step1Q" : "initialTune.step1")}</li>
        <li>
          {t("initialTune.step2")}
          {wait && (
            <div className="mt-0.5 text-[11.5px] text-dim">{t(`initialTune.${wait.why}`, { param: wait.param, value: fmt(`${pre.mot}_THST_HOVER`, hoverValue(params, fw, pre.mot)) })}</div>
          )}
          {hover.length > 0 && (
            <div className="mt-1.5 mb-1 rounded-md border border-line px-2.5 py-1.5 text-fg">
              {hover.map((s) => (
                <div key={s.name} className="flex items-center gap-2 py-0.5">
                  <span className="font-mono text-[11.5px] w-[150px]">{s.name}</span>
                  <span className="num text-muted">{fmt(s.name, s.current!)}</span>
                  <ArrowRight size={11} className="text-dim" aria-hidden />
                  <span className="num font-semibold">{fmt(s.name, s.value)}</span>
                </div>
              ))}
              <div className="flex items-center gap-2 mt-1">
                <span className="text-[11px] text-dim">
                  {t("initialTune.hoverNow", { value: fmt(`${pre.mot}_THST_HOVER`, hoverValue(params, fw, pre.mot)) })}
                </span>
                <button className="btn h-6 text-[12px] ms-auto" disabled={!hoverChanges.length || writing} onClick={() => stage(hoverChanges)}>
                  {hoverChanges.length ? t("initialTune.reviewWrite", { count: hoverChanges.length }) : t("initialTune.allSet")}
                </button>
              </div>
            </div>
          )}
        </li>
        <li>
          {t("initialTune.step3")}{" "}
          <button className="text-primary hover:underline" onClick={() => useApp.getState().set({ setupPage: "tuningNotch" })}>
            {t("setup.pages.tuningNotch")}
          </button>
        </li>
        <li>{t(quad ? "initialTune.step4Q" : "initialTune.step4")}</li>
      </ol>
      <p className="px-3 pt-2 text-[11px] text-dim flex gap-1.5 items-start max-w-[620px]">
        <Info size={12} className="shrink-0 mt-0.5" aria-hidden /> {t("initialTune.source")}
      </p>

      <PendingBar />
      <ReviewDialog />
    </div>
  );
}

const hoverValue = (params: Parameters<typeof paramValue>[0], fw: string | null | undefined, mot: string) =>
  Math.round((paramValue(params, `${mot}_THST_HOVER`, fw) ?? 0) * 1000) / 1000;

/** A value in the parameter's shown unit (accelerations in °/s², hover in %). */
function fmt(name: string, v: number): string {
  const def = defFor(name);
  if (!def) return String(Number(v.toPrecision(6)));
  const unit = def.options || def.bits ? "" : def.unit ? ` ${def.unit}` : "";
  return `${shownValue(def, v)}${unit}`;
}

function SuggestionRow({ s, on, setOn }: { s: Suggestion; on: boolean; setOn: (v: boolean) => void }) {
  const { t } = useTranslation();
  const same = changed([s]).length === 0;
  const p = pctChange(s.current!, s.value);
  const def = defFor(s.name);
  const opt = t(`initialTune.opt.${s.key}.${s.value}`, { defaultValue: "" });
  return (
    <tr className={`align-middle ${same ? "text-dim" : ""}`}>
      <td className="py-0.5">
        {same ? (
          <Check size={12} className="text-ok mx-auto" aria-label={t("initialTune.already")} />
        ) : (
          <input type="checkbox" aria-label={s.name} checked={on} onChange={(e) => setOn(e.target.checked)} />
        )}
      </td>
      <td className="py-0.5 pe-2">
        <span className={same ? "" : "text-fg"}>{t(`initialTune.p.${s.key}`)}</span>
        <span className="ms-1.5 text-[10.5px] text-dim font-mono">{s.name}</span>
      </td>
      <td className="py-0.5 px-2 text-end num whitespace-nowrap text-muted">{fmt(s.name, s.current!)}</td>
      <td className="text-center">{!same && <ArrowRight size={11} className="text-dim inline" aria-hidden />}</td>
      <td className={`py-0.5 px-2 text-end num whitespace-nowrap ${same ? "" : on ? "font-semibold text-primary" : "text-muted line-through"}`}>
        {fmt(s.name, s.value)}
        {opt && <span className="ms-1 text-[10.5px] font-normal text-dim">{opt}</span>}
      </td>
      <td className="py-0.5 text-end num text-[11px] text-dim whitespace-nowrap">
        {same ? "" : p === undefined || def?.options || def?.bits ? "–" : isolate(`${p > 0 ? "+" : ""}${p.toFixed(Math.abs(p) < 10 ? 1 : 0)}%`)}
      </td>
    </tr>
  );
}

/** A number field that keeps what is typed and reports each valid number. */
function NumField({
  id,
  value,
  unit,
  bad,
  label,
  onChange,
}: {
  id: string;
  value: number;
  unit: string;
  bad?: boolean;
  label?: string;
  onChange: (v: number) => void;
}) {
  const [text, setText] = useState(String(value));
  // Follow outside changes (a battery type sets the cell voltages).
  useEffect(() => {
    // Only a real number from outside; a cleared or half-typed field keeps its text.
    if (Number.isFinite(value) && Number(text.replace(",", ".")) !== value) setText(String(value));
  }, [value]);
  return (
    <span className="inline-flex items-center gap-1">
      <input
        id={id}
        aria-label={label}
        title={label}
        className={`input h-6 w-[64px] text-end num ${bad ? "border-bad text-bad" : ""}`}
        value={text}
        inputMode="decimal"
        onChange={(e) => {
          setText(e.target.value);
          const v = Number(e.target.value.replace(",", "."));
          onChange(e.target.value.trim() === "" ? NaN : v);
        }}
      />
      <span className="text-dim text-[11px]">{unit}</span>
    </span>
  );
}
