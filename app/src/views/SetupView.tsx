// Vehicle setup: frame, flight modes, sensor calibration, radio, motors, ESCs,
// failsafe and arming, for ArduPilot and PX4. The page ids are shared, so the
// palette and drawers open the right page whichever firmware is connected.
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Check } from "lucide-react";
import { useTranslation } from "react-i18next";
import { droneModel } from "../lib/droneModel";
import { useMotorStage } from "../lib/motorStage";
import { SetupStage } from "./setup/SetupStage";
import { FailsafeSettings } from "../components/Failsafe";
import { ParamNumber, ParamSelect, SectionTitle, SetupCards } from "../components/ParamControls";
import { frameLayout, modeSlot, startCalBridge, useCal } from "../lib/calibration";
import { isPhone } from "../lib/platform";
import { useApp, useVehicle } from "../lib/store";
import { openPageMenu } from "../lib/pageWindows";
import { PopOutButton } from "../components/PageMenu";
import { SetupVehicleBar } from "../components/SetupVehicleBar";
import { VehicleParamsGate } from "../components/VehicleParamsLoading";
import { FrameRebootNotice } from "../components/FrameRebootNotice";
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
import { MspModesPage } from "./setup/msp/MspModesPage";
import { MspPortsPage } from "./setup/msp/MspPortsPage";
import { MspReceiverPage } from "./setup/msp/MspReceiverPage";
import { MspTuningPage } from "./setup/msp/MspTuningPage";
import { MspMotorsPage } from "./setup/msp/MspMotorsPage";
import { MspFramePage } from "./setup/msp/MspFramePage";
import { MspServosPage } from "./setup/msp/MspServosPage";
import { MspOsdPage } from "./setup/msp/MspOsdPage";
import { MspAccelPage, MspCompassPage } from "./setup/msp/MspCalibrationPages";
import { OrientationPicker } from "../components/BoardOrientation";
import { AcflyArmingPage, AcflyFramePage, AcflyModesPage } from "./setup/acfly/AcflyPages";
import { Px4AccelPage, Px4CompassPage } from "./setup/px4/SensorPages";
import { px4CalBusy, usePx4Cal } from "../lib/px4";
import { HARDWARE_PAGES, type HardwarePage } from "../lib/hardware";
import { MSP_PAGES, pageUsable, setupPageState, type PageState } from "../lib/setupAvailability";
import { SetupExplainer, SetupOffBanner } from "../components/SetupExplainer";
import { BasicTuningPage, ExtendedTuningPage, TUNING_PAGES, TuningGraphPage } from "./setup/tuning/TuningPages";
import { NotchPage } from "./setup/tuning/NotchPage";
import { InitialTunePage } from "./setup/tuning/InitialTunePage";
import { BatteryPage } from "./setup/hardware/BatteryPage";
import { ServosPage } from "./setup/hardware/ServosPage";
import { AirspeedPage, FlowPage } from "./setup/hardware/SensorPages";
import { RangefinderPage } from "./setup/hardware/RangefinderPage";
import { GimbalPage } from "./setup/hardware/GimbalPage";
import { ParachutePage } from "./setup/hardware/ParachutePage";
import { SubPage } from "./setup/hardware/SubPage";
import { CompassMotPage } from "./setup/hardware/CompassMotPage";
import { TransponderPage } from "./setup/hardware/TransponderPage";
import { RemoteIdPage } from "./setup/hardware/RemoteIdPage";
import { CanPage } from "./setup/hardware/CanPage";
import { OsdPage } from "./setup/hardware/OsdPage";
import { WifiPage } from "./setup/hardware/WifiPage";
import { openWizard, useWizard, WizardFooter, WizardNav, WizardReview } from "./setup/Wizard";
import { useWizardUi, WIZARD_STEPS, type WizardStep } from "../lib/setupWizard";
import { SerialPage } from "./setup/hardware/SerialPage";
import { RtkPage } from "./setup/RtkPage";
import { TrackerPage } from "./setup/TrackerPage";
import { useFollow } from "../lib/follow";
import { useRtk } from "../lib/rtk";
import { HELI_PAGES, heliFrame, heliStatus, type HeliPage } from "../lib/heli";
import { HeliRotorPage, HeliSwashPage, HeliTailPage } from "./setup/heli/HeliPages";
import { FirstHoverPage, LoopRatePage, PlaneFrameNotice, QuicktunePage, RtlPage, VtolPage } from "./setup/plane/PlanePages";
import { PlaneAutotunePage } from "./setup/plane/AutotunePage";
import { SurfacesPage } from "./setup/plane/SurfacesPage";

