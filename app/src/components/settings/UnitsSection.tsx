// App drawer → Units: a one-click system preset, or each quantity on its own.
import { useTranslation } from "react-i18next";
import { ResetSection } from "../ResetSection";
import { Row, SectionTitle } from "../ParamControls";
import { isolate } from "../../lib/bidi";
import { UNIT_CHOICES, UNIT_PRESETS, presetOf, useUnits, type UnitPrefs } from "../../lib/units";

export function UnitsSection() {
  const { t } = useTranslation();
  const u = useUnits();
  const preset = presetOf(u);
  return (
    <>
      <SectionTitle doc="units">{t("units.title")}</SectionTitle>
      <Row label={t("units.preset")} help={t("units.presetHelp")}>
        <div className="seg">
          {(Object.keys(UNIT_PRESETS) as (keyof typeof UNIT_PRESETS)[]).map((k) => (
            <button key={k} data-on={preset === k} onClick={() => u.set(UNIT_PRESETS[k])}>
              {t(`units.presets.${k}`)}
            </button>
          ))}
        </div>
      </Row>
      {(Object.keys(UNIT_CHOICES) as (keyof UnitPrefs)[]).map((k) => (
        <Row key={k} label={t(`units.${k}`)}>
          <div className="seg">
            {UNIT_CHOICES[k].map((v) => (
              <button key={v} data-on={u[k] === v} onClick={() => u.set({ [k]: v } as Partial<UnitPrefs>)}>
                {isolate(t(`units.names.${v}`))}
              </button>
            ))}
          </div>
        </Row>
      ))}
      <ResetSection prefs={useUnits} />
    </>
  );
}
