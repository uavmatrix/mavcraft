// What UI plugins send while they run, beyond their own frames: shapes for
// their live map layers (`map.layer`), findings for the Plan airspace check
// (`plan.check`) and one automatic preflight item (`preflight.item`). The
// broker (pluginHost.ts) checks and fills this; the maps, the Plan check and
// the preflight list read it. A plugin that stops loses all of it at once.
import { create } from "zustand";
import type { Shape } from "./pluginContent";

/** How bad a Plan finding is: it blocks the route, needs care, or is for information. */
export type FindingLevel = "block" | "caution" | "info";
export const FINDING_LEVELS: FindingLevel[] = ["block", "caution", "info"];

export interface PlanFinding {
  level: FindingLevel;
  /** One line, shown in the check's list. */
  text: string;
  /** More, under it. */
  detail?: string;
  /** Where it is, to show on the map. */
  at?: { lat: number; lon: number } | null;
}

/** ok (green), bad (red), unknown (grey), like the built-in automatic items. */
export type PreflightLevel = "ok" | "bad" | "unknown";
export interface PluginPreflight {
  level: PreflightLevel;
  /** Short value at the right ("1 blocks the route"). */
  value: string;
  /** A line of detail ("ICAO API · 12 min ago"). */
  detail?: string;
  /** When the plugin reported it (ms). */
  at: number;
}

interface LiveState {
  /** "plugin/layer" -> its shapes and a version that changes with each set. */
  layers: Record<string, { shapes: Shape[]; v: number }>;
  /** Plugin id -> its findings for the plan as it was last sent (`plan` is that plan's key). */
  findings: Record<string, { plan: string; list: PlanFinding[] }>;
  /** Plugin id -> its preflight item. */
  preflight: Record<string, PluginPreflight>;
  /** Key of the plan plugins were last sent ("" when none). */
  planKey: string;
}

export const usePluginLive = create<LiveState>(() => ({ layers: {}, findings: {}, preflight: {}, planKey: "" }));

let version = 0;

export function setLiveLayer(key: string, shapes: Shape[]) {
  usePluginLive.setState((s) => ({ layers: { ...s.layers, [key]: { shapes, v: ++version } } }));
}

export function liveShapes(key: string): Shape[] {
  return usePluginLive.getState().layers[key]?.shapes ?? [];
}

/** Changes whenever a live layer's shapes do (part of a drawn layer's signature). */
export function liveVersion(key: string): number {
  return usePluginLive.getState().layers[key]?.v ?? 0;
}

export function setFindings(pluginId: string, plan: string, list: PlanFinding[]) {
  usePluginLive.setState((s) => ({ findings: { ...s.findings, [pluginId]: { plan, list } } }));
}

export function setPreflight(pluginId: string, item: PluginPreflight | null) {
  usePluginLive.setState((s) => {
    const preflight = { ...s.preflight };
    if (item) preflight[pluginId] = item;
    else delete preflight[pluginId];
    return { preflight };
  });
}

/** Everything one plugin sent goes (its last frame closed). */
export function dropPlugin(id: string) {
  const s = usePluginLive.getState();
  const layers = Object.fromEntries(Object.entries(s.layers).filter(([k]) => k.split("/")[0] !== id));
  if (Object.keys(layers).length === Object.keys(s.layers).length && !s.findings[id] && !s.preflight[id]) return;
  const findings = { ...s.findings };
  const preflight = { ...s.preflight };
  delete findings[id];
  delete preflight[id];
  usePluginLive.setState({ layers, findings, preflight });
}

/** Everything of the plugins not in `running` goes. */
export function keepOnly(running: Set<string>) {
  const s = usePluginLive.getState();
  const mine = (k: string) => running.has(k.split("/")[0]);
  const layers = Object.fromEntries(Object.entries(s.layers).filter(([k]) => mine(k)));
  const findings = Object.fromEntries(Object.entries(s.findings).filter(([k]) => running.has(k)));
  const preflight = Object.fromEntries(Object.entries(s.preflight).filter(([k]) => running.has(k)));
  if (Object.keys(layers).length !== Object.keys(s.layers).length || Object.keys(findings).length !== Object.keys(s.findings).length || Object.keys(preflight).length !== Object.keys(s.preflight).length)
    usePluginLive.setState({ layers, findings, preflight });
}

