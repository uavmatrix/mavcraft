// What the 2D Plan map draws and edits, in 3D: the survey area with its
// flight preview and draggable corners (drag a midpoint to add one,
// right-click a corner to remove it), the landing pattern with its touchdown
// and loiter handles, the package delivery point (drag it; a click on the
// ground moves it too, lib/planClick.ts), "Send to fleet" routes, mission loiter circles, and the
// fence corners and rally points while that list is open. Same stores and
// rules as the 2D layers. New shapes start in the middle of the 3D view.
import i18n from "../../i18n";
import { onFenceHome, placedZones, planViewFn, setPlanView, updateRally, updateZone, useGeo } from "../../lib/geofence";
import { landingGeometry, withLoiterAt } from "../../lib/landing";
import { landingInsertion, useLanding } from "../../lib/landingState";
import { deliveryInsertion, useDelivery } from "../../lib/deliveryState";
import { destination } from "../../lib/mapTools";
import type { LatLon } from "../../lib/survey";
import { currentLines, minPoints, ringPts, ringsOf, useSurvey, useSurveyPrefs, withRing } from "../../lib/surveyState";
import { drawPreview, useDraw } from "../../lib/mapDraw";
import { useFleetMission, useSyncPrefs } from "../../lib/fleetMission";
import { fmtDist } from "../../lib/fleetPlan";
import { drawnTrack, isRoutePoint } from "../../lib/missionSync";
import { vehicleColor, vehicleName } from "../../lib/fleet";
import { useApp } from "../../lib/store";
import { fmtNum, unitOf } from "../../lib/units";
import { Draw3D, type Item } from "./extras3d";
import type { GroundPick, Scene3D } from "./scene";

type LL = [number, number];
const AREA = "#f97316";
const PATH = "#22d3ee";
const HOLE = "#ef4444";
const OTHER = "#64748b";
const svgUrl = (svg: string) => `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
const HANDLE = (color: string, fill: string, size = 14) =>
  svgUrl(`<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 14 14"><rect x="1.5" y="1.5" width="11" height="11" rx="2" fill="${fill}" stroke="${color}" stroke-width="2"/></svg>`);
const DOT = (color: string) => svgUrl(`<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 12 12"><circle cx="6" cy="6" r="4.2" fill="${color}" stroke="#111" stroke-width="1.6"/></svg>`);
const PLACED = (color: string) => svgUrl(`<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 14 14"><circle cx="7" cy="7" r="5" fill="#fff" stroke="${color}" stroke-width="2.6"/></svg>`);
const RALLY = (n: number, sel: boolean) =>
  svgUrl(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="24" height="24"><rect x="2" y="2" width="20" height="20" rx="5" fill="#facc15" stroke="${sel ? "#fff" : "#0a0a0a"}" stroke-width="${sel ? 2.5 : 1.5}"/><text x="12" y="16" text-anchor="middle" font-family="Inter, sans-serif" font-size="10" font-weight="800" fill="#0a0a0a">R${n}</text></svg>`,
  );

const ll = (p: LatLon): LL => [p.lat, p.lon];
const mid = (a: LatLon, b: LatLon): LatLon => ({ lat: (a.lat + b.lat) / 2, lon: (a.lon + b.lon) / 2 });
const circle = (c: LatLon, r: number): LL[] => Array.from({ length: 49 }, (_, i) => destination(c.lat, c.lon, Math.max(1, r), (i * 360) / 48));
const distM = (a: LatLon, b: LatLon) => {
  const k = Math.cos((a.lat * Math.PI) / 180);
  return Math.hypot((b.lat - a.lat) * 111_320, (b.lon - a.lon) * 111_320 * k);
};

