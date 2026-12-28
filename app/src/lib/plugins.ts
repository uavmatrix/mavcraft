// Plugins: what is installed, what the registry lists, and the actions the
// Plugins page and App › Plugins use (src-tauri/plugins.rs, crate
// mavcraft-plugins). UI plugins run in sandboxed frames and reach MavCraft
// only through the broker in pluginHost.ts.
import { create } from "zustand";
import i18n from "../i18n";
import { invoke } from "./vehicleInvoke";
import { inTauri } from "./core";
import { useApp } from "./store";
import { useFleet } from "./fleet";
import { POPOUT } from "./popout";

export type Permission =
  | "telemetry.read"
  | "gadget"
  | "notify"
  | "storage"
  | "net"
  | "service"
  | "params.propose"
  | "mission.propose"
  | "ui.replace"
  | "local.server"
  | "device.port"
  | "vehicle.scripts"
  | "flight.command"
  | "system.full"
  | "map.layer"
  | "plan.check"
  | "preflight.item"
  | "logs.read"
  | "vehicle.files";
/** `full`: a program with the pilot's full rights on this computer (`system.full`), above every sandboxed risk. */
export type Risk = "low" | "medium" | "high" | "full";
export type PluginKind = "pack" | "ui" | "native" | "driver";
export type Section = "official" | "community";
export type Source = "builtin" | "registry" | "sideload";

export const PERMISSIONS: Permission[] = [
  "telemetry.read",
  "gadget",
  "notify",
  "storage",
  "net",
  "service",
  "params.propose",
  "mission.propose",
  "ui.replace",
  "local.server",
  "device.port",
  "vehicle.scripts",
  "flight.command",
  "system.full",
  "map.layer",
  "plan.check",
  "preflight.item",
  "logs.read",
  "vehicle.files",
];
export const RISK: Record<Permission, Risk> = {
  "telemetry.read": "low",
  gadget: "low",
  notify: "low",
  storage: "low",
  "map.layer": "low",
  "plan.check": "low",
  "preflight.item": "low",
  net: "medium",
  service: "medium",
  "params.propose": "medium",
  "mission.propose": "medium",
  "ui.replace": "medium",
  "local.server": "medium",
  "logs.read": "medium",
  "vehicle.files": "high",
  "device.port": "high",
  "vehicle.scripts": "high",
  "flight.command": "high",
  "system.full": "full",
};

export const CATEGORIES = [
  "maps",
  "planning",
  "hardware",
  "marine",
  "weather",
  "video",
  "tools",
  "themes",
  "ai",
  "other",
] as const;
export type Category = (typeof CATEGORIES)[number];

export interface GadgetDef {
  id: string;
  name: string;
  width: number;
  height: number;
}

/** Kinds of things a plugin can say it adds (`[[adds]]` in plugin.toml). */
export const ADD_KINDS = [
  "settings",
  "gadget",
  "chip",
  "menu",
  "view",
  "map",
  "server",
  "action",
  "theme",
  "hud",
  "checklist",
  "script",
  "voice",
  "replace",
  "value",
  "other",
] as const;
export type AddKind = (typeof ADD_KINDS)[number];

/** One thing a plugin adds to the app; `open` is where its link goes (checked by the core). */
export interface AddDef {
  id: string;
  kind: AddKind;
  name: string;
  place?: string | null;
  /** `settings`, `gadget:<id>`, `view:<view>` or `drawer:<drawer>`. */
  open?: string | null;
  /** With a `drawer:` link: the element (CSS selector) to scroll to and flash there. */
  reveal?: string;
}

/** Where a command is offered: Ctrl+K, a map's right-click menu (with the place), a vehicle's menu (with the vehicle). */
export type CommandPlace = "palette" | "map" | "vehicle";
/** A command the pilot can pick: a link, or a call to the plugin's own code (a `command` event). */
export interface CommandDef {
  id: string;
  name: string;
  places: CommandPlace[];
  open?: string | null;
  keywords?: string | null;
}

/** A colour theme: the dark or light look with some colours changed, and optionally a style sheet for the whole app. */
export interface ThemeDef {
  id: string;
  name: string;
  base: "dark" | "light";
  colors: Record<string, string>;
  /** A .css file in the plugin (checked by the core and by checkThemeCss). */
  css?: string | null;
}

