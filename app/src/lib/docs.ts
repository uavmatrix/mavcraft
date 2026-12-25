// Where the "Read more" links point: the MavCraft guide on the UAVmatrix docs
// site. Each drawer has a page or a place on one, and so has each section in a
// drawer. The docs site has the same languages as the app, and the links open
// the reader's own.
import type { DrawerId } from "./store";

const SITE = "https://docs.uavmatrix.com";

/** App languages the docs site is translated into, and their folder there. */
export const DOCS_LOCALES: Record<string, string> = {
  es: "es",
  fr: "fr",
  de: "de",
  it: "it",
  nl: "nl",
  pl: "pl",
  pt: "pt",
  fi: "fi",
  ru: "ru",
  uk: "uk",
  tr: "tr",
  hi: "hi",
  th: "th",
  vi: "vi",
  id: "id",
  ms: "ms",
  fil: "fil",
  ja: "ja",
  ko: "ko",
  sv: "sv",
  da: "da",
  nb: "nb",
  cs: "cs",
  sk: "sk",
  hu: "hu",
  ro: "ro",
  bg: "bg",
  hr: "hr",
  "sr-Latn": "sr",
  lt: "lt",
  el: "el",
  he: "he",
  ar: "ar",
  "zh-Hans": "zh-cn",
  "zh-Hant": "zh-tw",
};

/** The full address of a guide page ("video/#decoding") in the app's language. */
export function docUrl(path: string, lang = "en"): string {
  const locale = DOCS_LOCALES[lang];
  return `${SITE}/${locale ? `${locale}/` : ""}mavcraft/${path}`;
}

/** Guide pages of whole drawers. A drawer that isn't here shows no link. */
export const DRAWER_DOCS: Partial<Record<DrawerId, string>> = {
  link: "connections/",
  sim: "simulator/",
  vehicle: "settings/vehicle/",
  outputs: "settings/vehicle/#outputs",
  preflight: "settings/vehicle/#preflight",
  safety: "settings/safety/",
  alerts: "settings/messages-and-alerts/",
  video: "settings/video/",
  map: "settings/map/",
  status: "settings/#status",
  share: "share/",
  logs: "settings/app/#logs",
  app: "settings/app/",
  help: "settings/app/#help",
};

/**
 * The guide of each section: by its fold id ("video.goLive"), or by a name of
 * its own for sections that don't fold. docs.test.ts fails when a section of a
 * settings drawer is missing here.
 */
