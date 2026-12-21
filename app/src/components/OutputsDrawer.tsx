// Servo outputs, relays and aux functions by hand, like Mission Planner's
// Servo/Relay and Aux Function tabs: Low, Mid, High and Toggle per output with
// its live PWM, Off, On and Toggle per relay, and rows that run an RC aux
// function at a switch position. Names, PWM limits and aux rows are kept per
// vehicle. Outputs that drive motors or control surfaces ask before they move.
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import i18n from "../i18n";
import { Pencil, Check, Plus, TriangleAlert, X } from "lucide-react";
import { core } from "../lib/core";
import { run } from "../lib/actions";
import { useApp } from "../lib/store";
import { guard } from "../lib/safety";
import { DANGER_AUX } from "../lib/actionButtons";
import {
  acceptsSetServo,
  auxAllowed,
  auxName,
  auxOptions,
  AUX_ROWS_MAX,
  isFlightCritical,
  outputsFor,
  parsePwm,
  servoFunctionName,
  servoLimits,
  togglePwm,
  visibleRelays,
  visibleServos,
  PWM_MAX,
  PWM_MIN,
  type OutputsCfg,
} from "../lib/outputs";
import { Fold } from "./Fold";
import { Px4Outputs } from "./Px4Outputs";
import { isolate } from "../lib/bidi";

const RELAY_STATUS_MSG = 376;

/** Save a change to the active vehicle's output settings. */
function useOutputsCfg(): [OutputsCfg, (f: (c: OutputsCfg) => OutputsCfg) => void, number | null] {
  const sysid = useApp((s) => s.t?.sysid ?? null);
  const settings = useApp((s) => s.settings);
  const setSettings = useApp((s) => s.setSettings);
  const cfg = outputsFor(settings, sysid ?? 0);
  const update = (f: (c: OutputsCfg) => OutputsCfg) => {
    if (sysid === null) return;
    const cur = useApp.getState().settings;
    setSettings({ outputs: { ...cur.outputs, [sysid]: f(outputsFor(cur, sysid)) } });
  };
  return [cfg, update, sysid];
}

export function OutputsDrawer() {
  const firmware = useApp((s) => s.t?.firmware ?? null);
  const seen = useApp((s) => s.vehicleSeen);
  const sysid = useApp((s) => s.t?.sysid ?? 0);
  // Relay states come from RELAY_STATUS, which ArduPilot sends on request.
  useEffect(() => {
    if (seen && firmware === "ardupilot") void core.setMessageRate(RELAY_STATUS_MSG, 2).catch(() => {});
  }, [seen, firmware]);
  if (firmware === "px4") return <Px4Outputs />;
  return (
    // Keyed by vehicle, so name and limit fields show the active vehicle's values.
    <div key={sysid} className="pb-3">
      <Servos />
      <Relays />
      <AuxFunctions />
    </div>
  );
}

/** The vehicle on the link now, to check after a confirmation that it is still the one asked about. */
const activeVehicle = () => {
  const s = useApp.getState();
  return s.vehicleSeen && s.t ? `${s.t.sysid}/${s.t.compid}` : null;
};

/** Another vehicle became active while the question was open: say so and send nothing. */
function changedSince(vehicle: string | null): boolean {
  if (activeVehicle() === vehicle) return false;
  useApp.getState().toast("warn", i18n.t("gadget.btn.why.vehicleChanged"));
  return true;
}

// ---------------------------------------------------------------- servos

function Servos() {
  const { t } = useTranslation();
  const [cfg, update] = useOutputsCfg();
  const [editing, setEditing] = useState(false);
  const showAll = useApp((s) => s.settings.outputsShowAll);
  const setSettings = useApp((s) => s.setSettings);
  const params = useApp((s) => s.params);
  const fnOf = (ch: number) => params[`SERVO${ch}_FUNCTION`]?.value;
  const channels = visibleServos(fnOf, showAll);
  const hidden = 16 - channels.length;
  return (
    <Fold
      id="servos"
      defaultOpen
      title={t("outputs.servos")}
      summary={t("fold.channels", { count: channels.length })}
      actions={
        <>
        <button
          className={`btn btn-ghost h-6 px-1.5 text-[10.5px] ${showAll ? "text-primary" : "text-dim"}`}
          title={t("outputs.showAllHelp")}
          onClick={() => setSettings({ outputsShowAll: !showAll })}
        >
          {showAll ? t("outputs.showFree") : t("outputs.showAll", { count: hidden })}
        </button>
        <button className={`btn btn-ghost h-6 w-6 p-0 ${editing ? "text-primary" : ""}`} title={t(editing ? "outputs.done" : "outputs.edit")} onClick={() => setEditing(!editing)}>
          {editing ? <Check size={13} /> : <Pencil size={12} />}
        </button>
        </>
      }
    >
      {editing && <p className="px-3 pb-1 text-[10.5px] text-dim">{t("outputs.editHelp")}</p>}
      <div role="table" aria-label={t("outputs.servos")}>
        {channels.map((ch) => (
          <ServoRow key={ch} ch={ch} fn={fnOf(ch)} cfg={cfg} update={update} editing={editing} />
        ))}
      </div>
    </Fold>
  );
}