/** Views a UI plugin can show one of its gadgets in place of (`[[replaces]]`, crates/mavcraft-plugins VIEWS). */
export const REPLACEABLE_VIEWS = [
  "fly",
  "plan",
  "setup",
  "params",
  "tools",
] as const;
export type ReplaceableView = (typeof REPLACEABLE_VIEWS)[number];
/** A built-in view the plugin can stand in for, with one of its gadgets (needs `ui.replace`). */
export interface ReplaceDef {
  view: ReplaceableView;
  gadget: string;
  name?: string | null;
}
/** A HUD layout file, as the HUD layout editor exports it. */
export interface HudLayoutDef {
  id: string;
  name: string;
  file: string;
}
/** A GeoJSON file in the plugin, map tiles from a host in [net] domains, or live shapes the plugin sends (`live`, map.layer). */
export interface MapLayerDef {
  id: string;
  name: string;
  file?: string | null;
  tiles?: string | null;
  attribution?: string | null;
  opacity: number;
  min_zoom?: number | null;
  max_zoom?: number | null;
  on: boolean;
  /** Drawn from what the plugin's code sends (`mavcraft.map.set`). */
  live?: boolean;
}
/** Manual items for the preflight checklist. */
export interface ChecklistDef {
  id: string;
  name: string;
  profiles: string[];
  items: string[];
}
/** A Lua script the pilot can install on the flight controller. */
export interface ScriptDef {
  id: string;
  name: string;
  file: string;
  description: string;
  vehicles: string[];
}

/** A recorded voice for spoken alerts (`[[voices]]`). */
export interface VoiceDef {
  id: string;
  name: string;
  lang: string;
  dir: string;
  sample: string;
  sample_url?: string;
}

/** What a driver talks over (`[driver] port`). */
export type DriverPort = "serial" | "udp" | "tcp";
/** One value a driver publishes (`[driver] values`). */
export interface DriverValue {
  id: string;
  name: string;
  unit?: string | null;
  kind: "float" | "int" | "text";
}
/** `[native]`: a full-access plugin's program per computer (Rust target name → file in the plugin). */
export interface NativeDef {
  program: Record<string, string>;
  args?: string[];
}

/** `[driver]`: WebAssembly in the core, on the one port the pilot assigns. */
export interface DriverDef {
  wasm: string;
  port: DriverPort;
  baud?: number | null;
  values: DriverValue[];
}

export interface Translation {
  name?: string | null;
  description?: string | null;
  gadgets?: Record<string, string>;
  adds?: Record<string, string>;
  commands?: Record<string, string>;
  contents?: Record<string, string>;
  checklists?: Record<string, string[]>;
  values?: Record<string, string>;
  /** `[[settings]]` id -> name; `<setting>.<choice>` -> a choice's name. */
  settings?: Record<string, string>;
  settings_help?: Record<string, string>;
}

/** What a setting holds (`[[settings]]`, crates/mavcraft-plugins settings.rs). */
export type SettingKind = "toggle" | "number" | "text" | "choice" | "secret";
/** One value the pilot sets on a plugin's page; the core checks every value against it. */
export interface SettingDef {
  id: string;
  kind: SettingKind;
  name: string;
  help?: string | null;
  default?: boolean | number | string | null;
  min?: number | null;
  max?: number | null;
  integer?: boolean;
  unit?: string | null;
  max_len?: number | null;
  choices?: { id: string; name: string }[];
}
export type SettingValue = boolean | number | string;

export interface Manifest {
  id: string;
  name: string;
  version: string;
  api: number;
  mavcraft?: string | null;
  kind: PluginKind;
  author: string;
  license: string;
  description: string;
  category: Category;
  source?: string | null;
  icon?: string | null;
  entry?: string | null;
  /** UI plugins: a page with no window that runs while the plugin is on. */
  service?: string | null;
  permissions: Permission[];
  net: { domains: string[] };
  gadgets: GadgetDef[];
  /** Missing in lists from before [[adds]] existed. */
  adds?: AddDef[];
  commands?: CommandDef[];
  /** Missing in lists from before plugins could replace views. */
  replaces?: ReplaceDef[];
  /** Pack contents; missing in lists from before packs could carry them. */
  themes?: ThemeDef[];
  hud_layouts?: HudLayoutDef[];
  map_layers?: MapLayerDef[];
  checklists?: ChecklistDef[];
  scripts?: ScriptDef[];
  voices?: VoiceDef[];
  /** Drivers only; missing in lists from before drivers existed. */
  driver?: DriverDef | null;
  /** Full-access plugins: their program for each computer. */
  native?: NativeDef | null;
  /** Values the pilot sets on its page (ui and full-access plugins). */
  settings?: SettingDef[];
  vehicles: string[];
  firmware: string[];
  i18n: Record<string, Translation>;
}

