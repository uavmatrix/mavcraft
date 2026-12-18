// Weather in 3D, like the 2D map's weather layer: the rain radar draped over
// the ground (one imagery layer per frame, only the shown one visible) and the
// wind field, as particles drifting at the level's height above the ground or
// as arrows on the ground. Queried for what the camera sees after it stops.
import { Credit, ImageryLayer, Material, PolylineCollection, UrlTemplateImageryProvider, type Polyline } from "@cesium/engine";
import { Color, Math as CMath, Rectangle, type Cartesian3 } from "@cesium/core";
import { DENSITY, LEVEL_HEIGHT, RADAR_MAX_ZOOM, fromUv, hourIndex, sampleWind, useWeatherPrefs, windColor, type WindGrid } from "../../lib/weather";
import { loadWind, useRadar, useRadarFeed, useWind, windLevel } from "../../lib/weatherData";
import { fmtWindSpeed } from "../../lib/wind";
import { useApp } from "../../lib/store";
import { destination } from "../../lib/mapTools";
import { Draw3D, type Item } from "./extras3d";
import type { Scene3D } from "./scene";

const svgUrl = (svg: string) => `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
const ARROW = (c: string) =>
  svgUrl(`<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24"><path d="M12 3v18M12 3l-5 6M12 3l5 6" fill="none" stroke="rgba(0,0,0,.6)" stroke-width="4.5" stroke-linecap="round"/><path d="M12 3v18M12 3l-5 6M12 3l5 6" fill="none" stroke="${c}" stroke-width="2.4" stroke-linecap="round"/></svg>`);

const TRAIL = 6;
/** A view left alone still gets the newer forecast (the core caches per hour). */
const REFRESH_MS = 10 * 60_000;
const RADAR_CREDIT: Record<string, string> = { rainviewer: '<a href="https://www.rainviewer.com/">RainViewer</a>', nexrad: "NEXRAD © IEM" };
const MAX_AGE = 80;

