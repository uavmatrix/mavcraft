// Head-up display drawn on a canvas in its own animation loop. It reads the
// latest telemetry straight from `live` and never re-renders through React.
import { useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import type { Telemetry } from "../lib/core";
import { bearingDeg } from "../lib/geo";
import { wrap180 } from "../lib/angles";
import { newHudSmooth, stepHudSmooth } from "../lib/hudSmooth";
import { field, fieldLabel, isMav } from "../lib/fields";
import { isStale, staleAge, telemetryAge } from "../lib/staleness";
import { hudPrefs, live, useApp, type HudItem, type HudMode, type HudPrefs } from "../lib/store";
import { batteryLevel, useAlerts } from "../lib/alerts";
import { fmtDist, prefs, toDisplay, unitOf } from "../lib/units";
import { climbRange, isHighAlt, tapeSteps } from "../lib/flight";
import { CALM_MS, fmtWindFrom, fmtWindSpeed, windOf, windRelative } from "../lib/wind";
import { CONTROLS_H, controlsFit, floorDepth, subModeLabel, subOf } from "../lib/sub";
import type { SubTelemetry } from "../lib/core";
import { SubHudControls } from "./SubHudControls";

const D2R = Math.PI / 180;
const ORANGE = "#f97316";
const MAGENTA = "#e040fb";
const WHITE = "rgba(255,255,255,0.92)";
const SOFT = "rgba(255,255,255,0.55)";
const SHADOW = "rgba(0,0,0,0.55)";
const GREEN = "#4ade80";
const YELLOW = "#facc15";
const RED = "#f87171";
const SEV_COLOR = [RED, RED, RED, RED, YELLOW, WHITE, WHITE, SOFT];

interface Props {
  mode?: HudMode;
  /** Draw without sky/ground so it can sit over video. */
  transparent?: boolean;
}

export function Hud({ mode = "full", transparent = false }: Props) {
  const ref = useRef<HTMLCanvasElement>(null);
  const { t } = useTranslation();
  const user = useApp((s) => hudPrefs(s.settings).user);
  const detached = useApp((s) => s.hudDetached);
  const labels = useRef<Labels>({
    armed: "",
    disarmed: "",
    noLink: "",
    gps: "",
    home: "",
    bat: "",
    bat2: "",
    xtrack: "",
    wind: "",
    calm: "",
    prearmOk: "",
    prearmBad: "",
    stale: "",
    staleNever: "",
    staleAge: "",
    depth: "",
    bottom: "",
    aboveBottom: "",
    camTilt: "",
    user: {},
  });
  labels.current = {
    armed: t("hud.armed"),
    disarmed: t("hud.disarmed"),
    noLink: t("hud.noVehicle"),
    gps: t("hud.gps"),
    home: t("hud.home"),
    bat: t("hud.battery"),
    bat2: t("hud.battery2"),
    xtrack: t("hud.xtrack"),
    wind: t("hud.wind"),
    calm: t("hud.windCalm"),
    prearmOk: t("hud.prearmOk"),
    prearmBad: t("hud.prearmBad"),
    stale: t("hud.stale"),
    staleNever: t("hud.staleNever"),
    staleAge: t("hud.staleAge", { s: "\u0001" }),
    depth: t("sub.hud.depth"),
    bottom: t("sub.hud.bottom"),
    aboveBottom: t("sub.hud.aboveBottom"),
    camTilt: t("sub.hud.camTilt"),
    user: Object.fromEntries(user.map((k) => [k, fieldLabel(t, k)])),
  };

  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d")!;
    let raf = 0;
    let w = 0;
    let h = 0;
    // Starts at the vehicle's attitude on the first sample, so a HUD that
    // mounts when the video changes does not swing in from level and north.
    const sm = newHudSmooth();
    const ro = new ResizeObserver(() => {
      const r = canvas.getBoundingClientRect();
      const dpr = window.devicePixelRatio || 1;
      w = r.width;
      h = r.height;
      canvas.width = Math.max(1, Math.round(w * dpr));
      canvas.height = Math.max(1, Math.round(h * dpr));
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    });
    ro.observe(canvas);
    let last = performance.now();
    const frame = (now: number) => {
      raf = requestAnimationFrame(frame);
      const dt = Math.min(0.1, (now - last) / 1000);
      last = now;
      if (w < 10 || h < 10) return;
      const tel = live.t;
      // Smooth towards the latest sample so 10-25 Hz telemetry draws at display rate.
      const k = 1 - Math.exp(-dt * 18);
      if (tel) {
        const hp = hudPrefs(useApp.getState().settings);
        // A sub's tape is its depth: always from the surface (home).
        const alt = hp.altRef === "msl" && !subOf(tel) ? tel.alt_msl : tel.alt_rel;
        const spd = hp.speedSource === "air" ? tel.airspeed : tel.groundspeed;
        stepHudSmooth(sm, { roll: tel.roll, pitch: tel.pitch, heading: tel.heading, alt, spd }, k);
      }
      draw(ctx, w, h, tel, sm, mode, transparent, labels.current);
      // Old data is never drawn as live: a red badge says so and how old it is.
      if (tel && isStale(tel, live.at, now)) drawStale(ctx, w, h, telemetryAge(tel, live.at, now), now, labels.current);
    };
    raf = requestAnimationFrame(frame);
    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
    };
  }, [mode, transparent, detached]);

  // Open in its own window: the HUD is not drawn here at all.
  if (detached) return null;

  return (
    <div className="relative w-full h-full">
      <canvas ref={ref} className="w-full h-full block" />
      <DemoTag />
      {mode === "full" && <SubHudControls />}
    </div>
  );
}

