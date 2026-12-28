// Head-up display drawn on a canvas in its own animation loop. It reads the
// latest telemetry straight from `live` and never re-renders through React.
import { lazy, Suspense, useEffect, useMemo, useRef } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { watchCanvasSize } from "../lib/canvasSize";
import type { Telemetry } from "../lib/core";
import { bearingDeg } from "../lib/geo";
import { wrap180 } from "../lib/angles";
import { newHudSmooth, stepHudSmooth } from "../lib/hudSmooth";
import { textCameAt } from "../lib/messageLog";
import { waypointFlown } from "../lib/missionProgress";
import { field, fieldLabel, fmtValue, isMav } from "../lib/fields";
import { isStale, staleAge, telemetryAge } from "../lib/staleness";
import { hudPrefs, live, useApp, type HudMode, type HudPrefs } from "../lib/store";
import { replayPos, startReplayClock, useLogs } from "../lib/logs";
import { batteryLevel, useAlerts } from "../lib/alerts";
import { fixed, fmtDist, prefs, toDisplay, unitOf } from "../lib/units";
import { fillTextCentred, isolateRtl } from "../lib/canvasText";
import { climbRange, hudMode, isHighAlt, tapeSteps } from "../lib/flight";
import { CALM_MS, fmtWindFrom, fmtWindSpeed, windOf, windRelative } from "../lib/wind";
import { ARC_DEFAULT, FIXED, LADDER_STEP, MSG_RISE, armGap, messageRow, MSG_ROW, headingTapeW, rungHits, VALUE_PREFIX, currentHudVehicle, hudBoxes, hudScale, ladderAngles, ladderMajor, layoutFor, place, rollTicks, sampleTelemetry, withAlpha, type HudLayout, type HudVehicle } from "../lib/hudLayout";
import { isMobile } from "../lib/platform";
import { forgetPacks, guessCells } from "../lib/packCells";
import { useSynth } from "../lib/synthView";
import { useFleet, vehicleName } from "../lib/fleet";
import { mapColor } from "../lib/videoOwner";
import { CONTROLS_H, controlsFit, floorDepth, subModeLabel, subOf } from "../lib/sub";
import type { SubTelemetry } from "../lib/core";
import { SubHudControls } from "./SubHudControls";
import { hudWindowShown } from "../lib/video";
import { holdHudHeartbeat } from "../lib/hudGuard";
import { WINDOW } from "../lib/popout";
import { inTauri } from "../lib/core";

/** Windows whose HUD the main window counts on (lib/hudGuard.ts). */
const BEATS = inTauri && (WINDOW.kind === "video" || WINDOW.kind === "hud");

// Synthetic terrain behind the HUD: CesiumJS loads only once it is turned on.
const SynthView = lazy(() => import("./map3d/SynthView"));

const D2R = Math.PI / 180;
const ORANGE = "#f97316";
const MAGENTA = "#e040fb";
const WHITE_0 = "rgba(255,255,255,0.92)";
const SOFT_0 = "rgba(255,255,255,0.55)";
const SHADOW = "rgba(0,0,0,0.55)";
const GREEN = "#4ade80";
const YELLOW = "#facc15";
const RED = "#f87171";
const SEV_COLOR = [RED, RED, RED, RED, YELLOW, WHITE_0, WHITE_0, SOFT_0];
// Text and line colours of the element being drawn: white, or the colour its layout gives it.
let WHITE = WHITE_0;
let SOFT = SOFT_0;
const softOf = new Map<string, string>();
// Line thickness and text size (times the default), font weight and outline of the element being drawn.
let LW = 1;
let FS = 1;
let FW: number | null = null;
let OUTLINE: number | null = null;

/** The element's soft shadow, unless its layout sets an outline (begin() has drawn that in already). */
function glow(c: CanvasRenderingContext2D, blur: number) {
  if (OUTLINE !== null) return;
  c.shadowColor = SHADOW;
  c.shadowBlur = blur;
}

/** Shadow for an outline strength 0-1: none at 0, a dark halo at 1. */
function applyOutline(c: CanvasRenderingContext2D, o: number, s: number) {
  c.shadowOffsetX = 0;
  c.shadowOffsetY = 0;
  if (o <= 0) {
    c.shadowBlur = 0;
    c.shadowColor = "rgba(0,0,0,0)";
    return;
  }
  c.shadowColor = `rgba(0,0,0,${Math.min(1, 0.3 + 0.7 * o).toFixed(2)})`;
  c.shadowBlur = (0.5 + 7 * o) * s;
}

function resetStyle() {
  WHITE = WHITE_0;
  SOFT = SOFT_0;
  LW = 1;
  FS = 1;
  FW = null;
  OUTLINE = null;
}

interface Props {
  mode?: HudMode;
  /** Draw without sky/ground so it can sit over video. */
  transparent?: boolean;
  /** Draw this vehicle type's layout (the layout editor), not the connected vehicle's. */
  vehicle?: HudVehicle;
  /** With no vehicle connected, draw made-up values so every element shows (the layout editor). */
  sample?: boolean;
}

