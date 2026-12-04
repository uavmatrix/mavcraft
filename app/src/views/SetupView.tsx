// Vehicle setup: frame, flight modes, sensor calibration, radio, motors, ESCs,
// failsafe and arming, for ArduPilot and PX4. The page ids are shared, so the
// palette and drawers open the right page whichever firmware is connected.
import { useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { FailsafeSettings } from "../components/Failsafe";
import { ParamNumber, ParamSelect, SectionTitle } from "../components/ParamControls";
import { frameLayout, modeSlot, startCalBridge, useCal } from "../lib/calibration";
import { useApp, useVehicle } from "../lib/store";
import { AccelPage } from "./setup/AccelPage";
import { CompassPage } from "./setup/CompassPage";
import { FrameDiagram, FrameLegend } from "./setup/FrameDiagram";
import { EscPage, MotorTestPage } from "./setup/MotorsPage";
import { RadioPage } from "./setup/RadioPage";
import { JoystickPage } from "./setup/JoystickPage";
import { useJoy } from "../lib/joystick";
import { Lead, useLiveFrame } from "./setup/common";
import { Px4AirframePage } from "./setup/px4/AirframePage";
import { Px4ActuatorsPage, Px4EscPage } from "./setup/px4/ActuatorsPage";
import { Px4ArmingPage, Px4ModesPage } from "./setup/px4/ModesPage";
import { Px4AccelPage, Px4CompassPage } from "./setup/px4/SensorPages";
import { px4CalBusy, usePx4Cal } from "../lib/px4";

export const SETUP_PAGES = ["frame", "modes", "accel", "compass", "radio", "joystick", "motors", "esc", "failsafe", "arming"] as const;
export type SetupPage = (typeof SETUP_PAGES)[number];

const GROUPS: { id: string; pages: SetupPage[] }[] = [
  { id: "vehicle", pages: ["frame", "modes"] },
  { id: "sensors", pages: ["accel", "compass"] },
  { id: "radio", pages: ["radio", "joystick"] },
  { id: "motors", pages: ["motors", "esc"] },
  { id: "safety", pages: ["failsafe", "arming"] },
];

/** Open Setup on a page (for the palette and drawers). */
export function openSetup(page: SetupPage) {
  useApp.getState().set({ view: "setup", setupPage: page, drawer: useApp.getState().drawerPinned ? useApp.getState().drawer : null });
}

const isDefault = (p: Record<string, { value: number }>, names: string[], dflt: number) =>
  names.every((n) => p[n] === undefined || p[n].value === dflt);

export function SetupView() {
  const { t } = useTranslation();
  const stored = useApp((s) => s.setupPage) as SetupPage;
  const page: SetupPage = SETUP_PAGES.includes(stored) ? stored : "frame";
  const set = useApp((s) => s.set);
  const params = useApp((s) => s.params);
  const fw = useApp((s) => s.t?.firmware);
  const accelBusy = useCal((s) => s.accel.status === "running" || s.accel.status === "starting");
  const magBusy = useCal((s) => s.mag.running);
  const px4Cal = usePx4Cal((s) => s.cal);
  const joyOn = useJoy((s) => !!s.status?.enabled);
  useEffect(startCalBridge, []);

  const has = (n: string) => params[n] !== undefined;
  // ✓ when the vehicle's values show the step was done, ! when it clearly wasn't.
  const done: Partial<Record<SetupPage, boolean | undefined>> = fw === "px4" ? px4Done(params) : {
    frame: has("FRAME_CLASS") ? params.FRAME_CLASS.value > 0 : undefined,
    accel: has("INS_ACCOFFS_X") ? !isDefault(params, ["INS_ACCOFFS_X", "INS_ACCOFFS_Y", "INS_ACCOFFS_Z"], 0) : undefined,
    compass: has("COMPASS_OFS_X") ? !isDefault(params, ["COMPASS_OFS_X", "COMPASS_OFS_Y", "COMPASS_OFS_Z"], 0) : undefined,
    radio: has("RC1_MIN") ? !(params.RC1_MIN.value === 1100 && params.RC1_MAX?.value === 1900) : undefined,
    arming: has("ARMING_CHECK") ? params.ARMING_CHECK.value !== 0 : undefined,
  };
  const px4Busy = px4CalBusy(px4Cal);
  const busy: Partial<Record<SetupPage, boolean>> =
    fw === "px4"
      ? { accel: px4Busy && px4Cal.sensor !== "mag" && px4Cal.sensor !== "esc", compass: px4Busy && px4Cal.sensor === "mag", esc: px4Busy && px4Cal.sensor === "esc", joystick: joyOn }
      : { accel: accelBusy, compass: magBusy, joystick: joyOn };

  return (
    <div className="absolute inset-0 flex bg-bg">
      <nav className="w-[200px] border-r border-line py-2 overflow-y-auto">
        <h5 className="px-3 pb-1 text-[10.5px] font-semibold text-dim uppercase tracking-wider">{t("setup.title")}</h5>
        {GROUPS.map((g) => (
          <div key={g.id} className="mb-1.5">
            <div className="px-3 pt-1.5 pb-0.5 text-[10px] text-dim">{t(`setup.groups.${g.id}`)}</div>
            {g.pages.map((p) => (
              <button
                key={p}
                onClick={() => set({ setupPage: p })}
                className={`w-[calc(100%-12px)] mx-1.5 flex items-center text-left px-2 py-1 rounded text-[12px] ${
                  page === p ? "bg-raised text-fg" : "text-muted hover:text-fg"
                }`}
              >
                <span className="w-3.5 shrink-0">
                  {busy[p] ? (
                    <i className="inline-block w-1.5 h-1.5 rounded-full bg-primary animate-pulse" />
                  ) : done[p] === true ? (
                    <span className="text-ok">✓</span>
                  ) : done[p] === false ? (
                    <span className="text-warn font-bold">!</span>
                  ) : null}
                </span>
                {t(fw === "px4" ? `setup.px4.pages.${p}` : `setup.pages.${p}`, { defaultValue: t(`setup.pages.${p}`) })}
              </button>
            ))}
          </div>
        ))}
      </nav>
      <div className="flex-1 overflow-y-auto">
        <div className={`${page === "joystick" ? "max-w-[1100px]" : "max-w-[640px]"} py-2 pb-8`}>
          {page === "joystick" ? (
            // Works without a vehicle: map and test the device first.
            <JoystickPage />
          ) : Object.keys(params).length === 0 ? (
            <p className="p-4 text-sm text-dim">{t("params.notLoaded")}</p>
          ) : fw === "px4" ? (
            <>
              {page === "frame" && <Px4AirframePage />}
              {page === "modes" && <Px4ModesPage />}
              {page === "accel" && <Px4AccelPage />}
              {page === "compass" && <Px4CompassPage />}
              {page === "radio" && <RadioPage />}
              {page === "motors" && <Px4ActuatorsPage />}
              {page === "esc" && <Px4EscPage />}
              {page === "failsafe" && <FailsafeSettings />}
              {page === "arming" && <Px4ArmingPage />}
            </>
          ) : (
            <>
              {page === "frame" && <FramePage />}
              {page === "modes" && <ModesPage />}
              {page === "accel" && <AccelPage />}
              {page === "compass" && <CompassPage />}
              {page === "radio" && <RadioPage />}
              {page === "motors" && <MotorTestPage />}
              {page === "esc" && <EscPage />}
              {page === "failsafe" && <FailsafeSettings />}
              {page === "arming" && <ArmingPage />}
            </>
          )}
        </div>
      </div>
    </div>
  );
}

/** ✓ / ! per page from a PX4 vehicle's parameters. */
function px4Done(p: Record<string, { value: number }>): Partial<Record<SetupPage, boolean | undefined>> {
  const has = (n: string) => p[n] !== undefined;
  const nonZero = (names: string[]) => names.some((n) => (p[n]?.value ?? 0) !== 0);
  return {
    frame: has("SYS_AUTOSTART") ? p.SYS_AUTOSTART.value > 0 : undefined,
    accel: has("CAL_ACC0_XOFF") ? nonZero(["CAL_ACC0_XOFF", "CAL_ACC0_YOFF", "CAL_ACC0_ZOFF"]) : undefined,
    compass: has("CAL_MAG0_XOFF") ? nonZero(["CAL_MAG0_XOFF", "CAL_MAG0_YOFF", "CAL_MAG0_ZOFF"]) || (p.CAL_MAG0_ID?.value ?? 0) === 0 : undefined,
    radio: has("RC1_MIN") ? !(p.RC1_MIN.value === 1000 && p.RC1_MAX?.value === 2000) : undefined,
    modes: has("RC_MAP_FLTMODE") ? p.RC_MAP_FLTMODE.value > 0 : undefined,
  };
}

function FramePage() {
  const { t } = useTranslation();
  const fc = useApp((s) => s.params.FRAME_CLASS?.value ?? 0);
  const ft = useApp((s) => s.params.FRAME_TYPE?.value ?? 0);
  const classes = [0, 1, 2, 3, 4, 5, 7, 10, 12, 14].map((v) => ({ v, label: t(`setup.frameClass.${v}`) }));
  const types = [0, 1, 2, 3, 10, 11, 12, 13, 14, 18].map((v) => ({ v, label: t(`setup.frameType.${v}`) }));
  const layout = frameLayout(fc, ft);
  return (
    <div>
      <SectionTitle>{t("setup.pages.frame")}</SectionTitle>
      <ParamSelect name="FRAME_CLASS" label={t("setup.frameClassLabel")} help={t("setup.rebootNeeded")} options={classes} />
      <ParamSelect name="FRAME_TYPE" label={t("setup.frameTypeLabel")} help={t("setup.rebootNeeded")} options={types} />
      <ParamSelect
        name="AHRS_ORIENTATION"
        label={t("setup.orientation")}
        options={[0, 2, 4, 6, 8, 10, 12, 14].map((v) => ({ v, label: t(`setup.orient.${v}`) }))}
      />
      <SectionTitle>{t("setup.frame.motorOrder")}</SectionTitle>
      {layout ? (
        <div className="px-3 flex gap-4 items-center">
          <FrameDiagram layout={layout} size={220} />
          <div className="flex flex-col gap-2">
            <Lead>{t("setup.frame.diagramHelp")}</Lead>
            <div className="px-3">
              <FrameLegend />
            </div>
            <button className="btn self-start ml-3" onClick={() => useApp.getState().set({ setupPage: "motors" })}>
              {t("setup.frame.testMotors")}
            </button>
          </div>
        </div>
      ) : (
        <Lead>{t("setup.frame.noDiagram")}</Lead>
      )}
    </div>
  );
}

function ModesPage() {
  const { t } = useTranslation();
  const profile = useApp((s) => s.profile);
  const fw = useVehicle((v) => v.firmware, null);
  const cls = useVehicle((v) => v.class, null);
  const mode = useVehicle((v) => v.mode, "");
  const { prefix, chParam } = modeParams(cls);
  const ch = useApp((s) => s.params[chParam]?.value ?? (cls === "rover" || cls === "boat" ? 8 : 5));
  // The slots store mode *numbers*, which mean different modes on each kind
  // of vehicle. Offer only a table read for this very vehicle, never a stale one.
  const ready = !!profile && profile.commands.supported && profile.kind.firmware === fw && profile.kind.class === cls;
  const opts = ready ? profile.modes.map((m) => ({ v: m.custom_mode, label: t(`mode.${m.name}`, { defaultValue: m.name }) })) : [];
  // The active slot lights up as the mode switch moves; drawn without re-rendering.
  const slots = useRef<(HTMLDivElement | null)[]>([]);
  const pwmEl = useRef<HTMLSpanElement>(null);
  useLiveFrame((tel) => {
    const pwm = tel.rc?.[ch - 1] ?? 0;
    const active = pwm ? modeSlot(pwm) : 0;
    slots.current.forEach((el, i) => {
      if (el) el.dataset.on = String(i + 1 === active);
    });
    if (pwmEl.current) pwmEl.current.textContent = pwm ? `${pwm} µs` : "–";
  });
  if (!ready || !prefix) {
    return (
      <div>
        <SectionTitle>{t("setup.modeSwitch")}</SectionTitle>
        <Lead>{t(prefix ? "setup.modes.waitType" : "setup.modes.noSwitch")}</Lead>
      </div>
    );
  }
  return (
    <div>
      <SectionTitle>{t("setup.modeSwitch")}</SectionTitle>
      <div className="px-3 pb-1 flex gap-3 text-[11px] text-dim">
        <span>
          {t("setup.modes.switchPwm", { n: ch })} <span ref={pwmEl} className="num text-fg" />
        </span>
        <span>
          {t("setup.modes.current")} <b className="text-fg">{mode ? t(`mode.${mode}`, { defaultValue: mode }) : "–"}</b>
        </span>
      </div>
      <ParamSelect
        name={chParam}
        label={t("setup.modeChannel")}
        options={[5, 6, 7, 8, 9, 10, 11, 12].map((v) => ({ v, label: t("setup.channel", { n: v }) }))}
      />
      {[1, 2, 3, 4, 5, 6].map((n) => (
        <div
          key={n}
          ref={(el) => {
            slots.current[n - 1] = el;
          }}
          className="relative data-[on=true]:bg-primary-soft data-[on=true]:[&>div]:border-l-primary"
        >
          <div className="border-l-2 border-l-transparent">
            <ParamSelect name={`${prefix}${n}`} label={t("setup.modeSlot", { n, pwm: PWM[n - 1] })} options={opts} />
          </div>
        </div>
      ))}
    </div>
  );
}

/** ArduPilot's mode switch parameters: Rover calls them MODE1-6 and MODE_CH;
 *  Sub has no mode switch (it uses joystick buttons). */
export function modeParams(cls: string | null): { prefix: string | null; chParam: string } {
  if (cls === "rover" || cls === "boat") return { prefix: "MODE", chParam: "MODE_CH" };
  if (cls === "sub" || cls === "other" || !cls) return { prefix: null, chParam: "FLTMODE_CH" };
  return { prefix: "FLTMODE", chParam: "FLTMODE_CH" };
}

const PWM = ["0–1230", "1231–1360", "1361–1490", "1491–1620", "1621–1749", "1750+"];

function ArmingPage() {
  const { t } = useTranslation();
  return (
    <div>
      <SectionTitle>{t("setup.pages.arming")}</SectionTitle>
      <ParamSelect
        name="ARMING_CHECK"
        label={t("setup.armingChecks")}
        help={t("setup.armingHelp")}
        options={[
          { v: 1, label: t("setup.armingAll") },
          { v: 0, label: t("setup.armingNone") },
        ]}
      />
      <ParamNumber name="DISARM_DELAY" label={t("setup.disarmDelay")} help={t("setup.zeroOff")} unit="s" min={0} max={127} />
      <ParamNumber name="ANGLE_MAX" label={t("setup.angleMax")} unit="°" scale={0.01} step={1} min={10} max={80} />
      <ParamNumber name="WPNAV_SPEED" label={t("setup.wpSpeed")} unit="m/s" scale={0.01} step={0.5} min={0.2} max={20} />
      <ParamNumber name="PILOT_SPEED_UP" label={t("setup.climbSpeed")} unit="m/s" scale={0.01} step={0.5} min={0.5} max={5} />
    </div>
  );
}