import { PLANE_PAGES, SETUP_PAGES, VTOL_PAGES, type SetupPage } from "../lib/setupPages";
import { modeChannels, modeParams, switchModes } from "../lib/modeChannel";
import { FOREIGN_PX4_PAGES, foreignPx4 } from "../lib/foreignBoard";
import { ForeignBoardPage } from "../components/ForeignBoardPage";
import { modeLabelOf } from "../lib/modeLabel";
import { isolate } from "../lib/bidi";
export { SETUP_PAGES, type SetupPage };

const isHardware = (p: SetupPage): p is HardwarePage => p === "compassmot" || (HARDWARE_PAGES as readonly string[]).includes(p);
const isTuning = (p: SetupPage) => (TUNING_PAGES as readonly string[]).includes(p);
const isHeli = (p: SetupPage): p is HeliPage => (HELI_PAGES as readonly string[]).includes(p);

/** Pages every vehicle has; the rest are optional hardware or heli pages (always listed, dimmed when the vehicle can't use them).
 *  QuadPlane pages and the plane's RTL altitude are plane-only. RTK corrections and the antenna tracker sit with optional hardware but belong to the ground station, so they always show. */
export const CORE_SETUP_PAGES = SETUP_PAGES.filter((p) => !isHardware(p) && !isHeli(p) && !(VTOL_PAGES as readonly string[]).includes(p) && !(PLANE_PAGES as readonly string[]).includes(p) && p !== "rtk" && p !== "tracker");

const GROUPS: { id: string; pages: SetupPage[] }[] = [
  { id: "vehicle", pages: ["frame", "modes"] },
  { id: "vtol", pages: [...VTOL_PAGES] },
  { id: "heli", pages: [...HELI_PAGES] },
  { id: "sensors", pages: ["accel", "compass", "compassmot"] },
  { id: "radio", pages: ["radio", "joystick"] },
  { id: "motors", pages: ["motors", "esc", "surfaces"] },
  { id: "safety", pages: ["failsafe", "rtl", "arming"] },
  { id: "hardware", pages: ["rtk", "tracker", ...HARDWARE_PAGES] },
  { id: "tuning", pages: [...TUNING_PAGES, "planeAutotune"] },
];

