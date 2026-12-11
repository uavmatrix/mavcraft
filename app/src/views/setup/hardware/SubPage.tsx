// ArduSub setup: which joystick buttons the screen controls press (lights,
// gain, camera centre), mapping free ones, the lights and gain steps, the
// lights outputs, and the leak probe with its failsafe.
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { core, type SubButton } from "../../../lib/core";
import { run } from "../../../lib/actions";
import { useApp } from "../../../lib/store";
import { subOf } from "../../../lib/sub";
import { outputsWith } from "../../../lib/hardware";
import { ParamNumber, ParamSelect, Row, SectionTitle } from "../../../components/ParamControls";
import { Lead } from "../common";

export function SubPage() {
  const { t } = useTranslation();
  const params = useApp((s) => s.params);
  const [map, setMap] = useState<[SubButton, number | null][] | null>(null);
  const [busy, setBusy] = useState(false);
  const water = useApp((s) => !!subOf(s.t)?.has_water);
  // The map follows the BTNn_FUNCTION parameters.
  const btnKey = Object.keys(params)
    .filter((k) => /^BTN\d+_S?FUNCTION$/.test(k))
    .map((k) => `${k}=${params[k]?.value}`)
    .join();
  useEffect(() => {
    void core
      .subButtonMap()
      .then(setMap)
      .catch(() => setMap(null));
  }, [btnKey]);
  const missing = (map ?? []).filter(([, n]) => n === null).length;
  const mapFree = async () => {
    setBusy(true);
    const done = await run(core.subMapButtons());
    setBusy(false);
    if (done) useApp.getState().toast("ok", t("sub.setup.mapped", { n: done.length }));
    void core.subButtonMap().then(setMap);
  };
  const lights1 = outputsWith(params, 181);
  const lights2 = outputsWith(params, 182);
  return (
    <div>
      <SectionTitle>{t("sub.setup.buttons")}</SectionTitle>
      <Lead>{t("sub.setup.buttonsLead")}</Lead>
      {(map ?? []).map(([b, n]) => (
        <Row key={b} label={t(`sub.button.${b}`)}>
          <span className={`num text-[12px] ${n === null ? "text-warn" : ""}`}>{n === null ? t("sub.setup.none") : t("sub.setup.buttonN", { n })}</span>
        </Row>
      ))}
      {missing > 0 && (
        <div className="px-3 py-2">
          <button className="btn h-7 px-3 text-[12px]" disabled={busy} onClick={() => void mapFree()}>
            {t("sub.setup.mapFree", { n: missing })}
          </button>
          <p className="mt-1 text-[10.5px] text-dim max-w-[520px]">{t("sub.setup.mapFreeHelp")}</p>
        </div>
      )}

      <SectionTitle>{t("sub.setup.lightsGain")}</SectionTitle>
      <Row label={t("sub.setup.lightsOut", { n: 1 })}>
        <span className="text-[12px] text-dim">{lights1.length ? lights1.map((o) => t("sub.setup.output", { n: o })).join(", ") : t("sub.setup.noOutput")}</span>
      </Row>
      <Row label={t("sub.setup.lightsOut", { n: 2 })}>
        <span className="text-[12px] text-dim">{lights2.length ? lights2.map((o) => t("sub.setup.output", { n: o })).join(", ") : t("sub.setup.noOutput")}</span>
      </Row>
      <ParamNumber name="JS_LIGHTS_STEPS" label={t("sub.setup.lightsSteps")} help={t("sub.setup.lightsStepsHelp")} min={1} max={10} />
      <ParamNumber name="JS_GAIN_DEFAULT" label={t("sub.setup.gainDefault")} unit="%" scale={100} step={5} min={10} max={100} />
      <ParamNumber name="JS_GAIN_MIN" label={t("sub.setup.gainMin")} unit="%" scale={100} step={5} min={10} max={80} />
      <ParamNumber name="JS_GAIN_MAX" label={t("sub.setup.gainMax")} unit="%" scale={100} step={5} min={10} max={100} />
      <ParamNumber name="JS_GAIN_STEPS" label={t("sub.setup.gainSteps")} min={1} max={10} />

      <SectionTitle>{t("sub.setup.leak")}</SectionTitle>
      <Lead>{t("sub.setup.leakLead")}</Lead>
      <ParamSelect name="LEAK1_TYPE" label={t("sub.setup.leakType")} options={[-1, 0, 1].map((v) => ({ v, label: t(`sub.setup.leakTypes.${v}`) }))} />
      <ParamNumber name="LEAK1_PIN" label={t("sub.setup.leakPin")} help={t("sub.setup.leakPinHelp")} min={-1} max={100} />
      <ParamSelect name="LEAK1_LOGIC" label={t("sub.setup.leakLogic")} options={[0, 1].map((v) => ({ v, label: t(`sub.setup.leakLogics.${v}`) }))} />
      <ParamSelect name="FS_LEAK_ENABLE" label={t("sub.setup.leakAction")} options={[0, 1, 2].map((v) => ({ v, label: t(`sub.setup.leakActions.${v}`) }))} />

      <SectionTitle>{t("sub.setup.depth")}</SectionTitle>
      <Row label={t("sub.setup.depthSensor")}>
        <span className={`text-[12px] ${water ? "text-ok" : "text-warn"}`}>{water ? t("sub.setup.depthOk") : t("sub.setup.depthNone")}</span>
      </Row>
      <ParamNumber name="SURFACE_DEPTH" label={t("sub.setup.surfaceDepth")} help={t("sub.setup.surfaceDepthHelp")} unit="m" scale={0.01} step={0.05} min={-1} max={0} />
    </div>
  );
}
