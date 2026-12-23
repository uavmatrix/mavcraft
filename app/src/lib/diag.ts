// Diagnostics: crash note, UI errors into the app log, and the support bundle.
// Nothing here sends data anywhere; the bundle is saved where the user picks.
import { invoke } from "./vehicleInvoke";
import { create } from "zustand";
import { inTauri } from "./core";

export interface DiagStatus {
  log_dir: string | null;
  crashes: number;
  unseen_crash: boolean;
  /** Detailed (debug) logging is on. */
  verbose?: boolean;
  /** RUST_LOG sets the level; the switch does nothing. */
  forced?: boolean;
  /** Warnings and errors logged since the app started. */
  warnings?: number;
  errors?: number;
}

export const useDiag = create<{ status: DiagStatus | null }>(() => ({ status: null }));

export async function refreshDiag() {
  if (!inTauri) return;
  try {
    useDiag.setState({ status: await invoke<DiagStatus>("diag_status") });
  } catch {
    /* older core: no diagnostics */
  }
}

export async function ackCrash() {
  if (!inTauri) return;
  await invoke("diag_ack_crash").catch(() => {});
  await refreshDiag();
}

/** Turn detailed logging on or off (kept across restarts). */
export async function setVerbose(on: boolean) {
  if (!inTauri) return;
  await invoke("diag_set_verbose", { on }).catch(() => {});
  await refreshDiag();
}

/** The newest app log lines, oldest first. */
export async function recentLog(limit = 300): Promise<string[]> {
  if (!inTauri) return [];
  try {
    return await invoke<string[]>("diag_recent", { limit });
  } catch {
    return [];
  }
}

export type LogLevel = "error" | "warn" | "info" | "debug";

/**
 * Write a line to the app log under `app::<area>` (e.g. "video", "map").
 * State changes at info/warn, chatty detail at debug (only kept when the user
 * turns on Detailed logging). Rate limited by the core; never throws.
 */
export function logUi(area: string, level: LogLevel, message: string) {
  if (!inTauri) return;
  void invoke("diag_log", { level, area, message: scrubText(message).slice(0, 4000) }).catch(() => {});
}

/** `rtsp://user:pass@host` → `rtsp://user:(removed)@host`, and `password=x` → `password=(removed)`, also in JSON. */
export function scrubText(text: string): string {
  return text
    .replace(/(\b[a-z][a-z0-9+.-]*:\/\/)([^\s/:@"']*):([^\s/@"']*)@/gi, "$1$2:(removed)@")
    .replace(/\b(password|passwd|pwd|token|secret|apikey)("\s*:\s*)"(?:[^"\\]|\\.)*"?/gi, '$1$2"(removed)"')
    .replace(/\b(password|passwd|pwd|token|secret|apikey)(\s*[=:]\s*)[^\s&,;"]+/gi, "$1$2(removed)");
}

/** Write a UI error into the app log (best effort, never throws). */
export function reportUiError(message: string, stack?: string | null) {
  if (!inTauri) return;
  void invoke("diag_ui_error", { message: scrubText(message).slice(0, 2000), stack: stack?.slice(0, 8000) ?? null }).catch(() => {});
}

/** Uncaught errors and rejections go into the app log too. Call once per window. */
export function catchUiErrors() {
  window.addEventListener("error", (e) => reportUiError(e.message, e.error instanceof Error ? e.error.stack : null));
  window.addEventListener("unhandledrejection", (e) => {
    const r = e.reason;
    reportUiError(reasonText(r), r instanceof Error ? r.stack : null);
  });
  // console.error from libraries and our own catch blocks lands in the log too.
  const original = console.error.bind(console);
  console.error = (...args: unknown[]) => {
    original(...args);
    logUi("ui", "error", args.map((a) => (a instanceof Error ? (a.stack ?? a.message) : typeof a === "string" ? a : safeJson(a))).join(" "));
  };
}

/** What a promise was rejected with: the core's errors are plain objects (`{code, detail}`). */
export function reasonText(r: unknown): string {
  if (r instanceof Error) return r.message;
  return typeof r === "string" ? r : safeJson(r);
}

function safeJson(v: unknown): string {
  try {
    return JSON.stringify(v) ?? String(v);
  } catch {
    return String(v);
  }
}

/** Local-storage keys that hold the user's settings (all `mavcraft.*` entries). */
export function collectSettings(): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i);
    if (!k || !k.startsWith("mavcraft.")) continue;
    const raw = localStorage.getItem(k) ?? "";
    try {
      out[k] = JSON.parse(raw);
    } catch {
      out[k] = raw;
    }
  }
  return out;
}

/** Ask where to save, then write the bundle. Resolves to the path, or null if cancelled. */
export function saveBundle(diagnostics: string, includeFlight: boolean): Promise<string | null> {
  return invoke<string | null>("diag_save_bundle", { diagnostics, settings: collectSettings(), includeFlight });
}