export function plan3d(scene: Scene3D) {
  const draw = new Draw3D(scene);
  const render = () => scene.widget.scene.requestRender();
  /** A midpoint being dragged: the index of the point it inserted. */
  let midAt: number | null = null;
  /** A survey's handle is being dragged: its lines follow the mouse, what takes longer to lay out waits. */
  let dragging = false;
  /** While drawing: the mouse has stopped, so the area's fill can be laid out. */
  let resting = true;

  const items = (): Item[] => {
    const out: Item[] = [];
    const app = useApp.getState();
    // Mission loiter circles: drawn at their height by the scene itself (redrawMission), on every 3D map.
    // Survey.
    const sh = useSurvey.getState().shape;
    if (sh) {
      if (sh.kind === "structure") {
        out.push({ k: "sv-area", line: circle(sh.center, sh.radius), color: AREA, width: 2, moving: dragging });
        if (!dragging) out.push({ k: "sv-fill", poly: circle(sh.center, sh.radius).slice(0, -1), color: AREA, alpha: 0.15 });
        out.push({ k: "sv-h-center", icon: HANDLE(AREA, "#fff"), at: ll(sh.center), size: 14, handle: "sv-center" });
        out.push({ k: "sv-h-radius", icon: HANDLE(AREA, "#fff"), at: destination(sh.center.lat, sh.center.lon, Math.max(1, sh.radius), 90), size: 14, handle: "sv-radius" });
      } else {
        // Every area and no-fly zone, each with its corners and midpoints (ring ref + 1000 in the handle key).
        for (const ring of ringsOf(sh)) {
          const r = ring.ref + 1000;
          const color = ring.hole ? HOLE : AREA;
          const closed = !(ring.ref === 0 && sh.kind === "corridor");
          const pts = ring.pts.map(ll);
          if (pts.length > 1) out.push({ k: `sv-area-${r}`, line: closed ? [...pts, pts[0]] : pts, color, width: 2, dash: closed && !ring.hole ? undefined : 10, moving: dragging });
          if (closed && pts.length > 2 && !dragging) out.push({ k: `sv-fill-${r}`, poly: pts, color, alpha: ring.hole ? 0.18 : 0.08 });
          ring.pts.forEach((p, i) => out.push({ k: `sv-v-${i}-${r}`, icon: HANDLE(color, "#fff"), at: ll(p), size: 14, handle: `sv-v-${i}-${r}` }));
          const n = closed ? ring.pts.length : ring.pts.length - 1;
          for (let i = 0; i < n; i++) out.push({ k: `sv-m-${i}-${r}`, icon: HANDLE(color, "rgba(255,255,255,.55)", 10), at: ll(mid(ring.pts[i], ring.pts[(i + 1) % ring.pts.length])), size: 10, handle: `sv-m-${i}-${r}` });
        }
      }
      const cur = currentLines();
      if (cur) {
        const { lines } = cur;
        lines.paths.forEach((p, i) => {
          if (p.pts.length > 1) out.push({ k: `sv-path-${i}`, line: p.pts.map(ll), color: p.current ? PATH : OTHER, width: p.current ? 1.6 : 1.3, alpha: p.current ? 0.95 : 0.8, moving: dragging });
        });
        if (lines.approach.length > 1) out.push({ k: "sv-approach", line: lines.approach.map(ll), color: PATH, width: 1.2, dash: 8, alpha: 0.6, moving: dragging });
        if (lines.back.length > 1) out.push({ k: "sv-back", line: lines.back.map(ll), color: PATH, width: 1.2, dash: 8, alpha: 0.6, moving: dragging });
        for (const f of lines.starts) out.push({ k: `sv-f-${f.n}`, icon: DOT(f.current ? PATH : OTHER), at: ll(f.at), size: 14, handle: `sv-f-${f.n}`, label: i18n.t("survey.map.flightStart", { n: f.n }) });
      }
    }
    // What is being drawn: the points so far, and the line or area out to the mouse.
    const dr = useDraw.getState();
    if (dr.job) {
      const { color, shape } = dr.job;
      const { line, closed, circle: ring } = drawPreview(dr);
      if (line.length > 1) out.push({ k: "dr-line", line: (closed ? [...line, line[0]] : line).map(ll), color, width: 2.5, moving: true });
      if (closed && resting) out.push({ k: "dr-fill", poly: line.map(ll), color, alpha: 0.14 });
      if (ring) {
        out.push({ k: "dr-ring", line: circle(ring.c, ring.r), color, width: 2.5, moving: true });
        if (resting) out.push({ k: "dr-disc", poly: circle(ring.c, ring.r).slice(0, -1), color, alpha: 0.14 });
      }
      dr.pts.forEach((p, i) => {
        // The first corner closes an area: it grows once it can.
        const ends = shape === "area" && i === 0 && dr.pts.length >= 3;
        out.push({ k: `dr-p-${i}`, icon: PLACED(color), at: ll(p), size: ends ? 20 : 13 });
      });
    }
    // Landing pattern.
    const lp = useLanding.getState().pattern;
    if (lp) {
      const g = landingGeometry(lp);
      if (lp.loiter) out.push({ k: "ld-circle", line: circle(g.loiter, lp.radius), color: AREA, width: 2, dash: 10 });
      if (lp.kind === "vtol") out.push({ k: "ld-pad", line: circle(lp.land, 8), color: PATH, width: 2 });
      out.push({ k: "ld-final", line: [ll(g.exit), ll(lp.land)], color: PATH, width: 3, alpha: 0.95 });
      if (lp.kind === "fixedwing") out.push({ k: "ld-rollout", line: [ll(lp.land), ll(g.rollout)], color: PATH, width: 2, dash: 6, alpha: 0.5 });
      const at = landingInsertion(app.mission, useLanding.getState().block).at;
      let from: LatLon | null = null;
      for (let i = Math.min(at, app.mission.length) - 1; i >= 0; i--) {
        const it = app.mission[i];
        if (isRoutePoint(it) || (i === 0 && it.x !== 0)) {
          from = { lat: it.x, lon: it.y };
          break;
        }
      }
      if (from) out.push({ k: "ld-approach", line: [ll(from), ll(lp.loiter ? g.loiter : g.exit)], color: PATH, width: 1.2, dash: 8, alpha: 0.6 });
      const dist = `${fmtNum("dist", lp.final, 0)} ${unitOf("dist")}`;
      const slope = lp.kind === "fixedwing" ? `${g.slope.toFixed(1)}° · ${dist}` : `${i18n.t("landing.map.vtol")} · ${dist}`;
      out.push({ k: "ld-slope", icon: "", at: ll(mid(g.exit, lp.land)), size: 0, label: slope, offset: [8, 0] });
      out.push({ k: "ld-h-land", icon: DOT(PATH), at: ll(lp.land), size: 16, handle: "ld-land", label: i18n.t("landing.map.touchdown") });
      out.push({ k: "ld-h-loiter", icon: DOT(AREA), at: ll(g.loiter), size: 16, handle: "ld-loiter", label: `${lp.loiter ? "⟳ " : ""}${fmtNum("alt", lp.approachAlt, 0)} ${unitOf("alt")}` });
    }
    // Package delivery: the drop point (draggable), a ring, and the line from where the vehicle comes from.
    const dl = useDelivery.getState().delivery;
    if (dl) {
      const at = deliveryInsertion(app.mission, useDelivery.getState().block).at;
      let from: LatLon | null = null;
      for (let i = Math.min(at, app.mission.length) - 1; i >= 0; i--) {
        const it = app.mission[i];
        if (isRoutePoint(it) || (i === 0 && it.x !== 0)) {
          from = { lat: it.x, lon: it.y };
          break;
        }
      }
      if (from) out.push({ k: "dl-approach", line: [ll(from), ll(dl.at)], color: PATH, width: 1.2, dash: 8, alpha: 0.6 });
      out.push({ k: "dl-ring", line: circle(dl.at, 6), color: AREA, width: 2, dash: 6 });
      const alt = `${fmtNum("alt", dl.dropAlt, 0)} ${unitOf("alt")}`;
      const text = dl.method === "place" ? i18n.t("delivery.map.place") : `${i18n.t(`delivery.method.${dl.method}`)} · ${alt}`;
      out.push({ k: "dl-h-point", icon: HANDLE(AREA, "#fff", 16), at: ll(dl.at), size: 16, handle: "dl-point", label: text });
    }
    // Send to fleet: each vehicle's route, where it starts, and where two come too close.
    const fm = useFleetMission.getState();
    if (fm.open && fm.plan) {
      for (const r of fm.plan.rows) {
        const color = vehicleColor(r.sysid);
        for (const [i, l] of drawnTrack(r.track).entries()) out.push({ k: `fm-${r.sysid}-${i}`, line: l.map(ll), color, width: 2.5, dash: 12 });
        r.items.slice(1).forEach((it, j) => {
          if (isRoutePoint(it)) out.push({ k: `fm-p-${r.sysid}-${j}`, icon: DOT(color), at: [it.x, it.y], size: 7 });
        });
        if (r.track[0]) out.push({ k: `fm-s-${r.sysid}`, icon: DOT(color), at: ll(r.track[0]), size: 12, label: vehicleName(r.sysid) });
      }
      const c = fm.plan.closest[0];
      if (c && fm.plan.tooClose) {
        const at = { lat: c.lat, lon: c.lon };
        out.push({ k: "fm-close", line: circle(at, Math.max(useSyncPrefs.getState().minSep, 8)), color: "#ef4444", width: 2 });
        out.push({ k: "fm-close-l", icon: "", at: ll(at), size: 0, label: i18n.t("fleetMission.mapTooClose", { dist: fmtDist(c.dist), a: vehicleName(c.a), b: vehicleName(c.b) }), offset: [0, -14] });
      }
    }
    // Fence corners and rally points while their list is open.
    const geo = useGeo.getState();
    if (geo.layer === "fence" && geo.sel?.kind === "zone") {
      const i = geo.sel.i;
      const z = placedZones()[i];
      const color = z?.inclusion ? "#22c55e" : "#ef4444";
      if (z?.kind === "polygon") {
        z.points.forEach((p, j) => out.push({ k: `gf-v-${j}`, icon: HANDLE(color, "#fff"), at: ll(p), size: 14, handle: `gf-v-${j}` }));
        z.points.forEach((p, j) => out.push({ k: `gf-m-${j}`, icon: HANDLE(color, "rgba(255,255,255,.55)", 10), at: ll(mid(p, z.points[(j + 1) % z.points.length])), size: 10, handle: `gf-m-${j}` }));
      } else if (z?.kind === "circle" && z.points[0]) {
        // A circle around home goes where home goes.
        if (!z.home) out.push({ k: "gf-c", icon: HANDLE(color, "#fff"), at: ll(z.points[0]), size: 14, handle: "gf-center" });
        out.push({ k: "gf-r", icon: HANDLE(color, "#fff"), at: destination(z.points[0].lat, z.points[0].lon, Math.max(1, z.radius), 90), size: 14, handle: "gf-radius" });
      }
    }
    if (geo.layer === "rally")
      geo.rally.forEach((r, j) => out.push({ k: `rl-${j}`, icon: RALLY(j + 1, geo.sel?.kind === "rally" && geo.sel.i === j), at: ll(r), size: 22, handle: `rl-${j}` }));
    return out;
  };

  let raf = 0;
  let rest = 0;
  const drawn = () => {
    resting = false;
    clearTimeout(rest);
    rest = window.setTimeout(() => {
      resting = true;
      schedule();
    }, 150);
    schedule();
  };
  const schedule = () => {
    if (!raf)
      raf = requestAnimationFrame(() => {
        raf = 0;
        if (draw.set(items())) render();
      });
  };

  // Drags, clicks and right-clicks on the handles.
  const onHandle = (key: string, ev: "start" | "move" | "end" | "click" | "menu", at: GroundPick | null) => {
    const p = at ? { lat: at.lat, lon: at.lon } : null;
    const [kind, what, n] = key.split("-");
    const i = Number(n);
    if (kind === "sv") {
      if (ev === "move" || ev === "end") {
        if (dragging !== (ev === "move")) schedule();
        dragging = ev === "move";
      }
      const s = useSurvey.getState();
      const sh = s.shape;
      if (!sh) return;
      if (what === "f") {
        if (ev === "click" || ev === "start") s.set({ sortie: i - 1 });
        return;
      }
      const ref = Number(key.split("-")[3] ?? 1000) - 1000;
      const pts = ringPts(sh, ref);
      const put = (next: typeof pts) => s.set({ shape: withRing(sh, ref, next) });
      if (what === "center" && p) s.set({ shape: { ...sh, center: p } });
      else if (what === "radius" && p) s.set({ shape: { ...sh, radius: Math.max(1, Math.round(distM(sh.center, p))) } });
      else if (what === "v") {
        if (ev === "move" && p) put(pts.map((q, j) => (j === i ? p : q)));
        // Right-click removes a point while enough remain.
        if (ev === "menu" && pts.length > minPoints(sh, ref)) put(pts.filter((_, j) => j !== i));
      } else if (what === "m") {
        const a = pts[i];
        const b = pts[(i + 1) % pts.length];
        if (ev === "start") midAt = null;
        if (ev === "click" && a && b) put([...pts.slice(0, i + 1), mid(a, b), ...pts.slice(i + 1)]);
        if (ev === "move" && p) {
          // The first move inserts the point; later moves move it.
          if (midAt === null) {
            midAt = i + 1;
            put([...pts.slice(0, i + 1), p, ...pts.slice(i + 1)]);
          } else put(pts.map((q, j) => (j === midAt ? p : q)));
        }
        if (ev === "end") midAt = null;
      }
      return;
    }
    if (kind === "ld") {
      const l = useLanding.getState();
      if (!l.pattern || ev !== "move" || !p) return;
      l.set({ pattern: what === "land" ? { ...l.pattern, land: p } : withLoiterAt(l.pattern, p) });
      return;
    }
    if (kind === "dl") {
      const d = useDelivery.getState().delivery;
      if (d && ev === "move" && p) useDelivery.getState().set({ delivery: { ...d, at: p } });
      return;
    }
    if (kind === "gz") {
      if (ev === "click") useGeo.getState().set({ sel: { kind: "zone", i: Number(what) } });
      return;
    }
    if (kind === "gf") {
      const g = useGeo.getState();
      if (g.sel?.kind !== "zone") return;
      const zi = g.sel.i;
      const z = placedZones()[zi];
      if (!z) return;
      if (what === "center" && ev === "move" && p) updateZone(zi, { ...z, points: [p] });
      else if (what === "radius" && ev === "move" && p && z.points[0]) updateZone(zi, { ...z, radius: Math.max(1, Math.round(distM(z.points[0], p))) });
      else if (what === "v") {
        if (ev === "move" && p) updateZone(zi, { ...z, points: z.points.map((q, j) => (j === i ? p : q)) });
        if (ev === "menu") {
          if (z.points.length > 3) updateZone(zi, { ...z, points: z.points.filter((_, j) => j !== i) });
          else useApp.getState().toast("warn", i18n.t("geofence.minPoints"));
        }
      } else if (what === "m") {
        if (ev === "start") midAt = null;
        if (ev === "move" && p) {
          if (midAt === null) {
            midAt = i + 1;
            updateZone(zi, { ...z, points: [...z.points.slice(0, i + 1), p, ...z.points.slice(i + 1)] });
          } else updateZone(zi, { ...z, points: z.points.map((q, j) => (j === midAt ? p : q)) });
        }
        if (ev === "end") midAt = null;
      }
      return;
    }
    if (kind === "rl") {
      const idx = Number(what);
      const r = useGeo.getState().rally[idx];
      if (!r) return;
      if (ev === "click" || ev === "start") useGeo.getState().set({ sel: { kind: "rally", i: idx } });
      if (ev === "move" && p) updateRally(idx, { ...r, lat: p.lat, lon: p.lon });
      if (ev === "menu") updateRally(idx, null);
    }
  };
  const offHandle = scene.onHandle(onHandle);

  // New surveys and fence zones start in the middle of the 3D view, sized to it.
  const prevSurveyView = useSurvey.getState().view;
  const prevPlanView = planViewFn();
  const viewSize = () => {
    const h = scene.widget.scene.camera.positionCartographic.height;
    return Math.max(60, Math.min(4000, h * 0.8));
  };
  useSurvey.getState().set({
    view: () => {
      const c = scene.viewCentre();
      return c ? { center: c, size: viewSize() } : (prevSurveyView?.() ?? { center: { lat: 0, lon: 0 }, size: 200 });
    },
  });
  setPlanView(() => {
    const c = scene.viewCentre();
    return c ? { center: c, span: viewSize() / 4 } : prevPlanView();
  });

  const unsubs = [
    useSurvey.subscribe((s, p) => (s.shape !== p.shape || s.block !== p.block || s.sortie !== p.sortie) && schedule()),
    useSurveyPrefs.subscribe(schedule),
    useDraw.subscribe(drawn),
    useLanding.subscribe((s, p) => (s.pattern !== p.pattern || s.block !== p.block) && schedule()),
    useDelivery.subscribe((s, p) => (s.delivery !== p.delivery || s.block !== p.block) && schedule()),
    useFleetMission.subscribe((s, p) => (s.plan !== p.plan || s.open !== p.open) && schedule()),
    useGeo.subscribe((s, p) => (s.zones !== p.zones || s.rally !== p.rally || s.sel !== p.sel || s.layer !== p.layer) && schedule()),
    onFenceHome(schedule),
    useApp.subscribe((s, p) => s.mission !== p.mission && schedule()),
  ];
  schedule();

  return {
    remove: () => {
      cancelAnimationFrame(raf);
      clearTimeout(rest);
      unsubs.forEach((u) => u());
      offHandle();
      draw.remove();
      // Back to the 2D map's own view for new shapes.
      useSurvey.getState().set({ view: prevSurveyView });
      setPlanView(prevPlanView);
    },
  };
}