export function Hud({ mode = "full", transparent = false, vehicle, sample = false }: Props) {
  const ref = useRef<HTMLCanvasElement>(null);
  const { t } = useTranslation();
  const listed = useApp((s) => hudPrefs(s.settings).user);
  const layouts = useApp((s) => s.settings.hudLayouts);
  // Names of every value the HUD can show: the listed ones and those placed by a layout.
  const user = useMemo(() => [...new Set([...listed, ...Object.values(layouts ?? {}).flatMap((l) => l?.values ?? [])])], [listed, layouts]);
  const detached = useApp(hudWindowShown);
  // In the HUD's own window or a video window, a mounted HUD tells the main window it is on screen (lib/hudGuard.ts).
  useEffect(() => (BEATS && !sample ? holdHudHeartbeat() : undefined), [sample]);
  // The clock follows a replay in pop-out windows too.
  useEffect(() => {
    if (inTauri && !sample) void startReplayClock();
  }, [sample]);
  // With no video under it, the HUD can show the terrain ahead instead of its plain sky and ground (not in the layout editor).
  const synth = useSynth((p) => p.behindHud) && !transparent && !vehicle && !sample;
  const terrainOn = useRef(false);
  const labels = useRef<Labels | null>(null);
  labels.current = hudLabels(t, user);

  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d")!;
    let raf = 0;
    let w = 0;
    let h = 0;
    const paint = createHudPainter();
    const stopSize = watchCanvasSize(canvas, () => {
      const r = canvas.getBoundingClientRect();
      const dpr = window.devicePixelRatio || 1;
      w = r.width;
      h = r.height;
      canvas.width = Math.max(1, Math.round(w * dpr));
      canvas.height = Math.max(1, Math.round(h * dpr));
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    });
    const frame = (now: number) => {
      raf = requestAnimationFrame(frame);
      if (w < 10 || h < 10) return;
      // Over the terrain it draws like over video; until the terrain is in, its own sky and ground.
      paint(ctx, w, h, now, mode, transparent || (synth && terrainOn.current), labels.current!, { vehicle, sample });
    };
    raf = requestAnimationFrame(frame);
    return () => {
      cancelAnimationFrame(raf);
      stopSize();
    };
  }, [mode, transparent, detached, vehicle, sample, synth]);

  // Open in its own window: the HUD is not drawn here at all.
  if (detached && !vehicle) return null;

  return (
    <div className="relative w-full h-full" data-hud={transparent ? "video" : "hud"}>
      {synth && (
        <Suspense fallback={null}>
          <SynthView onReady={(r) => (terrainOn.current = r)} />
        </Suspense>
      )}
      <canvas ref={ref} className="relative w-full h-full block" />
      <DemoTag />
      {mode === "full" && !vehicle && !sample && <SubHudControls />}
    </div>
  );
}

/** GPS fix names in the UI language, by fix type; no data (0) is a dash on the HUD. */
export function gpsFixNames(t: TFunction): string[] {
  const names = t("gps.fix", { returnObjects: true });
  return ["—", ...(Array.isArray(names) ? names.slice(1).map(String) : [])];
}

/**
 * The HUD's translated labels; `user` are the user's extra HUD items. Each is
 * kept apart from the numbers drawn beside it, which an Arabic or Hebrew label
 * would otherwise pull to its other side.
 */
export function hudLabels(tr: TFunction, user: readonly string[]): Labels {
  const t = (key: string, o?: Record<string, unknown>) => isolateRtl(String(o ? tr(key, o) : tr(key)));
  return {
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
    satellite: t("highLatency.hud"),
    depth: t("sub.hud.depth"),
    bottom: t("sub.hud.bottom"),
    aboveBottom: t("sub.hud.aboveBottom"),
    camTilt: t("sub.hud.camTilt"),
    user: Object.fromEntries(user.map((k) => [k, isolateRtl(fieldLabel(tr, k))])),
    fix: gpsFixNames(tr).map(isolateRtl),
  };
}

/**
 * Draws the HUD, one call per frame, into any 2D context: the on-screen
 * canvas, or the HUD output's frame. Each painter keeps its own smoothing,
 * which starts at the vehicle's attitude on the first sample, so a HUD that
 * mounts when the video changes does not swing in from level and north.
 * With `clear` false it draws over what the context already holds (video).
 * `vehicle` and `sample` are the layout editor's (see Props).
 */
export function createHudPainter() {
  const sm = newHudSmooth();
  let last = performance.now();
  return (ctx: CanvasRenderingContext2D, w: number, h: number, now: number, mode: HudMode, transparent: boolean, L: Labels, o: { clear?: boolean; vehicle?: HudVehicle; sample?: boolean } = {}) => {
    const dt = Math.min(0.1, Math.max(0, now - last) / 1000);
    last = now;
    const tel = live.t ?? (o.sample ? sampleTelemetry(now) : null);
    // Smooth towards the latest sample so 10-25 Hz telemetry draws at display rate.
    const k = 1 - Math.exp(-dt * 18);
    if (tel) {
      const hp = hudPrefs(useApp.getState().settings);
      // A sub's tape is its depth: always from the surface (home).
      const alt = hp.altRef === "msl" && !subOf(tel) ? tel.alt_msl : tel.alt_rel;
      const spd = hp.speedSource === "air" ? tel.airspeed : tel.groundspeed;
      stepHudSmooth(sm, { roll: tel.roll, pitch: tel.pitch, heading: tel.heading, alt, spd }, k);
    }
    draw(ctx, w, h, tel, sm, mode, transparent, L, o.vehicle, o.clear ?? true);
    // Disconnected, or the layout editor's made-up values: the next pack is another one.
    if (!live.t) forgetPacks();
    // Old data is never drawn as live: a red badge says so and how old it is.
    if (tel && live.t && isStale(tel, live.at, now)) drawStale(ctx, w, h, telemetryAge(tel, live.at, now), now, L);
    // Over a satellite link the values come every few seconds and attitude is old: an amber badge says so.
    else if (live.t?.high_latency) drawStale(ctx, w, h, telemetryAge(live.t, live.at, now), now, L, true);
  };
}

