// App drawer › Agent control: lets outside AI agents (Claude Code, Claude
// Desktop, any MCP client) on this computer read the fleet and fly
// simulators through MavCraft's checks (lib/agentControl.ts). Off by default.
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Bot, Copy, KeyRound, ShieldCheck } from "lucide-react";
import { inTauri } from "../../lib/core";
import { useFleet, vehicleName } from "../../lib/fleet";
import { useApp } from "../../lib/store";
import { AGENT_DOCS } from "../../lib/docs";
import {
  AGENT_LEVELS,
  LIMIT_RANGES,
  applyAgent,
  claudeCodeCommand,
  httpConfig,
  newAgentToken,
  stdioConfig,
  useAgent,
  useAgentPrefs,
  vehicleKey,
  type AgentLevel,
} from "../../lib/agentControl";
import { Row, SectionTitle } from "../ParamControls";
import { NumField } from "./NumField";
import { ReadMore } from "../ReadMore";
import { MCP_ID, usePlugins } from "../../lib/plugins";
import { FliesBadge } from "../PluginInstall";
import { openPluginPage } from "./PluginsSection";

async function copy(text: string, done: string, failed: string) {
  try {
    await navigator.clipboard.writeText(text);
    // Never echo the text: it can hold the token.
    useApp.getState().toast("ok", done);
  } catch {
    useApp.getState().toast("error", failed);
  }
}

/** Agent control comes from the Agent MCP plugin (plugins/mcp): without it, only the way to install it. */
export function AgentSection() {
  const { t } = useTranslation();
  const runs = usePlugins((s) => !!s.state?.installed.find((p) => p.id === MCP_ID)?.runs);
  if (!runs)
    return (
      <div data-agent-section data-agent-plugin="missing">
        <SectionTitle>{t("agent.section")}</SectionTitle>
        <div className="mx-3 mb-1.5 flex flex-col gap-1.5 rounded-md border border-line bg-raised/60 px-2.5 py-2 text-xs text-muted leading-relaxed">
          <span className="flex items-center gap-1.5">
            <Bot size={13} className="text-primary shrink-0" />
            <span className="flex-1">{t("plugins.mcp.needPlugin")}</span>
            <FliesBadge small />
          </span>
          <button className="btn h-7 px-2.5 text-xs self-start" onClick={() => openPluginPage(MCP_ID)} data-testid="agent-get-plugin">
            {t("plugins.mcp.getPlugin")}
          </button>
        </div>
      </div>
    );
  return <AgentControls />;
}

