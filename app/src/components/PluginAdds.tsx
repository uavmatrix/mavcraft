// What a plugin adds to MavCraft, on its page (Plugins view), each with a
// link that opens it: its settings (shown further down the same page), its
// gadgets (added to or shown on the Fly view), and the views, drawers, chips
// and menus its plugin.toml lists under [[adds]]. Links only go to the app's
// own places; the core checks every `open` when it reads the manifest.
import { useTranslation } from "react-i18next";
import { useEffect, useState } from "react";
import {
  Activity,
  FileCode2,
  Gauge,
  LayoutPanelTop,
  ListChecks,
  ListTree,
  Map as MapIcon,
  MonitorCog,
  MousePointerClick,
  Palette,
  Plug,
  Replace,
  Server,
  Settings2,
  SquareMenu,
  type LucideIcon,
  AudioLines,
} from "lucide-react";
import { goView } from "../lib/calCancel";
import { SURFACE } from "../lib/gadgetBoard";
import {
  anyArmed,
  choiceName,
  commandPlaces,
  gadgetName,
  pluginAdds,
  settingHelp,
  settingName,
  pluginName,
  unverifiedMayRun,
  usePlugins,
  type AddDef,
  type AddKind,
  type Manifest,
  type VoiceDef,
  type SettingDef,
  type SettingValue,
} from "../lib/plugins";
import {
  addChecklist,
  applyHudLayout,
  applyPluginTheme,
  checklistAdded,
  installScript,
  scriptRefusal,
  layerKey,
  scriptFileName,
  showLayer,
  themeKey,
  usePluginLayers,
} from "../lib/pluginContent";
import { usePreflight } from "../lib/preflight";
import { useAlerts } from "../lib/alerts";
import { downloadVoice, playSample, removeVoice, voiceHere } from "../lib/voice/pluginVoices";
import { onPacksChanged } from "../lib/voice/clips";
import i18n from "../i18n";
import { useTools } from "../lib/tools";
import { ask } from "../lib/safety";
import { errorText } from "../lib/actions";
import { runPluginCommand } from "../lib/pluginCommands";
import { revealElement } from "../lib/settingsIndex";
import {
  drawerSide,
  live,
  useApp,
  type DrawerId,
  type View,
} from "../lib/store";
import { shownVehicle } from "../lib/shownVehicle";
import { groupOf, updateGroup } from "../lib/gadgetGroups";
import { addPluginGadget } from "./Gadgets";
import {
  canReplace,
  replacedBy,
  setReplacement,
  usePluginViews,
} from "../lib/pluginViews";
import {
  loadSettings,
  numberValue,
  setSetting,
  usePluginSettings,
} from "../lib/pluginSettings";
import { OnOff } from "./HeadingLegend";
import { NumField } from "./settings/NumField";

const ICON: Record<AddKind, LucideIcon> = {
  settings: Settings2,
  gadget: Gauge,
  chip: LayoutPanelTop,
  menu: SquareMenu,
  view: ListTree,
  map: MapIcon,
  server: Server,
  action: MousePointerClick,
  theme: Palette,
  hud: MonitorCog,
  checklist: ListChecks,
  script: FileCode2,
  voice: AudioLines,
  replace: Replace,
  value: Activity,
  other: Plug,
};

const CONTENT: ReadonlySet<AddKind> = new Set([
  "theme",
  "hud",
  "map",
  "checklist",
  "script",
  "voice",
]);

const flash = (el: HTMLElement | null) => {
  if (!el) return false;
  el.scrollIntoView({ block: "center", behavior: "smooth" });
  el.dataset.flash = "1";
  setTimeout(() => delete el.dataset.flash, 1800);
  return true;
};

/** Ids of this plugin's gadget `gadget` on the main Fly view. */
function onFly(
  m: Manifest,
  gadget: string,
  gadgets = useApp.getState().settings.gadgets,
) {
  const key = `${m.id}/${gadget}`;
  return gadgets
    .filter(
      (g) => g.kind === "plugin" && g.plugin === key && g.board === SURFACE,
    )
    .map((g) => g.id);
}

