// Pieces shared by the optional hardware pages.
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { core } from "../../../lib/core";
import { readNewParams, run } from "../../../lib/actions";
import { rescale, zeroOffset } from "../../../lib/hardware";
import type { InUse } from "../../../lib/inUse";
import { armedNow, ask } from "../../../lib/safety";
import { shownSysid } from "../../../lib/fleet";
import { useStickName } from "../../../lib/stickName";
import { useApp, useVehicle } from "../../../lib/store";
import { Row, useParam } from "../../../components/ParamControls";
import { arrow } from "../../../lib/bidi";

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
  // What the factor becomes, like Mission Planner's "(Calced)" boxes.
  const typed = Number(text.replace(",", "."));
  const calc = text.trim() === "" ? null : rescale(old, reported, typed, minReading);
  const preview = calc?.ok ? String(calc.value) : null;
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
        className="input h-6 w-[72px] text-end num"
        placeholder={fmt(reported, 2)}
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => e.key === "Enter" && void apply()}
      />
      <span className="text-xs text-dim w-4">{unit}</span>
      <span className="num text-[11px] text-dim w-[92px] truncate" title={preview ? t("hardware.cal.newValue", { name: param, value: preview }) : undefined}>
        {preview ? `${arrow()} ${preview}` : ""}
      </span>
      <button className="btn h-6" disabled={busy || armed || text.trim() === ""} onClick={() => void apply()}>
        {t("hardware.cal.apply")}
      </button>
    </Row>
  );
}

/**
 * Make the current sensor read 0 A with nothing drawing current: shifts the
 * offset parameter by what it reads now (see zeroOffset). Disarmed only.
 */
export function ZeroOffsetRow({ param, ampPerVolt, reported, label }: { param: string; ampPerVolt: number | undefined; reported: number; label: string }) {
  const { t } = useTranslation();
  const old = useParam(param);
  const armed = useVehicle((v) => v.armed, false);
  const [busy, setBusy] = useState(false);
  if (old === undefined) return null;
  const apply = async () => {
    const r = zeroOffset(old, ampPerVolt, reported);
    if (!r.ok) return useApp.getState().toast("warn", t(`hardware.cal.zero.${r.why}`));
    setBusy(true);
    await run(core.setParam(param, r.value), "hardware.cal.applied", { name: param, value: r.value });
    setBusy(false);
  };
  return (
    <Row label={label} help={t("hardware.cal.zero.help", { reported: fmt(reported, 2), name: param })} name={param}>
      <span className="num text-[11px] text-dim">{fmt(old, 3)} V</span>
      <button className="btn h-6" disabled={busy || armed || !isFinite(reported)} onClick={() => void apply()}>
        {t("hardware.cal.zero.button")}
      </button>
    </Row>
  );
}

/**
 * A select over a numbered list ("Channel 1" …), with "None" as 0. `inUse`
 * tells what an entry does already: a flight control can't be picked, and
 * taking over anything else is asked first.
 */
export function ChannelSelect({
  value,
  channels,
  onChange,
  disabled,
  label = "setup.channel",
  inUse,
}: {
  value: number;
  channels: number[];
  onChange: (n: number) => void;
  disabled?: boolean;
  label?: string;
  inUse?: (n: number) => InUse | null;
}) {
  const { t } = useTranslation();
  const stickName = useStickName();
  const now = (use: InUse) => (use.role ? stickName(use.role) : (use.what ?? ""));
  const pick = async (n: number) => {
    const use = n > 0 ? inUse?.(n) : null;
    if (use) {
      const vars = { where: t(label, { n }), what: now(use) };
      // The answer is for this drone, on the ground: not for another one shown meanwhile, nor once it armed.
      const asked = shownSysid();
      if (use.role || !(await ask({ key: "inUse", vars, danger: !!use.critical }))) return;
      if (shownSysid() !== asked || armedNow()) return;
    }
    onChange(n);
  };
  return (
    <select className="input pe-6 max-w-[200px]" value={value} disabled={disabled} onChange={(e) => void pick(Number(e.target.value))}>
      <option value={0}>{t("hardware.none")}</option>
      {channels.map((n) => {
        const use = inUse?.(n) ?? null;
        return (
          <option key={n} value={n} disabled={!!use?.role && n !== value}>
            {t(label, { n })}
            {use ? ` · ${now(use)}` : ""}
          </option>
        );
      })}
    </select>
  );
}

/** Options for a [value, name] table, e.g. sensor types. */
export const namedOptions = (list: [number, string][]) => list.map(([v, label]) => ({ v, label }));

/**
 * ArduPilot lists a feature's settings only once its switch (a type or an enable)
 * is on. While `on` and the first of `names` isn't known, read them, so the page
 * fills in without reading every parameter again.
 */
export function useAdded(on: boolean, names: string[]) {
  const missing = useParam(names[0]) === undefined;
  useEffect(() => {
    if (on && missing) void fetchAdded(names, [names[0]]);
  }, [on, missing]); // eslint-disable-line react-hooks/exhaustive-deps
}

/** Read `names` (the ones a switch just added); the whole list again only if `need` didn't come. */
export async function fetchAdded(names: string[], need: string[]) {
  // Only for the drone it was asked of: after a switch, a refresh would hit the next one.
  if ((await readNewParams(names, need)) === "missing") await core.refreshParams().catch(() => undefined);
}
