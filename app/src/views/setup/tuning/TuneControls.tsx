// Controls for the tuning pages. Nothing here writes to the vehicle: edits
// wait in lib/tuneStore until the operator reviews and writes them.
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { AlertTriangle, RotateCcw, Undo2 } from "lucide-react";
import { useFieldKeys } from "../../../lib/fieldKeys";
import { useApp } from "../../../lib/store";
import { useFrameBoot } from "../../../lib/frameReboot";
import { docFor, useParamDocs } from "../../../lib/paramDocs";
import {
  closeReview,
  discard,
  edit,
  openReview,
  reviewUndo,
  useTune,
  writeReviewed,
} from "../../../lib/tuneStore";
import {
  blocked,
  ownRatios,
  pctChange,
  review,
  shownValue,
  snap,
  typedValue,
  valueOf,
  waitsForReboot,
  flagRange,
  type Change,
  type Flag,
  type TuneDef,
} from "../../../lib/tuning";
import { isolate } from "../../../lib/bidi";

/** The vehicle's value of `name` and the edit waiting for it, both in stored units. */
export function useTuneValue(name: string): {
  cur: number | undefined;
  pending: number | undefined;
} {
  const cur = useApp((s) => valueOf(s.params, name, s.t?.firmware));
  const pending = useTune((s) => s.pending[name]);
  return { cur, pending };
}

const fmt = (def: TuneDef, stored: number) => shownValue(def, stored);

/** One line of description from the parameter docs, for a tooltip. */
function useDocText(name: string): string | undefined {
  // Select the text, not the doc object: a string compares by value, so the
  // selector stays stable and the cell does not re-render in a loop.
  return useParamDocs((s) => {
    const doc = docFor(s.params, name);
    return doc ? [doc.s, doc.l].filter(Boolean).join("\n\n") : undefined;
  });
}

/** A number field that commits on Enter or blur, in shown units. */
export function TuneInput({
  def,
  value,
  onCommit,
  className = "",
}: {
  def: TuneDef;
  value: number;
  onCommit: (shown: number) => void;
  className?: string;
}) {
  const { t } = useTranslation();
  const shown = fmt(def, value);
  const [text, setText] = useState(shown);
  useEffect(() => setText(shown), [shown]);
  const commit = () => {
    const v = typedValue(def, text, shown);
    // The box then shows what was kept, also when that is the old value.
    if (typeof v === "number") onCommit(v);
    if (v === "range")
      useApp
        .getState()
        .toast(
          "warn",
          t("tuning.outOfRange", {
            lo: def.hard[0],
            hi: def.hard[1],
            unit: def.unit ?? "",
          }),
        );
    setText(shown);
  };
  const keys = useFieldKeys(commit, () => setText(shown));
  return (
    <input
      className={`input h-6 w-[76px] text-end num ${className}`}
      value={text}
      inputMode="decimal"
      onChange={(e) => setText(e.target.value)}
      onBlur={keys.onBlur}
      onKeyDown={(e) => {
        keys.onKeyDown(e);
        if (e.key === "ArrowUp" || e.key === "ArrowDown") {
          e.preventDefault();
          const k = (e.shiftKey ? 10 : 1) * (e.key === "ArrowUp" ? 1 : -1);
          onCommit(snap(def, Number(shown) + k * def.step));
        }
      }}
    />
  );
}

/** Shown value to stored. */
const toStored = (def: TuneDef, shown: number) =>
  Number((shown / (def.scale ?? 1)).toPrecision(7));

/** A note on what is odd about a value. */
function FlagNote({ def, flags }: { def: TuneDef; flags: Flag[] }) {
  const { t } = useTranslation();
  const f = flags.find((x) => x === "hard" || x === "safe" || x === "jump");
  if (!f) return null;
  return (
    <span
      className={`text-[10.5px] ${f === "hard" ? "text-bad" : "text-warn"}`}
    >
      {t(`tuning.flag.${f}`, flagRange(def))}
    </span>
  );
}

/**
 * A basic-tuning row: label and help on the left, a slider over the hard
 * range with the usual range marked, and the exact value. Edited rows get an
 * orange edge and say what the vehicle has now.
 */
