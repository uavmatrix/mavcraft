// Setup › Tuning for iNav and Betaflight boards: PIDs and rates in the
// active profile, and switching profiles.
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Save, Undo2 } from "lucide-react";
import { core, type MspSetting, type MspTuning } from "../../../lib/core";
import { errorText } from "../../../lib/actions";
import { AXES, BF_RATE_FIELDS, bfRate, inavBank, inavMaxRate, pidTerms, tuningNames, type BfRate } from "../../../lib/mspTuning";
import { useApp, useVehicle } from "../../../lib/store";
import { SectionTitle } from "../../../components/ParamControls";
import { Lead } from "../common";

type Msg = { ok: boolean; text: string } | null;
type Values = Record<string, string | null>;

const valuesOf = (t: MspTuning): Values => Object.fromEntries(t.settings.map((s) => [s.name, s.value]));

export function MspTuningPage() {
  const { t } = useTranslation();
  const fw = useApp((s) => s.t?.firmware);
  const armed = useVehicle((v) => v.armed, false);
  const names = tuningNames(fw);
  const key = names.join(",");
  const [board, setBoard] = useState<MspTuning | null>(null);
  const [edit, setEdit] = useState<Values>({});
  const [msg, setMsg] = useState<Msg>(null);
  const [busy, setBusy] = useState(false);
  // A save that failed part way: changes may be in the board's memory only.
  const [pending, setPending] = useState(false);

  const show = (r: MspTuning) => {
    setBoard(r);
    setEdit(valuesOf(r));
  };
  const load = useCallback(async () => {
    try {
      const r = await core.mspTuning(key.split(","));
      setBoard(r);
      setEdit(valuesOf(r));
      return null;
    } catch (e) {
      return errorText(e);
    }
  }, [key]);
  useEffect(() => {
    void load().then((err) => err && setMsg({ ok: false, text: err }));
  }, [load]);

  if (!board) {
    return (
      <div>
        <Lead>{msg ? msg.text : t("setup.msp.tune.loading")}</Lead>
        {msg && (
          <button className="btn h-7 px-3 mx-3" onClick={() => void load().then((err) => setMsg(err ? { ok: false, text: err } : null))}>
            {t("setup.msp.retry")}
          </button>
        )}
      </div>
    );
  }

  const byName = Object.fromEntries(board.settings.map((s) => [s.name, s])) as Record<string, MspSetting>;
  const from = valuesOf(board);
  const changed = Object.keys(edit).filter((n) => edit[n] != null && edit[n] !== from[n]);
  const dirty = changed.length > 0 || pending;
  const disabled = busy || armed;
  const set = (n: string, v: string) => {
    setMsg(null);
    setEdit({ ...edit, [n]: v });
  };

  const save = async () => {
    setBusy(true);
    setMsg(null);
    const want = { ...edit };
    try {
      // Into the profiles shown, saved and read back in one call; refused
      // if the board switched profile meanwhile.
      const back = await core.mspApplyTuning(
        changed.map((n) => [n, want[n]!] as [string, string]),
        names,
        board,
      );
      show(back);
      setPending(false);
      const got = valuesOf(back);
      const kept = changed.every((n) => got[n] === want[n]);
      setMsg(kept ? { ok: true, text: t("setup.msp.tune.saved") } : { ok: false, text: t("setup.msp.tune.notKept") });
    } catch (e) {
      const err = errorText(e);
      setPending(true);
      await load();
      setMsg({ ok: false, text: err });
    } finally {
      setBusy(false);
    }
  };
  const select = async (rate: boolean, index: number) => {
    setBusy(true);
    setMsg(null);
    try {
      show(await core.mspSelectProfile(rate, index, names));
    } catch (e) {
      const err = errorText(e);
      await load();
      setMsg({ ok: false, text: err });
    } finally {
      setBusy(false);
    }
  };

  const bank = fw === "inav" ? inavBank(from.pid_type, from.platform_type) : null;
  const terms = pidTerms(fw, bank).filter((c) => AXES.some((a) => byName[`${c.prefix}_${a}`]?.value != null));
  const field = (n: string) =>
    byName[n]?.value != null ? <Num s={byName[n]} label={n} value={edit[n] ?? ""} disabled={disabled} onCommit={(v) => set(n, v)} /> : <span className="text-dim text-center">–</span>;

  return (
    <div>
      <Lead>{t("setup.msp.tune.lead")}</Lead>
      <div className="px-3 pb-2 flex flex-wrap items-center gap-3 text-[11px] text-dim">
        <ProfilePicker label={t(fw === "betaflight" ? "setup.msp.tune.pidProfile" : "setup.msp.tune.profile")} at={board.profile} count={board.profiles} disabled={disabled || dirty} onPick={(i) => void select(false, i)} />
        {board.rate_profile != null && board.rate_profiles != null && (
          <ProfilePicker label={t("setup.msp.tune.rateProfile")} at={board.rate_profile} count={board.rate_profiles} disabled={disabled || dirty} onPick={(i) => void select(true, i)} />
        )}
        <span className="flex-1">{dirty ? t("setup.msp.tune.saveFirst") : ""}</span>
        {armed && <span className="text-warn">{t("setup.msp.tune.armedNoEdit")}</span>}
        <button className="btn h-7 px-3" disabled={!dirty || busy} onClick={() => (setMsg(null), setEdit(from))}>
          <Undo2 size={13} /> {t("setup.msp.ports.undo")}
        </button>
        <button className="btn btn-primary h-7 px-3" disabled={!dirty || disabled} onClick={() => void save()}>
          <Save size={13} /> {t("setup.msp.ports.save")}
        </button>
      </div>
      {msg && <p className={`px-3 pb-2 text-[11px] ${msg.ok ? "text-ok" : "text-bad"}`}>{msg.text}</p>}
      {fw === "inav" && from.ez_enabled === "ON" && <p className="px-3 pb-2 text-[11px] text-warn">{t("setup.msp.tune.ezTune")}</p>}

      <SectionTitle>{fw === "inav" && bank ? t(`setup.msp.tune.pids_${bank}`) : t("setup.msp.tune.pids")}</SectionTitle>
      {terms.length === 0 ? (
        <p className="px-3 text-[11px] text-dim">{t("setup.msp.tune.noPids")}</p>
      ) : (
        <Grid cols={terms.length}>
          <span />
          {terms.map((c) => (
            <span key={c.key} className="text-dim text-[10.5px] text-center" title={t(`setup.msp.tune.termHint.${c.key}`)}>
              {t(`setup.msp.tune.term.${c.key}`)}
            </span>
          ))}
          <span />
          {AXES.map((a) => (
            <Row key={a} label={t(`setup.msp.tune.axis.${a}`)}>
              {terms.map((c) => (
                <span key={c.key}>{field(`${c.prefix}_${a}`)}</span>
              ))}
            </Row>
          ))}
        </Grid>
      )}

      <SectionTitle>{t("setup.msp.tune.rates")}</SectionTitle>
      {fw === "betaflight" ? <BfRates byName={byName} edit={edit} field={field} disabled={disabled} onSet={set} /> : <InavRates byName={byName} edit={edit} field={field} manual={bank === "fw"} />}

      {(byName.thr_mid?.value != null || byName.thr_expo?.value != null) && (
        <>
          <SectionTitle>{t("setup.msp.tune.throttle")}</SectionTitle>
          <Grid cols={2}>
            <span />
            <span className="text-dim text-[10.5px] text-center">{t("setup.msp.tune.thrMid")}</span>
            <span className="text-dim text-[10.5px] text-center">{t("setup.msp.tune.thrExpo")}</span>
            <span />
            <Row label={t("setup.msp.tune.axis.throttle")}>
              <span>{field("thr_mid")}</span>
              <span>{field("thr_expo")}</span>
            </Row>
          </Grid>
        </>
      )}
    </div>
  );
}

