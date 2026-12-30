// Setup › Frame for iNav and Betaflight boards: the mixer. iNav keeps its
// own motor rules (one per motor: throttle, roll, pitch, yaw weights);
// Betaflight picks a built-in mixer type. The diagram shows where each motor
// sits and which way it spins, from the weights (lib/mspMixer.ts). The board
// builds its mixer when it starts, so every change needs a restart.
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { Plus, Save, Trash2, Undo2 } from "lucide-react";
import { core, type MspMixer, type MspMotorRule, type MspSetting } from "../../../lib/core";
import { errorText } from "../../../lib/actions";
import { isReversed, mixerSettingNames, motorSpots, parseWeight, sameRules, spin } from "../../../lib/mspMixer";
import { noteMspRestart } from "../../../lib/mspRestart";
import { useApp, useVehicle } from "../../../lib/store";
import { SectionTitle } from "../../../components/ParamControls";
import { Lead } from "../common";
import { RestartNote, useRestartWaits } from "./RestartNote";

type Msg = { ok: boolean; text: string } | null;
type Edit = { settings: Record<string, string | null>; rules: MspMotorRule[]; bfMode: number | null };

const toEdit = (m: MspMixer): Edit => ({ settings: Object.fromEntries(m.settings.map((s) => [s.name, s.value])), rules: m.rules, bfMode: m.bf_mode });
const AXES = ["throttle", "roll", "pitch", "yaw"] as const;