export function TuneRow({ def }: { def: TuneDef }) {
  const { t } = useTranslation();
  const { cur, pending } = useTuneValue(def.name);
  const tip = useDocText(def.name);
  const own = useApp((s) => ownRatios(s.params));
  if (cur === undefined) return null;
  const value = pending ?? cur;
  const edited = pending !== undefined;
  const flags = edited ? review(def, cur, value) : [];
  const linked = !!def.links?.length;
  // A typed value stays as typed; only the slider keeps to the steps.
  const set = (shown: number) => edit(def.name, toStored(def, shown), linked);
  // "I follows at a tenth": a multicopter's ratio.
  const help = own && def.links?.some((l) => l.k !== 1) ? "" : t(`tuning.h.${def.key}`, { defaultValue: "" });
  const [lo, hi] = def.hard;
  const pct = (x: number) => ((x - lo) / (hi - lo)) * 100;
  const shown = value * (def.scale ?? 1);

  let control: React.ReactNode;
  if (def.options) {
    control = (
      <div className="seg">
        {def.options.map((o) => (
          <button
            key={o}
            data-on={value === o}
            onClick={() => edit(def.name, o, linked)}
          >
            {t(`tuning.opt.${def.key}.${o}`, { defaultValue: String(o) })}
          </button>
        ))}
      </div>
    );
  } else if (def.bits) {
    control = (
      <div className="seg">
        {def.bits.map((b) => {
          const on = (Math.round(value) & (1 << b)) !== 0;
          return (
            <button
              key={b}
              data-on={on}
              onClick={() =>
                edit(def.name, Math.round(value) ^ (1 << b), linked)
              }
            >
              {t(`tuning.bit.${def.key}.${b}`, { defaultValue: String(b) })}
            </button>
          );
        })}
      </div>
    );
  } else {
    control = (
      <>
        <div className="relative w-[180px] flex flex-col">
          <input
            type="range"
            aria-label={t(`tuning.p.${def.key}`)}
            className="w-full accent-(--primary) h-4"
            min={lo}
            max={hi}
            step={def.step}
            value={shown}
            onChange={(e) => set(snap(def, Number(e.target.value)))}
          />
          {def.safe && (
            <div
              className="relative h-[3px] mx-[7px] -mt-0.5 rounded bg-line/60"
              title={t("tuning.usual", {
                lo: def.safe[0],
                hi: def.safe[1],
                unit: def.unit ?? "",
              })}
            >
              <div
                className="absolute inset-y-0 rounded bg-ok/50"
                style={{
                  left: `${pct(def.safe[0])}%`,
                  width: `${pct(def.safe[1]) - pct(def.safe[0])}%`,
                }}
              />
            </div>
          )}
          {def.slider && (
            <div className="flex justify-between text-[9.5px] text-dim mt-0.5 px-0.5">
              <span>{t(`tuning.slider.${def.slider.lo}`)}</span>
              <span>{t(`tuning.slider.${def.slider.hi}`)}</span>
            </div>
          )}
        </div>
        <TuneInput
          def={def}
          value={value}
          onCommit={set}
          className={edited ? "border-primary text-primary" : ""}
        />
        <span className="text-[11px] text-dim w-9">{def.unit}</span>
      </>
    );
  }

  return (
    <div
      className={`grid grid-cols-[1fr_auto] gap-x-3 gap-y-0.5 items-center px-3 py-1.5 border-b border-line/60 border-s-2 ${edited ? "border-l-primary bg-primary-soft/40" : "border-l-transparent"}`}
    >
      <div className="min-w-0" title={tip}>
        <div className="text-sm flex items-baseline gap-2">
          <span>{t(`tuning.p.${def.key}`)}</span>
          <span className="text-[10px] text-dim font-mono truncate">
            {def.name}
          </span>
        </div>
        {help && (
          <div className="text-[10.5px] text-dim leading-snug">{help}</div>
        )}
        {def.links?.length ? (
          <div className="text-[10px] text-dim">
            {t(own ? "tuning.alsoScales" : "tuning.alsoSets", {
              list: def.links
                .map((l) => (own || l.k === 1 ? l.name : `${l.name} ×${l.k}`))
                .join(", "),
            })}
          </div>
        ) : null}
      </div>
      <div className="flex items-center gap-1.5 justify-end">{control}</div>
      {edited && (
        <div className="col-span-2 flex items-center gap-2 text-[10.5px] text-dim">
          <span>
            {t("tuning.was", {
              value: `${fmt(def, cur)}${def.unit && !def.options && !def.bits ? ` ${def.unit}` : ""}`,
            })}
          </span>
          <FlagNote def={def} flags={flags} />
          <button
            className="ms-auto text-dim hover:text-fg flex items-center gap-1"
            onClick={() => discard(def.name)}
          >
            <RotateCcw size={11} aria-hidden /> {t("tuning.revert")}
          </button>
        </div>
      )}
    </div>
  );
}

