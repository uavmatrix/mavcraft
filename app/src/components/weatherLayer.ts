// Weather on the 2D maps: the rain radar (RainViewer, the US NEXRAD mosaic or
// the user's own tiles) and the wind field (Open-Meteo) as moving particles
// or arrows, at the level the user picked or the vehicle's height. Both sit
// under the airspace and never take clicks. The radar keeps one tile layer per
// frame and shows one at a time, so looping costs no reloads.
import L from "leaflet";
import { watchDensity } from "../lib/canvasSize";
import { DENSITY, RADAR_MAX_ZOOM, fromUv, hourIndex, sampleWind, useWeatherPrefs, windColor, type RadarFrame, type WindGrid } from "../lib/weather";
import { loadWind, useRadar, useRadarFeed, useWind, windLevel } from "../lib/weatherData";
import { fmtWindSpeed } from "../lib/wind";

const RADAR_PANE = "mvxRadar";
const WIND_PANE = "mvxWind";
/** Screen cell of the precomputed wind field, px. */
const CELL = 24;
/** On-screen speed of a particle per m/s of wind, px/s. */
const PX_PER_MS = 4;
const MAX_AGE = 90;

/** Zoomed out further than this the field is too coarse to fetch (a continent). */
const MIN_WIND_ZOOM = 3;
/** A map left alone still gets the newer forecast (the core caches per hour). */
const REFRESH_MS = 10 * 60_000;