export function MspFramePage() {
  const { t } = useTranslation();
  const fw = useApp((s) => s.t?.firmware);
  const armed = useVehicle((v) => v.armed, false);
  const names = mixerSettingNames(fw);
  const [board, setBoard] = useState<MspMixer | null>(null);
  const [edit, setEdit] = useState<Edit | null>(null);
  const [msg, setMsg] = useState<Msg>(null);
  const [busy, setBusy] = useState(false);
  // A save that failed part way: changes may be in the board's memory only.
  const [pending, setPending] = useState(false);
  const waits = useRestartWaits("frame");
  // Weight boxes holding text that isn't a weight ("motor:axis"): Save waits.
  const [bad, setBad] = useState<Set<string>>(new Set());
  // Bumped when rows are replaced or removed: the boxes start again from the values.
  const [rowsGen, setRowsGen] = useState(0);
  const key = names.join(",");
  const bf = fw === "betaflight";

  const load = useCallback(async () => {
    try {
      const m = await core.mspMixer(key.split(","));
      setBoard(m);
      setEdit(toEdit(m));
      setBad(new Set());
      setRowsGen((g) => g + 1);
      return null;
    } catch (e) {
      return errorText(e);
    }
  }, [key]);
  useEffect(() => {
    void load().then((err) => err && setMsg({ ok: false, text: err }));
  }, [load]);

  if (!board || !edit) {
    return (
      <div>
        <Lead>{msg ? msg.text : t("setup.msp.frame.loading")}</Lead>
        {msg && (
          <button className="btn h-7 px-3 mx-3" onClick={() => void load().then((err) => setMsg(err ? { ok: false, text: err } : null))}>
            {t("setup.msp.retry")}
          </button>
        )}
      </div>
    );
  }

  const byName = Object.fromEntries(board.settings.map((s) => [s.name, s])) as Record<string, MspSetting>;
  const has = (n: string) => byName[n]?.value != null;
  const from = toEdit(board);
  const changedSettings = Object.keys(edit.settings).filter((n) => edit.settings[n] !== from.settings[n] && edit.settings[n] != null);
  const rulesChanged = !bf && !sameRules(edit.rules, board.rules);
  const modeChanged = bf && edit.bfMode !== board.bf_mode;
  const noThrottle = !bf && edit.rules.some((r) => Math.abs(r.throttle) < 0.0005);
  const dirty = changedSettings.length > 0 || rulesChanged || modeChanged || pending;
  const disabled = busy || armed;
  const set = (patch: Partial<Edit>) => {
    setMsg(null);
    setEdit({ ...edit, ...patch });
  };
  const setSetting = (n: string, v: string) => set({ settings: { ...edit.settings, [n]: v } });
  // Rows added, removed or replaced: typed text in the boxes no longer lines up.
  const setRows = (rules: MspMotorRule[]) => {
    set({ rules });
    setBad(new Set());
    setRowsGen((g) => g + 1);
  };
  const markBad = (k: string, isBad: boolean) =>
    setBad((b) => {
      if (b.has(k) === isBad) return b;
      const n = new Set(b);
      if (isBad) n.add(k);
      else n.delete(k);
      return n;
    });

  const save = async () => {
    const sysid = useApp.getState().t?.sysid;
    setBusy(true);
    setMsg(null);
    const want = edit;
    const sent = changedSettings;
    try {
      // Set, save and read back in one call, pinned to this board.
      const back = await core.mspApplyMixer({ settings: sent.map((n) => [n, want.settings[n]!] as [string, string]), rules: rulesChanged ? want.rules : null, bf_mode: modeChanged ? want.bfMode : null, mixer_profile: board.mixer_profile }, names);
      setBoard(back);
      setEdit(toEdit(back));
      setBad(new Set());
      setRowsGen((g) => g + 1);
      setPending(false);
      const got = toEdit(back);
      const kept = sent.every((n) => got.settings[n] === want.settings[n]);
      if (sysid !== undefined) noteMspRestart(sysid, "frame");
      setMsg(kept ? { ok: true, text: t("setup.msp.frame.saved") } : { ok: false, text: t("setup.msp.frame.notKept") });
    } catch (e) {
      const err = errorText(e);
      setPending(true);
      await load();
      setMsg({ ok: false, text: err });
    } finally {
      setBusy(false);
    }
  };

  const reversed = isReversed(fw, edit.settings);
  const bfLayout = board.layouts.find((l) => l.id === edit.bfMode);
  const shown = bf ? (bfLayout?.rules ?? []) : edit.rules;
  const max = board.max_motors ?? 0;
  const platform = edit.settings.platform_type;

  return (
    <div>
      <Lead>{t(bf ? "setup.msp.frame.leadBf" : "setup.msp.frame.leadInav")}</Lead>
      <div className="px-3 pb-2 flex items-center gap-3 text-[11px] text-dim">
        <span className="flex-1">{t("setup.msp.frame.note")}</span>
        {armed && <span className="text-warn">{t("setup.msp.rx.armedNoEdit")}</span>}
        <button className="btn h-7 px-3" disabled={!(dirty || bad.size > 0) || busy} onClick={() => (setMsg(null), setRows(from.rules), setEdit(from))}>
          <Undo2 size={13} /> {t("setup.msp.ports.undo")}
        </button>
        <button className="btn btn-primary h-7 px-3" disabled={!dirty || disabled || noThrottle || bad.size > 0} onClick={() => void save()}>
          <Save size={13} /> {t("setup.msp.ports.save")}
        </button>
      </div>
      {/* "Saved, restart it" goes once it has restarted. */}
      {msg && (waits || !msg.ok) && <p className={`px-3 pb-2 text-[11px] ${msg.ok ? "text-ok" : "text-bad"}`}>{msg.text}</p>}
      <RestartNote page="frame" text={t("setup.msp.frame.restart")} />

      <SectionTitle>
        {t("setup.msp.frame.frame")}
        {board.mixer_profile != null && <span className="ms-2 normal-case text-dim">{t("setup.msp.frame.mixerProfile", { n: board.mixer_profile + 1 })}</span>}
      </SectionTitle>
      <Rows>
        {bf ? (
          <Row label={t("setup.msp.frame.type")}>
            <select className="input h-6 px-1 text-xs" aria-label={t("setup.msp.frame.type")} value={edit.bfMode ?? ""} disabled={disabled} onChange={(e) => set({ bfMode: Number(e.target.value) })}>
              {!bfLayout && <option value={edit.bfMode ?? ""}>{edit.bfMode ?? "–"}</option>}
              {board.layouts.map((l) => (
                <option key={l.id} value={l.id}>
                  {layoutName(t, l.name)}
                </option>
              ))}
            </select>
          </Row>
        ) : (
          has("platform_type") && <Field s={byName.platform_type} label={t("setup.msp.frame.platform")} value={platform} disabled={disabled} onChange={(v) => setSetting("platform_type", v)} />
        )}
        {(["motor_direction_inverted", "yaw_motors_reversed"] as const).map(
          (n) => has(n) && <Field key={n} s={byName[n]} label={t("setup.msp.frame.reversed")} hint={t("setup.msp.frame.reversedHint")} value={edit.settings[n]} disabled={disabled} onChange={(v) => setSetting(n, v)} />,
        )}
        {!bf && has("has_flaps") && platform === "AIRPLANE" && <Field s={byName.has_flaps} label={t("setup.msp.frame.flaps")} hint={t("setup.msp.frame.flapsHint")} value={edit.settings.has_flaps} disabled={disabled} onChange={(v) => setSetting("has_flaps", v)} />}
      </Rows>

      <SectionTitle>{t("setup.msp.frame.motors")}</SectionTitle>
      <div className="px-3 flex flex-wrap gap-4 items-start">
        <Diagram rules={shown} reversed={reversed} />
        <div className="flex-1 min-w-[320px]">
          {bf && !bfLayout?.rules.length && <p className="text-[11px] text-dim pb-2">{t("setup.msp.frame.bfNoTable")}</p>}
          {!bf && (
            <div className="flex items-center gap-2 pb-2 text-xs">
              <select
                className="input h-6 px-1 text-xs"
                aria-label={t("setup.msp.frame.startFrom")}
                value=""
                disabled={disabled}
                onChange={(e) => {
                  const l = board.layouts.find((x) => String(x.id) === e.target.value);
                  if (l) setRows(l.rules.slice(0, max));
                }}
              >
                <option value="">{t("setup.msp.frame.startFrom")}</option>
                {board.layouts
                  .filter((l) => l.rules.length <= max)
                  .map((l) => (
                    <option key={l.id} value={l.id}>
                      {layoutName(t, l.name)}
                    </option>
                  ))}
              </select>
              <button className="btn h-6 px-2" disabled={disabled || edit.rules.length >= max} onClick={() => set({ rules: [...edit.rules, { throttle: 1, roll: 0, pitch: 0, yaw: 0 }] })}>
                <Plus size={12} /> {t("setup.msp.frame.addMotor")}
              </button>
              <span className="text-[10.5px] text-dim">{t("setup.msp.frame.maxMotors", { n: max })}</span>
            </div>
          )}
          {shown.length > 0 && <RuleTable key={rowsGen} rules={shown} reversed={reversed} editable={!bf && !disabled} onChange={(rules) => set({ rules })} onRemove={(i) => setRows(edit.rules.filter((_, j) => j !== i))} onBad={markBad} />}
          {bad.size > 0 && <p className="text-[11px] text-bad pt-1">{t("setup.msp.frame.badWeights")}</p>}
          {!bf && edit.rules.length === 0 && <p className="text-[11px] text-dim">{t("setup.msp.frame.noRules")}</p>}
          {noThrottle && <p className="text-[11px] text-bad pt-1">{t("setup.msp.frame.needThrottle")}</p>}
          <p className="text-[10.5px] text-dim pt-2">{t(bf ? "setup.msp.frame.tableNoteBf" : "setup.msp.frame.tableNoteInav")}</p>
        </div>
      </div>
    </div>
  );
}

