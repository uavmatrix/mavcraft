// ADS-B traffic: the bridge from the core's traffic channel into `live` and
// the store, applying the SBS and proximity settings, and small helpers the
// map layer and the warning banner share.
import type { TFunction } from "i18next";
import i18n from "../i18n";
import { core, subscribeTraffic, type AdsbSource, type NetConfig, type NetProvider, type NetStatus, type OgnConfig, type Threat, type TrafficAlert, type TrafficTarget } from "./core";
import { fmtDistance } from "./geo";
import { live, useApp, type Settings } from "./store";
import { isolate } from "./bidi";

/** Fully drawn until this age, then fading to `MIN_ALPHA` when the core drops it (60 s). */
export const FADE_FROM_MS = 10_000;
export const DROP_MS = 60_000;
const MIN_ALPHA = 0.18;

/** Aircraft are one bright colour; only proximity threats change it. */
export const THREAT_COLOR: Record<Threat, string> = {
  none: "#facc15",
  advisory: "#fb923c",
  warning: "#ef4444",
};
export const GROUND_COLOR = "#94a3b8";

/** Opacity for a target of this age. */
export function ageAlpha(ageMs: number): number {
  if (ageMs <= FADE_FROM_MS) return 1;
  const f = Math.min(1, (ageMs - FADE_FROM_MS) / (DROP_MS - FADE_FROM_MS));
  return 1 - f * (1 - MIN_ALPHA);
}

// ---------------------------------------------------------------- trails

export interface TrailPt {
  lat: number;
  lon: number;
  alt: number | null;
  /** On the ground, where the reported altitude is missing or means little. */
  ground: boolean;
  /** performance.now() time of the fix. */
  t: number;
}

/** Recent positions per aircraft (ICAO), oldest first. */
export const trails = new Map<string, TrailPt[]>();
/** Kept per aircraft; unselected aircraft draw only the last `TRAIL_DRAW_MS`. */
const TRAIL_KEEP_MS = 10 * 60_000;
const TRAIL_MAX = 1200;
export const TRAIL_DRAW_MS = 40_000;

/** Add each target's position to its trail when it moved; forget aircraft that are gone. */
export function updateTrails(targets: TrafficTarget[], now = performance.now()) {
  const seen = new Set<string>();
  for (const t of targets) {
    seen.add(t.icao);
    let tr = trails.get(t.icao);
    if (!tr) trails.set(t.icao, (tr = []));
    const last = tr[tr.length - 1];
    if (last && Math.abs(last.lat - t.lat) + Math.abs(last.lon - t.lon) < 2e-6) continue;
    tr.push({ lat: t.lat, lon: t.lon, alt: t.alt, ground: t.on_ground, t: now - t.age_ms });
    if (tr.length > TRAIL_MAX || now - tr[0].t > TRAIL_KEEP_MS) {
      const cut = tr.findIndex((p) => now - p.t <= TRAIL_KEEP_MS);
      tr.splice(0, Math.max(cut < 0 ? tr.length - 1 : cut, tr.length - TRAIL_MAX));
    }
  }
  for (const k of trails.keys()) if (!seen.has(k)) trails.delete(k);
}

/**
 * Trail colours from this altitude (m) up, highest first. The same steps as
 * Flightradar24, which most people already read at a glance: white near the
 * ground, then yellow, green, light blue, dark blue, purple and red.
 */
const ALT_COLORS: readonly (readonly [number, string])[] = [
  [13_000, "#ff0000"], [12_500, "#ff00e4"], [12_000, "#d800ff"], [11_500, "#ae00ff"],
  [11_000, "#9600ff"], [10_500, "#7800ff"], [10_000, "#6000ff"], [9500, "#4e00ff"],
  [9000, "#3600ff"], [8500, "#2400ff"], [8000, "#1200ff"], [7500, "#0000ff"],
  [7000, "#001eff"], [6500, "#0030ff"], [6000, "#0054ff"], [5500, "#0078ff"],
  [5000, "#0096ff"], [4500, "#00a8ff"], [4000, "#00c0ff"], [3500, "#00eaff"],
  [3000, "#00ffe4"], [2500, "#00ffd2"], [2000, "#00ff9c"], [1500, "#00ff72"],
  [1200, "#00ff36"], [1000, "#00ff0c"], [800, "#1eff00"], [600, "#42ff00"],
  [400, "#ccff00"], [300, "#f0ff00"], [200, "#ffea00"], [100, "#ffe062"],
  [-Infinity, "#ffffff"],
];
const ALT_UNKNOWN = "#a1a1aa";

