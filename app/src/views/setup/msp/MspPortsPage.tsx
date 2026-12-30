// Setup › Ports for iNav and Betaflight boards: which function runs on
// which serial port. iNav: functions and bauds per port; Betaflight: the
// port per feature.
import { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Save, Undo2, X } from "lucide-react";
import { core, type MspSetting, type MspInavPort } from "../../../lib/core";
import { errorText } from "../../../lib/actions";
import { BF_FEATURES, INAV_BAUDS, INAV_FUNCTIONS, bfByName, bfSettingNames, bfSharedPorts, inavBaudsUsed, inavPortName, inavProblem } from "../../../lib/mspPorts";
import { noteMspRestart } from "../../../lib/mspRestart";
import { useApp, useVehicle } from "../../../lib/store";
import { SectionTitle } from "../../../components/ParamControls";
import { Lead } from "../common";
import { RestartNote } from "./RestartNote";

type Msg = { ok: boolean; text: string } | null;

export function MspPortsPage() {
  const fw = useApp((s) => s.t?.firmware);
  return fw === "betaflight" ? <BfPorts /> : <InavPorts />;
}

function Header({ dirty, busy, msg, onSave, onUndo }: { dirty: boolean; busy: boolean; msg: Msg; onSave: () => void; onUndo: () => void }) {
  const { t } = useTranslation();
  const armed = useVehicle((v) => v.armed, false);
  return (
    <>
      <div className="px-3 pb-2 flex items-center gap-3 text-[11px] text-dim">
        <span className="flex-1">{t("setup.msp.ports.linkNote")}</span>
        {armed && <span className="text-warn">{t("setup.msp.armedNoEdit")}</span>}
        <button className="btn h-7 px-3" disabled={!dirty || busy} onClick={onUndo}>
          <Undo2 size={13} /> {t("setup.msp.ports.undo")}
        </button>
        <button className="btn btn-primary h-7 px-3" disabled={!dirty || busy || armed} onClick={onSave}>
          <Save size={13} /> {t("setup.msp.ports.save")}
        </button>
      </div>
      {msg && <p className={`px-3 pb-2 text-[11px] ${msg.ok ? "text-ok" : "text-bad"}`}>{msg.text}</p>}
      <RestartNote page="ports" text={t("setup.msp.ports.restart")} />
    </>
  );
}

function Loading({ msg, onRetry }: { msg: Msg; onRetry: () => void }) {
  const { t } = useTranslation();
  return (
    <div>
      <Lead>{msg ? msg.text : t("setup.msp.loading")}</Lead>
      {msg && (
        <button className="btn h-7 px-3 mx-3" onClick={onRetry}>
          {t("setup.msp.retry")}
        </button>
      )}
    </div>
  );
}

