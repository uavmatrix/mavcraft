// Pieces of the Joystick page shared by its list and controller views:
// the live feed, calibration, and the small inputs for numbers and actions.
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { inTauri } from "../../../lib/core";
import { useApp } from "../../../lib/store";
import { ACTION_TYPES, captureTravel, defaultAction, finishCal, joy, type Action, type AxisCal, type JoyLive, type Profile, type Source } from "../../../lib/joystick";
import { modeLabelOf } from "../../../lib/modeLabel";
import { leftNumber } from "../../../lib/typedNumber";
import { NumberInput } from "../../../components/NumberInput";

export type Frame = (l: JoyLive) => void;

/** Live values arrive ~30 Hz; updaters run once per animation frame with the newest. */
export function useJoyLive() {
  const latest = useRef<JoyLive | null>(null);
  const fresh = useRef(false);
  const frames = useRef(new Set<Frame>());
  const [snap, setSnap] = useState<JoyLive | null>(null);
  useEffect(() => {
    if (!inTauri) return;
    let lastSnap = 0;
    void joy.subscribe((l) => {
      latest.current = l;
      fresh.current = true;
      const now = performance.now();
      if (now - lastSnap > 250) {
        lastSnap = now;
        setSnap(l);
      }
    });
    let id = 0;
    const loop = () => {
      if (fresh.current && latest.current) {
        fresh.current = false;
        for (const f of frames.current) f(latest.current);
      }
      id = requestAnimationFrame(loop);
    };
    id = requestAnimationFrame(loop);
    return () => {
      cancelAnimationFrame(id);
      void joy.unsubscribe();
    };
  }, []);
  const onFrame = useCallback((f: Frame) => {
    frames.current.add(f);
    return () => void frames.current.delete(f);
  }, []);
  return { latest, snap, onFrame };
}

export type LiveApi = ReturnType<typeof useJoyLive>;

export function useFrame(api: LiveApi, f: Frame) {
  const ref = useRef(f);
  ref.current = f;
  useEffect(() => api.onFrame((l) => ref.current(l)), [api]);
}

export const uniq = (a: string[]) => Array.from(new Set(a));

export function ButtonsSource({ source, ids, label, onChange }: { source: Extract<Source, { type: "buttons" }>; ids: string[]; label: (id: string) => string; onChange: (s: Source) => void }) {
  const { t } = useTranslation();
  const pick = (v: string | null, set: (v: string | null) => Source) => (
    <select className="input h-[20px] text-[10.5px] py-0 w-[160px]" value={v ?? ""} onChange={(e) => onChange(set(e.target.value || null))}>
      <option value="">—</option>
      {ids.map((id) => (
        <option key={id} value={id}>
          {label(id)}
        </option>
      ))}
    </select>
  );
  return (
    <div className="flex items-center gap-2 ps-[96px] pe-2.5 pb-1 text-[10.5px] text-muted">
      {t("joystick.btnHigh")} {pick(source.up, (v) => ({ ...source, up: v }))}
      {t("joystick.btnLow")} {pick(source.down, (v) => ({ ...source, down: v }))}
      <label className="flex items-center gap-1" title={t("joystick.latchHelp")}>
        <input type="checkbox" checked={source.latch} onChange={(e) => onChange({ ...source, latch: e.target.checked })} />
        {t("joystick.latch")}
      </label>
    </div>
  );
}

/** A 0..1 fraction edited as a whole percent. */
export function PctInput({ value, max, onChange, disabled }: { value: number; max: number; onChange: (v: number) => void; disabled?: boolean }) {
  return (
    <input
      type="number"
      className="input h-[22px] text-[11px] px-1 py-0 num w-full"
      min={0}
      max={max}
      step={1}
      disabled={disabled}
      value={Math.round(value * 100)}
      onChange={(e) => onChange(Math.max(0, Math.min(max, Number(e.target.value) || 0)) / 100)}
    />
  );
}

export function NumInput({ value, onChange, min = 800, max = 2200, w = "w-[54px]" }: { value: number; onChange: (v: number) => void; min?: number; max?: number; w?: string }) {
  const [text, setText] = useState(String(value));
  useEffect(() => setText(String(value)), [value]);
  return (
    <input
      type="number"
      className={`input h-[20px] text-[10.5px] px-1 py-0 num ${w}`}
      value={text}
      min={min}
      max={max}
      onChange={(e) => setText(e.target.value)}
      onBlur={() => {
        const v = leftNumber(text, { min, max, whole: true }) ?? value;
        setText(String(v));
        if (v !== value) onChange(v);
      }}
    />
  );
}

export function ActionSelect({ action, onChange }: { action: Action; onChange: (a: Action) => void }) {
  const { t } = useTranslation();
  const modes = useApp((s) => s.modes).map((m) => m.name);
  return (
    <select className="input h-[22px] text-[11px] py-0" value={action.type} onChange={(e) => onChange(defaultAction(e.target.value as Action["type"], modes))}>
      {ACTION_TYPES.map((a) => (
        <option key={a} value={a}>
          {a === "none" ? "—" : t(`joystick.action.${a}`)}
        </option>
      ))}
    </select>
  );
}