export interface Entry {
  section: Section;
  reviewed: boolean;
  manifest: Manifest;
  package?: { url: string; sha256: string; size: number } | null;
  commit?: string | null;
  published?: string | null;
}

export interface InstalledPlugin {
  id: string;
  version: string;
  source: Source;
  enabled: boolean;
  acked: string[];
  dir?: string | null;
  previous?: string | null;
  installedAt: number;
  manifest: Manifest | null;
  problem: string | null;
  runs: boolean;
}

export interface PluginsState {
  safe: boolean;
  allOff: boolean;
  allowUnverified: boolean;
  /** Developer switch: unverified full-access plugins may start (never with a real drone connected). */
  allowUnverifiedNative?: boolean;
  api: number;
  version: string;
  installed: InstalledPlugin[];
  builtins: Manifest[];
  /** Built-in plugins dropped at this start because they moved to the registry (the Agent MCP). */
  retired?: string[];
}

export interface IndexView {
  entries: Entry[];
  blocked: string[];
  fetched: number;
  error: string | null;
}

interface PluginStore {
  state: PluginsState | null;
  index: IndexView | null;
  loadingIndex: boolean;
  /** id -> what is happening to it ("install", "remove"...). */
  busy: Record<string, string>;
  /** The plugin the Plugins page should show (from App › Plugins). */
  pick: string | null;
  /** Raised with every request to show a plugin, so a repeat of the same one still picks it. */
  pickSeq: number;
  set: (p: Partial<PluginStore>) => void;
}

export const usePlugins = create<PluginStore>((set) => ({
  state: null,
  index: null,
  loadingIndex: false,
  busy: {},
  pick: null,
  pickSeq: 0,
  set: (p) => set(p),
}));

/** The Agent MCP plugin: built in until it moved to the registry as a full-access plugin. */
export const MCP_ID = "com.uavmatrix.agent-mcp";

const err = (e: unknown) =>
  typeof e === "object" && e && "detail" in e
    ? String((e as { detail?: string }).detail ?? "")
    : String(e);

export async function refreshPlugins() {
  if (!inTauri) return;
  try {
    usePlugins
      .getState()
      .set({ state: await invoke<PluginsState>("plugins_state") });
  } catch (e) {
    console.warn("plugins_state", e);
  }
}

/** The registry's list. `force`: ask the registry now (the Plugins page opening). */
export async function refreshIndex(force = false) {
  if (!inTauri) return;
  const s = usePlugins.getState();
  if (s.loadingIndex) return;
  s.set({ loadingIndex: true });
  try {
    const index = await invoke<IndexView>("plugins_index", { force });
    usePlugins.getState().set({ index });
    // The block list can turn a plugin off: show the new state.
    await refreshPlugins();
    applyBlockList();
  } catch (e) {
    usePlugins
      .getState()
      .set({ index: { entries: [], blocked: [], fetched: 0, error: err(e) } });
  } finally {
    usePlugins.getState().set({ loadingIndex: false });
  }
}

/** Any drone armed now: updates and removals of running plugins wait until none is. */
export function anyArmed(): boolean {
  return (
    useFleet.getState().vehicles.some((v) => v.armed) ||
    !!useApp.getState().t?.armed
  );
}

/** A plugin on the registry's block list is switched off (display plugins at the next disarm). */
function applyBlockList() {
  const s = usePlugins.getState();
  if (!s.index || !s.state) return;
  for (const p of s.state.installed) {
    if (p.enabled && s.index.blocked.includes(p.id) && !anyArmed())
      void setEnabled(p.id, false, true);
  }
}

