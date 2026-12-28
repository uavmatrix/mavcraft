// Gimbal / mount: type, default mode, angle limits, which outputs drive a
// servo gimbal and which RC channels steer it. ArduPilot MNT1_*, PX4 MNT_*.
import { useTranslation } from "react-i18next";
import { core } from "../../../lib/core";
import { run } from "../../../lib/actions";
import { channelWith, isPwmMount, MOUNT_AXES, MOUNT_TYPES, moveAssignment, servoChannels } from "../../../lib/hardware";
import { channelInUse, outputInUse } from "../../../lib/inUse";
import { useApp, useVehicle } from "../../../lib/store";
import { ParamNumber, ParamSelect, Row, SectionTitle, useParam } from "../../../components/ParamControls";
import { Lead } from "../common";
import { MetaParam, usePx4MetaLoaded } from "../px4/MetaParam";
import { RebootToSee } from "../px4/RebootToSee";
import { ChannelSelect, namedOptions, Notice, useAdded } from "./common";

export function GimbalPage() {
  const px4 = useApp((s) => s.t?.firmware === "px4");
  return px4 ? <Px4GimbalPage /> : <ApGimbalPage />;
}

/** What ArduPilot adds once a type is picked. */
const MOUNT_PARAMS = ["MNT1_DEFLT_MODE", "MNT1_RC_RATE", "MNT1_ROLL_MIN", "MNT1_ROLL_MAX", "MNT1_PITCH_MIN", "MNT1_PITCH_MAX", "MNT1_YAW_MIN", "MNT1_YAW_MAX"];

const RC_CHANNELS = Array.from({ length: 16 }, (_, i) => i + 1);

function ApGimbalPage() {
  const { t } = useTranslation();
  const type = useParam("MNT1_TYPE");
  useAdded(!!type, MOUNT_PARAMS);
  const params = useApp((s) => s.params);
  const armed = useVehicle((v) => v.armed, false);
  const cls = useVehicle((v) => v.class, null);
  const outputs = servoChannels(params);
  const rcChannels = RC_CHANNELS.filter((n) => params[`RC${n}_OPTION`] !== undefined);

  const assign = (prefix: string, suffix: string, v: number, to: number, max: number) => {
    const writes = moveAssignment(params, prefix, suffix, v, to, max);
    if (writes.length) void run(core.setParams(writes), "hardware.gimbal.assigned");
  };

  return (
    <div>
      <SectionTitle>{t("setup.pages.gimbal")}</SectionTitle>
      <Lead>{t("hardware.gimbal.lead")}</Lead>
      <ParamSelect name="MNT1_TYPE" label={t("hardware.type")} help={t("setup.rebootNeeded")} options={namedOptions(MOUNT_TYPES)} />
      {type === 0 && <Notice>{t("hardware.gimbal.none")}</Notice>}
      {!!type && (
        <>
          <ParamSelect
            name="MNT1_DEFLT_MODE"
            label={t("hardware.gimbal.defaultMode")}
            options={[0, 1, 2, 3, 4, 5, 6].map((v) => ({
              v,
              label: t(`hardware.gimbal.mode.${v}`),
            }))}
          />
          <ParamNumber name="MNT1_RC_RATE" label={t("hardware.gimbal.rcRate")} help={t("hardware.gimbal.rcRateHelp")} unit="°/s" min={0} max={90} />

          <SectionTitle>{t("hardware.gimbal.limits")}</SectionTitle>
          {(["ROLL", "PITCH", "YAW"] as const).map((ax) => (
            <div key={ax}>
              <ParamNumber name={`MNT1_${ax}_MIN`} label={t(`hardware.gimbal.${ax.toLowerCase()}Min`)} unit="°" step={5} min={-180} max={180} />
              <ParamNumber name={`MNT1_${ax}_MAX`} label={t(`hardware.gimbal.${ax.toLowerCase()}Max`)} unit="°" step={5} min={-180} max={180} />
            </div>
          ))}

          {isPwmMount(type) && (
            <>
              <SectionTitle>{t("hardware.gimbal.outputs")}</SectionTitle>
              <Lead>{t("hardware.gimbal.outputsLead")}</Lead>
              {MOUNT_AXES.map((a) => (
                <Row key={a.axis} label={t(`hardware.gimbal.axis.${a.axis}`)}>
                  <ChannelSelect
                    value={channelWith(params, "SERVO", "_FUNCTION", a.servoFn)}
                    channels={outputs}
                    disabled={armed}
                    label="hardware.outputN"
                    inUse={(n) => outputInUse(params, n, a.servoFn)}
                    onChange={(n) => assign("SERVO", "_FUNCTION", a.servoFn, n, 32)}
                  />
                </Row>
              ))}
            </>
          )}

          <SectionTitle>{t("hardware.gimbal.rcInputs")}</SectionTitle>
          <Lead>{t("hardware.gimbal.rcLead")}</Lead>
          {MOUNT_AXES.map((a) => (
            <Row key={a.axis} label={t(`hardware.gimbal.axis.${a.axis}`)}>
              <ChannelSelect
                value={channelWith(params, "RC", "_OPTION", a.rcOption, 16)}
                channels={rcChannels}
                disabled={armed}
                inUse={(n) => channelInUse(params, cls, n, a.rcOption)}
                onChange={(n) => assign("RC", "_OPTION", a.rcOption, n, 16)}
              />
            </Row>
          ))}
        </>
      )}
    </div>
  );
}