export function weather3d(scene: Scene3D) {
  const cesium = scene.widget.scene;
  const draw = new Draw3D(scene);
  const lines = cesium.primitives.add(new PolylineCollection());
  const mats = new Map<string, Material>();
  const mat = (c: string) => {
    let m = mats.get(c);
    if (!m) mats.set(c, (m = Material.fromType("Color", { color: Color.fromCssColorString(c).withAlpha(0.9) })));
    return m;
  };

  // ------------------------------------------------------------ radar
  let releaseFeed: (() => void) | null = null;
  let radarKey = "";
  let radar: ImageryLayer[] = [];
  const syncRadar = () => {
    const p = useWeatherPrefs.getState();
    if (!p.radar) {
      if (radar.length) scene.setOverlayImagery([]);
      radar = [];
      radarKey = "";
      releaseFeed?.();
      releaseFeed = null;
      return;
    }
    if (!releaseFeed) releaseFeed = useRadarFeed();
    const { frames, at } = useRadar.getState();
    const key = `${p.radarSource}|${frames.map((f) => f.url).join(",")}`;
    if (key !== radarKey) {
      radarKey = key;
      radar = frames.map(
        (f) =>
          new ImageryLayer(
            new UrlTemplateImageryProvider({
              url: f.url,
              maximumLevel: RADAR_MAX_ZOOM[p.radarSource],
              tileWidth: 256,
              tileHeight: 256,
              credit: RADAR_CREDIT[p.radarSource] ? new Credit(RADAR_CREDIT[p.radarSource], false) : undefined,
            }),
            { alpha: 0 },
          ),
      );
      // A missing tile is normal (no rain there yet): keep Cesium quiet about it.
      for (const l of radar) l.imageryProvider.errorEvent.addEventListener(() => {});
      scene.setOverlayImagery(radar);
    }
    radar.forEach((l, i) => (l.alpha = i === at ? p.radarOpacity : 0));
    cesium.requestRender();
  };

  // ------------------------------------------------------------ wind
  type P = { lat: number; lon: number; age: number; trail: Cartesian3[]; line: Polyline; ground: number };
  let parts: P[] = [];
  let bbox: [number, number, number, number] | null = null;
  let raf = 0;
  let last = 0;
  let fetchTimer = 0;
  let ground = 0;

  const hourOf = (g: WindGrid) => hourIndex(g.times, Date.now() / 1000 + useWeatherPrefs.getState().windHour * 3600);

  const viewBox = (): [number, number, number, number] | null => {
    const cam = cesium.camera;
    const rect = cam.computeViewRectangle();
    if (!rect) return null;
    const b: [number, number, number, number] = [CMath.toDegrees(rect.south), CMath.toDegrees(rect.west), CMath.toDegrees(rect.north), CMath.toDegrees(rect.east)];
    // A tilted view sees to the horizon: no further than the 2D map would at this height.
    if (Rectangle.computeWidth(rect) > 0.35 || Rectangle.computeHeight(rect) > 0.35) {
      const c = cam.positionCartographic;
      const lat = CMath.toDegrees(c.latitude);
      const lon = CMath.toDegrees(c.longitude);
      const span = Math.max(15_000, c.height * 5);
      const sw = destination(lat, lon, span, 225);
      const ne = destination(lat, lon, span, 45);
      return [sw[0], sw[1], ne[0], ne[1]];
    }
    return b;
  };

  const agl = () => LEVEL_HEIGHT[windLevel()];

  const spawn = (p: P) => {
    if (!bbox) return;
    p.lat = bbox[0] + Math.random() * (bbox[2] - bbox[0]);
    p.lon = bbox[1] + Math.random() * (bbox[3] - bbox[1]);
    p.age = Math.floor(Math.random() * MAX_AGE);
    const g = scene.groundAmsl(p.lat, p.lon);
    p.ground = g ?? ground;
    p.trail = [];
  };

  const clearParticles = () => {
    lines.removeAll();
    parts = [];
  };

  const resetParticles = () => {
    clearParticles();
    const n = Math.round(DENSITY[useWeatherPrefs.getState().windDensity].particles / 4);
    for (let i = 0; i < n; i++) {
      const p = { lat: 0, lon: 0, age: 0, trail: [], ground: 0, line: lines.add({ positions: [], width: 2 }) } as P;
      spawn(p);
      parts.push(p);
    }
  };

  const step = (now: number) => {
    raf = 0;
    const pr = useWeatherPrefs.getState();
    const g = useWind.getState().grid;
    if (!pr.wind || pr.windStyle !== "particles" || !g || !bbox || document.hidden) return;
    if (last && now - last < 33) {
      raf = requestAnimationFrame(step);
      return;
    }
    const dt = last ? Math.min(0.1, (now - last) / 1000) : 1 / 30;
    last = now;
    const hi = hourOf(g);
    const h = agl();
    // Seen from high up the drift is faster, so it reads at every height.
    const scale = Math.max(4, cesium.camera.positionCartographic.height / 120);
    for (const p of parts) {
      const s = p.age++ > MAX_AGE ? null : sampleWind(g, p.lat, p.lon, hi);
      if (!s) {
        spawn(p);
        p.line.positions = [];
        continue;
      }
      const sp = Math.hypot(s[0], s[1]);
      p.lat += (s[1] * dt * scale) / 111_320;
      p.lon += (s[0] * dt * scale) / (111_320 * Math.max(0.1, Math.cos((p.lat * Math.PI) / 180)));
      // Metre levels ride above the ground; a pressure level is a height above sea level (never under the ground).
      p.trail.push(scene.at(p.lat, p.lon, g.msl != null ? Math.max(g.msl, p.ground + 10) : p.ground + h));
      if (p.trail.length > TRAIL) p.trail.shift();
      if (p.trail.length >= 2) {
        p.line.positions = p.trail;
        p.line.material = mat(windColor(Math.round(sp)));
      }
    }
    cesium.requestRender();
    raf = requestAnimationFrame(step);
  };

  const drawArrows = () => {
    const pr = useWeatherPrefs.getState();
    const g = useWind.getState().grid;
    const items: Item[] = [];
    if (pr.wind && pr.windStyle === "arrows" && g && bbox) {
      const hi = hourOf(g);
      const n = DENSITY[pr.windDensity].grid + 2;
      const heading = cesium.camera.heading;
      for (let r = 0; r < n; r++) {
        for (let c = 0; c < n; c++) {
          const lat = bbox[0] + ((r + 0.5) / n) * (bbox[2] - bbox[0]);
          const lon = bbox[1] + ((c + 0.5) / n) * (bbox[3] - bbox[1]);
          const s = sampleWind(g, lat, lon, hi);
          if (!s) continue;
          const { speed, from } = fromUv(s[0], s[1]);
          const to = ((from + 180) * Math.PI) / 180;
          items.push({
            k: `wx-a-${r}-${c}`,
            icon: ARROW(windColor(Math.round(speed))),
            at: [lat, lon],
            size: 22 + Math.min(14, Math.round(speed)),
            // Billboards turn with the screen: undo the camera's heading.
            rotation: Math.round((heading - to) * 50) / 50,
            label: pr.windLegend ? fmtWindSpeed(speed) : undefined,
          });
        }
      }
    }
    if (draw.set(items)) cesium.requestRender();
  };

  const redraw = () => {
    cancelAnimationFrame(raf);
    raf = 0;
    const pr = useWeatherPrefs.getState();
    bbox = pr.wind ? viewBox() : null;
    if (!pr.wind || pr.windStyle !== "particles") clearParticles();
    drawArrows();
    if (pr.wind && pr.windStyle === "particles" && useWind.getState().grid) {
      const c = cesium.camera.positionCartographic;
      ground = scene.groundAmsl(CMath.toDegrees(c.latitude), CMath.toDegrees(c.longitude)) ?? ground;
      resetParticles();
      last = 0;
      raf = requestAnimationFrame(step);
    }
    cesium.requestRender();
  };

  const fetchWind = () => {
    const pr = useWeatherPrefs.getState();
    const b = viewBox();
    if (!pr.wind || !b) return;
    void loadWind(b, DENSITY[pr.windDensity].grid);
  };

  const onMove = () => {
    redraw();
    clearTimeout(fetchTimer);
    fetchTimer = window.setTimeout(fetchWind, 300);
  };
  const offMove = cesium.camera.moveEnd.addEventListener(onMove);
  const onVisible = () => !document.hidden && redraw();
  document.addEventListener("visibilitychange", onVisible);

  let lastLevel = windLevel();
  const levelTimer = window.setInterval(() => {
    const l = windLevel();
    if (l !== lastLevel && useWeatherPrefs.getState().wind) {
      lastLevel = l;
      fetchWind();
      redraw();
    }
  }, 5000);

  const refreshTimer = window.setInterval(fetchWind, REFRESH_MS);

  // Credits for data on the globe that isn't imagery (the Leaflet credits are hidden in 3D).
  const credits = scene.widget.creditDisplay;
  const meteoCredit = new Credit('<a href="https://open-meteo.com/">Open-Meteo</a>', false);
  const ognCredit = new Credit('<a href="https://www.glidernet.org/">OGN</a> (ODbL)', false);
  let shown: Credit[] = [];
  const syncCredits = () => {
    const want = [useWeatherPrefs.getState().wind && meteoCredit, useApp.getState().settings.ognOn && ognCredit].filter((c): c is Credit => !!c);
    for (const c of shown) if (!want.includes(c)) credits.removeStaticCredit(c);
    for (const c of want) if (!shown.includes(c)) credits.addStaticCredit(c);
    shown = want;
    cesium.requestRender();
  };

  const unsub = [
    useApp.subscribe((s, prev) => s.settings.ognOn !== prev.settings.ognOn && syncCredits()),
    useWeatherPrefs.subscribe((p, prev) => {
      if (p.radar !== prev.radar || p.radarOpacity !== prev.radarOpacity || p.radarSource !== prev.radarSource || p.radarUrl !== prev.radarUrl) syncRadar();
      if (p.wind !== prev.wind) syncCredits();
      if (p.wind !== prev.wind || p.windLevel !== prev.windLevel || p.windDensity !== prev.windDensity) {
        lastLevel = windLevel(p);
        fetchWind();
      }
      if (p.wind !== prev.wind || p.windStyle !== prev.windStyle || p.windDensity !== prev.windDensity || p.windHour !== prev.windHour || p.windLegend !== prev.windLegend || p.windLevel !== prev.windLevel) redraw();
    }),
    useRadar.subscribe((s, prev) => (s.at !== prev.at || s.frames !== prev.frames) && syncRadar()),
    useWind.subscribe((s, prev) => s.grid !== prev.grid && redraw()),
  ];
  syncRadar();
  syncCredits();
  fetchWind();
  redraw();

  return {
    remove: () => {
      cancelAnimationFrame(raf);
      clearTimeout(fetchTimer);
      clearInterval(levelTimer);
      clearInterval(refreshTimer);
      offMove();
      document.removeEventListener("visibilitychange", onVisible);
      unsub.forEach((u) => u());
      releaseFeed?.();
      if (!scene.widget.isDestroyed()) {
        scene.setOverlayImagery([]);
        for (const c of shown) credits.removeStaticCredit(c);
        draw.remove();
        cesium.primitives.remove(lines);
      }
    },
  };
}
