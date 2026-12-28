// Failsafe and return settings, shared by the Safety drawer and the Setup screen.
import { Children, isValidElement, useContext, useEffect, type ReactNode } from "react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { useApp } from "../lib/store";
import { ParamBit, ParamNumber, ParamSelect, ParamSeg, SetupCards } from "./ParamControls";
import { ApFailsafeTable, Px4FailsafeTable } from "./FailsafeTable";
import { Fold } from "./Fold";
import { paramValue, resolveParam } from "../lib/paramNames";
import { MetaParam, usePx4MetaLoaded } from "../views/setup/px4/MetaParam";
import { AcflyFailsafe } from "../views/setup/acfly/AcflyPages";
import { docFor, loadArduPilotDocs, useParamDocs, valueList } from "../lib/paramDocs";
import { actionOptions } from "../lib/failsafeActions";
import { failsafeChoices } from "../lib/failsafeWords";
import { isolate } from "../lib/bidi";
import { useMonitorParams } from "../lib/batteryParams";

export function FailsafeSettings() {
  const { t } = useTranslation();
  const table = useContext(SetupCards);
  const fw = useApp((s) => s.t?.firmware);
  const acfly = useApp((s) => s.t?.flavor === "acfly");
  const params = useApp((s) => s.params);
  const linked = useApp((s) => s.vehicleSeen);
  const progress = useApp((s) => s.paramProgress);
  const hasParams = Object.keys(params).length > 0;
  if (!linked) return <Note>{t("failsafe.noVehicle")}</Note>;
  // A refresh keeps the old values, so only replace the page while there are none.
  if (!hasParams) {
    return <Note>{progress ? t("failsafe.loadingParams", { received: progress.received, total: progress.total || "?" }) : t("failsafe.waitingParams")}</Note>;
  }
  if (fw === "px4" && acfly) return <AcflyFailsafe />;
  // Some autopilots say they are PX4 (or ArduPilot) in their heartbeat but use
  // their own parameter names. Every section would hide itself then, leaving
  // an empty page: list the vehicle's own safety-looking parameters instead.
  const known = fw === "px4" ? PX4_NAMES : AP_NAMES;
  if (!known.some((n) => resolveParam(params, n, fw))) return <OtherFailsafe />;
  if (table) return fw === "px4" ? <Px4FailsafeTable /> : <ApFailsafeTable />;
  return fw === "px4" ? <Px4Failsafe /> : <ApFailsafe />;
}

/** ArduPilot's failsafe action pickers, with the choices this vehicle's own documentation lists. `words`: named by what the drone will do. */
export function useApActions(words = false) {
  const { t } = useTranslation();
  const fw = useApp((s) => s.t?.firmware);
  const params = useApp((s) => s.params);
  const sysid = useApp((s) => s.t?.sysid);
  const cls = useApp((s) => s.profile?.kind.class);
  const docs = useParamDocs((s) => s.params);
  useEffect(() => {
    if (sysid) void loadArduPilotDocs(`${sysid}:ardupilot`);
  }, [sysid]);
  const inWords = (name: string, o: { v: number; label: string }[]) => (words ? failsafeChoices(cls, name, o, paramValue(params, name, fw), (w) => t(`failsafeTable.do.${w}`)) : o);
  const copter = (key: string, values: number[]) => values.map((v) => ({ v, label: t(`${key}.${v}`) }));
  const opts = {
    BATT_FS_LOW_ACT: actionOptions(docs, cls, "BATT_FS_LOW_ACT", copter("failsafe.battAction", [0, 1, 2, 3, 4, 5])),
    BATT_FS_CRT_ACT: actionOptions(docs, cls, "BATT_FS_CRT_ACT", copter("failsafe.battAction", [0, 1, 2, 3, 4, 5])),
    FS_THR_ENABLE: actionOptions(docs, cls, "FS_THR_ENABLE", copter("failsafe.rcActions", [0, 1, 2, 3, 4, 5, 6, 7])),
    FS_GCS_ENABLE: actionOptions(docs, cls, "FS_GCS_ENABLE", copter("failsafe.gcsActions", [0, 1, 2, 3, 4, 5, 6, 7])),
    FS_EKF_ACTION: actionOptions(docs, cls, "FS_EKF_ACTION", copter("failsafe.ekfActions", [1, 2, 3])),
    FENCE_ACTION: actionOptions(docs, cls, "FENCE_ACTION", copter("failsafe.fenceActions", [0, 1, 2, 3, 4, 5])),
  };
  // Collapsed-section summaries: the action each failsafe takes.
  const act = (name: keyof typeof opts) => {
    const v = paramValue(params, name, fw);
    if (v === undefined) return undefined;
    return opts[name]?.find((o) => o.v === v)?.label ?? String(v);
  };
  // A plain function, not a component: a component made here would remount every render.
  const action = (name: keyof typeof opts, label: string, seg?: boolean) => {
    const o = opts[name] ?? (words ? inWords(name, []) : null);
    if (!o?.length) return <ParamNumber name={name} label={label} step={1} />;
    return seg ? <ParamSeg name={name} label={label} options={o} /> : <ParamSelect name={name} label={label} options={opts[name] ? inWords(name, o) : o} />;
  };
  // Plane's and Rover's own failsafe parameters: choices only from this vehicle's docs (a number until they load).
  const own = (name: string, label: string, help?: string) => {
    const o = inWords(name, valueList(docFor(docs, name)));
    return o.length ? <ParamSelect name={name} label={label} options={o} /> : <ParamNumber name={name} label={label} help={help} step={1} />;
  };
  const ownAct = (name: string) => {
    const v = paramValue(params, name, fw);
    if (v === undefined) return undefined;
    return valueList(docFor(docs, name)).find((o) => o.v === v)?.label ?? String(v);
  };
  return { act, action, own, ownAct };
}

