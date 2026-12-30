// The Fly map's right-click menu: fly to, point the camera, take a picture,
// the gimbal, home and EKF origin, takeoff, jump to a mission item, points of
// interest, measuring, copying coordinates, camera footprints and the fence
// ring. Commands go to the selected vehicles (or the active one); anything that
// moves an armed vehicle opens the per-vehicle preview with its slide.
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { isMobile } from "../lib/platform";
import { openBrief } from "../lib/weatherData";
import { WeatherBriefCard } from "./WeatherBrief";
import { useTranslation } from "react-i18next";
import {
  CloudSun,
  FlaskConical,
  Camera,
  ClipboardCopy,
  Crosshair,
  Eye,
  Flag,
  Home,
  LocateFixed,
  ListOrdered,
  MapPin,
  MapPinned,
  Navigation,
  Orbit,
  PlaneTakeoff,
  Plus,
  RotateCcw,
  RotateCw,
  Ruler,
  ScanLine,
  ShieldAlert,
  Video,
  X,
} from "lucide-react";
import { useFleet, vehicleColor, vehicleName } from "../lib/fleet";
import { setSimHome } from "../lib/sitl";
import { commandDef } from "../lib/missionCommands";
import { isNavWithPosition } from "../lib/mission";
import { addWaypointHere } from "../lib/missionEdit";
import { WaypointMenu } from "./WaypointMenu";
import { PluginMenuItems } from "./PluginMenuItems";
import { Group, Item, Sep, SubItem } from "./menuRows";
import {
  addPoi,
  copyText,
  deletePoi,
  distBearing,
  fenceRadius,
  fmtDms,
  fmtLatLon,
  jumpToRow,
  loadPois,
  mapCommand,
  mapHomeCommand,
  mapRoiCommand,
  mapTargets,
  nearestPoi,
  parseLatLon,
  savePois,
  sendOrbit,
  clampRadius,
  useMapTools,
  type CoordsFor,
  type MapMenuAt,
} from "../lib/mapTools";
import type { FleetVehicle } from "../lib/core";
import { allDrive, canTakeOff, cantFlyTo, flies, fmtDist, MAX_ORBIT_RADIUS, MIN_ORBIT_RADIUS } from "../lib/fleetPlan";
import { holdsPlan, saysNoMission, usePlanOnVehicle } from "../lib/planOnVehicle";
import { live, useApp } from "../lib/store";
import { fmtNum, unitOf } from "../lib/units";
import { isolate } from "../lib/bidi";

const JUMP_TAG = 600;

type Sub = "poi" | "home" | "gimbal" | "jump" | "copy" | "camera" | null;

export function MapOverlays() {
  const menu = useMapTools((s) => s.menu);
  const coords = useMapTools((s) => s.coords);
  const poiAt = useMapTools((s) => s.poiAt);
  const orbitAt = useMapTools((s) => s.orbitAt);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      const s = useMapTools.getState();
      if (s.menu) s.set({ menu: null });
      else if (s.orbitAt) s.set({ orbitAt: null });
      else if (s.coords) s.set({ coords: null });
      else if (s.poiAt) s.set({ poiAt: null });
      else if (s.measureFrom) s.set({ measureFrom: null });
      else if (s.roiPick) s.set({ roiPick: false });
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  return (
    <>
      {menu && (menu.wp !== undefined ? <WaypointMenu key={`wp-${menu.x}-${menu.y}`} {...menu} wp={menu.wp} /> : <MapMenu key={`${menu.x}-${menu.y}`} {...menu} />)}
      {coords && <CoordsDialog key={coords.kind} kind={coords.kind} lat={coords.lat} lon={coords.lon} />}
      {poiAt && <PoiDialog lat={poiAt.lat} lon={poiAt.lon} />}
      <WeatherBriefCard />
      {orbitAt && <OrbitCard key={`${orbitAt.lat}-${orbitAt.lon}`} {...orbitAt} />}
    </>
  );
}

