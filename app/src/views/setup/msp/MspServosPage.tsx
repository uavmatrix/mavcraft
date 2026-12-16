// Setup › Servos for INAV boards: each servo's travel and rate, and the
// servo mixer rules (which input moves which servo, how much). Changes are
// live, but the board picks the servo outputs it drives when it starts
// (computeServoCount: from the first to the last servo a rule names), so a
// first rule or a rule for a servo outside that range needs a restart. The
// rules belong to the mixer profile the page read (lib/mspServos.ts, core
// msp/servos.rs).
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Plus, Save, Trash2, Undo2 } from "lucide-react";
import { core, type MspServoConfig, type MspServoRule, type MspServos } from "../../../lib/core";
import { errorText } from "../../../lib/actions";
import { INPUTS, LOGIC_CONDITIONS, OUTPUT_MAX, OUTPUT_MIN, changedConfigs, configOk, ruleOk, sameRules, shownServos } from "../../../lib/mspServos";
import { useVehicle } from "../../../lib/store";
import { SectionTitle } from "../../../components/ParamControls";
import { Lead } from "../common";

type Msg = { ok: boolean; text: string } | null;
type Edit = { configs: MspServoConfig[]; rules: MspServoRule[] };
const POLL_MS = 300;
/** Bars span everything the page accepts (OUTPUT_MIN..OUTPUT_MAX). */
const pct = (v: number) => `${Math.max(0, Math.min(100, ((v - OUTPUT_MIN) / (OUTPUT_MAX - OUTPUT_MIN)) * 100))}%`;