async function run(
  id: string,
  what: string,
  f: () => Promise<PluginsState | null>,
) {
  const s = usePlugins.getState();
  s.set({ busy: { ...s.busy, [id]: what } });
  try {
    const state = await f();
    if (state) usePlugins.getState().set({ state });
    return true;
  } catch (e) {
    useApp
      .getState()
      .toast("error", i18n.t("plugins.failed", { error: err(e) }));
    return false;
  } finally {
    const b = { ...usePlugins.getState().busy };
    delete b[id];
    usePlugins.getState().set({ busy: b });
  }
}

export const install = (m: Manifest, acked: string[]) =>
  run(m.id, "install", () =>
    invoke<PluginsState>("plugins_install", {
      id: m.id,
      version: m.version,
      acked,
    }),
  );
export const setEnabled = (id: string, on: boolean, quiet = false) =>
  run(id, "toggle", () =>
    invoke<PluginsState>("plugins_set_enabled", { id, on }),
  ).then((ok) => {
    if (ok && !quiet)
      useApp.getState().toast(
        "info",
        i18n.t(on ? "plugins.turnedOn" : "plugins.turnedOff", {
          name: pluginName(pluginManifest(id)),
        }),
      );
    return ok;
  });
export const setAllOff = (on: boolean) =>
  run("*", "allOff", () => invoke<PluginsState>("plugins_all_off", { on }));
export const setAllowUnverified = (on: boolean) =>
  run("*", "unverified", () =>
    invoke<PluginsState>("plugins_allow_unverified", { on }),
  );
export const setAllowUnverifiedNative = (on: boolean) =>
  run("*", "unverifiedNative", () =>
    invoke<PluginsState>("plugins_allow_unverified_native", { on }),
  );
export const remove = (id: string) =>
  run(id, "remove", () => invoke<PluginsState>("plugins_remove", { id }));
export const rollback = (id: string) =>
  run(id, "rollback", () => invoke<PluginsState>("plugins_rollback", { id }));
export const sideload = (path?: string) =>
  run("*", "sideload", () =>
    invoke<PluginsState | null>("plugins_sideload", { path: path ?? null }),
  );

export function installedOf(id: string): InstalledPlugin | undefined {
  return usePlugins.getState().state?.installed.find((p) => p.id === id);
}

/** A plugin's manifest: installed, listed in the registry, or built in. */
export function pluginManifest(id: string): Manifest | null {
  const s = usePlugins.getState();
  return (
    s.state?.installed.find((p) => p.id === id)?.manifest ??
    s.index?.entries.find((e) => e.manifest.id === id)?.manifest ??
    s.state?.builtins.find((b) => b.id === id) ??
    null
  );
}

/** The listing text in MavCraft's language, from the manifest's [i18n]. */
export function pluginName(
  m: Manifest | null | undefined,
  lang = i18n.language,
): string {
  if (!m) return "";
  return m.i18n?.[lang]?.name ?? m.i18n?.[lang.split("-")[0]]?.name ?? m.name;
}
export function pluginDescription(m: Manifest, lang = i18n.language): string {
  return (
    m.i18n?.[lang]?.description ??
    m.i18n?.[lang.split("-")[0]]?.description ??
    m.description
  );
}
export function gadgetName(
  m: Manifest,
  g: GadgetDef,
  lang = i18n.language,
): string {
  return (
    m.i18n?.[lang]?.gadgets?.[g.id] ??
    m.i18n?.[lang.split("-")[0]]?.gadgets?.[g.id] ??
    g.name
  );
}

function tr(m: Manifest, lang: string): Translation[] {
  return [m.i18n?.[lang], m.i18n?.[lang.split("-")[0]]].filter(
    (x): x is Translation => !!x,
  );
}

