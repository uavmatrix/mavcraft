// Top bar chip for agent control jobs (lib/agentControl.ts) and flying
// plugins' jobs (lib/pluginFlight.ts): shows while an outside AI agent or a
// plugin has a job waiting for approval or running, and opens a card per job
// with Approve / Reject and Stop. A job that waits for the operator opens
// the card by itself. A plugin's job is named "<plugin> flying <drone>".
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { Bot, Check, Square, X } from "lucide-react";
import { approveJob, isLive, stopJobs, useAgent, useAgentPrefs, type AgentJob } from "../lib/agentControl";
import { useApp } from "../lib/store";
import { errorText } from "../lib/actions";
import { approvePluginJob, stopPluginJobs, usePluginFlight } from "../lib/pluginFlight";
import { pluginManifest, pluginName } from "../lib/plugins";

/** A job in the card: the Agent MCP's (plugin null) or a plugin's. */
interface ChipJob {
  key: string;
  plugin: string | null;
  job: AgentJob;
}

const approveOf = (c: ChipJob, ok: boolean) => (c.plugin ? approvePluginJob(c.plugin, c.job.id, ok) : approveJob(c.job.id, ok));
const stopOf = (c: ChipJob) => (c.plugin ? stopPluginJobs(c.plugin, c.job.id) : stopJobs(c.job.id));

/** "<plugin> flying <drone>". */
function pluginFlying(t: TFunction, c: ChipJob) {
  const m = c.plugin ? pluginManifest(c.plugin) : null;
  return t("pluginFlight.flying", { plugin: m ? pluginName(m) : c.plugin, drone: c.job.vehicles.map((v) => v.label).join(", ") });
}

/** Finished jobs stay in the card this long, so the outcome can be read. */
const KEEP_MS = 60_000;

function recent(jobs: ChipJob[], now: number) {
  return jobs.filter(({ job: j }) => isLive(j) || now - (j.created_ms + (j.events.at(-1)?.t_ms ?? 0)) < KEEP_MS);
}

export function AgentChip() {
  const { t } = useTranslation();
  const enabled = useAgentPrefs((s) => s.enabled);
  const mcpJobs = useAgent((s) => s.jobs);
  const pluginJobs = usePluginFlight((s) => s.jobs);
  const jobs = useMemo<ChipJob[]>(
    () => [
      // The Agent MCP's jobs while it is on; a plugin's always (its own switch is the plugin's).
      ...(enabled ? mcpJobs.map((job) => ({ key: `mcp#${job.id}`, plugin: null, job })) : []),
      ...pluginJobs.map((p) => ({ key: `${p.plugin}#${p.job.id}`, plugin: p.plugin, job: p.job })),
    ],
    [enabled, mcpJobs, pluginJobs],
  );
  const [open, setOpen] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const box = useRef<HTMLDivElement>(null);
  const waiting = jobs.filter((j) => j.job.status === "awaiting_approval");
  const running = jobs.filter((j) => j.job.status === "running");
  const shown = recent(jobs, now);

  // A new job waiting for approval: open the card and say so once.
  const seen = useRef(new Set<string>());
  useEffect(() => {
    for (const c of waiting) {
      if (seen.current.has(c.key)) continue;
      seen.current.add(c.key);
      setOpen(true);
      const what = c.job.purpose || c.job.steps.join(", ");
      const m = c.plugin ? pluginManifest(c.plugin) : null;
      useApp.getState().toast("warn", c.plugin ? t("pluginFlight.needsApproval", { plugin: m ? pluginName(m) : c.plugin, what }) : t("agentJobs.needsApproval", { what }));
    }
  }, [waiting, t]);
  useEffect(() => {
    if (!shown.length) return;
    const id = setInterval(() => setNow(Date.now()), 5000);
    return () => clearInterval(id);
  }, [shown.length]);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => !box.current?.contains(e.target as Node) && setOpen(false);
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    window.addEventListener("pointerdown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("pointerdown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [open]);

  if (!shown.length) return null;
  const tone = waiting.length ? "ring-1 ring-warn/70 bg-warn/15" : running.length ? "ring-1 ring-primary/60" : "";
  const label = waiting.length
    ? t("agentJobs.chipWaiting", { count: waiting.length })
    : running.length === 1 && running[0].plugin
      ? pluginFlying(t, running[0])
      : running.length
        ? t("agentJobs.chipRunning", { count: running.length })
        : t("agentJobs.chipDone");
  const stopAll = () => Promise.all([enabled ? stopJobs() : Promise.resolve(0), pluginJobs.length ? stopPluginJobs() : Promise.resolve(0)]);
  return (
    <div ref={box} className="relative" data-testid="agent-chip">
      <button
        type="button"
        aria-expanded={open}
        title={t("agentJobs.chipTitle")}
        onClick={() => setOpen(!open)}
        className={`inline-flex items-center gap-1.5 h-[22px] px-2 rounded-[5px] bg-raised text-xs whitespace-nowrap hover:bg-line ${tone}`}
      >
        <Bot size={12} className={waiting.length ? "text-warn" : "text-primary"} />
        {label}
      </button>
      {open && (
        <div className="absolute end-0 top-full mt-1.5 w-[320px] max-h-[70vh] overflow-auto panel p-2 shadow-[0_12px_32px_rgba(0,0,0,.5)] z-50 flex flex-col gap-2" role="dialog" aria-label={t("agentJobs.title")}>
          <div className="flex items-center justify-between px-1">
            <span className="text-[10.5px] font-semibold uppercase tracking-wider text-dim">{t("agentJobs.title")}</span>
            {running.length + waiting.length > 1 && (
              <button className="btn h-6 px-2 text-xs text-bad" onClick={() => void stopAll().catch(() => {})}>
                <Square size={11} />
                {t("agentJobs.stopAll")}
              </button>
            )}
          </div>
          {shown.map((c) => (
            <JobCard key={c.key} c={c} />
          ))}
        </div>
      )}
    </div>
  );
}