/** Every HUD (also in pop-out windows) says when the vehicle is simulated. */
function DemoTag() {
  const { t } = useTranslation();
  const demo = useApp((s) => s.demo);
  if (!demo) return null;
  return (
    <span className="absolute start-1/2 -translate-x-1/2 bottom-[22%] px-1.5 rounded-[3px] bg-warn/85 text-[#1a1200] text-[9.5px] font-bold tracking-wider pointer-events-none">
      {t("demo.hudTag")}
    </span>
  );
}

type Smooth = {
  roll: number;
  pitch: number;
  hdg: number;
  alt: number;
  spd: number;
};
const STALE_RED = "#e5484d";
const STALE_TEXT = "#ff8a8d";

/**
 * No telemetry: a dark pill with a red outline under the heading box says why
 * and for how long. Nothing else is dimmed or covered, so live video behind
 * the HUD stays fully visible when only the telemetry link is down.
 */
function drawStale(c: CanvasRenderingContext2D, w: number, h: number, ageMs: number, now: number, L: Labels) {
  const s = Math.min(w / 560, h / 360) * 1.1;
  const age = staleAge(ageMs, L.staleAge);
  const main = age ? L.stale : L.staleNever;
  const sans = `600 ${Math.round(10.5 * s * 10) / 10}px Inter, system-ui, sans-serif`;
  const mono = `500 ${Math.round(10 * s * 10) / 10}px "JetBrains Mono", ui-monospace, monospace`;
  c.save();
  c.font = sans;
  const mw = c.measureText(main).width;
  c.font = mono;
  const aw = age ? c.measureText(age).width + 8 * s : 0;
  const ph = 18 * s;
  const pw = 29 * s + mw + aw;
  const x = w / 2 - pw / 2;
  const y = (40 * s) / 1.1;
  const mid = y + ph / 2;
  c.fillStyle = "rgba(14,14,16,0.78)";
  c.strokeStyle = STALE_RED;
  c.lineWidth = 1;
  c.shadowColor = "rgba(0,0,0,0.5)";
  c.shadowBlur = 6;
  c.beginPath();
  c.roundRect(x, y, pw, ph, ph / 2);
  c.fill();
  c.shadowBlur = 0;
  c.stroke();
  // Red status dot with a slow breathing halo.
  c.fillStyle = STALE_RED;
  c.globalAlpha = 0.25 + 0.25 * (0.5 + 0.5 * Math.sin(now / 320));
  c.beginPath();
  c.arc(x + 10 * s, mid, 5.5 * s, 0, Math.PI * 2);
  c.fill();
  c.globalAlpha = 1;
  c.beginPath();
  c.arc(x + 10 * s, mid, 3 * s, 0, Math.PI * 2);
  c.fill();
  c.textAlign = "left";
  c.textBaseline = "middle";
  c.font = sans;
  c.fillStyle = STALE_TEXT;
  c.fillText(main, x + 19 * s, mid + 0.5);
  if (age) {
    c.font = mono;
    c.fillText(age, x + 19 * s + mw + 8 * s, mid + 0.5);
  }
  c.restore();
}

type Labels = Record<"armed" | "disarmed" | "noLink" | "gps" | "home" | "bat" | "bat2" | "xtrack" | "wind" | "calm" | "prearmOk" | "prearmBad" | "stale" | "staleNever" | "staleAge" | "depth" | "bottom" | "aboveBottom" | "camTilt", string> & {
  user: Record<string, string>;
};

/** SYS_STATUS sensor bit for "pre-arm checks pass" (MAV_SYS_STATUS_PREARM_CHECK). */
const PREARM_BIT = 0x10000000;

/** `hex` lightened (amt > 0) or darkened (amt < 0), for the sky and ground gradients. */
function shade(hex: string, amt: number) {
  const n = parseInt(hex.slice(1), 16);
  const f = (v: number) => Math.round(Math.max(0, Math.min(255, amt < 0 ? v * (1 + amt) : v + (255 - v) * amt)));
  return `rgb(${f((n >> 16) & 255)},${f((n >> 8) & 255)},${f(n & 255)})`;
}

/** Volts per cell, and the cell count used (guessed from 4.2 V full when `cells` is -1). */
function perCell(v: number, cells: number): [number, number] | null {
  if (!cells || v <= 0) return null;
  const n = cells > 0 ? cells : Math.max(1, Math.ceil(v / 4.25));
  return [v / n, n];
}

