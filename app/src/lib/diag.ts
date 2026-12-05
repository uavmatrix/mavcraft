// Diagnostics: crash note, UI errors into the app log, and the support bundle.
// Nothing here sends data anywhere; the bundle is saved where the user picks.
import { invoke } from "@tauri-apps/api/core";
import { create } from "zustand";
import { inTauri } from "./core";

export interface DiagStatus {
  log_dir: string | null;
  crashes: number;
  unseen_crash: boolean;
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

/** Write a UI error into the app log (best effort, never throws). */
export function reportUiError(message: string, stack?: string | null) {
  if (!inTauri) return;
  void invoke("diag_ui_error", { message: message.slice(0, 2000), stack: stack?.slice(0, 8000) ?? null }).catch(() => {});
}

/** Uncaught errors and rejections go into the app log too. Call once per window. */
export function catchUiErrors() {
  window.addEventListener("error", (e) => reportUiError(e.message, e.error instanceof Error ? e.error.stack : null));
  window.addEventListener("unhandledrejection", (e) => {
    const r = e.reason;
    reportUiError(r instanceof Error ? r.message : String(r), r instanceof Error ? r.stack : null);
  });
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