/** Follow an [[adds]] link; `reveal` is a selector for the row to show in a drawer. */
export async function openAdd(m: Manifest, open: string, reveal?: string) {
  if (open === "settings") {
    flash(
      document.querySelector<HTMLElement>(`[data-plugin-settings="${m.id}"]`),
    );
    return;
  }
  const [what, arg] = open.split(":") as [string, string];
  if (what === "view") {
    await goView(arg as View);
  } else if (what === "tools") {
    if (await goView("tools")) useTools.getState().set({ page: arg as never });
  } else if (what === "drawer") {
    const d = arg as DrawerId;
    // Flight drawers open over the Fly view.
    if (drawerSide(d) === "right" && !(await goView("fly"))) return;
    useApp.getState().showDrawer(d);
    // Open the sections around the row, scroll to it and flash it.
    if (reveal) void revealElement(reveal);
  } else if (what === "gadget") {
    const g = m.gadgets.find((x) => x.id === arg);
    if (!g || !(await goView("fly"))) return;
    const there = onFly(m, arg);
    // Let the Fly view lay itself out first, so the new gadget finds a free spot.
    if (!there.length) {
      // Let the Fly view lay itself out first, so the new gadget finds a free spot.
      setTimeout(
        () =>
          addPluginGadget(
            `${m.id}/${g.id}`,
            { w: g.width, h: g.height },
            gadgetName(m, g),
          ),
        250,
      );
      return;
    }
    // A collapsed group doesn't draw its gadgets: open it first.
    const gr = groupOf(there[0]);
    if (gr?.collapsed) updateGroup(gr.id, { collapsed: undefined });
    setTimeout(
      () =>
        flash(
          document.querySelector<HTMLElement>(`[data-gadget-id="${there[0]}"]`),
        ),
      250,
    );
  }
}

