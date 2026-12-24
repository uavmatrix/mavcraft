// Every setting the palette can jump to: the drawer it lives in and the i18n
// key of its row label or section title. Choosing one opens the drawer and
// scrolls the row into view with a short highlight (revealSetting).
// settingsIndex.test.ts checks that each key exists in English.
import { setFold } from "./folds";
import { mainOnly } from "./popout";
import i18n from "../i18n";
import { useApp, type DrawerId } from "./store";

export interface SettingEntry {
  drawer: DrawerId;
  /** i18n key of the row label or section title, as shown in the drawer. */
  key: string;
  /** Extra search words. */
  kw?: string;
  /** The section (data-fold) the row or title is in, where its label isn't the only one like it in the drawer. */
  fold?: string;
  /** Settings of a built-in plugin: they live on that plugin's page (Plugins view), not in `drawer`. */
  plugin?: string;
}

/**
 * Labels that appear twice in one drawer, in English ("Battery low" is both what
 * to announce and the warning threshold) or in another language ("Source" and
 * "Sources" are one word in Japanese). settingsIndex.test.ts finds missing ones.
 */
const FOLDS: Record<string, string> = {
  "alerts.voiceName": "alerts.voice",
  "alerts.battLowPct": "alerts.thresholds",
  "map.elevation": "map.base",
  "weather.level": "map.weather",
  "video.source": "video.source",
  "video.sources": "video.sources",
};

const e = (
  drawer: DrawerId,
  keys: string[],
  kw: Record<string, string> = {},
): SettingEntry[] =>
  keys.map((key) => ({ drawer, key, kw: kw[key], fold: FOLDS[key] }));