/**
 * The bar at the bottom of a tuning page: how many edits wait, the button
 * that opens the review, discard, and taking the last write back.
 */
export function PendingBar() {
  const { t } = useTranslation();
  const pending = useTune((s) => s.pending);
  const last = useTune((s) => s.last);
  const n = Object.keys(pending).length;
  const hasLast = Object.keys(last).length > 0;
  if (!n && !hasLast) return null;
  return (
    <div className="sticky bottom-0 z-10 mt-3 mx-3 mb-1 flex items-center gap-2 rounded-lg border border-line bg-panel/95 backdrop-blur px-3 py-2 shadow-lg">
      {n > 0 ? (
        <>
          <span className="w-2 h-2 rounded-full bg-primary" aria-hidden />
          <span className="text-[12px]">
            {t("tuning.pending", { count: n })}
          </span>
          <button className="btn ms-auto" onClick={() => discard()}>
            {t("tuning.discard")}
          </button>
          <button className="btn btn-primary" onClick={openReview}>
            {t("tuning.reviewWrite")}
          </button>
        </>
      ) : (
        <span className="text-[12px] text-dim">{t("tuning.allWritten")}</span>
      )}
      {hasLast && (
        <button
          className={`btn ${n ? "" : "ms-auto"} flex items-center gap-1`}
          onClick={reviewUndo}
          title={t("tuning.undoHelp")}
        >
          <Undo2 size={13} aria-hidden /> {t("tuning.undo")}
        </button>
      )}
    </div>
  );
}