function draw(c: CanvasRenderingContext2D, w: number, h: number, tel: Telemetry | null, sm: Smooth, mode: HudMode, transparent: boolean, L: Labels) {
  c.clearRect(0, 0, w, h);
  const P: HudPrefs = hudPrefs(useApp.getState().settings);
  const on = (i: HudItem) => !P.hidden.includes(i);
  const s = Math.min(w / 560, h / 360); // design scale
  const cx = w / 2;
  const cy = h / 2 + 8 * s;
  const pxPerDeg = 5.2 * s;
  const font = (px: number, weight = 500) => `${weight} ${Math.round(px * s * 10) / 10}px "JetBrains Mono", ui-monospace, monospace`;
  const sans = (px: number, weight = 600) => `${weight} ${Math.round(px * s * 10) / 10}px Inter, system-ui, sans-serif`;

  // ----- horizon -------------------------------------------------------------
  c.save();
  c.translate(cx, cy);
  c.rotate(-sm.roll);
  const pitchPx = (sm.pitch / D2R) * pxPerDeg;
  if (!transparent) {
    const big = Math.hypot(w, h) * 2;
    const sky = c.createLinearGradient(0, -big / 4, 0, pitchPx);
    sky.addColorStop(0, P.sky ? shade(P.sky, -0.45) : "#14365a");
    sky.addColorStop(1, P.sky ?? "#3f79b0");
    c.fillStyle = sky;
    c.fillRect(-big, -big + pitchPx, big * 2, big);
    const gnd = c.createLinearGradient(0, pitchPx, 0, big / 4);
    gnd.addColorStop(0, P.ground ?? "#7a5532");
    gnd.addColorStop(1, P.ground ? shade(P.ground, -0.5) : "#3d2a18");
    c.fillStyle = gnd;
    c.fillRect(-big, pitchPx, big * 2, big);
  }
  c.strokeStyle = WHITE;
  c.lineWidth = 1.5 * s;
  c.shadowColor = SHADOW;
  c.shadowBlur = transparent ? 3 : 0;
  c.beginPath();
  c.moveTo(-w, pitchPx);
  c.lineTo(w, pitchPx);
  c.stroke();

  // pitch ladder (clip to a circle so it stays tidy)
  c.save();
  if (!on("rollpitch")) c.globalAlpha = 0;
  c.beginPath();
  c.rect(-150 * s, -120 * s, 300 * s, 230 * s);
  c.clip();
  c.font = font(10);
  c.fillStyle = WHITE;
  c.textBaseline = "middle";
  for (let deg = -30; deg <= 30; deg += 5) {
    if (deg === 0) continue;
    const y = pitchPx - deg * pxPerDeg;
    const major = deg % 10 === 0;
    const half = (major ? 34 : 16) * s;
    c.setLineDash(deg < 0 ? [5 * s, 4 * s] : []);
    c.beginPath();
    c.moveTo(-half, y);
    c.lineTo(half, y);
    if (major) {
      const tick = (deg > 0 ? 6 : -6) * s;
      c.moveTo(-half, y);
      c.lineTo(-half, y + tick);
      c.moveTo(half, y);
      c.lineTo(half, y + tick);
    }
    c.stroke();
    if (major) {
      c.textAlign = "right";
      c.fillText(String(Math.abs(deg)), -half - 5 * s, y);
      c.textAlign = "left";
      c.fillText(String(Math.abs(deg)), half + 5 * s, y);
    }
  }
  c.setLineDash([]);
  c.restore();
  c.restore();

  // ----- roll arc -----------------------------------------------------------
  const R = 112 * s;
  c.save();
  if (!on("rollpitch")) c.globalAlpha = 0;
  c.translate(cx, cy);
  c.strokeStyle = SOFT;
  c.lineWidth = 1.2 * s;
  c.beginPath();
  c.arc(0, 0, R, (-90 - 60) * D2R, (-90 + 60) * D2R);
  c.stroke();
  for (const a of [-60, -45, -30, -20, -10, 0, 10, 20, 30, 45, 60]) {
    const len = (a % 30 === 0 ? 9 : 5) * s;
    const ang = (a - 90) * D2R;
    c.beginPath();
    c.moveTo(Math.cos(ang) * R, Math.sin(ang) * R);
    c.lineTo(Math.cos(ang) * (R - len), Math.sin(ang) * (R - len));
    c.stroke();
  }
  c.rotate(-sm.roll);
  c.fillStyle = ORANGE;
  c.beginPath();
  c.moveTo(0, -R + 2 * s);
  c.lineTo(-6 * s, -R + 12 * s);
  c.lineTo(6 * s, -R + 12 * s);
  c.closePath();
  c.fill();
  c.restore();

  // ----- aircraft symbol ----------------------------------------------------
  c.save();
  c.translate(cx, cy);
  c.strokeStyle = ORANGE;
  c.lineWidth = 3 * s;
  c.lineCap = "round";
  c.shadowColor = SHADOW;
  c.shadowBlur = 4;
  c.beginPath();
  c.moveTo(-58 * s, 0);
  c.lineTo(-22 * s, 0);
  c.lineTo(-10 * s, 9 * s);
  c.moveTo(58 * s, 0);
  c.lineTo(22 * s, 0);
  c.lineTo(10 * s, 9 * s);
  c.stroke();
  c.fillStyle = ORANGE;
  c.beginPath();
  c.arc(0, 0, 3 * s, 0, Math.PI * 2);
  c.fill();
  c.restore();

  c.shadowColor = SHADOW;
  c.shadowBlur = 3;

  // ----- heading tape ---------------------------------------------------------
  const tapeW = Math.min(w * 0.62, 360 * s);
  const tapeY = 16 * s;
  const pxPerHdg = tapeW / 90;
  c.save();
  if (!on("heading")) c.globalAlpha = 0;
  c.beginPath();
  c.rect(cx - tapeW / 2, 0, tapeW, 40 * s);
  c.clip();
  c.strokeStyle = WHITE;
  c.fillStyle = WHITE;
  c.lineWidth = 1.2 * s;
  c.font = font(10);
  c.textAlign = "center";
  c.textBaseline = "top";
  const start = Math.floor((sm.hdg - 50) / 5) * 5;
  for (let d = start; d <= sm.hdg + 50; d += 5) {
    const x = cx + (d - sm.hdg) * pxPerHdg;
    const dd = ((d % 360) + 360) % 360;
    const major = dd % 15 === 0;
    c.beginPath();
    c.moveTo(x, tapeY);
    c.lineTo(x, tapeY + (major ? 7 : 4) * s);
    c.stroke();
    if (dd % 45 === 0) {
      const name = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"][dd / 45];
      c.font = sans(11, 700);
      c.fillText(name, x, tapeY + 9 * s);
      c.font = font(10);
    } else if (major) {
      c.fillText(String(dd).padStart(3, "0"), x, tapeY + 9 * s);
    }
  }
  // Bugs: home (orange) and next waypoint (magenta)
  if (P.icons && tel && tel.has_home && tel.has_position) {
    const hb = bearingDeg(tel.lat, tel.lon, tel.home_lat, tel.home_lon);
    drawBug(c, cx + wrap180(hb - sm.hdg) * pxPerHdg, tapeY - 1 * s, ORANGE, s);
  }
  if (P.icons && tel && tel.wp_dist > 0) drawBug(c, cx + wrap180(tel.target_bearing - sm.hdg) * pxPerHdg, tapeY - 1 * s, MAGENTA, s);
  c.restore();
  // boxed heading
  if (on("heading")) {
    box(c, cx, tapeY - 9 * s, 46 * s, 17 * s, s);
    c.fillStyle = WHITE;
    c.font = font(12, 600);
    c.textAlign = "center";
    c.textBaseline = "middle";
    c.fillText(String(Math.round(sm.hdg) % 360).padStart(3, "0") + "°", cx, tapeY - 0.5 * s);
  }

  // ----- speed and altitude tapes --------------------------------------------
  // Tapes run in the user's units; ticks widen for feet so the visible span stays similar.
  const u = prefs();
  const spd = toDisplay("speed", sm.spd, u);
  const alt = toDisplay("alt", sm.alt, u);
  const altFt = u.alt === "ft";
  // Balloons and rockets: ticks widen with the rate, so the tapes stay readable at 40 m/s or Mach 0.8.
  const wide = isHighAlt(tel?.mav_type);
  const [spdMinor, spdMajor] = wide ? tapeSteps(spd / 3, [2, 5]) : [2, 5];
  const [altMinor, altMajor] = wide ? tapeSteps(toDisplay("alt", tel?.climb ?? 0, u), altFt ? [10, 20] : [5, 10]) : altFt ? [10, 20] : [5, 10];
  const sub = subOf(tel);
  if (sub && mode === "full") {
    // ArduSub (mock A): the depth tape on the left, the camera tilt on the right.
    if (on("alt")) depthTape(c, 46 * s, cy, -alt, sub, u, s, font, L);
    if (sub.has_cam_pitch) tiltArc(c, w - 40 * s, cy, sub.cam_pitch, s, font, L);
  } else if (sub) {
    c.font = font(16, 600);
    c.fillStyle = WHITE;
    c.textBaseline = "middle";
    c.textAlign = "left";
    if (on("alt")) c.fillText(`${(-alt).toFixed(altFt ? 0 : 1)}`, 14 * s, cy);
  } else if (mode === "full") {
    if (on("speed")) tape(c, 46 * s, cy, spd, spdMinor, spdMajor, s, "left", font, null, 0, P.speedSource === "air" ? `${unitOf("speed", u)} AS` : unitOf("speed", u));
    if (on("alt"))
      tape(
        c,
        w - 46 * s,
        cy,
        alt,
        altMinor,
        altMajor,
        s,
        "right",
        font,
        tel && P.altRef === "home" ? toDisplay("alt", tel.alt_rel + tel.alt_error, u) : null,
        tel?.climb ?? 0,
        P.altRef === "msl" ? `${unitOf("alt", u)} MSL` : unitOf("alt", u),
        wide ? climbRange(tel?.climb ?? 0) : 5,
      );
  } else {
    c.font = font(16, 600);
    c.fillStyle = WHITE;
    c.textBaseline = "middle";
    c.textAlign = "left";
    if (on("speed")) c.fillText(`${spd.toFixed(1)}`, 14 * s, cy);
    c.textAlign = "right";
    if (on("alt")) c.fillText(`${alt.toFixed(altFt ? 0 : 1)}`, w - 14 * s, cy);
  }

  // ----- text: mode, arm state, readouts -------------------------------------
  c.textBaseline = "alphabetic";
  if (!tel) {
    c.font = sans(13);
    c.fillStyle = SOFT;
    c.textAlign = "center";
    c.fillText(L.noLink, cx, cy + 70 * s);
    return;
  }
  // Arm state under the horizon centre
  c.font = sans(12, 700);
  c.textAlign = "center";
  c.fillStyle = tel.armed ? RED : GREEN;
  c.fillText(tel.armed ? L.armed : L.disarmed, cx, cy + 42 * s);
  // Pre-arm checks, while disarmed (only when the autopilot reports the bit).
  if (on("prearm") && !tel.armed && tel.sensors_present & PREARM_BIT) {
    const ok = (tel.sensors_health & PREARM_BIT) !== 0;
    c.font = sans(10, 600);
    c.fillStyle = ok ? GREEN : YELLOW;
    c.fillText(ok ? L.prearmOk : L.prearmBad, cx, cy + 56 * s);
  }

  if (mode !== "full") return;

  const pad = 10 * s;
  // top left: mode + speeds
  c.textAlign = "left";
  c.font = sans(14, 700);
  c.fillStyle = WHITE;
  c.fillText((sub ? subModeLabel(tel.mode) : tel.mode) || "—", pad, 22 * s);
  c.font = font(10);
  c.fillStyle = SOFT;
  let ly = 36 * s;
  if (on("speed") && sub) {
    c.fillText(`${toDisplay("speed", tel.groundspeed, u).toFixed(1)} ${unitOf("speed", u)}`, pad, ly);
    ly += 13 * s;
  } else if (on("speed")) {
    c.fillText(`AS ${toDisplay("speed", tel.airspeed, u).toFixed(1)}  GS ${toDisplay("speed", tel.groundspeed, u).toFixed(1)} ${unitOf("speed", u)}`, pad, ly);
    ly += 13 * s;
  }
  // Wind: an arrow turned to the nose (up is a tailwind), then where it comes from and how strong.
  const wind = on("wind") ? windOf(tel) : null;
  if (wind) {
    const calm = wind.speed < CALM_MS;
    const ax = pad + 5 * s;
    const ay = ly - 3.5 * s;
    if (!calm) drawWindArrow(c, ax, ay, windRelative(wind.from, sm.hdg), s);
    else {
      c.beginPath();
      c.arc(ax, ay, 3.5 * s, 0, Math.PI * 2);
      c.strokeStyle = SOFT;
      c.lineWidth = 1.2 * s;
      c.stroke();
    }
    c.fillText(calm ? `${L.wind} ${L.calm}` : `${L.wind} ${fmtWindFrom(wind.from)} ${fmtWindSpeed(wind.speed, u)}`, pad + 14 * s, ly);
    ly += 13 * s;
  }
  if (on("aoa") && tel.has_aoa) {
    c.fillText(`AOA ${tel.aoa.toFixed(1)}°  SSA ${tel.ssa.toFixed(1)}°`, pad, ly);
    ly += 13 * s;
  }
  if (on("xtrack") && tel.wp_dist > 0) {
    c.fillStyle = MAGENTA;
    c.fillText(`${L.xtrack} ${fmtDist(tel.xtrack_error)}`, pad, ly);
    c.fillStyle = SOFT;
    ly += 13 * s;
  }
  // User-picked values, one per line.
  c.fillStyle = WHITE;
  for (const k of P.user) {
    const f = field(k);
    const v = f.get(tel);
    if (!Number.isFinite(v)) continue;
    const txt = f.decimals < 0 ? String(+v.toPrecision(6)) : v.toFixed(f.decimals);
    c.fillText(`${L.user[k] ?? (isMav(k) ? k.slice(4) : k)} ${txt}${f.unit ? " " + f.unit : ""}`, pad, ly);
    ly += 13 * s;
  }
  c.fillStyle = SOFT;
  // top right: link + clock
  c.textAlign = "right";
  c.fillStyle = WHITE;
  c.font = font(10);
  if (on("clock")) c.fillText(new Date().toTimeString().slice(0, 8), w - pad, 22 * s);
  if (on("connection")) {
    const q = Math.max(0, 100 - tel.link_loss_pct);
    if (P.icons) bars(c, w - pad - 64 * s, 13 * s, q, s);
    c.fillStyle = SOFT;
    c.fillText(`${q.toFixed(0)}%`, w - pad - (P.icons ? 68 : 62) * s, 22 * s);
  }
  // waypoint line
  if (tel.wp_dist > 0) {
    c.fillStyle = MAGENTA;
    c.fillText(`WP ${tel.wp_current} · ${fmtDist(tel.wp_dist)}`, w - pad, 36 * s);
  }
  // bottom left: battery (above a sub's on-video controls when they show)
  const by = h - pad - (sub && controlsFit(w, h) ? CONTROLS_H : 0);
  c.textAlign = "left";
  c.font = font(11, 600);
  const batLine = (label: string, v: number, a: number, pct: number, y: number, level?: string) => {
    const lv = level ?? (pct >= 0 && pct < 20 ? "crit" : pct >= 0 && pct < 35 ? "warn" : "ok");
    c.fillStyle = lv === "crit" ? RED : lv === "warn" ? YELLOW : WHITE;
    const cell = perCell(v, P.cells);
    const per = cell ? ` ${cell[0].toFixed(2)}V/c ${cell[1]}S` : "";
    c.fillText(`${label} ${v.toFixed(1)}V${per} ${a.toFixed(1)}A ${pct >= 0 ? pct + "%" : ""}`, pad, y);
  };
  if (on("battery")) batLine(L.bat, tel.battery_voltage, tel.battery_current, tel.battery_remaining, by, batteryLevel(tel, useAlerts.getState()));
  if (on("battery2") && tel.has_battery2) batLine(L.bat2, tel.battery2_voltage, tel.battery2_current, tel.battery2_remaining, by - 14 * s);
  // bottom right: gps + home
  c.textAlign = "right";
  // Underwater there is no GPS: a sub shows it only with a fix (at the surface).
  if (on("gps") && (!sub || tel.gps_fix >= 3)) {
    const fixNames = ["—", "No fix", "2D", "3D", "DGPS", "RTK float", "RTK fixed", "Static", "PPP"];
    c.fillStyle = tel.gps_fix >= 3 ? WHITE : YELLOW;
    c.fillText(`${L.gps} ${fixNames[tel.gps_fix] ?? tel.gps_fix} · ${tel.gps_sats}`, w - pad, by);
  }
  c.fillStyle = SOFT;
  if (!sub || tel.has_home) c.fillText(`${L.home} ${fmtDist(tel.dist_to_home)}`, w - pad, by - 14 * s);
  // EKF / Vibe pills
  const ekfBad = Math.max(tel.ekf_vel_var, tel.ekf_pos_var, tel.ekf_hgt_var, tel.ekf_compass_var);
  const vibe = Math.max(tel.vibe_x, tel.vibe_y, tel.vibe_z);
  // Above the battery lines.
  const py = by - (on("battery2") && tel.has_battery2 ? 42 : 28) * s;
  let px = pad;
  if (on("ekf")) {
    pill(c, px, py, "EKF", ekfBad < 0.5 ? GREEN : ekfBad < 0.8 ? YELLOW : RED, s);
    px += 38 * s;
  }
  if (on("vibe")) pill(c, px, py, "VIBE", vibe < 30 ? GREEN : vibe < 60 ? YELLOW : RED, s);
  // last status line
  const msgs = useApp.getState().messages;
  const m = msgs[msgs.length - 1];
  if (on("messages") && m && performance.now() - (lastMsgAt.get(m) ?? markMsg(m)) < 10000) {
    c.textAlign = "center";
    c.font = sans(11, 600);
    c.fillStyle = SEV_COLOR[m.severity] ?? WHITE;
    c.fillText(m.text, cx, by);
  }
}