export const SETTINGS_INDEX: SettingEntry[] = [
  ...e("map", ["map.teleStrip"], {
    "map.teleStrip":
      "telemetry strip readout alt gs vs hdg home wp thr current values",
  }),
  ...e("vehicle", ["actions.takeoffAlt", "actions.modes", "health.title"], {
    "actions.takeoffAlt": "takeoff altitude default",
    "health.title": "sensors health prearm",
  }),
  ...e(
    "preflight",
    [
      "preflight.automatic",
      "preflight.manual",
      "preflight.options",
      "preflight.warnOnArm",
    ],
    { "preflight.automatic": "checks", "preflight.warnOnArm": "arm warning" },
  ),
  ...e(
    "alerts",
    [
      "alerts.voice",
      "alerts.announce",
      "alerts.thresholds",
      "alerts.speech",
      "alerts.voiceName",
      "alerts.fallbackVoice",
      "alerts.volume",
      "alerts.rate",
      "alerts.beep",
      "alerts.readoutEvery",
      "alerts.altCallout",
      "alerts.statusSeverity",
      "alerts.battLowV",
      "alerts.battCritV",
      "alerts.battLowPct",
      "alerts.battCritPct",
      "alerts.cellSpreadV",
      "alerts.rssiLow",
      "alerts.linkLossPct",
      "alerts.altMax",
      "alerts.distMax",
    ],
    {
      "alerts.battLowV": "battery voltage callout warning",
      "alerts.battCritV": "battery voltage critical",
      "alerts.cellSpreadV": "cell imbalance battery",
      "alerts.speech": "voice speech mute",
      "alerts.voiceName": "voice human recorded ava natural language callouts",
      "alerts.fallbackVoice": "system voice ava missing lines",
      "alerts.altMax": "altitude limit",
    },
  ),
  ...e(
    "alerts",
    [
      "messages.settingsPane.popups",
      "messages.settingsPane.position",
      "messages.settingsPane.textSize",
      "messages.settingsPane.popupFrom",
      "messages.settingsPane.autopilotFrom",
      "messages.settingsPane.critFor",
      "messages.settingsPane.panel",
      "messages.settingsPane.group",
      "messages.settingsPane.active",
      "silence.title",
      "messages.settingsPane.muted",
    ],
    {
      "messages.settingsPane.popups": "toast notification error popup",
      "messages.settingsPane.position": "toast location corner",
      "messages.settingsPane.textSize": "font larger bigger",
      "messages.settingsPane.group": "repeat duplicate dedupe count",
      "silence.title": "silence snooze mute alarm for minutes unsilence",
      "messages.settingsPane.muted": "mute hide ignore",
    },
  ),
  ...e("alerts", ["warnRules.title"], {
    "warnRules.title":
      "warning manager custom alert rule threshold rpm temperature speak condition",
  }),
  ...e(
    "video",
    [
      "video.source",
      "video.sources",
      "video.display",
      "video.decoding",
      "video.storage",
      "video.autoStart",
      "video.mainView",
      "video.hudOverlay",
      "video.followActive",
      "video.maxStreamsSetting",
      "video.aspect",
      "video.lowLatency",
      "video.decoderPriority",
      "video.recordFormat",
      "video.maxStorage",
      "video.autoDelete",
    ],
    {
      "video.recordFormat": "recording mp4 mkv",
      "video.lowLatency": "latency delay",
      "video.hudOverlay": "hud overlay",
      "video.followActive": "camera switch vehicle follow",
      "video.maxStreamsSetting": "streams cameras limit how many",
    },
  ),
  ...e("video", ["goLive.title"], {
    "goLive.title": "go live stream youtube twitch facebook rtmp rtmps srt broadcast streaming internet sound audio aac microphone",
  }),
  ...e("video", ["hudOut.title", "hudOut.rtsp", "hudOut.udp"], {
    "hudOut.title":
      "hud output stream share obs vlc record osd overlay rtsp rtp restream",
    "hudOut.rtsp": "rtsp server stream",
    "hudOut.udp": "rtp udp send stream qgc",
  }),
  ...e(
    "link",
    [
      "link.connectTitle",
      "link.recent",
      "link.type",
      "link.serialPort",
      "link.baud",
      "link.host",
      "link.port",
      "link.listenPort",
      "groundStation.title",
      "groundStation.sysid",
      "groundStation.heartbeat",
      "groundStation.forwarding",
      "groundStation.forwardEnable",
      "groundStation.forwardHost",
      "cot.title",
      "cot.target",
      "cot.callsign",
      "rates.title",
      "rates.mode",
      "signing.title",
      "signing.sign",
      "signing.allowUnsigned",
    ],
    {
      "link.baud": "baudrate serial speed",
      "rates.title": "stream rates hz telemetry bandwidth",
      "signing.title": "signing key passphrase security",
      "groundStation.forwarding": "forward udp mavlink router",
      "cot.title":
        "tak atak wintak itak cursor on target cot situational awareness",
    },
  ),
  ...e(
    "map",
    [
      "map.base",
      "map.provider",
      "map.type",
      "map.dark",
      "map.elevation",
      "map3d.section",
      "map3d.exaggeration",
      "map3d.limit",
      "synth.title",
      "synth.behindHud",
      "map.tokens",
      "map.mapboxStyle",
      "map.custom",
      "map.cache",
      "map.cacheMem",
      "map.cacheDisk",
      "map.offline.title",
      "airspace.title",
      "airspace.openaip",
      "airspace.files",
      "airspace.airports",
      "airspace.ring",
      "airspace.planCheck",
      "weather.title",
      "weather.showRadar",
      "weather.source",
      "weather.showWind",
      "weather.level",
      "weather.forecast",
      "weather.showBar",
      "weather.briefing",
      "weather.limits",
      "weather.openMeteo",
      "map.lines.title",
      "map.lines.legend",
      "map.lines.length",
      "map.lines.fleet",
      "map.lines.iconSize",
      "proximity.onMap",
      "vehicleLabel.title",
      "vehicleLabel.fields",
      "adsb.title",
      "adsb.show",
      "adsb.sourceLabel",
      "adsb.labels",
      "adsb.ogn.title",
      "adsb.ogn.show",
      "adsb.ogn.names",
      "adsb.proximity",
      "adsb.warnWithin",
      "adsb.advWithin",
      "map.planning",
      "map.defaultAlt",
      "planner.takeoffAlt",
      "planner.frame",
      "planner.speed",
      "planner.acceptRadius",
      "planner.holdS",
      "planner.spline",
      "cursorInfo.title",
      "cursorInfo.format",
    ],
    {
      "map3d.section":
        "3d view terrain buildings cesium ion google photorealistic token key",
      "map3d.exaggeration": "3d terrain height scale",
      "map3d.limit": "google 3d sessions budget usage",
      "synth.title":
        "synthetic vision terrain camera fpv fov tilt servo gimbal",
      "synth.behindHud": "synthetic vision terrain hud no video",
      "map.offline.title": "offline download area tiles",
      "adsb.title": "adsb traffic aircraft",
      "map.lines.title": "heading lines",
      "map.lines.legend": "direction lines legend key colours hide help",
      "proximity.onMap": "proximity radar obstacle avoidance lidar",
      "vehicleLabel.title": "vehicle label name tag callout above icon",
      "cursorInfo.format": "coordinates mgrs dms utm",
      "airspace.title":
        "airspace ctr tma restricted danger prohibited no fly zone openaip",
      "airspace.airports": "airports airfield heliport ourairports",
      "airspace.files": "openair import airspace file",
      "weather.title": "weather forecast meteo met",
      "weather.showRadar": "rain radar precipitation showers rainviewer nexrad",
      "weather.showWind": "wind particles arrows animated streamlines",
      "weather.level": "wind aloft altitude pressure level 850 hpa",
      "weather.forecast": "forecast hours ahead time",
      "weather.briefing": "launch site weather briefing go no go gusts rain kp",
      "weather.limits": "weather limits max wind gust rain temperature kp",
      "weather.openMeteo": "open-meteo api key commercial",
      "adsb.ogn.title":
        "ogn open glider network flarm fanet gliders paragliders",
      "adsb.ogn.show": "ogn gliders flarm traffic",
    },
  ),
  ...e(
    "logs",
    [
      "logs.recording",
      "logs.telemetryLog",
      "logs.maxAge",
      "logs.maxTotal",
      "logs.afterFlight",
      "logs.csv",
      "logs.folder",
      "logs.files",
    ],
    {
      "logs.telemetryLog": "tlog record armed always",
      "logs.maxAge": "delete cleanup age",
      "logs.maxTotal": "folder size limit disk space gb delete cleanup",
    },
  ),
  ...e(
    "app",
    [
      "app.appearance",
      "app.theme",
      "app.language",
      "display.scale",
      "start.title",
      "units.title",
      "units.preset",
      "ai.section",
      "updates.title",
      "updates.channel",
      "updates.auto",
      "fileTypes.title",
      "fileTypes.makeDefault",
      "app.about",
    ],
    {
      "fileTypes.title":
        "open with file association double click tlog bin ulg plan waypoints explorer finder",
      "fileTypes.makeDefault":
        "default app open with tlog bin ulg mission planner windows",
      "start.title": "home welcome launch drones connect",
      "display.scale": "zoom size ui scale",
      "units.title": "units metric imperial feet",
      "ai.section": "ai assistant chat claude openai gpt ollama llm ask help",
      "updates.channel": "beta stable update",
    },
  ),
  // The pilot's limits for every flying plugin (the Agent MCP included), in App › Plugins.
  ...e("app", ["agent.limitsTitle"], {
    "agent.limitsTitle":
      "flying plugins limits altitude radius speed battery tilt agent mcp claude ai autonomous",
  }),
  ...e("assistant", ["ai.enable", "ai.provider", "ai.apiKey"], {
    "ai.enable": "ai assistant on off enable chat claude openai gpt ollama llm",
    "ai.provider": "ai provider anthropic openai ollama own server model",
    "ai.apiKey": "ai api key token anthropic openai",
  }),
  ...e(
    "help",
    [
      "diagnostics.title",
      "diagnostics.verbose",
      "help.resources",
      "app.shortcuts",
    ],
    {
      "app.shortcuts": "keys keyboard hotkeys",
      "diagnostics.title":
        "report problem bug support bundle download logs crash zip",
      "diagnostics.verbose": "debug logging verbose log level",
    },
  ),
];

