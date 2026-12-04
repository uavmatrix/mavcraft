// Video drawer → HUD: what the HUD shows and which speed and altitude its tapes use.
import { useTranslation } from "react-i18next";
import { Row, SectionTitle } from "../ParamControls";
import { HUD_DEFAULTS, HUD_ITEMS, useHudOptions } from "../../lib/hudOptions";

export function HudSection() {
  const { t } = useTranslation();
  const o = useHudOptions();
  return (
    <>
      <SectionTitle>{t("hudOptions.title")}</SectionTitle>
      <Row label={t("hudOptions.speedSource")}>
        <div className="seg">
          {(["ground", "air"] as const).map((v) => (
            <button key={v} data-on={o.speedSource === v} onClick={() => o.set({ speedSource: v })}>
              {t(`hudOptions.speed.${v}`)}
            </button>
          ))}
        </div>
      </Row>
      <Row label={t("hudOptions.altRef")}>
        <div className="seg">
          {(["home", "msl"] as const).map((v) => (
            <button key={v} data-on={o.altRef === v} onClick={() => o.set({ altRef: v })}>
              {t(`hudOptions.alt.${v}`)}
            </button>
          ))}
        </div>
      </Row>
      <p className="px-3 pt-2 pb-1 text-[10.5px] text-dim">{t("hudOptions.show")}</p>
      {/* Two columns of checkboxes: data-dense, one click each. */}
      <div className="grid grid-cols-2 gap-x-2 px-3 pb-2">
        {HUD_ITEMS.map((k) => (
          <label key={k} className="flex items-center gap-2 py-1 text-sm cursor-pointer">
            <input type="checkbox" className="accent-[var(--primary)]" checked={o[k]} onChange={(e) => o.set({ [k]: e.target.checked })} />
            {t(`hudOptions.items.${k}`)}
          </label>
        ))}
      </div>
      <div className="px-3 pb-2">
        <button className="btn btn-ghost w-full text-muted" onClick={() => o.set(HUD_DEFAULTS)}>
          {t("hudOptions.reset")}
        </button>
      </div>
    </>
  );
}