function ProfilePicker({ label, at, count, disabled, onPick }: { label: string; at: number; count: number; disabled: boolean; onPick: (i: number) => void }) {
  return (
    <span className="flex items-center gap-1" role="group" aria-label={label}>
      <span>{label}</span>
      {Array.from({ length: count }, (_, i) => (
        <button key={i} className={`btn h-6 w-7 px-0 num ${i === at ? "btn-primary" : ""}`} aria-pressed={i === at} disabled={disabled && i !== at} onClick={() => i !== at && onPick(i)}>
          {i + 1}
        </button>
      ))}
    </span>
  );
}

function Grid({ cols, children }: { cols: number; children: React.ReactNode }) {
  return (
    <div className="grid gap-x-2 gap-y-1 px-3 items-center text-xs" style={{ gridTemplateColumns: `90px repeat(${cols}, 76px) 1fr` }}>
      {children}
    </div>
  );
}

/** One grid row: the label, the cells, then the rest of the line. */
function Row({ label, children, after }: { label: string; children: React.ReactNode; after?: React.ReactNode }) {
  return (
    <>
      <span>{label}</span>
      {children}
      <span className="text-[11px] text-dim">{after}</span>
    </>
  );
}

type FieldFn = (n: string) => React.ReactNode;

function InavRates({ byName, edit, field, manual }: { byName: Record<string, MspSetting>; edit: Values; field: FieldFn; manual: boolean }) {
  const { t } = useTranslation();
  const max = (n: string) => {
    const v = Number(edit[n]);
    return byName[n]?.value != null && isFinite(v) ? t("setup.msp.tune.maxRate", { v: inavMaxRate(v) }) : null;
  };
  // Manual-mode "rates" are servo travel in percent, not rotation rates.
  const block = (pre: string) => (
    <Grid cols={2}>
      <span />
      <span className="text-dim text-[10.5px] text-center" title={pre ? undefined : t("setup.msp.tune.inavRateHint")}>
        {t(pre ? "setup.msp.tune.servoTravel" : "setup.msp.tune.inavRate")}
      </span>
      <span className="text-dim text-[10.5px] text-center">{t("setup.msp.tune.expo")}</span>
      <span className="text-dim text-[10.5px]">{pre ? "" : t("setup.msp.tune.fullStick")}</span>
      {AXES.map((a) => (
        <Row key={a} label={t(`setup.msp.tune.axis.${a}`)} after={pre ? null : max(`${a}_rate`)}>
          <span>{field(`${pre}${a}_rate`)}</span>
          {/* Roll and pitch share one expo. */}
          <span>{a === "pitch" ? <span className="text-dim text-[10.5px] block text-center">{t("setup.msp.tune.sameAsRoll")}</span> : field(a === "yaw" ? `${pre}rc_yaw_expo` : `${pre}rc_expo`)}</span>
        </Row>
      ))}
    </Grid>
  );
  return (
    <>
      {block("")}
      {manual && byName.manual_roll_rate?.value != null && (
        <>
          <p className="px-3 pt-2 pb-1 text-[11px] text-dim">{t("setup.msp.tune.manualRates")}</p>
          {block("manual_")}
        </>
      )}
    </>
  );
}