/** What the geofence keeps to (FENCE_TYPE). A plane starts with the drawn zones only, a rover without the ceiling. */
export function fenceParts(t: TFunction, has: (name: string) => boolean) {
  return [
    has("FENCE_ALT_MAX") && <ParamBit key="alt" name="FENCE_TYPE" bit={0} label={t("failsafe.fenceAlt")} />,
    has("FENCE_RADIUS") && <ParamBit key="radius" name="FENCE_TYPE" bit={1} label={t("failsafe.fenceRadius")} />,
    <ParamBit key="zones" name="FENCE_TYPE" bit={2} label={`${t("geofence.keepIn")} / ${t("geofence.keepOut")}`} />,
  ];
}

function ApFailsafe() {
  const { t } = useTranslation();
  const fw = useApp((s) => s.t?.firmware);
  const params = useApp((s) => s.params);
  const cls = useApp((s) => s.profile?.kind.class);
  const { act, action, own, ownAct } = useApActions();
  const planeRtl = paramValue(params, "RTL_ALTITUDE", fw);
  const rtlAlt = paramValue(params, "RTL_ALT", fw);
  const fence = paramValue(params, "FENCE_ENABLE", fw);
  return (
    <div>
      <Section id="battery" defaultOpen title={t("failsafe.battery")} summary={act("BATT_FS_LOW_ACT")} empty={<NoBatteryMonitor />}>
        <ParamNumber name="BATT_LOW_VOLT" label={t("failsafe.lowVolt")} unit="V" step={0.1} min={0} />
        {action("BATT_FS_LOW_ACT", t("failsafe.lowAction"))}
        <ParamNumber name="BATT_CRT_VOLT" label={t("failsafe.critVolt")} unit="V" step={0.1} min={0} />
        {action("BATT_FS_CRT_ACT", t("failsafe.critAction"))}
        <ParamNumber name="BATT_LOW_MAH" label={t("failsafe.lowMah")} help={t("failsafe.zeroOff")} unit="mAh" step={100} min={0} />
        <ParamNumber name="BATT_CAPACITY" label={t("failsafe.capacity")} unit="mAh" step={100} min={0} />
      </Section>

      <Section id="radio" title={t("failsafe.radio")} summary={act("FS_THR_ENABLE") ?? ownAct("THR_FAILSAFE")}>
        {action("FS_THR_ENABLE", t("failsafe.rcAction"))}
        <ParamNumber name="FS_THR_VALUE" label={t("failsafe.rcPwm")} help={t("failsafe.rcPwmHelp")} unit="µs" step={5} min={910} max={1100} />
        {/* Plane: radio loss runs a short, then a long failsafe (GCS loss only the long one). */}
        {own("THR_FAILSAFE", t("failsafe.rcAction"))}
        <ParamNumber name="THR_FS_VALUE" label={t("failsafe.rcPwm")} help={t("failsafe.rcPwmHelp")} unit="µs" step={5} min={925} max={2200} />
        {own("FS_SHORT_ACTN", t("failsafe.shortAction"))}
        {shortFailsafeTime(t, (n) => paramValue(params, n, fw) !== undefined)}
        {own("FS_LONG_ACTN", t("failsafe.longAction"))}
        <ParamNumber name="FS_LONG_TIMEOUT" label={t("failsafe.longTimeout")} unit="s" step={0.5} min={1} max={300} />
        {/* Rover: one action and delay for radio and GCS loss. */}
        {own("FS_ACTION", t("failsafe.roverAction"), t("failsafe.roverActionHelp"))}
        <ParamNumber name="FS_TIMEOUT" label={t("failsafe.roverTimeout")} unit="s" step={0.5} min={1} max={100} />
      </Section>

      <Section id="gcs" title={t("failsafe.gcs")} summary={act("FS_GCS_ENABLE") ?? ownAct("FS_GCS_ENABL")}>
        {action("FS_GCS_ENABLE", t("failsafe.gcsAction"))}
        <ParamNumber name="FS_GCS_TIMEOUT" label={t("failsafe.gcsTimeout")} unit="s" step={1} min={2} max={120} />
        {/* Plane: GCS loss runs the long failsafe above, after its delay. */}
        {own("FS_GCS_ENABL", t("failsafe.gcsAction"), t("failsafe.planeGcsHelp"))}
      </Section>

      <Section id="ekf" title={t("failsafe.ekf")} summary={act("FS_EKF_ACTION")}>
        {action("FS_EKF_ACTION", t("failsafe.ekfAction"), true)}
        <ParamNumber name="FS_EKF_THRESH" label={t("failsafe.ekfThresh")} step={0.1} min={0} max={1} />
      </Section>

      <Section id="return" title={t("failsafe.return")} summary={rtlAlt !== undefined ? isolate(`${Math.round(rtlAlt / 100)} m`) : planeRtl !== undefined && planeRtl >= 0 ? isolate(`${Math.round(planeRtl)} m`) : undefined}>
        <ParamNumber name="RTL_ALT" label={t("failsafe.rtlAlt")} help={t("failsafe.rtlAltHelp")} unit="m" scale={0.01} step={5} min={0} max={3000} />
        {/* Copter's RTL_SPEED is in cm/s, Rover's (and boat's) in m/s. */}
        <ParamNumber name="RTL_SPEED" label={t("failsafe.rtlSpeed")} help={t("failsafe.zeroDefault")} unit="m/s" scale={rtlSpeedScale(cls)} step={rtlSpeedScale(cls) === 1 ? 0.1 : 1} min={0} />
        <ParamNumber name="RTL_LOIT_TIME" label={t("failsafe.rtlLoiter")} unit="s" scale={0.001} step={1} min={0} />
        <ParamNumber name="LAND_SPEED" label={t("failsafe.landSpeed")} unit="m/s" scale={0.01} step={0.1} min={0.3} max={2} />
        {/* Plane: in metres already; -1 keeps the altitude it has. */}
        <ParamNumber name="RTL_ALTITUDE" label={t("failsafe.rtlAlt")} help={t("failsafe.planeRtlAltHelp")} unit="m" step={10} min={-1} />
        <ParamNumber name="RTL_RADIUS" label={t("failsafe.rtlRadius")} help={t("failsafe.rtlRadiusHelp")} unit="m" step={10} />
      </Section>

      <Section id="fence" title={t("failsafe.fence")} summary={fence === undefined ? undefined : t(fence ? "common.on" : "common.off")}>
        <ParamSeg name="FENCE_ENABLE" label={t("failsafe.fenceEnable")} options={[{ v: 0, label: t("common.off") }, { v: 1, label: t("common.on") }]} />
        <ParamNumber name="FENCE_ALT_MAX" label={t("failsafe.fenceAlt")} unit="m" step={10} min={10} />
        <ParamNumber name="FENCE_RADIUS" label={t("failsafe.fenceRadius")} unit="m" step={50} min={30} />
        {/* ArduSub never acts on it. */}
        {cls === "sub" ? <p className="text-[11px] text-muted leading-relaxed py-1">{t("failsafeTable.subFence")}</p> : action("FENCE_ACTION", t("failsafe.fenceAction"))}
        {fenceParts(t, (n) => paramValue(params, n, fw) !== undefined)}
      </Section>
    </div>
  );
}