function ServoRow({ ch, fn, cfg, update, editing }: { ch: number; fn: number | undefined; cfg: OutputsCfg; update: (f: (c: OutputsCfg) => OutputsCfg) => void; editing: boolean }) {
  const { t } = useTranslation();
  const pwm = useApp((s) => s.t?.servo?.[ch - 1]);
  const armed = useApp((s) => s.t?.armed ?? false);
  const seen = useApp((s) => s.vehicleSeen);
  const [pending, setPending] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const { low, mid, high } = servoLimits(cfg, ch);
  const name = cfg.servo[ch]?.name ?? "";
  const fnName = servoFunctionName(fn);
  const critical = fn !== undefined && isFlightCritical(fn);
  const inUse = fn !== undefined && !acceptsSetServo(fn);

  // The vehicle a pending confirmation was asked for.
  const [pendingFor, setPendingFor] = useState<string | null>(null);
  const send = async (v: number, vehicle = activeVehicle()) => {
    setPending(null);
    if (changedSince(vehicle)) return;
    setBusy(true);
    await run(core.setServo(ch, v));
    setBusy(false);
  };
  // Motors and control surfaces, or anything while armed, need a second step.
  const press = (v: number) => {
    if (!(critical || armed)) return void send(v);
    setPendingFor(activeVehicle());
    setPending(v);
  };
  const setLimit = (key: "low" | "high", text: string) => {
    const v = parsePwm(text);
    if (v === null) return;
    update((c) => ({ ...c, servo: { ...c.servo, [ch]: { ...c.servo[ch], [key]: v } } }));
  };
  const near = (v: number) => pwm !== undefined && pwm > 0 && Math.abs(pwm - v) <= 10;
  const pos = pwm ? Math.min(1, Math.max(0, (pwm - 1000) / 1000)) : null;

  return (
    <div role="row" className="border-b border-line/60">
      {/* The buttons go below the name when their words leave it no room (Russian, Ukrainian). */}
      <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1 px-3 py-1">
        <span className={`w-[22px] shrink-0 num text-[11px] text-center rounded-sm ${critical ? "bg-warn/15 text-warn" : "bg-raised text-muted"}`}>{ch}</span>
        {editing ? (
          <input
            className="input h-6 text-xs flex-[1_1_84px]"
            placeholder={fnName && fn !== 0 ? fnName : t("outputs.servoN", { n: ch })}
            defaultValue={name}
            aria-label={t("outputs.nameFor", { n: ch })}
            onBlur={(e) => {
              const v = e.target.value.trim();
              update((c) => ({ ...c, servo: { ...c.servo, [ch]: { ...c.servo[ch], name: v || undefined } } }));
            }}
          />
        ) : (
          <span className="min-w-0 flex-[1_1_84px] leading-tight" title={inUse ? t("outputs.inUse", { fn: fnName }) : undefined}>
            <span className="block text-xs truncate">{name || t("outputs.servoN", { n: ch })}</span>
            <span className={`block text-[10px] truncate ${critical ? "text-warn" : "text-dim"}`}>
              {fnName ?? "—"}
              {pwm ? (
                <>
                  {" · "}
                  <span className="num text-muted">{pwm}</span>
                </>
              ) : null}
              {inUse && !critical && <span className="text-warn/80"> · {t("outputs.inUseTag")}</span>}
            </span>
          </span>
        )}
        {editing ? (
          <span className="flex items-center gap-1">
            <input className="input h-6 w-[52px] px-1 num text-xs text-end" inputMode="numeric" defaultValue={low} aria-label={t("outputs.lowFor", { n: ch })} title={t("outputs.lowHelp", { min: PWM_MIN, max: PWM_MAX })} onBlur={(e) => setLimit("low", e.target.value)} />
            <input className="input h-6 w-[52px] px-1 num text-xs text-end" inputMode="numeric" defaultValue={high} aria-label={t("outputs.highFor", { n: ch })} title={t("outputs.highHelp", { min: PWM_MIN, max: PWM_MAX })} onBlur={(e) => setLimit("high", e.target.value)} />
          </span>
        ) : (
          <span className="seg ms-auto">
            {(
              [
                ["outputs.low", low],
                ["outputs.mid", mid],
                ["outputs.high", high],
              ] as const
            ).map(([k, v]) => (
              <button key={k} data-on={near(v)} disabled={!seen || busy} title={isolate(`${v} µs`)} onClick={() => press(v)}>
                {t(k)}
              </button>
            ))}
            <button disabled={!seen || busy} title={t("outputs.toggleHelp")} onClick={() => press(togglePwm(pwm, low, high))}>
              {t("outputs.toggle")}
            </button>
          </span>
        )}
      </div>
      {!editing && pos !== null && (
        <div className="mx-3 mb-1 -mt-0.5 h-[2px] bg-raised rounded-sm overflow-hidden" aria-hidden>
          <div className={`h-full ${critical ? "bg-warn/70" : "bg-primary/70"}`} style={{ width: `${pos * 100}%` }} />
        </div>
      )}
      {pending !== null && (
        <div role="alert" className="mx-3 mb-1.5 flex items-center gap-2 rounded-md border border-warn/50 bg-warn/10 px-2 py-1">
          <TriangleAlert size={13} className="text-warn shrink-0" />
          <span className="flex-1 text-[10.5px] leading-tight">
            {critical ? t("outputs.confirmCritical", { fn: fnName, pwm: pending }) : t("outputs.confirmArmed", { pwm: pending })}
          </span>
          <button className="btn h-6 px-2 text-xs" onClick={() => setPending(null)}>
            {t("common.cancel")}
          </button>
          <button className="btn btn-danger h-6 px-2 text-xs" onClick={() => void send(pending, pendingFor)}>
            {t("outputs.send")}
          </button>
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- relays

function Relays() {
  const { t } = useTranslation();
  const [cfg, update] = useOutputsCfg();
  const [editing, setEditing] = useState(false);
  const present = useApp((s) => s.t?.relay_present ?? 0);
  const params = useApp((s) => s.params);
  const relays = visibleRelays(present, (n) => {
    const p = params[`RELAY${n}_FUNCTION`];
    return p === undefined ? undefined : p.value > 0;
  });
  return (
    <Fold
      id="relays"
      title={t("outputs.relays")}
      summary={t("fold.relays", { count: relays.length })}
      actions={
        <>
        <button className={`btn btn-ghost h-6 w-6 p-0 ${editing ? "text-primary" : ""}`} title={t(editing ? "outputs.done" : "outputs.edit")} onClick={() => setEditing(!editing)}>
          {editing ? <Check size={13} /> : <Pencil size={12} />}
        </button>
        </>
      }
    >
      {relays.length === 0 && <p className="px-3 text-[10.5px] text-dim">{t("outputs.noRelays")}</p>}
      {relays.map((i) => (
        <RelayRow key={i} instance={i} cfg={cfg} update={update} editing={editing} reported={present !== 0} />
      ))}
    </Fold>
  );
}

function RelayRow({ instance, cfg, update, editing, reported }: { instance: number; cfg: OutputsCfg; update: (f: (c: OutputsCfg) => OutputsCfg) => void; editing: boolean; reported: boolean }) {
  const { t } = useTranslation();
  const seen = useApp((s) => s.vehicleSeen);
  const liveOn = useApp((s) => ((s.t?.relay_on ?? 0) & (1 << instance)) !== 0);
  // Without RELAY_STATUS, show what we last sent.
  const [sent, setSent] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const on = reported ? liveOn : sent;
  const n = instance + 1;
  const name = cfg.relay[n]?.name ?? "";
  const send = async (v: boolean) => {
    setBusy(true);
    // While armed (or over a satellite link) this asks first, as a control panel relay button does.
    const vehicle = activeVehicle();
    await guard({ kind: "output", what: `RELAY${n} ${v ? "ON" : "OFF"}`, critical: false }, async () => {
      if (changedSince(vehicle)) return;
      const ok = await run(core.setRelay(instance, v));
      if (ok !== undefined || !reported) setSent(v);
    });
    setBusy(false);
  };
  return (
    <div className="grid grid-cols-[22px_1fr_auto] items-center gap-1.5 px-3 py-1 border-b border-line/60">
      <span className="num text-[11px] text-center rounded-sm bg-raised text-muted">{n}</span>
      {editing ? (
        <input
          className="input h-6 text-xs"
          placeholder={t("outputs.relayN", { n })}
          defaultValue={name}
          aria-label={t("outputs.relayNameFor", { n })}
          onBlur={(e) => {
            const v = e.target.value.trim();
            update((c) => ({ ...c, relay: { ...c.relay, [n]: { name: v || undefined } } }));
          }}
        />
      ) : (
        <span className="min-w-0 flex items-center gap-1.5">
          <i className={`w-1.5 h-1.5 rounded-full shrink-0 ${on === null ? "bg-line" : on ? "bg-ok" : "bg-dim"}`} />
          <span className="text-xs truncate">{name || t("outputs.relayN", { n })}</span>
          {on !== null && <span className={`text-[10px] ${on ? "text-ok" : "text-dim"}`}>{t(on ? "common.on" : "common.off")}</span>}
        </span>
      )}
      {!editing && (
        <span className="seg">
          <button data-on={on === false} disabled={!seen || busy} onClick={() => void send(false)}>
            {t("common.off")}
          </button>
          <button data-on={on === true} disabled={!seen || busy} onClick={() => void send(true)}>
            {t("common.on")}
          </button>
          <button disabled={!seen || busy} onClick={() => void send(!on)}>
            {t("outputs.toggle")}
          </button>
        </span>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- aux functions

const POSITIONS = ["outputs.low", "outputs.mid", "outputs.high"] as const;

function AuxFunctions() {
  const { t } = useTranslation();
  const [cfg, update] = useOutputsCfg();
  const cls = useApp((s) => s.t?.class ?? null);
  const fw = useApp((s) => s.t?.firmware ?? null);
  const options = auxOptions(fw, cls);
  const setRow = (i: number, fn: number | null) =>
    update((c) => ({ ...c, aux: fn === null ? c.aux.filter((_, j) => j !== i) : c.aux.map((v, j) => (j === i ? fn : v)) }));
  return (
    <Fold
      id="aux"
      title={t("outputs.aux")}
      summary={t("fold.aux", { count: cfg.aux.length })}
      actions={
        <>
        <button
          className="btn btn-ghost h-6 w-6 p-0"
          title={t("outputs.auxAdd")}
          disabled={cfg.aux.length >= AUX_ROWS_MAX}
          onClick={() => update((c) => ({ ...c, aux: [...c.aux, 0] }))}
        >
          <Plus size={13} />
        </button>
        </>
      }
    >
      {cfg.aux.map((fn, i) => (
        <AuxRow key={i} fn={fn} usable={auxAllowed(fw, cls, fn)} options={options} onChange={(v) => setRow(i, v)} onRemove={() => setRow(i, null)} />
      ))}
      <p className="px-3 pt-1.5 text-[10.5px] text-dim">{t("outputs.auxHelp")}</p>
    </Fold>
  );
}

function AuxRow({ fn, usable, options, onChange, onRemove }: { fn: number; usable: boolean; options: { v: number; name: string }[]; onChange: (v: number) => void; onRemove: () => void }) {
  const { t } = useTranslation();
  const seen = useApp((s) => s.vehicleSeen);
  const [sent, setSent] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  // A function saved for another vehicle type stays listed, so it isn't lost.
  // It can't be sent: the buttons are off and the name says why.
  const list = options.some((o) => o.v === fn) ? options : [...options, { v: fn, name: t("outputs.auxNotHere", { name: auxName(fn) }) }];
  const send = async (pos: 0 | 1 | 2) => {
    setBusy(true);
    // Emergency stop, arm/disarm, parachute and the like always ask; any function asks while armed.
    const vehicle = activeVehicle();
    await guard({ kind: "aux", name: auxName(fn), danger: DANGER_AUX.has(fn) }, async () => {
      if (changedSince(vehicle)) return;
      const ok = await run(core.auxFunction(fn, pos));
      if (ok !== undefined) setSent(pos);
    });
    setBusy(false);
  };
  return (
    <div className="grid grid-cols-[1fr_auto_auto] items-center gap-1.5 px-3 py-1 border-b border-line/60">
      <select
        className="input h-6 px-1 text-xs"
        value={fn}
        aria-label={t("outputs.auxFunction")}
        onChange={(e) => {
          setSent(null);
          onChange(Number(e.target.value));
        }}
      >
        {list.map((o) => (
          <option key={o.v} value={o.v}>
            {o.name}
          </option>
        ))}
      </select>
      <span className="seg">
        {POSITIONS.map((k, pos) => (
          <button key={k} data-on={sent === pos} disabled={!seen || busy || fn === 0 || !usable} onClick={() => void send(pos as 0 | 1 | 2)}>
            {t(k)}
          </button>
        ))}
      </span>
      <button className="btn btn-ghost h-6 w-5 p-0 text-dim" title={t("outputs.auxRemove")} onClick={onRemove}>
        <X size={12} />
      </button>
    </div>
  );
}