/** Trail colour at an altitude (m MSL). */
export function altColor(alt: number | null): string {
  if (alt === null || !Number.isFinite(alt)) return ALT_UNKNOWN;
  return ALT_COLORS.find(([from]) => alt >= from)![1];
}

/** A stretch of trail in one colour and opacity, oldest point first. Neighbours share their end point. */
export interface TrailRun {
  color: string;
  alpha: number;
  pts: { lat: number; lon: number; alt: number | null }[];
}

/** An aircraft that isn't selected draws the last `TRAIL_DRAW_MS`, fading in these steps. */
const TAIL_STEPS = [
  [TRAIL_DRAW_MS / 3, 0.75],
  [(TRAIL_DRAW_MS * 2) / 3, 0.45],
  [TRAIL_DRAW_MS, 0.2],
] as const;

/**
 * The trail to draw behind an aircraft, up to where it is now, split where the
 * colour changes: all of it when selected, else the recent part, fading.
 */
export function trailRuns(tr: readonly TrailPt[], t: TrafficTarget, selected: boolean, now = performance.now()): TrailRun[] {
  const runs: TrailRun[] = [];
  const base = selected ? 1 : ageAlpha(t.age_ms);
  let run: TrailRun | null = null;
  for (let i = 0; i < tr.length; i++) {
    const a = tr[i];
    const step = selected ? 1 : TAIL_STEPS.find(([until]) => now - a.t <= until)?.[1];
    if (step === undefined) continue;
    // Each stretch has the colour of the altitude it leads to.
    const b = i + 1 < tr.length ? tr[i + 1] : { lat: t.lat, lon: t.lon, alt: t.alt, ground: t.on_ground };
    if (b.lat === a.lat && b.lon === a.lon) continue;
    const color = altColor(b.ground ? 0 : b.alt);
    const alpha = step * base;
    if (!run || run.color !== color || run.alpha !== alpha) runs.push((run = { color, alpha, pts: [a] }));
    run.pts.push(b);
  }
  return runs;
}

/** Emitter category in words (`adsb.emitter.<n>`), or null when unknown. */
export function emitterKey(e: number): string | null {
  return e > 0 && e <= 19 && e !== 8 && e !== 13 && e !== 16 ? `adsb.emitter.${e}` : null;
}

/** Callsign, or the ICAO address when the callsign isn't known yet. */
export const targetName = (t: TrafficTarget) => t.callsign || t.icao;

/** "+120 m" / "−40 m" relative altitude. */
export function fmtRelAlt(dalt: number | null): string {
  if (dalt === null) return "—";
  const v = Math.round(dalt);
  return isolate(`${v > 0 ? "+" : v < 0 ? "−" : "±"}${Math.abs(v)} m`);
}

/** Second label line: altitude, heading and, once it is getting old, age. */
export function targetDetail(t: TrafficTarget): string {
  const parts: string[] = [];
  parts.push(t.alt === null ? "— m" : isolate(`${Math.round(t.alt)} m`));
  if (t.track !== null) parts.push(isolate(`${Math.round(t.track)}°`));
  if (t.age_ms >= 3000) parts.push(isolate(`${Math.round(t.age_ms / 1000)} s`));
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
  const prefix = a.demo ? `${i18n.t("adsb.demo.badge")}: ` : a.internet ? `${i18n.t("adsb.net.badge")}: ` : "";
  return prefix + i18n.t(a.threat === "warning" ? "adsb.alertWarning" : "adsb.alertAdvisory", {
    name: a.callsign || a.icao,
    dist: a.dist === null ? "—" : fmtDistance(a.dist),
    dalt: fmtRelAlt(a.dalt),
  });
}

/** Start or stop demo traffic: around the vehicle, or the map centre without a vehicle position. */
export async function toggleDemo() {
  const s = useApp.getState();
  const on = !s.trafficDemo;
  const c = live.mapCenter ?? (live.t?.has_position ? [live.t.lat, live.t.lon] : [59.9118, 10.7509]);
  try {
    await core.adsbDemo(on, c[0], c[1]);
    s.set({ trafficDemo: on, ...(on ? {} : { trafficSel: null, trafficSelTarget: null }) });
    if (!on) {
      // Drop demo aircraft from the map now rather than on the next frame.
      live.traffic = live.traffic.filter((t) => t.source !== "demo");
      live.trafficRev++;
    }
  } catch (e) {
    const { errorText } = await import("./actions");
    s.toast("error", errorText(e));
  }
}

// ---------------------------------------------------------------- internet source

export interface NetProviderInfo {
  name: string;
  /** Home page, linked from the attribution. */
  url: string;
  /** Credit shown on the map while the source is on (HTML for Leaflet). */
  attribution: string;
  /** Terms in a few words (`adsb.net.terms.<key>` or `adsbNet.terms.<key>`). */
  terms: string;
  /** Seconds between requests: inside each provider's published limit. */
  interval: number;
  /** Takes an API key (kept in the OS keychain); where to get one. */
  keyUrl?: string;
}