/** How wide a page's content gets. */
function pageWidth(page: SetupPage): number {
  if (page === "osd" || page === "joystick") return 1500;
  if (page === "tuningNotch") return 1280;
  if (page === "tuningExt" || page === "tuningGraph") return 1100;
  if (page === "servos" || page === "surfaces" || page === "serial" || page === "tracker" || page === "tuningInitial") return 860;
  if (page === "failsafe") return 1160;
  return 760;
}
/** Beside the 3D drone a page gets at least this much. */
const SIDE_W = 480;
/** Pages that are about the drone itself, where seeing it helps: the rest keep the whole width for their settings. */
const STAGE_PAGES: readonly SetupPage[] = ["frame", "motors", "esc", "accel", "compass", "compassmot"];
const NAV_W = 212;
/** The least room the 3D drone is worth showing in. */
const STAGE_MIN = 420;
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
  // Every page is listed; ones the vehicle can't use are dimmed and open an explainer.
  const wifiBridge = useApp((s) => !!s.t?.wifi_bridge);
  const ctx = { fw, cls, params, wifiBridge };
  const stateOf = (p: SetupPage) => setupPageState(p, ctx);
  // A link is open and a vehicle answered on it: its parameters are on the way.
  // A listening link with nobody on it (the usual UDP port) is no vehicle yet.
  const linkUp = useApp((s) => s.connected && s.vehicleSeen);
  const connected = !!fw && Object.keys(params).length > 0;
  const states = Object.fromEntries(SETUP_PAGES.map((p) => [p, stateOf(p)])) as Record<SetupPage, PageState>;
  const unusable = (p: SetupPage) => states[p].kind === "unavailable";
  // Groups the vehicle can't use at all (heli pages on a quad) sink to the bottom.
  const groups = connected ? [...GROUPS.filter((g) => !g.pages.every(unusable)), ...GROUPS.filter((g) => g.pages.every(unusable))] : GROUPS;
  const st = states[page];
  // Connected but still loading parameters: the pages say so themselves.
  const explain = !pageUsable(st) && !(st.kind === "noVehicle" && linkUp);
  const px4Cal = usePx4Cal((s) => s.cal);
  const joyOn = useJoy((s) => !!s.status?.enabled);
  const rtkOn = useRtk((s) => !!s.status && s.status.state !== "off");
  const trackerOn = useFollow((s) => s.o.trackers.some((x) => !x.lost));
  useEffect(startCalBridge, []);
  const wiz = useWizard();
  const wizOn = useWizardUi((s) => s.on) && wiz.steps.length > 0 && !only;
  const wizReview = useWizardUi((s) => s.review);
  const wizPage = wizOn && (wiz.steps as string[]).includes(page) ? (page as WizardStep) : null;

  const done = { ...(fw === "px4" ? px4Status(params) : ardupilotStatus(params)), ...heliStatus(fw, params) } as Partial<Record<SetupPage, boolean | undefined>>;
  const px4Busy = px4CalBusy(px4Cal);
  const busy: Partial<Record<SetupPage, boolean>> =
    fw === "px4"
      ? { accel: px4Busy && px4Cal.sensor !== "mag" && px4Cal.sensor !== "esc", compass: px4Busy && px4Cal.sensor === "mag", esc: px4Busy && px4Cal.sensor === "esc", joystick: joyOn, rtk: rtkOn, tracker: trackerOn }
      : { accel: accelBusy, compass: magBusy, compassmot: motBusy, joystick: joyOn, rtk: rtkOn, tracker: trackerOn };

  // The 3D drone stands beside the page when both fit.
  const mavType = useApp((s) => s.t?.mav_type);
  const vtol = useApp((s) => s.profile?.kind.vtol);
  const model = useMemo(() => (connected && !only ? droneModel({ firmware: fw, class: cls, mav_type: mavType, vtol }, params) : null), [connected, only, fw, cls, mavType, vtol, params]);
  const [noStage, setNoStage] = useState(false);
  const row = useRef<HTMLDivElement>(null);
  const [rowW, setRowW] = useState(0);
  useLayoutEffect(() => {
    const el = row.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => setRowW(Math.round(e.contentRect.width)));
    ro.observe(el);
    return () => ro.disconnect();
  }, [linkUp, connected]);
  const canStage = model !== null && !noStage && rowW - NAV_W - SIDE_W >= STAGE_MIN;
  const staged = canStage && !explain && !(wizOn && wizReview) && STAGE_PAGES.includes(page);
  // Loaded with the first page that shows it, then kept (asleep) for the next one.
  const [seen, setSeen] = useState(false);
  if (staged && !seen) setSeen(true);
  // The motor page draws no drone of its own then.
  useLayoutEffect(() => useMotorStage.setState({ beside: staged }), [staged]);
  const nameOf = (p: SetupPage) => t(fw === "px4" ? `setup.px4.pages.${p}` : `setup.pages.${p}`, { defaultValue: t(`setup.pages.${p}`) });

  return (
    <div className="absolute inset-0 flex flex-col bg-bg">
      <SetupVehicleBar />
      <VehicleParamsGate>
      <div ref={row} className="flex-1 min-h-0 flex">
      {only ? null : wizOn ? (
        <WizardNav m={wiz} page={page} />
      ) : (
      <nav data-side-nav className="shrink-0 border-e border-line py-2.5 overflow-y-auto bg-panel/40" style={{ width: NAV_W }}>
        {wiz.steps.length > 0 && (
          <button data-testid="wizard-open" className="mx-3 mb-2 w-[calc(100%-24px)] btn h-7 text-[12px] justify-center" onClick={() => openWizard(wiz)}>
            {t("wizard.open_wizard")}
          </button>
        )}
        {groups.filter((g) => !isPhone || g.pages.some((p) => p === page || states[p].kind !== "unavailable")).map((g) => (
          <div key={g.id} className="mb-2">
            <div className="px-4 pt-2 pb-1 text-[11.5px] text-dim">{t(`setup.groups.${g.id}`)}</div>
            {g.pages.map((p) => {
              const ps = states[p];
              const hint = ps.kind === "unavailable" ? t(`pageInfo.hint.${ps.why}`) : null;
              const on = page === p;
              // A phone's list has the pages this vehicle can use; the palette still finds the others.
              if (isPhone && ps.kind === "unavailable" && !on) return null;
              return (
              <div key={p} className="group relative">
              <button
                data-setup-page={p}
                data-state={ps.kind}
                title={hint ?? undefined}
                onClick={() => set({ setupPage: p })}
                onContextMenu={(e) => openPageMenu(e, `setup:${p}`)}
                className={`w-[calc(100%-16px)] mx-2 flex items-center gap-2 text-start px-2.5 py-[5px] rounded-md text-[13px] transition-colors ${
                  on ? "bg-raised text-fg font-medium" : ps.kind === "ok" ? "text-fg/85 hover:bg-raised/50 hover:text-fg" : "text-muted hover:bg-raised/50 hover:text-fg"
                } ${ps.kind === "unavailable" && !on ? "opacity-50" : ""}`}
              >
                {/* The page name keeps the row; a reason why it's unavailable goes under it, so neither is cut short. */}
                <span className="flex-1 min-w-0 flex flex-col">
                  <span className="truncate">{nameOf(p)}</span>
                  {hint && <span className="truncate text-[10px] leading-tight text-dim">{hint}</span>}
                </span>
                <span className={`min-w-5 h-4 shrink-0 grid place-items-center ${on ? "me-5" : "group-hover:opacity-0 group-focus-within:opacity-0"}`}>
                  {busy[p] ? (
                    <i className="inline-block w-2 h-2 rounded-full bg-primary animate-pulse" />
                  ) : ps.kind === "off" ? (
                    <span className="text-[11px] text-dim font-normal">{t("pageInfo.hint.off")}</span>
                  ) : done[p] === true ? (
                    <Check size={14} className="text-ok" aria-label={t("droneStage.done")} />
                  ) : done[p] === false ? (
                    <i className="inline-block w-2 h-2 rounded-full bg-warn" role="img" aria-label={t("droneStage.notSetUp")} title={t("droneStage.notSetUp")} />
                  ) : null}
                </span>
              </button>
              <PopOutButton pageKey={`setup:${p}`} active={on} />
              </div>
              );
            })}
          </div>
        ))}
      </nav>
      )}
      {canStage && seen && <SetupStage model={model} page={page} states={states} done={done} steps={wiz.steps} hidden={!staged} onFail={() => setNoStage(true)} pageName={nameOf} />}
      {wizOn && wizReview ? (
        <div className="flex-1 overflow-y-auto rail-pad">
          <WizardReview m={wiz} />
        </div>
      ) : explain ? (
        <div className="flex-1 min-w-0 overflow-y-auto">
          <SetupExplainer page={page} state={st as Exclude<PageState, { kind: "ok" } | { kind: "off" }>} />
        </div>
      ) : page === "can" && connected ? (
        // Full width: the bus map, traffic and a side panel of its own.
        <div className="flex-1 min-w-0 relative">
          <CanPage />
        </div>
      ) : (
        <div className={staged ? "shrink-0 flex flex-col border-s border-line" : "flex-1 min-w-0 flex flex-col"} style={staged ? { width: Math.max(SIDE_W, Math.min(640, Math.round((rowW - NAV_W) * 0.4))) } : undefined}>
        <div className="flex-1 overflow-y-auto rail-pad">
        <SetupCards.Provider value={true}>
        <div className="setup-cards py-6 pb-10" style={{ maxWidth: pageWidth(page) }}>
          <FrameRebootNotice />
          {page === "joystick" ? (
            // Works without a vehicle: map and test the device first.
            <JoystickPage />
          ) : page === "rtk" ? (
            // Ground station side: set up the caster or base before connecting.
            <RtkPage />
          ) : page === "tracker" ? (
            // Ground equipment: says how to connect one when none is heard.
            <TrackerPage />
          ) : page === "tuningNotch" ? (
            // Works without a vehicle too: read a log, write when connected.
            <NotchPage />
          ) : (fw === "inav" || fw === "betaflight") && MSP_PAGES.includes(page) ? (
            // MSP boards have no MAVLink parameters: the pages read the board itself.
            <>
              {page === "frame" && <MspFramePage />}
              {page === "modes" && <MspModesPage />}
              {page === "serial" && <MspPortsPage />}
              {page === "radio" && <MspReceiverPage />}
              {page === "tuning" && <MspTuningPage />}
              {page === "motors" && <MspMotorsPage />}
              {page === "servos" && <MspServosPage />}
              {page === "osd" && <MspOsdPage />}
              {page === "accel" && <MspAccelPage />}
              {page === "compass" && <MspCompassPage />}
            </>
          ) : Object.keys(params).length === 0 ? (
            <p className="p-4 text-sm text-dim">{t("params.notLoaded")}</p>
          ) : acfly && page === "frame" ? (
            <AcflyFramePage />
          ) : foreignPx4(fw, params) && FOREIGN_PX4_PAGES.includes(page) ? (
            <ForeignBoardPage page={page} title={t(`setup.px4.pages.${page}`, { defaultValue: t(`setup.pages.${page}`) })} />
          ) : isHeli(page) ? (
            <>
              {page === "heliSwash" && <HeliSwashPage />}
              {page === "heliRotor" && <HeliRotorPage />}
              {page === "heliTail" && <HeliTailPage />}
            </>
          ) : isTuning(page) ? (
            <>
              {page === "tuningInitial" && <InitialTunePage />}
              {page === "tuning" && <BasicTuningPage />}
              {page === "tuningExt" && <ExtendedTuningPage />}
              {page === "tuningGraph" && <TuningGraphPage />}
            </>
          ) : isHardware(page) ? (
            <>
              {st.kind === "off" && page !== "osd" && <SetupOffBanner page={page} />}
              <>
                {page === "serial" && <SerialPage />}
                {page === "battery" && <BatteryPage />}
                {page === "servos" && <ServosPage />}
                {page === "airspeed" && <AirspeedPage />}
                {page === "rangefinder" && <RangefinderPage />}
                {page === "flow" && <FlowPage />}
                {page === "gimbal" && <GimbalPage />}
                {page === "parachute" && <ParachutePage />}
                {page === "sub" && <SubPage />}
                {page === "transponder" && <TransponderPage />}
                {page === "remoteid" && <RemoteIdPage />}
                {page === "compassmot" && <CompassMotPage />}
                {page === "osd" && <OsdPage />}
                {page === "wifi" && <WifiPage />}
              </>
            </>
          ) : fw === "inav" || fw === "betaflight" ? null : fw === "px4" ? (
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
              {page === "rtl" && <RtlPage />}
              {page === "surfaces" && <SurfacesPage />}
              {page === "planeAutotune" && <PlaneAutotunePage />}
              {page === "arming" && <ArmingPage />}
              {page === "vtol" && <VtolPage />}
              {page === "loopRate" && <LoopRatePage />}
              {page === "firstHover" && <FirstHoverPage />}
              {page === "quicktune" && <QuicktunePage />}
            </>
          )}
        </div>
        </SetupCards.Provider>
        </div>
        {wizPage && <WizardFooter m={wiz} page={wizPage} />}
        </div>
      )}
      </div>
      </VehicleParamsGate>
    </div>
  );
}