/** Every HUD (also in pop-out windows) says when the vehicle is simulated. */
function DemoTag() {
  const { t } = useTranslation();
  const demo = useApp((s) => s.demo);
  // Phones and tablets have one window, and its top bar says it.
  if (!demo || isMobile) return null;
  return (
    <span className="absolute left-1/2 -translate-x-1/2 bottom-[22%] px-1.5 rounded-[3px] bg-warn/85 text-[#1a1200] text-[9.5px] font-bold tracking-wider pointer-events-none">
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
const SAT_AMBER = "#f2a72c";
const SAT_TEXT = "#f5c060";

/**
 * No telemetry: a dark pill with a red outline under the heading box says why
 * and for how long. Nothing else is dimmed or covered, so live video behind
 * the HUD stays fully visible when only the telemetry link is down.
 */
function drawStale(c: CanvasRenderingContext2D, w: number, h: number, ageMs: number, now: number, L: Labels, satellite = false) {
  const s = hudScale(w, h) * 1.1;
  const age = staleAge(ageMs, L.staleAge);
  const main = satellite ? L.satellite : age ? L.stale : L.staleNever;
  const tone = satellite ? SAT_AMBER : STALE_RED;
  const text = satellite ? SAT_TEXT : STALE_TEXT;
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
  c.strokeStyle = tone;
  c.lineWidth = 1;
  c.shadowColor = "rgba(0,0,0,0.5)";
  c.shadowBlur = 6;
  c.beginPath();
  c.roundRect(x, y, pw, ph, ph / 2);
  c.fill();
  c.shadowBlur = 0;
  c.stroke();
  // Status dot with a slow breathing halo.
  c.fillStyle = tone;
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
  c.fillStyle = text;
  c.fillText(main, x + 19 * s, mid + 0.5);
  if (age) {
    c.font = mono;
    c.fillText(age, x + 19 * s + mw + 8 * s, mid + 0.5);
  }
  c.restore();
}

export type Labels = Record<"armed" | "disarmed" | "noLink" | "gps" | "home" | "bat" | "bat2" | "xtrack" | "wind" | "calm" | "prearmOk" | "prearmBad" | "stale" | "staleNever" | "staleAge" | "satellite" | "depth" | "bottom" | "aboveBottom" | "camTilt", string> & {
  user: Record<string, string>;
  /** GPS fix names by GPS_RAW_INT fix_type ("—" for 0). */
  fix: readonly string[];
};

/** SYS_STATUS sensor bit for "pre-arm checks pass" (MAV_SYS_STATUS_PREARM_CHECK). */
const PREARM_BIT = 0x10000000;

/** `hex` lightened (amt > 0) or darkened (amt < 0), for the sky and ground gradients. */
function shade(hex: string, amt: number) {
  const n = parseInt(hex.slice(1), 16);
  const f = (v: number) => Math.round(Math.max(0, Math.min(255, amt < 0 ? v * (1 + amt) : v + (255 - v) * amt)));
  return `rgb(${f((n >> 16) & 255)},${f((n >> 8) & 255)},${f(n & 255)})`;
}

/** Volts per cell of battery `id`, and the cell count used (guessed from the voltage when `cells` is -1). */
function perCell(tel: Telemetry, id: string, v: number, cells: number): [number, number] | null {
  if (!cells) return null;
  // Disarmed with no power or no contact: a pack may be on its way out.
  const off = !tel.armed && (v <= 0 || tel.heartbeat_age_ms > 5000);
  const n = cells > 0 ? cells : guessCells(`${tel.sysid}/${id}`, v, off, performance.now());
  if (v <= 0) return null;
  return [v / n, n];
}

// The element being drawn by draw(): begin() places and styles it, end() undoes that.
const cur: { c: CanvasRenderingContext2D | null; lay: HudLayout | null; boxes: Record<string, { x: number; y: number; w: number; h: number }> | null; w: number; h: number; s: number; depth: number } = {
  depth: 0,
  c: null,
  lay: null,
  boxes: null,
  w: 0,
  h: 0,
  s: 1,
};

/**
 * Start drawing element `id`: false when it is hidden. Otherwise the canvas is
 * moved and scaled so the element's default drawing lands where the layout
 * puts it, with its opacity, backing plate and colour. Pair with end().
 */
/** `lift` draws the element, with its background, that much higher than its place. */
function begin(id: string, lift = 0): boolean {
  const { c, lay, boxes, w, h, s } = cur;
  if (!c || !lay || lay.hidden.includes(id)) return false;
  c.save();
  cur.depth++;
  if (lift) c.translate(0, -lift);
  const st = lay.els[id];
  if (!st) return true;
  const def = boxes?.[id];
  if (def && !FIXED.includes(id) && (st.x !== undefined || st.k !== undefined)) {
    const p = place(def, st, w, h);
    c.translate(p.dx, p.dy);
    c.scale(p.k, p.k);
  }
  if (st.alpha !== undefined) c.globalAlpha = st.alpha;
  if (st.bg && def && !FIXED.includes(id)) {
    c.save();
    c.shadowBlur = 0;
    c.fillStyle = `rgba(8,8,10,${st.bg})`;
    c.beginPath();
    c.roundRect(def.x - 3 * s, def.y - 2 * s, def.w + 6 * s, def.h + 4 * s, 4 * s);
    c.fill();
    c.restore();
  }
  if (st.lw !== undefined) LW = st.lw;
  if (st.fs !== undefined) FS = st.fs;
  if (st.fw !== undefined) FW = st.fw;
  if (st.outline !== undefined) {
    OUTLINE = st.outline;
    applyOutline(c, st.outline, s);
  }
  if (st.color) {
    WHITE = st.color;
    let soft = softOf.get(st.color);
    if (!soft) softOf.set(st.color, (soft = withAlpha(st.color, 0.62)));
    SOFT = soft;
  }
  return true;
}

function end() {
  if (cur.depth > 0) {
    cur.c?.restore();
    cur.depth--;
  }
  resetStyle();
}

// Several HUDs (panel, over video, the editor) share `cur`, WHITE and SOFT, but
// each frame of each HUD is drawn in one synchronous draw() call, so they never
// interleave. draw() sets them all at its start and puts the colours back at
// its end, also when a frame throws.
/** The HUD vehicle's name and map colour, while there are two or more vehicles (else null). Kept between frames. */
let ownerCache: { sysid: number; vehicles: unknown; settings: unknown; out: { name: string; color: string; pinned: boolean } | null } | null = null;
function hudOwner(sysid: number): { name: string; color: string; pinned: boolean } | null {
  const vehicles = useFleet.getState().vehicles;
  const settings = useApp.getState().settings;
  if (ownerCache && ownerCache.sysid === sysid && ownerCache.vehicles === vehicles && ownerCache.settings === settings) return ownerCache.out;
  const out = vehicles.length > 1 && vehicles.some((v) => v.sysid === sysid) ? { name: vehicleName(sysid), color: mapColor(sysid), pinned: settings.hudPinned } : null;
  ownerCache = { sysid, vehicles, settings, out };
  return out;
}

function draw(c: CanvasRenderingContext2D, w: number, h: number, tel: Telemetry | null, sm: Smooth, mode: HudMode, transparent: boolean, L: Labels, vehicle?: HudVehicle, clear = true) {
  resetStyle();
  try {
    drawFrame(c, w, h, tel, sm, mode, transparent, L, vehicle, clear);
  } finally {
    // A frame that threw half way through an element leaves no saved state behind.
    for (; cur.depth > 0; cur.depth--) c.restore();
    resetStyle();
    cur.c = null;
    cur.lay = null;
  }
}

function drawFrame(c: CanvasRenderingContext2D, w: number, h: number, tel: Telemetry | null, sm: Smooth, mode: HudMode, transparent: boolean, L: Labels, vehicle?: HudVehicle, clear = true) {
  if (clear) c.clearRect(0, 0, w, h);
  // The HUD reads left to right in every language, wherever its canvas sits.
  c.direction = "ltr";
  const settings = useApp.getState().settings;
  const P: HudPrefs = hudPrefs(settings);
  const lay = layoutFor(settings, vehicle ?? currentHudVehicle(tel));
  const on = (i: string) => !lay.hidden.includes(i);
  const s = hudScale(w, h);
  const full = mode === "full";
  cur.c = c;
  cur.lay = lay;
  // Moved and resized elements only in the full HUD; the minimal one keeps its spots.
  cur.boxes = full ? hudBoxes(w, h, P.user.length, lay.values) : null;
  cur.w = w;
  cur.h = h;
  cur.s = s;
  const cx = w / 2;
  const cy = h / 2 + 8 * s;
  const pxPerDeg = 5.2 * s;
  // Text size and weight follow the element being drawn (FS, FW).
  const font = (px: number, weight = 500) => `${FW ?? weight} ${Math.round(px * s * FS * 10) / 10}px "JetBrains Mono", ui-monospace, monospace`;
  const sans = (px: number, weight = 600) => `${FW ?? weight} ${Math.round(px * s * FS * 10) / 10}px Inter, system-ui, sans-serif`;
  const pitchPx = (sm.pitch / D2R) * pxPerDeg;

  // ----- horizon: sky, ground and the horizon line ------------------------------
  if (begin("horizon")) {
    c.translate(cx, cy);
    c.rotate(-sm.roll);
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
    c.lineWidth = 1.5 * s * LW;
    glow(c, transparent ? 3 : 0);
    c.beginPath();
    c.moveTo(-w, pitchPx);
    c.lineTo(w, pitchPx);
    c.stroke();
    end();
  }

  // ----- roll and pitch: pitch ladder and roll arc -------------------------------
  if (begin("rollpitch")) {
    glow(c, transparent ? 3 : 0);
    c.save();
    // Rungs that would cross the arm state text under the centre are left out, so it stays readable.
    let gap: { x: number; y: number; w: number; h: number } | null = null;
    const armBox = tel && on("arm") ? (cur.boxes ?? hudBoxes(w, h, P.user.length, lay.values)).arm : undefined;
    if (tel && armBox) {
      const fs = lay.els.arm?.fs ?? 1;
      const armFont = (px: number, weight: number) => `${lay.els.arm?.fw ?? weight} ${Math.round(px * s * fs * 10) / 10}px Inter, system-ui, sans-serif`;
      const twoLines = on("prearm") && !tel.armed && (tel.sensors_present & PREARM_BIT) !== 0;
      c.font = armFont(12, 700);
      let tw = c.measureText(tel.armed ? L.armed : L.disarmed).width;
      if (twoLines) {
        c.font = armFont(10, 600);
        tw = Math.max(tw, c.measureText(L.prearmOk).width, c.measureText(L.prearmBad).width);
      }
      // Elements move only in the full HUD (begin() places them from cur.boxes).
      const moved = (id: string) => (cur.boxes && !FIXED.includes(id) ? lay.els[id] : undefined);
      const g = armGap(armBox, moved("arm"), w, h, tw, twoLines, s, fs);
      // begin() may have moved and scaled the ladder: the gap in its coordinates.
      const rpBox = cur.boxes?.rollpitch;
      const rpSt = moved("rollpitch");
      const at = rpBox && rpSt && (rpSt.x !== undefined || rpSt.k !== undefined) ? place(rpBox, rpSt, w, h) : { dx: 0, dy: 0, k: 1 };
      gap = { x: (g.x - at.dx) / at.k, y: (g.y - at.dy) / at.k, w: g.w / at.k, h: g.h / at.k };
    }
    c.translate(cx, cy);
    c.rotate(-sm.roll);
    // pitch ladder (clipped so it stays tidy); its spacing and range come from the layout
    const rp = lay.els.rollpitch;
    const step = rp?.step ?? LADDER_STEP;
    const range = rp?.range;
    const top = range === undefined ? 120 * s : range * pxPerDeg;
    const bottom = range === undefined ? 110 * s : range * pxPerDeg;
    c.beginPath();
    c.rect(-150 * s, -top, 300 * s, top + bottom);
    c.clip();
    c.strokeStyle = WHITE;
    c.lineWidth = 1.5 * s * LW;
    c.font = font(10);
    c.fillStyle = WHITE;
    c.textBaseline = "middle";
    for (const deg of ladderAngles(step)) {
      const y = pitchPx - deg * pxPerDeg;
      if (y < -top - 12 * s || y > bottom + 12 * s) continue;
      const major = ladderMajor(deg, step);
      const half = (major ? 34 : 16) * s;
      // A major rung's numbers reach past its ends, and they and its ticks reach above and below its line.
      if (gap && rungHits(cx, cy, sm.roll, y, half + (major ? (5 + 14 * FS) * s : 0), major ? Math.max(7, 6.5 * FS) * s : 2 * s * Math.max(1, LW), gap)) continue;
      c.setLineDash(deg < 0 ? [5 * s * Math.max(1, LW), 4 * s * Math.max(1, LW)] : []);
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

    const R = 112 * s;
    c.translate(cx, cy);
    c.strokeStyle = SOFT;
    c.lineWidth = 1.2 * s * LW;
    const arc = rp?.arc ?? ARC_DEFAULT;
    c.beginPath();
    c.arc(0, 0, R, (-90 - arc) * D2R, (-90 + arc) * D2R);
    c.stroke();
    for (const a of rollTicks(arc, rp?.ticks)) {
      const len = (a % 30 === 0 ? 9 : 5) * s;
      const ang = (a - 90) * D2R;
      c.beginPath();
      c.moveTo(Math.cos(ang) * R, Math.sin(ang) * R);
      c.lineTo(Math.cos(ang) * (R - len), Math.sin(ang) * (R - len));
      c.stroke();
    }
    c.rotate(-sm.roll);
    c.fillStyle = WHITE === WHITE_0 ? ORANGE : WHITE;
    c.beginPath();
    c.moveTo(0, -R + 2 * s);
    c.lineTo(-6 * s, -R + 12 * s);
    c.lineTo(6 * s, -R + 12 * s);
    c.closePath();
    c.fill();
    end();
  }

  // ----- aircraft symbol ----------------------------------------------------
  if (begin("aircraft")) {
    const col = WHITE === WHITE_0 ? ORANGE : WHITE;
    c.translate(cx, cy);
    c.strokeStyle = col;
    c.lineWidth = 3 * s * LW;
    c.lineCap = "round";
    glow(c, 4);
    c.beginPath();
    c.moveTo(-58 * s, 0);
    c.lineTo(-22 * s, 0);
    c.lineTo(-10 * s, 9 * s);
    c.moveTo(58 * s, 0);
    c.lineTo(22 * s, 0);
    c.lineTo(10 * s, 9 * s);
    c.stroke();
    c.fillStyle = col;
    c.beginPath();
    c.arc(0, 0, 3 * s, 0, Math.PI * 2);
    c.fill();
    end();
  }

  c.shadowColor = SHADOW;
  c.shadowBlur = 3;

  // ----- heading tape ---------------------------------------------------------
  const tapeW = headingTapeW(w, s);
  const tapeY = 16 * s;
  const pxPerHdg = tapeW / 90;
  if (begin("heading")) {
    c.save();
    c.beginPath();
    c.rect(cx - tapeW / 2, 0, tapeW, 40 * s);
    c.clip();
    c.strokeStyle = WHITE;
    c.fillStyle = WHITE;
    c.lineWidth = 1.2 * s * LW;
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
    box(c, cx, tapeY - 9 * s, 46 * s, 17 * s, s);
    c.fillStyle = WHITE;
    c.font = font(12, 600);
    c.textAlign = "center";
    c.textBaseline = "middle";
    fillTextCentred(c, String(Math.round(sm.hdg) % 360).padStart(3, "0") + "°", cx, tapeY - 0.5 * s);
    end();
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
  if (sub && full) {
    // ArduSub: the depth tape where the altitude tape is, the camera tilt where the speed tape is.
    if (begin("alt")) {
      depthTape(c, w - 46 * s, cy, -alt, sub, u, s, font, L);
      end();
    }
    if (sub.has_cam_pitch && begin("speed")) {
      tiltArc(c, 66 * s, cy, sub.cam_pitch, s, font, L);
      end();
    }
  } else if (sub) {
    c.font = font(16, 600);
    c.textBaseline = "middle";
    if (begin("alt")) {
      // Fonts are set after begin(), so the element's text size and weight apply.
      c.font = font(16, 600);
      c.fillStyle = WHITE;
      c.textAlign = "right";
      c.fillText(fixed(-alt, altFt ? 0 : 1), w - 14 * s, cy);
      end();
    }
  } else if (full) {
    if (begin("speed")) {
      tape(c, 46 * s, cy, spd, spdMinor, spdMajor, s, "left", font, null, 0, P.speedSource === "air" ? `${unitOf("speed", u)} AS` : unitOf("speed", u));
      end();
    }
    if (begin("alt")) {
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
      end();
    }
  } else {
    c.font = font(16, 600);
    c.textBaseline = "middle";
    if (begin("speed")) {
      c.font = font(16, 600);
      c.fillStyle = WHITE;
      c.textAlign = "left";
      c.fillText(fixed(spd, 1), 14 * s, cy);
      end();
    }
    if (begin("alt")) {
      // Fonts are set after begin(), so the element's text size and weight apply.
      c.font = font(16, 600);
      c.fillStyle = WHITE;
      c.textAlign = "right";
      c.fillText(fixed(alt, altFt ? 0 : 1), w - 14 * s, cy);
      end();
    }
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
  if (begin("arm")) {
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
    end();
  }

  if (!full) return;

  const pad = 10 * s;
  // top left: mode, then speeds, wind and the listed values
  c.textAlign = "left";
  if (begin("mode")) {
    c.font = sans(14, 700);
    c.fillStyle = WHITE;
    const modeText = (sub ? subModeLabel(tel.mode) : hudMode(tel.mav_type, tel.mode)) || "—";
    c.fillText(modeText, pad, 22 * s);
    // With several vehicles, say whose HUD this is: a dot in its map colour, then its name.
    const who = hudOwner(tel.sysid);
    if (who) {
      const x = pad + c.measureText(modeText).width + 9 * s;
      c.beginPath();
      c.arc(x + 3.5 * s, 22 * s - 4.5 * s, 3.5 * s, 0, Math.PI * 2);
      c.fillStyle = who.color;
      c.fill();
      c.font = sans(11, 600);
      c.fillStyle = SOFT;
      c.fillText(who.name, x + 11 * s, 22 * s);
      // Pinned (picking another vehicle doesn't move the HUD): a pin after the name.
      if (who.pinned) {
        const px = x + 11 * s + c.measureText(who.name).width + 8 * s;
        const py = 22 * s - 8 * s;
        c.fillStyle = WHITE === WHITE_0 ? ORANGE : WHITE;
        c.strokeStyle = c.fillStyle;
        c.lineWidth = 1.4 * s;
        c.beginPath();
        c.arc(px, py, 2.8 * s, 0, Math.PI * 2);
        c.fill();
        c.beginPath();
        c.moveTo(px, py + 2.5 * s);
        c.lineTo(px, py + 9 * s);
        c.stroke();
      }
    }
    end();
  }
  if (begin("info")) {
    c.font = font(10);
    c.fillStyle = SOFT;
    let ly = 36 * s;
    if (on("speed") && sub) {
      c.fillText(`${fixed(toDisplay("speed", tel.groundspeed, u), 1)} ${unitOf("speed", u)}`, pad, ly);
      ly += 13 * s;
    } else if (on("speed")) {
      c.fillText(`AS ${fixed(toDisplay("speed", tel.airspeed, u), 1)}  GS ${fixed(toDisplay("speed", tel.groundspeed, u), 1)} ${unitOf("speed", u)}`, pad, ly);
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
        c.lineWidth = 1.2 * s * LW;
        c.stroke();
      }
      c.fillText(calm ? `${L.wind} ${L.calm}` : `${L.wind} ${fmtWindFrom(wind.from)} ${fmtWindSpeed(wind.speed, u)}`, pad + 14 * s, ly);
      ly += 13 * s;
    }
    if (on("aoa") && tel.has_aoa) {
      c.fillText(`AOA ${fixed(tel.aoa, 1)}°  SSA ${fixed(tel.ssa, 1)}°`, pad, ly);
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
      const txt = valueText(tel, k, L);
      if (!txt) continue;
      c.fillText(txt, pad, ly);
      ly += 13 * s;
    }
    end();
  }
  // top right: link + clock
  c.textAlign = "right";
  c.font = font(10);
  // The clock's width in its own font (its text size can differ from the connection's).
  let clockW = c.measureText("00:00:00").width;
  if (begin("clock")) {
    c.font = font(10);
    clockW = c.measureText("00:00:00").width;
    c.fillStyle = WHITE;
    // While a log replays: the time of day in the log, like the replay bar.
    // (useLogs.state: set in pop-out windows too, see startReplayClock.)
    const clockMs = useLogs.getState().state ? replayPos() / 1000 : Date.now();
    c.fillText(new Date(clockMs).toTimeString().slice(0, 8), w - pad, 22 * s);
    end();
  }
  if (begin("connection")) {
    c.font = font(10);
    const q = Math.max(0, 100 - tel.link_loss_pct);
    // Left of the clock: its width grows with the clock's text size.
    const x = w - pad - clockW - 6 * s;
    if (P.icons) bars(c, x - 16.5 * s, 13 * s, q, s);
    c.fillStyle = SOFT;
    c.fillText(`${q.toFixed(0)}%`, x - (P.icons ? 20.5 : 0) * s, 22 * s);
    end();
  }
  // waypoint line
  if (tel.wp_dist > 0 && begin("waypoint")) {
    c.font = font(10);
    c.fillStyle = WHITE === WHITE_0 ? MAGENTA : WHITE;
    // Off the mission it is the distance to home or to the point it was sent to, not to the waypoint.
    const wp = waypointFlown(tel, useApp.getState().profile?.commands.mission);
    c.fillText(wp === null ? fmtDist(tel.wp_dist) : `WP ${wp} · ${fmtDist(tel.wp_dist)}`, w - pad, 36 * s);
    end();
  }
  // Values placed anywhere by the layout.
  const boxes = cur.boxes;
  for (const k of lay.values) {
    const b = boxes?.[VALUE_PREFIX + k];
    if (!b || !begin(VALUE_PREFIX + k)) continue;
    c.textAlign = "center";
    c.textBaseline = "middle";
    c.font = font(11, 600);
    c.fillStyle = WHITE;
    fillTextCentred(c, valueText(tel, k, L) ?? `${userLabel(k, L)} —`, b.x + b.w / 2, b.y + b.h / 2);
    end();
  }
  c.textBaseline = "alphabetic";
  // bottom left: battery (above a sub's on-video controls when they show)
  const by = h - pad - (sub && controlsFit(w, h) ? CONTROLS_H : 0);
  c.textAlign = "left";
  c.font = font(11, 600);
  // What each bottom line keeps for the battery and the pills (left) and the GPS and home (right), so
  // the last message goes above a line it would run over. An element moved in the layout keeps nothing.
  const lines = [0, 1, 2].map(() => ({ left: -Infinity, right: Infinity }));
  const keep = (row: number, id: string, side: "left" | "right", x: number) => {
    const st = full ? lay.els[id] : undefined;
    if (st?.x !== undefined || st?.y !== undefined) return;
    const def = cur.boxes?.[id];
    if (st?.k !== undefined && def) {
      const p = place(def, st, w, h);
      x = x * p.k + p.dx;
    }
    lines[row][side] = x;
  };
  const batLine = (id: string, label: string, v: number, a: number, pct: number, y: number, level?: string) => {
    const lv = level ?? (pct >= 0 && pct < 20 ? "crit" : pct >= 0 && pct < 35 ? "warn" : "ok");
    c.fillStyle = lv === "crit" ? RED : lv === "warn" ? YELLOW : WHITE;
    const cell = perCell(tel, id, v, P.cells);
    const per = cell ? ` ${cell[0].toFixed(2)}V/c ${cell[1]}S` : "";
    const text = `${label} ${v.toFixed(1)}V${per} ${a.toFixed(1)}A ${pct >= 0 ? pct + "%" : ""}`;
    c.fillText(text, pad, y);
    keep(id === "2" ? 1 : 0, "battery", "left", pad + c.measureText(text).width);
  };
  if (begin("battery")) {
    c.font = font(11, 600);
    batLine("1", L.bat, tel.battery_voltage, tel.battery_current, tel.battery_remaining, by, batteryLevel(tel, useAlerts.getState()));
    if (on("battery2") && tel.has_battery2) batLine("2", L.bat2, tel.battery2_voltage, tel.battery2_current, tel.battery2_remaining, by - 14 * s * Math.max(1, FS));
    end();
  }
  // bottom right: gps + home
  c.textAlign = "right";
  // Underwater there is no GPS: a sub shows it only with a fix (at the surface).
  if ((!sub || tel.gps_fix >= 3) && begin("gps")) {
    c.font = font(11, 600);
    c.fillStyle = tel.gps_fix >= 3 ? WHITE : YELLOW;
    const text = `${L.gps} ${L.fix[tel.gps_fix] ?? tel.gps_fix} · ${tel.gps_sats}`;
    c.fillText(text, w - pad, by);
    keep(0, "gps", "right", w - pad - c.measureText(text).width);
    end();
  }
  if ((!sub || tel.has_home) && begin("home")) {
    c.font = font(11, 600);
    c.fillStyle = SOFT;
    const text = `${L.home} ${tel.has_home ? fmtDist(tel.dist_to_home) : "—"}`;
    c.fillText(text, w - pad, by - MSG_ROW * s);
    keep(1, "home", "right", w - pad - c.measureText(text).width);
    end();
  }
  // EKF / Vibe pills, above the battery lines.
  if (begin("pills")) {
    const ekfBad = Math.max(tel.ekf_vel_var, tel.ekf_pos_var, tel.ekf_hgt_var, tel.ekf_compass_var);
    const vibe = Math.max(tel.vibe_x, tel.vibe_y, tel.vibe_z);
    const aboveTwo = on("battery") && on("battery2") && tel.has_battery2;
    const py = by - (aboveTwo ? 42 : 28) * s;
    let px = pad;
    if (on("ekf")) {
      // The next pill goes after this one's measured width, so a bigger text size never overlaps.
      px += Math.max(38 * s, pill(c, px, py, "EKF", tel.has_ekf === false ? SOFT : ekfBad < 0.5 ? GREEN : ekfBad < 0.8 ? YELLOW : RED, s) + 4 * s);
    }
    if (on("vibe")) px += pill(c, px, py, "VIBE", vibe < 30 ? GREEN : vibe < 60 ? YELLOW : RED, s);
    if (!aboveTwo) keep(2, "pills", "left", px);
    end();
  }
  // last status line
  const msgs = useApp.getState().messages;
  const m = msgs[msgs.length - 1];
  if (m && on("messages") && performance.now() - textCameAt(m) < 10000) {
    const text = isolateRtl(m.text);
    const st = lay.els.messages;
    const placed = full && (st?.x !== undefined || st?.y !== undefined);
    // In the layout editor (which names a vehicle) and where the user put it, it stays in its place.
    let lift = 0;
    if (!vehicle && !placed) {
      FS = st?.fs ?? 1;
      FW = st?.fw ?? null;
      c.font = sans(11, 600);
      const half = (c.measureText(text).width / 2) * (full ? (st?.k ?? 1) : 1) + 6 * s;
      resetStyle();
      lift = Math.max(0, messageRow(cx - half, cx + half, lines) * MSG_ROW - MSG_RISE) * s;
    }
    if (begin("messages", lift)) {
      c.textAlign = "center";
      c.font = sans(11, 600);
      c.fillStyle = WHITE === WHITE_0 ? (SEV_COLOR[m.severity] ?? WHITE) : WHITE;
      c.fillText(text, cx, by - MSG_RISE * s);
      end();
    }
  }
}

function userLabel(k: string, L: Labels) {
  return L.user[k] ?? (isMav(k) ? k.slice(4) : k);
}

/** "Label value unit" for a listed or placed value, or null when it has no value now. */
function valueText(tel: Telemetry, k: string, L: Labels): string | null {
  const f = field(k);
  const v = f.get(tel);
  if (!Number.isFinite(v)) return null;
  const txt = f.decimals < 0 ? String(+v.toPrecision(6)) : fmtValue(v, f.decimals, f.wrap);
  return `${userLabel(k, L)} ${txt}${f.unit ? " " + f.unit : ""}`;
}

/** A small arrow centred on (x, y), pointing `deg` clockwise from up. */
function drawWindArrow(c: CanvasRenderingContext2D, x: number, y: number, deg: number, s: number) {
  c.save();
  c.translate(x, y);
  c.rotate(deg * D2R);
  c.strokeStyle = WHITE;
  c.fillStyle = WHITE;
  c.lineWidth = 1.4 * s * LW;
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
  c.lineWidth = 1 * s * LW;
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

/** A status pill with its left edge at x and text baseline at y; returns its width. */
function pill(c: CanvasRenderingContext2D, x: number, y: number, label: string, color: string, s: number): number {
  c.font = `${FW ?? 700} ${9 * s * FS}px Inter, system-ui, sans-serif`;
  const tw = c.measureText(label).width + 10 * s;
  // Taller with bigger text: it grows upwards from the default pill's bottom edge.
  const ph = 14 * s * Math.max(1, FS);
  c.fillStyle = "rgba(10,10,10,0.6)";
  c.strokeStyle = color;
  c.lineWidth = 1 * s * LW;
  c.beginPath();
  c.roundRect(x, y + 4 * s - ph, tw, ph, ph / 2);
  c.fill();
  c.stroke();
  c.fillStyle = color;
  c.textAlign = "left";
  c.fillText(label, x + 5 * s, y + 4 * s - ph / 2 + 3.5 * s * FS);
  return tw;
}

/**
 * ArduSub depth tape: deeper is further down. The value box shows the depth,
 * an orange mark the depth Depth hold holds, and a brown band the sea floor
 * when a downward rangefinder sees it, with the distance to it. It stands at
 * the HUD's right edge, so its marks and labels go on its inner (left) side.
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
  // Wider with bigger text, so labels such as 1000 are not cut off.
  const tw = 46 * s * Math.max(1, FS);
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
  c.lineWidth = 1.2 * s * LW;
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
      fillTextCentred(c, String(Math.round(v)), edge - 11 * s, y);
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
      // On the tape's inner side (it stands at the HUD's right edge).
      const tx = left - 3 * s;
      c.fillStyle = ORANGE;
      c.beginPath();
      c.moveTo(tx, ty);
      c.lineTo(tx - 7 * s, ty - 5 * s);
      c.lineTo(tx - 7 * s, ty + 5 * s);
      c.closePath();
      c.fill();
      c.font = font(9, 600);
      c.textAlign = "right";
      c.textBaseline = "middle";
      c.fillText(d(sub.target_depth).toFixed(1), tx - 10 * s, ty);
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
  c.lineWidth = 1 * s * LW;
  c.beginPath();
  c.roundRect(left - 4 * s, cy - 11 * s, tw + 8 * s, 22 * s, 3 * s);
  c.fill();
  c.stroke();
  c.fillStyle = WHITE;
  c.font = font(12.5, 600);
  c.textBaseline = "middle";
  fillTextCentred(c, Math.max(0, depth).toFixed(1), x, cy);
  c.fillStyle = SOFT;
  c.font = font(9);
  c.fillText(unitOf("alt", u), x, top + th + 9 * s);
  // Height above the bottom, beside the tape's top.
  if (sub.has_bottom) {
    // On the inner side: the value, and the label before it.
    c.textAlign = "right";
    c.textBaseline = "middle";
    c.font = font(11, 700);
    c.fillStyle = YELLOW;
    const value = `${d(sub.bottom).toFixed(1)} ${unitOf("alt", u)}`;
    const vx = left - 8 * s;
    c.fillText(value, vx, top + 8 * s);
    const vw = c.measureText(value).width;
    c.font = font(9, 600);
    c.fillStyle = SOFT;
    c.fillText(L.aboveBottom, vx - vw - 4 * s, top + 8 * s);
  }
}

/** Camera tilt as a half dial on the right: up is up, the needle at the camera's angle. */
function tiltArc(c: CanvasRenderingContext2D, x: number, cy: number, pitch: number, s: number, font: (px: number, weight?: number) => string, L: Labels) {
  const R = 38 * s;
  c.save();
  c.translate(x - R * 0.35, cy);
  c.strokeStyle = SOFT;
  c.lineWidth = 2 * s * LW;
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
  c.lineWidth = 3 * s * LW;
  c.beginPath();
  c.arc(0, 0, R + 3 * s, Math.min(0, ang), Math.max(0, ang));
  c.stroke();
  c.strokeStyle = WHITE;
  c.lineWidth = 2 * s * LW;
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
  // Wider with bigger text, so labels such as 1000 are not cut off.
  const tw = 46 * s * Math.max(1, FS);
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
  c.lineWidth = 1.2 * s * LW;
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
      fillTextCentred(c, String(Math.round(v)), side === "left" ? edge - 11 * s : edge + 11 * s, y);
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
  c.lineWidth = 1 * s * LW;
  c.beginPath();
  c.roundRect(left - 2 * s, cy - 10 * s, tw + 4 * s, 20 * s, 3 * s);
  c.fill();
  c.stroke();
  c.fillStyle = WHITE;
  c.font = font(12, 600);
  c.textAlign = "center";
  fillTextCentred(c, fixed(value, Math.abs(value) >= 1000 ? 0 : 1), x, cy);
  // unit under the tape
  if (unit) {
    c.fillStyle = SOFT;
    c.font = font(9);
    c.fillText(unit, x, cy + th / 2 + 9 * s);
  }
}