/** A theme, HUD layout, map layer, checklist or script name in MavCraft's language. */
export function contentName(
  m: Manifest,
  c: { id: string; name: string },
  lang = i18n.language,
): string {
  for (const x of tr(m, lang)) if (x.contents?.[c.id]) return x.contents[c.id];
  return c.name;
}
/** What the plugin calls its stand-in for a view: its own name, else its gadget's (translated). */
export function replaceName(
  m: Manifest,
  r: ReplaceDef,
  lang = i18n.language,
): string {
  if (r.name) return r.name;
  const g = m.gadgets.find((x) => x.id === r.gadget);
  return g ? gadgetName(m, g, lang) : pluginName(m, lang);
}
/** A driver value's name in MavCraft's language. */
export function driverValueName(
  m: Manifest,
  v: DriverValue,
  lang = i18n.language,
): string {
  for (const x of tr(m, lang)) if (x.values?.[v.id]) return x.values[v.id];
  return v.name;
}
/** A command's name in MavCraft's language. */
export function commandName(
  m: Manifest,
  c: CommandDef,
  lang = i18n.language,
): string {
  for (const x of tr(m, lang)) if (x.commands?.[c.id]) return x.commands[c.id];
  return c.name;
}
/** A setting's name in MavCraft's language. */
export function settingName(
  m: Manifest,
  d: SettingDef,
  lang = i18n.language,
): string {
  for (const x of tr(m, lang)) if (x.settings?.[d.id]) return x.settings[d.id];
  return d.name;
}
/** A setting's help line in MavCraft's language. */
export function settingHelp(
  m: Manifest,
  d: SettingDef,
  lang = i18n.language,
): string | null {
  for (const x of tr(m, lang))
    if (x.settings_help?.[d.id]) return x.settings_help[d.id];
  return d.help ?? null;
}
/** A choice's name in MavCraft's language. */
export function choiceName(
  m: Manifest,
  d: SettingDef,
  c: { id: string; name: string },
  lang = i18n.language,
): string {
  for (const x of tr(m, lang))
    if (x.settings?.[`${d.id}.${c.id}`]) return x.settings[`${d.id}.${c.id}`];
  return c.name;
}

/** Where a command is offered; none listed: Ctrl+K. */
export const commandPlaces = (c: CommandDef): CommandPlace[] =>
  c.places?.length ? c.places : ["palette"];

/** A checklist's items in MavCraft's language. */
export function checklistItems(
  m: Manifest,
  c: ChecklistDef,
  lang = i18n.language,
): string[] {
  for (const x of tr(m, lang)) {
    const items = x.checklists?.[c.id];
    if (items && items.length === c.items.length) return items;
  }
  return c.items;
}

/** A file of a running plugin's contents (HUD layout, GeoJSON, Lua), read by the core. */
export const loadContent = (id: string, file: string) =>
  invoke<string>("plugin_content", { id, file });

/** Manifests of the plugins that run now (packs included). */
export function runningManifests(
  st: PluginsState | null = usePlugins.getState().state,
): Manifest[] {
  return (st?.installed ?? [])
    .filter((p) => p.runs && p.manifest)
    .map((p) => p.manifest!);
}

/**
 * Everything the plugin adds to the app, for its page: its [[adds]] (names
 * in MavCraft's language) and every gadget, each with the link that opens
 * it. Settings first, then gadgets, then the rest in manifest order.
 */