/**
 * Whether the vehicle can orbit a point at all (from the core): ArduCopter,
 * rovers, boats and subs can't. A PX4 VTOL can, though not while it changes
 * between hover and forward flight; its `orbit` is null until it is done.
 */
const canOrbit = (v: FleetVehicle) => !!(v.commands?.orbit || v.commands?.vtol_transition);

function MapMenu({ x, y, lat, lon, amsl, video }: MapMenuAt) {
  const { t } = useTranslation();
  const [sub, setSub] = useState<Sub>(null);
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ left: x, top: y });
  const set = useMapTools((s) => s.set);
  const footprintOn = useMapTools((s) => s.footprint);
  const fenceOn = useMapTools((s) => s.fence);
  const pois = useMapTools((s) => s.pois);
  const hfov = useMapTools((s) => s.hfov);
  const vfov = useMapTools((s) => s.vfov);
  const vehicles = useFleet((f) => f.vehicles);
  useFleet((f) => f.selection);
  const mission = useApp((s) => s.mission);
  const synced = usePlanOnVehicle((p) => p.synced);
  const params = useApp((s) => s.params);
  const defaultAlt = useApp((s) => s.settings.defaultWpAlt);
  const openDrawer = useApp((s) => s.openDrawer);
  const targets = mapTargets();
  const tv = vehicles.filter((v) => targets.includes(v.sysid));
  const none = tv.length === 0;
  const fence = fenceRadius(params);
  const near = nearestPoi(lat, lon, 200);
  const flying = tv.some((v) => v.airborne);
  const drive = allDrive(tv);
  // Why none of them can be sent to the point now.
  const cant = tv.length && tv.every(cantFlyTo) ? cantFlyTo(tv.find(flies) ?? tv[0]) : null;
  const goHint = !cant ? (drive ? undefined : t("mapMenu.flyHereHint")) : tv.some(flies) && cant !== "fleet.skip.noPosition" ? t("mapMenu.needsFlying") : t(cant);
  const tel = live.t;
  const from = tel?.has_position ? distBearing([tel.lat, tel.lon], [lat, lon]) : null;

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    setPos({ left: Math.min(x, window.innerWidth - r.width - 8), top: Math.max(8, Math.min(y, window.innerHeight - r.height - 8)) });
  }, [x, y, sub]);

  const close = () => set({ menu: null });
  const point = { lat, lon };
  const cmd = (fn: () => void) => () => {
    close();
    fn();
  };
  const toggle = (s: Sub) => setSub(sub === s ? null : s);
  const noVehicle = none ? t("mapMenu.noVehicle") : undefined;
  const orbitHow = tv.length === 1 ? (tv[0].commands?.orbit ?? null) : null;
  const orbitHint = noVehicle ?? (tv.length > 1 ? t("mapMenu.orbitOne") : !flying ? t("mapMenu.needsFlying") : orbitHow ? t("mapMenu.orbitHint") : undefined);

  // Mission items to jump to: everything after home, and JUMP_TAG items by tag.
  const jumpItems = mission.map((it, i) => ({ it, i })).filter(({ it, i }) => i > 0 && (isNavWithPosition(it) || it.command === JUMP_TAG));
  const sameOnVehicle = tv.length === 1 && holdsPlan(synced, tv[0].sysid, mission, saysNoMission(tv[0]));
  const jumpHint = noVehicle ?? (tv.length > 1 ? t("mapMenu.jumpOne") : !jumpItems.length ? t("mapMenu.noMission") : sameOnVehicle ? t("mapMenu.jumpHint") : t("wpMenu.writeFirst"));
  const itemName = (cmd: number) => {
    const def = commandDef(cmd);
    return def ? t(`plan.cmdName.${def.name}`, { defaultValue: def.name }) : `CMD ${cmd}`;
  };
  // ArduPilot sets its EKF origin once per boot; PX4 moves it.
  const originKept = tv.length > 0 && tv.every((v) => v.has_origin && v.firmware !== "px4");
  const originHint = originKept ? t("mapMenu.originKept") : tv.some((v) => v.has_origin) ? t("mapMenu.originMoves") : t("mapMenu.setOriginHint");
  const who = none ? t("mapMenu.noVehicle") : tv.length === 1 ? vehicleName(tv[0].sysid) : t("mapMenu.toSelected", { n: tv.length });

  return (
    <div className="fixed inset-0 z-2100" onMouseDown={close} onContextMenu={(e) => (e.preventDefault(), close())}>
      <div ref={ref} role="menu" className="absolute panel bg-panel py-1 w-[268px] shadow-2xl max-h-[92vh] overflow-y-auto" style={pos} onMouseDown={(e) => e.stopPropagation()} onContextMenu={(e) => e.preventDefault()}>
        <div className="px-3 pt-1 pb-1.5 border-b border-line/70 mb-1 leading-tight">
          {video && (
            <div className="mb-0.5" data-video-spot-menu>
              <div className="text-[10.5px] text-primary font-semibold flex items-center gap-1">
                <MapPinned size={11} className="shrink-0" />
                {t("video.locate.fromVideo")}
              </div>
              {video.spread !== null && <div className="text-[10.5px] text-dim num">{t("video.locate.spread", { v: fmtDist(video.spread) })}</div>}
            </div>
          )}
          <div className="text-[11.5px] num font-semibold">{fmtLatLon(lat, lon).replace(/(\.\d{6})\d/g, "$1")}</div>
          {amsl != null && Number.isFinite(amsl) && <div className="text-[10.5px] text-dim num">{t("mapMenu.groundAmsl", { v: `${fmtNum("alt", amsl, 0)} ${unitOf("alt")}` })}</div>}
          <div className="text-[10.5px] text-dim num truncate flex items-center gap-1.5">
            {tv.length === 1 && <span className="w-2 h-2 rounded-full shrink-0" style={{ background: vehicleColor(tv[0].sysid) }} />}
            <span className="truncate">
              {who}
              {from && ` · ${isolate(`${fmtDist(from.dist)} ${Math.round(from.brg)}°`)}`}
            </span>
          </div>
        </div>

        {/* Move the vehicle */}
        <Item icon={<Navigation size={13} />} label={t(drive ? "mapMenu.driveHere" : "mapMenu.flyHere")} hint={noVehicle ?? goHint} disabled={none} onClick={cmd(() => mapCommand("flyTo", { point, flyAlt: null }, true))} />
        {!drive && <Item icon={<Navigation size={13} />} label={t("mapMenu.flyHereAlt")} hint={noVehicle} disabled={none} onClick={cmd(() => mapCommand("flyTo", { point, flyAlt: Math.round(tv[0]?.alt_rel || defaultAlt) || defaultAlt }, true))} />}
        <Item icon={<Crosshair size={13} />} label={t(drive ? "mapMenu.driveCoords" : "mapMenu.flyCoords")} hint={noVehicle} disabled={none} onClick={cmd(() => set({ coords: { kind: "flyTo", lat, lon } }))} />
        {(none || tv.some(canOrbit)) && <Item icon={<Orbit size={13} />} label={t("mapMenu.orbit")} hint={orbitHint} disabled={!orbitHow} onClick={cmd(() => set({ orbitAt: { lat, lon, x, y } }))} />}
        {(none || tv.some(canTakeOff)) && <Item icon={<PlaneTakeoff size={13} />} label={t("mapMenu.takeoff")} hint={noVehicle ?? t("mapMenu.takeoffHint")} disabled={none} onClick={cmd(() => mapCommand("takeoff", {}, true))} />}
        <Sep />

        {/* Camera and gimbal */}
        <Item icon={<Eye size={13} />} label={t("mapMenu.pointHere")} hint={noVehicle ?? t("mapMenu.pointHereHint")} disabled={none} onClick={cmd(() => void mapRoiCommand(point))} />
        <Item icon={<Crosshair size={13} />} label={t("mapMenu.pointCoords")} hint={noVehicle} disabled={none} onClick={cmd(() => set({ coords: { kind: "roi", lat, lon } }))} />
        <Item icon={<Camera size={13} />} label={t("mapMenu.trigger")} hint={noVehicle} disabled={none} onClick={cmd(() => mapCommand("triggerCamera", {}))} />
        <Item icon={<Video size={13} />} label={t("mapMenu.gimbal")} chevron open={sub === "gimbal"} onClick={() => toggle("gimbal")} />
        {sub === "gimbal" && (
          <Group>
            <SubItem label={t("mapMenu.gimbalDown")} disabled={none} onClick={cmd(() => mapCommand("gimbal", { pitch: -90, yaw: 0 }))} />
            <SubItem label={t("mapMenu.gimbalForward")} disabled={none} onClick={cmd(() => mapCommand("gimbal", { pitch: 0, yaw: 0 }))} />
            <SubItem label={t("mapMenu.roiNone")} hint={t("mapMenu.roiNoneHint")} disabled={none} onClick={cmd(() => mapCommand("roiNone", {}))} />
            <SubItem
              label={t("mapMenu.showVideo")}
              onClick={cmd(() => {
                if (useApp.getState().drawer !== "video") openDrawer("video");
              })}
            />
          </Group>
        )}
        <Item icon={<ScanLine size={13} />} label={t("mapMenu.footprint")} hint={t("mapMenu.footprintHint")} on={footprintOn} chevron open={sub === "camera"} onClick={() => toggle("camera")} />
        {sub === "camera" && (
          <Group>
            <SubItem label={footprintOn ? t("mapMenu.footprintOff") : t("mapMenu.footprintOn")} onClick={() => set({ footprint: !footprintOn })} />
            <div className="flex items-center gap-1.5 px-1.5 py-1 text-[11.5px] text-muted">
              {t("mapMenu.fov")}
              <input type="number" className="input h-6 w-14 num text-end text-[12px]" value={hfov} min={1} max={179} onChange={(e) => Number(e.target.value) > 0 && set({ hfov: Number(e.target.value) })} />
              ×
              <input type="number" className="input h-6 w-14 num text-end text-[12px]" value={vfov} min={1} max={179} onChange={(e) => Number(e.target.value) > 0 && set({ vfov: Number(e.target.value) })} />°
            </div>
            <SubItem label={t("mapMenu.footprintClear")} disabled={useMapTools.getState().footprints.length === 0} onClick={() => set({ footprints: [] })} />
          </Group>
        )}
        <Sep />

        {/* Home and mission */}
        <Item icon={<Plus size={13} />} label={t("wpMenu.addHere")} hint={t("wpMenu.addHereHint")} onClick={cmd(() => void addWaypointHere(lat, lon))} />
        <Item icon={<Home size={13} />} label={t("mapMenu.setHome")} chevron open={sub === "home"} disabled={none} hint={noVehicle ?? t("mapMenu.setHomeSub")} onClick={() => toggle("home")} />
        {sub === "home" && (
          <Group>
            <SubItem label={t("mapMenu.setHomeHere")} hint={t("mapMenu.setHomeHint")} onClick={cmd(() => void mapHomeCommand("setHome", point))} />
            <SubItem label={t("mapMenu.setHomeVehicle")} hint={tv.some((v) => v.has_position) ? t("mapMenu.setHomeVehicleHint") : t("mapMenu.noPosition")} disabled={!tv.some((v) => v.has_position)} onClick={cmd(() => mapCommand("setHomeCurrent", {}))} />
          </Group>
        )}
        {/* Its own row, not under Set home: a different thing for a different need. */}
        <Item icon={<LocateFixed size={13} />} label={t("mapMenu.setOrigin")} hint={noVehicle ?? originHint} disabled={none} onClick={cmd(() => void mapHomeCommand("setOrigin", point))} />
        <Item icon={<ListOrdered size={13} />} label={t("mapMenu.jump")} hint={jumpHint} chevron open={sub === "jump" && sameOnVehicle} disabled={!jumpItems.length || !sameOnVehicle} onClick={() => toggle("jump")} />
        {sub === "jump" && sameOnVehicle && (
          <Group>
            {jumpItems.map(({ it, i }) =>
              it.command === JUMP_TAG ? (
                <SubItem key={i} label={t("mapMenu.jumpTag", { tag: it.param1, n: i })} onClick={cmd(() => mapCommand("jumpTag", { tag: it.param1 }))} />
              ) : (
                <SubItem key={i} label={`${i} · ${itemName(it.command)} · ${fmtNum("alt", it.z, 0)} ${unitOf("alt")}`} onClick={cmd(() => jumpToRow(i))} />
              ),
            )}
          </Group>
        )}
        <Sep />

        {/* Map tools */}
        <Item icon={<MapPin size={13} />} label={t("mapMenu.poi.title")} hint={pois.length ? t("mapMenu.poi.count", { count: pois.length }) : undefined} chevron open={sub === "poi"} onClick={() => toggle("poi")} />
        {sub === "poi" && (
          <Group>
            <SubItem label={t("mapMenu.poi.add")} onClick={cmd(() => set({ poiAt: { lat, lon } }))} />
            <SubItem label={near ? t("mapMenu.poi.delete", { name: near.name }) : t("mapMenu.poi.deleteNone")} disabled={!near} onClick={cmd(() => near && deletePoi(near.id))} />
            <SubItem label={t("mapMenu.poi.save")} disabled={!pois.length} onClick={cmd(() => void savePois())} />
            <SubItem label={t("mapMenu.poi.load")} onClick={cmd(() => void loadPois())} />
            <SubItem label={t("mapMenu.poi.clear")} danger disabled={!pois.length} onClick={cmd(() => set({ pois: [] }))} />
          </Group>
        )}
        {video && <Item icon={<MapPinned size={13} />} label={t("video.locate.remove")} onClick={cmd(() => set({ videoSpot: null }))} />}
        <Item icon={<CloudSun size={13} />} label={t("weather.here")} hint={t("weather.hereHint")} onClick={cmd(() => openBrief(lat, lon))} />
        <Item icon={<Ruler size={13} />} label={t("mapMenu.measure")} hint={t("mapMenu.measureHint")} onClick={cmd(() => set({ measureFrom: [lat, lon] }))} />
        <Item icon={<ClipboardCopy size={13} />} label={t("mapMenu.copy")} chevron open={sub === "copy"} onClick={() => toggle("copy")} />
        {sub === "copy" && (
          <Group>
            <SubItem label={fmtLatLon(lat, lon)} onClick={cmd(() => void copyText(fmtLatLon(lat, lon)))} />
            <SubItem label={fmtDms(lat, lon)} onClick={cmd(() => void copyText(fmtDms(lat, lon)))} />
          </Group>
        )}
        <Item
          icon={<ShieldAlert size={13} />}
          label={t("mapMenu.fence")}
          hint={fence ? t("mapMenu.fenceHint", { r: fmtDist(fence) }) : t("mapMenu.noFence")}
          on={fenceOn}
          disabled={!fence}
          onClick={cmd(() => set({ fence: !fenceOn }))}
        />
        {/* Phones and tablets can't run the simulator. */}
        {!isMobile && (
          <Item
            icon={<FlaskConical size={13} />}
            label={t("mapMenu.simulateHere")}
            hint={t("mapMenu.simulateHereHint")}
            onClick={cmd(() => {
              setSimHome(lat, lon);
              useApp.getState().showDrawer("sim");
            })}
          />
        )}
        <PluginMenuItems place="map" ctx={{ at: { lat, lon } }} onDone={close} />
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- coordinates dialog

function CoordsDialog({ kind, lat, lon }: { kind: CoordsFor; lat: number; lon: number }) {
  const { t } = useTranslation();
  const set = useMapTools((s) => s.set);
  const defaultAlt = useApp((s) => s.settings.defaultWpAlt);
  const [text, setText] = useState(fmtLatLon(lat, lon));
  const [alt, setAlt] = useState(String(Math.round(live.t?.alt_rel || defaultAlt)));
  const vehicles = useFleet((f) => f.vehicles);
  useFleet((f) => f.selection); // mapTargets reads it
  const targets = mapTargets();
  // A rover or boat drives there: no height to give.
  const drive = allDrive(vehicles.filter((v) => targets.includes(v.sysid)));
  const p = parseLatLon(text);
  const a = Number(alt);
  const ok = p && (kind !== "flyTo" || drive || (alt.trim() !== "" && Number.isFinite(a) && a >= 0));
  const close = () => set({ coords: null });
  const go = () => {
    if (!ok) return;
    close();
    if (kind === "flyTo") mapCommand("flyTo", { point: p, flyAlt: drive ? null : a }, true);
    else void mapRoiCommand(p);
  };
  return (
    <div className="fixed inset-0 z-2000 bg-black/45 grid place-items-center p-4" onMouseDown={close}>
      <form
        role="dialog"
        aria-modal="true"
        className="panel bg-panel shadow-2xl w-full max-w-[400px]"
        onMouseDown={(e) => e.stopPropagation()}
        onSubmit={(e) => {
          e.preventDefault();
          go();
        }}
      >
        <div className="flex items-center gap-2.5 px-4 pt-3.5 pb-2.5 border-b border-line/70">
          <span className="text-primary">{kind === "flyTo" ? <Navigation size={15} /> : <Eye size={15} />}</span>
          <div className="flex-1 text-[14px] font-semibold">{t(kind !== "flyTo" ? "mapMenu.pointCoords" : drive ? "mapMenu.driveCoords" : "mapMenu.flyCoords")}</div>
          <button type="button" className="text-dim hover:text-fg" onClick={close}>
            <X size={15} />
          </button>
        </div>
        <div className="px-4 py-3 flex flex-col gap-2.5 text-[12px]">
          <label className="flex flex-col gap-1">
            <span className="text-muted">{t("mapMenu.coords")}</span>
            <input autoFocus className="input h-7 num" value={text} onChange={(e) => setText(e.target.value)} onFocus={(e) => e.target.select()} />
            <span className={`text-[10.5px] ${p || !text.trim() ? "text-dim" : "text-bad"}`}>{p ? fmtDms(p.lat, p.lon) : t("mapMenu.coordsHelp")}</span>
          </label>
          {kind === "flyTo" && !drive && (
            <label className="flex items-center gap-2">
              <span className="text-muted">{t("fleet.preview.alt")}</span>
              <input type="number" className="input h-7 w-20 num text-end" value={alt} min={0} onChange={(e) => setAlt(e.target.value)} />
              <span className="text-dim">{t("mapMenu.aboveHome")}</span>
            </label>
          )}
        </div>
        <div className="px-4 pb-3.5 flex justify-end gap-2">
          <button type="button" className="btn h-8 px-3" onClick={close}>
            {t("common.cancel")}
          </button>
          <button className="btn btn-primary h-8 px-4" disabled={!ok}>
            {kind === "flyTo" ? t("mapMenu.next") : t("mapMenu.point")}
          </button>
        </div>
      </form>
    </div>
  );
}

// ---------------------------------------------------------------- orbit card

/**
 * Orbit here: radius, direction, speed and altitude. Not modal, so the map
 * stays live: it draws the circle with a handle that drags the radius, and
 * this card follows. Next opens the per-vehicle preview with its slide.
 */
function OrbitCard({ lat, lon, x, y }: { lat: number; lon: number; x: number; y: number }) {
  const { t } = useTranslation();
  const set = useMapTools((s) => s.set);
  const radius = useMapTools((s) => s.orbitRadius);
  const speed = useMapTools((s) => s.orbitSpeed);
  const cw = useMapTools((s) => s.orbitCw);
  const defaultAlt = useApp((s) => s.settings.defaultWpAlt);
  const vehicles = useFleet((f) => f.vehicles);
  const [alt, setAlt] = useState<number | null>(null);
  const [radiusText, setRadiusText] = useState(String(radius));
  const ref = useRef<HTMLFormElement>(null);
  const [pos, setPos] = useState({ left: x, top: y });
  const target = vehicles.find((v) => mapTargets().includes(v.sysid));
  const how = target?.commands?.orbit ?? null;
  const close = () => set({ orbitAt: null });
  // Another vehicle was picked meanwhile, one that can't orbit.
  const cannot = !!target?.commands && !canOrbit(target);
  useEffect(() => {
    if (cannot) set({ orbitAt: null });
  }, [cannot, set]);

  // The map's handle changes the radius: show it here too, unless typing.
  useEffect(() => {
    if (Number(radiusText) !== radius) setRadiusText(String(radius));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [radius]);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    // Beside the centre, on the side with more room, clear of a small circle.
    const gap = 150;
    const left = x > window.innerWidth / 2 ? x - gap - r.width : x + gap;
    setPos({ left: Math.max(8, Math.min(left, window.innerWidth - r.width - 8)), top: Math.max(8, Math.min(y - r.height / 2, window.innerHeight - r.height - 8)) });
  }, [x, y]);

  const radiusOk = Number(radiusText) >= MIN_ORBIT_RADIUS && Number(radiusText) <= MAX_ORBIT_RADIUS;
  const ok = !!how && radiusOk && (alt === null || (Number.isFinite(alt) && alt >= 0));
  return (
    <form
      ref={ref}
      role="dialog"
      aria-label={t("mapMenu.orbitCard.title")}
      data-orbit-card
      className="fixed z-1900 panel bg-panel shadow-2xl w-[330px] text-[12px]"
      style={pos}
      onSubmit={(e) => {
        e.preventDefault();
        if (ok) sendOrbit(alt);
      }}
    >
      <div className="flex items-center gap-2.5 px-3.5 pt-3 pb-2 border-b border-line/70">
        <Orbit size={15} className="text-primary" />
        <div className="flex-1 min-w-0 leading-tight">
          <div className="text-[13.5px] font-semibold">{t("mapMenu.orbitCard.title")}</div>
          <div className="text-[10.5px] text-dim num truncate">
            {target ? vehicleName(target.sysid) : t("mapMenu.noVehicle")} · {fmtLatLon(lat, lon).replace(/(\.\d{6})\d/g, "$1")}
          </div>
        </div>
        <button type="button" className="text-dim hover:text-fg" onClick={close} aria-label={t("common.cancel")}>
          <X size={15} />
        </button>
      </div>
      <div className="px-3.5 py-2.5 grid grid-cols-[auto_1fr] items-center gap-x-3 gap-y-2">
        <span className="text-muted">{t("mapMenu.orbitCard.radius")}</span>
        <span className="flex items-center gap-1.5">
          <input
            autoFocus
            data-orbit-radius
            type="number"
            className={`input h-7 w-20 num text-end ${radiusOk ? "" : "border-bad"}`}
            value={radiusText}
            min={MIN_ORBIT_RADIUS}
            max={MAX_ORBIT_RADIUS}
            onChange={(e) => {
              setRadiusText(e.target.value);
              const n = Number(e.target.value);
              if (n >= MIN_ORBIT_RADIUS && n <= MAX_ORBIT_RADIUS) set({ orbitRadius: clampRadius(n) });
            }}
            onFocus={(e) => e.target.select()}
          />
          <span className="text-dim">m</span>
        </span>
        <span className="text-muted">{t("mapMenu.orbitCard.direction")}</span>
        <span className="seg w-fit whitespace-nowrap">
          <button type="button" data-on={cw} onClick={() => set({ orbitCw: true })} title={t("mapMenu.orbitCard.cw")}>
            <RotateCw size={12} className="inline -mt-0.5 me-1" />
            {t("mapMenu.orbitCard.cw")}
          </button>
          <button type="button" data-on={!cw} onClick={() => set({ orbitCw: false })} title={t("mapMenu.orbitCard.ccw")}>
            <RotateCcw size={12} className="inline -mt-0.5 me-1" />
            {t("mapMenu.orbitCard.ccw")}
          </button>
        </span>
        <span className="text-muted">{t("mapMenu.orbitCard.speed")}</span>
        {how && !how.speed ? (
          <span className="text-dim">{t("mapMenu.orbitCard.ownSpeed")}</span>
        ) : (
          <span className="flex items-center gap-1.5">
            <input
              type="number"
              className="input h-7 w-20 num text-end"
              value={speed}
              min={0.5}
              max={30}
              step={0.5}
              onChange={(e) => {
                const n = Number(e.target.value);
                if (Number.isFinite(n) && n > 0) set({ orbitSpeed: Math.min(30, n) });
              }}
            />
            <span className="text-dim">m/s</span>
          </span>
        )}
        <span className="text-muted">{t("mapMenu.orbitCard.alt")}</span>
        <span className="flex items-center gap-1.5">
          <span className="seg">
            <button type="button" data-on={alt === null} onClick={() => setAlt(null)}>
              {t("fleet.preview.keepAlt")}
            </button>
            <button type="button" data-on={alt !== null} onClick={() => setAlt(alt ?? Math.round(target?.alt_rel || defaultAlt))}>
              {t("fleet.preview.setAlt")}
            </button>
          </span>
          {alt !== null && (
            <>
              <input type="number" className="input h-7 w-16 num text-end" value={alt} min={0} onChange={(e) => setAlt(Number(e.target.value))} />
              <span className="text-dim">m</span>
            </>
          )}
        </span>
      </div>
      <div className="px-3.5 pb-1 text-[10.5px] text-dim leading-snug">{t("mapMenu.orbitCard.drag")}</div>
      <div className="px-3.5 pt-1.5 pb-3 flex justify-end gap-2">
        <button type="button" className="btn h-8 px-3" onClick={close}>
          {t("common.cancel")}
        </button>
        <button className="btn btn-primary h-8 px-4" disabled={!ok}>
          {t("mapMenu.orbitCard.next")}
        </button>
      </div>
    </form>
  );
}