/** A theme, HUD layout, map layer, checklist or script: a button that uses it, and where it then is. */
function ContentLine({
  m,
  a,
  runs,
}: {
  m: Manifest;
  a: AddDef;
  runs: boolean;
}) {
  const { t } = useTranslation();
  const id = a.id.slice(a.id.indexOf(":") + 1);
  const theme =
    a.kind === "theme" ? m.themes?.find((x) => x.id === id) : undefined;
  const hud =
    a.kind === "hud" ? m.hud_layouts?.find((x) => x.id === id) : undefined;
  const layer =
    a.kind === "map" ? m.map_layers?.find((x) => x.id === id) : undefined;
  const list =
    a.kind === "checklist" ? m.checklists?.find((x) => x.id === id) : undefined;
  const script =
    a.kind === "script" ? m.scripts?.find((x) => x.id === id) : undefined;
  const voice =
    a.kind === "voice" ? m.voices?.find((x) => x.id === id) : undefined;
  const themeOn = useApp(
    (s) => !!theme && s.settings.pluginTheme === themeKey(m, theme),
  );
  const layerOn = usePluginLayers(
    (p) => !!layer && (p.shown[layerKey(m, layer)] ?? layer.on),
  );
  const listAdded = usePreflight(
    (p) => !!list && checklistAdded(m, list, p.settings),
  );
  const [busy, setBusy] = useState(false);
  const toast = useApp.getState().toast;
  const Icon = ICON[a.kind] ?? Plug;
  const place =
    a.kind === "theme"
      ? `${t("drawer.app")} › ${t("app.appearance")}`
      : a.kind === "hud"
        ? t("plugins.content.place.hud")
        : a.kind === "map"
          ? `${t("drawer.map")} › ${t("plugins.content.layers")}`
          : a.kind === "checklist"
            ? t("drawer.preflight")
            : a.kind === "voice"
              ? `${t("drawer.alerts")} › ${t("alerts.voice")}`
              : `${t("nav.tools")} › ${t("tools.pages.scripts")}`;
  let button: { label: string; on?: boolean; go: () => unknown } | null = null;
  if (theme)
    button = {
      label: themeOn ? t("plugins.content.inUse") : t("plugins.content.use"),
      on: themeOn,
      go: () => applyPluginTheme(m, theme),
    };
  if (hud)
    button = {
      label: t("plugins.content.useHud"),
      go: async () => {
        try {
          const v = await applyHudLayout(m, hud);
          toast(
            "ok",
            t("plugins.content.hudSet", {
              vehicle: t(`hudEdit.vehicleType.${v}`),
            }),
          );
        } catch (e) {
          toast("error", errorText(e));
        }
      },
    };
  if (layer)
    button = {
      label: layerOn ? t("plugins.content.hide") : t("plugins.content.show"),
      on: layerOn,
      go: () => showLayer(layerKey(m, layer), !layerOn),
    };
  if (list)
    button = {
      label: listAdded
        ? t("plugins.content.added")
        : t("plugins.content.addToPreflight"),
      on: listAdded,
      go: () => {
        addChecklist(m, list);
        toast("ok", t("plugins.content.checklistAdded", { name: a.name }));
      },
    };
  if (script)
    button = {
      label: t("plugins.content.install"),
      go: async () => {
        if (anyArmed()) return toast("warn", t("plugins.content.disarmFirst"));
        // The drone the pilot confirms is the one it goes on.
        const sysid = shownVehicle();
        const why = scriptRefusal(script, sysid === null ? null : live.t);
        if (why || sysid === null)
          return toast("warn", t(`plugins.content.${why ?? "noVehicle"}`));
        const file = scriptFileName(script);
        if (
          !(await ask({
            key: "pluginScript",
            vars: { file, plugin: pluginName(m) },
            danger: false,
            vehicle: sysid,
          }))
        )
          return;
        try {
          await installScript(m, script, sysid);
          toast("ok", t("plugins.content.scriptInstalled", { file }));
        } catch (e) {
          const known =
            e instanceof Error &&
            (e.message === "armed" || e.message === "vehicleChanged");
          toast(
            "error",
            known
              ? t(
                  e.message === "armed"
                    ? "plugins.content.disarmFirst"
                    : "plugins.content.vehicleChanged",
                )
              : errorText(e),
          );
        }
      },
    };
  if (voice)
    button = {
      label: t("plugins.content.playSample"),
      go: async () => {
        try {
          await playSample(m, voice, runs, useAlerts.getState().volume);
        } catch {
          toast("warn", t("plugins.content.sampleFailed"));
        }
      },
    };
  return (
    <div className="flex items-start gap-2 py-1" data-plugin-add={a.id}>
      <Icon size={13} className="mt-0.5 shrink-0 text-primary" />
      <div className="min-w-0 flex-1">
        <div className="text-[12px] leading-snug">{a.name}</div>
        <div className="text-[10.5px] text-dim leading-snug">
          {t(`plugins.addsList.kind.${a.kind}`)} · {place}
        </div>
        {script && (
          <div className="text-[10.5px] text-muted leading-snug mt-0.5">
            {script.description}
          </div>
        )}
      </div>
      {voice && <VoiceGet m={m} v={voice} runs={runs} />}
      {button && (
        <button
          className="btn h-6 px-2 text-[11px] shrink-0 disabled:opacity-40"
          data-on={button.on || undefined}
          disabled={(!runs && !(voice?.sample_url)) || busy || (button.on && a.kind !== "map")}
          title={runs || voice?.sample_url ? undefined : t("plugins.addsList.turnOnFirst")}
          onClick={async () => {
            setBusy(true);
            try {
              await button.go();
            } finally {
              setBusy(false);
            }
          }}
          data-plugin-add-open={a.id}
        >
          {button.label}
        </button>
      )}
      {a.open &&
        runs &&
        (a.kind === "theme" ||
          a.kind === "map" ||
          a.kind === "script" ||
          a.kind === "voice" ||
          a.kind === "checklist") && (
          <button
            className="btn btn-ghost h-6 px-1.5 text-[11px] shrink-0"
            onClick={() => void openAdd(m, a.open!, a.reveal)}
            title={t("plugins.addsList.open")}
          >
            {t("plugins.addsList.open")}
          </button>
        )}
    </div>
  );
}

/**
 * A view the plugin can stand in for: off until the pilot turns it on here;
 * then the view shows the plugin's gadget, with "Use built-in view" over it.
 */
