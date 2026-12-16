// The Outputs drawer on PX4: the outputs set to "Offboard Actuator Set n"
// (grippers, lights, release servos) with Low/Mid/High, and every output's
// live PWM. Motor and servo tests stay in Setup > Actuators (props off, disarmed).
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { core } from "../lib/core";
import { run } from "../lib/actions";
import { guard } from "../lib/safety";
import { useApp } from "../lib/store";
import { actuatorSets } from "../lib/px4Outputs";
import { Fold } from "./Fold";

export function Px4Outputs() {
  const { t } = useTranslation();
  const set = useApp((s) => s.set);
  const params = useApp((s) => s.params);
  const hasParams = Object.keys(params).length > 0;
  const sets = actuatorSets(params);
  // A PX4 1.14+ vehicle names every output's function; without them it is an
  // older PX4 or an autopilot that only borrows PX4's id.
  const hasFunctions = Object.keys(params).some((n) => /_FUNC\d+$/.test(n));
  return (
    <div className="pb-3">
      <Fold id="px4Actuators" defaultOpen title={t("outputs.px4Peripherals")} summary={t("fold.channels", { count: sets.length })}>
        {sets.length > 0 ? (
          sets.map((s) => <ActuatorRow key={s.index} index={s.index} outputs={s.outputs} />)
        ) : (
          <p className="px-3 pb-2 text-xs text-dim leading-relaxed">
            {!hasParams ? t("outputs.px4Waiting") : hasFunctions ? t("outputs.px4NoSets") : t("outputs.px4NoFunctions")}
          </p>
        )}
      </Fold>
      <LiveOutputs open={sets.length === 0} />
      <div className="px-3 pt-2">
        <button className="btn w-full" onClick={() => set({ view: "setup", setupPage: "motors", drawer: null })}>
          {t("outputs.px4OpenActuators")}
        </button>
      </div>
    </div>
  );
}

function ActuatorRow({ index, outputs }: { index: number; outputs: string[] }) {
  const { t } = useTranslation();
  const seen = useApp((s) => s.vehicleSeen);
  const [value, setValue] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const press = async (v: number) => {
    setBusy(true);
    // Asks first while armed or on a satellite link: a gripper or release can't be undone.
    let ok = false;
    await guard({ kind: "output", what: `${t("outputs.px4SetN", { n: index })} ${v}`, critical: false }, async () => {
      ok = (await run(core.setActuator(index, v).then(() => true))) === true;
    });
    if (ok) setValue(v);
    setBusy(false);
  };
  return (
    <div className="grid grid-cols-[22px_1fr_auto] items-center gap-1.5 px-3 py-1 border-b border-line/60">
      <span className="num text-[11px] text-center rounded-sm bg-raised text-muted">{index}</span>
      <span className="min-w-0 leading-tight">
        <span className="block text-xs truncate">{t("outputs.px4SetN", { n: index })}</span>
        <span className="block text-[10px] text-dim truncate">{outputs.join(", ")}</span>
      </span>
      <span className="seg">
        {(
          [
            ["outputs.low", -1],
            ["outputs.mid", 0],
            ["outputs.high", 1],
          ] as const
        ).map(([k, v]) => (
          <button key={k} data-on={value === v} disabled={!seen || busy} onClick={() => void press(v)}>
            {t(k)}
          </button>
        ))}
      </span>
    </div>
  );
}

/** Every output's PWM as the vehicle reports it (SERVO_OUTPUT_RAW). */
function LiveOutputs({ open }: { open: boolean }) {
  const { t } = useTranslation();
  const servo = useApp((s) => s.t?.servo);
  const live = (servo ?? []).map((pwm, i) => ({ ch: i + 1, pwm })).filter((o) => o.pwm > 0);
  return (
    <Fold id="px4Live" defaultOpen={open} title={t("outputs.px4Live")} summary={t("fold.channels", { count: live.length })}>
      {live.length === 0 ? (
        <p className="px-3 pb-2 text-xs text-dim">{t("outputs.px4NoLive")}</p>
      ) : (
        <div className="px-3 pb-1 grid grid-cols-[22px_1fr_44px] items-center gap-x-1.5 gap-y-1">
          {live.map(({ ch, pwm }) => (
            <div key={ch} className="contents">
              <span className="num text-[11px] text-center rounded-sm bg-raised text-muted">{ch}</span>
              <div className="h-[3px] bg-raised rounded-sm overflow-hidden" aria-hidden>
                <div className="h-full bg-primary/70" style={{ width: `${Math.min(100, Math.max(0, (pwm - 1000) / 10))}%` }} />
              </div>
              <span className="num text-[11px] text-muted text-end">{pwm}</span>
            </div>
          ))}
        </div>
      )}
    </Fold>
  );
}