/** A Betaflight mixer name as people know it (QUADX → Quad X), or the name itself. */
const layoutName = (t: TFunction, name: string) => t(`setup.msp.frame.layout.${name}`, { defaultValue: name });

function RuleTable({ rules, reversed, editable, onChange, onRemove, onBad }: { rules: MspMotorRule[]; reversed: boolean; editable: boolean; onChange: (r: MspMotorRule[]) => void; onRemove: (i: number) => void; onBad: (key: string, bad: boolean) => void }) {
  const { t } = useTranslation();
  const setW = (i: number, axis: (typeof AXES)[number], w: number) => onChange(rules.map((r, j) => (j === i ? { ...r, [axis]: w } : r)));
  return (
    <div className="grid gap-x-2 gap-y-1 items-center text-xs" style={{ gridTemplateColumns: `40px repeat(4, 72px) 60px ${editable ? "28px" : ""}` }}>
      <span className="text-[10.5px] text-dim">{t("setup.msp.frame.motor")}</span>
      {AXES.map((a) => (
        <span key={a} className="text-[10.5px] text-dim text-end">
          {t(`setup.msp.frame.axis.${a}`)}
        </span>
      ))}
      <span className="text-[10.5px] text-dim">{t("setup.msp.frame.spin")}</span>
      {editable && <span />}
      {rules.map((r, i) => {
        const s = spin(r, reversed);
        return (
          <div key={i} className="contents">
            <span className="num">{i + 1}</span>
            {AXES.map((a) =>
              editable ? (
                <WeightInput key={a} label={`${t("setup.msp.frame.motor")} ${i + 1} ${t(`setup.msp.frame.axis.${a}`)}`} value={r[a]} onCommit={(w) => setW(i, a, w)} onBad={(b) => onBad(`${i}:${a}`, b)} />
              ) : (
                <span key={a} className="num text-end">
                  {fmt(r[a])}
                </span>
              ),
            )}
            <span className={s ? "" : "text-dim"}>{s ? t(`setup.msp.frame.${s}`) : "–"}</span>
            {editable && (
              <button className="btn h-6 w-6 p-0 justify-center" aria-label={t("setup.msp.remove")} onClick={() => onRemove(i)}>
                <Trash2 size={12} />
              </button>
            )}
          </div>
        );
      })}
    </div>
  );
}

const fmt = (w: number) => (Math.round(w * 1000) / 1000).toFixed(3);