/**
 * Scroll the setting labelled `label` into view and flash it, once its drawer
 * has rendered. `fold` names its section where the label isn't unique. Gives up
 * after about a second, with a note. Drawers live in the main window, so from a
 * pop-out this runs there.
 */
export const revealSetting = mainOnly("revealSetting", revealSettingHere);

/** Ids of the collapsed sections (data-fold) that hold `el`, innermost first; a header's own section counts. */
export function closedFolds(el: Element | undefined): string[] {
  const out: string[] = [];
  for (
    let f = el?.closest<HTMLElement>("[data-fold]");
    f;
    f = f.parentElement?.closest<HTMLElement>("[data-fold]") ?? null
  ) {
    if (f.dataset.open !== "true" && f.dataset.fold) out.push(f.dataset.fold);
  }
  return out;
}

/** Of the elements with the wanted label, those to go to: in `fold` when given, its rows before its own title. */
export function inFold(els: HTMLElement[], fold?: string): HTMLElement[] {
  if (!fold) return els;
  const inside = els.filter((x) => {
    for (
      let f = x.closest<HTMLElement>("[data-fold]");
      f;
      f = f.parentElement?.closest<HTMLElement>("[data-fold]") ?? null
    )
      if (f.dataset.fold === fold) return true;
    return false;
  });
  const rows = inside.filter((x) => !x.hasAttribute("data-fold-title"));
  return rows.length ? rows : inside.length ? inside : els;
}