function InavPorts() {
  const { t } = useTranslation();
  const [board, setBoard] = useState<MspInavPort[] | null>(null);
  const [edit, setEdit] = useState<MspInavPort[] | null>(null);
  const [msg, setMsg] = useState<Msg>(null);
  const [busy, setBusy] = useState(false);
  // A save that failed part way: changes may be in the board's memory only.
  const [pending, setPending] = useState(false);

  const load = useCallback(async () => {
    try {
      const p = await core.mspInavPorts();
      setBoard(p);
      setEdit(p);
      return null;
    } catch (e) {
      return errorText(e);
    }
  }, []);
  useEffect(() => {
    void load().then((err) => err && setMsg({ ok: false, text: err }));
  }, [load]);

  if (!board || !edit) return <Loading msg={msg} onRetry={() => void load().then((err) => setMsg(err ? { ok: false, text: err } : null))} />;

  const changed = edit.filter((p, i) => JSON.stringify(p) !== JSON.stringify(board[i]));
  const problem = inavProblem(edit);
  const set = (id: number, f: (p: MspInavPort) => MspInavPort) => {
    setMsg(null);
    setEdit(edit.map((p) => (p.id === id ? f(p) : p)));
  };
  const save = async () => {
    const sysid = useApp.getState().t?.sysid;
    setBusy(true);
    setMsg(null);
    const want = changed;
    try {
      // Write, save and read back in one call, pinned to this board.
      const back = await core.mspApplyInavPorts(want);
      setBoard(back);
      setEdit(back);
      setPending(false);
      // Nothing to restart for when the board kept its old ports.
      if (sysid !== undefined && (pending || JSON.stringify(back) !== JSON.stringify(board))) noteMspRestart(sysid, "ports");
      const kept = want.every((p) => back.some((b) => JSON.stringify(b) === JSON.stringify(p)));
      setMsg(kept ? { ok: true, text: t("setup.msp.ports.saved") } : { ok: false, text: t("setup.msp.ports.notKept") });
    } catch (e) {
      const err = errorText(e);
      // Some of it may be in the board's memory but not saved: keep Save on.
      setPending(true);
      await load();
      setMsg({ ok: false, text: err });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div>
      <Lead>{t("setup.msp.ports.inavLead")}</Lead>
      <Header dirty={changed.length > 0 || pending} busy={busy || !!problem} msg={msg} onSave={() => void save()} onUndo={() => setEdit(board)} />
      {problem && <p className="px-3 pb-2 text-[11px] text-bad">{problem.kind === "share" ? t("setup.msp.ports.inavShare", { port: inavPortName(problem.port) }) : t(`setup.msp.ports.${problem.kind}`)}</p>}
      <SectionTitle>{t("setup.msp.ports.ports")}</SectionTitle>
      <div className="grid gap-x-3 gap-y-1.5 px-3 items-center text-xs" style={{ gridTemplateColumns: "84px 1fr auto" }}>
        <span className="text-dim text-[10.5px]">{t("setup.msp.ports.port")}</span>
        <span className="text-dim text-[10.5px]">{t("setup.msp.ports.functions")}</span>
        <span className="text-dim text-[10.5px]">{t("setup.msp.ports.speed")}</span>
        {edit.map((p) => {
          const on = INAV_FUNCTIONS.filter((f) => p.functions & f.bit);
          const off = INAV_FUNCTIONS.filter((f) => !(p.functions & f.bit));
          const toggle = (bit: number) => set(p.id, (q) => ({ ...q, functions: (q.functions ^ bit) >>> 0 }));
          return (
            <div key={p.id} className={`contents ${problem?.kind === "share" && problem.port === p.id ? "[&>*]:text-bad" : ""}`}>
              <b>{inavPortName(p.id)}</b>
              <div className="flex flex-wrap items-center gap-1">
                {on.map((f) => (
                  <button key={f.key} className="btn btn-primary h-6 px-2 text-[11px] gap-1" disabled={busy} title={t("setup.msp.ports.removeFn")} onClick={() => toggle(f.bit)}>
                    {t(`setup.msp.ports.fn.${f.key}`)} <X size={11} />
                  </button>
                ))}
                <select className="input h-6 px-1 text-xs w-32" value="" disabled={busy} aria-label={t("setup.msp.ports.addFn")} onChange={(e) => e.target.value && toggle(Number(e.target.value))}>
                  <option value="">{on.length ? t("setup.msp.ports.addFn") : t("setup.msp.ports.unused")}</option>
                  {GROUPS.map((g) => (
                    <optgroup key={g} label={t(`setup.msp.ports.group.${g}`)}>
                      {off
                        .filter((f) => f.group === g)
                        .map((f) => (
                          <option key={f.key} value={f.bit}>
                            {t(`setup.msp.ports.fn.${f.key}`)}
                          </option>
                        ))}
                    </optgroup>
                  ))}
                </select>
              </div>
              <div className="flex items-center gap-2 justify-end">
                {inavBaudsUsed(p.functions).map((b) => (
                  <BaudSelect key={b} label={t(`setup.msp.ports.baud.${b}`)} value={p[b]} disabled={busy} onChange={(v) => set(p.id, (q) => ({ ...q, [b]: v }))} />
                ))}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

const GROUPS = ["data", "rx", "telemetry", "sensor", "peripheral"] as const;

function BaudSelect({ label, value, disabled, onChange }: { label: string; value: number; disabled: boolean; onChange: (v: number) => void }) {
  const { t } = useTranslation();
  return (
    <label className="flex items-center gap-1 text-[11px] text-dim">
      {label}
      <select className="input h-6 px-1 text-xs num" value={value} disabled={disabled} onChange={(e) => onChange(Number(e.target.value))}>
        {INAV_BAUDS.map((b, i) => (
          <option key={i} value={i}>
            {b === 0 ? t("setup.msp.ports.auto") : b}
          </option>
        ))}
      </select>
    </label>
  );
}

function BfPorts() {
  const { t } = useTranslation();
  const [board, setBoard] = useState<Record<string, MspSetting> | null>(null);
  const [edit, setEdit] = useState<Record<string, string | null>>({});
  const [msg, setMsg] = useState<Msg>(null);
  const [busy, setBusy] = useState(false);
  // A save that failed part way: changes may be in the board's memory only.
  const [pending, setPending] = useState(false);

  const load = useCallback(async () => {
    try {
      const s = bfByName(await core.mspSettings(bfSettingNames()));
      setBoard(s);
      setEdit(Object.fromEntries(Object.values(s).map((x) => [x.name, x.value])));
      return s;
    } catch (e) {
      setMsg({ ok: false, text: errorText(e) });
      return null;
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  const shared = useMemo(() => bfSharedPorts(edit), [edit]);
  if (!board) return <Loading msg={msg} onRetry={() => void load()} />;

  const changed = Object.keys(edit).filter((n) => edit[n] !== board[n]?.value);
  const save = async () => {
    const sysid = useApp.getState().t?.sysid;
    setBusy(true);
    setMsg(null);
    const want = { ...edit };
    try {
      // Set, save and read everything back in one call, pinned to this board.
      const back = bfByName(await core.mspApplySettings(changed.map((n) => [n, want[n]!] as [string, string]), bfSettingNames()));
      setBoard(back);
      setEdit(Object.fromEntries(Object.values(back).map((x) => [x.name, x.value])));
      setPending(false);
      if (sysid !== undefined && (pending || Object.values(back).some((x) => x.value !== board[x.name]?.value))) noteMspRestart(sysid, "ports");
      // Betaflight drops clashing port claims when it reloads its settings,
      // including ones not edited here: compare every setting.
      const dropped = Object.keys(want).filter((n) => want[n] != null && back[n]?.value !== want[n]);
      setMsg(dropped.length ? { ok: false, text: t("setup.msp.ports.bfDropped", { names: dropped.join(", ") }) } : { ok: true, text: t("setup.msp.ports.saved") });
    } catch (e) {
      const err = errorText(e);
      setPending(true);
      await load();
      setMsg({ ok: false, text: err });
    } finally {
      setBusy(false);
    }
  };

  const features = BF_FEATURES.filter((f) => board[f.uart]?.value != null);
  const pick = (name: string | undefined, label: string) => {
    const s = name ? board[name] : undefined;
    if (!s || s.value == null) return <span />;
    return (
      <select className="input h-6 px-1 text-xs" aria-label={label} value={edit[s.name] ?? ""} disabled={busy} onChange={(e) => (setMsg(null), setEdit({ ...edit, [s.name]: e.target.value }))}>
        {!s.values.includes(edit[s.name] ?? "") && <option value={edit[s.name] ?? ""}>{edit[s.name]}</option>}
        {s.values.map((v) => (
          <option key={v} value={v}>
            {v}
          </option>
        ))}
      </select>
    );
  };

  return (
    <div>
      <Lead>{t("setup.msp.ports.bfLead")}</Lead>
      <Header dirty={changed.length > 0 || pending} busy={busy} msg={msg} onSave={() => void save()} onUndo={() => setEdit(Object.fromEntries(Object.values(board).map((x) => [x.name, x.value])))} />
      {[...shared].map(([port, keys]) => (
        <p key={port} className="px-3 pb-2 text-[11px] text-warn">
          {t("setup.msp.ports.bfShared", { port, features: keys.map((k) => t(`setup.msp.ports.bf.${k}`)).join(", ") })}
        </p>
      ))}
      <SectionTitle>{t("setup.msp.ports.features")}</SectionTitle>
      <div className="grid gap-x-2 gap-y-1 px-3 items-center text-xs" style={{ gridTemplateColumns: "minmax(120px,180px) 110px minmax(110px,1fr) 110px" }}>
        <span className="text-dim text-[10.5px]">{t("setup.msp.ports.feature")}</span>
        <span className="text-dim text-[10.5px]">{t("setup.msp.ports.port")}</span>
        <span className="text-dim text-[10.5px]">{t("setup.msp.ports.protocol")}</span>
        <span className="text-dim text-[10.5px]">{t("setup.msp.ports.speed")}</span>
        {features.map((f) => (
          <FeatureRow key={f.key} label={t(`setup.msp.ports.bf.${f.key}`)}>
            {pick(f.uart, t("setup.msp.ports.port"))}
            {pick(f.selector, t("setup.msp.ports.protocol"))}
            {pick(f.baud, t("setup.msp.ports.speed"))}
          </FeatureRow>
        ))}
      </div>
    </div>
  );
}

function FeatureRow({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <>
      <span>{label}</span>
      {children}
    </>
  );
}

