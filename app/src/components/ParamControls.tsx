// Controls bound to a single vehicle parameter. Shown only when the vehicle has it.
import { createContext, useCallback, useContext } from "react";
import { useTranslation } from "react-i18next";
import { Minus, Plus } from "lucide-react";
import { core } from "../lib/core";
import { run } from "../lib/actions";
import { useApp } from "../lib/store";
import { paramValue } from "../lib/paramNames";
import { shownSysid } from "../lib/fleet";
import { writeBit } from "../lib/paramBits";
import { enumOption, hasBit } from "../lib/paramDocs";
import { SECTION_DOCS, type SectionDoc } from "../lib/docs";
import { ReadMore } from "./ReadMore";
import { parseNumberText, stepNumber } from "../lib/numberText";
import { useFieldText } from "../lib/useFieldText";

/**
 * A parameter's value in the unit of `name`, under either ArduPilot release's
 * name (RTL_ALT in cm also reads RTL_ALT_M from 4.7). Writes through
 * core.setParam() convert back the same way.
 */
export function useParam(name: string): number | undefined {
  return useApp((s) => paramValue(s.params, name, s.t?.firmware));
}

/** The value the vehicle stored, or undefined when it didn't get there (the reason was shown). */
async function write(name: string, value: number): Promise<number | undefined> {
  return run(core.setParam(name, value), "params.saved", { name, value });
}

/**
 * Set or clear one bit of a bitmask parameter. Switches of the same parameter pressed one after
 * the other each keep their bit, also over a slow link (writeBit). `okKey` is the message once it
 * is stored; null shows none.
 */
export function setParamBit(name: string, bit: number, on: boolean, okKey: string | null = "params.saved"): Promise<number | undefined> {
  // The vehicle it was pressed for, also when the write has to wait for another switch's.
  const drone = shownSysid();
  const stored = () => {
    const s = useApp.getState();
    return shownSysid() === drone ? paramValue(s.params, name, s.t?.firmware) : undefined;
  };
  return writeBit(`${drone}:${name}`, bit, on, stored, (v) => run(core.setParam(name, v, drone), okKey ?? undefined, { name, value: v, n: 1 }));
}

/** True on the Setup pages: rows are drawn larger, as lines of a card (styles.css .setup-cards). */
export const SetupCards = createContext(false);
/** True in a table cell that has its own label (the failsafe table): a control without its row. */
export const Bare = createContext(false);

interface RowProps {
  label: React.ReactNode;
  help?: React.ReactNode;
  children: React.ReactNode;
  name?: string;
}

export function Row({ label, help, children, name }: RowProps) {
  const cards = useContext(SetupCards);
  if (useContext(Bare)) return <span title={name}>{children}</span>;
  if (cards)
    return (
      <div className="setup-row">
        <div className="min-w-0">
          <span title={name}>{label}</span>
          {help && <em>{help}</em>}
        </div>
        <div className="flex items-center justify-end gap-1.5 min-w-0">{children}</div>
      </div>
    );
  return (
    <div className="grid grid-cols-[1fr_auto] gap-x-2 gap-y-0.5 items-center px-3 py-1.5 border-b border-line/60">
      <span className="text-sm" title={name}>
        {label}
      </span>
      <div className="flex items-center gap-1">{children}</div>
      {help && <em className="col-span-2 not-italic text-[10.5px] text-dim">{help}</em>}
    </div>
  );
}

/** A segmented control for small enums. One click writes the value. */
export function ParamSeg({ name, label, help, options, disabled }: { name: string; label: string; help?: string; options: { v: number; label: string }[]; disabled?: boolean }) {
  const value = useParam(name);
  if (value === undefined) return null;
  return (
    <Row label={label} help={help} name={name}>
      <div className="seg">
        {options.map((o) => (
          <button key={o.v} data-on={value === o.v} disabled={disabled} onClick={() => value !== o.v && write(name, o.v)}>
            {o.label}
          </button>
        ))}
      </div>
    </Row>
  );
}

/** Off and on for one bit of a bitmask; the other bits stay as they are. */
export function ParamBit({ name, bit, label, help }: { name: string; bit: number; label: string; help?: string }) {
  const { t } = useTranslation();
  const value = useParam(name);
  if (value === undefined) return null;
  const now = hasBit(value, bit);
  return (
    <Row label={label} help={help} name={name}>
      <div className="seg">
        {[false, true].map((on) => (
          <button key={String(on)} data-on={now === on} onClick={() => now !== on && void setParamBit(name, bit, on)}>
            {t(on ? "common.on" : "common.off")}
          </button>
        ))}
      </div>
    </Row>
  );
}

/** A select for longer enums. */
export function ParamSelect({
  name,
  label,
  help,
  options,
  disabled,
}: {
  name: string;
  label: string;
  help?: string;
  options: { v: number; label: string }[];
  disabled?: boolean;
}) {
  const value = useParam(name);
  if (value === undefined) return null;
  const known = enumOption(options, value);
  return (
    <Row label={label} help={help} name={name}>
      <select className="input pe-6 max-w-[300px]" title={known?.label} aria-label={label} disabled={disabled} value={known ? known.v : value} onChange={(e) => write(name, Number(e.target.value))}>
        {!known && <option value={value}>{value}</option>}
        {options.map((o) => (
          <option key={o.v} value={o.v}>
            {o.label}
          </option>
        ))}
      </select>
    </Row>
  );
}