/**
 * Aggregators with a radius endpoint, free ones first. Limits and terms as
 * published in Dec 2026: adsb.fi allows 1 request/s for personal,
 * non-commercial use and must be credited with a link; adsb.lol data is ODbL
 * 1.0 and limited to 500 requests a day per IP without a key. airplanes.live
 * answers 403 "Missing or invalid API key" since 21 Dec 2026 unless the
 * request carries a paid key or comes from a feeder's IP; the core then
 * moves to adsb.fi by itself.
 */
export const NET_PROVIDERS: Record<NetProvider, NetProviderInfo> = {
  adsbFi: {
    name: "adsb.fi",
    url: "https://adsb.fi",
    attribution: 'Traffic © <a href="https://adsb.fi">adsb.fi</a>',
    terms: "personal",
    interval: 5,
  },
  adsbLol: {
    name: "adsb.lol",
    url: "https://adsb.lol",
    attribution: 'Traffic © <a href="https://adsb.lol">adsb.lol</a> contributors (<a href="https://opendatacommons.org/licenses/odbl/1-0/">ODbL</a>)',
    terms: "odbl",
    interval: 60,
  },
  airplanesLive: {
    name: "airplanes.live",
    url: "https://airplanes.live",
    attribution: 'Traffic © <a href="https://airplanes.live">airplanes.live</a>',
    terms: "paid",
    interval: 5,
    keyUrl: "https://airplanes.live/api-plans/",
  },
};

export const isNetSource = (s: AdsbSource): s is NetProvider => s in NET_PROVIDERS;

/**
 * The provider traffic is coming from now: the picked one, or its fallback
 * when the picked one refused us.
 */
export function activeNetProvider(src: AdsbSource, net: NetStatus | null | undefined): NetProvider | null {
  if (!isNetSource(src)) return null;
  return net && "provider" in net && net.fallback_from?.provider === src ? net.provider : src;
}

type T = TFunction;

/** Why a provider refused us, in words. */
export function refusalText(t: T, r: { provider: NetProvider; code: number; needs_key: boolean; key_sent: boolean }): string {
  const name = NET_PROVIDERS[r.provider].name;
  if (r.needs_key) return t(r.key_sent ? "adsbNet.badKey" : "adsbNet.needsKey", { name });
  return t("adsbNet.refused", { name, code: r.code });
}

/** A transport error from the core in words: HTTP codes get a reason. */
export function netErrorText(t: T, provider: NetProvider, error: string): string {
  const name = NET_PROVIDERS[provider].name;
  const m = /^HTTP (\d{3})$/.exec(error.trim());
  if (!m) return error;
  const code = Number(m[1]);
  if (code === 404) return t("adsbNet.notFound", { name });
  if (code >= 500) return t("adsbNet.serverError", { name, code });
  return t("adsbNet.httpError", { name, code });
}

/** The status line for the internet source, and a longer note when it fell back. */
export function netStatusText(t: T, net: NetStatus | null | undefined): { text: string; tone: "ok" | "wait" | "error"; note: string | null } {
  const n = net && net.state !== "off" ? net : null;
  const from = n?.fallback_from ?? null;
  const note =
    n && "provider" in n && from
      ? t(from.needs_key ? (from.key_sent ? "adsbNet.fallbackBadKey" : "adsbNet.fallbackKey") : "adsbNet.fallbackRefused", {
          from: NET_PROVIDERS[from.provider].name,
          to: NET_PROVIDERS[n.provider].name,
          code: from.code,
        })
      : null;
  if (!n || n.state === "noCentre") return { text: t("adsb.net.waiting"), tone: "wait", note };
  switch (n.state) {
    case "ok":
      return { text: t("adsb.net.ok", { count: n.aircraft, s: NET_PROVIDERS[n.provider].interval }), tone: "ok", note };
    case "limited":
      return { text: t("adsb.net.limited", { s: n.retry_s }), tone: "error", note };
    case "refused":
      return { text: `${refusalText(t, n)} · ${t("adsbNet.retryMin", { min: Math.max(1, Math.round(n.retry_s / 60)) })}`, tone: "error", note };
    case "error":
      return { text: t("adsb.net.error", { error: netErrorText(t, n.provider, n.error), s: n.retry_s }), tone: "error", note };
  }
}