/** A small arrow centred on (x, y), pointing `deg` clockwise from up. */
function drawWindArrow(c: CanvasRenderingContext2D, x: number, y: number, deg: number, s: number) {
  c.save();
  c.translate(x, y);
  c.rotate(deg * D2R);
  c.strokeStyle = WHITE;
  c.fillStyle = WHITE;
  c.lineWidth = 1.4 * s;
  c.lineCap = "round";
  c.beginPath();
  c.moveTo(0, 5.5 * s);
  c.lineTo(0, -2 * s);
  c.stroke();
  c.beginPath();
  c.moveTo(0, -6 * s);
  c.lineTo(-3.4 * s, -1 * s);
  c.lineTo(3.4 * s, -1 * s);
  c.closePath();
  c.fill();
  c.restore();
}

const lastMsgAt = new WeakMap<object, number>();
function markMsg(m: object) {
  const n = performance.now();
  lastMsgAt.set(m, n);
  return n;
}

function drawBug(c: CanvasRenderingContext2D, x: number, y: number, color: string, s: number) {
  c.fillStyle = color;
  c.beginPath();
  c.moveTo(x, y + 6 * s);
  c.lineTo(x - 5 * s, y);
  c.lineTo(x + 5 * s, y);
  c.closePath();
  c.fill();
}

