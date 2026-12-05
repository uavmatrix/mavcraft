// Pieces shared by the optional hardware pages.
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { core } from "../../../lib/core";
import { run } from "../../../lib/actions";
import { rescale } from "../../../lib/hardware";
import { useApp, useVehicle } from "../../../lib/store";
import { Row, useParam } from "../../../components/ParamControls";

/** A tinted note: `warn` for things to fix, `info` for guidance. */
export function Notice({ tone = "info", children }: { tone?: "info" | "warn"; children: React.ReactNode }) {
  return (
    <p
      className={`mx-3 mb-2 px-2.5 py-2 rounded border text-[11.5px] leading-relaxed ${
        tone === "warn" ? "border-warn/40 bg-warn/10 text-fg" : "border-line bg-panel text-muted"
      }`}
    >
      {children}
    </p>
  );
}

/** One live reading in a stat strip. */
export function Stat({ label, children, tone }: { label: string; children: React.ReactNode; tone?: "ok" | "warn" | "bad" }) {
  const c = tone === "ok" ? "text-ok" : tone === "warn" ? "text-warn" : tone === "bad" ? "text-bad" : "text-fg";
  return (
    <div className="min-w-[84px]">
      <div className="text-[10px] text-dim uppercase tracking-wider">{label}</div>
      <div className={`num text-[15px] font-semibold leading-tight ${c}`}>{children}</div>
    </div>
  );
}

/** A row of live stats in a panel. */
export function StatStrip({ children }: { children: React.ReactNode }) {
  return <div className="mx-3 mb-2 rounded-lg border border-line bg-panel px-3 py-2 flex flex-wrap gap-x-5 gap-y-2">{children}</div>;
}

/** Format a live number, "–" when missing. */
export const fmt = (v: number | undefined | null, digits = 1) => (v === undefined || v === null || !isFinite(v) ? "–" : v.toFixed(digits));

/**
 * Calibrate a scale parameter against a meter: the operator types what the
 * meter shows, and the parameter is scaled by measured / reported.
 */
export function CalibrateRow({
  param,
  label,
  reported,
  unit,
  minReading,
}: {
  param: string;
  label: string;
  reported: number;
  unit: string;
  /** Below this the vehicle reads nothing useful (no battery, no load). */
  minReading: number;
}) {
  const { t } = useTranslation();
  const old = useParam(param);
  const armed = useVehicle((v) => v.armed, false);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  if (old === undefined) return null;
  const apply = async () => {
    const r = rescale(old, reported, Number(text.replace(",", ".")), minReading);
    if (!r.ok) return useApp.getState().toast("warn", t(`hardware.cal.${r.why}`, { min: minReading, unit }));
    setBusy(true);
    const ok = await run(core.setParam(param, r.value), "hardware.cal.applied", { name: param, value: r.value });
    setBusy(false);
    if (ok !== undefined) setText("");
  };
  return (
    <Row
      label={label}
      help={t("hardware.cal.help", {
        reported: fmt(reported, 2),
        unit,
        name: param,
      })}
      name={param}
    >
      <input
        className="input h-6 w-[72px] text-right num"
        placeholder={fmt(reported, 2)}
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => e.key === "Enter" && void apply()}
      />
      <span className="text-xs text-dim w-4">{unit}</span>
      <button className="btn h-6" disabled={busy || armed || text.trim() === ""} onClick={() => void apply()}>
        {t("hardware.cal.apply")}
      </button>
    </Row>
  );
}

/** A select over a numbered list ("Channel 1" …), with "None" as 0. */
export function ChannelSelect({
  value,
  channels,
  onChange,
  disabled,
  label = "setup.channel",
}: {
  value: number;
  channels: number[];
  onChange: (n: number) => void;
  disabled?: boolean;
  label?: string;
}) {
  const { t } = useTranslation();
  return (
    <select className="input pr-6 max-w-[200px]" value={value} disabled={disabled} onChange={(e) => onChange(Number(e.target.value))}>
      <option value={0}>{t("hardware.none")}</option>
      {channels.map((n) => (
        <option key={n} value={n}>
          {t(label, { n })}
        </option>
      ))}
    </select>
  );
}

/** Options for a [value, name] table, e.g. sensor types. */
export const namedOptions = (list: [number, string][]) => list.map(([v, label]) => ({ v, label }));
