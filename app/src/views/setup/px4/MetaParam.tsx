// A parameter control driven by PX4's metadata: enums become selects (or a
// segmented control when short), booleans a switch, bitmasks chips, numbers a
// field with the vehicle's own unit, range and step.
import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { core } from "../../../lib/core";
import { run } from "../../../lib/actions";
import { useApp } from "../../../lib/store";
import { enumOptions, loadPx4Meta, unitLabel, usePx4Meta } from "../../../lib/px4";
import { ParamNumber, ParamSelect, ParamSeg, Row, useParam } from "../../../components/ParamControls";

/** Load PX4 metadata when a PX4 page mounts. */
export function usePx4MetaLoaded() {
  useEffect(() => void loadPx4Meta(), []);
  return usePx4Meta((s) => s.params !== null);
}

export function MetaParam({
  name,
  label,
  help,
  scale = 1,
  unit,
  options,
}: {
  name: string;
  label: string;
  help?: string;
  /** Shown value = stored value × scale (e.g. 100 for a 0..1 ratio shown in %). */
  scale?: number;
  unit?: string;
  /** Override the metadata's enum labels (e.g. translated ones). */
  options?: { v: number; label: string }[];
}) {
  const { t } = useTranslation();
  const meta = usePx4Meta((s) => s.params?.[name]);
  const value = useParam(name);
  if (value === undefined) return null;
  const tip = meta?.s ?? undefined;
  const helpText = help ?? (meta?.r ? t("setup.rebootNeeded") : undefined);

  if (meta?.t === "b") {
    return (
      <span title={tip}>
        <ParamSeg
          name={name}
          label={label}
          help={helpText}
          options={[
            { v: 0, label: t("common.off") },
            { v: 1, label: t("common.on") },
          ]}
        />
      </span>
    );
  }
  if (meta?.t === "m" && meta.b) {
    return <BitmaskRow name={name} label={label} help={helpText} bits={meta.b} value={value} />;
  }
  const opts = options ?? enumOptions(meta);
  if (opts && opts.length) {
    return opts.length <= 3 && opts.every((o) => o.label.length < 14) ? (
      <ParamSeg name={name} label={label} help={helpText} options={opts} />
    ) : (
      <ParamSelect name={name} label={label} help={helpText} options={opts} />
    );
  }
  const step = meta?.inc ?? (meta?.dec !== undefined ? Math.pow(10, -Math.min(meta.dec, 3)) : meta?.t === "f" ? 0.1 : 1);
  return (
    <ParamNumber
      name={name}
      label={label}
      help={helpText}
      unit={unit ?? (scale === 100 && meta?.u === "norm" ? "%" : unitLabel(meta?.u))}
      scale={scale}
      step={step * scale}
      min={meta?.min !== undefined ? meta.min * scale : undefined}
      max={meta?.max !== undefined ? meta.max * scale : undefined}
    />
  );
}

function BitmaskRow({ name, label, help, bits, value }: { name: string; label: string; help?: string; bits: Record<string, string>; value: number }) {
  return (
    <Row label={label} help={help} name={name}>
      <div className="flex flex-wrap gap-1 justify-end max-w-[340px]">
        {Object.entries(bits).map(([bit, text]) => {
          const mask = 1 << Number(bit);
          const on = (value & mask) !== 0;
          return (
            <button
              key={bit}
              className={`btn h-5 px-1.5 text-[10.5px] ${on ? "btn-primary" : ""}`}
              onClick={() => void run(core.setParam(name, on ? value & ~mask : value | mask))}
            >
              {text}
            </button>
          );
        })}
      </div>
    </Row>
  );
}

/** RC channel options 0 (unassigned) .. 18 for PX4's RC_MAP_* parameters. */
export function useChannelOptions() {
  const { t } = useTranslation();
  return [{ v: 0, label: t("setup.px4.unassigned") }, ...Array.from({ length: 18 }, (_, i) => ({ v: i + 1, label: t("setup.channel", { n: i + 1 }) }))];
}

/** Whether the vehicle has every one of these parameters. */
export function useHasParams(...names: string[]) {
  return useApp((s) => names.every((n) => s.params[n] !== undefined));
}
