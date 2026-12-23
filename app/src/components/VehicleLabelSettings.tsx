// Settings for the label above each vehicle on the Fly map: when it shows and
// which values it carries. Used in the Map drawer and in the vehicle's
// right-click menu.
import { Check } from "lucide-react";
import { useTranslation } from "react-i18next";
import { ResetSection } from "./ResetSection";
import { useApp } from "../lib/store";
import { useFleet } from "../lib/fleet";
import { LABEL_FIELDS, NV, isNamedLabel, namedLabel, orderFields, type LabelChoice, type LabelShow } from "../lib/vehicleLabel";
import { Row } from "./ParamControls";
import { Fold } from "./Fold";

export const LABEL_SHOW: LabelShow[] = ["off", "fleet", "always"];

/** Turn one value on or off, keeping the fixed reading order. */
export function toggleLabelField(f: LabelChoice) {
  const cur = useApp.getState().settings.vehicleLabelFields;
  const next = cur.includes(f) ? cur.filter((x) => x !== f) : orderFields([...cur, f]);
  useApp.getState().setSettings({ vehicleLabelFields: next });
}

/**
 * Names of the values scripts send (any vehicle), plus the ones already on the
 * label, so a value can be turned off after its script stopped.
 */
function useScriptNames(fields: readonly string[]): string[] {
  const live = useFleet((x) => [...new Set(x.vehicles.flatMap((v) => v.named?.map((n) => n.name) ?? []))].sort().join("\n"));
  const picked = fields.filter(isNamedLabel).map((f) => f.slice(NV.length));
  return [...new Set([...(live ? live.split("\n") : []), ...picked])].sort((a, b) => a.localeCompare(b));
}

/** "Vehicle labels" section of the Map drawer. */
export function VehicleLabelSection() {
  const { t } = useTranslation();
  const show = useApp((x) => x.settings.vehicleLabel);
  const fields = useApp((x) => x.settings.vehicleLabelFields);
  const setSettings = useApp((x) => x.setSettings);
  const scriptNames = useScriptNames(fields);
  return (
    <Fold id="vehicleLabel" title={t("vehicleLabel.title")} summary={t(`vehicleLabel.modes.${show}`)}>
      <Row label={t("vehicleLabel.show")} help={t(`vehicleLabel.showHelp.${show}`)}>
        <div className="seg">
          {LABEL_SHOW.map((m) => (
            <button key={m} data-on={show === m} onClick={() => setSettings({ vehicleLabel: m })}>
              {t(`vehicleLabel.modes.${m}`)}
            </button>
          ))}
        </div>
      </Row>
      <div className={`px-3 py-2 border-b border-line/60 ${show === "off" ? "opacity-50" : ""}`}>
        <span className="block text-sm mb-1.5">{t("vehicleLabel.fields")}</span>
        <div className="grid grid-cols-3 gap-1" data-testid="label-fields">
          {LABEL_FIELDS.map((f) => {
            const on = fields.includes(f);
            return (
              <button
                key={f}
                className={`h-6 px-1.5 rounded-sm text-[11.5px] flex items-center gap-1 border ${on ? "border-primary/60 bg-primary/15 text-fg" : "border-line text-dim hover:text-fg hover:bg-raised"}`}
                title={t(`vehicleLabel.fieldHelp.${f}`)}
                aria-pressed={on}
                onClick={() => toggleLabelField(f)}
              >
                <span className="w-3 shrink-0">{on && <Check size={11} className="text-primary" />}</span>
                <span className="truncate">{t(`vehicleLabel.field.${f}`)}</span>
              </button>
            );
          })}
        </div>
        <em className="block not-italic text-[10.5px] text-dim mt-1.5">{t("vehicleLabel.fieldsHelp")}</em>
        <span className="block text-sm mt-2.5 mb-1.5">{t("vehicleLabel.scriptValues")}</span>
        {scriptNames.length ? (
          <div className="grid grid-cols-3 gap-1" data-testid="label-script-values">
            {scriptNames.map((n) => {
              const f = namedLabel(n);
              const on = fields.includes(f);
              return (
                <button
                  key={f}
                  className={`h-6 px-1.5 rounded-sm text-[11.5px] flex items-center gap-1 border ${on ? "border-primary/60 bg-primary/15 text-fg" : "border-line text-dim hover:text-fg hover:bg-raised"}`}
                  title={t("vehicleLabel.scriptValueHelp", { name: n })}
                  aria-pressed={on}
                  onClick={() => toggleLabelField(f)}
                >
                  <span className="w-3 shrink-0">{on && <Check size={11} className="text-primary" />}</span>
                  <span className="truncate num">{n}</span>
                </button>
              );
            })}
          </div>
        ) : (
          <em className="block not-italic text-[10.5px] text-dim">{t("vehicleLabel.noScriptValues")}</em>
        )}
      </div>
      <ResetSection app={["vehicleLabel", "vehicleLabelFields"]} />
    </Fold>
  );
}

/** The same choices as a submenu of the vehicle's right-click menu. */
export function VehicleLabelMenu() {
  const { t } = useTranslation();
  const show = useApp((x) => x.settings.vehicleLabel);
  const fields = useApp((x) => x.settings.vehicleLabelFields);
  const scriptNames = useScriptNames(fields);
  const item = (on: boolean, label: string, onClick: () => void, key: string) => (
    <button key={key} className={`w-full text-start h-6 px-1.5 rounded-sm text-[12px] hover:bg-raised flex items-center gap-2 ${on ? "text-primary" : ""}`} onClick={onClick}>
      <span className="w-3">{on && <Check size={12} />}</span>
      {label}
    </button>
  );
  return (
    <div className="ps-8 pe-2 pb-1">
      {LABEL_SHOW.map((m) => item(show === m, t(`vehicleLabel.modes.${m}`), () => useApp.getState().setSettings({ vehicleLabel: m }), m))}
      <div className="my-1 border-t border-line/50" />
      <div className="grid grid-cols-2">{LABEL_FIELDS.map((f) => item(fields.includes(f), t(`vehicleLabel.field.${f}`), () => toggleLabelField(f), f))}</div>
      {scriptNames.length > 0 && (
        <>
          <div className="my-1 border-t border-line/50" />
          <div className="grid grid-cols-2">{scriptNames.map((n) => item(fields.includes(namedLabel(n)), n, () => toggleLabelField(namedLabel(n)), namedLabel(n)))}</div>
        </>
      )}
    </div>
  );
}
