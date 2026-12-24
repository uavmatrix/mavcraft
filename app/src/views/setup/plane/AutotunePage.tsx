// Fixed-wing AUTOTUNE: how tight the tune gets, which axes, where the pilot
// starts it, and how to fly it. The facts are from ArduPlane's mode_autotune,
// AP_AutoTune.cpp and ArduPilot's "Automatic tuning with AUTOTUNE" page; the
// rules are in lib/surfaces.ts. MavCraft never starts it: the pilot's own
// switch does.
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { core } from "../../../lib/core";
import { run } from "../../../lib/actions";
import { hasBit } from "../../../lib/paramDocs";
import { useApp, useVehicle } from "../../../lib/store";
import { AUX_FUNCTIONS } from "../../../lib/apFunctions";
import { AUTOTUNE_OPTION, autotuneStarts, minAirspeed } from "../../../lib/surfaces";
import { ParamNumber, ParamSelect, SectionTitle, setParamBit } from "../../../components/ParamControls";
import { Lead } from "../common";
import { Notice } from "../hardware/common";

const AXES = [
  { bit: 0, key: "roll" },
  { bit: 1, key: "pitch" },
  { bit: 2, key: "yaw" },
];

const auxName = (v: number | undefined) => (v === undefined ? "–" : (AUX_FUNCTIONS.find(([n]) => n === v)?.[1] ?? String(v)));

function List({ prefix, n }: { prefix: string; n: number }) {
  const { t } = useTranslation();
  return (
    <ol className="mx-3 mb-2 list-decimal ps-5 text-[11.5px] leading-relaxed text-fg max-w-[560px]">
      {Array.from({ length: n }, (_, i) => (
        <li key={i}>{t(`${prefix}.${i + 1}`)}</li>
      ))}
    </ol>
  );
}

export function PlaneAutotunePage() {
  const { t } = useTranslation();
  const params = useApp((s) => s.params);
  const armed = useVehicle((v) => v.armed, false);
  const axes = params.AUTOTUNE_AXES?.value;
  const slow = minAirspeed(params);
  return (
    <div data-testid="plane-autotune">
      <SectionTitle>{t("setup.pages.planeAutotune")}</SectionTitle>
      <Lead>{t("planeAutotune.lead")}</Lead>
      {armed && <p className="mx-3 mb-2 text-[11px] text-warn">{t("setup.disarmFirst")}</p>}
      <ParamSelect
        name="AUTOTUNE_LEVEL"
        label={t("planeAutotune.level")}
        help={t("planeAutotune.levelHelp")}
        options={Array.from({ length: 11 }, (_, v) => ({ v, label: v === 0 ? t("planeAutotune.levelKeep") : v === 6 ? t("planeAutotune.levelUsual") : String(v) }))}
        disabled={armed}
      />
      {axes !== undefined && (
        <div className="px-3 pb-2 flex items-center gap-3 text-[12px]">
          <span className="text-muted w-[150px]">{t("plane.qwik.axes")}</span>
          {AXES.map((a) => (
            <label key={a.key} className="flex items-center gap-1">
              <input type="checkbox" disabled={armed} checked={hasBit(axes, a.bit)} onChange={(e) => void setParamBit("AUTOTUNE_AXES", a.bit, e.target.checked, "plane.written")} />
              {t(`plane.qwik.axis.${a.key}`)}
            </label>
          ))}
        </div>
      )}
      {axes === 0 && <Notice tone="warn">{t("planeAutotune.noAxes")}</Notice>}
      {axes !== undefined && (axes & 4) !== 0 && params.YAW_RATE_ENABLE?.value === 0 && <Notice>{t("planeAutotune.yawOff")}</Notice>}
      <Start disabled={armed} />
      <SectionTitle>{t("planeAutotune.before")}</SectionTitle>
      <List prefix="planeAutotune.prep" n={4} />
      {params.SCALING_SPEED !== undefined && <ParamNumber name="SCALING_SPEED" label={t("planeAutotune.scaling")} help={t("planeAutotune.scalingHelp")} unit="m/s" min={0} max={50} disabled={armed} />}
      <SectionTitle>{t("planeAutotune.flight")}</SectionTitle>
      {slow !== undefined && <Lead>{t("planeAutotune.slow", { v: slow })}</Lead>}
      <List prefix="planeAutotune.steps" n={6} />
      <Lead>{t("planeAutotune.after")}</Lead>
      <Lead>{t("planeAutotune.source")}</Lead>
    </div>
  );
}

/** Where AUTOTUNE starts: a mode switch position, or an RC switch that tunes in the mode being flown. */
function Start({ disabled }: { disabled: boolean }) {
  const { t } = useTranslation();
  const params = useApp((s) => s.params);
  const [pick, setPick] = useState(0);
  const { slots, channels } = autotuneStarts(params);
  if (slots.length + channels.length > 0) {
    return (
      <p className="px-3 pb-2 text-[12px]" data-testid="autotune-start">
        <span className="text-muted">{t("planeAutotune.startWith")}</span>{" "}
        <b>{[...slots.map((n) => t("planeAutotune.slot", { n })), ...channels.map((n) => t("planeAutotune.switch", { n }))].join(", ")}</b>
      </p>
    );
  }
  const options = Array.from({ length: 12 }, (_, i) => i + 5).filter((n) => params[`RC${n}_OPTION`] !== undefined);
  return (
    <Notice tone="warn">
      {t("planeAutotune.noStart")}
      <span className="flex flex-wrap items-center gap-2 pt-1.5">
        <button className="btn h-6" onClick={() => useApp.getState().set({ setupPage: "modes" })}>
          {t("planeAutotune.toModes")}
        </button>
        {options.length > 0 && (
          <>
            <select className="input h-6 text-[11.5px]" aria-label={t("plane.qwik.pick")} disabled={disabled} value={pick} onChange={(e) => setPick(Number(e.target.value))}>
              <option value={0}>{t("plane.qwik.pick")}</option>
              {options.map((n) => (
                <option key={n} value={n}>
                  {t("plane.qwik.channel", { n, now: auxName(params[`RC${n}_OPTION`]?.value) })}
                </option>
              ))}
            </select>
            <button className="btn h-6" disabled={disabled || !pick} onClick={() => void run(core.setParam(`RC${pick}_OPTION`, AUTOTUNE_OPTION), "plane.written", { n: 1 })}>
              {t("planeAutotune.useChannel")}
            </button>
          </>
        )}
      </span>
    </Notice>
  );
}
