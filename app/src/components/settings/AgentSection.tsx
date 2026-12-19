// App › Plugins › Limits for flying plugins: the pilot's ceiling for every
// plugin that flies through the command gate and supervisor, the Agent MCP
// plugin (outside AI agents) included (lib/agentControl.ts). Each drone a
// plugin may fly is allowed on that plugin's page under Flight access.
import { useTranslation } from "react-i18next";
import { ShieldCheck } from "lucide-react";
import { AGENT_DOCS } from "../../lib/docs";
import { LIMIT_RANGES, applyLimits, useAgentPrefs } from "../../lib/agentControl";
import { Row, SectionTitle } from "../ParamControls";
import { NumField } from "./NumField";
import { ReadMore } from "../ReadMore";

export function FlyingLimitsSection() {
  const { t } = useTranslation();
  const p = useAgentPrefs();
  const set = (patch: Partial<typeof p>) => {
    p.set(patch);
    void applyLimits().catch(() => {});
  };
  return (
    <div data-flying-limits>
      <SectionTitle>{t("agent.limitsTitle")}</SectionTitle>
      <div className="mx-3 mb-1.5 flex gap-2 rounded-md border border-line bg-raised/60 px-2.5 py-2 text-xs text-muted leading-relaxed">
        <ShieldCheck size={14} className="mt-0.5 shrink-0 text-ok" />
        <span>{t("agent.limitsNote")}</span>
      </div>
      <Row label={t("agent.maxAlt")}>
        <NumField value={p.maxAltM} min={LIMIT_RANGES.maxAltM[0]} max={LIMIT_RANGES.maxAltM[1]} digits={0} unit="m" onCommit={(v) => set({ maxAltM: v })} />
      </Row>
      <Row label={t("agent.maxRadius")}>
        <NumField value={p.maxRadiusM} min={LIMIT_RANGES.maxRadiusM[0]} max={LIMIT_RANGES.maxRadiusM[1]} digits={0} unit="m" onCommit={(v) => set({ maxRadiusM: v })} />
      </Row>
      <Row label={t("agent.maxSpeed")}>
        <NumField value={p.maxSpeedMS} min={LIMIT_RANGES.maxSpeedMS[0]} max={LIMIT_RANGES.maxSpeedMS[1]} digits={1} unit="m/s" onCommit={(v) => set({ maxSpeedMS: v })} />
      </Row>
      <Row label={t("agent.minBattery")} help={t("agent.minBatteryHelp")}>
        <NumField value={p.minBatteryPct} min={LIMIT_RANGES.minBatteryPct[0]} max={LIMIT_RANGES.minBatteryPct[1]} digits={0} unit="%" onCommit={(v) => set({ minBatteryPct: v })} />
      </Row>
      <Row label={t("agent.maxTilt")}>
        <NumField value={p.maxTiltDeg} min={LIMIT_RANGES.maxTiltDeg[0]} max={LIMIT_RANGES.maxTiltDeg[1]} digits={0} unit="°" onCommit={(v) => set({ maxTiltDeg: v })} />
      </Row>
      <Row label={t("agent.maxJob")}>
        <NumField value={p.maxJobS / 60} min={1} max={LIMIT_RANGES.maxJobS[1] / 60} digits={0} unit="min" onCommit={(v) => set({ maxJobS: Math.round(v * 60) })} />
      </Row>
      <div className="px-3 pb-2">
        <ReadMore url={AGENT_DOCS} />
      </div>
    </div>
  );
}