function WeightInput({ label, value, onCommit, onBad }: { label: string; value: number; onCommit: (w: number) => void; onBad: (bad: boolean) => void }) {
  const [text, setText] = useState(fmt(value));
  const [bad, setBad] = useState(false);
  useEffect(() => (setText(fmt(value)), setBad(false)), [value]);
  // The page blocks Save while any box holds text that isn't a weight.
  useEffect(() => onBad(bad), [bad, onBad]);
  const commit = () => {
    const w = parseWeight(text);
    if (w == null) return setBad(true);
    setBad(false);
    setText(fmt(w));
    if (w !== value) onCommit(w);
  };
  return (
    <input
      className={`input h-6 px-1 num text-end text-xs ${bad ? "border-bad" : ""}`}
      aria-label={label}
      value={text}
      onChange={(e) => setText(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
    />
  );
}

/** Top view, nose up: each motor at its place, numbered, with its spin. */
function Diagram({ rules, reversed }: { rules: MspMotorRule[]; reversed: boolean }) {
  const { t } = useTranslation();
  const spots = motorSpots(rules);
  const R = 70;
  const C = 100;
  return (
    <svg width={200} height={200} viewBox="0 0 200 200" role="img" aria-label={t("setup.msp.frame.diagram")} className="shrink-0">
      <path d={`M${C} 22 l-7 12 h14 z`} className="fill-primary" />
      <text x={C} y={14} textAnchor="middle" className="fill-dim" fontSize={9}>
        {t("setup.msp.frame.front")}
      </text>
      <rect x={C - 10} y={C - 14} width={20} height={28} rx={4} className="fill-raised stroke-line" />
      {spots.map((p, i) => {
        const x = C + p.x * R + p.stack * 10;
        const y = C + p.y * R + p.stack * 10;
        const s = spin(rules[i], reversed);
        return (
          <g key={i}>
            <line x1={C} y1={C} x2={C + p.x * R} y2={C + p.y * R} className="stroke-dim" strokeWidth={2} />
            <circle cx={x} cy={y} r={16} className={`${p.stack ? "fill-panel" : "fill-raised"} ${s === "cw" ? "stroke-primary" : s === "ccw" ? "stroke-ok" : "stroke-dim"}`} strokeWidth={2} />
            {s && <path d={arc(x, y, 12, s)} className={s === "cw" ? "stroke-primary" : "stroke-ok"} fill="none" strokeWidth={1.5} />}
            <text x={x} y={y + 4} textAnchor="middle" fontSize={11} className="fill-fg num">
              {i + 1}
            </text>
          </g>
        );
      })}
      <text x={4} y={196} fontSize={9} className="fill-primary">
        ● {t("setup.msp.frame.cw")}
      </text>
      <text x={196} y={196} textAnchor="end" fontSize={9} className="fill-ok">
        {t("setup.msp.frame.ccw")} ●
      </text>
    </svg>
  );
}

/** A three-quarter arc with an arrow head showing the spin. */
function arc(x: number, y: number, r: number, s: "cw" | "ccw"): string {
  const a0 = -Math.PI / 2;
  const a1 = s === "cw" ? a0 + 1.5 * Math.PI : a0 - 1.5 * Math.PI;
  const p = (a: number) => [x + r * Math.cos(a), y + r * Math.sin(a)];
  const [sx, sy] = p(a0);
  const [ex, ey] = p(a1);
  const sweep = s === "cw" ? 1 : 0;
  // Arrow head at the end, along the direction of travel.
  const d = s === "cw" ? 1 : -1;
  const tx = -Math.sin(a1) * d;
  const ty = Math.cos(a1) * d;
  const h = 4;
  return `M${sx} ${sy} A${r} ${r} 0 1 ${sweep} ${ex} ${ey} M${ex} ${ey} l${(-tx * h + ty * h * 0.6).toFixed(2)} ${(-ty * h - tx * h * 0.6).toFixed(2)} M${ex} ${ey} l${(-tx * h - ty * h * 0.6).toFixed(2)} ${(-ty * h + tx * h * 0.6).toFixed(2)}`;
}

function Rows({ children }: { children: React.ReactNode }) {
  return (
    <div className="grid gap-x-3 gap-y-1.5 px-3 items-center text-xs" style={{ gridTemplateColumns: "minmax(130px,200px) minmax(120px,240px) 1fr" }}>
      {children}
    </div>
  );
}

function Row({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <>
      <span>{label}</span>
      {children}
      <span className="text-[10.5px] text-dim">{hint}</span>
    </>
  );
}

/** A lookup setting by name as a list. */
function Field({ s, label, hint, value, disabled, onChange }: { s: MspSetting; label: string; hint?: string; value: string | null | undefined; disabled: boolean; onChange: (v: string) => void }) {
  const v = value ?? "";
  return (
    <Row label={label} hint={hint}>
      <select className="input h-6 px-1 text-xs" aria-label={label} value={v} disabled={disabled} onChange={(e) => onChange(e.target.value)}>
        {!s.values.includes(v) && <option value={v}>{v}</option>}
        {s.values.map((x) => (
          <option key={x} value={x}>
            {x}
          </option>
        ))}
      </select>
    </Row>
  );
}