function BfRates({ byName, edit, field, disabled, onSet }: { byName: Record<string, MspSetting>; edit: Values; field: FieldFn; disabled: boolean; onSet: (n: string, v: string) => void }) {
  const { t } = useTranslation();
  const type = edit.rates_type ?? "ACTUAL";
  const typeSetting = byName.rates_type;
  const rate = (a: string): BfRate | null => {
    const n = (f: string) => Number(edit[`${a}_${f}`]);
    const r = { type, rcRate: n("rc_rate"), srate: n("srate"), expo: n("expo"), limit: n("rate_limit"), quickExpo: edit.quickrates_rc_expo === "ON" };
    return [r.rcRate, r.srate, r.expo, r.limit].every(isFinite) ? r : null;
  };
  const labels = t(`setup.msp.tune.bfRateCols.${type}`, { returnObjects: true, defaultValue: null }) as Record<string, string> | null;
  return (
    <>
      {typeSetting?.value != null && (
        <div className="px-3 pb-2 flex items-center gap-2 text-xs">
          <span>{t("setup.msp.tune.ratesType")}</span>
          <select className="input h-6 px-1 text-xs" aria-label={t("setup.msp.tune.ratesType")} value={type} disabled={disabled} onChange={(e) => onSet("rates_type", e.target.value)}>
            {typeSetting.values.map((v) => (
              <option key={v} value={v}>
                {v}
              </option>
            ))}
          </select>
          {type === "QUICK" && byName.quickrates_rc_expo?.value != null && (
            <label className="flex items-center gap-1 text-[11px] text-dim">
              {t("setup.msp.tune.quickExpo")}
              <select className="input h-6 px-1 text-xs" value={edit.quickrates_rc_expo ?? ""} disabled={disabled} onChange={(e) => onSet("quickrates_rc_expo", e.target.value)}>
                {byName.quickrates_rc_expo.values.map((v) => (
                  <option key={v} value={v}>
                    {v}
                  </option>
                ))}
              </select>
            </label>
          )}
        </div>
      )}
      <Grid cols={BF_RATE_FIELDS.length}>
        <span />
        {BF_RATE_FIELDS.map((f) => (
          <span key={f} className="text-dim text-[10.5px] text-center">
            {labels?.[f] ?? t(`setup.msp.tune.bfRate.${f}`)}
          </span>
        ))}
        <span className="text-dim text-[10.5px]">{t("setup.msp.tune.fullStick")}</span>
        {AXES.map((a) => {
          const r = rate(a);
          return (
            <Row key={a} label={t(`setup.msp.tune.axis.${a}`)} after={r && <RateCurve r={r} />}>
              {BF_RATE_FIELDS.map((f) => (
                <span key={f}>{field(`${a}_${f}`)}</span>
              ))}
            </Row>
          );
        })}
      </Grid>
      <p className="px-3 pt-1 text-[10.5px] text-dim">{t("setup.msp.tune.bfRateNote")}</p>
    </>
  );
}