export function pluginAdds(m: Manifest, lang = i18n.language): AddDef[] {
  const tr = (id: string, fallback: string) =>
    m.i18n?.[lang]?.adds?.[id] ??
    m.i18n?.[lang.split("-")[0]]?.adds?.[id] ??
    fallback;
  const own = (m.adds ?? []).map((a) => ({ ...a, name: tr(a.id, a.name) }));
  // An own entry of kind gadget stands for that gadget; an action that links to it doesn't.
  const listed = new Set(
    own.filter((a) => a.kind === "gadget").map((a) => a.open),
  );
  // ":" can't appear in a manifest id, so these never clash with an own entry.
  const gadgets: AddDef[] = m.gadgets
    .filter((g) => !listed.has(`gadget:${g.id}`))
    .map((g) => ({
      id: `gadget:${g.id}`,
      kind: "gadget",
      name: gadgetName(m, g, lang),
      open: `gadget:${g.id}`,
    }));
  const c =
    (kind: AddKind, open: string | null) =>
    (x: { id: string; name: string }): AddDef => ({
      id: `${kind}:${x.id}`,
      kind,
      name: contentName(m, x, lang),
      open,
    });
  const contents: AddDef[] = [
    // Plugin themes are picked in App › Appearance › Plugin theme.
    ...(m.themes ?? [])
      .map(c("theme", "drawer:app"))
      .map((a) => ({ ...a, reveal: "[data-reveal=plugin-theme]" })),
    ...(m.hud_layouts ?? []).map(c("hud", null)),
    // A layer's switch is its row in Map › Plugin layers (names can repeat, keys can't).
    ...(m.map_layers ?? []).map((l) => ({
      ...c("map", "drawer:map")(l),
      // Ids are [a-z0-9._-]: safe inside a quoted attribute value.
      reveal: `[data-plugin-layer="${m.id}/${l.id}"]`,
    })),
    ...(m.checklists ?? []).map(c("checklist", "drawer:preflight")),
    ...(m.scripts ?? []).map(c("script", "tools:scripts")),
    // Recorded voices speak alerts once on: Messages and alerts › Voice.
    ...(m.voices ?? []).map((v) => ({ ...c("voice", "drawer:alerts")(v), reveal: "[data-reveal=natural-voice]" })),
  ];
  const commands: AddDef[] = (m.commands ?? []).map((x) => ({
    id: `command:${x.id}`,
    kind: "menu",
    name: commandName(m, x, lang),
    open: x.open ?? null,
    place: commandPlaces(x)
      .map((p) => i18n.t(`plugins.commandPlace.${p}`))
      .join(" · "),
  }));
  const replaces: AddDef[] = (m.replaces ?? []).map((r) => ({
    id: `replace:${r.view}`,
    kind: "replace",
    name: replaceName(m, r, lang),
    open: `view:${r.view}`,
  }));
  // A driver's values: numbers show in Status and gadgets, text on this page only.
  const values: AddDef[] = (m.driver?.values ?? []).map((v) => ({
    id: `value:${v.id}`,
    kind: "value",
    name: driverValueName(m, v, lang),
    open: v.kind === "text" ? null : "drawer:status",
  }));
  const rank = (a: AddDef) =>
    a.kind === "settings"
      ? 0
      : a.kind === "gadget"
        ? 1
        : a.kind === "replace"
          ? 2
          : a.kind === "value"
            ? 3
            : 4;
  return [
    ...own,
    ...gadgets,
    ...replaces,
    ...values,
    ...commands,
    ...contents,
  ].sort((a, b) => rank(a) - rank(b));
}

/**
 * Alpha: the command gate (mavcraft-agent) refuses every flight command to a
 * vehicle that isn't a proven simulator, so plugins that fly only fly
 * simulators. The Plugins page, install dialog and badges say so.
 */
export const SIM_ONLY = true;

export const flies = (m: Manifest) => m.permissions.includes("flight.command");
/** Runs a program with the pilot's full rights on this computer: the biggest red label. */
export const fullAccess = (m: Manifest) =>
  m.permissions.includes("system.full");
/** A full-access plugin's own program (kind native with [native]), not a plugin built into the app. */
export const isHelper = (m: Manifest) => m.kind === "native" && !!m.native;
/** The `plugins.kind.*` key for what it is. */
export const kindKey = (m: Manifest) => (isHelper(m) ? "program" : m.kind);

/** Permissions shown worst first. */
export function sortedPerms(m: Manifest): Permission[] {
  const order: Risk[] = ["full", "high", "medium", "low"];
  return [...m.permissions].sort(
    (a, b) => order.indexOf(RISK[a]) - order.indexOf(RISK[b]),
  );
}

/** One card on the Plugins page: the registry entry, a built-in or a sideloaded plugin. */
export interface Listing {
  manifest: Manifest;
  section: Section;
  reviewed: boolean;
  installed: InstalledPlugin | null;
  /** A newer registry version than the installed one. */
  update: Manifest | null;
  /** From a developer's folder: "Unverified". */
  unverified: boolean;
  blocked: boolean;
  entry: Entry | null;
}

/** Semver precedence (as the core's `Index::latest`): build metadata ignored, a pre-release before its release. */
export function compareVersions(a: string, b: string): number {
  const parse = (v: string) => {
    const [core, pre] = v.split("+")[0].split(/-(.*)/s);
    return {
      nums: core.split(".").map((x) => parseInt(x, 10) || 0),
      pre: pre ? pre.split(".") : [],
    };
  };
  const x = parse(a);
  const y = parse(b);
  for (let i = 0; i < 3; i++)
    if ((x.nums[i] ?? 0) !== (y.nums[i] ?? 0))
      return (x.nums[i] ?? 0) - (y.nums[i] ?? 0);
  if (!x.pre.length || !y.pre.length)
    return (x.pre.length ? -1 : 0) - (y.pre.length ? -1 : 0);
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    const [p, q] = [x.pre[i], y.pre[i]];
    if (p === undefined) return -1;
    if (q === undefined) return 1;
    const [pn, qn] = [/^\d+$/.test(p), /^\d+$/.test(q)];
    if (pn && qn) {
      if (Number(p) !== Number(q)) return Number(p) - Number(q);
    } else if (pn !== qn) return pn ? -1 : 1;
    else if (p !== q) return p < q ? -1 : 1;
  }
  return 0;
}