export function MspServosPage() {
  const { t } = useTranslation();
  const armed = useVehicle((v) => v.armed, false);
  const [board, setBoard] = useState<MspServos | null>(null);
  const [edit, setEdit] = useState<Edit | null>(null);
  const [msg, setMsg] = useState<Msg>(null);
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState(false);
  const [all, setAll] = useState(false);
  const outputs = useServoOutputs();

  const load = useCallback(async () => {
    try {
      const s = await core.mspServos();
      setBoard(s);
      setEdit({ configs: s.configs, rules: s.rules });
      return null;
    } catch (e) {
      return errorText(e);
    }
  }, []);
  useEffect(() => {
    void load().then((err) => err && setMsg({ ok: false, text: err }));
  }, [load]);

  if (!board || !edit) {
    return (
      <div>
        <Lead>{msg ? msg.text : t("setup.msp.servos.loading")}</Lead>
        {msg && (
          <button className="btn h-7 px-3 mx-3" onClick={() => void load().then((err) => setMsg(err ? { ok: false, text: err } : null))}>
            {t("setup.msp.retry")}
          </button>
        )}
      </div>
    );
  }

  const servos = board.configs.length;
  const configs = changedConfigs(board.configs, edit.configs);
  const rulesChanged = !sameRules(board.rules, edit.rules);
  const badConfig = new Set(edit.configs.flatMap((c, i) => (configOk(c) ? [] : [i])));
  const badRule = new Set(edit.rules.flatMap((r, i) => (ruleOk(r, servos) ? [] : [i])));
  const invalid = badConfig.size > 0 || badRule.size > 0;
  const dirty = configs.length > 0 || rulesChanged || pending;
  const disabled = busy || armed;
  const set = (patch: Partial<Edit>) => {
    setMsg(null);
    setEdit({ ...edit, ...patch });
  };
  const setConfig = (i: number, patch: Partial<MspServoConfig>) => set({ configs: edit.configs.map((c, j) => (j === i ? { ...c, ...patch } : c)) });
  const setRule = (i: number, patch: Partial<MspServoRule>) => set({ rules: edit.rules.map((r, j) => (j === i ? { ...r, ...patch } : r)) });

  const save = async () => {
    setBusy(true);
    setMsg(null);
    try {
      // Checked, written, saved and read back in one call, pinned to this board.
      const back = await core.mspApplyServos({ configs, rules: rulesChanged ? edit.rules : null, mixer_profile: board.mixer_profile });
      setBoard(back);
      setEdit({ configs: back.configs, rules: back.rules });
      setPending(false);
      setMsg({ ok: true, text: t("setup.msp.servos.saved") });
    } catch (e) {
      const err = errorText(e);
      setPending(true);
      await load();
      setMsg({ ok: false, text: err });
    } finally {
      setBusy(false);
    }
  };

  const shown = shownServos(edit.rules, edit.configs, all);

  return (
    <div>
      <Lead>{t("setup.msp.servos.lead")}</Lead>
      <div className="px-3 pb-2 flex items-center gap-3 text-[11px] text-dim">
        <span className="flex-1">{t("setup.msp.servos.note")}</span>
        {armed && <span className="text-warn">{t("setup.msp.rx.armedNoEdit")}</span>}
        <button className="btn h-7 px-3" disabled={!dirty || busy} onClick={() => (setMsg(null), setEdit({ configs: board.configs, rules: board.rules }))}>
          <Undo2 size={13} /> {t("setup.msp.ports.undo")}
        </button>
        <button className="btn btn-primary h-7 px-3" disabled={!dirty || disabled || invalid} onClick={() => void save()}>
          <Save size={13} /> {t("setup.msp.ports.save")}
        </button>
      </div>
      {msg && <p className={`px-3 pb-2 text-[11px] ${msg.ok ? "text-ok" : "text-bad"}`}>{msg.text}</p>}
      {invalid && <p className="px-3 pb-2 text-[11px] text-bad">{t("setup.msp.servos.invalid")}</p>}

      <SectionTitle>
        {t("setup.msp.servos.servos")}
        <label className="ms-3 inline-flex items-center gap-1 normal-case text-dim font-normal">
          <input type="checkbox" checked={all} onChange={(e) => setAll(e.target.checked)} /> {t("setup.msp.servos.showAll", { n: servos })}
        </label>
      </SectionTitle>
      <div className="grid gap-x-2 gap-y-1 px-3 items-center text-xs" style={{ gridTemplateColumns: "48px repeat(4, 72px) 64px minmax(160px, 1fr) 44px" }}>
        {["servo", "min", "middle", "max", "rate", "reverse", "output", ""].map((k, i) => (
          <span key={i} className={`text-[10.5px] text-dim ${i >= 1 && i <= 4 ? "text-end" : ""}`}>
            {k && t(`setup.msp.servos.col.${k}`)}
          </span>
        ))}
        {shown.map((i) => {
          const c = edit.configs[i];
          const bad = badConfig.has(i);
          const label = (k: string) => `${t("setup.msp.servos.col.servo")} ${i + 1} ${t(`setup.msp.servos.col.${k}`)}`;
          return (
            <div key={i} className="contents">
              <span className="num">{i + 1}</span>
              <NumCell label={label("min")} value={c.min} bad={bad} disabled={disabled} onCommit={(v) => setConfig(i, { min: v })} />
              <NumCell label={label("middle")} value={c.middle} bad={bad} disabled={disabled} onCommit={(v) => setConfig(i, { middle: v })} />
              <NumCell label={label("max")} value={c.max} bad={bad} disabled={disabled} onCommit={(v) => setConfig(i, { max: v })} />
              <NumCell label={label("rate")} value={Math.abs(c.rate)} min={0} bad={bad} disabled={disabled} onCommit={(v) => setConfig(i, { rate: c.rate < 0 ? -v : v })} />
              <input type="checkbox" className="justify-self-start" aria-label={label("reverse")} checked={c.rate < 0} disabled={disabled} onChange={(e) => setConfig(i, { rate: (e.target.checked ? -1 : 1) * Math.abs(c.rate) })} />
              <OutputBar value={outputs[i]} config={board.configs[i]} />
              <span />
            </div>
          );
        })}
      </div>
      <p className="px-3 pt-1 text-[10.5px] text-dim">{t("setup.msp.servos.servosNote")}</p>

      <SectionTitle>
        {t("setup.msp.servos.rules")}
        <span className="ms-2 normal-case text-dim">{t("setup.msp.frame.mixerProfile", { n: board.mixer_profile + 1 })}</span>
      </SectionTitle>
      <div className="grid gap-x-2 gap-y-1 px-3 items-center text-xs" style={{ gridTemplateColumns: "28px 90px minmax(160px, 240px) 72px 64px 80px 28px" }}>
        {["n", "servo", "input", "rate", "speed", "condition", ""].map((k, i) => (
          <span key={i} className="text-[10.5px] text-dim">
            {k && t(`setup.msp.servos.rcol.${k}`)}
          </span>
        ))}
        {edit.rules.map((r, i) => {
          const bad = badRule.has(i);
          const label = (k: string) => `${t("setup.msp.servos.rcol.n")} ${i + 1} ${t(`setup.msp.servos.rcol.${k}`)}`;
          return (
            <div key={i} className="contents">
              <span className="num text-dim">{i + 1}</span>
              <select className="input h-6 px-1 text-xs" aria-label={label("servo")} value={r.target} disabled={disabled} onChange={(e) => setRule(i, { target: Number(e.target.value) })}>
                {board.configs.map((_, s) => (
                  <option key={s} value={s}>
                    {t("setup.msp.servos.servoN", { n: s + 1 })}
                  </option>
                ))}
              </select>
              <select className={`input h-6 px-1 text-xs ${bad && !INPUTS.some((x) => x.id === r.input) ? "border-bad" : ""}`} aria-label={label("input")} value={r.input} disabled={disabled} onChange={(e) => setRule(i, { input: Number(e.target.value) })}>
                {!INPUTS.some((x) => x.id === r.input) && <option value={r.input}>{r.input}</option>}
                {INPUTS.map((x) => (
                  <option key={x.id} value={x.id}>
                    {t(`setup.msp.servos.input.${x.key}`, { n: x.ch })}
                  </option>
                ))}
              </select>
              <NumCell label={label("rate")} value={r.rate} bad={bad && (r.rate === 0 || Math.abs(r.rate) > 1000)} disabled={disabled} onCommit={(v) => setRule(i, { rate: v })} />
              <NumCell label={label("speed")} value={r.speed} bad={bad && (r.speed < 0 || r.speed > 255)} disabled={disabled} onCommit={(v) => setRule(i, { speed: v })} />
              <select className="input h-6 px-1 text-xs" aria-label={label("condition")} value={r.condition} disabled={disabled} onChange={(e) => setRule(i, { condition: Number(e.target.value) })}>
                <option value={-1}>{t("setup.msp.servos.always")}</option>
                {Array.from({ length: LOGIC_CONDITIONS }, (_, n) => (
                  <option key={n} value={n}>
                    {t("setup.msp.servos.logicN", { n })}
                  </option>
                ))}
              </select>
              <button className="btn h-6 w-6 p-0 justify-center" aria-label={t("setup.msp.remove")} disabled={disabled} onClick={() => set({ rules: edit.rules.filter((_, j) => j !== i) })}>
                <Trash2 size={12} />
              </button>
            </div>
          );
        })}
      </div>
      {edit.rules.length === 0 && <p className="px-3 text-[11px] text-dim">{t("setup.msp.servos.noRules")}</p>}
      <div className="px-3 pt-2 flex items-center gap-2">
        <button className="btn h-6 px-2 text-xs" disabled={disabled || edit.rules.length >= board.max_rules} onClick={() => set({ rules: [...edit.rules, { target: 0, input: 0, rate: 100, speed: 0, condition: -1 }] })}>
          <Plus size={12} /> {t("setup.msp.servos.addRule")}
        </button>
        <span className="text-[10.5px] text-dim">{t("setup.msp.servos.rulesNote", { n: board.max_rules })}</span>
      </div>
    </div>
  );
}

