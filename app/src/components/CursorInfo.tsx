// The Plan map's cursor info box, like Mission Planner's: total mission
// distance, distance and azimuth from the last waypoint, distance from home,
// the cursor's position, and the ground under it. It is painted straight into
// the DOM once per animation frame, so moving the mouse never renders React or
// the map; the ground height is looked up after the cursor rests for a moment.
import type L from "leaflet";
import { useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { ResetSection } from "./ResetSection";
import { COORD_FORMATS, fmtCoord } from "../lib/coords";
import { groundElevation } from "../lib/offline";
import { bearingDeg, distanceM, fmtDistance } from "../lib/geo";
import { vehicleHomeKey, withVehicleHome } from "../lib/homeItem";
import { isRoutePoint, pathLength } from "../lib/mission";
import { live, useApp, type Settings } from "../lib/store";
import { view3d } from "../lib/map3d";
import { fmtUnit, useUnits } from "../lib/units";
import { Row } from "./ParamControls";
import { Fold } from "./Fold";
import { isolate } from "../lib/bidi";

type Pos = Settings["cursorInfoPos"];
const FIELDS = ["total", "prev", "home", "pos", "ground", "rel"] as const;
type Field = (typeof FIELDS)[number];

const CORNER: Record<Exclude<Pos, "follow">, string> = {
  tl: "start-2.5 top-2.5",
  tr: "end-2.5 top-2.5",
  bl: "start-2.5 bottom-[58px]",
  br: "end-[52px] bottom-[28px]",
};

/** Home for distances: the mission's home row, else the vehicle's home. */
function homeOf(): { lat: number; lon: number } | null {
  const h = useApp.getState().mission[0];
  if (h && (h.x !== 0 || h.y !== 0)) return { lat: h.x, lon: h.y };
  const t = live.t;
  return t?.has_home ? { lat: t.home_lat, lon: t.home_lon } : null;
}

/** The last item with a position (MP's "previous waypoint"), else home. */
function lastPoint(): { lat: number; lon: number } | null {
  const m = useApp.getState().mission;
  for (let i = m.length - 1; i > 0; i--) if (isRoutePoint(m[i]) && (m[i].x !== 0 || m[i].y !== 0)) return { lat: m[i].x, lon: m[i].y };
  return homeOf();
}

const signed = (v: number) => `${v >= 0 ? "+" : "−"}${fmtUnit("alt", Math.abs(v), 0)}`;

export function CursorInfo({ mapRef }: { mapRef: React.RefObject<L.Map | null> }) {
  const { t } = useTranslation();
  const on = useApp((s) => s.settings.cursorInfo);
  const pos = useApp((s) => s.settings.cursorInfoPos);
  const fmt = useApp((s) => s.settings.coordFormat);
  // Distances and heights follow the units setting; a change repaints the box.
  const units = useUnits((u) => `${u.dist}/${u.alt}`);
  const box = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!on) return;
    const el = box.current!;
    const host = el.parentElement!;
    const v = {} as Record<Field, HTMLElement>;
    for (const f of FIELDS) v[f] = el.querySelector(`[data-v="${f}"]`)!;
    const follow = pos === "follow";
    // Coming from follow mode, drop the offset and visibility it left behind.
    el.style.transform = "";
    el.style.display = follow ? "none" : "";

    let pt: { x: number; y: number } | null = null;
    let raf = 0;
    let timer = 0;
    let seq = 0;
    let hooked: L.Map | null = null;
    let homeKey = "";
    // Only read again when the box changes size: asking after each write would lay the page out every frame.
    let size = { w: el.offsetWidth, h: el.offsetHeight };
    const sized = new ResizeObserver(() => (size = { w: el.offsetWidth, h: el.offsetHeight }));
    sized.observe(el);
    let measured: unknown = null;
    let measuredHome = "";
    let homeElev: Promise<number | null> = Promise.resolve(null);

    const schedule = () => {
      if (!raf) raf = requestAnimationFrame(paint);
    };

    const lookupGround = (lat: number, lon: number) => {
      clearTimeout(timer);
      const mine = ++seq;
      timer = window.setTimeout(async () => {
        const home = homeOf();
        const k = home ? `${home.lat.toFixed(6)},${home.lon.toFixed(6)}` : "";
        if (k !== homeKey) {
          homeKey = k;
          homeElev = home ? groundElevation(home.lat, home.lon) : Promise.resolve(null);
        }
        const [g, h] = await Promise.all([groundElevation(lat, lon), homeElev]);
        if (mine !== seq) return;
        v.ground.textContent = g === null ? "—" : fmtUnit("alt", g, 0);
        v.rel.textContent = g === null || h === null ? "—" : signed(g - h);
      }, 150);
    };

    function paint() {
      raf = 0;
      const map = mapRef.current;
      if (map && hooked !== map) {
        hooked = map;
        map.on("move", schedule);
      }
      const mission = useApp.getState().mission;
      const vHome = vehicleHomeKey();
      if (mission !== measured || vHome !== measuredHome) {
        measured = mission;
        measuredHome = vHome;
        v.total.textContent = fmtDistance(pathLength(withVehicleHome(mission)));
      }
      // In 3D the hidden 2D map knows nothing of the 3D camera: ask the 3D view.
      const hr = host.getBoundingClientRect();
      let at: { lat: number; lon: number } | null = null;
      if (pt && view3d.pick) at = view3d.pick(pt.x + hr.left, pt.y + hr.top);
      else if (pt && map) {
        // The map runs on under the edge rails, so its origin is not the host's.
        const mr = map.getContainer().getBoundingClientRect();
        const ll = map.containerPointToLatLng([pt.x + hr.left - mr.left, pt.y + hr.top - mr.top]);
        at = { lat: ll.lat, lon: ll.lng };
      }
      if (!pt || !at) {
        if (follow) el.style.display = "none";
        for (const f of ["prev", "home", "pos", "ground", "rel"] as const) v[f].textContent = "—";
        clearTimeout(timer);
        seq++;
        return;
      }
      const { lat, lon } = at;
      const prev = lastPoint();
      if (prev) {
        const d = distanceM(prev.lat, prev.lon, lat, lon);
        v.prev.textContent = isolate(`${fmtDistance(d)} · AZ ${bearingDeg(prev.lat, prev.lon, lat, lon).toFixed(0)}°`);
      } else v.prev.textContent = "—";
      const home = homeOf();
      v.home.textContent = home ? fmtDistance(distanceM(home.lat, home.lon, lat, lon)) : "—";
      v.pos.textContent = fmtCoord(lat, lon, fmt);
      lookupGround(lat, lon);
      if (follow) {
        el.style.display = "";
        if (!size.w) size = { w: el.offsetWidth, h: el.offsetHeight };
        const { w, h } = size;
        const x = pt.x + 18 + w > hr.width ? pt.x - 14 - w : pt.x + 18;
        const y = pt.y + 20 + h > hr.height ? pt.y - 12 - h : pt.y + 20;
        el.style.transform = `translate(${Math.max(0, x)}px, ${Math.max(0, y)}px)`;
      }
    }

    const onMove = (e: MouseEvent) => {
      const r = host.getBoundingClientRect();
      pt = { x: e.clientX - r.left, y: e.clientY - r.top };
      schedule();
    };
    const onLeave = () => {
      pt = null;
      schedule();
    };
    host.addEventListener("mousemove", onMove, { passive: true });
    host.addEventListener("mouseleave", onLeave);
    const unsub = useApp.subscribe((s, p) => {
      if (s.mission !== p.mission || (s.t !== p.t && vehicleHomeKey(s.t) !== vehicleHomeKey(p.t))) schedule();
    });
    view3d.moved.add(schedule);
    paint();
    return () => {
      view3d.moved.delete(schedule);
      cancelAnimationFrame(raf);
      clearTimeout(timer);
      sized.disconnect();
      host.removeEventListener("mousemove", onMove);
      host.removeEventListener("mouseleave", onLeave);
      hooked?.off("move", schedule);
      unsub();
    };
  }, [on, pos, fmt, units, mapRef]);

  if (!on) return null;
  const place = pos === "follow" ? "start-0 top-0" : CORNER[pos];
  const line = (f: Field, label: string) => (
    <>
      <span className="text-dim">{label}</span>
      <span data-v={f} className="num whitespace-nowrap">
        —
      </span>
    </>
  );
  return (
    <div
      ref={box}
      className={`absolute ${place} z-480 pointer-events-none select-none rounded-md border border-line bg-panel/95 px-2 py-1.5 text-[11px] leading-[15px] shadow-lg grid grid-cols-[auto_minmax(9.5rem,auto)] gap-x-2.5`}
      style={pos === "follow" ? { display: "none", willChange: "transform" } : undefined}
    >
      {line("total", t("cursorInfo.total"))}
      {line("prev", t("cursorInfo.prev"))}
      {line("home", t("cursorInfo.home"))}
      {line("pos", t("cursorInfo.pos"))}
      {line("ground", t("cursorInfo.ground"))}
      {line("rel", t("cursorInfo.rel"))}
    </div>
  );
}