function box(c: CanvasRenderingContext2D, x: number, y: number, bw: number, bh: number, s: number) {
  c.fillStyle = "rgba(10,10,10,0.75)";
  c.strokeStyle = WHITE;
  c.lineWidth = 1 * s;
  c.beginPath();
  c.roundRect(x - bw / 2, y, bw, bh, 3 * s);
  c.fill();
  c.stroke();
}

function bars(c: CanvasRenderingContext2D, x: number, y: number, q: number, s: number) {
  for (let i = 0; i < 4; i++) {
    c.fillStyle = q > i * 25 + 5 ? WHITE : "rgba(255,255,255,0.25)";
    const bh = (3 + i * 2.5) * s;
    c.fillRect(x + i * 4.5 * s, y + 10 * s - bh, 3 * s, bh);
  }
}

function pill(c: CanvasRenderingContext2D, x: number, y: number, label: string, color: string, s: number) {
  c.font = `700 ${9 * s}px Inter, system-ui, sans-serif`;
  const tw = c.measureText(label).width + 10 * s;
  c.fillStyle = "rgba(10,10,10,0.6)";
  c.strokeStyle = color;
  c.lineWidth = 1 * s;
  c.beginPath();
  c.roundRect(x, y - 10 * s, tw, 14 * s, 7 * s);
  c.fill();
  c.stroke();
  c.fillStyle = color;
  c.textAlign = "left";
  c.fillText(label, x + 5 * s, y + 0.5 * s);
}

