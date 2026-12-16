// The side pane of the Params view: everything the docs say about one
// parameter, with its value names to pick from and its bitmask as checkboxes.
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { RotateCcw, X } from "lucide-react";
import type { Param } from "../../lib/core";
import { bitList, enumOption, hasBit, valueList, withBit, type Doc } from "../../lib/paramDocs";
import { paramAlias } from "../../lib/paramNames";
import { unitLabel } from "../../lib/px4";

export interface ParamDetailsProps {
  param: Param;
  doc?: Doc;
  def?: number;
  /** What the docs are, e.g. "ArduPilot Copter 4.6". */
  docsLabel?: string;
  canWrite: boolean;
  fmt: (v: number) => string;
  onWrite: (v: number) => void;
  onClose: () => void;
}

export function ParamDetails({ param, doc, def, docsLabel, canWrite, fmt, onWrite, onClose }: ParamDetailsProps) {
  const { t } = useTranslation();
  const bits = bitList(doc);
  const values = valueList(doc);
  const current = enumOption(values, param.value);
  const [mask, setMask] = useState(param.value);
  useEffect(() => setMask(param.value), [param.name, param.value]);
  const other = paramAlias(param.name);
  const unit = unitLabel(doc?.u);
  const ro = !!doc?.ro;
  const range = doc && (doc.min !== undefined || doc.max !== undefined) ? `${doc.min ?? "−∞"} … ${doc.max ?? "∞"}${unit ? ` ${unit}` : ""}` : null;

  return (
    <aside className="w-[calc(320px+var(--under-rail))] shrink-0 border-s border-line flex flex-col min-h-0 bg-bg">
      <div className="flex items-start gap-2 px-3 rail-pad-3 pt-2.5 pb-2 border-b border-line">
        <div className="flex-1 min-w-0">
          <div className="num text-[13px] text-fg select-text break-all">{param.name}</div>
          {doc?.s && <div className="text-[12px] text-muted">{doc.s}</div>}
        </div>
        <button className="h-6 w-6 grid place-items-center rounded-sm text-dim hover:text-fg hover:bg-raised" title={t("paramDocs.close")} onClick={onClose}>
          <X size={14} />
        </button>
      </div>
      <div className="flex-1 overflow-y-auto px-3 rail-pad-3 py-2.5 space-y-3 text-[11.5px]">
        <div className="flex flex-wrap gap-1">
          {doc?.r && <Badge tone="warn">{t("paramDocs.reboot")}</Badge>}
          {ro && <Badge>{t("paramDocs.readOnly")}</Badge>}
          {doc?.cal && <Badge>{t("paramDocs.calibration")}</Badge>}
          {doc?.adv && <Badge>{t("paramDocs.advanced")}</Badge>}
        </div>
        {doc?.l && <p className="text-muted leading-relaxed whitespace-pre-line select-text">{doc.l}</p>}
        {!doc && <p className="text-dim">{docsLabel ? t("paramDocs.noDoc", { docs: docsLabel }) : t("paramDocs.noDocs")}</p>}
        <dl className="grid grid-cols-[88px_1fr] gap-x-2 gap-y-1">
          <dt className="text-dim">{t("params.value")}</dt>
          <dd className="num text-fg">
            {fmt(param.value)}
            {unit && <span className="text-dim"> {unit}</span>}
          </dd>
          {def !== undefined && (
            <>
              <dt className="text-dim">{t("params.default")}</dt>
              <dd className="num text-muted">{fmt(def)}</dd>
            </>
          )}
          {range && (
            <>
              <dt className="text-dim">{t("paramDocs.range")}</dt>
              <dd className="num text-muted">{range}</dd>
            </>
          )}
          {doc?.inc !== undefined && (
            <>
              <dt className="text-dim">{t("paramDocs.step")}</dt>
              <dd className="num text-muted">{doc.inc}</dd>
            </>
          )}
          {other && (
            <>
              <dt className="text-dim">{t("paramDocs.otherName")}</dt>
              <dd className="num text-muted">{other.name}</dd>
            </>
          )}
        </dl>
        {doc?.via && <p className="text-dim">{t("paramDocs.via", { name: doc.via })}</p>}
        {values.length > 0 && (
          <section>
            <h6 className="text-[10.5px] font-semibold text-dim uppercase tracking-wider mb-1">{t("paramDocs.values")}</h6>
            <div className="space-y-px">
              {values.map((o) => {
                // Float values come back from float32 (0.8 as 0.800000011).
                const on = o === current;
                return (
                  <button
                    key={o.v}
                    disabled={!canWrite || ro || on}
                    onClick={() => onWrite(o.v)}
                    className={`w-full flex gap-2 px-1.5 py-[3px] rounded-sm text-start ${on ? "bg-primary/15 text-fg" : "text-muted hover:bg-raised hover:text-fg disabled:hover:bg-transparent disabled:hover:text-muted"}`}
                  >
                    <span className="num w-9 text-end text-dim shrink-0">{o.v}</span>
                    <span className="min-w-0">{o.label}</span>
                  </button>
                );
              })}
            </div>
          </section>
        )}
        {bits.length > 0 && (
          <section>
            <h6 className="text-[10.5px] font-semibold text-dim uppercase tracking-wider mb-1 flex items-center">
              <span className="flex-1">{t("paramDocs.bits")}</span>
              <span className="num normal-case tracking-normal font-normal text-muted">{fmt(mask)}</span>
            </h6>
            <div className="space-y-px">
              {bits.map((b) => (
                <label key={b.bit} className={`flex gap-2 items-center px-1.5 py-[2px] rounded-sm ${ro ? "" : "hover:bg-raised cursor-pointer"}`}>
                  <input
                    type="checkbox"
                    className="accent-(--primary)"
                    disabled={ro || !canWrite}
                    checked={hasBit(mask, b.bit)}
                    onChange={(e) => setMask(withBit(mask, b.bit, e.target.checked))}
                  />
                  <span className="num w-5 text-end text-dim shrink-0">{b.bit}</span>
                  <span className={hasBit(mask, b.bit) ? "text-fg" : "text-muted"}>{b.label}</span>
                </label>
              ))}
            </div>
            {mask !== param.value && (
              <div className="flex gap-1.5 mt-2">
                <button className="btn btn-primary" disabled={!canWrite} onClick={() => onWrite(mask)}>
                  {t("paramDocs.writeValue", { value: fmt(mask) })}
                </button>
                <button className="btn btn-ghost" onClick={() => setMask(param.value)}>
                  <RotateCcw size={12} /> {t("paramDocs.undo")}
                </button>
              </div>
            )}
          </section>
        )}
      </div>
      {docsLabel && <div className="px-3 rail-pad-3 py-1.5 border-t border-line text-[10.5px] text-dim truncate">{docsLabel}</div>}
    </aside>
  );
}

function Badge({ children, tone }: { children: React.ReactNode; tone?: "warn" }) {
  return <span className={`px-1.5 py-px rounded-sm text-[10.5px] ${tone === "warn" ? "bg-warn/15 text-warn" : "bg-raised text-muted"}`}>{children}</span>;
}
