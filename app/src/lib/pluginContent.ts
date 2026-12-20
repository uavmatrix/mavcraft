// What packs (and other plugins) bring as data, applied to the app: colour
// themes, HUD layouts, map layers, preflight checklist items and Lua scripts
// for the flight controller. Nothing here runs plugin code: files are read by
// the core (plugin_content, only files the manifest names, only while the
// plugin runs) and checked again here before use.
import { convertFileSrc } from "@tauri-apps/api/core";
import { definePrefs } from "./prefs";
import { inTauri } from "./core";
import { useApp } from "./store";
import { invoke } from "./vehicleInvoke";
import { shownVehicle } from "./shownVehicle";
import i18n from "../i18n";
import { applyThemeColors as applyColors, readLook, saveLook, type SavedLook } from "./themeBoot";
import { anyArmed, checklistItems, pluginName, pluginVehicleKind, loadContent, runningManifests, usePlugins, type ChecklistDef, type HudLayoutDef, type Manifest, type MapLayerDef, type PluginsState, type ScriptDef, type ThemeDef } from "./plugins";
import { currentHudVehicle, layoutFromFile, saveLayout, type HudVehicle } from "./hudLayout";
import { PROFILES, itemsFor, setItems, type ChecklistItem, type Profile } from "./preflight";
import { liveShapes } from "./pluginLive";

// ------------------------------------------------------------------ themes

/** Colours a theme may set: the app's CSS variables (crates/mavcraft-plugins THEME_COLORS). */
export const THEME_COLORS = ["bg", "panel", "raised", "line", "fg", "muted", "dim", "primary", "primary-fg", "primary-soft", "ok", "warn", "bad", "route", "hud-sky", "hud-ground", "nav-bg"] as const;

/** `#rgb`, `#rrggbb`, `#rrggbbaa`, `rgb(...)`, `rgba(...)` or `oklch(...)` with numbers only (as the core checks). */
export function validColor(v: string): boolean {
  if (/^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(v)) return true;
  const m = /^(rgb|rgba|oklch)\(([^()]*)\)$/.exec(v);
  return !!m && /^[0-9 .,%/]+$/.test(m[2]);
}

export const themeKey = (m: Manifest, t: ThemeDef) => `${m.id}/${t.id}`;

export interface PluginThemeLook {
  base: "dark" | "light";
  colors: Record<string, string>;
  /** Its style sheet file, if it has one. */
  css: string | null;
  m: Manifest;
  /** Changes with every install, update or roll back of the plugin. */
  ver: string;
}

/** The plugin theme `key` ("plugin/theme") while its plugin runs, its colours checked; else null (and always in safe start). */
export function pluginTheme(key: string | null | undefined, st: PluginsState | null = usePlugins.getState().state): PluginThemeLook | null {
  if (!key || st?.safe) return null;
  const [pid, tid] = key.split("/");
  const m = runningManifests(st).find((x) => x.id === pid);
  const def = m?.themes?.find((t) => t.id === tid);
  if (!m || !def) return null;
  const colors: Record<string, string> = {};
  for (const [k, v] of Object.entries(def.colors ?? {})) if ((THEME_COLORS as readonly string[]).includes(k) && validColor(v)) colors[k] = v;
  const inst = st?.installed.find((p) => p.id === pid);
  return { base: def.base === "light" ? "light" : "dark", colors, css: def.css ?? null, m, ver: `${m.version}/${inst?.installedAt ?? 0}` };
}

// ------------------------------------------------------------------ theme style sheets

/** Largest theme style sheet (crates/mavcraft-plugins MAX_THEME_CSS_BYTES). */
export const MAX_THEME_CSS_BYTES = 64 << 10;
/** Words a theme style sheet may not contain (lower case), as the core's CSS_BANNED. */
const CSS_BANNED = ["@import", "expression(", "javascript:", "vbscript:", "behavior", "-moz-binding", "image-set(", "</style", "mc-safety"];

const pluginBase = inTauri ? convertFileSrc("", "mcplugin") : "";
/** The URL of a file in a running plugin (served by src-tauri/plugins.rs). */
export function pluginFileUrl(id: string, file: string, query = "") {
  return `${pluginBase}${id}/${file.split("/").map(encodeURIComponent).join("/")}${query}`;
}

/** The CSS without comments (each one a space); null if one isn't closed. */
function stripComments(css: string): string | null {
  let out = "";
  let rest = css;
  for (;;) {
    const start = rest.indexOf("/*");
    if (start < 0) return out + rest;
    const end = rest.indexOf("*/", start + 2);
    if (end < 0) return null;
    out += rest.slice(0, start) + " ";
    rest = rest.slice(end + 2);
  }
}