export const SECTION_DOCS = {
  // Connections
  "link.connect": "connections/#two-ways-to-connect",
  "link.switch": "connections/#two-ways-to-connect",
  "link.manual": "connections/#connect-a-local-link",
  "link.fleets": "connections/#saved-fleets",
  "link.you": "connections/#your-position",
  "link.demo": "connections/#demo",
  "link.advanced": "connections/#advanced",
  // Simulator
  "sim.advanced": "simulator/#advanced",
  // Vehicle
  "vehicle.actions": "settings/vehicle/#actions",
  "vehicle.modes": "settings/vehicle/#flight-modes",
  "vehicle.health": "settings/vehicle/#health",
  "vehicle.setup": "settings/vehicle/#setup-and-calibration",
  // Outputs
  "outputs.servos": "settings/vehicle/#servo-outputs",
  "outputs.relays": "settings/vehicle/#relays",
  "outputs.aux": "settings/vehicle/#aux-functions",
  "outputs.px4Actuators": "settings/vehicle/#px4-outputs",
  "outputs.px4Live": "settings/vehicle/#px4-outputs",
  // Preflight
  "preflight.autopilot": "settings/vehicle/#autopilot-checks",
  "preflight.automatic": "settings/vehicle/#automatic-checks",
  "preflight.manual": "settings/vehicle/#manual-checks",
  "preflight.options": "settings/vehicle/#preflight-options",
  // Safety
  "safety.battery": "settings/safety/#battery",
  "safety.radio": "settings/safety/#radio",
  "safety.gcs": "settings/safety/#gcs-link",
  "safety.ekf": "settings/safety/#ekf",
  "safety.return": "settings/safety/#return",
  "safety.fence": "settings/safety/#geofence",
  "safety.px4Offboard": "settings/safety/#offboard",
  "safety.other": "settings/safety/#other-autopilots",
  "safety.acflyRc": "settings/safety/#radio",
  "safety.acflyReturn": "settings/safety/#return",
  "safety.acflyBattery": "settings/safety/#battery",
  "safety.acflyFence": "settings/safety/#geofence",
  // Messages and alerts
  "alerts.popups": "settings/messages-and-alerts/#pop-up-messages",
  "alerts.panel": "settings/messages-and-alerts/#messages-panel",
  "alerts.silenced": "settings/messages-and-alerts/#silenced",
  "alerts.muted": "settings/messages-and-alerts/#muted-texts",
  "alerts.voice": "settings/messages-and-alerts/#voice",
  "alerts.announce": "settings/messages-and-alerts/#announce",
  "alerts.thresholds": "settings/messages-and-alerts/#warning-thresholds",
  "alerts.warnRules": "settings/messages-and-alerts/#warning-rules",
  // Video
  "video.source": "settings/video/#source",
  "video.sources": "settings/video/#sources",
  "video.display": "settings/video/#display",
  "video.decoding": "settings/video/#decoding",
  "video.storage": "settings/video/#storage",
  "video.goLive": "settings/go-live/",
  "video.hudOut": "settings/hud-output/",
  // Map
  "map.base": "settings/map/#map",
  "map.3d": "settings/map/#3d-view",
  "map.synth": "settings/map/#synthetic-vision",
  "map.offline": "settings/map/#offline-maps",
  "map.tokens": "settings/map/#api-keys",
  "map.mapbox": "settings/map/#mapbox-style",
  "map.custom": "settings/map/#custom-tile-server",
  "map.cache": "settings/map/#tile-cache",
  "map.airspace": "settings/map-overlays/#airspace",
  "map.weather": "settings/map-overlays/#weather",
  "map.pluginLayers": "settings/map-overlays/#plugin-layers",
  "map.teleStrip": "settings/map-overlays/#telemetry-strip",
  "map.lines": "settings/map-overlays/#direction-lines",
  "map.vehicleLabel": "settings/map-overlays/#vehicle-labels",
  "map.adsb": "settings/map-overlays/#ads-b-traffic",
  "map.planning": "settings/map-overlays/#planning",
  "map.cursorInfo": "settings/map-overlays/#cursor-info",
  // Sections that don't fold: the ADS-B section's OGN part, Connections >
  // Advanced, Logs, App and Help
  ogn: "settings/map-overlays/#ogn",
  groundStation: "connections/#ground-station",
  forwarding: "connections/#mavlink-forwarding",
  cot: "connections/#cursor-on-target",
  rates: "connections/#telemetry-rates",
  signing: "connections/#message-signing",
  logRecording: "settings/app/#recording",
  logOperator: "settings/app/#operator-log",
  logFiles: "settings/app/#log-files",
  appearance: "settings/app/#appearance",
  units: "settings/app/#units",
  assistant: "ai-assistant/",
  plugins: "plugins/",
  agentLimits: "plugins/agent-control/",
  updates: "settings/app/#updates",
  fileTypes: "settings/app/#open-files",
  diagnostics: "settings/app/#diagnostics",
} as const satisfies Record<string, string>;
export type SectionDoc = keyof typeof SECTION_DOCS;

/** The guide path of a section, or undefined when it has none. */
export function sectionDoc(id: string): string | undefined {
  return (SECTION_DOCS as Record<string, string>)[id];
}

/** How to build a plugin: the developer guide (English only). */
export const PLUGIN_DEV_DOCS = docUrl("plugins/developers/");

/** The plugin registry's "plugin idea" issue form. */
export const PLUGIN_IDEA_URL = "https://github.com/uavmatrix/mavcraft-plugins/issues/new?template=plugin_idea.yml";