/** The stick-to-rate curve and the full-stick rate, from Betaflight's own formulas. */
function RateCurve({ r }: { r: BfRate }) {
  const { t } = useTranslation();
  const max = Math.round(bfRate(r, 1));
  const W = 72;
  const H = 22;
  const top = Math.max(1, Math.abs(max), 200);
  const pts = Array.from({ length: 25 }, (_, i) => {
    const s = i / 24;
    return `${(s * W).toFixed(1)},${(H - (bfRate(r, s) / top) * H).toFixed(1)}`;
  }).join(" ");
  return (
    <span className="flex items-center gap-2">
      <svg width={W} height={H} className="shrink-0" aria-hidden>
        <rect x={0} y={0} width={W} height={H} className="fill-raised" rx={2} />
        <polyline points={pts} fill="none" className="stroke-primary" strokeWidth={1.5} />
      </svg>
      <span className="num">{t("setup.msp.tune.maxRate", { v: max })}</span>
    </span>
  );
}

function Num({ s, label, value, disabled, onCommit }: { s: MspSetting; label: string; value: string; disabled: boolean; onCommit: (v: string) => void }) {
  const [text, setText] = useState(value);
  useEffect(() => setText(value), [value]);
  if (s.values.length) {
    return (
      <select className="input h-6 px-1 text-xs w-full" aria-label={label} value={value} disabled={disabled} onChange={(e) => onCommit(e.target.value)}>
        {!s.values.includes(value) && <option value={value}>{value}</option>}
        {s.values.map((x) => (
          <option key={x} value={x}>
            {x}
          </option>
        ))}
      </select>
    );
  }
  const commit = () => {
    const n = Number(text);
    if (text.trim() === "" || !Number.isInteger(n)) return setText(value);
    const c = Math.max(s.min ?? n, Math.min(s.max ?? n, n));
    if (String(c) !== value) onCommit(String(c));
    setText(String(c));
  };
  return (
    <input
      className="input h-6 px-1 num text-end text-xs w-full"
      type="number"
      aria-label={label}
      min={s.min ?? undefined}
      max={s.max ?? undefined}
      value={text}
      disabled={disabled}
      title={s.min != null && s.max != null ? `${s.min}–${s.max}` : undefined}
      onChange={(e) => setText(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
    />
  );
}
