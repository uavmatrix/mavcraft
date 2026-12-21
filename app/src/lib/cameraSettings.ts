// Camera settings from the camera's definition file (ISO, shutter speed,
// white balance, formats...) and its storage. The core loads the file, reads
// and writes the values and says which settings and choices apply now; this
// file polls that while the settings are open, and holds the pure helpers the
// panel uses to show values.
import { useEffect, useState } from "react";
import { core, inTauri, type CameraSetting, type CameraSettingsView, type CameraStorage, type CameraValue, type PartRef } from "./core";
import { errorText } from "./actions";
import { guard } from "./safety";
import { useApp } from "./store";
import { isolate } from "./bidi";

/** How often the open settings refresh. */
export const SETTINGS_POLL_MS = 600;

/** The settings of `part`, polled while `open`. Null until the first answer. */
export function useCameraSettings(part: PartRef | null, open: boolean): CameraSettingsView | null {
  const [view, setView] = useState<CameraSettingsView | null>(null);
  const comp = part?.comp;
  const device = part?.device;
  useEffect(() => {
    setView(null);
    if (!open || comp === undefined || device === undefined || !inTauri) return;
    let alive = true;
    let last = "";
    const poll = async () => {
      try {
        const v = await core.cameraSettings({ comp, device });
        const json = JSON.stringify(v);
        // Identical answers don't re-render.
        if (alive && json !== last) {
          last = json;
          setView(v);
        }
      } catch {
        // The camera went away: keep what was shown.
      }
    };
    void poll();
    const id = setInterval(() => void poll(), SETTINGS_POLL_MS);
    return () => {
      alive = false;
      clearInterval(id);
    };
  }, [open, comp, device]);
  return view;
}

/** Equal as the camera sees it (floats to 32-bit precision). */
export function sameValue(a: CameraValue | null | undefined, b: CameraValue | null | undefined): boolean {
  if (a === null || a === undefined || b === null || b === undefined) return false;
  if (typeof a === "number" && typeof b === "number") return a === b || Math.abs(a - b) <= 1e-6 * Math.max(Math.abs(a), Math.abs(b), 1e-3);
  return a === b;
}

/** Index of the current value among the setting's choices, or -1. */
export function optionIndex(s: CameraSetting, v: CameraValue | null = s.value): number {
  return s.options.findIndex((o) => sameValue(o.value, v));
}

/** A number for a slider: on its step from the minimum, within the limits. */
export function snap(v: number, s: Pick<CameraSetting, "min" | "max" | "step">): number {
  const lo = s.min ?? -Infinity;
  const hi = s.max ?? Infinity;
  let x = Math.min(hi, Math.max(lo, v));
  if (s.step && s.step > 0) {
    const base = Number.isFinite(lo) ? lo : 0;
    x = base + Math.round((x - base) / s.step) * s.step;
    x = Math.min(hi, Math.max(lo, x));
  }
  // Drop float noise (0.1 + 0.2).
  return Number(x.toFixed(9));
}

/** A value as shown: a choice's label, a number with the file's decimals, or the text. */
export function showValue(s: CameraSetting, v: CameraValue | null = s.value): string {
  if (v === null) return "—";
  const i = optionIndex(s, v);
  if (i >= 0) return s.options[i].label;
  if (typeof v === "string") return v;
  if (s.decimals !== null) {
    const t = v.toFixed(s.decimals);
    return v > 0 && (s.min ?? 0) < 0 ? `+${t}` : t;
  }
  return String(Number(v.toFixed(6)));
}

/** MiB as "512 MB", "12.4 GB" or "1.9 TB". */
export function fmtSize(mib: number): string {
  if (!Number.isFinite(mib) || mib < 0) return "—";
  if (mib < 1024) return isolate(`${Math.round(mib)} MB`);
  const gib = mib / 1024;
  if (gib < 1024) return isolate(`${gib < 100 ? gib.toFixed(1) : Math.round(gib)} GB`);
  return `${(gib / 1024).toFixed(1)} TB`;
}

/** Share of a storage in use, 0..1 (0 when unknown). */
export function usedShare(s: CameraStorage): number {
  if (!(s.total > 0)) return 0;
  return Math.min(1, Math.max(0, (s.total - s.available) / s.total));
}

/** Change a setting; errors become a toast. Resolves true when the camera took it. */
export async function setSetting(part: PartRef, name: string, value: CameraValue): Promise<boolean> {
  try {
    return await guard({ kind: "camera" }, () => core.cameraSet(part, name, value));
  } catch (e) {
    useApp.getState().toast("error", errorText(e));
    return false;
  }
}

/** Erase a storage, after the operator confirms. */
export async function formatStorage(part: PartRef, s: CameraStorage, name: string): Promise<boolean> {
  try {
    return await guard({ kind: "formatStorage", name }, () => core.cameraFormat(part, s.id));
  } catch (e) {
    useApp.getState().toast("error", errorText(e));
    return false;
  }
}
