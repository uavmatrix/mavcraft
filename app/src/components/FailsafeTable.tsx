// Setup's Failsafe page: a table of "when this happens, at this limit, the
// drone will ...", and the settings around it in cards below. The Safety drawer
// shows the same parameters as folding sections (Failsafe.tsx).
import { Children, isValidElement, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { ArrowRight, BatteryLow, BatteryMedium, BatteryWarning, Compass, Cpu, House, Monitor, MoveVertical, RadioTower, ShieldCheck, Timer, type LucideIcon } from "lucide-react";
import { useApp } from "../lib/store";
import { paramValue, resolveParam } from "../lib/paramNames";
import { Fold } from "./Fold";
import { Bare, ParamNumber, ParamSeg } from "./ParamControls";
import { MetaParam, usePx4MetaLoaded } from "../views/setup/px4/MetaParam";
import { failsafeWord, px4Word } from "../lib/failsafeWords";
import { fenceParts, NoBatteryMonitor, rtlSpeedScale, shortFailsafeTime, useApActions } from "./Failsafe";

/** One line: hidden when the vehicle has none of `needs`. */
interface When {
  id: string;
  icon: LucideIcon;
  /** Parameters this line is about. */
  needs: string[];
  /** The word before the limit ("below", "for"). */
  word?: string;
  limit?: ReactNode;
  then: ReactNode;
  /** Why this line does nothing as it stands. */
  off?: string | false;
}

function Table({ rows }: { rows: When[] }) {
  const { t } = useTranslation();
  const has = useApp((s) => rows.map((r) => r.needs.some((n) => resolveParam(s.params, n, s.t?.firmware))).join());
  const shown = rows.filter((_, i) => has.split(",")[i] === "true");
  if (!shown.length) return null;
  return (
    <div role="table" className="fs-table" data-testid="failsafe-table">
      <div role="row" className="fs-line fs-head">
        <span role="columnheader">{t("failsafeTable.when")}</span>
        <span role="columnheader">{t("failsafeTable.limit")}</span>
        <span role="columnheader">{t("failsafeTable.then")}</span>
      </div>
      <div className="setup-card" role="rowgroup">
        <Bare.Provider value={true}>
          {shown.map(({ id, needs, icon: Icon, word, limit, then, off }) => (
            <div role="row" key={needs[0] ?? id} className="fs-line" data-testid={`failsafe-${id}`}>
              <div role="cell" className="flex items-center gap-3.5 min-w-0">
                <i className="fs-icon">
                  <Icon size={17} />
                </i>
                <span className="min-w-0 leading-snug">
                  <b className="font-semibold">{t(`failsafeTable.${id}`)}</b>
                  {off && <small className="block text-warn text-[12.5px]">{off}</small>}
                </span>
              </div>
              <div role="cell" className="flex items-center gap-2.5 min-w-0">
                {word && <span className="text-muted min-w-11">{t(`failsafeTable.${word}`)}</span>}
                {limit}
              </div>
              <div role="cell" className="flex items-center gap-3 min-w-0 fs-then">
                <ArrowRight size={16} className="text-dim shrink-0 rtl:-scale-x-100" />
                {then}
              </div>
            </div>
          ))}
        </Bare.Provider>
      </div>
    </div>
  );
}

function Same() {
  const { t } = useTranslation();
  return <span className="text-muted text-[13px] leading-snug">{t("failsafeTable.sameAsAbove")}</span>;
}

/** A card of settings under the table; not shown when the vehicle has none of them. */
function Card({ id, title, icon, empty, children }: { id: string; title: string; icon: LucideIcon; empty?: ReactNode; children: ReactNode }) {
  const names = Children.toArray(children).flatMap((c) => (isValidElement<{ name?: string }>(c) && c.props.name ? [c.props.name] : []));
  const any = useApp((s) => names.some((n) => resolveParam(s.params, n, s.t?.firmware)));
  if (!any && !empty) return null;
  return (
    <Fold id={id} title={title} icon={icon}>
      {any ? children : empty}
    </Fold>
  );
}

function Page({ rows, children }: { rows: When[]; children: ReactNode }) {
  const { t } = useTranslation();
  return (
    <div className="fs-page">
      <h4 data-page-title>{t("setup.pages.failsafe")}</h4>
      <p className="setup-lead">{t("failsafeTable.intro")}</p>
      <Table rows={rows} />
      <div className="fs-cards">{children}</div>
    </div>
  );
}

export function ApFailsafeTable() {
  const { t } = useTranslation();
  const fw = useApp((s) => s.t?.firmware);
  const params = useApp((s) => s.params);
  const cls = useApp((s) => s.profile?.kind.class);
  const vtol = useApp((s) => s.profile?.kind.vtol === "yes");
  const { action, own } = useApActions(true);
  const v = (name: string) => paramValue(params, name, fw);
  const tt = (k: string, o: Record<string, string> = {}) => t(`failsafeTable.${k}`, o);
  // Under the line's name when its choice does nothing, or can't be used.
  const none = (name: string) => {
    const word = failsafeWord(cls, name, v(name) ?? -1);
    return word === "nothing" ? tt("nothing") : word === "warn" ? tt("warnOnly") : word === "removed" && tt("removedWarn");
  };
  // ArduSub checks the fence and logs a breach, whatever FENCE_ACTION says (ArduSub/fence.cpp).
  const sub = cls === "sub";
  // Both fences share one action.
  const fenceThen = (first: boolean) => (sub ? <span className="text-muted text-[13px] leading-snug">{tt("do.nothing")}</span> : first ? action("FENCE_ACTION", t("failsafe.fenceAction")) : <Same />);
  // What is left in the battery counts as low too: no voltage is needed then.
  const battery = (volt: string, mah: string, act: string) => !(v(volt) || v(mah)) ? tt("noVolt") : none(act);
  // Plane watches the radio at all only with this on.
  const radioOff = v("THR_FAILSAFE") === 0 && tt("radioOff", { name: tt("watchRadio") });
  // FENCE_TYPE: bit 0 is the ceiling, bit 1 the circle round home.
  const type = v("FENCE_TYPE");
  const fence = (bit: number) => (v("FENCE_ENABLE") === 0 ? tt("fenceOff") : type !== undefined && !(type & bit) ? tt("typeOff") : sub ? tt("subFence") : none("FENCE_ACTION"));

  const rows: When[] = [
    { id: "battLow", icon: BatteryLow, needs: ["BATT_LOW_VOLT"], word: "below", limit: <ParamNumber name="BATT_LOW_VOLT" label={t("failsafe.lowVolt")} unit="V" step={0.1} min={0} />, then: action("BATT_FS_LOW_ACT", t("failsafe.lowAction")), off: battery("BATT_LOW_VOLT", "BATT_LOW_MAH", "BATT_FS_LOW_ACT") },
    { id: "battCrit", icon: BatteryWarning, needs: ["BATT_CRT_VOLT"], word: "below", limit: <ParamNumber name="BATT_CRT_VOLT" label={t("failsafe.critVolt")} unit="V" step={0.1} min={0} />, then: action("BATT_FS_CRT_ACT", t("failsafe.critAction")), off: battery("BATT_CRT_VOLT", "BATT_CRT_MAH", "BATT_FS_CRT_ACT") },
    // Copter: one action, at a throttle level.
    { id: "radioLost", icon: RadioTower, needs: ["FS_THR_ENABLE"], word: v("FS_THR_VALUE") === undefined ? undefined : "throttle", limit: <ParamNumber name="FS_THR_VALUE" label={t("failsafe.rcPwm")} unit="µs" step={5} min={910} max={1100} />, then: action("FS_THR_ENABLE", t("failsafe.rcAction")), off: none("FS_THR_ENABLE") },
    // Plane: first the short failsafe, then the long one.
    { id: "radioLost", icon: RadioTower, needs: ["FS_SHORT_ACTN"], word: "for", limit: shortFailsafeTime(t, (n) => v(n) !== undefined), then: own("FS_SHORT_ACTN", t("failsafe.shortAction")), off: radioOff },
    { id: "radioStill", icon: RadioTower, needs: ["FS_LONG_ACTN"], word: "after", limit: <ParamNumber name="FS_LONG_TIMEOUT" label={t("failsafe.longTimeout")} unit="s" step={0.5} min={1} max={300} />, then: own("FS_LONG_ACTN", t("failsafe.longAction")), off: radioOff },
    { id: "gcsLost", icon: Monitor, needs: ["FS_GCS_ENABLE"], word: v("FS_GCS_TIMEOUT") === undefined ? undefined : "for", limit: <ParamNumber name="FS_GCS_TIMEOUT" label={t("failsafe.gcsTimeout")} unit="s" step={1} min={2} max={120} />, then: action("FS_GCS_ENABLE", t("failsafe.gcsAction")), off: none("FS_GCS_ENABLE") },
    // Plane: only whether it is watched; the long failsafe is what it runs.
    { id: "gcsLost", icon: Monitor, needs: ["FS_GCS_ENABL"], limit: own("FS_GCS_ENABL", t("failsafe.gcsAction")), then: <span className="text-muted text-[13px] leading-snug">{tt("sameAsStill")}</span>, off: none("FS_GCS_ENABL") },
    // Rover: one action and delay for both.
    { id: "anyLost", icon: RadioTower, needs: ["FS_ACTION"], word: "for", limit: <ParamNumber name="FS_TIMEOUT" label={t("failsafe.roverTimeout")} unit="s" step={0.5} min={1} max={100} />, then: own("FS_ACTION", t("failsafe.roverAction")), off: none("FS_ACTION") },
    { id: "ekf", icon: Compass, needs: ["FS_EKF_ACTION"], word: v("FS_EKF_THRESH") === undefined ? undefined : "above", limit: <ParamNumber name="FS_EKF_THRESH" label={t("failsafe.ekfThresh")} step={0.1} min={0} max={1} />, then: action("FS_EKF_ACTION", t("failsafe.ekfAction")), off: none("FS_EKF_ACTION") },
    // Plane: no choice, and only a QuadPlane does anything.
    { id: "ekf", icon: Compass, needs: v("FS_EKF_ACTION") === undefined ? ["FS_EKF_THRESH"] : [], word: "above", limit: <ParamNumber name="FS_EKF_THRESH" label={t("failsafe.ekfThresh")} step={0.1} min={0} max={1} />, then: <span className="text-muted text-[13px] leading-snug">{tt(vtol ? "ekfVtol" : "warnYou")}</span>, off: v("FS_EKF_THRESH") === 0 && tt("noThr") },
    { id: "fenceAlt", icon: MoveVertical, needs: ["FENCE_ALT_MAX"], limit: <ParamNumber name="FENCE_ALT_MAX" label={t("failsafe.fenceAlt")} unit="m" step={10} min={10} />, then: fenceThen(true), off: fence(1) },
    { id: "fenceRadius", icon: ShieldCheck, needs: ["FENCE_RADIUS"], limit: <ParamNumber name="FENCE_RADIUS" label={t("failsafe.fenceRadius")} unit="m" step={50} min={30} />, then: fenceThen(v("FENCE_ALT_MAX") === undefined), off: fence(2) },
  ];
  return (
    <Page rows={rows}>
      <Card id="return" icon={House} title={tt("returnHome")}>
        <ParamNumber name="RTL_ALT" label={t("failsafe.rtlAlt")} help={t("failsafe.rtlAltHelp")} unit="m" scale={0.01} step={5} min={0} max={3000} />
        <ParamNumber name="RTL_SPEED" label={t("failsafe.rtlSpeed")} help={t("failsafe.zeroDefault")} unit="m/s" scale={rtlSpeedScale(cls)} step={rtlSpeedScale(cls) === 1 ? 0.1 : 1} min={0} />
        <ParamNumber name="RTL_LOIT_TIME" label={t("failsafe.rtlLoiter")} unit="s" scale={0.001} step={1} min={0} />
        <ParamNumber name="LAND_SPEED" label={t("failsafe.landSpeed")} unit="m/s" scale={0.01} step={0.1} min={0.3} max={2} />
        <ParamNumber name="RTL_ALTITUDE" label={t("failsafe.rtlAlt")} help={t("failsafe.planeRtlAltHelp")} unit="m" step={10} min={-1} />
        <ParamNumber name="RTL_RADIUS" label={t("failsafe.rtlRadius")} help={t("failsafe.rtlRadiusHelp")} unit="m" step={10} />
      </Card>
      <Card id="battery" icon={BatteryMedium} title={tt("batteryMore")} empty={<NoBatteryMonitor />}>
        <ParamNumber name="BATT_CAPACITY" label={tt("size")} unit="mAh" step={100} min={0} />
        <ParamNumber name="BATT_LOW_MAH" label={t("failsafe.lowMah")} help={tt("lowMahHelp")} unit="mAh" step={100} min={0} />
      </Card>
      <Card id="fence" icon={ShieldCheck} title={tt("fenceMore")}>
        <ParamSeg name="FENCE_ENABLE" label={t("failsafe.fenceEnable")} options={[{ v: 0, label: t("common.off") }, { v: 1, label: t("common.on") }]} />
        {fenceParts(t, (n) => v(n) !== undefined)}
      </Card>
      <Card id="radio" icon={RadioTower} title={tt("radioMore")}>
        {own("THR_FAILSAFE", tt("watchRadio"))}
        <ParamNumber name="THR_FS_VALUE" label={tt("lostBelow")} help={t("failsafe.rcPwmHelp")} unit="µs" step={5} min={925} max={2200} />
      </Card>
    </Page>
  );
}

export function Px4FailsafeTable() {
  const { t } = useTranslation();
  usePx4MetaLoaded();
  const params = useApp((s) => s.params);
  // As in the drawer: nothing about heights for ground vehicles, and only a multicopter or VTOL lands on MPC_LAND_SPEED.
  const ground = useApp((s) => s.profile?.kind.class === "rover" || s.profile?.kind.class === "boat");
  const plane = useApp((s) => s.profile?.kind.class === "plane" && s.profile.kind.vtol !== "yes");
  const v = (name: string) => paramValue(params, name, "px4");
  const tt = (k: string) => t(`failsafeTable.${k}`);
  const say = (name: string) => (n: number) => {
    const word = px4Word(name, n);
    return word && tt(`do.${word}`);
  };
  const none = (name: string, text: string) => v(name) === 0 && tt(text);
  const fence = (max: string) => (v(max) === 0 ? tt("noThr") : none("GF_ACTION", "nothing"));
  const rows: When[] = [
    { id: "battLow", icon: BatteryLow, needs: ["BAT_LOW_THR"], word: "below", limit: <MetaParam name="BAT_LOW_THR" label={t("failsafe.px4LowThr")} scale={100} />, then: <span className="text-[14px]">{tt("warnYou")}</span> },
    { id: "battCrit", icon: BatteryWarning, needs: ["COM_LOW_BAT_ACT"], word: v("BAT_CRIT_THR") === undefined ? undefined : "below", limit: <MetaParam name="BAT_CRIT_THR" label={t("failsafe.px4CritThr")} scale={100} />, then: <MetaParam name="COM_LOW_BAT_ACT" say={say("COM_LOW_BAT_ACT")} label={t("failsafe.lowAction")} />, off: none("COM_LOW_BAT_ACT", "warnOnly") },
    { id: "radioLost", icon: RadioTower, needs: ["NAV_RCL_ACT"], word: v("COM_RC_LOSS_T") === undefined ? undefined : "for", limit: <MetaParam name="COM_RC_LOSS_T" label={t("failsafe.px4RcTimeout")} />, then: <MetaParam name="NAV_RCL_ACT" say={say("NAV_RCL_ACT")} label={t("failsafe.rcAction")} />, off: none("NAV_RCL_ACT", "nothing") },
    { id: "gcsLost", icon: Monitor, needs: ["NAV_DLL_ACT"], word: v("COM_DL_LOSS_T") === undefined ? undefined : "for", limit: <MetaParam name="COM_DL_LOSS_T" label={t("failsafe.gcsTimeout")} />, then: <MetaParam name="NAV_DLL_ACT" say={say("NAV_DLL_ACT")} label={t("failsafe.gcsAction")} />, off: none("NAV_DLL_ACT", "nothing") },
    { id: "offboard", icon: Cpu, needs: ["COM_OBL_RC_ACT"], word: v("COM_OF_LOSS_T") === undefined ? undefined : "for", limit: <MetaParam name="COM_OF_LOSS_T" label={t("failsafe.px4Offboard")} />, then: <MetaParam name="COM_OBL_RC_ACT" label={t("failsafe.px4OffboardAction")} /> },
    ...(ground ? [] : [{ id: "fenceAlt", icon: MoveVertical, needs: ["GF_MAX_VER_DIST"], limit: <MetaParam name="GF_MAX_VER_DIST" label={t("failsafe.fenceAlt")} />, then: <MetaParam name="GF_ACTION" say={say("GF_ACTION")} label={t("failsafe.fenceAction")} />, off: fence("GF_MAX_VER_DIST") }]),
    { id: "fenceRadius", icon: ShieldCheck, needs: ["GF_MAX_HOR_DIST"], limit: <MetaParam name="GF_MAX_HOR_DIST" label={t("failsafe.fenceRadius")} />, then: !ground && v("GF_MAX_VER_DIST") !== undefined ? <Same /> : <MetaParam name="GF_ACTION" say={say("GF_ACTION")} label={t("failsafe.fenceAction")} />, off: fence("GF_MAX_HOR_DIST") },
  ];
  return (
    <Page rows={rows}>
      <Card id="return" icon={House} title={tt("returnHome")}>
        {!ground && <MetaParam name="RTL_RETURN_ALT" label={t("failsafe.rtlAlt")} />}
        {!ground && <MetaParam name="RTL_DESCEND_ALT" label={t("failsafe.rtlDescend")} />}
        {!ground && <MetaParam name="RTL_LAND_DELAY" label={t("failsafe.rtlLoiter")} help={t("failsafe.px4LandDelayHelp")} />}
        <MetaParam name="RTL_TYPE" label={t("failsafe.px4RtlType")} />
        {!ground && !plane && <MetaParam name="MPC_LAND_SPEED" label={t("failsafe.landSpeed")} />}
      </Card>
      <Card id="battery" icon={BatteryMedium} title={tt("batteryMore")}>
        <MetaParam name="BAT_EMERGEN_THR" label={t("failsafe.px4EmergThr")} scale={100} />
      </Card>
      <Card id="radio" icon={RadioTower} title={tt("radioMore")}>
        <MetaParam name="COM_RCL_EXCEPT" label={t("failsafe.px4RcExcept")} />
      </Card>
      <Card id="delay" icon={Timer} title={tt("delayMore")}>
        <MetaParam name="COM_FAIL_ACT_T" label={t("failsafe.px4Delay")} />
      </Card>
    </Page>
  );
}