function revealSettingHere(label: string, fold?: string) {
  const want = label.trim();
  revealWhere(
    () => {
      const same = [
        ...document.querySelectorAll<HTMLElement>(
          "aside h4, aside [data-fold-title], aside [data-subtitle], aside span.text-sm, [data-drawer] h4, [data-drawer] [data-fold-title], [data-drawer] [data-subtitle], [data-drawer] span.text-sm",
        ),
      ].filter((x) => x.textContent?.trim() === want);
      const all = inFold(same, fold);
      return { el: all.find((x) => x.offsetParent !== null), any: all[0] };
    },
    (el) => {
      const head = el.closest<HTMLElement>("[data-fold-head]");
      return (
        head ??
        (el.tagName === "H4" || el.hasAttribute("data-subtitle")
          ? el
          : (el.parentElement ?? el))
      );
    },
    // Rows that depend on other settings (Serial port with UDP picked, Recent
    // with no recent links, Acceptance radius with spline waypoints) aren't
    // drawn: say so instead of opening the drawer and doing nothing.
    // A direct answer to a pick: shown whatever the pop-up level (as SilenceMenu does).
    () =>
      useApp
        .getState()
        .toast("info", i18n.t("palette.notShown", { label: want }), {
          popupFrom: "info",
        }),
  );
}

/**
 * Scroll the drawer element that matches `selector` into view and flash it,
 * opening the sections around it first. Gives up quietly after about a second.
 */
export const revealElement = mainOnly("revealElement", (selector: string) => {
  revealWhere(
    () => {
      const all = [...document.querySelectorAll<HTMLElement>(selector)];
      return { el: all.find((x) => x.offsetParent !== null), any: all[0] };
    },
    (el) => el,
    () => undefined,
  );
});

/** Look for an element (`find`) until the drawer has drawn it, open its sections, then scroll to and flash `target(el)`. */
function revealWhere(
  find: () => { el?: HTMLElement; any?: HTMLElement },
  target: (el: HTMLElement) => HTMLElement,
  missing: () => unknown,
) {
  const started = Date.now();
  const step = () => {
    const { el, any } = find();
    // A row in a collapsed section (perhaps inside another one), or a section
    // header: open every section around it first, then look again.
    const closed = closedFolds(el ?? any);
    if (closed.length) {
      for (const id of closed) setFold(id, true);
      if (!el) return retry();
    }
    if (el) {
      const t = target(el);
      t.scrollIntoView({ block: "center", behavior: "smooth" });
      t.dataset.flash = "1";
      setTimeout(() => delete t.dataset.flash, 1800);
      return;
    }
    retry();
  };
  const retry = () => {
    // Give the drawer about 1.5 s to draw (timers can run slower than asked).
    if (Date.now() - started < 1500) setTimeout(step, 30);
    else missing();
  };
  setTimeout(step, 30);
}
