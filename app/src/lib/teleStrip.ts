// The values the telemetry strip on the Fly view can show, in their order.
// `key` is the telemetry field; `label` is the i18n key of its short name.
export const TELE_FIELDS: { key: string; label: string }[] = [
  { key: "alt_rel", label: "tele.alt" },
  { key: "groundspeed", label: "tele.gs" },
  { key: "climb", label: "tele.vs" },
  { key: "heading", label: "tele.hdg" },
  { key: "dist_to_home", label: "tele.home" },
  { key: "wp_dist", label: "tele.wp" },
  { key: "throttle", label: "tele.thr" },
  { key: "battery_current", label: "tele.current" },
];

export const DEFAULT_TELE_FIELDS = TELE_FIELDS.map((f) => f.key);
