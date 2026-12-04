// Head-up display drawn on a canvas in its own animation loop. It reads the
// latest telemetry straight from `live` and never re-renders through React.
import { useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import type { Telemetry } from "../lib/core";
import { bearingDeg } from "../lib/geo";
import { live, useApp, type HudMode } from "../lib/store";
import { fmtDist, prefs, toDisplay, unitOf } from "../lib/units";
import { useHudOptions, type HudOptions } from "../lib/hudOptions";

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
  const labels = useRef({ armed: "", disarmed: "", noLink: "", gps: "", home: "", bat: "" });
  labels.current = {
    armed: t("hud.armed"),
    disarmed: t("hud.disarmed"),
    noLink: t("hud.noVehicle"),
    gps: t("hud.gps"),
    home: t("hud.home"),
    bat: t("hud.battery"),
  };

  useEffect(() => {
    const canvas = ref.current!;
    const ctx = canvas.getContext("2d")!;
    let raf = 0;
    let w = 0;
    let h = 0;
    const sm = { roll: 0, pitch: 0, hdg: 0, alt: 0, spd: 0 };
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
        sm.roll += (tel.roll - sm.roll) * k;
        sm.pitch += (tel.pitch - sm.pitch) * k;
        let dh = tel.heading - sm.hdg;
        if (dh > 180) dh -= 360;
        if (dh < -180) dh += 360;
        sm.hdg = (sm.hdg + dh * k + 360) % 360;
        const o = useHudOptions.getState();
        const alt = o.altRef === "msl" ? tel.alt_msl : tel.alt_rel;
        const spd = o.speedSource === "air" ? tel.airspeed : tel.groundspeed;
        // A switch of source jumps rather than glides.
        sm.alt = Math.abs(alt - sm.alt) > 200 ? alt : sm.alt + (alt - sm.alt) * k;
        sm.spd += (spd - sm.spd) * k;
      }
      draw(ctx, w, h, tel, sm, mode, transparent, labels.current, useHudOptions.getState());
    };
    raf = requestAnimationFrame(frame);
    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
    };
  }, [mode, transparent]);

  return <canvas ref={ref} className="w-full h-full block" />;
}

type Smooth = { roll: number; pitch: number; hdg: number; alt: number; spd: number };

