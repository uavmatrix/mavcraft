// Setup's 3D drone, beside the open page: the parts you can set up, how each
// stands, and what is missing before it can fly. It leans as the real drone
// does and its propellers turn when the real ones do.
import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { CircleCheck } from "lucide-react";
import { Drone3D } from "../../components/drone3d";
import type { Anchor } from "../../components/drone3d/build";
import type { StageLabel } from "../../components/drone3d/DroneStage";
import { motorLetter } from "../../lib/calibration";
import { motorChannels, spinLevel, type DroneModel } from "../../lib/droneModel";
import { activeVehicleColor, vehicleName } from "../../lib/fleet";
import { useMotorStage } from "../../lib/motorStage";
import { partOf, setupParts, stepsLeft, type Part } from "../../lib/setupParts";
import type { PageState } from "../../lib/setupAvailability";
import type { SetupPage } from "../../lib/setupPages";
import type { WizardStep } from "../../lib/setupWizard";
import { useApp } from "../../lib/store";
import { fmtUnit, useUnits } from "../../lib/units";

export function SetupStage({ model, page, states, done, steps, hidden, onFail, pageName }: { model: DroneModel; page: SetupPage; states: Record<SetupPage, PageState>; done: Partial<Record<SetupPage, boolean | undefined>>; steps: WizardStep[]; hidden: boolean; onFail: () => void; pageName: (p: SetupPage) => string }) {
  const { t } = useTranslation();
  useUnits((u) => `${u.speed}`);
  const params = useApp((s) => s.params);
  const fw = useApp((s) => s.t?.firmware ?? null);
  const sysid = useApp((s) => s.t?.sysid ?? 0);
  // Rounded, so the labels redraw only when what they say changes.
  const volt = useApp((s) => (s.t && s.t.battery_voltage > 0 ? s.t.battery_voltage.toFixed(1) : ""));
  const sats = useApp((s) => (s.t?.gps_sats && s.t.gps_sats < 255 ? s.t.gps_sats : 0));
  const wind = useApp((s) => (s.t ? Math.round(s.t.airspeed * 2) / 2 : 0));
  useApp((s) => s.settings.vehicleMeta);
  const motor = useMotorStage();

  const parts = useMemo(() => setupParts(model, states, done), [model, states, done]);
  const open = partOf(parts, page);
  const text = (p: Part): string => {
    if (p.state === "off") return t("common.off");
    if (p.state === "todo") return t(p.page === "compass" || p.page === "accel" || p.page === "radio" ? "droneStage.notCalibrated" : "droneStage.notSetUp");
    switch (p.anchor) {
      case "gps":
        if (sats) return t("droneStage.satellites", { count: sats });
        break;
      case "battery":
        return volt ? `${volt} V` : t("common.on");
      case "motors":
        return model.rotors.length ? t("droneStage.motors", { count: model.rotors.length }) : "";
      case "airspeed":
        return fmtUnit("speed", wind, 1);
      case "servos":
        return "";
    }
    return p.state === "done" ? t(p.page === "compass" || p.page === "accel" || p.page === "radio" ? "droneStage.calibrated" : "droneStage.done") : t("common.on");
  };
  const title = (p: Part) =>
    // A helicopter has a rotor and a swashplate, named as their pages.
    p.page === "heliRotor" || p.page === "heliSwash" ? pageName(p.page) : t(`droneStage.part.${p.anchor === "servos" && (model.kind === "rover" || model.kind === "boat") ? "steering" : p.anchor}`);
  const labels: StageLabel[] = parts.map((p) => ({ id: p.anchor, title: title(p), text: p.anchor === "radio" && p.state === "plain" ? "" : text(p), tone: p.state === "done" ? "ok" : p.state }));

  const channels = useMemo(() => motorChannels(model.rotors, params, fw), [model, params, fw]);
  const left = stepsLeft(steps, fw, params);
  const numbered = page === "motors" || page === "esc" || page === "frame" || page === "firstHover";
  const known = model.rotors.some((r) => r.test !== null);
  const name = vehicleName(sysid);

  return (
    <section className={`relative min-w-0 flex-1 flex flex-col bg-[radial-gradient(ellipse_at_50%_45%,color-mix(in_oklch,var(--raised),transparent_10%),var(--bg)_72%)] ${hidden ? "hidden" : ""}`} data-testid="setup-stage">
      <Drone3D
        className="flex-1 min-h-0"
        model={model}
        accent={activeVehicleColor(sysid)}
        hidden={hidden}
        labels={labels}
        active={open}
        onPick={(id: Anchor) => {
          const p = parts.find((x) => x.anchor === id);
          if (p) useApp.getState().set({ setupPage: p.page });
        }}
        motors={numbered && known ? { name: (n) => (fw === "px4" ? String(n) : motorLetter(n)), active: motor.active, onPick: motor.spin } : null}
        live={(stage, tel) => {
          if (!tel) return;
          // On the bench it is held at any angle; in the air it flies as it is.
          stage.setTilt({ roll: tel.roll, pitch: tel.pitch, yaw: 0 });
          for (const [test, ch] of channels) stage.setSpin(test, Math.max(spinLevel(tel.servo?.[ch - 1]), useMotorStage.getState().active === test ? 0.25 : 0));
          stage.setAll(tel.armed && !channels.size ? 0.3 : 0);
        }}
        onFail={onFail}
      />
      <footer className="shrink-0 px-5 pb-4 pt-1 text-[13.5px] leading-snug min-h-11">
        {left.length > 0 ? (
          <>
            <b className="font-semibold">{t("droneStage.left", { count: left.length, name })}</b>{" "}
            {left.map((s, i) => (
              <span key={s} className="text-muted">
                {i > 0 && ", "}
                <button className="hover:text-fg hover:underline underline-offset-2" onClick={() => useApp.getState().set({ setupPage: s })}>
                  {pageName(s)}
                </button>
              </span>
            ))}
          </>
        ) : (
          <span className="text-muted flex items-center gap-1.5">
            <CircleCheck size={15} className="text-ok shrink-0" /> {t("droneStage.nothingLeft", { name })}
          </span>
        )}
      </footer>
    </section>
  );
}