function Px4Failsafe() {
  const { t } = useTranslation();
  usePx4MetaLoaded();
  // A rover or boat returns along the ground: no return or descent height, no landing.
  const ground = useApp((s) => s.profile?.kind.class === "rover" || s.profile?.kind.class === "boat");
  // Only a multicopter or VTOL lands on MPC_LAND_SPEED; a plane lands by FW_*.
  const plane = useApp((s) => s.profile?.kind.class === "plane" && s.profile.kind.vtol !== "yes");
  // Action lists come from the vehicle's own metadata (read over MAVFTP), so
  // they match its PX4 version; the bundled copy only when it serves none.
  return (
    <div>
      <Section id="battery" defaultOpen title={t("failsafe.battery")}>
        <MetaParam name="COM_LOW_BAT_ACT" label={t("failsafe.lowAction")} />
        <MetaParam name="BAT_LOW_THR" label={t("failsafe.px4LowThr")} scale={100} />
        <MetaParam name="BAT_CRIT_THR" label={t("failsafe.px4CritThr")} scale={100} />
        <MetaParam name="BAT_EMERGEN_THR" label={t("failsafe.px4EmergThr")} scale={100} />
      </Section>

      <Section id="radio" title={t("failsafe.radio")}>
        <MetaParam name="NAV_RCL_ACT" label={t("failsafe.rcAction")} />
        <MetaParam name="COM_RC_LOSS_T" label={t("failsafe.px4RcTimeout")} />
        <MetaParam name="COM_RCL_EXCEPT" label={t("failsafe.px4RcExcept")} />
      </Section>

      <Section id="gcs" title={t("failsafe.gcs")}>
        <MetaParam name="NAV_DLL_ACT" label={t("failsafe.gcsAction")} />
        <MetaParam name="COM_DL_LOSS_T" label={t("failsafe.gcsTimeout")} />
      </Section>

      <Section id="px4Offboard" title={t("failsafe.px4Offboard")}>
        <MetaParam name="COM_OBL_RC_ACT" label={t("failsafe.px4OffboardAction")} />
        <MetaParam name="COM_FAIL_ACT_T" label={t("failsafe.px4Delay")} />
      </Section>

      <Section id="return" title={t("failsafe.return")}>
        {!ground && <MetaParam name="RTL_RETURN_ALT" label={t("failsafe.rtlAlt")} />}
        {!ground && <MetaParam name="RTL_DESCEND_ALT" label={t("failsafe.rtlDescend")} />}
        {!ground && <MetaParam name="RTL_LAND_DELAY" label={t("failsafe.rtlLoiter")} help={t("failsafe.px4LandDelayHelp")} />}
        <MetaParam name="RTL_TYPE" label={t("failsafe.px4RtlType")} />
        {!ground && !plane && <MetaParam name="MPC_LAND_SPEED" label={t("failsafe.landSpeed")} />}
      </Section>

      <Section id="fence" title={t("failsafe.fence")}>
        <MetaParam name="GF_ACTION" label={t("failsafe.fenceAction")} />
        <MetaParam name="GF_MAX_HOR_DIST" label={t("failsafe.fenceRadius")} help={t("failsafe.zeroOff")} />
        {!ground && <MetaParam name="GF_MAX_VER_DIST" label={t("failsafe.fenceAlt")} help={t("failsafe.zeroOff")} />}
      </Section>
    </div>
  );
}

