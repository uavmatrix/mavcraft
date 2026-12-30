// Map drawer → Planning: defaults for new waypoints (Mission Planner's planner options).
import { newWaypointAlt, setNewWaypointAlt } from "../../lib/mission";
import { useTranslation } from "react-i18next";
import { ResetSection } from "../ResetSection";
import { Row } from "../ParamControls";
import { Fold } from "../Fold";
import { NumField } from "./NumField";
import { FRAMES } from "../../lib/missionCommands";
import { usePlanner } from "../../lib/planner";
import { useApp } from "../../lib/store";
import { fromDisplay, toDisplay, unitOf, useUnits } from "../../lib/units";

export function PlannerSection() {
  const { t } = useTranslation();
  const st = useApp((s) => s.settings);
  const setSettings = useApp((s) => s.setSettings);
  const p = usePlanner();
  const firmware = useApp((s) => s.t?.firmware);
  const cls = useApp((s) => s.t?.class);
  const wpAlt = newWaypointAlt(st, firmware, cls);
  const u = useUnits();
  const altU = unitOf("alt", u);
  return (
    <Fold id="planning" title={t("map.planning")} summary={`${toDisplay("alt", wpAlt, u).toFixed(0)} ${altU} · ${t(FRAMES.find((f) => f.id === st.defaultFrame)?.key ?? "")}`}>
      <p className="px-3 pb-1 text-[10.5px] text-dim">{t("planner.appliesNew")}</p>
      <Row label={t("map.defaultAlt")}>
        <NumField value={toDisplay("alt", wpAlt, u)} digits={1} step={5} unit={altU} onCommit={(v) => setSettings(setNewWaypointAlt(fromDisplay("alt", v, u), firmware, cls))} />
      </Row>
      <Row label={t("planner.takeoffAlt")}>
        <NumField value={toDisplay("alt", st.takeoffAlt, u)} digits={1} step={5} unit={altU} onCommit={(v) => setSettings({ takeoffAlt: fromDisplay("alt", v, u) })} />
      </Row>
      <Row label={t("planner.frame")}>
        <select className="input w-40" value={st.defaultFrame} onChange={(e) => setSettings({ defaultFrame: Number(e.target.value) })}>
          {FRAMES.map((f) => (
            <option key={f.id} value={f.id}>
              {t(f.key)}
            </option>
          ))}
        </select>
      </Row>
      <Row label={t("planner.verifyHeight")} help={t("planner.verifyHelp")}>
        <div className="seg">
          <button data-on={p.verifyHeight} onClick={() => p.set({ verifyHeight: true })}>
            {t("common.on")}
          </button>
          <button data-on={!p.verifyHeight} onClick={() => p.set({ verifyHeight: false })}>
            {t("common.off")}
          </button>
        </div>
      </Row>
      <Row label={t("planner.spline")} help={t("planner.splineHelp")}>
        <div className="seg">
          <button data-on={!p.spline} onClick={() => p.set({ spline: false })}>
            {t("planner.types.straight")}
          </button>
          <button data-on={p.spline} onClick={() => p.set({ spline: true })}>
            {t("planner.types.spline")}
          </button>
        </div>
      </Row>
      <Row label={t("planner.holdS")}>
        <NumField value={p.holdS} digits={0} max={3600} unit="s" onCommit={(v) => p.set({ holdS: Math.round(v) })} />
      </Row>
      {!p.spline && (
        <Row label={t("planner.acceptRadius")} help={t("planner.acceptHelp")}>
          <NumField value={p.acceptRadius} digits={1} max={500} unit="m" onCommit={(v) => p.set({ acceptRadius: v })} />
        </Row>
      )}
      <Row label={t("planner.speed")} help={t("planner.speedHelp")}>
        <NumField value={toDisplay("speed", st.planSpeed, u)} digits={1} min={0.1} unit={unitOf("speed", u)} onCommit={(v) => setSettings({ planSpeed: fromDisplay("speed", v, u) })} />
      </Row>
      <ResetSection app={["defaultWpAlt", "subWpAlt", "takeoffAlt", "defaultFrame", "planSpeed"]} prefs={usePlanner} />
    </Fold>
  );
}