// ---------------------------------------------------------------- POI name dialog

function PoiDialog({ lat, lon }: { lat: number; lon: number }) {
  const { t } = useTranslation();
  const set = useMapTools((s) => s.set);
  const n = useMapTools((s) => s.pois.length);
  const [name, setName] = useState("");
  const close = () => set({ poiAt: null });
  return (
    <div className="fixed inset-0 z-2000 bg-black/45 grid place-items-center p-4" onMouseDown={close}>
      <form
        role="dialog"
        aria-modal="true"
        className="panel bg-panel shadow-2xl w-full max-w-[340px]"
        onMouseDown={(e) => e.stopPropagation()}
        onSubmit={(e) => {
          e.preventDefault();
          addPoi(lat, lon, name);
          close();
        }}
      >
        <div className="flex items-center gap-2.5 px-4 pt-3.5 pb-2.5 border-b border-line/70">
          <Flag size={15} className="text-primary" />
          <div className="flex-1 text-[14px] font-semibold">{t("mapMenu.poi.add")}</div>
          <span className="text-[10.5px] text-dim num">{fmtLatLon(lat, lon).replace(/(\.\d{6})\d/g, "$1")}</span>
        </div>
        <div className="px-4 py-3">
          <input autoFocus className="input h-7 w-full" placeholder={t("mapMenu.poi.default", { n: n + 1 })} value={name} onChange={(e) => setName(e.target.value)} />
        </div>
        <div className="px-4 pb-3.5 flex justify-end gap-2">
          <button type="button" className="btn h-8 px-3" onClick={close}>
            {t("common.cancel")}
          </button>
          <button className="btn btn-primary h-8 px-4">{t("mapMenu.poi.addShort")}</button>
        </div>
      </form>
    </div>
  );
}