/** Plan findings for the plan with key `plan`, from every running plugin, worst first. */
export function findingsFor(plan: string, st = usePluginLive.getState()): (PlanFinding & { plugin: string })[] {
  const out: (PlanFinding & { plugin: string })[] = [];
  for (const [plugin, f] of Object.entries(st.findings)) if (f.plan === plan) for (const x of f.list) out.push({ ...x, plugin });
  return out.sort((a, b) => FINDING_LEVELS.indexOf(a.level) - FINDING_LEVELS.indexOf(b.level));
}

const str = (v: unknown, max: number) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, max) : "");
const coord = (v: unknown, lim: number) => typeof v === "number" && Number.isFinite(v) && Math.abs(v) <= lim;

/** A plugin's findings, checked: at most 50, known levels, one line each. */
export function cleanFindings(v: unknown): PlanFinding[] {
  if (!Array.isArray(v)) return [];
  const out: PlanFinding[] = [];
  for (const x of v.slice(0, 50)) {
    if (!x || typeof x !== "object") continue;
    const r = x as Record<string, unknown>;
    const level = FINDING_LEVELS.includes(r.level as FindingLevel) ? (r.level as FindingLevel) : null;
    const text = str(r.text, 200);
    if (!level || !text) continue;
    const at = r.at && typeof r.at === "object" ? (r.at as Record<string, unknown>) : null;
    out.push({
      level,
      text,
      ...(str(r.detail, 400) ? { detail: str(r.detail, 400) } : {}),
      at: at && coord(at.lat, 90) && coord(at.lon, 180) ? { lat: at.lat as number, lon: at.lon as number } : null,
    });
  }
  return out;
}

/** A plugin's preflight item, checked; null clears it. */
export function cleanPreflight(v: unknown, now = Date.now()): PluginPreflight | null {
  if (!v || typeof v !== "object") return null;
  const r = v as Record<string, unknown>;
  const level = (["ok", "bad", "unknown"] as const).find((l) => l === r.level);
  if (!level) return null;
  return { level, value: str(r.value, 60), ...(str(r.detail, 200) ? { detail: str(r.detail, 200) } : {}), at: now };
}

/** Inside a ring of [lat, lon] (even-odd). */
function inRing(r: [number, number][], lat: number, lon: number): boolean {
  let inside = false;
  for (let i = 0, j = r.length - 1; i < r.length; j = i++) {
    const [ay, ax] = r[i];
    const [by, bx] = r[j];
    if (ay > lat !== by > lat && lon < ((bx - ax) * (lat - ay)) / (by - ay) + ax) inside = !inside;
  }
  return inside;
}

/**
 * The live shape with a card (a description) under a click: a polygon it falls in (holes
 * excluded), or a line or point within `tol` screen pixels; the last drawn
 * (topmost) wins. `px` turns [lat, lon] into screen pixels.
 */
export function shapeAt(shapes: Shape[], at: [number, number], px: (ll: [number, number]) => { x: number; y: number }, tol = 8): Shape | null {
  const p = px(at);
  const near = (a: { x: number; y: number }, b: { x: number; y: number }) => {
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const t = dx || dy ? Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / (dx * dx + dy * dy))) : 0;
    return Math.hypot(a.x + t * dx - p.x, a.y + t * dy - p.y) <= tol;
  };
  for (let i = shapes.length - 1; i >= 0; i--) {
    const s = shapes[i];
    if (!s.body) continue;
    if (s.kind === "poly") {
      if (inRing(s.rings[0], at[0], at[1]) && !s.rings.slice(1).some((h) => inRing(h, at[0], at[1]))) return s;
    } else {
      const pts = s.rings[0].map(px);
      if (s.kind === "point" ? near(pts[0], pts[0]) : pts.some((q, k) => k > 0 && near(pts[k - 1], q))) return s;
    }
  }
  return null;
}
