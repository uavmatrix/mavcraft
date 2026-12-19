// A full-access plugin's program on its page (Plugins view): the red label,
// its state (running, restarts, why it waits), Start and Stop, and its log
// (what it writes to stderr). The core starts and stops it
// (src-tauri/plugin_native.rs); it runs with the user's full rights.
import { useState } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { Copy, Info, Play, Square, Terminal } from "lucide-react";
import { isMobile } from "../lib/platform";
import { errorText } from "../lib/actions";
import { useApp } from "../lib/store";
import { usePlugins, type Manifest } from "../lib/plugins";
import { emptyNative, startProgram, stopProgram, useNative, type NativeStatus } from "../lib/pluginNative";
import { FullAccessBadge } from "./PluginInstall";

function stateText(t: TFunction, st: NativeStatus): string {
  switch (st.state) {
    case "running":
      return st.pid ? t("plugins.native.state.runningPid", { pid: st.pid }) : t("plugins.native.state.running");
    case "retrying":
      return t("plugins.native.state.retrying", { s: Math.ceil((st.retryMs ?? 0) / 1000), n: st.attempts });
    case "held":
      return t(`plugins.native.held.${st.held ?? "off"}`);
    case "failed":
      return t("plugins.native.state.failed");
    default:
      return t(st.stopped ? "plugins.native.state.stoppedWait" : "plugins.native.state.stopped");
  }
}

export function PluginNative({ m, installed }: { m: Manifest; installed: boolean }) {
  const { t } = useTranslation();
  const st = useNative((s) => s.status[m.id]) ?? emptyNative(m.id);
  const safe = usePlugins((s) => !!s.state?.safe);
  const [busy, setBusy] = useState(false);
  if (!m.native) return null;
  if (isMobile) return <p className="text-[11.5px] text-muted">{t("plugins.native.desktopOnly")}</p>;
  const act = async (f: () => Promise<void>) => {
    setBusy(true);
    try {
      await f();
    } catch (e) {
      useApp.getState().toast("error", t("plugins.failed", { error: errorText(e) }));
    } finally {
      setBusy(false);
    }
  };
  const active = st.state === "running" || st.state === "retrying" || (st.state === "held" && !st.stopped);
  const tone = st.state === "running" ? "text-ok" : st.state === "failed" || st.state === "retrying" || st.held === "tampered" ? "text-bad" : st.state === "held" ? "text-warn" : "text-muted";
  return (
    <div className="flex flex-col gap-1.5 rounded-lg border-2 border-bad/70 bg-bad/6 p-2.5" data-testid="plugin-native">
      <div className="flex items-center gap-2 flex-wrap">
        <Terminal size={13} className="text-bad shrink-0" />
        <span className="text-[10px] font-semibold uppercase tracking-wider text-dim flex-1">{t("plugins.native.title")}</span>
        <FullAccessBadge small />
      </div>
      <div className="text-[11px] text-fg leading-snug">{t("plugins.fullAccessText")}</div>
      {safe && <div className="text-[11px] text-warn leading-snug" data-testid="native-safe">{t("plugins.native.safeStart")}</div>}
      {installed && (
        <div className="flex items-center gap-2">
          {active ? (
            <button className="btn h-7 px-3 text-xs inline-flex items-center gap-1 disabled:opacity-40" disabled={busy} onClick={() => void act(() => stopProgram(m.id))} data-testid="native-stop">
              <Square size={11} /> {t("plugins.native.stop")}
            </button>
          ) : (
            <button className="btn btn-primary h-7 px-3 text-xs inline-flex items-center gap-1 disabled:opacity-40" disabled={busy || safe} onClick={() => void act(() => startProgram(m.id))} data-testid="native-start">
              <Play size={11} /> {t("plugins.native.start")}
            </button>
          )}
          <span className={`text-[11px] leading-snug ${tone}`} data-testid="native-state">
            {stateText(t, st)}
          </span>
        </div>
      )}
      {installed && st.restarts > 0 && <div className="text-[10.5px] text-muted">{t("plugins.native.restarts", { n: st.restarts })}</div>}
      {st.error && st.state !== "running" && (
        <div className="text-[11px] text-bad leading-snug break-words" data-testid="native-error">
          {t("plugins.driver.lastError", { error: st.error })}
        </div>
      )}
      {st.state === "failed" && <div className="text-[10.5px] text-muted leading-snug">{t("plugins.native.failedHelp")}</div>}
      {installed && st.state === "running" && st.info && (st.info.lines.length > 0 || st.info.copy.length > 0) && <ProgramInfo info={st.info} />}
      {st.logs.length > 0 && (
        <details className="text-[10.5px] text-dim" open={st.state !== "running"}>
          <summary className="cursor-pointer">{t("plugins.native.log")}</summary>
          <pre className="font-mono whitespace-pre-wrap break-words mt-1 max-h-40 overflow-auto" data-testid="native-log">
            {st.logs.slice(-50).join("\n")}
          </pre>
        </details>
      )}
      <div className="text-[10.5px] text-dim leading-snug">{t("plugins.native.rules")}</div>
    </div>
  );
}

/** What the program says about itself (`status.set`): plain lines, and copy buttons whose text (a client configuration, maybe with a token) is never shown. */
function ProgramInfo({ info }: { info: NonNullable<NativeStatus["info"]> }) {
  const { t } = useTranslation();
  const copy = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      useApp.getState().toast("ok", t("agent.copied"));
    } catch {
      useApp.getState().toast("error", t("agent.copyFailed"));
    }
  };
  return (
    <div className="flex flex-col gap-1 rounded-md border border-line bg-panel/60 p-2" data-testid="native-info">
      <div className="flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-wider text-dim">
        <Info size={11} /> {t("plugins.native.info")}
      </div>
      {info.lines.map((l, i) => (
        <div key={i} className="text-[11px] text-fg leading-snug break-words font-mono">
          {l}
        </div>
      ))}
      {info.copy.length > 0 && (
        <div className="flex flex-wrap gap-1.5 pt-0.5">
          {info.copy.map((c, i) => (
            <button key={i} className="btn h-6 px-2 text-[11px] inline-flex items-center gap-1" onClick={() => void copy(c.text)} data-testid="native-copy">
              <Copy size={11} /> {c.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