/**
 * A section with a title over its parameter controls. Controls hide themselves when the
 * vehicle lacks their parameter, so the section hides too when none of them exist,
 * or shows `empty` instead (e.g. why the battery settings are missing).
 */
function Section({ id, title, empty, defaultOpen, summary, children }: { id: string; title: ReactNode; empty?: ReactNode; defaultOpen?: boolean; summary?: ReactNode; children: ReactNode }) {
  const names = Children.toArray(children).flatMap((c) => (isValidElement<{ name?: string }>(c) && c.props.name ? [c.props.name] : []));
  const any = useApp((s) => names.some((n) => resolveParam(s.params, n, s.t?.firmware)));
  if (!any && !empty) return null;
  return (
    <Fold id={id} title={title} summary={summary} defaultOpen={defaultOpen}>
      {any ? children : empty}
    </Fold>
  );
}

/**
 * How long a plane's radio is gone before the short failsafe runs. ArduPlane 4.7 dropped
 * FS_SHORT_TIMEOUT; there the time without radio frames, RC_FS_TIMEOUT, is what starts it.
 */
export function shortFailsafeTime(t: TFunction, has: (name: string) => boolean) {
  return has("FS_SHORT_TIMEOUT") ? (
    <ParamNumber name="FS_SHORT_TIMEOUT" label={t("failsafe.shortTimeout")} unit="s" step={0.5} min={1} max={100} />
  ) : has("FS_SHORT_ACTN") ? (
    <ParamNumber name="RC_FS_TIMEOUT" label={t("failsafe.shortTimeout")} unit="s" step={0.1} min={0.1} max={10} />
  ) : null;
}

