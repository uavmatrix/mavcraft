// Export from the log windows: the App log (the lines shown, or the whole log
// file) and the Messages panel (the rows shown, as text or CSV). A native save
// dialog opens in the folder used last time.
import { invoke } from "@tauri-apps/api/core";
import i18n from "../i18n";
import { inTauri } from "./core";
import { levelOf, type LogRow } from "./messageLog";
import { useApp } from "./store";

const DIR_KEY = "mavcraft.exportDir";

function lastDir(): string | null {
  try {
    return localStorage.getItem(DIR_KEY);
  } catch {
    return null;
  }
}

/** The folder a saved file is in ("C:\a\b.txt" → "C:\a", "/a/b.txt" → "/a"). */
export function parentDir(path: string): string | null {
  const i = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  return i > 0 ? path.slice(0, i) : null;
}

function remember(path: string | null) {
  const dir = path ? parentDir(path) : null;
  if (!dir) return;
  try {
    localStorage.setItem(DIR_KEY, dir);
  } catch {
    /* ignore */
  }
}

/** "20261211-154734" in local time, for file names. */
export function fileStamp(ms = Date.now()): string {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/** "2026-12-11 15:47:34" in local time. */
export function localTime(ms: number): string {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

async function saved(p: Promise<string | null>): Promise<string | null> {
  const toast = useApp.getState().toast;
  try {
    const path = await p;
    if (path) {
      remember(path);
      toast("ok", i18n.t("appLog.exported", { path }));
    }
    return path;
  } catch (e) {
    toast("error", i18n.t("appLog.exportFailed", { error: String(e) }));
    return null;
  }
}

/** Save text through a save dialog. Resolves to the path, or null if cancelled. */
export function exportText(name: string, text: string): Promise<string | null> {
  if (!inTauri) return Promise.resolve(null);
  return saved(invoke<string | null>("text_export", { name, dir: lastDir(), text }));
}

/** Save a copy of the whole app log file. */
export function exportAppLogFile(): Promise<string | null> {
  if (!inTauri) return Promise.resolve(null);
  return saved(invoke<string | null>("diag_export_log", { dir: lastDir() }));
}

/** One value for a CSV cell: quoted when it holds a comma, quote or line break. */
export function csvCell(v: string | number): string {
  const s = String(v);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

type VehicleName = (sysid: number) => string;

const HEAD = ["time", "first", "count", "level", "severity", "source", "vehicle", "text"];

function fields(r: LogRow, name: VehicleName) {
  return [
    localTime(r.last),
    localTime(r.first),
    r.count,
    levelOf(r.item.severity),
    r.item.severity,
    r.item.source,
    r.item.sysid !== null ? name(r.item.sysid) : "",
    r.item.detail ? `${r.item.text} (${r.item.detail})` : r.item.text,
  ] as const;
}

/** Message rows (newest first, as listed) as CSV, oldest first. */
export function messagesCsv(rows: readonly LogRow[], name: VehicleName): string {
  const out = [HEAD.join(",")];
  for (let i = rows.length - 1; i >= 0; i--) out.push(fields(rows[i], name).map(csvCell).join(","));
  return out.join("\r\n") + "\r\n";
}

/** Message rows as plain text, oldest first: "time LEVEL source [vehicle] text ×count". */
export function messagesText(rows: readonly LogRow[], name: VehicleName): string {
  const out: string[] = [];
  for (let i = rows.length - 1; i >= 0; i--) {
    const [time, , count, level, , source, vehicle, text] = fields(rows[i], name);
    out.push(`${time} ${level.toUpperCase().padEnd(8)} ${source.padEnd(9)} ${vehicle ? `[${vehicle}] ` : ""}${text}${count > 1 ? ` ×${count}` : ""}`);
  }
  return out.join("\n") + "\n";
}