export function ActionParams({ action: a, onChange }: { action: Action; onChange: (a: Action) => void }) {
  const { t } = useTranslation();
  const modes = useApp((s) => s.modes);
  const field = (name: string, value: number, set: (v: number) => void, min: number, max: number, w = "w-[54px]") => (
    <span className="flex items-center gap-1 text-[10.5px] text-dim">
      {t(`joystick.param.${name}`)}
      <NumInput value={value} min={min} max={max} w={w} onChange={set} />
    </span>
  );
  const period = (value: number, set: (v: number) => void) => (
    <span className="flex items-center gap-1 text-[10.5px] text-dim">
      {t("joystick.param.period")}
      <NumberInput
        step={0.1}
        min={0.1}
        max={60}
        className="input h-[20px] text-[10.5px] px-1 py-0 num w-[46px]"
        value={value}
        onChange={set}
      />
      s
    </span>
  );
  let body: React.ReactNode = null;
  switch (a.type) {
    case "mode":
      body = (
        <select className="input h-[22px] text-[11px] py-0" value={a.mode} onChange={(e) => onChange({ ...a, mode: e.target.value })}>
          {!modes.some((m) => m.name === a.mode) && <option value={a.mode}>{a.mode || "—"}</option>}
          {modes.map((m) => (
            <option key={m.name} value={m.name}>
              {modeLabelOf(m.name)}
            </option>
          ))}
        </select>
      );
      break;
    // Relays are shown 1-based, as everywhere else in the app (RELAY1 is
    // instance 0 in MAV_CMD_DO_SET_RELAY, which is what the action stores).
    case "relay":
      body = (
        <>
          {field("relay", a.relay + 1, (v) => onChange({ ...a, relay: v - 1 }), 1, 16, "w-[38px]")}
          <div className="seg">
            <button data-on={a.on} onClick={() => onChange({ ...a, on: true })}>
              {t("joystick.on")}
            </button>
            <button data-on={!a.on} onClick={() => onChange({ ...a, on: false })}>
              {t("joystick.off")}
            </button>
          </div>
        </>
      );
      break;
    case "relay_toggle":
      body = field("relay", a.relay + 1, (v) => onChange({ ...a, relay: v - 1 }), 1, 16, "w-[38px]");
      break;
    case "relay_repeat":
      body = (
        <>
          {field("relay", a.relay + 1, (v) => onChange({ ...a, relay: v - 1 }), 1, 16, "w-[38px]")}
          {field("count", a.count, (v) => onChange({ ...a, count: v }), 1, 100, "w-[38px]")}
          {period(a.period_s, (v) => onChange({ ...a, period_s: v }))}
        </>
      );
      break;
    case "servo":
      body = (
        <>
          {field("servo", a.servo, (v) => onChange({ ...a, servo: v }), 1, 32, "w-[38px]")}
          {field("pwm", a.pwm, (v) => onChange({ ...a, pwm: v }), 500, 2500)}
        </>
      );
      break;
    case "servo_hold":
      body = (
        <>
          {field("servo", a.servo, (v) => onChange({ ...a, servo: v }), 1, 32, "w-[38px]")}
          {field("pwm", a.pwm, (v) => onChange({ ...a, pwm: v }), 500, 2500)}
          {field("release", a.release_pwm, (v) => onChange({ ...a, release_pwm: v }), 500, 2500)}
        </>
      );
      break;
    case "servo_repeat":
      body = (
        <>
          {field("servo", a.servo, (v) => onChange({ ...a, servo: v }), 1, 32, "w-[38px]")}
          {field("pwm", a.pwm, (v) => onChange({ ...a, pwm: v }), 500, 2500)}
          {field("count", a.count, (v) => onChange({ ...a, count: v }), 1, 100, "w-[38px]")}
          {period(a.period_s, (v) => onChange({ ...a, period_s: v }))}
        </>
      );
      break;
    case "gimbal_mode":
      body = (
        <select className="input h-[22px] text-[11px] py-0" value={a.mode} onChange={(e) => onChange({ ...a, mode: Number(e.target.value) })}>
          {[0, 1, 2, 3, 4].map((m) => (
            <option key={m} value={m}>
              {t(`joystick.gimbalMode.${m}`)}
            </option>
          ))}
        </select>
      );
      break;
  }
  return <div className="flex flex-wrap items-center gap-2 min-w-0 py-0.5">{body}</div>;
}


export type CalPhase = "idle" | "travel" | "center";

/** Calibration: move every axis end to end, then let go so centres are taken from where they rest. */
export function useCalibration(api: LiveApi, profile: Profile, update: (fn: (p: Profile) => Profile) => void) {
  const { t } = useTranslation();
  const [phase, setPhase] = useState<CalPhase>("idle");
  const travel = useRef<Record<string, AxisCal>>({});
  // Calibrating asks for every stick at both ends: never while the sticks move a vehicle.
  const sending = !!api.snap?.status.enabled;
  useEffect(() => {
    if (!sending || phase === "idle") return;
    setPhase("idle");
    useApp.getState().toast("warn", t("joystick.cal.interrupted"));
  }, [sending, phase, t]);
  useFrame(api, (l) => {
    if (phase === "travel") travel.current = captureTravel(travel.current, l.axes);
  });
  const start = () => {
    travel.current = {};
    setPhase("travel");
  };
  const finish = () => {
    const rest = api.latest.current?.axes ?? [];
    const cal = finishCal(profile.cal, travel.current, rest);
    const n = Object.keys(cal).filter((k) => cal[k] !== profile.cal[k]).length;
    update((p) => ({ ...p, cal }));
    setPhase("idle");
    useApp.getState().toast(n ? "ok" : "warn", n ? t("joystick.cal.saved", { n }) : t("joystick.cal.none"));
  };
  return { phase, setPhase, travel, start, finish, sending };
}