/**
 * ArduSub depth tape: deeper is further down. The value box shows the depth,
 * an orange mark the depth Depth hold holds, and a brown band the sea floor
 * when a downward rangefinder sees it, with the distance to it.
 */
function depthTape(
  c: CanvasRenderingContext2D,
  x: number,
  cy: number,
  depth: number,
  sub: SubTelemetry,
  u: ReturnType<typeof prefs>,
  s: number,
  font: (px: number, weight?: number) => string,
  L: Labels,
) {
  const th = 220 * s;
  const tw = 46 * s;
  const ft = u.alt === "ft";
  const [minor, major] = ft ? [2, 10] : [0.5, 1];
  const span = ft ? 25 : 8; // visible range
  const pxPerUnit = th / span;
  const left = x - tw / 2;
  const top = cy - th / 2;
  const d = (m: number) => toDisplay("alt", m, u);
  c.save();
  c.fillStyle = "rgba(0,0,0,0.32)";
  c.fillRect(left, top, tw, th);
  c.beginPath();
  c.rect(left, top, tw, th);
  c.clip();
  const floor = floorDepth(sub);
  if (floor !== null) {
    const fy = cy + (d(floor) - depth) * pxPerUnit;
    if (fy < top + th) {
      c.fillStyle = "rgba(146,104,58,0.75)";
      c.fillRect(left, Math.max(top, fy), tw, top + th - Math.max(top, fy));
    }
  }
  c.strokeStyle = WHITE;
  c.fillStyle = WHITE;
  c.lineWidth = 1.2 * s;
  c.font = font(10);
  c.textBaseline = "middle";
  const first = Math.floor((depth - span / 2) / minor) * minor;
  for (let v = first; v <= depth + span / 2; v += minor) {
    if (v < 0) continue;
    const y = cy + (v - depth) * pxPerUnit;
    const isMajor = Math.abs(v / major - Math.round(v / major)) < 1e-6;
    const edge = left + tw;
    c.beginPath();
    c.moveTo(edge, y);
    c.lineTo(edge - (isMajor ? 8 : 4) * s, y);
    c.stroke();
    if (isMajor) {
      c.textAlign = "right";
      c.fillText(String(Math.round(v)), edge - 11 * s, y);
    }
  }
  // The surface line.
  const sy = cy - depth * pxPerUnit;
  if (sy > top) {
    c.strokeStyle = "rgba(125,211,252,0.9)";
    c.beginPath();
    c.moveTo(left, sy);
    c.lineTo(left + tw, sy);
    c.stroke();
  }
  c.restore();
  // Floor label at the band's top edge.
  if (floor !== null) {
    const fy = cy + (d(floor) - depth) * pxPerUnit;
    if (fy > top && fy < top + th - 4 * s) {
      c.fillStyle = "#f0c89a";
      c.font = font(8.5, 600);
      c.textAlign = "left";
      c.textBaseline = "top";
      c.fillText(`${L.bottom} ${d(floor).toFixed(1)}`, left + 2 * s, fy + 2 * s);
    }
  }
  // Depth hold target: an orange mark beside the tape.
  if (sub.has_target) {
    const ty = cy + (d(sub.target_depth) - depth) * pxPerUnit;
    if (ty > top && ty < top + th) {
      const tx = left + tw + 3 * s;
      c.fillStyle = ORANGE;
      c.beginPath();
      c.moveTo(tx, ty);
      c.lineTo(tx + 7 * s, ty - 5 * s);
      c.lineTo(tx + 7 * s, ty + 5 * s);
      c.closePath();
      c.fill();
      c.font = font(9, 600);
      c.textAlign = "left";
      c.textBaseline = "middle";
      c.fillText(d(sub.target_depth).toFixed(1), tx + 10 * s, ty);
    }
  }
  // Label above, value box in the middle.
  c.fillStyle = WHITE;
  c.font = font(9, 600);
  c.textAlign = "center";
  c.textBaseline = "alphabetic";
  c.fillText(L.depth, x, top - 6 * s);
  c.fillStyle = "rgba(10,10,10,0.85)";
  c.strokeStyle = WHITE;
  c.lineWidth = 1 * s;
  c.beginPath();
  c.roundRect(left - 4 * s, cy - 11 * s, tw + 8 * s, 22 * s, 3 * s);
  c.fill();
  c.stroke();
  c.fillStyle = WHITE;
  c.font = font(12.5, 600);
  c.textBaseline = "middle";
  c.fillText(Math.max(0, depth).toFixed(1), x, cy + 0.5 * s);
  c.fillStyle = SOFT;
  c.font = font(9);
  c.fillText(unitOf("alt", u), x, top + th + 9 * s);
  // Height above the bottom, beside the tape's top.
  if (sub.has_bottom) {
    c.textAlign = "left";
    c.textBaseline = "middle";
    c.font = font(9, 600);
    c.fillStyle = SOFT;
    const label = `${L.aboveBottom} `;
    c.fillText(label, left + tw + 8 * s, top + 8 * s);
    c.fillStyle = YELLOW;
    c.font = font(11, 700);
    c.fillText(`${d(sub.bottom).toFixed(1)} ${unitOf("alt", u)}`, left + tw + 8 * s + c.measureText(label).width * 0.95, top + 8 * s);
  }
}