function draw(
  c: CanvasRenderingContext2D,
  w: number,
  h: number,
  tel: Telemetry | null,
  sm: Smooth,
  mode: HudMode,
  transparent: boolean,
  L: Record<string, string>,
  o: HudOptions,
) {
  c.clearRect(0, 0, w, h);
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
    sky.addColorStop(0, "#14365a");
    sky.addColorStop(1, "#3f79b0");
    c.fillStyle = sky;
    c.fillRect(-big, -big + pitchPx, big * 2, big);
    const gnd = c.createLinearGradient(0, pitchPx, 0, big / 4);
    gnd.addColorStop(0, "#7a5532");
    gnd.addColorStop(1, "#3d2a18");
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
  if (o.pitchLadder) {
    c.save();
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
  }
  c.restore();

  // ----- roll arc -----------------------------------------------------------
  const R = 112 * s;
  if (o.rollArc) {
    c.save();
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
  }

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
  if (o.headingTape) {
    c.save();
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
    if (tel && tel.has_home && tel.has_position) {
      const hb = bearingDeg(tel.lat, tel.lon, tel.home_lat, tel.home_lon);
      drawBug(c, cx + wrap180(hb - sm.hdg) * pxPerHdg, tapeY - 1 * s, ORANGE, s);
    }
    if (tel && tel.wp_dist > 0) drawBug(c, cx + wrap180(tel.target_bearing - sm.hdg) * pxPerHdg, tapeY - 1 * s, MAGENTA, s);
    c.restore();
    // boxed heading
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
  if (mode === "full") {
    if (o.speedTape) tape(c, 46 * s, cy, spd, 2, 5, s, "left", font, null, 0, unitOf("speed", u));
    if (o.altTape)
      tape(
        c,
        w - 46 * s,
        cy,
        alt,
        altFt ? 10 : 5,
        altFt ? 20 : 10,
        s,
        "right",
        font,
        tel && o.altRef === "home" ? toDisplay("alt", tel.alt_rel + tel.alt_error, u) : null,
        o.climbBar ? (tel?.climb ?? 0) : null,
        o.altRef === "msl" ? `${unitOf("alt", u)} MSL` : unitOf("alt", u),
      );
  } else {
    c.font = font(16, 600);
    c.fillStyle = WHITE;
    c.textBaseline = "middle";
    c.textAlign = "left";
    if (o.speedTape) c.fillText(`${spd.toFixed(1)}`, 14 * s, cy);
    c.textAlign = "right";
    if (o.altTape) c.fillText(`${alt.toFixed(altFt ? 0 : 1)}`, w - 14 * s, cy);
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

  if (mode !== "full") return;

  const pad = 10 * s;
  // top left: mode + speeds
  c.textAlign = "left";
  if (o.modeLine) {
    c.font = sans(14, 700);
    c.fillStyle = WHITE;
    c.fillText(tel.mode || "—", pad, 22 * s);
    c.font = font(10);
    c.fillStyle = SOFT;
    c.fillText(
      `AS ${toDisplay("speed", tel.airspeed, u).toFixed(1)}  GS ${toDisplay("speed", tel.groundspeed, u).toFixed(1)} ${unitOf("speed", u)}`,
      pad,
      36 * s,
    );
  }
  // top right: link + clock
  c.textAlign = "right";
  c.fillStyle = WHITE;
  c.font = font(10);
  if (o.clock) c.fillText(new Date().toTimeString().slice(0, 8), w - pad, 22 * s);
  if (o.link) {
    const q = Math.max(0, 100 - tel.link_loss_pct);
    const lx = o.clock ? w - pad - 64 * s : w - pad - 14 * s;
    bars(c, lx, 13 * s, q, s);
    c.fillStyle = SOFT;
    c.fillText(`${q.toFixed(0)}%`, lx - 4 * s, 22 * s);
  }
  // waypoint line
  if (o.waypoint && tel.wp_dist > 0) {
    c.fillStyle = MAGENTA;
    c.fillText(`WP ${tel.wp_current} · ${fmtDist(tel.wp_dist)}`, w - pad, 36 * s);
  }
  // bottom left: battery
  const by = h - pad;
  c.textAlign = "left";
  c.font = font(11, 600);
  const pct = tel.battery_remaining;
  if (o.battery) {
    c.fillStyle = pct >= 0 && pct < 20 ? RED : pct >= 0 && pct < 35 ? YELLOW : WHITE;
    c.fillText(`${L.bat} ${tel.battery_voltage.toFixed(1)}V ${tel.battery_current.toFixed(1)}A ${pct >= 0 ? pct + "%" : ""}`, pad, by);
  }
  // bottom right: gps + home
  c.textAlign = "right";
  const fixNames = ["—", "No fix", "2D", "3D", "DGPS", "RTK float", "RTK fixed", "Static", "PPP"];
  if (o.gps) {
    c.fillStyle = tel.gps_fix >= 3 ? WHITE : YELLOW;
    c.fillText(`${L.gps} ${fixNames[tel.gps_fix] ?? tel.gps_fix} · ${tel.gps_sats}`, w - pad, by);
  }
  if (o.homeDist) {
    c.fillStyle = SOFT;
    c.fillText(`${L.home} ${fmtDist(tel.dist_to_home)}`, w - pad, o.gps ? by - 14 * s : by);
  }
  // EKF / Vibe pills
  if (o.health) {
    const ekfBad = Math.max(tel.ekf_vel_var, tel.ekf_pos_var, tel.ekf_hgt_var, tel.ekf_compass_var);
    const vibe = Math.max(tel.vibe_x, tel.vibe_y, tel.vibe_z);
    const py = o.battery ? by - 28 * s : by - 6 * s;
    pill(c, pad, py, "EKF", ekfBad < 0.5 ? GREEN : ekfBad < 0.8 ? YELLOW : RED, s);
    pill(c, pad + 38 * s, py, "VIBE", vibe < 30 ? GREEN : vibe < 60 ? YELLOW : RED, s);
  }
  // last status line
  const msgs = useApp.getState().messages;
  const m = msgs[msgs.length - 1];
  if (o.messages && m && performance.now() - (lastMsgAt.get(m) ?? markMsg(m)) < 10000) {
    c.textAlign = "center";
    c.font = sans(11, 600);
    c.fillStyle = SEV_COLOR[m.severity] ?? WHITE;
    c.fillText(m.text, cx, by);
  }
}

const lastMsgAt = new WeakMap<object, number>();
function markMsg(m: object) {
  const n = performance.now();
  lastMsgAt.set(m, n);
  return n;
}

function wrap180(d: number) {
  return ((((d + 180) % 360) + 360) % 360) - 180;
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
  climb: number | null = 0,
  unit = "",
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
  if (side === "right" && climb !== null) {
    const cl = Math.max(-5, Math.min(5, climb));
    c.fillStyle = cl >= 0 ? GREEN : YELLOW;
    const bx = left + tw + 3 * s;
    c.fillRect(bx, cy, 3 * s, (-cl / 5) * (th / 2));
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