function AgentControls() {
  const { t } = useTranslation();
  const p = useAgentPrefs();
  const status = useAgent((s) => s.status);
  const vehicles = useFleet((s) => s.vehicles);
  const [busy, setBusy] = useState(false);

  const set = (patch: Partial<typeof p>) => {
    p.set(patch);
    setBusy(true);
    void applyAgent()
      .catch(() => {})
      .finally(() => setBusy(false));
  };
  useEffect(() => {
    if (inTauri && !status) void applyAgent().catch(() => {});
  }, [status]);

  const on = p.enabled;
  const levelLabel = (l: AgentLevel) => t(`agent.level.${l}`);
  const exe = status?.exe ?? "mavcraft";
  const copied = t("agent.copied");
  const copyFailed = t("agent.copyFailed");

  return (
    <div data-agent-section>
      <SectionTitle>{t("agent.section")}</SectionTitle>
      <p className="mx-3 mb-1 flex items-center gap-1.5 text-[10.5px] text-dim">
        <span className="flex-1">{t("plugins.mcp.fromPlugin")}</span>
        <FliesBadge small />
      </p>
      <div className="mx-3 mb-1.5 flex gap-2 rounded-md border border-line bg-raised/60 px-2.5 py-2 text-xs text-muted leading-relaxed">
        <ShieldCheck size={14} className="mt-0.5 shrink-0 text-ok" />
        <span>{t("agent.note")}</span>
      </div>
      <Row label={t("agent.enable")} help={t("agent.enableHelp")}>
        <div className="seg">
          <button data-on={on} onClick={() => set({ enabled: true })} data-testid="agent-on">
            {t("common.on")}
          </button>
          <button data-on={!on} onClick={() => set({ enabled: false })}>
            {t("common.off")}
          </button>
        </div>
      </Row>
      {on && (
        <p className="px-3 py-1 text-[11px] num" data-testid="agent-status">
          {busy ? (
            <span className="text-dim">…</span>
          ) : status?.error ? (
            <span className="text-bad">{t("agent.statusError", { error: status.error })}</span>
          ) : status?.running ? (
            <span className="text-ok">{t("agent.statusRunning", { address: `127.0.0.1:${status.port}` })}</span>
          ) : (
            <span className="text-dim">{t("agent.statusStopped")}</span>
          )}
        </p>
      )}
      <Row label={t("agent.defaultLevel")} help={t("agent.defaultLevelHelp")}>
        <div className="seg">
          {(["read", "supervised", "autonomous"] as AgentLevel[]).map((l) => (
            <button key={l} data-on={p.defaultLevel === l} onClick={() => set({ defaultLevel: l })}>
              {levelLabel(l)}
            </button>
          ))}
        </div>
      </Row>
      {vehicles.length > 0 && (
        <div className="px-3 py-1.5 border-b border-line/60">
          <div className="text-sm mb-1">{t("agent.perVehicle")}</div>
          {vehicles.map((v) => {
            const key = vehicleKey(v.sysid, v.link);
            const own = p.levels[key];
            return (
              <div key={key} className="flex items-center justify-between gap-2 py-0.5 text-xs">
                <span className="truncate">
                  {vehicleName(v.sysid)} <span className="text-dim num">#{v.sysid}</span>
                </span>
                <select
                  className="input h-6 text-xs"
                  aria-label={t("agent.levelFor", { name: vehicleName(v.sysid) })}
                  value={own ?? "default"}
                  onChange={(e) => {
                    const levels = { ...p.levels };
                    if (e.target.value === "default") delete levels[key];
                    else levels[key] = e.target.value as AgentLevel;
                    set({ levels });
                  }}
                >
                  <option value="default">{t("agent.useDefault", { level: levelLabel(p.defaultLevel) })}</option>
                  {AGENT_LEVELS.map((l) => (
                    <option key={l} value={l}>
                      {levelLabel(l)}
                    </option>
                  ))}
                </select>
              </div>
            );
          })}
        </div>
      )}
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
      <Row label={t("agent.port")} help={t("agent.portHelp")}>
        <NumField value={p.port} min={1024} max={65535} digits={0} width="w-20" onCommit={(v) => set({ port: Math.round(v) })} />
      </Row>
      {on && status?.running && (
        <div className="px-3 py-2 flex flex-col gap-1.5">
          <div className="text-sm flex items-center gap-1.5">
            <Bot size={13} />
            {t("agent.connect")}
          </div>
          <p className="text-[11px] text-dim leading-relaxed">{t("agent.connectHelp")}</p>
          <div className="flex flex-wrap gap-1.5">
            <button className="btn h-7 px-2 text-xs" onClick={() => void copy(claudeCodeCommand(exe), copied, copyFailed)}>
              <Copy size={12} />
              {t("agent.copyClaudeCode")}
            </button>
            <button className="btn h-7 px-2 text-xs" onClick={() => void copy(stdioConfig(exe), copied, copyFailed)}>
              <Copy size={12} />
              {t("agent.copyDesktop")}
            </button>
            {status.token && status.port && (
              <button className="btn h-7 px-2 text-xs" onClick={() => void copy(httpConfig(status.port!, status.token!), copied, copyFailed)}>
                <Copy size={12} />
                {t("agent.copyHttp")}
              </button>
            )}
            <button
              className="btn h-7 px-2 text-xs"
              title={t("agent.newTokenHelp")}
              onClick={() =>
                void newAgentToken().then(
                  () => useApp.getState().toast("ok", t("agent.newTokenDone")),
                  () => {},
                )
              }
            >
              <KeyRound size={12} />
              {t("agent.newToken")}
            </button>
          </div>
        </div>
      )}
      <div className="px-3 pb-2">
        <ReadMore url={AGENT_DOCS} />
      </div>
    </div>
  );
}