function FramePage() {
  const { t } = useTranslation();
  const cls = useVehicle((v) => v.class, null);
  const vtol = useApp((s) => s.profile?.kind.vtol);
  const setup = frameSetup(cls, vtol);
  const fw = useVehicle((v) => v.firmware, null);
  // A QuadPlane's frame dropdowns are its lift motors' (Q_FRAME_CLASS), not the plane's.
  const liftMotors = cls === "plane" && setup.cls?.param === "Q_FRAME_CLASS";
  const params = useApp((s) => s.params);
  const lp = frameLayoutParams(setup, params);
  const layout = lp ? frameLayout(lp.fc, lp.ft) : null;
  // 0 only on a board that was never set up; once picked it stays on the board.
  const unset = useApp((s) => (cls === "copter" || cls === "rover" || cls === "boat") && s.params.FRAME_CLASS?.value === 0);
  // Heli firmware flies only heli frames; FRAME_TYPE means nothing to it.
  const heli = useApp((s) => heliFrame(s.t?.firmware, s.params) !== null);
  const staged = useMotorStage((s) => s.beside);
  // Tilt rotors: Q_TILT_TYPE matters once Q_TILT_ENABLE is on (older firmware has no switch: Q_TILT_MASK).
  const tiltOn = useApp((s) => (s.params.Q_TILT_ENABLE?.value ?? s.params.Q_TILT_MASK?.value ?? 0) !== 0);
  if (heli) {
    return (
      <div>
        <SectionTitle>{t("setup.pages.frame")}</SectionTitle>
        <ParamSelect name="FRAME_CLASS" label={t("setup.frameClassLabel")} help={t("setup.rebootNeeded")} options={[6, 11, 13].map((v) => ({ v, label: t(`setup.frameClass.${v}`) }))} />
        <OrientationPicker name="AHRS_ORIENTATION" label={t("setup.boardOrient.board")} live defaultOpen />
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
      {cls === "plane" && fw === "ardupilot" && <PlaneFrameNotice vtol={vtol === "yes"} />}
      {setup.cls && (
        <ParamSelect name={setup.cls.param} label={t(liftMotors ? "plane.frame.liftClass" : "setup.frameClassLabel")} help={setup.cls.live ? undefined : t("setup.rebootNeeded")} options={setup.cls.values.map((v) => ({ v, label: t(`setup.${setup.cls!.labels}.${v}`) }))} />
      )}
      {setup.type && (
        <ParamSelect name={setup.type.param} label={t(liftMotors ? "plane.frame.liftType" : "setup.frameTypeLabel")} help={t("setup.rebootNeeded")} options={setup.type.values.map((v) => ({ v, label: t(`setup.${setup.type!.labels}.${v}`) }))} />
      )}
      {setup.tilt && tiltOn && (
        <ParamSelect name={setup.tilt.param} label={t("setup.tiltTypeLabel")} help={t("setup.rebootNeeded")} options={setup.tilt.values.map((v) => ({ v, label: t(`setup.${setup.tilt!.labels}.${v}`) }))} />
      )}
      <OrientationPicker name="AHRS_ORIENTATION" label={t("setup.boardOrient.board")} live defaultOpen />
      {setup.diagram && <SectionTitle>{t("setup.frame.motorOrder")}</SectionTitle>}
      {!setup.diagram ? null : layout ? (
        <div className="px-3 flex gap-4 items-center">
          {!staged && <FrameDiagram layout={layout} size={220} />}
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
  const params = useApp((s) => s.params);
  const opts = (now: number | undefined) => switchModes(cls, ready ? profile.modes : [], params, now).map((m) => ({ v: m.custom_mode, label: modeLabelOf(m.name) }));
  // The active slot lights up as the mode switch moves; drawn without re-rendering.
  const slots = useRef<(HTMLDivElement | null)[]>([]);
  const pwmEl = useRef<HTMLSpanElement>(null);
  useLiveFrame((tel) => {
    const pwm = tel.rc?.[ch - 1] ?? 0;
    const active = pwm ? modeSlot(pwm) : 0;
    slots.current.forEach((el, i) => {
      if (el) el.dataset.on = String(i + 1 === active);
    });
    if (pwmEl.current) pwmEl.current.textContent = pwm ? isolate(`${pwm} µs`) : "–";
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
      <div className="setup-lead flex gap-4 flex-wrap">
        {ch > 0 && (
          <span>
            {t("setup.modes.switchPwm", { n: ch })} <span ref={pwmEl} className="num text-fg" />
          </span>
        )}
        <span>
          {t("setup.modes.current")} <b className="text-fg">{mode ? modeLabelOf(mode) : "–"}</b>
        </span>
      </div>
      <div className="setup-card">
      <ParamSelect
        name={chParam}
        label={t("setup.modeChannel")}
        options={modeChannels(cls).map((v) => ({ v, label: v ? t("setup.channel", { n: v }) : t("common.off") }))}
      />
      {[1, 2, 3, 4, 5, 6].map((n) => (
        <div
          key={n}
          ref={(el) => {
            slots.current[n - 1] = el;
          }}
          className="border-t border-line data-[on=true]:bg-primary-soft data-[on=true]:shadow-[inset_3px_0_0_var(--color-primary)] rtl:data-[on=true]:shadow-[inset_-3px_0_0_var(--color-primary)]"
        >
          <ParamSelect name={`${prefix}${n}`} label={t("setup.modeSlot", { n, pwm: PWM[n - 1] })} options={opts(params[`${prefix}${n}`]?.value)} />
        </div>
      ))}
      </div>
    </div>
  );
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
      <ParamNumber name="WPNAV_SPEED" label={t("setup.wpSpeed")} unit="m/s" scale={0.01} step={0.5} min={0.1} max={20} />
      <ParamNumber name="PILOT_SPEED_UP" label={t("setup.climbSpeed")} unit="m/s" scale={0.01} step={0.5} min={0.2} max={5} />
    </div>
  );
}
