// Mission preview in the Plan view: a timeline bar over the map to play or
// scrub the planned flight. A ghost vehicle moves along the route on every map
// (2D, 3D and the map window), with the ground its camera sees, and a small
// camera card shows the view from it over the terrain. The bar reads the row
// being flown, the height over home and over the ground, the battery left and
// the pictures taken so far. Times come from the mission stats; the rules for
// heading and camera are in lib/missionPreview.ts.
import { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Camera, Clapperboard, Pause, Play, SkipBack, X } from "lucide-react";
import type { MissionItem } from "../../lib/core";
import { useApp } from "../../lib/store";
import { fmtUnit, useUnits } from "../../lib/units";
import { commandDef } from "../../lib/missionCommands";
import { useEnergy } from "../../lib/energyLearn";
import { groundElevation } from "../../lib/offline";
import { useProfilePrefs } from "../../lib/terrainProfile";
import { useSurveyPrefs, currentVehicle, useDives, usePlanVehicle } from "../../lib/surveyState";
import { batteryParams, type Track } from "../../lib/missionStats";
import {
  PREVIEW_SPEEDS,
  aimAt,
  aimedFootprint,
  batteryAt,
  cameraFov,
  cameraStates,
  openPreview,
  poseAt,
  shotsBefore,
  trackHeadings,
  usePreview,
  usePreviewFrame,
  usePreviewPrefs,
  yawRule,
} from "../../lib/missionPreview";
import { frameIcon, type FrameIcon } from "../vehicleIcon";
import { useMissionStats } from "./MissionStats";

const PreviewCamera = lazy(() => import("../map3d/PreviewCamera"));

const PHASE_COLOR: Record<string, string> = { cruise: "#22d3ee", climb: "#4ade80", descent: "#a78bfa", hold: "#facc15", ret: "#f97316" };

/** The Plan toolbar button that opens the preview. */
export function PreviewButton({ disabled }: { disabled: boolean }) {
  const { t } = useTranslation();
  const open = usePreview((p) => p.open);
  return (
    <button
      className={`btn h-6 px-2 ${open ? "btn-primary" : ""}`}
      onClick={() => openPreview(!open)}
      disabled={disabled && !open}
      title={t("preview.hint")}
      aria-pressed={open}
      data-testid="plan-preview"
    >
      <Clapperboard size={13} /> {t("preview.button")}
    </button>
  );
}

/** The ground at a place, m above sea level, cached on a ~10 m grid per elevation provider. */
const groundCache = new Map<string, number>();
async function groundAtCached(lat: number, lon: number): Promise<number | null> {
  const k = `${useApp.getState().settings.elevationProvider}:${lat.toFixed(4)},${lon.toFixed(4)}`;
  const had = groundCache.get(k);
  if (had !== undefined) return had;
  const g = await groundElevation(lat, lon).catch(() => null);
  // No height now (no internet, say) is not kept: it may be there next time.
  if (g !== null) groundCache.set(k, g);
  if (groundCache.size > 4000) groundCache.delete(groundCache.keys().next().value!);
  return g;
}

/** Height of a row over home, for an ROI row (terrain-frame heights are taken as over home). */
function relAlt(home: MissionItem | undefined) {
  return (it: MissionItem) => (it.frame === 0 || it.frame === 5 ? it.z - (home?.z ?? 0) : it.z);
}

/** The vehicle the preview is for: the connected one, else the one picked for planning. */
function useVehicle() {
  const vehicleSeen = useApp((s) => s.vehicleSeen);
  const params = useApp((s) => s.params);
  const firmware = useApp((s) => s.t?.firmware ?? null);
  const cls = useApp((s) => s.t?.class ?? null);
  const mavType = useApp((s) => s.t?.mav_type);
  const vtol = useApp((s) => s.profile?.kind.vtol);
  const planFor = useSurveyPrefs((s) => s.planFor);
  return useMemo(() => {
    if (vehicleSeen && cls) return { icon: frameIcon(cls, mavType, vtol), rule: yawRule(params, firmware, cls) };
    const v = currentVehicle().v;
    const pc = v?.family === "plane" ? "plane" : v?.family === "ground" ? "rover" : "copter";
    const icon: FrameIcon = v?.family === "plane" ? (v.vtol ? "vtol" : "plane") : v?.family === "ground" ? "rover" : "quad";
    return { icon, rule: yawRule({}, v?.firmware ?? "ardupilot", pc) };
  }, [vehicleSeen, params, firmware, cls, mavType, vtol, planFor]);
}

