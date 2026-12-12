// Joystick: pick a device, see every axis and button live, map axes to RC
// channels (reverse, expo, deadzone, range), calibrate, bind buttons to
// actions, and turn sending on and off. Settings are saved per device.
// Live values are drawn straight into the DOM so the page stays smooth.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Crosshair, Gamepad2, Plus, Trash2, X } from "lucide-react";
import { core, inTauri } from "../../lib/core";
import { run } from "../../lib/actions";
import { useApp, useVehicle } from "../../lib/store";
import {
  ACTION_TYPES,
  CHANNELS,
  captureTravel,
  defaultAction,
  DEFAULT_GIMBAL_STICKS,
  gimbalAxisClash,
  type GimbalSticks,
  defaultHold,
  detectAxis,
  detectButton,
  finishCal,
  inputLabel,
  joy,
  joyEnable,
  joyTakeOver,
  joyWaitText,
  stickMode,
  STICK_MODES,
  useJoy,
  useStickRoles,
  VIRTUAL_AXIS_LABELS,
  VIRTUAL_KEY,
  withStickMode,
  type Action,
  type AxisCal,
  type ButtonBinding,
  type ChannelMap,
  type JoyLive,
  type Profile,
  type Source,
} from "../../lib/joystick";
import { SlideToConfirm } from "../../components/SlideToConfirm";
import { useFleetShown, vehicleName } from "../../lib/fleet";
import { SectionTitle } from "../../components/ParamControls";
import { Lead } from "./common";
import { paramValue } from "../../lib/paramNames";

type Frame = (l: JoyLive) => void;