/** Camera tilt as a half dial on the right: up is up, the needle at the camera's angle. */
function tiltArc(c: CanvasRenderingContext2D, x: number, cy: number, pitch: number, s: number, font: (px: number, weight?: number) => string, L: Labels) {
  const R = 38 * s;
  c.save();
  c.translate(x - R * 0.35, cy);
  c.strokeStyle = SOFT;
  c.lineWidth = 2 * s;
  c.beginPath();
  c.arc(0, 0, R, -Math.PI / 2, Math.PI / 2);
  c.stroke();
  for (let a = -90; a <= 90; a += 15) {
    const ang = (-a * Math.PI) / 180;
    const len = (a % 45 === 0 ? 7 : 4) * s;
    c.beginPath();
    c.moveTo(Math.cos(ang) * R, Math.sin(ang) * R);
    c.lineTo(Math.cos(ang) * (R - len), Math.sin(ang) * (R - len));
    c.stroke();
  }
  const p = Math.max(-90, Math.min(90, pitch));
  const ang = (-p * Math.PI) / 180;
  // The span from level to the camera's angle.
  c.strokeStyle = ORANGE;
  c.lineWidth = 3 * s;
  c.beginPath();
  c.arc(0, 0, R + 3 * s, Math.min(0, ang), Math.max(0, ang));
  c.stroke();
  c.strokeStyle = WHITE;
  c.lineWidth = 2 * s;
  c.beginPath();
  c.moveTo(0, 0);
  c.lineTo(Math.cos(ang) * (R - 6 * s), Math.sin(ang) * (R - 6 * s));
  c.stroke();
  c.fillStyle = WHITE;
  c.beginPath();
  c.arc(0, 0, 3 * s, 0, Math.PI * 2);
  c.fill();
  c.textAlign = "right";
  c.textBaseline = "middle";
  c.font = font(12, 700);
  c.fillText(`${Math.round(pitch)}°`, -8 * s, -7 * s);
  c.font = font(8, 600);
  c.fillStyle = SOFT;
  c.fillText(L.camTilt, -8 * s, 7 * s);
  c.restore();
}