/** The bar over the Plan map while the preview is open; it also drives the frame every map draws. */
export function PreviewBar() {
  const { t } = useTranslation();
  const open = usePreview((p) => p.open);
  const playing = usePreview((p) => p.playing);
  const time = usePreview((p) => p.t);
  const prefs = usePreviewPrefs();
  const { items, stats, track, amps, startPct, capacity, surface } = useMissionStats();
  const vehicle = useVehicle();
  const planned = usePlanVehicle();
  const camera = useSurveyPrefs((s) => s.camera);
  const portrait = useSurveyPrefs((s) => s.portrait);
  const minClearance = useProfilePrefs((p) => p.minClearance);
  const params = useApp((s) => s.params);
  const firmware = useApp((s) => s.t?.firmware ?? null);
  const vehicleSeen = useApp((s) => s.vehicleSeen);
  // A new elevation provider: look every ground height up again.
  const provider = useApp((s) => s.settings.elevationProvider);
  useUnits((u) => `${u.alt}${u.dist}`);
  useEnergy((e) => e.manualA);

  const total = stats?.time.total ?? 0;
  const home = items[0];
  const model = useMemo(() => {
    const heads = trackHeadings(track, vehicle.rule);
    const cams = cameraStates(items, track.order, relAlt(home), planned.firmware);
    return { heads, cams };
  }, [track, items, home, vehicle.rule, planned.firmware]);
  const fov = useMemo(() => cameraFov(camera, portrait), [camera, portrait]);
  const bp = useMemo(() => (vehicleSeen ? batteryParams(params, firmware) : { capacity, lowMah: null, critMah: null }), [vehicleSeen, params, firmware, capacity]);

  // Ground at home (heights are over home) and under the ghost, looked up as it moves.
  const [homeGround, setHomeGround] = useState<number | null>(null);
  const [ground, setGround] = useState<number | null>(null);
  const homeOk = !!home && (home.x !== 0 || home.y !== 0);
  useEffect(() => {
    if (!open || !homeOk) return setHomeGround(null);
    let gone = false;
    void groundAtCached(home.x, home.y).then((g) => !gone && setHomeGround(g));
    return () => {
      gone = true;
    };
  }, [open, homeOk, home?.x, home?.y, provider]); // eslint-disable-line react-hooks/exhaustive-deps
  // Ground under each picture, for its footprint.
  const [shotGround, setShotGround] = useState<{ track: Track; g: (number | null)[] } | null>(null);
  useEffect(() => {
    if (!open || !prefs.shots) return;
    let gone = false;
    void Promise.all(
      track.shots.map((s) => {
        const p = poseAt(track, model.heads, s);
        return p ? groundAtCached(p.lat, p.lon) : Promise.resolve(null);
      }),
    ).then((g) => !gone && setShotGround({ track, g }));
    return () => {
      gone = true;
    };
  }, [open, prefs.shots, track, model.heads, provider]);

  // Playing: move on with the clock, `speed` times as fast.
  useEffect(() => {
    if (!open || !playing) return;
    let raf = 0;
    let last = performance.now();
    const step = (now: number) => {
      const dt = Math.min(0.25, (now - last) / 1000);
      last = now;
      const p = usePreview.getState();
      const next = p.t + dt * usePreviewPrefs.getState().speed;
      if (next >= total) usePreview.setState({ t: total, playing: false });
      else {
        usePreview.setState({ t: next });
        raf = requestAnimationFrame(step);
      }
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [open, playing, total]);
  // A shorter mission after an edit: stay on the timeline.
  useEffect(() => {
    if (time > total) usePreview.setState({ t: total });
  }, [time, total]);

  const pose = open ? poseAt(track, model.heads, time) : null;
  // Ground under the ghost: a lookup at most every 200 ms while it moves, and
  // a trailing one so the place it stops at is always looked up.
  const lookup = useRef({ at: 0, key: "", timer: 0 });
  const poseKey = pose ? `${provider}:${pose.lat.toFixed(4)},${pose.lon.toFixed(4)}` : "";
  useEffect(() => {
    if (!pose || poseKey === lookup.current.key) return;
    const { lat, lon } = pose;
    const run = () => {
      lookup.current.at = performance.now();
      lookup.current.key = poseKey;
      void groundAtCached(lat, lon).then((g) => {
        // Only the latest lookup counts; a re-render meanwhile must not drop it.
        if (lookup.current.key === poseKey) setGround(g);
      });
    };
    window.clearTimeout(lookup.current.timer);
    const wait = 200 - (performance.now() - lookup.current.at);
    if (wait <= 0) run();
    else lookup.current.timer = window.setTimeout(run, wait);
  }, [poseKey]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => () => window.clearTimeout(lookup.current.timer), []);

  // A rover or boat stays on the ground or water, a submarine under it: no height over it, nothing to clear.
  const dives = useDives();
  const agl = !surface && !dives && pose && homeGround !== null && ground !== null ? homeGround + pose.alt - ground : null;
  const cam = pose ? model.cams[Math.max(0, pose.k)] : undefined;
  const aim = pose && cam ? aimAt(cam, pose, prefs.camPitch) : null;

  // Every picture's footprint, in time order, worked out once per plan; the
  // frame then shows the ones taken so far (same objects, so maps add only new ones).
  const shotFeet = useMemo(() => {
    if (!open || !prefs.shots) return [];
    const g = shotGround?.track === track ? shotGround.g : null;
    const feet: { t: number; foot: NonNullable<ReturnType<typeof aimedFootprint>> }[] = [];
    track.shots.forEach((t, i) => {
      const p = poseAt(track, model.heads, t);
      if (!p) return;
      const a = aimAt(model.cams[Math.max(0, p.k)], p, prefs.camPitch);
      const gi = g?.[i] ?? null;
      const h = homeGround !== null && gi !== null ? homeGround + p.alt - gi : p.alt;
      const f = aimedFootprint(p.lat, p.lon, h, a.yaw, a.pitch, fov.hfov, fov.vfov);
      if (f) feet.push({ t, foot: f });
    });
    return feet.sort((a, b) => a.t - b.t);
  }, [open, prefs.shots, prefs.camPitch, track, model, shotGround, homeGround, fov]);
  let taken = 0;
  while (taken < shotFeet.length && shotFeet[taken].t <= time) taken++;
  const shots = useMemo(() => shotFeet.slice(0, taken).map((s) => s.foot), [shotFeet, taken]);

  // The frame every map draws.
  useEffect(() => {
    if (!open || !pose || !aim) {
      if (usePreviewFrame.getState().frame) usePreviewFrame.setState({ frame: null });
      return;
    }
    const height = agl ?? pose.alt;
    const foot = aimedFootprint(pose.lat, pose.lon, height, aim.yaw, aim.pitch, fov.hfov, fov.vfov);
    usePreviewFrame.setState({
      frame: {
        lat: pose.lat,
        lon: pose.lon,
        alt: pose.alt,
        amsl: surface ? (ground ?? homeGround) : homeGround !== null ? homeGround + pose.alt : homeOk ? home.z + pose.alt : null,
        heading: pose.heading,
        camYaw: aim.yaw,
        camPitch: aim.pitch,
        foot,
        shots,
        icon: vehicle.icon,
      },
    });
  });
  // Closing (or leaving Plan) clears every map.
  useEffect(() => () => usePreviewFrame.setState({ frame: null }), []);

  // Keys while open: Space plays/pauses, arrows step 1 s (Shift 10 s), Home/End, Esc closes.
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null;
      if (el && (el.tagName === "INPUT" && (el as HTMLInputElement).type !== "range" || el.tagName === "SELECT" || el.tagName === "TEXTAREA" || el.isContentEditable)) return;
      const p = usePreview.getState();
      const step = e.shiftKey ? 10 : 1;
      if (e.key === " ") usePreview.setState({ playing: !p.playing && total > 0, ...(p.t >= total ? { t: 0 } : {}) });
      else if (e.key === "ArrowRight") usePreview.setState({ t: Math.min(total, p.t + step), playing: false });
      else if (e.key === "ArrowLeft") usePreview.setState({ t: Math.max(0, p.t - step), playing: false });
      else if (e.key === "Home") usePreview.setState({ t: 0, playing: false });
      else if (e.key === "End") usePreview.setState({ t: total, playing: false });
      else if (e.key === "Escape") openPreview(false);
      else return;
      e.preventDefault();
      e.stopPropagation();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [open, total]);

  // The timeline's colours: what the vehicle does when.
  const gradient = useMemo(() => {
    const p = track.points;
    if (!total || p.length < 2) return undefined;
    const stops: string[] = [];
    for (let i = 0; i < p.length - 1; i++) {
      const c = PHASE_COLOR[p[i].phase] ?? "#888";
      stops.push(`${c} ${((p[i].t / total) * 100).toFixed(2)}%`, `${c} ${((p[i + 1].t / total) * 100).toFixed(2)}%`);
    }
    return `linear-gradient(to right, ${stops.join(", ")})`;
  }, [track, total]);

  if (!open) return null;
  if (!stats || !pose) {
    return (
      <div className="absolute start-[calc(var(--plan-tools-w,0px)+60px)] bottom-2 z-600 flex items-center gap-2 bg-panel/95 border border-line rounded px-3 h-9 text-xs shadow-lg" data-preview-bar>
        <span className="text-dim">{t(homeOk ? "preview.empty" : "preview.noHome")}</span>
        <button className="btn btn-ghost h-6 w-6 p-0" title={t("common.close")} onClick={() => openPreview(false)}>
          <X size={13} />
        </button>
      </div>
    );
  }

  const row = items[pose.seq];
  const def = row ? commandDef(row.command) : undefined;
  const rowName = def ? def.name.replace(/^NAV_/, "").replace(/_/g, " ") : row ? `CMD ${row.command}` : "";
  const left = batteryAt(time, { capacity: bp.capacity, startPct, amps });
  const lowPct = bp.capacity && bp.lowMah ? (bp.lowMah / bp.capacity) * 100 : 20;
  const critPct = bp.capacity && bp.critMah ? (bp.critMah / bp.capacity) * 100 : 10;
  const battClass = left === null ? "text-dim" : left <= critPct ? "text-bad" : left <= lowPct ? "text-warn" : "text-ok";
  const aglClass = agl === null ? "text-dim" : agl < minClearance ? "text-bad" : "";
  const shotsNow = shotsBefore(track, time);
  const mmss = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;
  const togglePlay = () => usePreview.setState({ playing: !playing, ...(!playing && time >= total ? { t: 0 } : {}) });

  return (
    <>
      <div
        className="absolute start-[calc(var(--plan-tools-w,0px)+60px)] end-[calc(var(--rail-w)+60px)] bottom-2 z-600 bg-panel/95 border border-line rounded shadow-lg text-xs select-none"
        data-preview-bar
      >
        <div className="flex items-center gap-1.5 px-2 h-8">
          <button className="btn btn-ghost h-6 w-6 p-0" title={t("preview.restart")} onClick={() => usePreview.setState({ t: 0 })}>
            <SkipBack size={13} />
          </button>
          <button className="btn btn-primary h-6 w-7 p-0" title={t(playing ? "preview.pause" : "preview.play")} onClick={togglePlay} data-preview-play>
            {playing ? <Pause size={13} /> : <Play size={13} />}
          </button>
          <select className="input h-6 px-1 text-xs" value={prefs.speed} onChange={(e) => prefs.set({ speed: Number(e.target.value) })} title={t("preview.speed")}>
            {PREVIEW_SPEEDS.map((s) => (
              <option key={s} value={s}>
                {s}×
              </option>
            ))}
          </select>
          <span className="num text-muted w-[86px] text-center" data-preview-time>
            {mmss(time)} / {mmss(total)}
          </span>
          <span className="num truncate max-w-[180px]" title={t("preview.row")} data-preview-row>
            <span className="text-dim">#{pose.seq}</span> {rowName}
          </span>
          <span className="flex-1" />
          {!surface && <Stat label={t("preview.alt")} value={fmtUnit("alt", pose.alt, 0)} />}
          {!surface && !dives && <Stat label={t("preview.agl")} value={agl === null ? "–" : fmtUnit("alt", agl, 0)} cls={aglClass} title={t("preview.aglHint", { min: fmtUnit("alt", minClearance, 0) })} />}
          <Stat label={t("preview.battery")} value={left === null ? "–" : `${Math.round(left)}%`} cls={battClass} title={t(left === null ? "preview.batteryNone" : "preview.batteryHint")} />
          {stats.photos > 0 && <Stat label={t("preview.photos")} value={`${shotsNow}/${stats.photos}`} />}
          <button className={`btn btn-ghost h-6 w-6 p-0 ${prefs.camera ? "text-primary" : ""}`} title={t("preview.cameraToggle")} onClick={() => prefs.set({ camera: !prefs.camera })} aria-pressed={prefs.camera}>
            <Camera size={13} />
          </button>
          <button className="btn btn-ghost h-6 w-6 p-0" title={t("common.close")} onClick={() => openPreview(false)}>
            <X size={13} />
          </button>
        </div>
        <div className="px-2 pb-1.5">
          <input
            type="range"
            className="w-full mvx-preview-range"
            min={0}
            max={total}
            step={0.1}
            value={time}
            style={{ backgroundImage: gradient }}
            onChange={(e) => usePreview.setState({ t: Number(e.target.value), playing: false })}
            aria-label={t("preview.timeline")}
            data-preview-range
          />
          <div className="flex gap-3 text-[10px] text-dim mt-0.5">
            {(["climb", "cruise", "hold", "descent", "ret"] as const)
              .filter((k) => stats.time[k] > 0)
              .map((k) => (
                <span key={k} className="inline-flex items-center gap-1">
                  <i className="inline-block w-2 h-2 rounded-sm" style={{ background: PHASE_COLOR[k] }} />
                  {t(`missionStats.${k === "ret" ? "return" : k}`)}
                </span>
              ))}
            <span className="flex-1" />
            <span title={t("preview.cameraHint")}>
              {t(aim?.roi ? "preview.camRoi" : cam?.pitch !== null ? "preview.camMission" : "preview.camDefault", { pitch: Math.round(aim?.pitch ?? prefs.camPitch) })}
            </span>
            {cam?.pitch === null && !aim?.roi && (
              <label className="inline-flex items-center gap-1">
                {t("preview.defaultPitch")}
                <select className="bg-transparent text-[10px] text-muted" value={prefs.camPitch} onChange={(e) => prefs.set({ camPitch: Number(e.target.value) })}>
                  {[-90, -75, -60, -45, -30, -15, 0].map((p) => (
                    <option key={p} value={p}>
                      {p}°
                    </option>
                  ))}
                </select>
              </label>
            )}
          </div>
        </div>
      </div>
      {prefs.camera && (
        <Suspense fallback={null}>
          <PreviewCamera hfov={fov.hfov} vfov={fov.vfov} items={items} />
        </Suspense>
      )}
    </>
  );
}

function Stat({ label, value, cls = "", title }: { label: string; value: string; cls?: string; title?: string }) {
  return (
    <span className="inline-flex items-baseline gap-1 whitespace-nowrap" title={title}>
      <span className="text-dim text-[10.5px]">{label}</span>
      <span className={`num ${cls}`}>{value}</span>
    </span>
  );
}