/** A number with unit. `scale` converts the stored value to the shown one (e.g. cm → m = 0.01). */
export function ParamNumber({
  name,
  label,
  help,
  unit,
  scale = 1,
  step = 1,
  min,
  max,
  disabled,
}: {
  name: string;
  label: string;
  help?: string;
  unit?: string;
  scale?: number;
  step?: number;
  min?: number;
  max?: number;
  /** Shown but not editable (e.g. while armed). */
  disabled?: boolean;
}) {
  const { t } = useTranslation();
  const cards = useContext(SetupCards);
  const value = useParam(name);
  const format = useCallback((v: number) => String(+(v * scale).toFixed(4)), [scale]);
  const shown = value === undefined ? "" : format(value);
  const { text, setText, settle } = useFieldText(name, shown, format);
  if (value === undefined) return null;
  const large = unit === "mAh";
  const commit = () => {
    const v = parseNumberText(text, large);
    if (v === null) return setText(shown);
    if ((min !== undefined && v < min) || (max !== undefined && v > max)) {
      useApp.getState().toast("warn", t("params.outOfRange", { min: min ?? "−∞", max: max ?? "∞" }));
      return setText(shown);
    }
    const raw = v / scale;
    if (Math.abs(raw - value) > 1e-9) settle(text, write(name, raw));
  };
  const bump = (d: number) => {
    const v = stepNumber(parseNumberText(text, large) ?? Number(shown), d, min, max);
    if (v === null) return;
    setText(String(v));
    settle(String(v), write(name, v / scale));
  };
  const field = {
    disabled,
    value: text,
    "aria-label": label,
    onChange: (e: React.ChangeEvent<HTMLInputElement>) => setText(e.target.value),
    onBlur: commit,
    onKeyDown: (e: React.KeyboardEvent) => e.key === "Enter" && (e.target as HTMLInputElement).blur(),
  };
  if (cards)
    return (
      <Row label={label} help={help} name={name}>
        <div className="stepper" data-off={disabled || undefined}>
          <button type="button" aria-label={t("failsafeTable.less")} disabled={disabled} onClick={() => bump(-step)}>
            <Minus size={13} />
          </button>
          <label>
            {/* As wide as what it holds, so the unit stands right after the number. */}
            <input className="num" style={{ width: `${Math.max(1, Math.min(9, text.length)) + 0.5}ch` }} {...field} />
            {unit && <span>{unit}</span>}
          </label>
          <button type="button" aria-label={t("failsafeTable.more")} disabled={disabled} onClick={() => bump(step)}>
            <Plus size={13} />
          </button>
        </div>
      </Row>
    );
  return (
    <Row label={label} help={help} name={name}>
      <button className="btn h-6 w-6 p-0" disabled={disabled} onClick={() => bump(-step)}>
        −
      </button>
      <input
        className="input h-6 w-[72px] text-end num"
        {...field}
      />
      <button className="btn h-6 w-6 p-0" disabled={disabled} onClick={() => bump(step)}>
        +
      </button>
      {unit && <span className="text-xs text-dim w-6">{unit}</span>}
    </Row>
  );
}

/** True inside a folding section's body (components/Fold.tsx), where titles are sub-groups. */
export const InFold = createContext(false);

/** True in a settings drawer whose sections don't fold (App, Logs, Help): titles are drawn as title bars. */
export const BarTitles = createContext(false);

/** The title bar of a settings drawer section; Fold.tsx draws the same bar with a chevron. */
export const SECTION_BAR = "sticky top-0 z-10 bg-raised border-y border-line";
/** The orange line under an open section's title bar. */
export const SECTION_OPEN = "shadow-[inset_0_-2px_0_var(--color-primary)]";

export function SectionTitle({ children, doc }: { children: React.ReactNode; /** Its place in the guide: a "Read more" link at the end of the line. */ doc?: SectionDoc }) {
  const inFold = useContext(InFold);
  const bar = useContext(BarTitles);
  const more = doc && <ReadMore path={SECTION_DOCS[doc]} about={children} className="ms-auto shrink-0" />;
  if (inFold)
    return (
      <SubTitle>
        {children}
        {more}
      </SubTitle>
    );
  if (bar)
    return (
      <div className={`${SECTION_BAR} ${SECTION_OPEN} mt-1.5 first:mt-0 mb-1 px-3 py-2.5 flex items-center gap-2`}>
        <h4 className="m-0 min-w-0 text-[13.5px] font-semibold text-fg first-letter:uppercase">{children}</h4>
        {more}
      </div>
    );
  return <h4 className="px-3 pt-3 pb-1 text-[10.5px] font-semibold uppercase tracking-wider text-dim">{children}</h4>;
}

/** A group of rows inside a settings section: a shaded strip, so it reads as part of the section above it. */
export function SubTitle({ children }: { children: React.ReactNode }) {
  return (
    <h5 data-subtitle className="mx-2 mt-2.5 mb-0.5 px-2 py-1 rounded bg-raised/60 text-[10.5px] font-semibold uppercase tracking-wider text-muted flex items-center gap-1">
      {children}
    </h5>
  );
}