/** Settings → the core's internet source config, or null when it is off. */
export function netConfig(s: Pick<Settings, "adsbSource" | "adsbRadiusKm">): NetConfig | null {
  if (!isNetSource(s.adsbSource)) return null;
  const nm = Math.min(250, Math.max(1, Math.round(s.adsbRadiusKm / 1.852)));
  return { provider: s.adsbSource, radius_nm: nm, interval_s: NET_PROVIDERS[s.adsbSource].interval };
}

const sbsKey = (s: Settings) => `${s.adsbSource === "sbs"}|${s.adsbHost}|${s.adsbPort}`;
const netKey = (s: Settings) => JSON.stringify(netConfig(s));
/** Settings → the core's OGN feed config, or null when it is off. */
export function ognConfig(s: Pick<Settings, "ognOn" | "ognRadiusKm" | "ognNames">): OgnConfig | null {
  return s.ognOn ? { radius_km: Math.min(300, Math.max(5, Math.round(s.ognRadiusKm))), names: s.ognNames } : null;
}
const ognKey = (s: Settings) => JSON.stringify(ognConfig(s));
const proxKey = (s: Settings) => `${s.adsbWarnDist}|${s.adsbWarnAlt}|${s.adsbAdvDist}|${s.adsbAdvAlt}`;

function applySbs(s: Settings) {
  core.adsbSbs(s.adsbSource === "sbs", s.adsbHost, s.adsbPort).catch((e) => console.warn("adsb_sbs", e));
}

/** The map centre last sent to the core, for the internet source without a vehicle position. */
let sentCentre = "";
function pushCentre() {
  const c = live.mapCenter;
  if (!c) return;
  const k = `${c[0].toFixed(3)},${c[1].toFixed(3)}`;
  if (k === sentCentre) return;
  sentCentre = k;
  core.adsbNetCentre(c[0], c[1]).catch((e) => console.warn("adsb_net_centre", e));
}

/** Restart the internet source with the same settings (after its API key changed). */
export function restartNet() {
  applyNet(useApp.getState().settings);
}

function applyNet(s: Settings) {
  const cfg = netConfig(s);
  if (cfg) {
    sentCentre = "";
    pushCentre();
  }
  core.adsbNet(cfg).catch((e) => console.warn("adsb_net", e));
}

function applyOgn(s: Settings) {
  const cfg = ognConfig(s);
  if (cfg) {
    sentCentre = "";
    pushCentre();
  }
  core.ognFeed(cfg).catch((e) => console.warn("ogn_feed", e));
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
    updateTrails(f.targets);
    const s = useApp.getState();
    if (s.trafficSel) {
      const sel = f.targets.find((x) => x.icao === s.trafficSel) ?? null;
      // A selected aircraft that is gone keeps its last data, marked lost.
      if (sel || s.trafficSelTarget) s.set({ trafficSelTarget: sel ?? (s.trafficSelTarget && { ...s.trafficSelTarget, age_ms: DROP_MS }) });
    }
    const threat = worstThreat(f.targets);
    const prev = s.trafficThreat;
    // Keep store updates (React renders) to what changed.
    const sameThreat =
      prev === threat ||
      (prev && threat && prev.icao === threat.icao && prev.threat === threat.threat && Math.round(prev.dist ?? 0) === Math.round(threat.dist ?? 0) && Math.round(prev.dalt ?? 0) === Math.round(threat.dalt ?? 0));
    const sameSbs = JSON.stringify(s.sbs) === JSON.stringify(f.sbs) && JSON.stringify(s.net) === JSON.stringify(f.net) && JSON.stringify(s.ogn) === JSON.stringify(f.ogn);
    if (!secondary && (f.net.state !== "off" || (f.ogn && f.ogn.state !== "off"))) pushCentre();
    if (s.trafficDemo !== f.demo) {
      // The core stops the demo when the vehicle arms.
      if (s.trafficDemo && !f.demo && live.t?.armed) s.toast("info", i18n.t("adsb.demo.stoppedArmed"));
      s.set({ trafficDemo: f.demo });
    }
    if (!sameThreat || !sameSbs || s.trafficCount !== f.targets.length) {
      s.set({ trafficThreat: threat, sbs: f.sbs, net: f.net, ogn: f.ogn ?? null, trafficCount: f.targets.length });
    }
  });
  if (secondary) return;
  let st = useApp.getState().settings;
  applySbs(st);
  applyNet(st);
  applyOgn(st);
  applyProximity(st);
  useApp.subscribe((s) => {
    const prev = st;
    st = s.settings;
    if (prev === st) return;
    if (sbsKey(prev) !== sbsKey(st)) applySbs(st);
    if (netKey(prev) !== netKey(st)) applyNet(st);
    if (ognKey(prev) !== ognKey(st)) applyOgn(st);
    if (proxKey(prev) !== proxKey(st)) applyProximity(st);
  });
}