/** Live values arrive ~30 Hz; updaters run once per animation frame with the newest. */
function useJoyLive() {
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

type LiveApi = ReturnType<typeof useJoyLive>;

function useFrame(api: LiveApi, f: Frame) {
  const ref = useRef(f);
  ref.current = f;
  useEffect(() => api.onFrame((l) => ref.current(l)), [api]);
}

const uniq = (a: string[]) => Array.from(new Set(a));

export function JoystickPage() {
  const { t } = useTranslation();
  const api = useJoyLive();
  const { snap } = api;
  const status = snap?.status ?? useJoy.getState().status;
  const key = status?.device ?? null;
  const [profile, setProfile] = useState<Profile | null>(null);
  const saveTimer = useRef(0);

  // Load the selected device's profile.
  useEffect(() => {
    setProfile(null);
    if (key && inTauri) void joy.profile(key).then(setProfile);
  }, [key]);

  // The engine adds inputs it discovers; fold them in without a save.
  const liveAxes = snap?.axes.map((a) => a.id).join(",") ?? "";
  const liveButtons = snap?.buttons.map((b) => b.id).join(",") ?? "";
  useEffect(() => {
    if (!snap) return;
    setProfile((p) => {
      if (!p) return p;
      const axes = uniq([...p.axes, ...snap.axes.map((a) => a.id)]);
      const button_ids = uniq([...p.button_ids, ...snap.buttons.map((b) => b.id)]);
      return axes.length === p.axes.length && button_ids.length === p.button_ids.length ? p : { ...p, axes, button_ids };
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [liveAxes, liveButtons]);

  const update = useCallback(
    (fn: (p: Profile) => Profile) => {
      setProfile((p) => {
        if (!p || !key) return p;
        const next = fn(p);
        window.clearTimeout(saveTimer.current);
        saveTimer.current = window.setTimeout(() => void run(joy.setProfile(key, next)), 250);
        return next;
      });
    },
    [key],
  );

  const devices = snap?.devices ?? [];
  const sysLabels = useMemo(() => {
    const m: Record<string, string> = {};
    // The on-screen sticks have names even while they are not shown.
    if (key === VIRTUAL_KEY) Object.assign(m, VIRTUAL_AXIS_LABELS);
    for (const i of [...(snap?.axes ?? []), ...(snap?.buttons ?? [])]) if (i.label) m[i.id] = i.label;
    return m;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [liveAxes, liveButtons, key]);
  const label = (id: string) => (profile ? inputLabel(id, profile, sysLabels[id.replace(/[+-]$/, "")]) : id);

  return (
    <div className="pb-4">
      <SectionTitle>{t("joystick.title")}</SectionTitle>
      <Lead>{t("joystick.lead")}</Lead>
      <Header api={api} profile={profile} />
      {status?.error && <p className="mx-3 mb-2 text-[11.5px] text-bad">{t("joystick.backendError", { error: status.error })}</p>}
      {devices.length === 0 && !status?.error && (
        <div className="mx-3 mb-2 rounded-lg border border-dashed border-line px-3 py-4 text-center text-[12px] text-muted">
          <Gamepad2 size={22} className="mx-auto mb-1 text-dim" />
          {t("joystick.noDevices")}
        </div>
      )}
      {profile && key && (
        <>
          {key === VIRTUAL_KEY && <OnScreenOptions profile={profile} update={update} sending={!!status?.enabled} />}
          <div className="grid grid-cols-[minmax(260px,320px)_1fr] gap-3 px-3 items-start">
            <Inputs api={api} profile={profile} update={update} label={label} />
            <Channels api={api} profile={profile} update={update} label={label} />
          </div>
          <Buttons api={api} profile={profile} update={update} label={label} />
          <GimbalAxes profile={profile} update={update} label={label} />
          <OutputSettings profile={profile} update={update} deviceKey={key} connected={!!status?.connected} />
        </>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- on-screen sticks

/** Stick mode and throttle for the on-screen sticks (also in their right-click menu). */
function OnScreenOptions({ profile, update, sending }: { profile: Profile; update: (fn: (p: Profile) => Profile) => void; sending: boolean }) {
  const { t } = useTranslation();
  const centre = useApp((s) => s.settings.virtualThrottleCentre);
  const setSettings = useApp((s) => s.setSettings);
  const roles = useStickRoles(profile.output);
  const mode = stickMode(profile, roles);
  return (
    <div className="mx-3 mb-3 rounded-lg border border-line bg-panel p-2.5 flex flex-wrap items-center gap-x-4 gap-y-2 text-[12px]">
      <p className="basis-full text-[11.5px] text-muted">{t("vjoy.setupHint")}</p>
      <label className="flex items-center gap-2">
        <span className="text-muted">{t("vjoy.stickMode")}</span>
        <div className="seg" role="group" aria-label={t("vjoy.stickMode")}>
          {STICK_MODES.map((m) => (
            <button key={m} data-on={mode === m} disabled={sending} title={t(`vjoy.modeHelp.${m}`)} onClick={() => mode !== m && update((p) => withStickMode(p, m, roles))}>
              {m}
            </button>
          ))}
        </div>
      </label>
      <label className="flex items-center gap-2">
        <span className="text-muted">{t("vjoy.throttle")}</span>
        <div className="seg" role="group" aria-label={t("vjoy.throttle")}>
          <button data-on={centre} disabled={sending} title={t("vjoy.throttleCentre")} onClick={() => setSettings({ virtualThrottleCentre: true })}>
            {t("vjoy.throttleSpring")}
          </button>
          <button data-on={!centre} disabled={sending} title={t("vjoy.throttleHoldHelp")} onClick={() => setSettings({ virtualThrottleCentre: false })}>
            {t("vjoy.throttleHold")}
          </button>
        </div>
      </label>
      {mode === null && <span className="text-[11px] text-dim">{t("vjoy.customMap")}</span>}
      {sending && <span className="text-[11px] text-warn">{t("vjoy.releaseFirst")}</span>}
    </div>
  );
}

// ---------------------------------------------------------------- header

function Header({ api, profile }: { api: LiveApi; profile: Profile | null }) {
  const { t } = useTranslation();
  const stored = useJoy((s) => s.status);
  const st = api.snap?.status ?? stored;
  const confirmArmed = useJoy((s) => s.confirmArmed);
  const armed = useVehicle((v) => v.armed, false);
  const fleetShown = useFleetShown();
  const devices = api.snap?.devices ?? [];
  const on = !!st?.enabled;
  const waiting = on ? st?.waiting : null;
  const tone = on ? (st?.focus_paused || waiting ? "warn" : "on") : st?.stopped && st.stopped !== "user" ? "bad" : "off";
  return (
    <div className="mx-3 mb-3 rounded-lg border border-line bg-panel p-2.5 flex flex-wrap items-center gap-2">
      <select
        className="input h-7 min-w-[220px]"
        value={st?.device ?? ""}
        disabled={on}
        onChange={(e) => void run(joy.select(e.target.value || null))}
        title={on ? t("joystick.disableToSwitch") : undefined}
      >
        <option value="">{t("joystick.chooseDevice")}</option>
        {devices.map((d) => (
          <option key={d.key} value={d.key}>
            {d.name || d.key}
            {d.connected ? "" : ` (${d.key === VIRTUAL_KEY ? t("vjoy.notShown") : t("joystick.unplugged")})`}
          </option>
        ))}
      </select>
      <span
        className={`inline-flex items-center gap-1.5 h-[22px] px-2 rounded-[5px] text-xs font-semibold ${
          tone === "on" ? "bg-primary text-primary-fg" : tone === "warn" ? "bg-warn/20 text-warn" : tone === "bad" ? "bg-bad/15 text-bad" : "bg-raised text-muted"
        }`}
      >
        <i className={`w-1.5 h-1.5 rounded-full ${tone === "on" ? "bg-primary-fg animate-pulse" : tone === "warn" ? "bg-warn" : tone === "bad" ? "bg-bad" : "bg-dim"}`} />
        {on
          ? waiting
            ? t("joystick.chipWaiting", { why: joyWaitText(waiting, st?.vehicle) })
            : st?.focus_paused
              ? t("joystick.paused")
              : t("joystick.sending", { output: t(`joystick.output.${st?.output ?? "auto"}`), hz: profile?.rate_hz ?? 25 }) +
                (st?.vehicle && fleetShown ? ` · ${t("joystick.drives", { name: vehicleName(st.vehicle) })}` : "")
          : st?.stopped && st.stopped !== "user"
            ? t(`joystick.stopped.${st.stopped}`)
            : st?.device && !st.connected
              ? st.device === VIRTUAL_KEY
                ? t("vjoy.notShown")
                : t("joystick.unplugged")
              : t("joystick.off")}
      </span>
      <span className="flex-1" />
      {on ? (
        <button className="btn btn-danger h-8 px-4 font-semibold" onClick={() => void run(joy.disable())}>
          {t("joystick.disable")}
        </button>
      ) : (
        <button className="btn btn-primary h-8 px-4 font-semibold" disabled={!st?.connected} onClick={() => void joyEnable(false)}>
          {t("joystick.enable")}
        </button>
      )}
      {waiting?.code === "armed_needs_confirm" && (
        <div className="basis-full flex items-center gap-2 pt-1">
          <span className="text-[11.5px] text-warn flex-1">{t("joystick.armedWarn")}</span>
          <div className="w-[260px]">
            <SlideToConfirm key={st?.vehicle ?? 0} label={t("joystick.slideTakeControl")} releaseLabel={t("joystick.releaseTakeControl")} tone="danger" onConfirm={() => void joyTakeOver(st?.vehicle ?? 0)} />
          </div>
        </div>
      )}
      {confirmArmed === "device" && !on && (
        <div className="basis-full flex items-center gap-2 pt-1">
          <span className="text-[11.5px] text-warn flex-1">{t("joystick.armedWarn")}</span>
          <div className="w-[260px]">
            <SlideToConfirm
              label={t("joystick.slideTakeControl")}
              releaseLabel={t("joystick.releaseTakeControl")}
              tone="danger"
              disabled={!armed}
              onConfirm={() => void joyEnable(true)}
            />
          </div>
          <button className="btn btn-ghost h-7 px-1.5" onClick={() => useJoy.setState({ confirmArmed: false })} title={t("common.cancel")}>
            <X size={14} />
          </button>
        </div>
      )}
      {on && st?.focus_paused && <p className="basis-full text-[11px] text-warn">{t(`joystick.focusHelp.${profile?.focus ?? "neutral"}`)}</p>}
    </div>
  );
}

// ---------------------------------------------------------------- inputs and calibration

type CalPhase = "idle" | "travel" | "center";

function Inputs({ api, profile, update, label }: { api: LiveApi; profile: Profile; update: (fn: (p: Profile) => Profile) => void; label: (id: string) => string }) {
  const { t } = useTranslation();
  const axes = api.snap?.axes ?? [];
  const buttons = api.snap?.buttons ?? [];
  const bars = useRef<Record<string, HTMLDivElement | null>>({});
  const nums = useRef<Record<string, HTMLSpanElement | null>>({});
  const dots = useRef<Record<string, HTMLElement | null>>({});
  const [phase, setPhase] = useState<CalPhase>("idle");
  const travel = useRef<Record<string, AxisCal>>({});
  const marks = useRef<Record<string, HTMLDivElement | null>>({});

  useFrame(api, (l) => {
    if (phase === "travel") travel.current = captureTravel(travel.current, l.axes);
    for (const a of l.axes) {
      const bar = bars.current[a.id];
      if (bar) {
        const v = Math.max(-1, Math.min(1, a.value));
        bar.style.left = `${50 + Math.min(v, 0) * 50}%`;
        bar.style.width = `${Math.abs(v) * 50}%`;
      }
      const n = nums.current[a.id];
      if (n) n.textContent = a.value.toFixed(2);
      const m = marks.current[a.id];
      const c = phase === "travel" ? travel.current[a.id] : undefined;
      if (m) {
        m.style.display = c ? "block" : "none";
        if (c) {
          m.style.left = `${50 + c.min * 50}%`;
          m.style.width = `${(c.max - c.min) * 50}%`;
        }
      }
    }
    for (const b of l.buttons) {
      const d = dots.current[b.id];
      if (d) d.dataset.on = String(b.value > 0.5);
    }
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

  return (
    <div className="rounded-lg border border-line bg-panel">
      <div className="px-2.5 pt-2 pb-1 flex items-center">
        <h6 className="text-[10.5px] font-semibold uppercase tracking-wider text-dim flex-1">{t("joystick.axes")}</h6>
        {phase === "idle" && (
          <button className="btn h-6 px-2 text-[11px]" disabled={!axes.length} onClick={start}>
            {t("joystick.cal.start")}
          </button>
        )}
        {phase === "travel" && (
          <button className="btn btn-primary h-6 px-2 text-[11px]" onClick={() => setPhase("center")}>
            {t("joystick.cal.next")}
          </button>
        )}
        {phase === "center" && (
          <button className="btn btn-primary h-6 px-2 text-[11px]" onClick={finish}>
            {t("joystick.cal.finish")}
          </button>
        )}
        {phase !== "idle" && (
          <button className="btn btn-ghost h-6 px-1.5 ms-1" onClick={() => setPhase("idle")} title={t("common.cancel")}>
            <X size={12} />
          </button>
        )}
      </div>
      {phase !== "idle" && <p className="px-2.5 pb-1.5 text-[11px] text-primary">{t(phase === "travel" ? "joystick.cal.travelHelp" : "joystick.cal.centerHelp")}</p>}
      {axes.length === 0 && <p className="px-2.5 pb-2 text-[11px] text-dim">{t("joystick.moveToFind")}</p>}
      <div className="pb-1.5">
        {axes.map((a) => (
          <div key={a.id} className="grid grid-cols-[124px_1fr_36px] items-center gap-2 px-2.5 h-[20px]" title={a.id}>
            <span className="text-[11px] truncate">{label(a.id)}</span>
            <div className="relative h-2 rounded-xs bg-raised">
              <div
                ref={(el) => {
                  marks.current[a.id] = el;
                }}
                className="absolute -top-0.5 -bottom-0.5 border-x border-ok hidden"
              />
              <div className="absolute top-0 bottom-0 start-1/2 w-px bg-line" />
              <div
                ref={(el) => {
                  bars.current[a.id] = el;
                }}
                className="absolute top-0 bottom-0 rounded-xs bg-primary"
              />
            </div>
            <span
              ref={(el) => {
                nums.current[a.id] = el;
              }}
              className="text-[10.5px] num text-end text-muted"
            />
          </div>
        ))}
      </div>
      <h6 className="px-2.5 pt-1 pb-1 text-[10.5px] font-semibold uppercase tracking-wider text-dim border-t border-line/60">{t("joystick.buttonsLive")}</h6>
      <div className="px-2.5 pb-2.5 flex flex-wrap gap-1">
        {buttons.length === 0 && <span className="text-[11px] text-dim">{t("joystick.pressToFind")}</span>}
        {buttons.map((b, i) => (
          <span
            key={b.id}
            ref={(el) => {
              dots.current[b.id] = el;
            }}
            title={label(b.id)}
            className="w-6 h-5 rounded-sm text-[10px] num grid place-items-center bg-raised text-muted data-[on=true]:bg-primary data-[on=true]:text-primary-fg"
          >
            {profile.button_ids.indexOf(b.id) + 1 || i + 1}
          </span>
        ))}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- channels

function Channels({ api, profile, update, label }: { api: LiveApi; profile: Profile; update: (fn: (p: Profile) => Profile) => void; label: (id: string) => string }) {
  const { t } = useTranslation();
  const [all, setAll] = useState(() => profile.channels.slice(8).some((c) => c.source.type !== "none"));
  const [ranges, setRanges] = useState(false);
  const [detecting, setDetecting] = useState<number | null>(null);
  const baseline = useRef<Record<string, number>>({});
  const bars = useRef<(HTMLDivElement | null)[]>([]);
  const vals = useRef<(HTMLSpanElement | null)[]>([]);
  const roles = api.snap?.roles ?? [0, 1, 2, 3];
  const n = all ? CHANNELS : 8;
  const axisIds = uniq([...profile.axes, ...(api.snap?.axes.map((a) => a.id) ?? [])]);
  const buttonIds = uniq([...profile.button_ids, ...(api.snap?.buttons.map((a) => a.id) ?? [])]);

  const setCh = (i: number, patch: Partial<ChannelMap>) =>
    update((p) => ({ ...p, channels: p.channels.map((c, j) => (j === i ? { ...c, ...patch } : c)) }));

  useFrame(api, (l) => {
    for (let i = 0; i < n; i++) {
      const v = l.norm[i];
      const bar = bars.current[i];
      if (bar) {
        bar.style.display = v === null || v === undefined ? "none" : "block";
        if (v !== null && v !== undefined) {
          bar.style.left = `${50 + Math.min(v, 0) * 50}%`;
          bar.style.width = `${Math.abs(v) * 50}%`;
        }
      }
      const el = vals.current[i];
      if (el) el.textContent = l.pwm[i] ? String(l.pwm[i]) : "–";
    }
    if (detecting !== null) {
      const hit = detectAxis(baseline.current, l.axes);
      if (hit) {
        setCh(detecting, { source: { type: "axis", input: hit }, ...(detecting !== roles[2] ? { deadzone: profile.channels[detecting].deadzone || 0.03 } : {}) });
        setDetecting(null);
      }
    }
  });

  const startDetect = (i: number) => {
    const b: Record<string, number> = {};
    for (const a of api.latest.current?.axes ?? []) b[a.id] = a.value;
    baseline.current = b;
    setDetecting(detecting === i ? null : i);
  };

  const roleName = (i: number) => {
    const r = roles.indexOf(i);
    return r >= 0 ? t(`setup.radio.role.${["roll", "pitch", "throttle", "yaw"][r]}`) : "";
  };

  const sourceValue = (s: Source) => (s.type === "axis" ? s.input : s.type === "buttons" ? "@buttons" : "");
  const range = api.snap?.range ?? [];

  return (
    <div className="rounded-lg border border-line bg-panel min-w-0">
      <div className="px-2.5 pt-2 pb-1 flex items-center gap-2">
        <h6 className="text-[10.5px] font-semibold uppercase tracking-wider text-dim flex-1">{t("joystick.channels")}</h6>
        <label className="flex items-center gap-1 text-[11px] text-muted">
          <input type="checkbox" checked={ranges} onChange={(e) => setRanges(e.target.checked)} />
          {t("joystick.showRanges")}
        </label>
      </div>
      <div className={`grid ${ranges ? "grid-cols-[30px_54px_minmax(110px,1fr)_24px_28px_44px_44px_118px]" : "grid-cols-[30px_54px_minmax(110px,1fr)_24px_28px_44px_44px_minmax(80px,1fr)_36px]"} gap-x-1.5 items-center px-2.5 text-[10px] text-dim pb-0.5`}>
        <span>{t("joystick.col.ch")}</span>
        <span>{t("joystick.col.role")}</span>
        <span>{t("joystick.col.source")}</span>
        <span />
        <span title={t("joystick.reverse")}>{t("joystick.col.rev")}</span>
        <span title={t("joystick.expoHelp")}>{t("joystick.col.expo")}</span>
        <span title={t("joystick.deadzoneHelp")}>{t("joystick.col.dz")}</span>
        {ranges ? <span>{t("joystick.col.range")}</span> : <><span>{t("joystick.col.out")}</span><span /></>}
      </div>
      {profile.channels.slice(0, n).map((c, i) => (
        <div key={i} className={detecting === i ? "bg-primary-soft" : ""}>
          <div className={`grid ${ranges ? "grid-cols-[30px_54px_minmax(110px,1fr)_24px_28px_44px_44px_118px]" : "grid-cols-[30px_54px_minmax(110px,1fr)_24px_28px_44px_44px_minmax(80px,1fr)_36px]"} gap-x-1.5 items-center px-2.5 h-[26px]`}>
            <span className="text-[11px] text-dim num">CH{i + 1}</span>
            <span className="text-[11px] truncate">{roleName(i)}</span>
            <select
              className="input h-[22px] text-[11px] py-0 min-w-0"
              value={sourceValue(c.source)}
              onChange={(e) => {
                const v = e.target.value;
                setCh(i, {
                  source: v === "" ? { type: "none" } : v === "@buttons" ? { type: "buttons", up: buttonIds[0] ?? null, down: null, latch: false } : { type: "axis", input: v },
                });
              }}
            >
              <option value="">—</option>
              {axisIds.map((id) => (
                <option key={id} value={id}>
                  {label(id)}
                </option>
              ))}
              <option value="@buttons">{t("joystick.fromButtons")}</option>
            </select>
            <button
              className={`btn h-[22px] px-0 justify-center ${detecting === i ? "btn-primary" : "btn-ghost"}`}
              title={t("joystick.detectHelp")}
              onClick={() => startDetect(i)}
            >
              <Crosshair size={12} />
            </button>
            <input type="checkbox" className="justify-self-center" checked={c.reverse} disabled={c.source.type === "none"} onChange={(e) => setCh(i, { reverse: e.target.checked })} />
            <PctInput value={c.expo} max={100} disabled={c.source.type !== "axis"} onChange={(v) => setCh(i, { expo: v })} />
            <PctInput value={c.deadzone} max={50} disabled={c.source.type !== "axis"} onChange={(v) => setCh(i, { deadzone: v })} />
            {ranges ? (
              <span className="flex items-center gap-1 text-[10.5px]">
                <input
                  type="checkbox"
                  title={t("joystick.vehicleRange")}
                  checked={c.vehicle_range}
                  onChange={(e) => setCh(i, { vehicle_range: e.target.checked })}
                />
                {c.vehicle_range && range[i] ? (
                  <span className="num text-muted">
                    {range[i][0]}–{range[i][1]}
                  </span>
                ) : (
                  <>
                    <NumInput value={c.min} onChange={(v) => setCh(i, { min: v })} />
                    <NumInput value={c.max} onChange={(v) => setCh(i, { max: v })} />
                  </>
                )}
              </span>
            ) : (
              <>
                <div className="relative h-2 rounded-xs bg-raised">
                  <div className="absolute top-0 bottom-0 start-1/2 w-px bg-line" />
                  <div
                    ref={(el) => {
                      bars.current[i] = el;
                    }}
                    className="absolute top-0 bottom-0 rounded-xs bg-primary"
                  />
                </div>
                <span
                  ref={(el) => {
                    vals.current[i] = el;
                  }}
                  className="text-[10.5px] num text-end"
                />
              </>
            )}
          </div>
          {c.source.type === "buttons" && (
            <ButtonsSource
              source={c.source}
              ids={[...buttonIds, ...axisIds.flatMap((a) => [`${a}+`, `${a}-`])]}
              label={label}
              onChange={(s) => setCh(i, { source: s })}
            />
          )}
        </div>
      ))}
      {detecting !== null && <p className="px-2.5 py-1 text-[11px] text-primary">{t("joystick.detecting", { ch: detecting + 1 })}</p>}
      <button className="mx-2.5 my-1.5 text-[11px] text-muted hover:text-fg" onClick={() => setAll(!all)}>
        {all ? t("joystick.fewerChannels") : t("joystick.moreChannels")}
      </button>
    </div>
  );
}

function ButtonsSource({ source, ids, label, onChange }: { source: Extract<Source, { type: "buttons" }>; ids: string[]; label: (id: string) => string; onChange: (s: Source) => void }) {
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
function PctInput({ value, max, onChange, disabled }: { value: number; max: number; onChange: (v: number) => void; disabled?: boolean }) {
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

function NumInput({ value, onChange, min = 800, max = 2200, w = "w-[54px]" }: { value: number; onChange: (v: number) => void; min?: number; max?: number; w?: string }) {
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
        const v = Math.max(min, Math.min(max, Math.round(Number(text) || value)));
        setText(String(v));
        if (v !== value) onChange(v);
      }}
    />
  );
}

// ---------------------------------------------------------------- buttons

function Buttons({ api, profile, update, label }: { api: LiveApi; profile: Profile; update: (fn: (p: Profile) => Profile) => void; label: (id: string) => string }) {
  const { t } = useTranslation();
  const [detecting, setDetecting] = useState(false);
  const baseline = useRef<Record<string, number>>({});
  const dots = useRef<Record<string, HTMLElement | null>>({});
  const buttonIds = uniq([...profile.button_ids, ...(api.snap?.buttons.map((b) => b.id) ?? [])]);
  // One row per physical button, then bindings on axis directions (hats).
  const rows: string[] = uniq([...buttonIds, ...profile.buttons.map((b) => b.input).filter((i) => i && !buttonIds.includes(i))]);

  useFrame(api, (l) => {
    const vals: Record<string, number> = {};
    for (const i of [...l.axes, ...l.buttons]) vals[i.id] = i.value;
    for (const id of rows) {
      const d = dots.current[id];
      if (!d) continue;
      const base = id.replace(/[+-]$/, "");
      const v = vals[base] ?? 0;
      d.dataset.on = String(id.endsWith("+") ? v > 0.5 : id.endsWith("-") ? v < -0.5 : v > 0.5);
    }
    if (detecting) {
      const hit = detectButton(baseline.current, l.buttons, l.axes);
      if (hit) {
        setDetecting(false);
        if (!profile.buttons.some((b) => b.input === hit)) {
          update((p) => ({ ...p, buttons: [...p.buttons, { input: hit, action: { type: "none" }, hold_ms: 0 }] }));
        }
        document.getElementById(`joy-btn-${hit}`)?.scrollIntoView({ block: "nearest" });
      }
    }
  });

  const setBinding = (input: string, b: ButtonBinding | null) =>
    update((p) => {
      const rest = p.buttons.filter((x) => x.input !== input);
      return { ...p, buttons: b ? [...rest, b] : rest };
    });

  const startDetect = () => {
    const b: Record<string, number> = {};
    const l = api.latest.current;
    for (const i of [...(l?.axes ?? []), ...(l?.buttons ?? [])]) b[i.id] = i.value;
    baseline.current = b;
    setDetecting(!detecting);
  };

  return (
    <>
      <SectionTitle>{t("joystick.buttons")}</SectionTitle>
      <Lead>{t("joystick.buttonsLead")}</Lead>
      <div className="mx-3 max-w-[920px] rounded-lg border border-line bg-panel py-1">
        <div className="grid grid-cols-[18px_150px_170px_1fr_86px_24px] gap-x-2 items-center px-2.5 text-[10px] text-dim pb-0.5">
          <span />
          <span>{t("joystick.col.button")}</span>
          <span>{t("joystick.col.action")}</span>
          <span />
          <span title={t("joystick.holdHelp")}>{t("joystick.col.hold")}</span>
          <span />
        </div>
        {rows.length === 0 && <p className="px-2.5 py-1 text-[11px] text-dim">{t("joystick.pressToFind")}</p>}
        {rows.map((id) => {
          const b = profile.buttons.find((x) => x.input === id);
          return (
            <div key={id} id={`joy-btn-${id}`} className="grid grid-cols-[18px_150px_170px_1fr_86px_24px] gap-x-2 items-center px-2.5 min-h-[26px]">
              <i
                ref={(el) => {
                  dots.current[id] = el;
                }}
                className="w-2 h-2 rounded-full bg-raised border border-line data-[on=true]:bg-primary data-[on=true]:border-primary"
              />
              <span className="text-[11px] truncate" title={id}>
                {label(id)}
              </span>
              <ActionSelect
                action={b?.action ?? { type: "none" }}
                onChange={(a) => setBinding(id, a.type === "none" ? null : { input: id, action: a, hold_ms: b && b.action.type === a.type ? b.hold_ms : defaultHold(a.type) })}
              />
              <ActionParams action={b?.action ?? { type: "none" }} onChange={(a) => b && setBinding(id, { ...b, action: a })} />
              {b ? (
                <span className="flex items-center gap-1 text-[10.5px] text-dim">
                  <NumInput value={b.hold_ms} min={0} max={5000} w="w-[56px]" onChange={(v) => setBinding(id, { ...b, hold_ms: v })} />
                  ms
                </span>
              ) : (
                <span />
              )}
              {b && !buttonIds.includes(id) ? (
                <button className="btn btn-ghost h-[22px] px-1" title={t("common.delete")} onClick={() => setBinding(id, null)}>
                  <Trash2 size={12} />
                </button>
              ) : (
                <span />
              )}
            </div>
          );
        })}
        <div className="px-2.5 pt-1 pb-1.5 flex items-center gap-2">
          <button className={`btn h-6 px-2 text-[11px] ${detecting ? "btn-primary" : ""}`} onClick={startDetect}>
            <Plus size={12} /> {t("joystick.bindDetect")}
          </button>
          {detecting && <span className="text-[11px] text-primary">{t("joystick.bindDetecting")}</span>}
        </div>
      </div>
    </>
  );
}

function ActionSelect({ action, onChange }: { action: Action; onChange: (a: Action) => void }) {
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

function ActionParams({ action: a, onChange }: { action: Action; onChange: (a: Action) => void }) {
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
      <input
        type="number"
        step={0.1}
        min={0.1}
        max={60}
        className="input h-[20px] text-[10.5px] px-1 py-0 num w-[46px]"
        value={value}
        onChange={(e) => set(Math.max(0.1, Number(e.target.value) || 1))}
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
              {t(`mode.${m.name}`, { defaultValue: m.name })}
            </option>
          ))}
        </select>
      );
      break;
    case "relay":
      body = (
        <>
          {field("relay", a.relay, (v) => onChange({ ...a, relay: v }), 0, 15, "w-[38px]")}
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
      body = field("relay", a.relay, (v) => onChange({ ...a, relay: v }), 0, 15, "w-[38px]");
      break;
    case "relay_repeat":
      body = (
        <>
          {field("relay", a.relay, (v) => onChange({ ...a, relay: v }), 0, 15, "w-[38px]")}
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

// ---------------------------------------------------------------- gimbal axes

function GimbalAxes({ profile, update, label }: { profile: Profile; update: (fn: (p: Profile) => Profile) => void; label: (id: string) => string }) {
  const { t } = useTranslation();
  const g = profile.gimbal ?? DEFAULT_GIMBAL_STICKS;
  const set = (patch: Partial<GimbalSticks>) => update((p) => ({ ...p, gimbal: { ...(p.gimbal ?? DEFAULT_GIMBAL_STICKS), ...patch } }));
  const clash = gimbalAxisClash(profile);
  const axisRow = (lbl: string, v: string | null, onAxis: (a: string | null) => void, rev: boolean, onRev: (r: boolean) => void) => (
    <div className="flex items-center gap-2 px-3 py-1.5 border-b border-line/60">
      <span className="text-sm w-24">{lbl}</span>
      <select className="input h-7 w-44" value={v ?? ""} onChange={(e) => onAxis(e.target.value || null)}>
        <option value="">{t("joystick.gimbal.none")}</option>
        {profile.axes.map((a) => (
          <option key={a} value={a}>
            {label(a)}
          </option>
        ))}
      </select>
      <label className="flex items-center gap-1 text-[11.5px] text-muted">
        <input type="checkbox" checked={rev} disabled={!v} onChange={(e) => onRev(e.target.checked)} />
        {t("joystick.reverse")}
      </label>
    </div>
  );
  return (
    <div className="max-w-[640px]">
      <SectionTitle>{t("joystick.gimbal.title")}</SectionTitle>
      <Lead>{t("joystick.gimbal.lead")}</Lead>
      {axisRow(t("joystick.gimbal.pitch"), g.pitch, (a) => set({ pitch: a }), g.reverse_pitch, (r) => set({ reverse_pitch: r }))}
      {axisRow(t("joystick.gimbal.yaw"), g.yaw, (a) => set({ yaw: a }), g.reverse_yaw, (r) => set({ reverse_yaw: r }))}
      <div className="flex items-center gap-2 px-3 py-1.5 border-b border-line/60">
        <span className="text-sm w-24">{t("joystick.gimbal.rate")}</span>
        <input type="range" className="w-44 accent-(--primary)" min={5} max={180} step={5} value={g.rate} onChange={(e) => set({ rate: Number(e.target.value) })} />
        <span className="num text-[12px] text-muted">{t("joystick.gimbal.rateValue", { n: g.rate })}</span>
      </div>
      {clash.length > 0 && <p className="px-3 py-1.5 text-[11px] text-warn">{t("joystick.gimbal.clash", { axes: clash.map(label).join(", ") })}</p>}
    </div>
  );
}

// ---------------------------------------------------------------- output and safety

function OutputSettings({ profile, update, deviceKey, connected }: { profile: Profile; update: (fn: (p: Profile) => Profile) => void; deviceKey: string; connected: boolean }) {
  const { t } = useTranslation();
  const modes = useApp((s) => s.modes);
  const params = useApp((s) => s.params);
  const fw = useApp((s) => s.t?.firmware);
  const enabled = useJoy((s) => s.status?.enabled);
  const set = (patch: Partial<Profile>) => update((p) => ({ ...p, ...patch }));
  const row = (lbl: string, help: string | null, body: React.ReactNode) => (
    <div className="grid grid-cols-[1fr_auto] gap-x-2 gap-y-0.5 items-center px-3 py-1.5 border-b border-line/60">
      <span className="text-sm">{lbl}</span>
      <div className="flex items-center gap-1">{body}</div>
      {help && <em className="col-span-2 not-italic text-[10.5px] text-dim">{help}</em>}
    </div>
  );
  const myGcs = paramValue(params, "SYSID_MYGCS", fw);
  const px4Mode = params.COM_RC_IN_MODE?.value;
  const effective = profile.output === "auto" ? (fw === "px4" ? "manual_control" : "rc_override") : profile.output;
  return (
    <div className="max-w-[640px]">
      <SectionTitle>{t("joystick.outputTitle")}</SectionTitle>
      {row(
        t("joystick.outputLabel"),
        t(`joystick.outputHelp.${effective}`),
        <div className="seg">
          {(["auto", "rc_override", "manual_control"] as const).map((o) => (
            <button key={o} data-on={profile.output === o} disabled={enabled} onClick={() => set({ output: o })}>
              {t(`joystick.output.${o}`)}
            </button>
          ))}
        </div>,
      )}
      {fw !== "px4" && effective === "rc_override" && myGcs !== undefined && myGcs !== 255 && (
        <p className="px-3 py-1.5 text-[11px] text-warn">{t("joystick.myGcsWarn", { id: myGcs })}</p>
      )}
      {fw === "px4" && px4Mode !== undefined && (px4Mode === 0 || px4Mode === 4) && (
        <div className="px-3 py-1.5 flex items-center gap-2 text-[11px] text-warn">
          <span className="flex-1">{t("joystick.px4InputWarn")}</span>
          <button className="btn h-6 px-2 text-[11px]" onClick={() => void run(core.setParam("COM_RC_IN_MODE", 2), "params.saved", { name: "COM_RC_IN_MODE", value: 2 })}>
            {t("joystick.px4Allow")}
          </button>
        </div>
      )}
      {row(
        t("joystick.rate"),
        t("joystick.rateHelp"),
        <select className="input h-7" value={profile.rate_hz} onChange={(e) => set({ rate_hz: Number(e.target.value) })}>
          {[10, 15, 20, 25, 30, 40, 50].map((r) => (
            <option key={r} value={r}>
              {r} Hz
            </option>
          ))}
        </select>,
      )}
      {row(
        t("joystick.lossMode"),
        t("joystick.lossModeHelp"),
        <select className="input h-7" value={profile.loss_mode} onChange={(e) => set({ loss_mode: e.target.value })}>
          <option value="">{t("joystick.lossRelease")}</option>
          {!modes.some((m) => m.name === profile.loss_mode) && profile.loss_mode && <option value={profile.loss_mode}>{profile.loss_mode}</option>}
          {modes.map((m) => (
            <option key={m.name} value={m.name}>
              {t(`mode.${m.name}`, { defaultValue: m.name })}
            </option>
          ))}
        </select>,
      )}
      {row(
        t("joystick.focus"),
        t("joystick.focusHelpRow"),
        <div className="seg">
          {(["neutral", "hold", "release"] as const).map((f) => (
            <button key={f} data-on={profile.focus === f} onClick={() => set({ focus: f })}>
              {t(`joystick.focusPolicy.${f}`)}
            </button>
          ))}
        </div>,
      )}
      {row(
        t("joystick.elevons"),
        t("joystick.elevonsHelp"),
        <input type="checkbox" checked={profile.elevons} onChange={(e) => set({ elevons: e.target.checked })} />,
      )}
      <div className="px-3 pt-2 flex gap-2">
        <button
          className="btn h-7 px-2 text-[11.5px]"
          disabled={enabled || !connected}
          title={t("joystick.resetHelp")}
          onClick={() => void run(joy.deleteProfile(deviceKey).then(() => joy.select(null)).then(() => joy.select(deviceKey)), "joystick.resetDone")}
        >
          {t("joystick.reset")}
        </button>
        {!connected && (
          <button
            className="btn btn-danger h-7 px-2 text-[11.5px]"
            disabled={enabled}
            onClick={() => void run(joy.deleteProfile(deviceKey).then(() => joy.select(null)), "joystick.forgotten")}
          >
            {t("joystick.forget")}
          </button>
        )}
      </div>
    </div>
  );
}