function ReplaceLine({
  m,
  a,
  runs,
}: {
  m: Manifest;
  a: AddDef;
  runs: boolean;
}) {
  const { t } = useTranslation();
  const view = a.id.slice(a.id.indexOf(":") + 1);
  const on = usePluginViews((p) => replacedBy(view, m.id, p.on));
  const other = usePluginViews((p) =>
    p.on[view] && p.on[view] !== m.id ? p.on[view] : null,
  );
  const st = usePlugins((s) => s.state);
  const inst = st?.installed.find((p) => p.id === m.id);
  // Agreed to (an update that adds ui.replace asks first) and allowed to run now.
  const may = !!canReplace(view, inst, st, unverifiedMayRun);
  const viewName = t(`nav.${view}`);
  return (
    <div className="flex items-start gap-2 py-1" data-plugin-add={a.id}>
      <Replace size={13} className="mt-0.5 shrink-0 text-primary" />
      <div className="min-w-0 flex-1">
        <div className="text-[12px] leading-snug">{a.name}</div>
        <div className="text-[10.5px] text-dim leading-snug">
          {t("plugins.addsList.kind.replace")} · {viewName}
          {on ? ` · ${t("plugins.replace.isOn")}` : ""}
        </div>
        {other && !on && (
          <div className="text-[10.5px] text-muted leading-snug">
            {t("plugins.replace.otherOn", {
              name:
                pluginName(
                  st?.installed.find((p) => p.id === other)?.manifest,
                ) || other,
            })}
          </div>
        )}
      </div>
      <button
        className="btn h-6 px-2 text-[11px] shrink-0 disabled:opacity-40"
        data-on={on || undefined}
        disabled={!runs || (!on && !may)}
        title={runs ? undefined : t("plugins.addsList.turnOnFirst")}
        onClick={() => setReplacement(view, on ? null : m.id)}
        data-plugin-add-open={a.id}
      >
        {on
          ? t("plugins.replace.useBuiltIn")
          : t("plugins.replace.useInstead", { view: viewName })}
      </button>
      {on && runs && (
        <button
          className="btn btn-ghost h-6 px-1.5 text-[11px] shrink-0"
          onClick={() => void openAdd(m, a.open!, a.reveal)}
          title={t("plugins.addsList.open")}
        >
          {t("plugins.addsList.open")}
        </button>
      )}
    </div>
  );
}

function Line({ m, a, runs }: { m: Manifest; a: AddDef; runs: boolean }) {
  const { t } = useTranslation();
  const cmd = a.id.startsWith("command:")
    ? m.commands?.find((c) => `command:${c.id}` === a.id)
    : undefined;
  const [what, arg] = (a.open ?? "").split(":");
  // Whether this gadget is on the Fly view now (moving it to a pop-out changes that too), so the button says Add or Show.
  const shown = useApp(
    (s) => what === "gadget" && onFly(m, arg, s.settings.gadgets).length > 0,
  );
  const Icon = ICON[a.kind] ?? Plug;
  const place =
    a.place ??
    (a.open === "settings"
      ? t("plugins.addsList.place.settings")
      : what === "gadget"
        ? `${t("nav.fly")} › ${t("gadget.add")}`
        : what === "view"
          ? t(`nav.${arg}`)
          : what === "drawer"
            ? t(`drawer.${arg}`)
            : "");
  const label =
    what === "gadget"
      ? shown
        ? t("plugins.addsList.show")
        : t("plugins.addsList.addToFly", { view: t("nav.fly") })
      : t("plugins.addsList.open");
  return (
    <div className="flex items-start gap-2 py-1" data-plugin-add={a.id}>
      <Icon size={13} className="mt-0.5 shrink-0 text-primary" />
      <div className="min-w-0 flex-1">
        <div className="text-[12px] leading-snug">{a.name}</div>
        <div className="text-[10.5px] text-dim leading-snug">
          {t(`plugins.addsList.kind.${a.kind}`)}
          {place ? ` · ${place}` : ""}
        </div>
      </div>
      {a.open && (
        <button
          className="btn h-6 px-2 text-[11px] shrink-0 disabled:opacity-40"
          disabled={!runs}
          title={runs ? undefined : t("plugins.addsList.turnOnFirst")}
          onClick={() => void openAdd(m, a.open!, a.reveal)}
          data-plugin-add-open={a.id}
        >
          {label}
        </button>
      )}
      {!a.open && cmd && commandPlaces(cmd).includes("palette") && (
        <button
          className="btn h-6 px-2 text-[11px] shrink-0 disabled:opacity-40"
          disabled={!runs}
          onClick={() => void runPluginCommand(m, cmd)}
          data-plugin-add-open={a.id}
        >
          {t("plugins.content.run")}
        </button>
      )}
    </div>
  );
}