function tape(
  c: CanvasRenderingContext2D,
  x: number,
  cy: number,
  value: number,
  minor: number,
  major: number,
  s: number,
  side: "left" | "right",
  font: (px: number, weight?: number) => string,
  target: number | null = null,
  climb = 0,
  unit = "",
  climbFull = 5,
) {
  const th = 190 * s;
  const tw = 46 * s;
  const pxPerUnit = th / (major * 5);
  const left = x - tw / 2;
  c.save();
  c.fillStyle = "rgba(0,0,0,0.28)";
  c.fillRect(left, cy - th / 2, tw, th);
  c.beginPath();
  c.rect(left, cy - th / 2, tw, th);
  c.clip();
  c.strokeStyle = WHITE;
  c.fillStyle = WHITE;
  c.lineWidth = 1.2 * s;
  c.font = font(10);
  c.textBaseline = "middle";
  const first = Math.floor((value - (major * 5) / 2) / minor) * minor;
  for (let v = first; v <= value + (major * 5) / 2; v += minor) {
    const y = cy - (v - value) * pxPerUnit;
    const isMajor = Math.abs(v % major) < 1e-6;
    const edge = side === "left" ? left + tw : left;
    const len = (isMajor ? 8 : 4) * s;
    c.beginPath();
    c.moveTo(edge, y);
    c.lineTo(side === "left" ? edge - len : edge + len, y);
    c.stroke();
    if (isMajor) {
      c.textAlign = side === "left" ? "right" : "left";
      c.fillText(String(Math.round(v)), side === "left" ? edge - 11 * s : edge + 11 * s, y);
    }
  }
  if (target !== null) {
    const ty = cy - (target - value) * pxPerUnit;
    c.fillStyle = MAGENTA;
    const edge = left;
    c.fillRect(edge, ty - 2 * s, 5 * s, 4 * s);
  }
  c.restore();
  // climb bar on the altitude side
  if (side === "right") {
    const cl = Math.max(-climbFull, Math.min(climbFull, climb));
    c.fillStyle = cl >= 0 ? GREEN : YELLOW;
    const bx = left + tw + 3 * s;
    c.fillRect(bx, cy, 3 * s, (-cl / climbFull) * (th / 2));
    if (climbFull !== 5) {
      // The bar's full scale, in m/s, when it is wider than usual.
      c.fillStyle = SOFT;
      c.font = font(8);
      c.textAlign = "left";
      c.fillText(`±${climbFull}`, bx - 1 * s, cy - th / 2 - 6 * s);
    }
  }
  // value box
  c.fillStyle = "rgba(10,10,10,0.85)";
  c.strokeStyle = WHITE;
  c.lineWidth = 1 * s;
  c.beginPath();
  c.roundRect(left - 2 * s, cy - 10 * s, tw + 4 * s, 20 * s, 3 * s);
  c.fill();
  c.stroke();
  c.fillStyle = WHITE;
  c.font = font(12, 600);
  c.textAlign = "center";
  c.fillText(value.toFixed(Math.abs(value) >= 1000 ? 0 : 1), x, cy + 0.5 * s);
  // unit under the tape
  if (unit) {
    c.fillStyle = SOFT;
    c.font = font(9);
    c.fillText(unit, x, cy + th / 2 + 9 * s);
  }
}