function JobCard({ c }: { c: ChipJob }) {
  const { t } = useTranslation();
  const job = c.job;
  const [busy, setBusy] = useState(false);
  const act = (p: Promise<unknown>) => {
    setBusy(true);
    p.catch((e) => useApp.getState().toast("error", errorText(e))).finally(() => setBusy(false));
  };
  const last = [...job.events].reverse().find((e) => e.code !== "step_done" && e.code !== "expect_met");
  const tone =
    job.status === "awaiting_approval" ? "text-warn" : job.status === "running" ? "text-primary" : job.status === "done" ? "text-ok" : job.status === "overridden" ? "text-dim" : "text-bad";
  return (
    <div className="rounded-md border border-line bg-raised/50 p-2 text-xs flex flex-col gap-1" data-testid="agent-job">
      <div className="flex items-center justify-between gap-2">
        <b className="truncate">{job.purpose || t("agentJobs.untitled", { id: job.id })}</b>
        <span className={`shrink-0 font-semibold ${tone}`}>{t(`agentJobs.status.${job.status}`)}</span>
      </div>
      {c.plugin ? (
        <div className="text-warn font-semibold truncate" data-testid="plugin-job-who">
          {pluginFlying(t, c)}
        </div>
      ) : (
        <div className="text-dim truncate">{job.vehicles.map((v) => v.label).join(", ")}</div>
      )}
      <ol className="list-decimal ps-4 text-muted">
        {job.steps.map((s, i) => (
          <li key={i} className={job.status === "running" && i === job.step ? "text-fg font-semibold" : ""}>
            {s}
          </li>
        ))}
      </ol>
      {last && <div className="text-dim leading-snug">{last.text}</div>}
      {job.status === "awaiting_approval" && (
        <div className="flex gap-1.5 pt-1">
          <button className="btn btn-primary h-7 flex-1" disabled={busy} onClick={() => act(approveOf(c, true))}>
            <Check size={12} />
            {t("agentJobs.approve")}
          </button>
          <button className="btn h-7 flex-1" disabled={busy} onClick={() => act(approveOf(c, false))}>
            <X size={12} />
            {t("agentJobs.reject")}
          </button>
        </div>
      )}
      {job.status === "running" && (
        <button className="btn h-7 text-bad" disabled={busy} onClick={() => act(stopOf(c))}>
          <Square size={11} />
          {t("agentJobs.stop")}
        </button>
      )}
    </div>
  );
}