/** Download / Remove for a voice the pilot fetches on the plugin's page. */
function VoiceGet({ m, v, runs }: { m: Manifest; v: VoiceDef; runs: boolean }) {
  const { t } = useTranslation();
  const [, bump] = useState(0);
  const [busy, setBusy] = useState(false);
  useEffect(() => onPacksChanged(() => bump((n) => n + 1)), []);
  const inUse = useAlerts((a) => a.natural && (a.voiceLang || i18n.language) === v.lang);
  if (!v.archive) return null;
  const here = voiceHere(m, v);
  const toast = useApp.getState().toast;
  const run = async (f: () => Promise<void>) => {
    setBusy(true);
    try {
      await f();
    } catch (e) {
      toast("error", t("plugins.content.voiceFailed", { name: v.name, error: errorText(e) }));
    } finally {
      setBusy(false);
    }
  };
  if (!here)
    return (
      <button
        className="btn btn-primary h-6 px-2 text-[11px] shrink-0 disabled:opacity-40"
        disabled={!runs || busy}
        title={runs ? undefined : t("plugins.addsList.turnOnFirst")}
        onClick={() => void run(() => downloadVoice(m, v))}
        data-voice-download={v.id}
      >
        {busy ? t("plugins.content.downloading") : t("plugins.content.download", { size: `${(v.archive.size / 1e6).toFixed(1)} MB` })}
      </button>
    );
  return (
    <>
      {inUse && <span className="text-[10.5px] text-ok shrink-0 mt-1">{t("plugins.content.inUse")}</span>}
      <button className="btn btn-ghost h-6 px-1.5 text-[11px] shrink-0" disabled={busy} onClick={() => void run(() => removeVoice(m, v))} data-voice-remove={v.id}>
        {t("plugins.content.remove")}
      </button>
    </>
  );
}

/** "Adds to MavCraft": the list with links. Links work once the plugin runs. */
export function PluginAdds({ m, runs }: { m: Manifest; runs: boolean }) {
  const { t } = useTranslation();
  const list = pluginAdds(m);
  if (!list.length) return null;
  return (
    <div data-testid="plugin-adds">
      <div className="text-[10px] font-semibold uppercase tracking-wider text-dim">
        {t("plugins.addsList.title")}
      </div>
      <div className="flex flex-col">
        {list.map((a) =>
          a.kind === "replace" && a.id.startsWith("replace:") ? (
            <ReplaceLine key={a.id} m={m} a={a} runs={runs} />
          ) : CONTENT.has(a.kind) && a.id.includes(":") ? (
            <ContentLine key={a.id} m={m} a={a} runs={runs} />
          ) : (
            <Line key={a.id} m={m} a={a} runs={runs} />
          ),
        )}
      </div>
      {!runs && (
        <div className="text-[10.5px] text-dim leading-snug">
          {t("plugins.addsList.turnOnFirst")}
        </div>
      )}
    </div>
  );
}

/**
 * The plugin's `[[settings]]` on its page, once it is installed: a switch, a
 * number, a line of text or a choice each. The core checks every value
 * against the manifest and passes it on to the plugin.
 */
export function PluginSettings({
  m,
  installed,
}: {
  m: Manifest;
  installed: boolean;
}) {
  const { t } = useTranslation();
  const view = usePluginSettings((s) => s.byId[m.id]);
  const defs = m.settings ?? [];
  useEffect(() => {
    if (installed && defs.length) void loadSettings(m.id).catch(() => {});
  }, [installed, m.id, m.version, defs.length]);
  if (!defs.length || !installed) return null;
  const save = (d: SettingDef, v: SettingValue) =>
    void setSetting(m.id, d.id, v).catch((e) =>
      useApp
        .getState()
        .toast("error", t("plugins.failed", { error: errorText(e) })),
    );
  return (
    <div className="flex flex-col gap-1" data-plugin-settings={m.id}>
      <div className="text-[10px] font-semibold uppercase tracking-wider text-dim">
        {t("plugins.settings.title")}
      </div>
      {defs.map((d) => {
        const v = view?.values[d.id] ?? d.default ?? null;
        const help = settingHelp(m, d);
        return (
          <div
            key={d.id}
            className="flex flex-col gap-0.5 py-0.5"
            data-setting={d.id}
          >
            <div className="flex items-center justify-between gap-2">
              <span className="text-[12px] min-w-0 truncate">
                {settingName(m, d)}
              </span>
              {d.kind === "secret" ? (
                <SecretField
                  d={d}
                  isSet={!!view?.secrets_set?.includes(d.id)}
                  session={!!view?.secrets_session?.includes(d.id)}
                  save={(x) => save(d, x)}
                />
              ) : (
                <SettingField m={m} d={d} v={v} save={(x) => save(d, x)} />
              )}
            </div>
            {help && (
              <div className="text-[10.5px] text-dim leading-snug">{help}</div>
            )}
          </div>
        );
      })}
    </div>
  );
}