/** The cursor info section of the Map drawer. */
export function CursorInfoSettings() {
  const { t } = useTranslation();
  const s = useApp((x) => x.settings);
  const set = useApp((x) => x.setSettings);
  const POS: Pos[] = ["follow", "tl", "tr", "bl", "br"];
  return (
    <Fold id="cursorInfo" title={t("cursorInfo.title")} summary={s.cursorInfo ? t(`cursorInfo.formats.${s.coordFormat}`) : t("common.off")}>
      <Row label={t("cursorInfo.show")} help={t("cursorInfo.help")}>
        <div className="seg">
          <button data-on={s.cursorInfo} onClick={() => set({ cursorInfo: true })}>
            {t("common.on")}
          </button>
          <button data-on={!s.cursorInfo} onClick={() => set({ cursorInfo: false })}>
            {t("common.off")}
          </button>
        </div>
      </Row>
      <Row label={t("cursorInfo.position")}>
        <div className="seg">
          {POS.map((p) => (
            <button key={p} data-on={s.cursorInfoPos === p} disabled={!s.cursorInfo} onClick={() => set({ cursorInfoPos: p })} title={t(`cursorInfo.positions.${p}`)}>
              {t(`cursorInfo.positionsShort.${p}`)}
            </button>
          ))}
        </div>
      </Row>
      <Row label={t("cursorInfo.format")}>
        <div className="seg">
          {COORD_FORMATS.map((f) => (
            <button key={f} data-on={s.coordFormat === f} onClick={() => set({ coordFormat: f })}>
              {t(`cursorInfo.formats.${f}`)}
            </button>
          ))}
        </div>
      </Row>
      <ResetSection app={["cursorInfo", "cursorInfoPos", "coordFormat"]} />
    </Fold>
  );
}