export function weatherLayer(map: L.Map) {
  if (!map.getPane(RADAR_PANE)) {
    const p = map.createPane(RADAR_PANE);
    // Over the tiles (200), under the airspace (350) and mission (400).
    p.style.zIndex = "330";
    p.style.pointerEvents = "none";
  }
  if (!map.getPane(WIND_PANE)) {
    const p = map.createPane(WIND_PANE);
    p.style.zIndex = "340";
    p.style.pointerEvents = "none";
  }

  /** Off while the 3D view covers this map: no fetching, drawing or tiles. */
  let active = true;

  // ------------------------------------------------------------ radar
  let radarLayers: { f: RadarFrame; l: L.TileLayer }[] = [];
  let radarKey = "";
  let releaseFeed: (() => void) | null = null;

  const clearRadar = () => {
    for (const r of radarLayers) r.l.remove();
    radarLayers = [];
    radarKey = "";
  };

  const syncRadar = () => {
    const p = useWeatherPrefs.getState();
    if (!p.radar || !active) {
      clearRadar();
      releaseFeed?.();
      releaseFeed = null;
      return;
    }
    if (!releaseFeed) releaseFeed = useRadarFeed();
    const { frames, at } = useRadar.getState();
    const key = `${p.radarSource}|${frames.map((f) => f.url).join(",")}`;
    if (key !== radarKey) {
      clearRadar();
      radarKey = key;
      radarLayers = frames.map((f) => ({
        f,
        l: L.tileLayer(f.url, {
          pane: RADAR_PANE,
          opacity: 0,
          maxNativeZoom: RADAR_MAX_ZOOM[p.radarSource],
          maxZoom: 22,
          // The radar is a coarse picture; no need to fetch it while zooming.
          updateWhenZooming: false,
          keepBuffer: 1,
          className: "mvx-radar",
          attribution: p.radarSource === "rainviewer" ? '<a href="https://www.rainviewer.com/">RainViewer</a>' : p.radarSource === "nexrad" ? "NEXRAD © IEM" : "",
        }).addTo(map),
      }));
    }
    radarLayers.forEach((r, i) => r.l.setOpacity(i === at ? p.radarOpacity : 0));
  };

  // ------------------------------------------------------------ wind
  const canvas = L.DomUtil.create("canvas", "mvx-wind") as HTMLCanvasElement;
  canvas.style.position = "absolute";
  canvas.style.left = "0";
  canvas.style.top = "0";
  map.getPane(WIND_PANE)!.appendChild(canvas);
  const ctx = canvas.getContext("2d")!;
  let w = 0;
  let h = 0;
  /** u, v in px/s per screen cell (y down), and speed in m/s. */
  let field: Float32Array | null = null;
  let fc = 0;
  let fr = 0;
  let px = new Float32Array(0);
  let py = new Float32Array(0);
  let age = new Uint16Array(0);
  let raf = 0;
  let last = 0;
  let moving = false;
  let fetchTimer = 0;

  const place = () => {
    const tl = map.containerPointToLayerPoint([0, 0]);
    L.DomUtil.setPosition(canvas, tl);
    const s = map.getSize();
    const dpr = window.devicePixelRatio || 1;
    if (s.x !== w || s.y !== h || canvas.width !== Math.round(s.x * dpr)) {
      w = s.x;
      h = s.y;
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
      canvas.style.width = `${w}px`;
      canvas.style.height = `${h}px`;
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  };

  const hourOf = (g: WindGrid) => hourIndex(g.times, Date.now() / 1000 + useWeatherPrefs.getState().windHour * 3600);

  /** Sample the grid once per screen cell, so particles only interpolate pixels. */
  const buildField = () => {
    const g = useWind.getState().grid;
    field = null;
    if (!g || !useWeatherPrefs.getState().wind) return;
    fc = Math.ceil(w / CELL) + 1;
    fr = Math.ceil(h / CELL) + 1;
    const f = new Float32Array(fc * fr * 3);
    const hi = hourOf(g);
    let any = false;
    for (let y = 0; y < fr; y++) {
      for (let x = 0; x < fc; x++) {
        const ll = map.containerPointToLatLng([x * CELL, y * CELL]);
        const s = sampleWind(g, ll.lat, ll.lng, hi);
        const i = (y * fc + x) * 3;
        if (!s) {
          f[i] = f[i + 1] = f[i + 2] = NaN;
          continue;
        }
        any = true;
        f[i] = s[0] * PX_PER_MS;
        f[i + 1] = -s[1] * PX_PER_MS;
        f[i + 2] = Math.hypot(s[0], s[1]);
      }
    }
    field = any ? f : null;
  };

  /** u, v (px/s) and speed (m/s) at a screen point, or null outside the field. */
  const at = (x: number, y: number, out: Float32Array) => {
    if (!field) return false;
    const gx = x / CELL;
    const gy = y / CELL;
    const x0 = Math.floor(gx);
    const y0 = Math.floor(gy);
    if (x0 < 0 || y0 < 0 || x0 >= fc - 1 || y0 >= fr - 1) return false;
    const tx = gx - x0;
    const ty = gy - y0;
    for (let k = 0; k < 3; k++) {
      const a = field[(y0 * fc + x0) * 3 + k];
      const b = field[(y0 * fc + x0 + 1) * 3 + k];
      const c = field[((y0 + 1) * fc + x0) * 3 + k];
      const d = field[((y0 + 1) * fc + x0 + 1) * 3 + k];
      out[k] = (a * (1 - tx) + b * tx) * (1 - ty) + (c * (1 - tx) + d * tx) * ty;
    }
    return Number.isFinite(out[0]);
  };

  const spawn = (i: number) => {
    px[i] = Math.random() * w;
    py[i] = Math.random() * h;
    age[i] = Math.floor(Math.random() * MAX_AGE);
  };

  const resetParticles = () => {
    const n = DENSITY[useWeatherPrefs.getState().windDensity].particles;
    // Fewer on a small map: the density is per a 1600 x 1000 screen.
    const m = Math.max(80, Math.round((n * w * h) / 1_600_000));
    px = new Float32Array(m);
    py = new Float32Array(m);
    age = new Uint16Array(m);
    for (let i = 0; i < m; i++) spawn(i);
  };

  const v3 = new Float32Array(3);

  const drawArrows = () => {
    ctx.clearRect(0, 0, w, h);
    const g = useWind.getState().grid;
    if (!g) return;
    const p = useWeatherPrefs.getState();
    const step = DENSITY[p.windDensity].arrowPx;
    const hi = hourOf(g);
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.font = "600 10px ui-sans-serif, system-ui, sans-serif";
    ctx.textAlign = "center";
    for (let y = step / 2; y < h; y += step) {
      for (let x = step / 2; x < w; x += step) {
        const ll = map.containerPointToLatLng([x, y]);
        const s = sampleWind(g, ll.lat, ll.lng, hi);
        if (!s) continue;
        const { speed, from } = fromUv(s[0], s[1]);
        const c = windColor(speed);
        const len = 10 + Math.min(16, speed * 1.2);
        const a = ((from + 180) * Math.PI) / 180;
        const dx = Math.sin(a);
        const dy = -Math.cos(a);
        const x0 = x - (dx * len) / 2;
        const y0 = y - (dy * len) / 2;
        const x1 = x + (dx * len) / 2;
        const y1 = y + (dy * len) / 2;
        ctx.strokeStyle = "rgba(0,0,0,.55)";
        ctx.lineWidth = 4.5;
        ctx.beginPath();
        ctx.moveTo(x0, y0);
        ctx.lineTo(x1, y1);
        ctx.stroke();
        ctx.strokeStyle = c;
        ctx.lineWidth = 2.2;
        ctx.beginPath();
        ctx.moveTo(x0, y0);
        ctx.lineTo(x1, y1);
        // Head
        const hx = -dy;
        const hy = dx;
        ctx.moveTo(x1, y1);
        ctx.lineTo(x1 - dx * 6 + hx * 4, y1 - dy * 6 + hy * 4);
        ctx.moveTo(x1, y1);
        ctx.lineTo(x1 - dx * 6 - hx * 4, y1 - dy * 6 - hy * 4);
        ctx.stroke();
        if (p.windLegend) {
          const txt = fmtWindSpeed(speed);
          ctx.lineWidth = 3;
          ctx.strokeStyle = "rgba(0,0,0,.7)";
          ctx.strokeText(txt, x, y + len / 2 + 13);
          ctx.fillStyle = "#e5e7eb";
          ctx.fillText(txt, x, y + len / 2 + 13);
        }
      }
    }
  };

  const frame = (now: number) => {
    raf = 0;
    const p = useWeatherPrefs.getState();
    if (!p.wind || p.windStyle !== "particles" || !field || moving || document.hidden) return;
    // 30 fps is plenty for drifting lines.
    const dt = last ? Math.min(0.1, (now - last) / 1000) : 1 / 30;
    if (last && now - last < 30) {
      raf = requestAnimationFrame(frame);
      return;
    }
    last = now;
    // Fade the old trails.
    ctx.globalCompositeOperation = "destination-in";
    ctx.fillStyle = "rgba(0,0,0,0.9)";
    ctx.fillRect(0, 0, w, h);
    ctx.globalCompositeOperation = "source-over";
    ctx.lineWidth = 1.6;
    ctx.lineCap = "round";
    // Batch strokes by colour band: one path per band.
    const bands = new Map<string, number[]>();
    for (let i = 0; i < px.length; i++) {
      if (age[i]++ > MAX_AGE || !at(px[i], py[i], v3)) {
        spawn(i);
        age[i] = 0;
        continue;
      }
      const x1 = px[i] + v3[0] * dt;
      const y1 = py[i] + v3[1] * dt;
      const c = windColor(Math.round(v3[2]));
      let b = bands.get(c);
      if (!b) bands.set(c, (b = []));
      b.push(px[i], py[i], x1, y1);
      px[i] = x1;
      py[i] = y1;
    }
    for (const [c, seg] of bands) {
      ctx.strokeStyle = c;
      ctx.beginPath();
      for (let k = 0; k < seg.length; k += 4) {
        ctx.moveTo(seg[k], seg[k + 1]);
        ctx.lineTo(seg[k + 2], seg[k + 3]);
      }
      ctx.stroke();
    }
    raf = requestAnimationFrame(frame);
  };

  const redrawWind = () => {
    const p = useWeatherPrefs.getState();
    cancelAnimationFrame(raf);
    raf = 0;
    place();
    ctx.clearRect(0, 0, w, h);
    canvas.style.display = p.wind && active ? "" : "none";
    if (!p.wind || !active) return;
    if (p.windStyle === "arrows") {
      drawArrows();
      return;
    }
    buildField();
    resetParticles();
    last = 0;
    raf = requestAnimationFrame(frame);
  };

  const fetchWind = () => {
    const p = useWeatherPrefs.getState();
    if (!p.wind || !active || map.getZoom() < MIN_WIND_ZOOM) return;
    const b = map.getBounds().pad(0.1);
    void loadWind([b.getSouth(), b.getWest(), b.getNorth(), b.getEast()], DENSITY[p.windDensity].grid);
  };

  const onMoveStart = () => {
    moving = true;
    cancelAnimationFrame(raf);
    raf = 0;
    ctx.clearRect(0, 0, w, h);
  };
  const onMoveEnd = () => {
    moving = false;
    redrawWind();
    clearTimeout(fetchTimer);
    fetchTimer = window.setTimeout(fetchWind, 300);
  };
  const onVisible = () => !document.hidden && redrawWind();

  const stopDensity = watchDensity(redrawWind);
  map.on("movestart zoomstart", onMoveStart);
  map.on("moveend zoomend resize", onMoveEnd);
  document.addEventListener("visibilitychange", onVisible);

  // The level follows the vehicle's height in "auto": fetch again when it changes level.
  let lastLevel = windLevel();
  const levelTimer = window.setInterval(() => {
    const l = windLevel();
    if (l !== lastLevel && useWeatherPrefs.getState().wind) {
      lastLevel = l;
      fetchWind();
    }
  }, 5000);
  const refreshTimer = window.setInterval(fetchWind, REFRESH_MS);

  const unsub = [
    useWeatherPrefs.subscribe((p, prev) => {
      if (p.radar !== prev.radar || p.radarOpacity !== prev.radarOpacity || p.radarSource !== prev.radarSource || p.radarUrl !== prev.radarUrl) syncRadar();
      if (p.wind !== prev.wind || p.windLevel !== prev.windLevel || p.windDensity !== prev.windDensity) {
        lastLevel = windLevel(p);
        fetchWind();
      }
      if (p.wind !== prev.wind || p.windStyle !== prev.windStyle || p.windDensity !== prev.windDensity || p.windHour !== prev.windHour || p.windLegend !== prev.windLegend) redrawWind();
    }),
    useRadar.subscribe((s, prev) => (s.at !== prev.at || s.frames !== prev.frames) && syncRadar()),
    useWind.subscribe((s, prev) => s.grid !== prev.grid && redrawWind()),
  ];
  syncRadar();
  place();
  fetchWind();
  redrawWind();

  const remove = () => {
    cancelAnimationFrame(raf);
    clearTimeout(fetchTimer);
    clearInterval(levelTimer);
    clearInterval(refreshTimer);
    stopDensity();
    map.off("movestart zoomstart", onMoveStart);
    map.off("moveend zoomend resize", onMoveEnd);
    document.removeEventListener("visibilitychange", onVisible);
    unsub.forEach((u) => u());
    clearRadar();
    releaseFeed?.();
    canvas.remove();
  };
  /** The 3D view took over (false) or handed back (true) this map. */
  const setActive = (on: boolean) => {
    if (on === active) return;
    active = on;
    syncRadar();
    if (on) fetchWind();
    redrawWind();
  };
  return { remove, setActive };
}