/** Review before writing: every change with old and new value, its size, and anything unusual. */
export function ReviewDialog() {
  const { t } = useTranslation();
  const list = useTune((s) => s.review);
  const writing = useTune((s) => s.writing);
  const armed = useApp((s) => !!s.t?.armed);
  // Keep the list in step with edits made while it is open (there are none
  // from the dialog itself, but a vehicle update can change "from").
  useApp((s) => s.params);
  const of = useApp((s) => s.paramsOf);
  const booted = useFrameBoot((s) => (of === null ? undefined : s.booted[of]));
  const reboots = (c: Change) => waitsForReboot(c, booted?.[c.name]);
  useEffect(() => {
    if (!list) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !useTune.getState().writing) {
        e.preventDefault();
        closeReview();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [list]);
  if (!list) return null;
  const isBlocked = blocked(list);
  const warned = list.some((c) => c.flags.length > 0);
  return (
    <div
      className="fixed inset-0 z-3000 bg-black/45 grid place-items-center p-4"
      onMouseDown={() => !writing && closeReview()}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="tune-review-title"
        className="panel bg-panel shadow-2xl w-full max-w-[560px]"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="px-4 pt-3.5 pb-2">
          <div id="tune-review-title" className="text-[14px] font-semibold">
            {t("tuning.review.title", { count: list.length })}
          </div>
          <p className="text-[11.5px] text-muted mt-0.5">
            {t(list.some(reboots) ? "tuning.review.leadReboot" : "tuning.review.lead")}
          </p>
        </div>
        {armed && (
          <div className="mx-4 mb-2 flex gap-2 items-start rounded border border-bad/50 bg-bad/10 px-2.5 py-2 text-[11.5px]">
            <AlertTriangle
              size={14}
              className="text-bad shrink-0 mt-px"
              aria-hidden
            />
            <span>{t("tuning.review.armed")}</span>
          </div>
        )}
        <div className="max-h-[50vh] overflow-y-auto border-y border-line">
          <table className="w-full text-[12px]">
            <thead className="sticky top-0 bg-panel">
              <tr className="text-[10px] uppercase tracking-wider text-dim">
                <th className="text-start font-semibold px-4 py-1">
                  {t("tuning.review.param")}
                </th>
                <th className="text-end font-semibold px-2 py-1">
                  {t("tuning.review.from")}
                </th>
                <th className="text-end font-semibold px-2 py-1">
                  {t("tuning.review.to")}
                </th>
                <th className="text-end font-semibold px-4 py-1">
                  {t("tuning.review.change")}
                </th>
              </tr>
            </thead>
            <tbody>
              {list.map((c) => (
                <ReviewLine key={c.name} c={c} reboot={reboots(c)} />
              ))}
            </tbody>
          </table>
        </div>
        <div className="flex items-center justify-end gap-2 px-4 py-3">
          {isBlocked ? (
            <span className="text-[11px] text-bad me-auto">
              {t("tuning.review.blocked")}
            </span>
          ) : warned ? (
            <span className="text-[11px] text-warn me-auto">
              {t("tuning.review.warned")}
            </span>
          ) : null}
          <button className="btn" onClick={closeReview} disabled={writing}>
            {t("tuning.review.cancel")}
          </button>
          <button
            className={`btn ${armed || warned ? "btn-danger" : "btn-primary"}`}
            disabled={isBlocked || writing}
            onClick={() => void writeReviewed()}
          >
            {writing
              ? t("tuning.review.writing")
              : t("tuning.review.write", { count: list.length })}
          </button>
        </div>
      </div>
    </div>
  );
}

function ReviewLine({ c, reboot }: { c: Change; reboot: boolean }) {
  const { t } = useTranslation();
  const p = pctChange(c.from, c.to);
  const unit = c.def.options || c.def.bits ? "" : (c.def.unit ?? "");
  return (
    <tr className="border-t border-line/50 align-top">
      <td className="px-4 py-1.5">
        <div className="font-mono text-[11.5px]">{c.name}</div>
        {c.linkedTo && (
          <div className="text-[10px] text-dim">
            {t("tuning.review.linked", { name: c.linkedTo })}
          </div>
        )}
        {reboot && <div className="text-[10.5px] text-warn">{t("paramDocs.rebootAfter")}</div>}
        {c.flags.map((f) => (
          <div
            key={f}
            className={`text-[10.5px] ${f === "hard" ? "text-bad" : "text-warn"}`}
          >
            {t(`tuning.flag.${f}`, flagRange(c.def, unit))}
          </div>
        ))}
      </td>
      <td className="px-2 py-1.5 text-end num text-muted whitespace-nowrap">
        {fmt(c.def, c.from)} {unit}
      </td>
      <td className="px-2 py-1.5 text-end num font-semibold whitespace-nowrap">
        {fmt(c.def, c.to)} {unit}
      </td>
      <td
        className={`px-4 py-1.5 text-end num whitespace-nowrap ${c.flags.includes("jump") ? "text-warn" : "text-dim"}`}
      >
        {p === undefined || c.def.options || c.def.bits
          ? "–"
          : isolate(`${p > 0 ? "+" : ""}${p.toFixed(Math.abs(p) < 10 ? 1 : 0)}%`)}
      </td>
    </tr>
  );
}

/** One editable cell of a PID table. Empty when the vehicle lacks the term. */
export function TuneCell({ def }: { def: TuneDef }) {
  const { cur, pending } = useTuneValue(def.name);
  const tip = useDocText(def.name);
  if (cur === undefined)
    return <span className="block text-center text-dim">·</span>;
  const value = pending ?? cur;
  const edited = pending !== undefined;
  const flags = edited ? review(def, cur, value) : [];
  const warn = flags.length > 0;
  return (
    <span
      title={`${def.name}${edited ? ` (${fmt(def, cur)})` : ""}${tip ? `\n${tip}` : ""}`}
      className="block"
    >
      <TuneInput
        def={def}
        value={value}
        onCommit={(v) => edit(def.name, toStored(def, v))}
        className={`w-full! ${edited ? (warn ? "border-warn text-warn" : "border-primary text-primary") : ""}`}
      />
    </span>
  );
}
