// Failsafe and return settings, shared by the Safety drawer and the Setup screen.
import { useTranslation } from "react-i18next";
import { useApp } from "../lib/store";
import { ParamNumber, ParamSelect, ParamSeg, SectionTitle } from "./ParamControls";
import { MetaParam, usePx4MetaLoaded } from "../views/setup/px4/MetaParam";

export function FailsafeSettings() {
  const { t } = useTranslation();
  const fw = useApp((s) => s.t?.firmware);
  const hasParams = useApp((s) => Object.keys(s.params).length > 0);
  if (!hasParams) return <p className="px-3 py-4 text-sm text-dim">{t("params.notLoaded")}</p>;
  if (fw === "px4") return <Px4Failsafe />;

  const battAction = [0, 1, 2, 3, 4, 5].map((v) => ({ v, label: t(`failsafe.battAction.${v}`) }));
  return (
    <div>
      <SectionTitle>{t("failsafe.battery")}</SectionTitle>
      <ParamNumber name="BATT_LOW_VOLT" label={t("failsafe.lowVolt")} unit="V" step={0.1} min={0} />
      <ParamSelect name="BATT_FS_LOW_ACT" label={t("failsafe.lowAction")} options={battAction} />
      <ParamNumber name="BATT_CRT_VOLT" label={t("failsafe.critVolt")} unit="V" step={0.1} min={0} />
      <ParamSelect name="BATT_FS_CRT_ACT" label={t("failsafe.critAction")} options={battAction} />
      <ParamNumber name="BATT_LOW_MAH" label={t("failsafe.lowMah")} help={t("failsafe.zeroOff")} unit="mAh" step={100} min={0} />
      <ParamNumber name="BATT_CAPACITY" label={t("failsafe.capacity")} unit="mAh" step={100} min={0} />

      <SectionTitle>{t("failsafe.radio")}</SectionTitle>
      <ParamSelect
        name="FS_THR_ENABLE"
        label={t("failsafe.rcAction")}
        options={[0, 1, 2, 3, 4, 5, 6, 7].map((v) => ({ v, label: t(`failsafe.rcActions.${v}`) }))}
      />
      <ParamNumber name="FS_THR_VALUE" label={t("failsafe.rcPwm")} help={t("failsafe.rcPwmHelp")} unit="µs" step={5} min={910} max={1100} />

      <SectionTitle>{t("failsafe.gcs")}</SectionTitle>
      <ParamSelect
        name="FS_GCS_ENABLE"
        label={t("failsafe.gcsAction")}
        options={[0, 1, 2, 3, 4, 5, 6, 7].map((v) => ({ v, label: t(`failsafe.gcsActions.${v}`) }))}
      />
      <ParamNumber name="FS_GCS_TIMEOUT" label={t("failsafe.gcsTimeout")} unit="s" step={1} min={2} max={120} />

      <SectionTitle>{t("failsafe.ekf")}</SectionTitle>
      <ParamSeg
        name="FS_EKF_ACTION"
        label={t("failsafe.ekfAction")}
        options={[1, 2, 3].map((v) => ({ v, label: t(`failsafe.ekfActions.${v}`) }))}
      />
      <ParamNumber name="FS_EKF_THRESH" label={t("failsafe.ekfThresh")} step={0.1} min={0} max={1} />

      <SectionTitle>{t("failsafe.return")}</SectionTitle>
      <ParamNumber name="RTL_ALT" label={t("failsafe.rtlAlt")} help={t("failsafe.rtlAltHelp")} unit="m" scale={0.01} step={5} min={0} max={300} />
      <ParamNumber name="RTL_SPEED" label={t("failsafe.rtlSpeed")} help={t("failsafe.zeroDefault")} unit="m/s" scale={0.01} step={1} min={0} />
      <ParamNumber name="RTL_LOIT_TIME" label={t("failsafe.rtlLoiter")} unit="s" scale={0.001} step={1} min={0} />
      <ParamNumber name="LAND_SPEED" label={t("failsafe.landSpeed")} unit="m/s" scale={0.01} step={0.1} min={0.3} max={2} />

      <SectionTitle>{t("failsafe.fence")}</SectionTitle>
      <ParamSeg name="FENCE_ENABLE" label={t("failsafe.fenceEnable")} options={[{ v: 0, label: t("common.off") }, { v: 1, label: t("common.on") }]} />
      <ParamNumber name="FENCE_ALT_MAX" label={t("failsafe.fenceAlt")} unit="m" step={10} min={10} />
      <ParamNumber name="FENCE_RADIUS" label={t("failsafe.fenceRadius")} unit="m" step={50} min={30} />
      <ParamSelect
        name="FENCE_ACTION"
        label={t("failsafe.fenceAction")}
        options={[0, 1, 2, 3, 4, 5].map((v) => ({ v, label: t(`failsafe.fenceActions.${v}`) }))}
      />
    </div>
  );
}

function Px4Failsafe() {
  const { t } = useTranslation();
  usePx4MetaLoaded();
  // Action lists come from the vehicle's own metadata, so they match its PX4 version.
  return (
    <div>
      <SectionTitle>{t("failsafe.battery")}</SectionTitle>
      <MetaParam name="COM_LOW_BAT_ACT" label={t("failsafe.lowAction")} />
      <MetaParam name="BAT_LOW_THR" label={t("failsafe.px4LowThr")} scale={100} />
      <MetaParam name="BAT_CRIT_THR" label={t("failsafe.px4CritThr")} scale={100} />
      <MetaParam name="BAT_EMERGEN_THR" label={t("failsafe.px4EmergThr")} scale={100} />

      <SectionTitle>{t("failsafe.radio")}</SectionTitle>
      <MetaParam name="NAV_RCL_ACT" label={t("failsafe.rcAction")} />
      <MetaParam name="COM_RC_LOSS_T" label={t("failsafe.px4RcTimeout")} />
      <MetaParam name="COM_RCL_EXCEPT" label={t("failsafe.px4RcExcept")} />

      <SectionTitle>{t("failsafe.gcs")}</SectionTitle>
      <MetaParam name="NAV_DLL_ACT" label={t("failsafe.gcsAction")} />
      <MetaParam name="COM_DL_LOSS_T" label={t("failsafe.gcsTimeout")} />

      <SectionTitle>{t("failsafe.px4Offboard")}</SectionTitle>
      <MetaParam name="COM_OBL_RC_ACT" label={t("failsafe.px4OffboardAction")} />
      <MetaParam name="COM_FAIL_ACT_T" label={t("failsafe.px4Delay")} />

      <SectionTitle>{t("failsafe.return")}</SectionTitle>
      <MetaParam name="RTL_RETURN_ALT" label={t("failsafe.rtlAlt")} />
      <MetaParam name="RTL_DESCEND_ALT" label={t("failsafe.rtlDescend")} />
      <MetaParam name="RTL_LAND_DELAY" label={t("failsafe.rtlLoiter")} help={t("failsafe.px4LandDelayHelp")} />
      <MetaParam name="RTL_TYPE" label={t("failsafe.px4RtlType")} />
      <MetaParam name="MPC_LAND_SPEED" label={t("failsafe.landSpeed")} />

      <SectionTitle>{t("failsafe.fence")}</SectionTitle>
      <MetaParam name="GF_ACTION" label={t("failsafe.fenceAction")} />
      <MetaParam name="GF_MAX_HOR_DIST" label={t("failsafe.fenceRadius")} help={t("failsafe.zeroOff")} />
      <MetaParam name="GF_MAX_VER_DIST" label={t("failsafe.fenceAlt")} help={t("failsafe.zeroOff")} />
    </div>
  );
}
