// Controls bound to a single vehicle parameter. Shown only when the vehicle has it.
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { core } from "../lib/core";
import { run } from "../lib/actions";
import { useApp } from "../lib/store";
import { paramValue } from "../lib/paramNames";
import { enumOption } from "../lib/paramDocs";

/**
 * A parameter's value in the unit of `name`, under either ArduPilot release's
 * name (RTL_ALT in cm also reads RTL_ALT_M from 4.7). Writes through
 * core.setParam() convert back the same way.
 */
export function useParam(name: string): number | undefined {
  return useApp((s) => paramValue(s.params, name, s.t?.firmware));
}

async function write(name: string, value: number) {
  await run(core.setParam(name, value), "params.saved", { name, value });
}

interface RowProps {
  label: React.ReactNode;
  help?: React.ReactNode;
  children: React.ReactNode;
  name?: string;
}

export function Row({ label, help, children, name }: RowProps) {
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
export function ParamSeg({ name, label, help, options }: { name: string; label: string; help?: string; options: { v: number; label: string }[] }) {
  const value = useParam(name);
  if (value === undefined) return null;
  return (
    <Row label={label} help={help} name={name}>
      <div className="seg">
        {options.map((o) => (
          <button key={o.v} data-on={value === o.v} onClick={() => value !== o.v && write(name, o.v)}>
            {o.label}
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
      <select className="input pe-6 max-w-[300px]" disabled={disabled} value={known ? known.v : value} onChange={(e) => write(name, Number(e.target.value))}>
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
  const value = useParam(name);
  const shown = value === undefined ? "" : String(+(value * scale).toFixed(4));
  const [text, setText] = useState(shown);
  useEffect(() => setText(shown), [shown]);
  if (value === undefined) return null;
  const commit = () => {
    const v = Number(text);
    if (!isFinite(v)) return setText(shown);
    if ((min !== undefined && v < min) || (max !== undefined && v > max)) {
      useApp.getState().toast("warn", t("params.outOfRange", { min: min ?? "−∞", max: max ?? "∞" }));
      return setText(shown);
    }
    const raw = v / scale;
    if (Math.abs(raw - value) > 1e-9) void write(name, raw);
  };
  const bump = (d: number) => {
    const v = +(Number(text) + d).toFixed(4);
    setText(String(v));
    const raw = v / scale;
    void write(name, raw);
  };
  return (
    <Row label={label} help={help} name={name}>
      <button className="btn h-6 w-6 p-0" disabled={disabled} onClick={() => bump(-step)}>
        −
      </button>
      <input
        className="input h-6 w-[72px] text-end num"
        disabled={disabled}
        value={text}
        onChange={(e) => setText(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
      />
      <button className="btn h-6 w-6 p-0" disabled={disabled} onClick={() => bump(step)}>
        +
      </button>
      {unit && <span className="text-xs text-dim w-6">{unit}</span>}
    </Row>
  );
}

export function SectionTitle({ children }: { children: React.ReactNode }) {
  return <h4 className="px-3 pt-3 pb-1 text-[10.5px] font-semibold uppercase tracking-wider text-dim">{children}</h4>;
}