/** A whole number, committed on blur or Enter; anything else (or below `min`) goes back to the value. */
function NumCell({ label, value, min, bad, disabled, onCommit }: { label: string; value: number; min?: number; bad: boolean; disabled: boolean; onCommit: (v: number) => void }) {
  const [text, setText] = useState(String(value));
  useEffect(() => setText(String(value)), [value]);
  const commit = () => {
    const n = Number(text);
    // The rate box holds the size only: direction is the Reverse box.
    if (text.trim() === "" || !Number.isInteger(n) || (min != null && n < min)) return setText(String(value));
    setText(String(n));
    if (n !== value) onCommit(n);
  };
  return (
    <input
      className={`input h-6 px-1 num text-end text-xs ${bad ? "border-bad" : ""}`}
      aria-label={label}
      aria-invalid={bad}
      value={text}
      disabled={disabled}
      onChange={(e) => setText(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
    />
  );
}

/** The servo's output now, on its saved travel. */
function OutputBar({ value, config }: { value: number | undefined; config: MspServoConfig }) {
  return (
    <div className="flex items-center gap-2">
      <div className="relative h-2.5 flex-1 rounded-sm bg-raised overflow-hidden">
        <div className="absolute top-0 bottom-0 bg-dim/30" style={{ left: pct(config.min), width: `calc(${pct(config.max)} - ${pct(config.min)})` }} />
        <div className="absolute top-0 bottom-0 w-px bg-dim/60" style={{ left: pct(config.middle) }} />
        {value ? <div className="absolute top-0 bottom-0 w-0.5 bg-primary" style={{ left: `calc(${pct(value)} - 1px)` }} /> : null}
      </div>
      <span className="num w-10 text-end">{value || "–"}</span>
    </div>
  );
}

/** Servo outputs, polled once for the page while it is open. */
function useServoOutputs(): number[] {
  const [out, setOut] = useState<number[]>([]);
  useEffect(() => {
    let live = true;
    let inflight = false;
    const tick = () => {
      if (inflight) return;
      inflight = true;
      core
        .mspServoOutputs()
        .then((o) => live && setOut(o))
        .catch(() => {})
        .finally(() => (inflight = false));
    };
    tick();
    const id = setInterval(tick, POLL_MS);
    return () => {
      live = false;
      clearInterval(id);
    };
  }, []);
  return out;
}
