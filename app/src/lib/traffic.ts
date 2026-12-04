// ADS-B traffic: the bridge from the core's traffic channel into `live` and
// the store, applying the SBS and proximity settings, and small helpers the
// map layer and the warning banner share.
import i18n from "../i18n";
import { core, subscribeTraffic, type Threat, type TrafficAlert, type TrafficTarget } from "./core";
import { fmtDistance } from "./geo";
import { live, useApp, type Settings } from "./store";

/** Fully drawn until this age, then fading to `MIN_ALPHA` when the core drops it (60 s). */
export const FADE_FROM_MS = 10_000;
export const DROP_MS = 60_000;
const MIN_ALPHA = 0.18;

export const THREAT_COLOR: Record<Threat, string> = {
  none: "#38bdf8",
  advisory: "#f59e0b",
  warning: "#ef4444",
};
export const GROUND_COLOR = "#94a3b8";

/** Opacity for a target of this age. */
export function ageAlpha(ageMs: number): number {
  if (ageMs <= FADE_FROM_MS) return 1;
  const f = Math.min(1, (ageMs - FADE_FROM_MS) / (DROP_MS - FADE_FROM_MS));
  return 1 - f * (1 - MIN_ALPHA);
}

/** Callsign, or the ICAO address when the callsign isn't known yet. */
export const targetName = (t: TrafficTarget) => t.callsign || t.icao;

/** "+120 m" / "−40 m" relative altitude. */
export function fmtRelAlt(dalt: number | null): string {
  if (dalt === null) return "—";
  const v = Math.round(dalt);
  return `${v > 0 ? "+" : v < 0 ? "−" : "±"}${Math.abs(v)} m`;
}

/** Second label line: altitude, heading and, once it is getting old, age. */
export function targetDetail(t: TrafficTarget): string {
  const parts: string[] = [];
  parts.push(t.alt === null ? "— m" : `${Math.round(t.alt)} m`);
  if (t.track !== null) parts.push(`${Math.round(t.track)}°`);
  if (t.age_ms >= 3000) parts.push(`${Math.round(t.age_ms / 1000)} s`);
  return parts.join(" · ");
}

/** The most urgent target: highest threat, then nearest. */
export function worstThreat(targets: TrafficTarget[]): TrafficTarget | null {
  let best: TrafficTarget | null = null;
  const rank = { none: 0, advisory: 1, warning: 2 } as const;
  for (const t of targets) {
    if (t.threat === "none") continue;
    if (!best || rank[t.threat] > rank[best.threat] || (rank[t.threat] === rank[best.threat] && (t.dist ?? Infinity) < (best.dist ?? Infinity))) best = t;
  }
  return best;
}

/** Toast for a target whose threat went up. */
export function alertText(a: TrafficAlert): string {
  return i18n.t(a.threat === "warning" ? "adsb.alertWarning" : "adsb.alertAdvisory", {
    name: a.callsign || a.icao,
    dist: a.dist === null ? "—" : fmtDistance(a.dist),
    dalt: fmtRelAlt(a.dalt),
  });
}

const sbsKey = (s: Settings) => `${s.adsbSbs}|${s.adsbHost}|${s.adsbPort}`;
const proxKey = (s: Settings) => `${s.adsbWarnDist}|${s.adsbWarnAlt}|${s.adsbAdvDist}|${s.adsbAdvAlt}`;

function applySbs(s: Settings) {
  core.adsbSbs(s.adsbSbs, s.adsbHost, s.adsbPort).catch((e) => console.warn("adsb_sbs", e));
}

function applyProximity(s: Settings) {
  core
    .adsbProximity({ warn_dist: s.adsbWarnDist, warn_alt: s.adsbWarnAlt, adv_dist: s.adsbAdvDist, adv_alt: s.adsbAdvAlt, lookahead_s: 30 })
    .catch((e) => console.warn("adsb_proximity", e));
}

/**
 * Feed traffic frames into `live` and the store. The main window also owns the
 * SBS client and proximity settings and pushes them to the core when they change.
 */
export async function startTrafficBridge(secondary: boolean) {
  await subscribeTraffic((f) => {
    live.traffic = f.targets;
    live.trafficRev++;
    const s = useApp.getState();
    const threat = worstThreat(f.targets);
    const prev = s.trafficThreat;
    // Keep store updates (React renders) to what changed.
    const sameThreat =
      prev === threat ||
      (prev && threat && prev.icao === threat.icao && prev.threat === threat.threat && Math.round(prev.dist ?? 0) === Math.round(threat.dist ?? 0) && Math.round(prev.dalt ?? 0) === Math.round(threat.dalt ?? 0));
    const sameSbs = JSON.stringify(s.sbs) === JSON.stringify(f.sbs);
    if (!sameThreat || !sameSbs || s.trafficCount !== f.targets.length) {
      s.set({ trafficThreat: threat, sbs: f.sbs, trafficCount: f.targets.length });
    }
  });
  if (secondary) return;
  let st = useApp.getState().settings;
  applySbs(st);
  applyProximity(st);
  useApp.subscribe((s) => {
    const prev = st;
    st = s.settings;
    if (prev === st) return;
    if (sbsKey(prev) !== sbsKey(st)) applySbs(st);
    if (proxKey(prev) !== proxKey(st)) applyProximity(st);
  });
}
