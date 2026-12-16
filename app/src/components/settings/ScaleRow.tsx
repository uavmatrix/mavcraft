// App drawer → Appearance → Interface size.
import { useTranslation } from "react-i18next";
import { Row } from "../ParamControls";
import { SCALES, clampScale, useUiScale } from "../../lib/uiScale";
import { NumField } from "./NumField";

export function ScaleRow() {
  const { t } = useTranslation();
  const { scale, set } = useUiScale();
  return (
    <Row label={t("display.scale")} help={t("display.scaleHelp")}>
      <div className="seg">
        {SCALES.map((v) => (
          <button key={v} data-on={Math.abs(scale - v) < 0.001} onClick={() => set({ scale: v })}>
            {Math.round(v * 100)}
          </button>
        ))}
      </div>
      {!SCALES.some((v) => Math.abs(scale - v) < 0.001) && (
        <NumField value={scale * 100} digits={0} min={70} max={200} unit="%" onCommit={(v) => set({ scale: clampScale(v / 100) })} />
      )}
    </Row>
  );
}