/** ArduPilot only shows the BATT_* thresholds once a battery monitor is set (BATT_MONITOR). */
export function NoBatteryMonitor() {
  const { t } = useTranslation();
  const off = useApp((s) => s.params.BATT_MONITOR?.value === 0);
  useMonitorParams("BATT");
  return <p className="px-3 pb-2 text-xs text-dim leading-relaxed">{t(off ? "failsafe.noBattMonitor" : "failsafe.noBattParams")}</p>;
}

/** RTL_SPEED to m/s: Copter keeps it in cm/s, Rover (boats too) in m/s. */
export const rtlSpeedScale = (cls: string | undefined) => (cls === "rover" || cls === "boat" ? 1 : 0.01);

// Every name the sections above read, to tell whether the vehicle uses them at all.
const AP_NAMES = ["THR_FAILSAFE", "FS_SHORT_ACTN", "FS_LONG_ACTN", "FS_GCS_ENABL", "RTL_ALTITUDE", "FS_ACTION", "BATT_LOW_VOLT", "BATT_FS_LOW_ACT", "BATT_CRT_VOLT", "BATT_FS_CRT_ACT", "BATT_LOW_MAH", "BATT_CAPACITY", "BATT_MONITOR", "FS_THR_ENABLE", "FS_THR_VALUE", "FS_GCS_ENABLE", "FS_GCS_TIMEOUT", "FS_EKF_ACTION", "FS_EKF_THRESH", "RTL_ALT", "RTL_SPEED", "RTL_LOIT_TIME", "LAND_SPEED", "FENCE_ENABLE", "FENCE_ALT_MAX", "FENCE_RADIUS", "FENCE_ACTION"];
const PX4_NAMES = ["COM_LOW_BAT_ACT", "BAT_LOW_THR", "BAT_CRIT_THR", "BAT_EMERGEN_THR", "NAV_RCL_ACT", "COM_RC_LOSS_T", "COM_RCL_EXCEPT", "NAV_DLL_ACT", "COM_DL_LOSS_T", "COM_OBL_RC_ACT", "COM_FAIL_ACT_T", "RTL_RETURN_ALT", "RTL_DESCEND_ALT", "RTL_LAND_DELAY", "RTL_TYPE", "MPC_LAND_SPEED", "GF_ACTION", "GF_MAX_HOR_DIST", "GF_MAX_VER_DIST"];

/** Name parts that usually mean failsafe, return, battery, fence or arming on any autopilot. */
const SAFETY_WORD = /(^|_)(FS|FAILSAFE|FAIL|RTL|RTH|RETURN|HOME|BAT|BATT|BATTERY|VOLT|FENCE|GF|GEO|ARM|ARMING|DISARM|LAND|RCL|DLL|LOSS|LOST|PROTECT|SAFE|SAFETY)(_|\d|$)/i;

/** Pick the vehicle's own parameters that look safety related (for autopilots with their own names). */
export function safetyLikeParams(names: string[]): string[] {
  return names.filter((n) => SAFETY_WORD.test(n)).sort();
}

/** The safety page for an autopilot whose parameter names MavCraft doesn't know. */
function OtherFailsafe() {
  const { t } = useTranslation();
  const params = useApp((s) => s.params);
  const list = safetyLikeParams(Object.keys(params));
  return (
    <div>
      <Note>{t(list.length ? "failsafe.otherAutopilot" : "failsafe.otherAutopilotNone")}</Note>
      {list.length > 0 && (
        <Fold id="other" defaultOpen title={t("failsafe.otherParams")} summary={String(list.length)}>
          {list.map((n) => (
            // MAV_PARAM_TYPE_REAL32 (9) is a float; the rest are whole numbers.
            <ParamNumber key={n} name={n} label={n} step={params[n]?.ptype === 9 ? 0.1 : 1} />
          ))}
        </Fold>
      )}
    </div>
  );
}

function Note({ children }: { children: ReactNode }) {
  return <p className="px-3 py-3 text-xs text-dim leading-relaxed">{children}</p>;
}
