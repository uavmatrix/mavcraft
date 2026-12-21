// Compass-motor calibration (ArduCopter "compassmot"). The vehicle runs its
// motors straight from the pilot's throttle stick, with no stabilisation, and
// measures how the motor current bends the compass field. So: secured vehicle,
// a confirm before starting, Cancel and Esc always stop it, and leaving Setup
// asks first (calCancel.ts).
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { core } from "../../../lib/core";
import { run } from "../../../lib/actions";
import { MOT_IDLE, useCal } from "../../../lib/calibration";
import { cancelCalibration, useCalEscape } from "../../../lib/calCancel";
import { interferenceGrade } from "../../../lib/hardware";
import { guard } from "../../../lib/safety";
import { useVehicle } from "../../../lib/store";
import { ParamSelect, SectionTitle } from "../../../components/ParamControls";
import { Lead, Step } from "../common";
import { fmt, Notice, Stat, StatStrip } from "./common";
import { beginOnVehicle, releaseVehicle } from "../../../lib/setupVehicle";
import { isolate } from "../../../lib/bidi";

/** Asked once per session, like the motor test's props check. */
let securedConfirmed = false;

export function CompassMotPage() {
  const { t } = useTranslation();
  const mot = useCal((s) => s.mot);
  const armed = useVehicle((v) => v.armed, false);
  const [secured, setSecured] = useState(securedConfirmed);
  const [starting, setStarting] = useState(false);
  useCalEscape(mot.running);

  const begin = async (send: Promise<void>) => {
    useCal.getState().set({ mot: { ...MOT_IDLE, running: true } });
    const ok = await run(send.then(() => true));
    if (ok === undefined) useCal.getState().set({ mot: MOT_IDLE });
  };
  const start = async () => {
    // Names the drone (two or more connected) and holds it; its own danger question follows.
    if (!(await beginOnVehicle("compassMot"))) return;
    setStarting(true);
    const went = await guard({ kind: "compassMot" }, () => begin(core.compassMotStart()));
    if (!went) releaseVehicle("compassMot");
    setStarting(false);
  };

  const st = mot.status;
  const grade = mot.peak > 0 ? interferenceGrade(mot.peak) : null;
  const step = mot.running ? (st && st.throttle_pct > 0 ? 3 : 2) : mot.result ? 4 : 1;

  return (
    <div>
      <SectionTitle>{t("setup.pages.compassmot")}</SectionTitle>
      <Lead>{t("hardware.mot.lead")}</Lead>
      <Notice tone="warn">{t("hardware.mot.danger")}</Notice>
      <label className={`mx-3 flex items-center gap-2 rounded-md border px-3 py-2 text-[12px] ${secured ? "border-line" : "border-warn/60 bg-warn/10"}`}>
        <input
          type="checkbox"
          checked={secured}
          disabled={mot.running}
          onChange={(e) => {
            securedConfirmed = e.target.checked;
            setSecured(e.target.checked);
          }}
        />
        <span>
          <b>{t("hardware.mot.secured")}</b> <span className="text-muted">{t("hardware.mot.securedHelp")}</span>
        </span>
      </label>

      <div className="mx-3 mt-2 rounded-lg border border-line bg-panel p-3">
        <ol className="mb-2">
          {[1, 2, 3, 4].map((n) => (
            <Step key={n} n={n} state={step > n ? "done" : step === n ? "now" : "todo"}>
              {t(`hardware.mot.step${n}`)}
            </Step>
          ))}
        </ol>
        <div className="flex items-center gap-2">
          {mot.running ? (
            <>
              <button className="btn btn-primary" onClick={() => void cancelCalibration()}>
                {t("hardware.mot.finish")}
              </button>
              <span className="kbd">Esc</span>
            </>
          ) : (
            <button className="btn btn-primary" disabled={!secured || armed || starting} onClick={() => void start()}>
              {starting ? t("setup.working") : mot.result ? t("hardware.mot.again") : t("hardware.mot.start")}
            </button>
          )}
          {armed && !mot.running && <span className="text-[11px] text-warn">{t("setup.disarmFirst")}</span>}
          {mot.result === "ok" && <span className="text-[11.5px] text-ok">✓ {t("hardware.mot.saved")}</span>}
          {mot.result === "failed" && <span className="text-[11.5px] text-bad">{t("hardware.mot.failed")}</span>}
        </div>
        {(mot.running || st) && (
          <div className="mt-3">
            <div className="h-2 rounded-sm bg-raised overflow-hidden" title={t("hardware.mot.throttle")}>
              <i
                className="block h-full bg-primary"
                style={{
                  width: `${Math.min(100, st?.throttle_pct ?? 0)}%`,
                  transition: "width 200ms linear",
                }}
              />
            </div>
            <div className="mt-2 flex flex-wrap gap-x-5 gap-y-2">
              <Stat label={t("hardware.mot.throttle")}>{fmt(st?.throttle_pct, 0)} %</Stat>
              <Stat label={t("hardware.mot.current")}>{fmt(st?.current, 1)} A</Stat>
              <Stat label={t("hardware.mot.interference")}>{fmt(st?.interference_pct, 0)} %</Stat>
              <Stat label={t("hardware.mot.peak")} tone={grade === "good" ? "ok" : grade === "ok" ? "warn" : grade ? "bad" : undefined}>
                {mot.peak ? isolate(`${mot.peak.toFixed(0)} %`) : "–"}
              </Stat>
            </div>
          </div>
        )}
      </div>
      {grade && !mot.running && (
        <StatStrip>
          <span className="text-[11.5px] text-muted leading-relaxed">{t(`hardware.mot.grade.${grade}`, { pct: mot.peak.toFixed(0) })}</span>
        </StatStrip>
      )}

      <SectionTitle>{t("hardware.mot.compTitle")}</SectionTitle>
      <ParamSelect
        name="COMPASS_MOTCT"
        label={t("hardware.mot.compType")}
        help={t("hardware.mot.compTypeHelp")}
        options={[0, 1, 2].map((v) => ({
          v,
          label: t(`hardware.mot.ct.${v}`),
        }))}
      />
    </div>
  );
}
