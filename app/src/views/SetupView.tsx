// Vehicle setup: frame, flight modes, sensor calibration, radio, motors, ESCs,
// failsafe and arming, for ArduPilot and PX4. The page ids are shared, so the
// palette and drawers open the right page whichever firmware is connected.
import { useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { FailsafeSettings } from "../components/Failsafe";
import { ParamNumber, ParamSelect, SectionTitle } from "../components/ParamControls";
import { frameLayout, modeSlot, startCalBridge, useCal } from "../lib/calibration";
import { useApp, useVehicle } from "../lib/store";
import { openPageMenu } from "../lib/pageWindows";
import { PopOutButton } from "../components/PageMenu";
import { SetupVehicleBar } from "../components/SetupVehicleBar";
import { frameLayoutParams, frameSetup } from "../lib/frameSetup";
import { ardupilotStatus, armingParam, px4Status } from "../lib/setupStatus";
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
import { AcflyArmingPage, AcflyModesPage } from "./setup/acfly/AcflyPages";
import { Px4AccelPage, Px4CompassPage } from "./setup/px4/SensorPages";
import { px4CalBusy, usePx4Cal } from "../lib/px4";
import { HARDWARE_PAGES, hardwarePageApplies, type HardwarePage } from "../lib/hardware";
import { BasicTuningPage, ExtendedTuningPage, TUNING_PAGES, TuningGraphPage } from "./setup/tuning/TuningPages";
import { NotchPage } from "./setup/tuning/NotchPage";
import { InitialTunePage } from "./setup/tuning/InitialTunePage";
import { tunePrefix } from "../lib/initialTune";
import { BatteryPage } from "./setup/hardware/BatteryPage";
import { ServosPage } from "./setup/hardware/ServosPage";
import { AirspeedPage, FlowPage, RangefinderPage } from "./setup/hardware/SensorPages";
import { GimbalPage } from "./setup/hardware/GimbalPage";
import { SubPage } from "./setup/hardware/SubPage";
import { CompassMotPage } from "./setup/hardware/CompassMotPage";
import { TransponderPage } from "./setup/hardware/TransponderPage";
import { RemoteIdPage } from "./setup/hardware/RemoteIdPage";
import { CanPage } from "./setup/hardware/CanPage";
import { OsdPage } from "./setup/hardware/OsdPage";
import { openWizard, useWizard, WizardFooter, WizardNav, WizardReview } from "./setup/Wizard";
import { useWizardUi, WIZARD_STEPS, type WizardStep } from "../lib/setupWizard";
import { SerialPage } from "./setup/hardware/SerialPage";
import { RtkPage } from "./setup/RtkPage";
import { useRtk } from "../lib/rtk";
import { HELI_PAGES, heliFrame, heliPageApplies, heliStatus, type HeliPage } from "../lib/heli";
import { HeliRotorPage, HeliSwashPage, HeliTailPage } from "./setup/heli/HeliPages";

import { SETUP_PAGES, type SetupPage } from "../lib/setupPages";
import { FOREIGN_PX4_PAGES, foreignPx4 } from "../lib/foreignBoard";
import { ForeignBoardPage } from "../components/ForeignBoardPage";
export { SETUP_PAGES, type SetupPage };

const isHardware = (p: SetupPage): p is HardwarePage => p === "compassmot" || (HARDWARE_PAGES as readonly string[]).includes(p);
const isTuning = (p: SetupPage) => (TUNING_PAGES as readonly string[]).includes(p);
const isHeli = (p: SetupPage): p is HeliPage => (HELI_PAGES as readonly string[]).includes(p);

/** Pages every vehicle has; the rest are optional hardware or heli pages, listed when the vehicle has them.
 *  RTK corrections sits with optional hardware but belongs to the ground station, so it always shows. */
export const CORE_SETUP_PAGES = SETUP_PAGES.filter((p) => !isHardware(p) && !isHeli(p) && p !== "rtk");

const GROUPS: { id: string; pages: SetupPage[] }[] = [
  { id: "vehicle", pages: ["frame", "modes"] },
  { id: "heli", pages: [...HELI_PAGES] },
  { id: "sensors", pages: ["accel", "compass", "compassmot"] },
  { id: "radio", pages: ["radio", "joystick"] },
  { id: "motors", pages: ["motors", "esc"] },
  { id: "safety", pages: ["failsafe", "arming"] },
  { id: "hardware", pages: ["rtk", ...HARDWARE_PAGES] },
  { id: "tuning", pages: [...TUNING_PAGES] },
];

/** Open Setup on a page (for the palette and drawers). */
export function openSetup(page: SetupPage) {
  // A page outside the wizard's steps leaves the wizard.
  if (!(WIZARD_STEPS as readonly string[]).includes(page)) useWizardUi.setState({ on: false, review: false });
  else useWizardUi.setState({ review: false });
  useApp.getState().set({ view: "setup", setupPage: page });
  useApp.getState().closeUnpinnedDrawers();
}

/** `only`: one page on its own, without the page list (a page window, lib/pageWindows.ts). */
export function SetupView({ only }: { only?: SetupPage } = {}) {
  const { t } = useTranslation();
  const stored = useApp((s) => s.setupPage) as SetupPage;
  const page: SetupPage = only && SETUP_PAGES.includes(only) ? only : SETUP_PAGES.includes(stored) ? stored : "frame";
  const set = useApp((s) => s.set);
  const params = useApp((s) => s.params);
  const fw = useApp((s) => s.t?.firmware);
  // ACFLY says PX4 but has its own mode switch and arming parameters.
  const acfly = useApp((s) => s.t?.flavor === "acfly");
  const accelBusy = useCal((s) => s.accel.status === "running" || s.accel.status === "starting");
  const magBusy = useCal((s) => s.mag.running);
  const motBusy = useCal((s) => s.mot.running);
  const cls = useApp((s) => s.t?.class);
  const heli = heliFrame(fw, params);
  // Heli firmware has no motor test or ESC calibration ("Disabled on heli").
  // Notch setup reads ArduPilot logs; PX4 has its own filter tools.
  const applies = (p: SetupPage) =>
    p === "tuningNotch"
      ? fw !== "px4"
      : p === "tuningInitial"
        ? tunePrefix(params, fw) !== null
        : isHeli(p)
        ? heliPageApplies(p, fw, params)
        : heli && (p === "motors" || p === "esc")
          ? false
          : !isHardware(p) || hardwarePageApplies(p, fw, cls, params);
  const px4Cal = usePx4Cal((s) => s.cal);
  const joyOn = useJoy((s) => !!s.status?.enabled);
  const rtkOn = useRtk((s) => !!s.status && s.status.state !== "off");
  useEffect(startCalBridge, []);
  const wiz = useWizard();
  const wizOn = useWizardUi((s) => s.on) && wiz.steps.length > 0 && !only;
  const wizReview = useWizardUi((s) => s.review);
  const wizPage = wizOn && (wiz.steps as string[]).includes(page) ? (page as WizardStep) : null;

  const done = { ...(fw === "px4" ? px4Status(params) : ardupilotStatus(params)), ...heliStatus(fw, params) } as Partial<Record<SetupPage, boolean | undefined>>;
  const px4Busy = px4CalBusy(px4Cal);
  const busy: Partial<Record<SetupPage, boolean>> =
    fw === "px4"
      ? { accel: px4Busy && px4Cal.sensor !== "mag" && px4Cal.sensor !== "esc", compass: px4Busy && px4Cal.sensor === "mag", esc: px4Busy && px4Cal.sensor === "esc", joystick: joyOn, rtk: rtkOn }
      : { accel: accelBusy, compass: magBusy, compassmot: motBusy, joystick: joyOn, rtk: rtkOn };

  return (
    <div className="absolute inset-0 flex flex-col bg-bg">
      <SetupVehicleBar />
      <div className="flex-1 min-h-0 flex">
      {only ? null : wizOn ? (
        <WizardNav m={wiz} page={page} />
      ) : (
      <nav className="w-[200px] border-e border-line py-2 overflow-y-auto">
        <h5 className="px-3 pb-1 text-[10.5px] font-semibold text-dim uppercase tracking-wider">{t("setup.title")}</h5>
        {wiz.steps.length > 0 && (
          <button data-testid="wizard-open" className="mx-3 mb-2 w-[calc(100%-24px)] btn h-[24px] text-[11.5px] justify-center" onClick={() => openWizard(wiz)}>
            {t("wizard.open_wizard")}
          </button>
        )}
        {GROUPS.map((g) => ({ ...g, pages: g.pages.filter(applies) })).map((g) => (
          <div key={g.id} className="mb-1.5" hidden={g.pages.length === 0}>
            <div className="px-3 pt-1.5 pb-0.5 text-[10px] text-dim">{t(`setup.groups.${g.id}`)}</div>
            {g.pages.map((p) => (
              <div key={p} className="group relative">
              <button
                onClick={() => set({ setupPage: p })}
                onContextMenu={(e) => openPageMenu(e, `setup:${p}`)}
                className={`w-[calc(100%-12px)] mx-1.5 flex items-center text-start px-2 py-1 rounded text-[12px] ${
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
                <span className="flex-1 min-w-0 truncate">{t(fw === "px4" ? `setup.px4.pages.${p}` : `setup.pages.${p}`, { defaultValue: t(`setup.pages.${p}`) })}</span>
                <span className="w-5 shrink-0" aria-hidden />
              </button>
              <PopOutButton pageKey={`setup:${p}`} active={page === p} />
              </div>
            ))}
          </div>
        ))}
      </nav>
      )}
      {wizOn && wizReview ? (
        <div className="flex-1 overflow-y-auto">
          <WizardReview m={wiz} />
        </div>
      ) : page === "can" && applies(page) && Object.keys(params).length > 0 ? (
        // Full width: the bus map, traffic and a side panel of its own.
        <div className="flex-1 min-w-0 relative">
          <CanPage />
        </div>
      ) : (
        <div className="flex-1 min-w-0 flex flex-col">
        <div className="flex-1 overflow-y-auto">
        <div className={`${page === "osd" ? "max-w-[1500px]" : page === "joystick" ? "max-w-[1100px]" : page === "servos" || page === "serial" ? "max-w-[860px]" : page === "tuningExt" || page === "tuningGraph" ? "max-w-[1100px]" : page === "tuningNotch" ? "max-w-[1280px]" : page === "tuningInitial" ? "max-w-[860px]" : page === "tuning" || isHeli(page) ? "max-w-[720px]" : "max-w-[640px]"} py-2 pb-8`}>
          {page === "joystick" ? (
            // Works without a vehicle: map and test the device first.
            <JoystickPage />
          ) : page === "rtk" ? (
            // Ground station side: set up the caster or base before connecting.
            <RtkPage />
          ) : page === "tuningNotch" ? (
            // Works without a vehicle too: read a log, write when connected.
            <NotchPage />
          ) : Object.keys(params).length === 0 ? (
            <p className="p-4 text-sm text-dim">{t("params.notLoaded")}</p>
          ) : foreignPx4(fw, params) && FOREIGN_PX4_PAGES.includes(page) ? (
            <ForeignBoardPage page={page} title={t(`setup.px4.pages.${page}`, { defaultValue: t(`setup.pages.${page}`) })} />
          ) : isHeli(page) ? (
            !applies(page) ? (
              <p className="p-4 text-sm text-dim">{t("heli.notHeli")}</p>
            ) : (
              <>
                {page === "heliSwash" && <HeliSwashPage />}
                {page === "heliRotor" && <HeliRotorPage />}
                {page === "heliTail" && <HeliTailPage />}
              </>
            )
          ) : isTuning(page) ? (
            <>
              {page === "tuningInitial" && <InitialTunePage />}
              {page === "tuning" && <BasicTuningPage />}
              {page === "tuningExt" && <ExtendedTuningPage />}
              {page === "tuningGraph" && <TuningGraphPage />}
            </>
          ) : isHardware(page) ? (
            !applies(page) ? (
              <p className="p-4 text-sm text-dim">{t("hardware.notOnVehicle")}</p>
            ) : (
              <>
                {page === "serial" && <SerialPage />}
                {page === "battery" && <BatteryPage />}
                {page === "servos" && <ServosPage />}
                {page === "airspeed" && <AirspeedPage />}
                {page === "rangefinder" && <RangefinderPage />}
                {page === "flow" && <FlowPage />}
                {page === "gimbal" && <GimbalPage />}
                {page === "sub" && <SubPage />}
                {page === "transponder" && <TransponderPage />}
                {page === "remoteid" && <RemoteIdPage />}
                {page === "compassmot" && <CompassMotPage />}
                {page === "osd" && <OsdPage />}
              </>
            )
          ) : fw === "px4" ? (
            <>
              {page === "frame" && <Px4AirframePage />}
              {page === "modes" && (acfly ? <AcflyModesPage /> : <Px4ModesPage />)}
              {page === "accel" && <Px4AccelPage />}
              {page === "compass" && <Px4CompassPage />}
              {page === "radio" && <RadioPage />}
              {page === "motors" && <Px4ActuatorsPage />}
              {page === "esc" && <Px4EscPage />}
              {page === "failsafe" && <FailsafeSettings />}
              {page === "arming" && (acfly ? <AcflyArmingPage /> : <Px4ArmingPage />)}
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
        {wizPage && <WizardFooter m={wiz} page={wizPage} />}
        </div>
      )}
      </div>
    </div>
  );
}

function FramePage() {
  const { t } = useTranslation();
  const cls = useVehicle((v) => v.class, null);
  const vtol = useApp((s) => s.profile?.kind.vtol);
  const setup = frameSetup(cls, vtol);
  const params = useApp((s) => s.params);
  const lp = frameLayoutParams(setup, params);
  const layout = lp ? frameLayout(lp.fc, lp.ft) : null;
  // 0 only on a board that was never set up; once picked it stays on the board.
  const unset = useApp((s) => (cls === "copter" || cls === "rover" || cls === "boat") && s.params.FRAME_CLASS?.value === 0);
  // Heli firmware flies only heli frames; FRAME_TYPE means nothing to it.
  const heli = useApp((s) => heliFrame(s.t?.firmware, s.params) !== null);
  if (heli) {
    return (
      <div>
        <SectionTitle>{t("setup.pages.frame")}</SectionTitle>
        <ParamSelect name="FRAME_CLASS" label={t("setup.frameClassLabel")} help={t("setup.rebootNeeded")} options={[6, 11, 13].map((v) => ({ v, label: t(`setup.frameClass.${v}`) }))} />
        <ParamSelect
          name="AHRS_ORIENTATION"
          label={t("setup.orientation")}
          options={[0, 2, 4, 6, 8, 10, 12, 14].map((v) => ({ v, label: t(`setup.orient.${v}`) }))}
        />
        <Lead>{t("heli.frameLead")}</Lead>
        <button className="btn ms-3" onClick={() => useApp.getState().set({ setupPage: "heliSwash" })}>
          {t("heli.openSetup")}
        </button>
      </div>
    );
  }
  return (
    <div>
      <SectionTitle>{t("setup.pages.frame")}</SectionTitle>
      {unset && <p className="mx-3 mb-2 px-2.5 py-2 rounded border border-warn/40 bg-warn/10 text-[11.5px] text-fg leading-relaxed max-w-[560px]">{t("setup.frame.unset")}</p>}
      {setup.cls && (
        <ParamSelect name={setup.cls.param} label={t("setup.frameClassLabel")} help={t("setup.rebootNeeded")} options={setup.cls.values.map((v) => ({ v, label: t(`setup.${setup.cls!.labels}.${v}`) }))} />
      )}
      {setup.type && (
        <ParamSelect name={setup.type.param} label={t("setup.frameTypeLabel")} help={t("setup.rebootNeeded")} options={setup.type.values.map((v) => ({ v, label: t(`setup.${setup.type!.labels}.${v}`) }))} />
      )}
      <ParamSelect
        name="AHRS_ORIENTATION"
        label={t("setup.orientation")}
        options={[0, 2, 4, 6, 8, 10, 12, 14].map((v) => ({ v, label: t(`setup.orient.${v}`) }))}
      />
      {setup.diagram && <SectionTitle>{t("setup.frame.motorOrder")}</SectionTitle>}
      {!setup.diagram ? null : layout ? (
        <div className="px-3 flex gap-4 items-center">
          <FrameDiagram layout={layout} size={220} />
          <div className="flex flex-col gap-2">
            <Lead>{t("setup.frame.diagramHelp")}</Lead>
            <div className="px-3">
              <FrameLegend />
            </div>
            <button className="btn self-start ms-3" onClick={() => useApp.getState().set({ setupPage: "motors" })}>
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
          className="relative data-[on=true]:bg-primary-soft [&>div]:data-[on=true]:border-l-primary"
        >
          <div className="border-s-2 border-l-transparent">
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
  const arming = armingParam(useApp((s) => s.params));
  return (
    <div>
      <SectionTitle>{t("setup.pages.arming")}</SectionTitle>
      <ParamSelect
        name={arming.name}
        label={t("setup.armingChecks")}
        help={t("setup.armingHelp")}
        options={[
          { v: arming.all, label: t("setup.armingAll") },
          { v: arming.none, label: t("setup.armingNone") },
        ]}
      />
      <ParamNumber name="DISARM_DELAY" label={t("setup.disarmDelay")} help={t("setup.zeroOff")} unit="s" min={0} max={127} />
      <ParamNumber name="ANGLE_MAX" label={t("setup.angleMax")} unit="°" scale={0.01} step={1} min={10} max={80} />
      <ParamNumber name="WPNAV_SPEED" label={t("setup.wpSpeed")} unit="m/s" scale={0.01} step={0.5} min={0.2} max={20} />
      <ParamNumber name="PILOT_SPEED_UP" label={t("setup.climbSpeed")} unit="m/s" scale={0.01} step={0.5} min={0.5} max={5} />
    </div>
  );
}