/** A path inside the plugin, as the core's safe_rel_path. */
export function safeRelPath(p: string): boolean {
  return !!p && p.length <= 200 && !p.startsWith("/") && !/[\\:\0]/.test(p) && p.split("/").every((s) => !!s && s !== "." && s !== "..");
}

/** A url() target a theme may use: a data: image or font, or a relative file of the plugin. */
function urlOk(u: string): boolean {
  const l = u.toLowerCase();
  if (l.startsWith("data:")) return ["image/", "font/", "application/font-", "application/x-font-"].some((p) => l.startsWith(`data:${p}`));
  // eslint-disable-next-line no-control-regex
  return !/[\s"'()\u0000-\u001f\u007f]/.test(u) && safeRelPath(u.split(/[?#]/)[0]);
}

/** Lower-case A-Z only, so offsets stay those of the original text. */
export const asciiLower = (s: string) => s.replace(/[A-Z]/g, (c) => c.toLowerCase());

const identChar = (c: string | undefined) => !!c && (/[a-z0-9_-]/i.test(c) || c.charCodeAt(0) >= 0x80);

/** Each url() of a comment-free style sheet: where it starts, its target and the text after it; null when one isn't closed. */
function cssUrls(text: string): { at: number; end: number; target: string }[] | null {
  // ASCII only, as the core: a full toLowerCase() can change the length and shift every offset.
  const lower = asciiLower(text);
  const out: { at: number; end: number; target: string }[] = [];
  let i = 0;
  while (i < lower.length) {
    // A quoted string is text (content: "..."), never a url(): skip it, so an
    // apparent "url(" inside one can't hide the real one after it. Escapes are
    // refused, so the next same quote closes it.
    if (text[i] === '"' || text[i] === "'") {
      const close = text.indexOf(text[i], i + 1);
      // CSS ends a string at a line break: one there isn't a string we can follow.
      if (close < 0 || /[\n\r\f]/.test(text.slice(i + 1, close))) return null;
      i = close + 1;
      continue;
    }
    if (!lower.startsWith("url(", i) || identChar(lower[i - 1])) {
      i++;
      continue;
    }
    let j = i + 4;
    while (/\s/.test(text[j] ?? "")) j++;
    let target: string;
    const q = text[j];
    if (q === '"' || q === "'") {
      const close = text.indexOf(q, j + 1);
      if (close < 0) return null;
      target = text.slice(j + 1, close);
      if (/[\n\r\f]/.test(target)) return null;
      j = close + 1;
    } else {
      const close = text.indexOf(")", j);
      if (close < 0) return null;
      target = text.slice(j, close).trimEnd();
      j = close;
    }
    while (/\s/.test(text[j] ?? "")) j++;
    if (text[j] !== ")") return null;
    out.push({ at: i, end: j + 1, target });
    i = j + 1;
  }
  return out;
}

/**
 * Why a theme style sheet can't be used (null: it can), the same rules as
 * the core's check_theme_css: at most 64 KB, no @import, no escapes, no
 * script hooks, url() only to data: images and fonts or to files of the
 * plugin next to the sheet.
 */
export function checkThemeCss(css: string): string | null {
  if (new TextEncoder().encode(css).length > MAX_THEME_CSS_BYTES) return `more than ${MAX_THEME_CSS_BYTES} bytes`;
  if (css.includes("\\") || css.includes("\0")) return "no backslash escapes";
  const text = stripComments(css);
  if (text === null) return "a comment is not closed";
  const lower = text.toLowerCase();
  const word = CSS_BANNED.find((w) => lower.includes(w));
  if (word) return `"${word}" is not allowed`;
  for (let i = lower.indexOf("src("); i >= 0; i = lower.indexOf("src(", i + 1)) if (!identChar(lower[i - 1])) return "src() is not allowed; use url()";
  const urls = cssUrls(text);
  if (!urls) return "a url() is not closed";
  const bad = urls.find((u) => !urlOk(u.target));
  return bad ? `url(${bad.target}) must be a data: image or font, or a file of the plugin (a relative path)` : null;
}

/** A checked style sheet ready for the page: comments out, its relative url()s pointing at the plugin's files. */
export function rewriteThemeCss(css: string, pluginId: string, file: string): string {
  const text = stripComments(css) ?? "";
  const dir = file.includes("/") ? file.slice(0, file.lastIndexOf("/") + 1) : "";
  const urls = cssUrls(text) ?? [];
  let out = "";
  let last = 0;
  for (const u of urls) {
    if (u.target.toLowerCase().startsWith("data:")) continue;
    const cut = u.target.search(/[?#]/);
    const path = cut < 0 ? u.target : u.target.slice(0, cut);
    const tail = cut < 0 ? "" : u.target.slice(cut);
    out += text.slice(last, u.at) + `url("${pluginFileUrl(pluginId, dir + path, tail)}")`;
    last = u.end;
  }
  return out + text.slice(last);
}

let lookSeq = 0;
let refused = "";
/**
 * The main window decides the plugin look (colours and style sheet) for
 * every window, and saves it for the next start (themeBoot.ts). Only while
 * the theme's plugin runs: safe start, the plugin off, removed or blocked,
 * or "All plugins off" drop it, saved copy included. Until the installed
 * list has loaded, the look from the last start stays.
 */
export async function syncPluginLook(key: string | null | undefined, st: PluginsState | null = usePlugins.getState().state): Promise<void> {
  if (!st) return;
  const n = ++lookSeq;
  const want = pluginTheme(key, st);
  if (!want || !key) return saveLook(null);
  const saved = readLook();
  let css = "";
  if (want.css) {
    if (saved && saved.key === key && saved.ver === want.ver && saved.css) css = saved.css;
    else {
      try {
        const text = await loadContent(want.m.id, want.css);
        const why = checkThemeCss(text);
        if (why) throw new Error(why);
        css = rewriteThemeCss(text, want.m.id, want.css);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        // Said once per theme and version, not on every state change.
        if (refused !== `${key}@${want.ver}`) {
          refused = `${key}@${want.ver}`;
          useApp.getState().toast("warn", i18n.t("plugins.content.cssRefused", { name: pluginName(want.m), error: msg }));
        }
      }
      if (n !== lookSeq) return;
    }
  }
  const look: SavedLook = { key, ver: want.ver, colors: want.colors, css };
  saveLook(look);
}

/** Every theme of the plugins that run now. */
export function runningThemes(st: PluginsState | null = usePlugins.getState().state): { m: Manifest; t: ThemeDef; key: string }[] {
  return runningManifests(st).flatMap((m) => (m.themes ?? []).map((t) => ({ m, t, key: themeKey(m, t) })));
}

/** Use a plugin theme: its base look, with its colours on top. */
export function applyPluginTheme(m: Manifest, t: ThemeDef) {
  useApp.getState().setSettings({ theme: t.base === "light" ? "light" : "dark", pluginTheme: themeKey(m, t) });
}

/** Put a theme's colours on the page (over the dark or light look), taking off the last one's. */
export const applyThemeColors = applyColors;

// ------------------------------------------------------------------ HUD layouts

/** Use a plugin's HUD layout for the vehicle type it was made for (or the one connected now). */
export async function applyHudLayout(m: Manifest, h: HudLayoutDef): Promise<HudVehicle> {
  const { vehicle, layout } = layoutFromFile(await loadContent(m.id, h.file));
  const v = vehicle ?? currentHudVehicle();
  saveLayout(v, layout);
  return v;
}

// ------------------------------------------------------------------ map layers

/** Shown or hidden by the pilot, by "plugin/layer"; missing = the layer's own `on`. */
export const usePluginLayers = definePrefs("pluginLayers", { shown: {} as Record<string, boolean> });

export const layerKey = (m: Manifest, l: MapLayerDef) => `${m.id}/${l.id}`;

export interface RunningLayer {
  key: string;
  m: Manifest;
  l: MapLayerDef;
  on: boolean;
}

/** Map layers of the plugins that run now, and whether each is shown. */
export function runningLayers(st: PluginsState | null = usePlugins.getState().state, shown = usePluginLayers.getState().shown): RunningLayer[] {
  return runningManifests(st).flatMap((m) =>
    (m.map_layers ?? []).map((l) => {
      const key = layerKey(m, l);
      return { key, m, l, on: shown[key] ?? !!l.on };
    }),
  );
}

export function showLayer(key: string, on: boolean) {
  const p = usePluginLayers.getState();
  p.set({ shown: { ...p.shown, [key]: on } });
}

/** A tile URL a layer may load: https, from a host in the plugin's [net] domains, {z}/{x}/{y} in it. */
export function tilesOk(m: Manifest, url: string | null | undefined): url is string {
  if (!url || !m.permissions.includes("net")) return false;
  const host = /^https:\/\/([^/]+)\//.exec(url)?.[1];
  return !!host && m.net.domains.includes(host) && ["{z}", "{x}", "{y}"].every((p) => url.includes(p));
}

const tileScheme = inTauri ? convertFileSrc("", "mctile") : "";
/**
 * Where the map loads a tiles layer from: the core's mctile scheme, which
 * fetches it under the plugin's net rules (granted, listed host, https, no
 * redirects, images only). Null when the layer may not load tiles.
 */
export function layerTileUrl(m: Manifest, l: MapLayerDef): string | null {
  if (!inTauri || !tilesOk(m, l.tiles)) return null;
  return `${tileScheme}${encodeURIComponent(m.id)}/${encodeURIComponent(l.id)}/{z}/{x}/{y}`;
}

type LL = [number, number];
/** What a GeoJSON file draws, flattened and checked: [lat, lon] pairs, simplestyle colours. */
export interface Shape {
  kind: "point" | "line" | "poly";
  /** Points: one; lines: the path; polygons: the outline first, then holes. */
  rings: LL[][];
  name: string;
  color: string;
  fill: string;
  fillOpacity: number;
  width: number;
  /** More text for the shape's card (`description`), plain text, at most 1000 characters. */
  body?: string;
  /** A dashed outline (`stroke-dasharray` set). */
  dashed?: boolean;
}

const MAX_SHAPES = 5000;
const MAX_POINTS = 200_000;

const str = (v: unknown, max = 120) => (typeof v === "string" ? v.slice(0, max) : typeof v === "number" ? String(v) : "");
const color = (v: unknown, def: string) => (typeof v === "string" && validColor(v) ? v : def);
const num = (v: unknown, lo: number, hi: number, def: number) => (typeof v === "number" && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : def);

/** GeoJSON (FeatureCollection, Feature or geometry) to shapes, dropping what isn't valid; at most 5000 shapes. */
export function geojsonShapes(text: string | object, def = "#f97316"): Shape[] {
  let d: unknown = text;
  if (typeof text === "string")
    try {
      d = JSON.parse(text);
    } catch {
      return [];
    }
  const out: Shape[] = [];
  let points = 0;
  const pos = (p: unknown): LL | null => {
    if (!Array.isArray(p) || typeof p[0] !== "number" || typeof p[1] !== "number") return null;
    const [lon, lat] = p as number[];
    return Number.isFinite(lat) && Number.isFinite(lon) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180 ? [lat, lon] : null;
  };
  const line = (a: unknown): LL[] => (Array.isArray(a) ? a.map(pos).filter((x): x is LL => !!x) : []);
  const push = (s: Omit<Shape, "name" | "color" | "fill" | "fillOpacity" | "width" | "body" | "dashed">, props: Record<string, unknown>) => {
    const n = s.rings.reduce((a, r) => a + r.length, 0);
    if (out.length >= MAX_SHAPES || points + n > MAX_POINTS || !s.rings[0]?.length) return;
    if (s.kind === "line" && s.rings[0].length < 2) return;
    if (s.kind === "poly" && s.rings[0].length < 3) return;
    points += n;
    const stroke = color(props.stroke ?? props["marker-color"], def);
    out.push({
      ...s,
      name: str(props.name ?? props.title),
      color: stroke,
      fill: color(props.fill, stroke),
      fillOpacity: num(props["fill-opacity"], 0, 1, 0.2),
      width: num(props["stroke-width"], 0.5, 8, 2),
      ...(typeof props.description === "string" && props.description.trim() ? { body: props.description.slice(0, 1000) } : {}),
      ...(props["stroke-dasharray"] ? { dashed: true } : {}),
    });
  };
  const geom = (g: unknown, props: Record<string, unknown>, depth = 0) => {
    if (!g || typeof g !== "object" || depth > 3) return;
    const { type, coordinates: c, geometries } = g as { type?: string; coordinates?: unknown; geometries?: unknown };
    const many = (a: unknown) => (Array.isArray(a) ? a : []);
    switch (type) {
      case "Point": {
        const p = pos(c);
        if (p) push({ kind: "point", rings: [[p]] }, props);
        break;
      }
      case "MultiPoint":
        for (const p of many(c)) geom({ type: "Point", coordinates: p }, props, depth + 1);
        break;
      case "LineString":
        push({ kind: "line", rings: [line(c)] }, props);
        break;
      case "MultiLineString":
        for (const l of many(c)) push({ kind: "line", rings: [line(l)] }, props);
        break;
      case "Polygon":
        push({ kind: "poly", rings: many(c).map(line) }, props);
        break;
      case "MultiPolygon":
        for (const p of many(c)) push({ kind: "poly", rings: many(p).map(line) }, props);
        break;
      case "GeometryCollection":
        for (const x of many(geometries)) geom(x, props, depth + 1);
        break;
    }
  };
  const feature = (f: unknown) => {
    if (!f || typeof f !== "object") return;
    const r = f as { type?: string; geometry?: unknown; properties?: unknown; features?: unknown };
    if (r.type === "FeatureCollection") for (const x of Array.isArray(r.features) ? r.features : []) feature(x);
    else if (r.type === "Feature") geom(r.geometry, r.properties && typeof r.properties === "object" ? (r.properties as Record<string, unknown>) : {});
    else geom(r, {});
  };
  feature(d);
  return out;
}

const shapeCache = new Map<string, Promise<Shape[]>>();
/** A running plugin's GeoJSON layer, read once per plugin version. */
export function layerShapes(m: Manifest, l: MapLayerDef): Promise<Shape[]> {
  if (l.live) return Promise.resolve(liveShapes(layerKey(m, l)));
  const key = `${m.id}@${m.version}/${l.id}`;
  let p = shapeCache.get(key);
  if (!p) {
    p = loadContent(m.id, l.file!).then((t) => geojsonShapes(t));
    p.catch(() => shapeCache.delete(key));
    shapeCache.set(key, p);
  }
  return p;
}

// ------------------------------------------------------------------ checklists

/** Ids of a plugin checklist's items in the preflight list: `p:<plugin>:<checklist>:<n>`. */
export const checkItemId = (m: Manifest, c: ChecklistDef, i: number) => `p:${m.id}:${c.id}:${i}`;

/** The preflight profiles a plugin checklist goes to. */
export const checklistProfiles = (c: ChecklistDef): Profile[] => (c.profiles.length ? PROFILES.filter((p) => c.profiles.includes(p)) : PROFILES);

/** Whether every item of a checklist is in every list it goes to (or, with `only`, in that one). */
export function checklistAdded(m: Manifest, c: ChecklistDef, lists = undefined as Parameters<typeof itemsFor>[1], only?: Profile): boolean {
  const want = c.items.map((_, i) => checkItemId(m, c, i));
  return (only ? [only] : checklistProfiles(c)).every((p) => {
    const have = new Set(itemsFor(p, lists).map((it) => it.id));
    return want.every((id) => have.has(id));
  });
}

/**
 * Add a plugin's checklist items (manual, ticked by the pilot) to the end of
 * each preflight list it fits, as the pilot's own items: they stay when the
 * plugin is removed and can be edited or taken out in the checklist editor.
 */
export function addChecklist(m: Manifest, c: ChecklistDef, only?: Profile) {
  const labels = checklistItems(m, c);
  for (const p of only ? [only] : checklistProfiles(c)) {
    const items = itemsFor(p);
    const have = new Set(items.map((it) => it.id));
    const add: ChecklistItem[] = labels.map((label, i) => ({ id: checkItemId(m, c, i), kind: "manual" as const, label })).filter((it) => !have.has(it.id));
    if (add.length) setItems(p, [...items, ...add]);
  }
}

// ------------------------------------------------------------------ scripts

export const scriptFileName = (s: ScriptDef) => s.file.split("/").pop()!;

/** Why a script can't go on this vehicle now (an i18n key under plugins.content), or null. */
export function scriptRefusal(s: ScriptDef, t: { firmware?: string | null; class?: string | null; vtol?: string | null; mav_type?: number | null } | null): string | null {
  if (!t) return "noVehicle";
  // Lua scripting is ArduPilot's (Tools › Scripts says the same).
  if (t.firmware !== "ardupilot") return "ardupilotOnly";
  if (s.vehicles.length && !s.vehicles.includes(pluginVehicleKind({ class: t.class ?? null, vtol: t.vtol, mav_type: t.mav_type }))) return "wrongVehicle";
  return null;
}

/**
 * Install a plugin's Lua script into the scripts folder of vehicle `sysid`,
 * the one the pilot confirmed. Only while every vehicle is disarmed; refused
 * when another vehicle is shown by the time it goes out. The script runs
 * after the scripting engine restarts (or a reboot).
 */
export async function installScript(m: Manifest, s: ScriptDef, sysid: number): Promise<string> {
  const still = () => {
    if (anyArmed()) throw new Error("armed");
    if (shownVehicle() !== sysid) throw new Error("vehicleChanged");
  };
  still();
  const { scripting } = await import("./scripts");
  const text = await loadContent(m.id, s.file);
  const listing = await scripting.list();
  still();
  // Bound to the confirmed vehicle: the core refuses it if another one is active.
  return invoke<string>("script_save", { dir: listing.dir, name: scriptFileName(s), text, expect: sysid });
}