function Px4GimbalPage() {
  const { t } = useTranslation();
  usePx4MetaLoaded();
  const modeIn = useParam("MNT_MODE_IN");
  // The gimbal driver starts at boot; until then PX4 lists none of its settings.
  const started = useApp((s) => s.params.MNT_MODE_OUT !== undefined);
  return (
    <div>
      <SectionTitle>{t("setup.pages.gimbal")}</SectionTitle>
      <Lead>{t("hardware.gimbal.lead")}</Lead>
      <MetaParam name="MNT_MODE_IN" label={t("hardware.gimbal.input")} />
      {modeIn === -1 && <Notice>{t("hardware.gimbal.none")}</Notice>}
      {modeIn !== undefined && modeIn !== -1 && !started && <RebootToSee />}
      {modeIn !== undefined && modeIn !== -1 && started && (
        <>
          <MetaParam name="MNT_MODE_OUT" label={t("hardware.gimbal.output")} />
          <MetaParam name="MNT_RC_IN_MODE" label={t("hardware.gimbal.rcMode")} />
          <SectionTitle>{t("hardware.gimbal.rcInputs")}</SectionTitle>
          <MetaParam name="MNT_MAN_ROLL" label={t("hardware.gimbal.axis.roll")} />
          <MetaParam name="MNT_MAN_PITCH" label={t("hardware.gimbal.axis.pitch")} />
          <MetaParam name="MNT_MAN_YAW" label={t("hardware.gimbal.axis.yaw")} />
          <SectionTitle>{t("hardware.gimbal.limits")}</SectionTitle>
          <MetaParam name="MNT_MIN_PITCH" label={t("hardware.gimbal.pitchMin")} />
          <MetaParam name="MNT_MAX_PITCH" label={t("hardware.gimbal.pitchMax")} />
          {/* PX4 1.16 and older: one pitch range (MNT_MIN/MAX_PITCH came later). */}
          <MetaParam name="MNT_RANGE_PITCH" label={t("hardware.gimbal.rangePitch")} />
          <MetaParam name="MNT_RANGE_ROLL" label={t("hardware.gimbal.rangeRoll")} />
          <MetaParam name="MNT_RANGE_YAW" label={t("hardware.gimbal.rangeYaw")} />
        </>
      )}
    </div>
  );
}
