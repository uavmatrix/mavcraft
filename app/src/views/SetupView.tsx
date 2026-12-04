// Basic vehicle setup for the MVP: frame, flight mode switch, failsafes and
// arming checks. Calibration and the rest of the full setup come later.
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { FailsafeSettings } from "../components/Failsafe";
import { ParamNumber, ParamSelect, SectionTitle } from "../components/ParamControls";
import { useApp } from "../lib/store";

type Page = "frame" | "modes" | "failsafe" | "arming";

export function SetupView() {
  const { t } = useTranslation();
  const [page, setPage] = useState<Page>("failsafe");
  const params = useApp((s) => s.params);
  const fw = useApp((s) => s.t?.firmware);
  const pages: { id: Page; done?: boolean }[] = [
    { id: "frame", done: params.FRAME_CLASS ? params.FRAME_CLASS.value > 0 : undefined },
    { id: "modes" },
    { id: "failsafe" },
    { id: "arming", done: params.ARMING_CHECK ? params.ARMING_CHECK.value !== 0 : undefined },
  ];
  return (
    <div className="absolute inset-0 flex bg-bg">
      <div className="w-[200px] border-r border-line py-2">
        <h5 className="px-3 pb-1 text-[10.5px] font-semibold text-dim uppercase tracking-wider">{t("setup.title")}</h5>
        {pages.map((p) => (
          <button
            key={p.id}
            onClick={() => setPage(p.id)}
            className={`w-[calc(100%-12px)] mx-1.5 text-left px-2 py-1 rounded text-[12px] ${page === p.id ? "bg-raised text-fg" : "text-muted hover:text-fg"}`}
          >
            {p.done === true && <span className="text-ok mr-1">✓</span>}
            {p.done === false && <span className="text-warn mr-1 font-bold">!</span>}
            {t(`setup.pages.${p.id}`)}
          </button>
        ))}
        <p className="px-3 pt-4 text-[10.5px] text-dim leading-relaxed">{t("setup.later")}</p>
      </div>
      <div className="flex-1 overflow-y-auto">
        <div className="max-w-[620px] py-2">
          {Object.keys(params).length === 0 ? (
            <p className="p-4 text-sm text-dim">{t("params.notLoaded")}</p>
          ) : fw === "px4" && page !== "failsafe" ? (
            <p className="p-4 text-sm text-dim">{t("setup.px4Later")}</p>
          ) : (
            <>
              {page === "frame" && <FramePage />}
              {page === "modes" && <ModesPage />}
              {page === "failsafe" && <FailsafeSettings />}
              {page === "arming" && <ArmingPage />}
            </>
          )}
        </div>
      </div>
    </div>
  );
}

function FramePage() {
  const { t } = useTranslation();
  const classes = [0, 1, 2, 3, 4, 5, 7, 10, 12, 14].map((v) => ({ v, label: t(`setup.frameClass.${v}`) }));
  const types = [0, 1, 2, 3, 10, 11, 12, 13, 14, 18].map((v) => ({ v, label: t(`setup.frameType.${v}`) }));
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
    </div>
  );
}

function ModesPage() {
  const { t } = useTranslation();
  const modes = useApp((s) => s.modes);
  const opts = modes.map((m) => ({ v: m.custom_mode, label: t(`mode.${m.name}`, { defaultValue: m.name }) }));
  return (
    <div>
      <SectionTitle>{t("setup.modeSwitch")}</SectionTitle>
      <ParamSelect
        name="FLTMODE_CH"
        label={t("setup.modeChannel")}
        options={[5, 6, 7, 8, 9, 10, 11, 12].map((v) => ({ v, label: t("setup.channel", { n: v }) }))}
      />
      {[1, 2, 3, 4, 5, 6].map((n) => (
        <ParamSelect key={n} name={`FLTMODE${n}`} label={t("setup.modeSlot", { n, pwm: PWM[n - 1] })} options={opts} />
      ))}
    </div>
  );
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