const newer = (a: string, b: string) => compareVersions(a, b) > 0;

/**
 * The other version kept on this computer, which `rollback` changes to: the one
 * before the last update, or, after going back, the newer one again. Null when
 * there is none, or when Update offers that version already.
 */
export function keptVersion(l: Listing): { v: string; newer: boolean } | null {
  const p = l.installed;
  if (!p?.previous || p.source !== "registry" || p.previous === l.update?.version) return null;
  return { v: p.previous, newer: newer(p.previous, p.version) };
}

/** Stands in for a manifest that can't be read, so the plugin still has its page (the reason, Turn off, Remove). */
const unreadable = (p: InstalledPlugin): Manifest => ({
  id: p.id,
  name: p.id,
  version: p.version,
  api: 0,
  kind: "pack",
  author: "",
  license: "",
  description: "",
  category: "other",
  permissions: [],
  net: { domains: [] },
  gadgets: [],
  vehicles: [],
  firmware: [],
  i18n: {},
});

/** Everything the Plugins page shows: built-ins, the registry and what is installed, one card each. */
export function listings(
  state: PluginsState | null,
  index: IndexView | null,
): Listing[] {
  const out = new Map<string, Listing>();
  const blocked = new Set(index?.blocked ?? []);
  for (const b of state?.builtins ?? []) {
    out.set(b.id, {
      manifest: b,
      section: "official",
      reviewed: true,
      installed: null,
      update: null,
      unverified: false,
      blocked: blocked.has(b.id),
      entry: null,
    });
  }
  for (const e of index?.entries ?? []) {
    if (out.has(e.manifest.id)) continue;
    out.set(e.manifest.id, {
      manifest: e.manifest,
      section: e.section,
      reviewed: e.reviewed,
      installed: null,
      update: null,
      unverified: false,
      blocked: blocked.has(e.manifest.id),
      entry: e,
    });
  }
  for (const p of state?.installed ?? []) {
    const l = out.get(p.id);
    const m = p.manifest ?? l?.manifest ?? unreadable(p);
    if (l) {
      l.installed = p;
      if (
        p.source === "registry" &&
        l.entry &&
        newer(l.entry.manifest.version, p.version)
      )
        l.update = l.entry.manifest;
      // What is on this computer: `update` and `entry` hold the registry's newer version, with its new permissions.
      if (p.manifest) l.manifest = p.manifest;
      if (p.source === "sideload") l.unverified = true;
    } else {
      out.set(p.id, {
        manifest: m,
        section: "community",
        reviewed: false,
        installed: p,
        update: null,
        unverified: p.source === "sideload",
        blocked: blocked.has(p.id),
        entry: null,
      });
    }
  }
  return [...out.values()];
}

/** The permissions an update adds that the pilot hasn't agreed to. */
export function addedPerms(l: Listing): Permission[] {
  if (!l.update || !l.installed) return [];
  return l.update.permissions.filter((p) => !l.installed!.acked.includes(p));
}

/** What plugin.toml `vehicles` calls a vehicle: the core's class, plus heli, VTOL and tracker it doesn't split out. */
export function pluginVehicleKind(v: {
  class: string | null;
  vtol?: string | null;
  mav_type?: number | null;
}): string {
  if (v.mav_type === 4) return "heli"; // MAV_TYPE_HELICOPTER
  if (v.mav_type === 5) return "tracker"; // MAV_TYPE_ANTENNA_TRACKER
  if (v.vtol === "yes") return "vtol";
  return v.class ?? "other";
}