/**
 * A secret (an API key): typed once, kept in the system keychain, never shown
 * again. The field says whether one is set and offers Change and Remove.
 */
function SecretField({
  d,
  isSet,
  session,
  save,
}: {
  d: SettingDef;
  isSet: boolean;
  session: boolean;
  save: (v: string) => void;
}) {
  const { t } = useTranslation();
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState("");
  const done = (v: string | null) => {
    // Saved exactly as typed: a token may start or end with a space.
    if (v !== null && v.trim()) save(v);
    setText("");
    setEditing(false);
  };
  if (!editing && isSet)
    return (
      <span
        className="flex items-center gap-1.5 text-[11.5px]"
        data-secret={d.id}
      >
        {session ? (
          <span
            className="text-warn"
            title={t("plugins.settings.secretSessionHelp")}
          >
            {t("plugins.settings.secretSession")}
          </span>
        ) : (
          <span className="text-ok">{t("plugins.settings.secretSet")}</span>
        )}
        <button
          className="btn h-6 px-2 text-[11px]"
          onClick={() => setEditing(true)}
        >
          {t("plugins.settings.secretChange")}
        </button>
        <button className="btn h-6 px-2 text-[11px]" onClick={() => save("")}>
          {t("plugins.settings.secretRemove")}
        </button>
      </span>
    );
  return (
    <span className="flex items-center gap-1.5" data-secret={d.id}>
      <input
        type="password"
        autoComplete="off"
        className="input h-6 text-xs w-44"
        aria-label={d.name}
        placeholder={t("plugins.settings.secretPlaceholder")}
        value={text}
        maxLength={d.max_len ?? 200}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") done(text);
          if (e.key === "Escape") done(null);
        }}
      />
      <button
        className="btn h-6 px-2 text-[11px]"
        disabled={!text.trim()}
        onClick={() => done(text)}
      >
        {t("plugins.settings.secretSave")}
      </button>
      {isSet && (
        <button className="btn h-6 px-2 text-[11px]" onClick={() => done(null)}>
          {t("common.cancel")}
        </button>
      )}
    </span>
  );
}

function SettingField({
  m,
  d,
  v,
  save,
}: {
  m: Manifest;
  d: SettingDef;
  v: SettingValue | null;
  save: (v: SettingValue) => void;
}) {
  const [text, setText] = useState(typeof v === "string" ? v : "");
  useEffect(() => setText(typeof v === "string" ? v : ""), [v]);
  switch (d.kind) {
    case "toggle":
      return <OnOff on={v === true} set={save} />;
    case "number": {
      const digits = d.integer ? 0 : 2;
      return (
        <NumField
          value={typeof v === "number" ? v : (d.min ?? 0)}
          min={d.min ?? -1e12}
          max={d.max ?? undefined}
          digits={digits}
          unit={d.unit ?? undefined}
          width="w-20"
          onCommit={(x) => {
            const n = numberValue(d, x);
            if (n != null) save(n);
          }}
        />
      );
    }
    case "choice":
      return (
        <select
          className="input h-6 text-xs"
          aria-label={d.name}
          value={typeof v === "string" ? v : ""}
          onChange={(e) => save(e.target.value)}
        >
          {(d.choices ?? []).map((c) => (
            <option key={c.id} value={c.id}>
              {choiceName(m, d, c)}
            </option>
          ))}
        </select>
      );
    default:
      return (
        <input
          className="input h-6 text-xs w-44"
          aria-label={d.name}
          value={text}
          maxLength={d.max_len ?? 200}
          onChange={(e) => setText(e.target.value)}
          onBlur={() => text !== v && save(text)}
          onKeyDown={(e) =>
            e.key === "Enter" && (e.target as HTMLInputElement).blur()
          }
        />
      );
  }
}
