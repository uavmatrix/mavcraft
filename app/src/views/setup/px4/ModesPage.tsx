// PX4 flight modes (the six-slot mode switch and the dedicated switches) and
// the arming, takeoff and speed settings.
import { useRef } from "react";
import { useTranslation } from "react-i18next";
import { useApp, useVehicle } from "../../../lib/store";
import { px4ModeSlot, px4SlotModes, usePx4Meta } from "../../../lib/px4";
import { ParamSelect, SectionTitle } from "../../../components/ParamControls";
import { Lead, useLiveFrame } from "../common";
import { MetaParam, useChannelOptions, usePx4MetaLoaded } from "./MetaParam";
import { isolate } from "../../../lib/bidi";

export function Px4ModesPage() {
  const { t } = useTranslation();
  usePx4MetaLoaded();
  const params = useApp((s) => s.params);
  const ch = params.RC_MAP_FLTMODE?.value ?? 0;
  const mode = useVehicle((v) => v.mode, "");
  const channels = useChannelOptions();
  // Landing gear only on aircraft, the transition switch only on VTOLs.
  const ground = useApp((s) => s.profile?.kind.class === "rover" || s.profile?.kind.class === "boat");
  const vtol = useApp((s) => s.profile?.kind.vtol === "yes");
  // The modes this vehicle's firmware has (its own metadata when it served it).
  const slotValues = usePx4Meta((s) => s.params?.COM_FLTMODE1?.v);
  const opts = px4SlotModes(slotValues).map((m) => ({
    v: m.v,
    label: m.mode ? t(`mode.${m.mode}`, { defaultValue: m.label ?? m.mode }) : m.v === -1 ? t("setup.px4.unassigned") : (m.label ?? String(m.v)),
  }));
  const min = params[`RC${ch}_MIN`]?.value ?? 1000;
  const max = params[`RC${ch}_MAX`]?.value ?? 2000;
  const rev = (params[`RC${ch}_REV`]?.value ?? 1) < 0;

  const slots = useRef<(HTMLDivElement | null)[]>([]);
  const pwmEl = useRef<HTMLSpanElement>(null);
  useLiveFrame((tel) => {
    const pwm = ch ? tel.rc?.[ch - 1] ?? 0 : 0;
    const active = pwm ? px4ModeSlot(pwm, min, max, rev) : 0;
    slots.current.forEach((el, i) => {
      if (el) el.dataset.on = String(i + 1 === active);
    });
    if (pwmEl.current) pwmEl.current.textContent = pwm ? isolate(`${pwm} µs`) : "–";
  });

  return (
    <div>
      <SectionTitle>{t("setup.modeSwitch")}</SectionTitle>
      <div className="px-3 pb-1 flex gap-3 text-[11px] text-dim">
        <span>
          {ch ? t("setup.modes.switchPwm", { n: ch }) : t("setup.px4.modes.noSwitch")} <span ref={pwmEl} className="num text-fg" />
        </span>
        <span>
          {t("setup.modes.current")} <b className="text-fg">{mode ? t(`mode.${mode}`, { defaultValue: mode }) : "–"}</b>
        </span>
      </div>
      <ParamSelect name="RC_MAP_FLTMODE" label={t("setup.modeChannel")} options={channels} />
      {ch > 0 &&
        [1, 2, 3, 4, 5, 6].map((n) => (
          <div
            key={n}
            ref={(el) => {
              slots.current[n - 1] = el;
            }}
            className="relative data-[on=true]:bg-primary-soft [&>div]:data-[on=true]:border-l-primary"
          >
            <div className="border-s-2 border-l-transparent">
              <ParamSelect name={`COM_FLTMODE${n}`} label={t("setup.px4.modes.slot", { n })} options={opts} />
            </div>
          </div>
        ))}

      <SectionTitle>{t("setup.px4.modes.switches")}</SectionTitle>
      <Lead>{t("setup.px4.modes.switchesLead")}</Lead>
      <ParamSelect name="RC_MAP_ARM_SW" label={t("setup.px4.modes.arm")} options={channels} />
      <ParamSelect name="RC_MAP_KILL_SW" label={t("setup.px4.modes.kill")} options={channels} />
      <ParamSelect name="RC_MAP_RETURN_SW" label={t("setup.px4.modes.return")} options={channels} />
      <ParamSelect name="RC_MAP_LOITER_SW" label={t("setup.px4.modes.hold")} options={channels} />
      <ParamSelect name="RC_MAP_OFFB_SW" label={t("setup.px4.modes.offboard")} options={channels} />
      {!ground && <ParamSelect name="RC_MAP_GEAR_SW" label={t("setup.px4.modes.gear")} options={channels} />}
      {vtol && <ParamSelect name="RC_MAP_TRANS_SW" label={t("setup.px4.modes.transition")} options={channels} />}
    </div>
  );
}

export function Px4ArmingPage() {
  const { t } = useTranslation();
  usePx4MetaLoaded();
  const plane = useApp((s) => s.profile?.kind.class === "plane" && s.profile.kind.vtol !== "yes");
  // A rover or boat never takes off or lands; its speeds are not MPC_*.
  const ground = useApp((s) => s.profile?.kind.class === "rover" || s.profile?.kind.class === "boat");
  return (
    <div>
      <SectionTitle>{t("setup.pages.arming")}</SectionTitle>
      <MetaParam name="COM_DISARM_LAND" label={t("setup.px4.arm.disarmLand")} help={t("setup.px4.arm.negOff")} />
      <MetaParam name="COM_DISARM_PRFLT" label={t("setup.px4.arm.disarmPreflight")} help={t("setup.px4.arm.negOff")} />
      <MetaParam name="COM_ARM_WO_GPS" label={t("setup.px4.arm.withoutGps")} />
      <MetaParam name="COM_PREARM_MODE" label={t("setup.px4.arm.prearm")} />
      <MetaParam name="CBRK_IO_SAFETY" label={t("setup.px4.arm.safetySwitch")} help={t("setup.px4.arm.safetyHelp")} />

      {!ground && (
        <>
          <SectionTitle>{t("setup.px4.arm.flight")}</SectionTitle>
          <MetaParam name="MIS_TAKEOFF_ALT" label={t("setup.px4.arm.takeoffAlt")} />
          {/* A fixed-wing flies by FW_*; MPC_* (multicopter position control)
              are in its build too but do nothing on a plane. */}
          {plane ? (
            <>
              <MetaParam name="FW_AIRSPD_TRIM" label={t("setup.wpSpeed")} />
              <MetaParam name="FW_AIRSPD_MAX" label={t("setup.px4.arm.maxSpeed")} />
              <MetaParam name="FW_T_CLMB_MAX" label={t("setup.climbSpeed")} />
              <MetaParam name="FW_T_SINK_MAX" label={t("setup.px4.arm.descentSpeed")} />
              <MetaParam name="FW_R_LIM" label={t("setup.angleMax")} />
            </>
          ) : (
            <>
              <MetaParam name="MPC_XY_CRUISE" label={t("setup.wpSpeed")} />
              <MetaParam name="MPC_XY_VEL_MAX" label={t("setup.px4.arm.maxSpeed")} />
              <MetaParam name="MPC_Z_VEL_MAX_UP" label={t("setup.climbSpeed")} />
              <MetaParam name="MPC_Z_VEL_MAX_DN" label={t("setup.px4.arm.descentSpeed")} />
              <MetaParam name="MPC_TILTMAX_AIR" label={t("setup.angleMax")} />
              <MetaParam name="MPC_LAND_SPEED" label={t("failsafe.landSpeed")} />
            </>
          )}
        </>
      )}
    </div>
  );
}