/** Whether a plugin says it works with this vehicle (empty lists: every vehicle / firmware). */
export function worksWith(
  m: Manifest,
  v: {
    class: string | null;
    firmware: string | null;
    vtol?: string | null;
    mav_type?: number | null;
  } | null,
): boolean {
  if (!v) return true;
  if (m.vehicles.length && !m.vehicles.includes(pluginVehicleKind(v)))
    return false;
  if (m.firmware.length && v.firmware && !m.firmware.includes(v.firmware))
    return false;
  return true;
}

/**
 * Whether a sideloaded (unverified) plugin may run now: only while a log is
 * replayed or every connected drone is one of the app's simulators (built-in
 * or demo), unless the pilot allows it. The same rule as Rust's
 * `only_simulators` (src-tauri/plugins.rs): a running demo alone isn't
 * enough, since a real drone can join the fleet beside it.
 */
export function unverifiedMayRun(): boolean {
  if (usePlugins.getState().state?.allowUnverified) return true;
  if (useApp.getState().linkUrl?.startsWith("replay:")) return true;
  return useFleet.getState().vehicles.every((v) => v.sim || v.on_sim_link);
}

/** What `unverifiedMayRun` depends on, for components to re-render when it may change. */
export const unverifiedDeps = (
  vehicles: { sim?: boolean; on_sim_link?: boolean }[],
) => vehicles.map((v) => (v.sim || v.on_sim_link ? "s" : "r")).join("");

/** The plugin gadget kinds that can be added now: from installed, running UI plugins. */
export function pluginGadgets(): {
  plugin: Manifest;
  gadget: GadgetDef;
  key: string;
}[] {
  const st = usePlugins.getState().state;
  if (!st) return [];
  return st.installed
    .filter((p) => p.runs && p.manifest?.kind === "ui")
    .flatMap((p) =>
      p.manifest!.gadgets.map((g) => ({
        plugin: p.manifest!,
        gadget: g,
        key: `${p.id}/${g.id}`,
      })),
    );
}

let started = false;
/** Load the installed list at start, and the registry's list then about every hour. */
/**
 * Every window that can show plugin gadgets (main, pop-out map, gadget
 * boards) loads the installed list and follows changes made in any window.
 * Only the main window asks the registry again every hour.
 */
export function startPlugins() {
  if (started || !inTauri) return;
  started = true;
  // Driver plugins' state and the names of their values (imported late: it imports this module).
  void import("./pluginDrivers").then((d) => d.startDrivers());
  // Full-access plugins' programs: their state, and their proposals and pop-ups in the main window.
  void import("./pluginNative").then((n) => n.startNative());
  // Plugin settings changed in another window.
  void import("./pluginSettings").then((x) => x.startPluginSettings());
  void refreshPlugins().then(() => refreshIndex(false));
  void import("@tauri-apps/api/event").then(({ listen }) =>
    listen("plugins-changed", () => {
      void refreshPlugins();
      void refreshIndex(false);
    }),
  );
  if (!POPOUT) setInterval(() => void refreshIndex(false), 3600_000);
}

// The Agent MCP used to be built in. When the core dropped an old built-in
// install of it at this start, say once where it went (main window only).
let retiredShown = false;
usePlugins.subscribe((s) => {
  if (retiredShown || POPOUT || !s.state?.retired?.includes(MCP_ID)) return;
  retiredShown = true;
  useApp.getState().toast("info", i18n.t("plugins.mcpMoved"));
});

/** A pack that only carries recorded voices (one per language). */
export function isVoicePack(m: Manifest): boolean {
  return m.kind === "pack" && (m.voices?.length ?? 0) > 0 && !m.themes?.length && !m.hud_layouts?.length && !m.map_layers?.length && !m.checklists?.length && !m.scripts?.length;
}

/** What the search box matches: names, author, description, category and, for voices, the language in the app's language and in English. */
export function pluginSearchText(l: Listing, t: (k: string) => string, uiLang: string): string {
  const m = l.manifest;
  const parts = [pluginName(m), m.name, m.author, pluginDescription(m), m.description, t(`plugins.cat.${m.category}`)];
  for (const v of m.voices ?? []) {
    parts.push(v.name, v.lang);
    for (const at of [uiLang, "en"]) {
      try {
        parts.push(new Intl.DisplayNames([at], { type: "language" }).of(v.lang) ?? "");
      } catch {
        /* unknown code or no Intl.DisplayNames: the code itself still matches */
      }
    }
  }
  return parts.join("\n").toLowerCase();
}
