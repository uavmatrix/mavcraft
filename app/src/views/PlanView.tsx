// Mission planning: the map on top, the waypoint grid in a resizable bottom
// drawer. Rows and map markers share one list in the store, so dragging a
// marker updates the grid and editing the grid moves the marker.
import { isMobile } from "../lib/platform";
import { currentFindings } from "../lib/pluginPlan";
import { verifyHeight, withPlannerDefaults } from "../lib/planner";
import { memo, useContext, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { useShallow } from "zustand/react/shallow";
import { ArrowDown, ArrowUp, ChevronDown, ChevronUp, Clapperboard, CloudDownload, Download, Eraser, Eye, FlaskConical, EyeOff, FolderOpen, GripVertical, Layers, Library as LibraryIcon, Loader2, MapPin, Mountain, Plus, Save, Trash2, Upload, Users, X } from "lucide-react";
import { FlyMap } from "../components/FlyMap";
import { core, inTauri, isCoreError, type MissionItem, type Opened } from "../lib/core";
import { usePendingPlan } from "../lib/openedFiles";
import { draftMissionArea, missionBounds, useMissionCache } from "../lib/missionCache";
import { errorText, run, runPlanSave } from "../lib/actions";
import { missionRefusalText, readFrom, startWrite, usePlanOnVehicle, writeFailed, wrote } from "../lib/planOnVehicle";
import { PlanSyncChip } from "../components/plan/PlanSyncChip";
import { flyPlanInSim } from "../lib/sitl";
import { fmtDistance } from "../lib/geo";
import { fieldText, fmtNum, fromDisplay, signedFixed, toDisplay, type Dim, unitOf, useUnits } from "../lib/units";
import { bulkHeightRows, bulkValues, changeCommand, CMD, fmtDuration, heightRow, legs, missingPosition, missingTakeoff, movedTo, moveRows, newWaypointAlt, px4MissionNeeds, renumber, setNewWaypointAlt, skippedBySub, surfaceAlt, usesAlt, waypointAfter, withTakeoff } from "../lib/mission";
import { insertRow, prevPos, removeRows, withCommandRow, withTakeoffRow } from "../lib/missionEdit";
import { CATEGORIES, FRAMES, commandDef, commandsFor, defaultFrameFor, framesFor, paramField } from "../lib/missionCommands";
import { useFieldKeys } from "../lib/fieldKeys";
import { live, useApp } from "../lib/store";
import { fromVehicleHome, homeItem, useVehicleHomeKey, withVehicleHome } from "../lib/homeItem";
import { ImportPanel } from "../components/ImportPanel";
import { TerrainProfile } from "../components/TerrainProfile";
import { ResizeGrip } from "../components/ResizeGrip";
import { erasePlan } from "../lib/erasePlan";
import { planSinks, useOverlays, usePendingImport } from "../lib/planImport";
import { useProfilePrefs } from "../lib/terrainProfile";
import { lowLegAt, useLowLegs } from "../lib/clearance";
import { useRowWindow } from "../lib/useRowWindow";
import { rallyForFile, replacesGeo } from "../lib/geofenceImport";
import "../lib/surveyImport";
import { deletePickedGeo, openGeoItems, placedZones, useGeo } from "../lib/geofence";
import { planExtent } from "../lib/planExtent";
import { usePlanVehicle, useSurfaceVehicle, useSurvey } from "../lib/surveyState";
import { useLanding } from "../lib/landingState";
import { useDelivery } from "../lib/deliveryState";
import { GeoList, GeoToolbar, LayerSwitch } from "../components/plan/GeoPanel";
import { SurveyPanel } from "../components/SurveyPanel";
import { LandingPanel } from "../components/LandingPanel";
import { DeliveryPanel } from "../components/DeliveryPanel";
import { AddMenu } from "../components/plan/AddMenu";
import { RecoveryCard, UndoRedo } from "../components/plan/PlanHistory";
import { asOneStep } from "../lib/planHistory";
import { showWritten } from "../lib/planHome";
import { MenuRow, OverflowRow, type OverflowItem } from "../components/plan/OverflowRow";
import { blockAt, deliveryBlocks, fitWinchHolds, gapOutsideBlocks, nudgeTarget, pv, winchTiming, withWholeBlocks } from "../lib/delivery";
import { DeliveryRow } from "../components/DeliveryRow";
import { AirspaceCheck } from "../components/plan/AirspaceCheck";
import { TerrainCheck, groundHits } from "../components/plan/TerrainCheck";
import { airspaceTitle, useAirspaceCheck } from "../lib/airspace";
import { MissionStatsPanel, PlanNumbers, StatsSummary } from "../components/plan/MissionStats";
import { PreviewBar, PreviewButton } from "../components/plan/MissionPreview";
import { openPreview, usePreview } from "../lib/missionPreview";
import { useEnergy } from "../lib/energyLearn";
import { vehicleSpeeds } from "../lib/missionStats";
import { FleetMissionButton, FleetMissionPanel, useFleetMissionAction } from "../components/FleetMissionPanel";
import { MissionLibraryButton, MissionLibraryPanel, toggleLibrary } from "../components/plan/MissionLibrary";
import { forgetOpened, leaveLibraryMission, markOpened, useLibrary } from "../lib/missionLibrary";
import { useLogs } from "../lib/logs";
import { REPLAY_BAR_H } from "../components/ReplayBar";
import { PLAN_HEADER_H, planOpenH, useAppRoot, usePlanRoomy, usePlanSwipes } from "../lib/planDock";
import { PlanPopDown, popStyle } from "../lib/planPop";
import { withSpeedOn } from "../lib/missionSpeed";
import { HeightProfile } from "../components/plan/HeightProfile";
import { PointCard } from "../components/plan/PointCard";
import { MapHint } from "../components/plan/MapHint";
import { cancelDraw, useDraw } from "../lib/mapDraw";
import { openPoint, usePointCard } from "../lib/planMap";
import { isRtl } from "../lib/language";
import { parseMeasureText, parseNumberText } from "../lib/numberText";
import { PLAN_TOOLS_W, PlanTools as MapTools, toolsAtTheRight } from "../components/plan/PlanTools";
import { isolate } from "../lib/bidi";

/** Height of the bar over the map, where there is room for the full layout. */
const BAR_H = 44;

const COLS = "18px 26px minmax(150px,1.4fr) repeat(4,62px) 96px 96px 60px 84px 62px 50px 40px 50px 44px";

/** The Plan map's centre: where a new item goes when nothing before it has a position. */
function planCenter() {
  const c = live.planCenter;
  return c ? { lat: c[0], lon: c[1] } : undefined;
}

/** A row drag in progress: the rows moving, the gap they would drop into, and the pointer. */
interface RowDrag {
  from: number[];
  /** Drop before this row (items.length = after the last one). */
  gap: number;
  /** Where the drop line goes, from the top of the list; null when the drop would change nothing. */
  lineY: number | null;
  /** The pointer is over Home or the header: rows can't go there. */
  home: boolean;
  x: number;
  y: number;
}

/** PX4 refuses to start a mission that lacks the takeoff or landing its MIS_TKO_LAND_REQ asks for. */
function Px4Needs() {
  const { t } = useTranslation();
  const req = useApp((s) => (s.t?.firmware === "px4" ? s.params.MIS_TKO_LAND_REQ?.value : undefined));
  const need = px4MissionNeeds(req, useApp((s) => s.mission));
  if (!need) return null;
  return (
    <span className="text-warn me-2" title={t("plan.px4Needs.hint")}>
      {t(`plan.px4Needs.${need}`)}
    </span>
  );
}

/**
 * An aircraft mission without a takeoff: ArduCopter won't start it from the
 * ground ("Auto: Missing Takeoff Cmd"), ArduPlane would try to fly the first
 * waypoint off the ground. One click adds it.
 */
function TakeoffNeeded() {
  const { t } = useTranslation();
  const firmware = useApp((s) => s.t?.firmware);
  const cls = useApp((s) => s.t?.class);
  const items = useApp((s) => s.mission);
  const vtol = useApp((s) => s.profile?.kind.vtol === "yes");
  if (!missingTakeoff(items, firmware, cls)) return null;
  return (
    <button
      className="btn h-6 px-2 me-1 min-w-0 border-warn/60 bg-warn/10 text-warn hover:bg-warn/20"
      title={`${t("plan.noTakeoff.add")}\n${t("plan.noTakeoff.hint")}`}
      data-testid="plan-add-takeoff"
      onClick={() => {
        const { mission, selectedWp } = useApp.getState();
        // The takeoff goes in as row 1: the picked row moves down with its item.
        useApp.getState().set({ mission: withTakeoff(mission, firmware, vtol), missionDirty: true, selectedWp: selectedWp !== null && selectedWp >= 1 ? selectedWp + 1 : selectedWp });
      }}
    >
      <span className="truncate">{t("plan.noTakeoff.add")}</span>
    </button>
  );
}

export function PlanView() {
  const { t, i18n } = useTranslation();
  // Only what this view reads: the whole store would re-render the mission table on every telemetry tick.
  const s = useApp(
    useShallow((a) => ({
      mission: a.mission,
      params: a.params,
      profile: a.profile,
      selectedWp: a.selectedWp,
      set: a.set,
      setSettings: a.setSettings,
      settings: a.settings,
      toast: a.toast,
      vehicleSeen: a.vehicleSeen,
    })),
  );
  const firmware = useApp((a) => a.t?.firmware);
  const vehicleClass = useApp((a) => a.t?.class);
  useUnits((u) => `${u.dist}${u.alt}${u.speed}`); // re-render on a unit change
  const items = s.mission;
  const writing = usePlanOnVehicle((w) => w.writing != null);
  const open = s.settings.planOpen;
  const layer = useGeo((g) => g.layer);
  const height = planOpenH(s.settings.planH);
  const [sel, setSel] = useState<number[]>([]);
  const anchor = useRef<number | null>(null);

  // The mission preview belongs to the Plan view: leaving it closes the preview.
  useEffect(() => () => openPreview(false), []);

  // Selecting a marker on the map selects its row.
  useEffect(() => {
    if (s.selectedWp !== null && !sel.includes(s.selectedWp)) setSel(withWholeBlocks([s.selectedWp], deliveryBlocks(useApp.getState().mission)));
    // Deleted from a map's menu: the rows picked here are gone too.
    else if (s.selectedWp === null && sel.length) setSel([]);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [s.selectedWp]);

  // The mission the row selection was made for. When something else replaces the mission
  // (a delivery inserted or updated from its card, a marker dragged, a download), the old row
  // numbers may now point at other rows: the selection starts again from the picked row, grown
  // to its whole delivery, so Delete or Up/Down never act on stale rows.
  const selFor = useRef(items);
  useEffect(() => {
    if (selFor.current === items) return;
    selFor.current = items;
    const w = useApp.getState().selectedWp;
    setSel(w !== null && w > 0 && w < items.length ? withWholeBlocks([w], deliveryBlocks(items)) : []);
  }, [items]);

  const update = (next: MissionItem[], nextSel?: number[]) => {
    const m = renumber(next);
    selFor.current = m;
    s.set({ mission: m, missionDirty: true });
    if (nextSel) {
      setSel(nextSel);
      s.set({ selectedWp: nextSel.length ? nextSel[nextSel.length - 1] : null });
    }
  };
  const patch = (i: number, p: Partial<MissionItem>) => update(items.map((it, j) => (j === i ? { ...it, ...p } : it)));
  const base = () => (items.length ? items : ensureHome([]));

  // Deliveries in the plan: their rows show as one group, and are picked, moved and deleted as one.
  const blocks = deliveryBlocks(items);
  const [openBlocks, setOpenBlocks] = useState<Set<string>>(() => new Set());
  const blockKey = (b: { start: number; delivery: { at: { lat: number; lon: number } } }) => `${b.delivery.at.lat},${b.delivery.at.lon}`;
  const select = (i: number, e: { shiftKey: boolean; metaKey: boolean; ctrlKey: boolean }) => {
    let next: number[];
    if (e.shiftKey && anchor.current !== null) {
      const [a, b] = [Math.min(anchor.current, i), Math.max(anchor.current, i)];
      next = Array.from({ length: b - a + 1 }, (_, k) => a + k).filter((k) => k > 0);
    } else if (e.metaKey || e.ctrlKey) {
      // A delivery is toggled as a whole.
      const blk = blockAt(blocks, i);
      const rows = blk ? Array.from({ length: blk.count }, (_, k) => blk.start + k) : [i];
      if (sel.includes(i)) {
        next = sel.filter((k) => !rows.includes(k));
        setSel(next);
        s.set({ selectedWp: next.length ? next[next.length - 1] : null });
        return;
      }
      next = [...sel, i];
      anchor.current = i;
    } else {
      next = [i];
      anchor.current = i;
    }
    next = withWholeBlocks(next, blocks);
    setSel(next);
    s.set({ selectedWp: i });
  };

  const removeSel = () => {
    if (!sel.length) return;
    update(removeRows(items, sel), []);
  };
  const insertAfter = (row: number) => {
    const blk = blockAt(blocks, row);
    const i = blk ? blk.start + blk.count - 1 : row;
    const b = base();
    const wp = withPlannerDefaults(surfaceAlt(waypointAfter(b, i, newWaypointAlt(s.settings, firmware, vehicleClass), defaultFrameFor(s.settings.defaultFrame, firmware), planCenter()), firmware, vehicleClass));
    update(insertRow(b, i + 1, wp), [i + 1]);
    void verifyHeight(i + 1, heightRow(b, i));
  };
  const nudge = (d: -1 | 1) => {
    if (!sel.length) return;
    const sorted = withWholeBlocks(sel, blocks);
    // A delivery in the way is jumped as a whole.
    const n = nudgeTarget(sorted, d, items.length, blocks);
    if (!n) return;
    update(moveRows(items, sorted, n.to), sorted.map((_, k) => n.first + k));
  };

  // Delete key removes the selection when no field has focus.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.key !== "Delete" && e.key !== "Backspace") || (e.target as HTMLElement).closest("input, select, textarea")) return;
      // Rows picked before the fence or the rally points were opened stay picked, but are out of view.
      if (deletePickedGeo()) e.preventDefault();
      else if (sel.length) {
        e.preventDefault();
        removeSel();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  const download = async () => {
    const sysid = live.t?.sysid;
    const epoch = usePlanOnVehicle.getState().epoch;
    const m = await run(core.missionDownload(), "plan.downloaded");
    if (m) {
      leaveLibraryMission(ensureHome(useApp.getState().mission), ensureHome(m));
      s.set({ mission: m, missionDirty: false, selectedWp: null });
      setSel([]);
      if (sysid != null && live.t?.sysid === sysid) readFrom(sysid, m, live.t?.mission_id ?? 0, Date.now(), epoch);
    }
  };
  const upload = async () => {
    if (items.length < 2) return s.toast("warn", t("plan.empty"));
    const severe = useAirspaceCheck.getState().conflicts.filter((c) => c.airspace.category === "prohibited" || c.airspace.category === "restricted");
    if (severe.length) s.toast("warn", t("airspace.uploadWarn", { name: airspaceTitle(severe[0].airspace), count: severe.length }));
    // A plugin (NOTAMs, for example) says something blocks this route: warn, as for airspace; Write stays the pilot's.
    const blocks = currentFindings(items).filter((f) => f.level === "block");
    if (blocks.length) s.toast("warn", t("airspace.pluginUploadWarn", { text: blocks.length > 1 ? `${blocks[0].text} (+${blocks.length - 1})` : blocks[0].text }));
    // Checked and shown from where this vehicle takes off, not from where the plan was made.
    const hit = await groundHits(fromVehicleHome(items));
    if (hit) s.toast("warn", t("profile.writeWarn", { count: hit }));
    else if (hit === null) s.toast("warn", t("planList.height.unchecked"));
    // The vehicle the plan goes to: the chip next to Write follows this one write.
    const sysid = live.t?.sysid ?? 0;
    // Winch drops get holds long enough for this vehicle's winch (planned offline or for another one).
    const params = useApp.getState().params;
    const fit = pv(params, "WINCH_RATE_MAX") !== undefined ? fitWinchHolds(ensureHome(items), winchTiming(params)) : null;
    const plan = fromVehicleHome(fit?.changed ? fit.mission : ensureHome(items));
    const skipped = skippedBySub(plan, firmware, vehicleClass);
    if (skipped.length) s.toast("warn", t("plan.subSkips", { rows: skipped.join(", ") }));
    if (fit?.changed) s.toast("info", t("delivery.holdsFitted", { count: fit.changed }));
    const epoch = startWrite(sysid);
    try {
      const r = await core.missionUpload(plan);
      wrote(sysid, plan, r?.mission_id ?? 0, Date.now(), epoch);
      showWritten(items, plan, !!fit?.changed);
    } catch (e) {
      const refused = isCoreError(e) && e.code === "mission_rejected";
      const f = refused ? missionRefusalText(e.detail) : { text: t("plan.writeFailed", { why: errorText(e) }), item: null };
      writeFailed({ sysid, ...f }, epoch);
      // Also in the Messages list (and a pop-up if Messages settings want one).
      s.toast("error", f.text, { source: refused ? "command" : "app" });
    }
  };
  const load = async () => {
    const r = await run(core.planOpen());
    if (r) openFile(r);
  };
  const openFile = (r: Opened) => {
    if (r.kind === "mission") {
      // A fence or rally list on its own (.waypoints): the mission stays.
      const geo = openGeoItems(r.file.mission);
      if (geo) {
        showOpened([], geo.layer === "fence", geo.layer === "rally");
        return s.toast(geo.skipped ? "warn" : "ok", geo.skipped ? t("geofence.skipped", { count: geo.skipped }) : t("planImport.opened", { name: r.name }));
      }
      // A file from outside the library: Library › Save names it afresh.
      leaveLibraryMission();
    }
    apply(r);
  };
  // A mission file opened from Explorer/Finder (lib/openedFiles.ts).
  const pendingPlan = usePendingPlan((p) => p.path);
  // Only the newest read is applied, and nothing after the view has gone.
  const planRead = useRef(0);
  useEffect(() => () => void (planRead.current = -1), []);
  useEffect(() => {
    if (!pendingPlan) return;
    usePendingPlan.setState({ path: null });
    const id = ++planRead.current;
    void run(core.planOpenPath(pendingPlan)).then((r) => {
      if (!r || planRead.current !== id) return;
      openFile(r);
    });
  }, [pendingPlan]);
  const apply = (r: Opened) => {
    if (r.kind === "shapes") return usePendingImport.setState({ pending: { name: r.name, features: r.features } });
    const f = r.file;
    setSel([]);
    const left: string[] = [];
    const geo = replacesGeo(f);
    const was = useGeo.getState();
    // Mission, fence and rally from one file: one undo step.
    asOneStep(() => {
      s.set({ mission: f.mission, missionDirty: true, selectedWp: null });
      if (geo.fence) {
        if (planSinks.fence) planSinks.fence.load(f.fence);
        else left.push(t("planImport.fence"));
      }
      if (geo.rally) {
        if (planSinks.rally) planSinks.rally.load(f.rally);
        else left.push(t("planImport.rally"));
      }
    });
    markOpened(geo, was);
    if (f.skipped) left.push(t("planImport.complex", { count: f.skipped }));
    showOpened(f.mission, f.fence.polygons.length + f.fence.circles.length > 0, f.rally.length > 0);
    s.toast(left.length ? "warn" : "ok", left.length ? t("planImport.openedSkipped", { name: r.name, what: left.join(", ") }) : t("planImport.opened", { name: r.name }));
  };
  // The map goes to what was opened: it may be anywhere.
  const showOpened = (mission: MissionItem[], fence: boolean, rally: boolean) => {
    const at = planExtent(mission, fence ? placedZones() : [], rally ? useGeo.getState().rally : []);
    if (at.length) live.fitTo = at;
  };
  const vehicleOf = () => {
    const tel = live.t;
    return tel?.firmware ? { autopilot: tel.firmware === "px4" ? 12 : 3, mav_type: tel.mav_type } : undefined;
  };
  const save = async () => {
    const rally = rallyForFile(planSinks.rally?.save());
    const saved = await runPlanSave(rally.then((r) => core.planSave(ensureHome(items), planSinks.fence?.save(), r, vehicleOf())));
    if (saved) forgetOpened();
    // As when saved in the library. What was edited while the dialog was open isn't in the file.
    if (saved && useApp.getState().mission === items) s.set({ missionDirty: false });
  };
  // What the Library card saves: the same as Save as file.
  const planNow = () => ({ items: ensureHome(items), fence: planSinks.fence?.save(), rally: planSinks.rally?.save(), vehicle: vehicleOf() });
  const addTakeoff = () => update(withTakeoffRow(base()), [1]);
  const addCommand = (command: number) => {
    // Its settings open: a row that is no place on the map would be easy to miss.
    usePointCard.setState({ open: true });
    const b = base();
    const at = gapOutsideBlocks(sel.length ? Math.max(...sel) + 1 : b.length, deliveryBlocks(b));
    update(withCommandRow(b, at, command, planCenter()), [at]);
  };

  // Climb and descent rates for the ETA column: the vehicle's own when one is connected, else of the one picked to plan for.
  const flown = usePlanVehicle();
  const rates = useMemo(() => {
    const m = vehicleSpeeds(flown.params, flown.firmware, flown.class, flown.vtol).model;
    return { up: m.up, down: m.down };
  }, [flown]);
  // A rover or boat ignores waypoint altitude: no gradient, no climb time, no default height to pick.
  const surface = useSurfaceVehicle();
  // The first leg starts at the home the home row shows.
  const vHome = useVehicleHomeKey();
  const L = useMemo(() => legs(withVehicleHome(items), s.settings.planSpeed, rates, surface), [items, vHome, s.settings.planSpeed, rates, surface]);
  const statsOpen = useEnergy((e) => e.open);
  // The column names follow the picked row (not a delivery's rows: its group line has its own columns).
  const plainSel = sel.filter((k) => !blockAt(blocks, k));
  const primary = plainSel.length ? items[plainSel[plainSel.length - 1]] : undefined;
  const pdef = primary ? commandDef(primary.command) : undefined;
  const h = open ? height : PLAN_HEADER_H;
  const root = useAppRoot();
  const replayBarH = useLogs((l) => (l.replay ? REPLAY_BAR_H : 0));

  // Drag a row by its grip to reorder. Pointer events, not HTML drag and drop: the
  // desktop webview hands HTML drags to the native file-drop handler on Windows, so
  // rows could not be dropped anywhere there.
  const listRef = useRef<HTMLDivElement>(null);
  const [drag, setDrag] = useState<RowDrag | null>(null);
  // Cancels a drag in progress; called if the view goes away mid-drag (a view shortcut).
  const cancelDrag = useRef<(() => void) | null>(null);
  useEffect(() => () => cancelDrag.current?.(), []);
  const startDrag = (i: number, e: React.PointerEvent) => {
    if (e.button !== 0) return;
    const list = listRef.current;
    const scroller = list?.parentElement;
    if (!list || !scroller) return;
    e.preventDefault();
    const count = items.length;
    const from = withWholeBlocks(sel.includes(i) ? sel.filter((k) => k > 0) : [i], blocks);
    if (!sel.includes(i)) {
      setSel(from);
      s.set({ selectedWp: i });
      anchor.current = i;
    }
    const start = { x: e.clientX, y: e.clientY };
    let ptr = start;
    // A click on the grip is not a drag: nothing moves until the pointer has.
    let moved = false;
    let state: RowDrag = { from, gap: from[0], lineY: null, home: false, ...ptr };
    const compute = () => {
      const rows = [...list.querySelectorAll<HTMLElement>("[data-row]")];
      const top = list.getBoundingClientRect().top;
      // Under the last one drawn: of a long table that needn't be the last row.
      const end = Number(rows[rows.length - 1]?.dataset.row ?? count - 1);
      const last = blockAt(blocks, end);
      let gap = last ? last.start + last.count : end + 1;
      let line: number | null = rows.length ? rows[rows.length - 1].getBoundingClientRect().bottom - top : null;
      for (const r of rows) {
        const b = r.getBoundingClientRect();
        if (ptr.y < b.top + b.height / 2) {
          gap = Number(r.dataset.row);
          line = b.top - top;
          break;
        }
      }
      // Over the first row (a long table draws only the rows in view).
      const home = Number(rows[0]?.dataset.row) === 1 && ptr.y < rows[0].getBoundingClientRect().top;
      gap = gapOutsideBlocks(gap, blocks);
      state = { from, gap, lineY: movedTo(count, from, gap) ? line : null, home, ...ptr };
      setDrag(state);
    };
    // Scroll the list while the pointer is near its top or bottom edge.
    let raf = 0;
    const tick = () => {
      const r = scroller.getBoundingClientRect();
      const edge = 32;
      const head = 24; // sticky column header
      let dy = 0;
      if (!moved) dy = 0;
      else if (ptr.y < r.top + head + edge) dy = -Math.min(16, Math.ceil((r.top + head + edge - ptr.y) / 3));
      else if (ptr.y > r.bottom - edge) dy = Math.min(16, Math.ceil((ptr.y - (r.bottom - edge)) / 3));
      if (dy) {
        const before = scroller.scrollTop;
        scroller.scrollTop += dy;
        if (scroller.scrollTop !== before) compute();
      }
      raf = requestAnimationFrame(tick);
    };
    const body = document.body.style;
    const prevCursor = body.cursor;
    const prevSelect = body.userSelect;
    body.cursor = "grabbing";
    body.userSelect = "none";
    const end = (drop: boolean) => {
      cancelAnimationFrame(raf);
      cancelDrag.current = null;
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("blur", onCancel);
      body.cursor = prevCursor;
      body.userSelect = prevSelect;
      setDrag(null);
      // Over Home the drop is refused (the chip said so), and a plain click moves nothing.
      if (!drop || !moved || state.home) return;
      // The mission could have changed under the drag (a marker dragged, a download).
      const cur = useApp.getState().mission;
      if (cur.length !== count) return;
      const to = movedTo(count, from, state.gap);
      if (to) update(moveRows(cur, from, state.gap), to);
    };
    const onMove = (ev: PointerEvent) => {
      ptr = { x: ev.clientX, y: ev.clientY };
      if (!moved && Math.hypot(ptr.x - start.x, ptr.y - start.y) < 4) return;
      moved = true;
      compute();
    };
    const onUp = () => end(true);
    const onCancel = () => end(false);
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key !== "Escape") return;
      ev.preventDefault();
      ev.stopPropagation();
      end(false);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("blur", onCancel);
    cancelDrag.current = onCancel;
    raf = requestAnimationFrame(tick);
  };
  const dragging = new Set(drag?.from ?? []);
  const selected = useMemo(() => new Set(sel), [sel]);
  const showProfile = useProfilePrefs((p) => p.show);

  const roomy = usePlanRoomy();
  const swipes = usePlanSwipes();
  const table = s.settings.planMode === "table";
  // One thing beside the map's points at a time: a tool's own card, or a drawing, comes first.
  // Only whether they are open: their shape changes with every step of a corner being dragged.
  const [drawn, survey, landing, delivery] = [useDraw((d) => d.job !== null), useSurvey((x) => x.shape !== null), useLanding((x) => x.pattern !== null), useDelivery((x) => x.delivery !== null)];
  const busy = !!(drawn || survey || landing || delivery);
  // A tool left half drawn goes away with the page.
  useEffect(() => () => void cancelDraw(), []);
  const libraryName = useLibrary((l) => l.current?.name);
  const clearPlan = () => {
    s.set({ mission: [], missionDirty: true, selectedWp: null });
    setSel([]);
    leaveLibraryMission();
  };
  const pick = (i: number) => {
    setSel(withWholeBlocks([i], blocks));
    s.set({ selectedWp: i });
  };
  const wpAlt = newWaypointAlt(s.settings, firmware, vehicleClass);
  const command = (i: number, c: number) => update(items.map((x, j) => (j === i ? changeCommand(items, i, c, wpAlt, prevPos(items, i) ?? planCenter(), firmware) : x)));
  const speedTo = (i: number, v: number) => {
    const plane = s.profile ? s.profile.commands.speed === "air" : vehicleClass === "plane";
    const r = withSpeedOn(items, i, v, plane ? 0 : 1);
    update(r.items, [r.row]);
  };
  // The rows as the table shows them: a delivery is one line, its own rows (changed with its card) only when opened.
  const shownRows = useMemo(() => {
    const out: { i: number; group?: boolean }[] = [];
    for (let i = 1; i < items.length; i++) {
      const blk = blockAt(blocks, i);
      if (blk?.start === i) out.push({ i, group: true });
      if (!blk || openBlocks.has(blockKey(blk))) out.push({ i });
    }
    return out;
  }, [items, blocks, openBlocks]);
  const rowWin = useRowWindow(shownRows.length);
  // The rows get the same functions every time, so only a row that changed is drawn again.
  const latest = useRef<RowActs>(null!);
  latest.current = {
    select,
    patch,
    command,
    insert: insertAfter,
    remove: (i) => update(removeRows(items, [i]), []),
    grip: startDrag,
  };
  const [rowActs] = useState<RowActs>(() => ({
    select: (i, e) => latest.current.select(i, e),
    patch: (i, p) => latest.current.patch(i, p),
    command: (i, c) => latest.current.command(i, c),
    insert: (i) => latest.current.insert(i),
    remove: (i) => latest.current.remove(i),
    grip: (i, e) => latest.current.grip(i, e),
  }));
  const bulk = sel.length > 1 && sel.some((k) => !blockAt(blocks, k)) && (
    <BulkBar key={sel.join()} items={items} sel={sel.filter((k) => !blockAt(blocks, k))} count={sel.length} onApply={(next) => update(next)} onDelete={removeSel} />
  );
  const readWrite = (
    <>
      <button className="btn h-6 px-2 shrink-0" onClick={download} disabled={!s.vehicleSeen} title={t("plan.download")}>
        <Download size={13} /> <span className="max-lg:hidden">{t("plan.read")}</span>
      </button>
      <button className="btn btn-primary h-6 px-2 shrink-0" onClick={upload} disabled={!s.vehicleSeen || writing} title={t("plan.upload")} data-testid="plan-write">
        {writing ? <Loader2 size={13} className="animate-spin" /> : <Upload size={13} />} <span className="max-lg:hidden">{t("plan.write")}</span>
      </button>
    </>
  );
  const addMenu = <AddMenu inav={firmware === "inav"} onTakeoff={addTakeoff} onCommand={addCommand} />;

  /** Every row with all its values: under the full layout's Table tab, and in the dock of a small window. */
  const rows = (
    <div className="flex-1 overflow-auto min-h-0" ref={rowWin.scroller}>
      <div ref={listRef} className="min-w-[1100px] relative">
        <div className="grid gap-1 px-2 py-1 text-[10.5px] text-dim border-b border-line sticky top-0 bg-panel z-10" style={{ gridTemplateColumns: COLS }}>
          <span />
          <span>#</span>
          <span>{t("plan.command")}</span>
          {[0, 1, 2, 3].map((k) => (
            <span key={k} className="text-end truncate" title={pdef?.params[k] ? t(`plan.p.${pdef.params[k]!.key}`) : undefined}>
              {pdef?.params[k] ? t(`plan.p.${pdef.params[k]!.key}`) : `P${k + 1}`}
            </span>
          ))}
          <span className="text-end">{pdef?.p5 ? t(`plan.p.${pdef.p5.key}`) : t("plan.lat")}</span>
          <span className="text-end">{t("plan.lon")}</span>
          <span className="text-end">
            {t("plan.alt")} ({unitOf("alt")})
          </span>
          <span>{t("plan.frameCol")}</span>
          <span className="text-end">{t("plan.dist")}</span>
          <span className="text-end">{t("plan.grad")}</span>
          <span className="text-end">{t("plan.az")}</span>
          <span className="text-end">{t("plan.eta")}</span>
          <span />
        </div>
        {items.length === 0 && <p className="p-3 text-sm text-dim">{t("plan.hint")}</p>}
        {items.length > 0 && <HomeRow it={items[0]} blocked={!!drag?.home} onInsert={() => insertAfter(0)} />}
        {/* Only the rows in view (and some around them): a survey can have thousands. */}
        <div ref={rowWin.box} style={{ paddingTop: rowWin.above, paddingBottom: rowWin.below }}>
          {shownRows.slice(rowWin.from, rowWin.to).map(({ i, group }) => {
            const blk = blockAt(blocks, i);
            if (group && blk)
              return (
                <DeliveryRow
                  key={`d${i}`}
                  found={blk}
                  index={blocks.indexOf(blk)}
                  legs={L}
                  items={items}
                  cols={COLS}
                  selected={selected.has(i)}
                  expanded={openBlocks.has(blockKey(blk))}
                  onToggle={() => setOpenBlocks((o) => {
                    const n = new Set(o);
                    const k = blockKey(blk);
                    if (n.has(k)) n.delete(k);
                    else n.add(k);
                    return n;
                  })}
                  onSelect={(e) => select(i, e)}
                  onInsert={() => insertAfter(i)}
                  onDelete={() => update(removeRows(items, withWholeBlocks([i], blocks)), [])}
                  dragging={dragging.has(i)}
                  onGripDown={(e) => startDrag(i, e)}
                />
              );
            return <Row key={i} i={i} it={items[i]} leg={L[i]} selected={selected.has(i)} act={rowActs} dragging={dragging.has(i)} inner={!!blk} />;
          })}
        </div>
        {drag && drag.lineY !== null && !drag.home && (
          <div className="absolute start-0 end-0 h-0.5 -mt-px bg-primary pointer-events-none z-20" style={{ top: drag.lineY }}>
            <span className="absolute -start-px -top-[3px] w-2 h-2 rounded-full bg-primary" />
          </div>
        )}
      </div>
    </div>
  );
  const rowTools = (
    <>
      <button className="btn btn-ghost h-6 w-6 p-0 shrink-0" disabled={!sel.length} onClick={() => nudge(-1)} title={t("plan.moveUp")}>
        <ArrowUp size={13} />
      </button>
      <button className="btn btn-ghost h-6 w-6 p-0 shrink-0" disabled={!sel.length} onClick={() => nudge(1)} title={t("plan.moveDown")}>
        <ArrowDown size={13} />
      </button>
      <button className="btn btn-ghost h-6 w-6 p-0 shrink-0 text-bad" disabled={!sel.length} onClick={removeSel} title={t("plan.deleteSelected")}>
        <X size={14} />
      </button>
    </>
  );
  const clearButton = (
    <button className="btn btn-ghost h-6 w-6 p-0 shrink-0 text-bad" title={t("plan.clearLocal")} onClick={clearPlan} disabled={!items.length}>
      <Trash2 size={13} />
    </button>
  );
  const lead = (
    <>
      <HeightTableSwitch />
      <PlanNumbers />
      {addMenu}
      {clearButton}
    </>
  );
  const geoCount = useGeo((g) => (g.layer === "fence" ? g.zones.length : g.layer === "rally" ? g.rally.length : -1));
  // Without a zone or rally point there is only one line to read: the map keeps the room.
  const bottomH = geoCount === 0 ? "40px" : `min(${s.settings.profileH}px, 100vh - 300px)`;

  return (
    <div className="absolute inset-0">
      {/* The same box in both layouts, so the map stays as it is when switching between them. */}
      <div
        className="absolute start-0 isolate"
        style={
          roomy
            ? ({ top: BAR_H, insetInlineEnd: 0, bottom: bottomH, "--plan-tools-w": `${PLAN_TOOLS_W}px` } as CSSProperties)
            : { top: 0, insetInlineEnd: 0, bottom: h }
        }
      >
        {/* The map itself never mirrors, but the tools do: in Arabic and Hebrew they stand over the map's right edge, where its buttons are. */}
        <div className="absolute inset-0" dir="ltr" style={roomy && isRtl(i18n.language) ? toolsAtTheRight : undefined}>
          <FlyMap editable />
        </div>
        <RecoveryCard />
        {layer === "mission" && <SurveyPanel sel={sel} />}
        {layer === "mission" && <LandingPanel />}
        {layer === "mission" && <DeliveryPanel />}
        {layer === "mission" && <FleetMissionPanel />}
        {layer === "mission" && <MissionLibraryPanel plan={planNow} onOpen={(r) => apply(r)} />}
        <ImportPanel />
        <PreviewBar />
        <MapHint />
        {layer === "mission" && !busy && sel.length === 1 && sel[0] > 0 && !blockAt(blocks, sel[0]) && (
          <PointCard
            i={sel[0]}
            items={items}
            onPatch={patch}
            onCommand={command}
            onSpeed={speedTo}
            onInsert={insertAfter}
            onDelete={(i) => update(removeRows(items, [i]), [])}
            onNudge={nudge}
          />
        )}
        {roomy && <MapTools />}
        {roomy && statsOpen && layer === "mission" && (
          <div className="absolute inset-x-0 bottom-0 z-650 border-t border-line shadow-2xl max-h-full overflow-y-auto">
            <MissionStatsPanel />
          </div>
        )}
      </div>
      {roomy && (
        <PlanPopDown.Provider value={true}>
          <header className="absolute inset-x-0 top-0 z-20 pe-2.5 ps-3 bg-panel border-b border-line flex items-center gap-1.5 text-xs whitespace-nowrap [&_.btn]:h-7 [&_.btn]:min-w-7 [&_.btn]:rounded-md" style={{ height: BAR_H }}>
            <button className="btn btn-ghost !px-2 -ms-1 shrink min-w-0 text-fg" onClick={toggleLibrary} title={t("planList.libraryHint")} data-testid="plan-name">
              <b className="text-[14.5px] font-semibold truncate max-w-[220px]">{libraryName ?? t("planList.untitled")}</b>
              <ChevronDown size={14} className="text-dim shrink-0" />
            </button>
            {layer !== "mission" ? (
              <GeoToolbar layer={layer} undo={<UndoRedo />} />
            ) : (
              <>
                <PlanSyncChip />
                <Px4Needs />
                <TakeoffNeeded />
                <TerrainCheck />
                <AirspaceCheck />
                <PlanTools items={items} onLoad={load} onSave={save} showProfile={showProfile} />
                <Sep />
                <UndoRedo />
                <Sep />
                {readWrite}
              </>
            )}
          </header>
        </PlanPopDown.Provider>
      )}
      {roomy && (
        <section className="absolute inset-x-0 bottom-0 z-10 bg-panel border-t border-line flex flex-col" style={{ height: bottomH }}>
          {geoCount !== 0 && <ResizeHandle height={s.settings.profileH} onChange={(v) => s.setSettings({ profileH: v })} />}
          {layer !== "mission" ? (
            <GeoList layer={layer} />
          ) : table ? (
            <>
              <div className="flex items-center gap-3 ps-3 pe-4 pt-2 pb-1.5 text-xs whitespace-nowrap shrink-0 border-b border-line">
                {lead}
                <span className="flex-1" />
                {rowTools}
              </div>
              {bulk}
              {rows}
            </>
          ) : (
            <>
              {bulk}
              <HeightProfile onSelect={pick} onOpen={openPoint} lead={lead} empty={<EmptyPlan />} />
            </>
          )}
          {drag && <DragChip drag={drag} items={items} />}
        </section>
      )}
      {/* The mission dock spans the whole window, in front of the drawers (see planDock.ts). */}
      {root &&
        !roomy &&
        createPortal(
          <section className="absolute start-[52px] end-0 z-45 bg-panel border-t border-line flex flex-col" style={{ height: h, bottom: `calc(${replayBarH}px + var(--status-h))` }}>
            {open && <ResizeHandle height={height} onChange={(v) => s.setSettings({ planH: v })} />}
            {/* toolbar */}
            {/* A phone has no room for all of it: what matters most comes first, the rest is a swipe away. */}
            <div className={`flex items-center gap-1 px-2 shrink-0 border-b border-line text-xs whitespace-nowrap ${swipes ? "overflow-x-auto [scrollbar-width:none] [&>*]:shrink-0" : ""}`} style={{ height: PLAN_HEADER_H }}>
              <button className="btn btn-ghost h-6 w-6 p-0" onClick={() => s.setSettings({ planOpen: !open })} title={t(open ? "plan.collapse" : "plan.expand")}>
                {open ? <ChevronDown size={14} /> : <ChevronUp size={14} />}
              </button>
              <LayerSwitch />
              {!swipes && <UndoRedo />}
              {layer !== "mission" ? (
                <>
                  <GeoToolbar layer={layer} />
                  {swipes && <UndoRedo />}
                </>
              ) : (
                <>
              {swipes && readWrite}
              {!swipes && <PlanSyncChip />}
              <Px4Needs />
              <TakeoffNeeded />
              <TerrainCheck />
              <AirspaceCheck />
              {!swipes && readWrite}
              {addMenu}
              {swipes && (
                <>
                  <UndoRedo />
                  <PlanSyncChip />
                </>
              )}
              <Sep />
              {/* The row tools always stay: the tools after them fold into "⋯" when the window is narrow.
                  A phone starts with the table closed, and has no room for them beside it. */}
              {(open || !swipes) && rowTools}
              <Sep />
              <PlanTools items={items} onLoad={load} onSave={save} showProfile={showProfile} />
              {/* A rover or boat ignores waypoint altitude: its new waypoints go in at 0, so there is no height or frame to pick. */}
              {!surface && (
                <>
                  {/* Narrow windows have no room for what new waypoints get: the bar on the map sets the same. */}
                  <label className="flex items-center gap-1 text-dim shrink-0 max-[1240px]:hidden">
                    <span>{t("plan.defaultAlt")}</span>
                    <NumInput className="w-12" dim="alt" digits={1} value={wpAlt} onCommit={(v) => s.setSettings(setNewWaypointAlt(v, firmware, vehicleClass))} />
                    {unitOf("alt")}
                  </label>
                  <select className="input h-6 px-1 text-xs shrink-0 max-[1240px]:hidden" value={defaultFrameFor(s.settings.defaultFrame, firmware)} onChange={(e) => s.setSettings({ defaultFrame: Number(e.target.value) })} title={t("plan.defaultFrame")}>
                    {framesFor(firmware).map((f) => (
                      <option key={f.id} value={f.id}>
                        {t(f.key)}
                      </option>
                    ))}
                  </select>
                </>
              )}
              <label className="flex items-center gap-1 text-dim shrink-0 max-[1240px]:hidden" title={t("planner.speedHelp")}>
                <span>{t("planner.speed")}</span>
                <NumInput className="w-10" dim="speed" digits={1} value={s.settings.planSpeed} onCommit={(v) => v > 0 && s.setSettings({ planSpeed: v })} />
                {unitOf("speed")}
              </label>
              <Sep />
              <StatsSummary onOpen={() => !open && s.setSettings({ planOpen: true })} />
              {clearButton}
                </>
              )}
            </div>

            {open && layer !== "mission" && <GeoList layer={layer} />}
            {open && layer === "mission" && (
              <>
                {statsOpen && <MissionStatsPanel />}
                {showProfile && (
                  <TerrainProfile
                    items={items}
                    onSelect={pick}
                  />
                )}
                {bulk}
                {rows}
              </>
            )}
            {drag && <DragChip drag={drag} items={items} />}
          </section>,
          root,
        )}
    </div>
  );
}

/** What stands under the map: the route's height over the ground, or every row with all its values. */
function HeightTableSwitch() {
  const { t } = useTranslation();
  const table = useApp((s) => s.settings.planMode === "table");
  const set = useApp((s) => s.setSettings);
  return (
    <div className="seg seg-quiet" role="tablist">
      <button role="tab" data-on={!table} aria-selected={!table} onClick={() => set({ planMode: "height" })} title={t("planList.height.title")} data-testid="plan-mode-height">
        {t("planList.heightTab")}
      </button>
      <button role="tab" data-on={table} aria-selected={table} onClick={() => set({ planMode: "table" })} title={t("planList.tableHint")} data-testid="plan-mode-table">
        {t("planList.table")}
      </button>
    </div>
  );
}

/** Under the map while the plan is empty: how to begin. */
function EmptyPlan() {
  const { t } = useTranslation();
  return (
    <div className="absolute inset-0 grid place-items-center overflow-hidden px-6" dir={document.documentElement.dir}>
      <div className="text-center flex flex-col items-center gap-1.5">
        <b className="text-[15px] font-semibold">{t("planList.emptyTitle")}</b>
        <p className="text-[13px] text-muted leading-relaxed max-w-[520px]">{t("planList.emptyText")}</p>
        <button className="btn h-8 px-3.5 mt-1.5" onClick={toggleLibrary}>
          <FolderOpen size={14} /> {t("planList.open")}
        </button>
      </div>
    </div>
  );
}

/** Follows the pointer during a row drag: what is moving, or why it can't go there. */
function DragChip({ drag, items }: { drag: RowDrag; items: MissionItem[] }) {
  const { t } = useTranslation();
  const one = drag.from.length === 1 ? items[drag.from[0]] : undefined;
  const def = one ? commandDef(one.command) : undefined;
  const label = drag.home
    ? t("plan.dragHomeFirst")
    : one
      ? `${drag.from[0]} · ${def ? t(`plan.cmdName.${def.name}`, { defaultValue: def.name }) : t("plan.cmd.other", { id: one.command })}`
      : t("plan.dragging", { count: drag.from.length });
  return (
    <div
      className={`fixed z-2000 pointer-events-none px-2 py-0.5 rounded text-xs shadow-lg border ${drag.home ? "bg-panel border-warn text-warn" : "bg-raised border-primary text-fg"}`}
      style={{ left: drag.x + 14, top: drag.y + 12 }}
    >
      {label}
    </div>
  );
}

/** "Cache this mission": an offline area over the mission, ready to download. The dot shows how much is cached. */
function useMissionCacheAction() {
  const { t } = useTranslation();
  const cache = useMissionCache();
  const mission = useApp((s) => s.mission);
  const has = missionBounds(mission) !== null;
  const dot = cache.level === "cached" ? "bg-ok" : cache.level === "partial" ? "bg-warn" : "";
  const title = [t("plan.cacheMission.hint"), cache.level !== "none" ? t(`map.offline.missionLevel.${cache.level}`) : ""].filter(Boolean).join("\n");
  const run = () => draftMissionArea(useApp.getState().mission, t("plan.cacheMission.name", { count: Math.max(0, mission.length - 1) }));
  return { disabled: !has || !inTauri, dot, title, run };
}

function MissionCacheButton({ a }: { a: ReturnType<typeof useMissionCacheAction> }) {
  return (
    <button className="btn btn-ghost h-6 px-1.5 relative" disabled={a.disabled} title={a.title} onClick={a.run}>
      <CloudDownload size={13} />
      {a.dot && <i className={`absolute top-0.5 end-0.5 w-1.5 h-1.5 rounded-full ${a.dot}`} />}
    </button>
  );
}

/** Imported map overlays: show, hide or remove each. */
function OverlaysList() {
  const { t } = useTranslation();
  const overlays = useOverlays((o) => o.overlays);
  return (
    <>
      <div className="px-2 pb-1 text-dim">{t("planImport.overlays")}</div>
      {overlays.map((o) => (
        <div key={o.id} className="flex items-center gap-1.5 px-2 py-0.5 hover:bg-raised/50">
          <button className="text-dim hover:text-fg" onClick={() => useOverlays.getState().toggle(o.id)} title={t(o.visible ? "planImport.hide" : "planImport.show")}>
            {o.visible ? <Eye size={12} /> : <EyeOff size={12} />}
          </button>
          <span className={`truncate flex-1 ${o.visible ? "" : "text-dim"}`} title={o.name}>
            {o.name}
          </span>
          <button className="text-dim hover:text-bad" onClick={() => useOverlays.getState().remove(o.id)} title={t("common.delete")}>
            <X size={12} />
          </button>
        </div>
      ))}
    </>
  );
}

function OverlaysButton() {
  const { t } = useTranslation();
  const count = useOverlays((o) => o.overlays.length);
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLSpanElement>(null);
  const r = open ? ref.current?.getBoundingClientRect() : undefined;
  const down = useContext(PlanPopDown);
  return (
    <span ref={ref} className="relative">
      <button className={`btn btn-ghost h-6 px-1.5 ${open ? "text-primary" : ""}`} onClick={() => setOpen(!open)} title={t("planImport.overlays")}>
        <Layers size={13} />
        <span className="num">{count}</span>
      </button>
      {/* Fixed, so the tool row's clipping doesn't cut it off. */}
      {open && r && (
        <div className="fixed z-800 w-[240px] panel bg-panel shadow-xl py-1 overflow-y-auto" style={{ left: r.left, ...popStyle(down, r) }} onMouseLeave={() => setOpen(false)}>
          <OverlaysList />
        </div>
      )}
    </span>
  );
}

/**
 * The Plan toolbar's file, sharing and view tools. They fill the room the row has; what doesn't
 * fit moves into the "⋯" menu (see OverflowRow), so it never pushes the rest of the row away.
 */
function PlanTools({ items, onLoad, onSave, showProfile }: { items: MissionItem[]; onLoad: () => void; onSave: () => void; showProfile: boolean }) {
  const { t } = useTranslation();
  const inList = useContext(PlanPopDown);
  const fleet = useFleetMissionAction();
  const previewOpen = usePreview((p) => p.open);
  const libraryOpen = useLibrary((l) => l.open);
  const overlays = useOverlays((o) => o.overlays.length);
  const cache = useMissionCacheAction();
  const short = items.length < 2;
  const toggleProfile = () => useProfilePrefs.getState().set({ show: !showProfile });
  const firmware = useApp((s) => (s.vehicleSeen ? s.t?.firmware : undefined));
  const armed = useApp((s) => !!s.t?.armed);
  // INAV has no message that empties its plan.
  const canErase = !!firmware && firmware !== "inav";
  const eraseTitle = armed ? t("setup.disarmFirst") : t("plan.erase");
  const flySim = () => flyPlanInSim(ensureHome(items));
  const list: OverflowItem[] = [
    {
      id: "fleet",
      node: <FleetMissionButton />,
      menu: <MenuRow icon={<Users size={13} />} label={t("fleetMission.button")} title={fleet.title} disabled={fleet.disabled} active={fleet.open} onClick={fleet.toggle} />,
    },
    // Phones and tablets can't run the simulator.
    ...(isMobile ? [] : [{
      id: "sim",
      node: (
        <button className="btn h-6 px-2" onClick={flySim} disabled={short} title={t("sim.flyPlanHint")} data-testid="plan-fly-sim">
          <FlaskConical size={13} /> {t("sim.flyPlan")}
        </button>
      ),
      menu: <MenuRow icon={<FlaskConical size={13} />} label={t("sim.flyPlan")} title={t("sim.flyPlanHint")} disabled={short} onClick={flySim} />,
    }]),
    {
      id: "preview",
      node: <PreviewButton disabled={short} />,
      menu: <MenuRow icon={<Clapperboard size={13} />} label={t("preview.button")} title={t("preview.hint")} disabled={short && !previewOpen} active={previewOpen} onClick={() => openPreview(!previewOpen)} />,
    },
    {
      id: "open",
      sep: true,
      node: (
        <button className="btn btn-ghost h-6 px-1.5" onClick={onLoad} title={t("planImport.openHint")}>
          <FolderOpen size={13} />
        </button>
      ),
      menu: <MenuRow icon={<FolderOpen size={13} />} label={t("plan.openFile")} title={t("planImport.openHint")} onClick={onLoad} />,
    },
    {
      id: "save",
      node: (
        <button className="btn btn-ghost h-6 px-1.5" onClick={onSave} disabled={!items.length} title={t("plan.save")}>
          <Save size={13} />
        </button>
      ),
      menu: <MenuRow icon={<Save size={13} />} label={t("plan.save")} disabled={!items.length} onClick={onSave} />,
    },
    {
      id: "library",
      node: <MissionLibraryButton />,
      menu: <MenuRow icon={<LibraryIcon size={13} />} label={t("missionLibrary.button")} title={t("missionLibrary.buttonTitle")} active={libraryOpen} onClick={toggleLibrary} />,
    },
    {
      id: "profile",
      node: (
        <button className={`btn btn-ghost h-6 px-1.5 ${showProfile ? "text-primary" : ""}`} onClick={toggleProfile} title={t("profile.toggle")}>
          <Mountain size={13} />
        </button>
      ),
      menu: <MenuRow icon={<Mountain size={13} />} label={t("profile.toggle")} active={showProfile} onClick={toggleProfile} />,
    },
    ...(overlays ? [{ id: "overlays", node: <OverlaysButton />, menu: <OverlaysList /> }] : []),
    {
      id: "cache",
      node: <MissionCacheButton a={cache} />,
      menu: <MenuRow icon={<CloudDownload size={13} />} label={t("plan.cacheShort")} title={cache.title} disabled={cache.disabled} onClick={cache.run} />,
    },
    {
      id: "erase",
      node: (
        <button className="btn btn-ghost h-6 px-1.5" onClick={() => void erasePlan()} disabled={!canErase || armed} title={eraseTitle} data-testid="plan-erase">
          <Eraser size={13} />
        </button>
      ),
      menu: <MenuRow icon={<Eraser size={13} />} label={t("plan.erase")} title={eraseTitle} disabled={!canErase || armed} onClick={() => void erasePlan()} />,
    },
  ];
  // In the List layout the height profile is always there.
  return inList ? <OverflowRow items={list.filter((x) => x.id !== "profile")} className="justify-end" /> : <OverflowRow items={list} />;
}

export function Sep() {
  return <span className="w-px h-4 bg-line mx-1" />;
}

function ResizeHandle({ height, onChange }: { height: number; onChange: (h: number) => void }) {
  const [active, setActive] = useState(false);
  const onDown = (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    setActive(true);
    document.body.style.cursor = "row-resize";
    const y0 = e.clientY;
    const h0 = height;
    const parent = (e.currentTarget as HTMLElement).closest("section")?.parentElement;
    const max = (parent?.clientHeight ?? 800) - 160; // leave room for the top bar and some map
    const move = (ev: PointerEvent) => onChange(Math.round(Math.min(max, Math.max(120, h0 + (y0 - ev.clientY)))));
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      document.body.style.cursor = "";
      setActive(false);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };
  return (
    <div className="resize-edge top-[-6px] z-20" data-axis="y" data-active={active ? "" : undefined} onPointerDown={onDown}>
      <ResizeGrip />
    </div>
  );
}

/** A number field that commits on Enter or blur, so typing doesn't thrash the map. */
export function NumInput({
  value: si,
  onCommit: commitSi,
  className = "",
  disabled,
  title,
  digits = 4,
  dim,
  onEmpty,
  locked = false,
  placeholder,
}: {
  /** null or NaN: not set, an empty field. */
  value: number | null;
  /** May leave the value as it is, or take another one: the field shows what it is then. */
  onCommit: (v: number) => void;
  className?: string;
  disabled?: boolean;
  title?: string;
  digits?: number;
  /** Show and type the value in the user's units (it stays SI in the mission). */
  dim?: Dim;
  /** Emptying the field commits this; without it the old value comes back. */
  onEmpty?: () => void;
  /** Shown but not editable (and skipped by Tab). */
  locked?: boolean;
  /** Shown while the field is empty. */
  placeholder?: string;
}) {
  useUnits((u) => (dim ? u[dim] : "")); // re-render on a unit change
  const value = dim && si !== null ? toDisplay(dim, si) : si;
  const onCommit = (v: number) => {
    // First back to the old value: when that doesn't change, nothing else would.
    setText(shown);
    commitSi(dim ? fromDisplay(dim, v) : v);
  };
  const shown = fieldText(value, digits);
  const [text, setText] = useState(shown);
  useEffect(() => setText(shown), [shown]);
  const commit = () => {
    const v = dim ? parseMeasureText(text) : parseNumberText(text);
    if (text.trim() === "" && onEmpty && shown !== "") onEmpty();
    else if (v === null) setText(shown);
    else if (v !== value) onCommit(v);
  };
  const keys = useFieldKeys(commit, () => setText(shown));
  return (
    <input
      className={`input h-6 px-1 num text-end text-xs ${className}`}
      value={disabled ? "" : text}
      disabled={disabled}
      readOnly={locked}
      tabIndex={locked ? -1 : undefined}
      title={title}
      placeholder={placeholder}
      onChange={(e) => setText(e.target.value)}
      onFocus={(e) => e.target.select()}
      {...keys}
    />
  );
}

let optionsFor: { commands: ReturnType<typeof commandsFor>; t: TFunction; list: React.ReactNode } | null = null;
/** The command menu's options: the same for every row, so worked out once. */
function commandOptions(commands: ReturnType<typeof commandsFor>, t: TFunction) {
  if (optionsFor?.commands !== commands || optionsFor.t !== t)
    optionsFor = {
      commands,
      t,
      list: CATEGORIES.map((cat) => (
        <optgroup key={cat} label={t(`plan.cat.${cat}`)}>
          {commands.filter((c) => c.cat === cat && !c.old).map((c) => (
            <option key={c.id} value={c.id}>
              {t(`plan.cmdName.${c.name}`, { defaultValue: c.name })}
            </option>
          ))}
        </optgroup>
      )),
    };
  return optionsFor.list;
}

/** `value` null: several rows with different commands; picking any one sets them all. */
export function CommandSelect({ value, onChange, className = "", locked = false }: { value: number | null; onChange: (c: number) => void; className?: string; locked?: boolean }) {
  const { t } = useTranslation();
  const firmware = useApp((a) => a.t?.firmware);
  const commands = commandsFor(firmware);
  const known = value === null || !!commandDef(value, firmware);
  // A command this vehicle can't fly (a plan made for another autopilot): named, and marked.
  const other = value === null ? undefined : commandDef(value);
  return (
    <select className={`input h-6 px-1 text-xs ${className} ${known ? "" : "text-warn"}`} value={value ?? ""} disabled={locked} onChange={(e) => e.target.value !== "" && onChange(Number(e.target.value))}>
      {value === null && <option value="">—</option>}
      {value !== null && !known && (
        <option value={value}>
          {other && firmware === "inav"
            ? t("plan.cmd.notOnInav", { name: t(`plan.cmdName.${other.name}`, { defaultValue: other.name }) })
            : t("plan.cmd.other", { id: value })}
        </option>
      )}
      {known && other?.old && <option value={other.id}>{t(`plan.cmdName.${other.name}`, { defaultValue: other.name })}</option>}
      {commandOptions(commands, t)}
    </select>
  );
}

/** What a row of the table can do, by row number. */
interface RowActs {
  select: (i: number, e: React.MouseEvent) => void;
  patch: (i: number, p: Partial<MissionItem>) => void;
  command: (i: number, c: number) => void;
  insert: (i: number) => void;
  remove: (i: number) => void;
  grip: (i: number, e: React.PointerEvent) => void;
}

interface RowProps {
  i: number;
  it: MissionItem;
  leg: ReturnType<typeof legs>[number];
  selected: boolean;
  act: RowActs;
  /** This row is being dragged. */
  dragging: boolean;
  /** One of a delivery's own rows: shown for reference, changed with the delivery card. */
  inner?: boolean;
}

const Row = memo(function Row({ i, it, leg, selected, act, dragging, inner = false }: RowProps) {
  const onSelect = act.select;
  const onPatch = (p: Partial<MissionItem>) => !inner && act.patch(i, p);
  useUnits((u) => `${u.dist}${u.alt}${u.speed}`); // re-render on a unit change
  const { t } = useTranslation();
  const firmware = useApp((a) => a.t?.firmware);
  const def = commandDef(it.command, firmware) ?? commandDef(it.command);
  const frames = framesFor(firmware);
  const noPos = missingPosition(it);
  const hasPos = def ? def.pos : it.frame !== 2;
  const hasAlt = usesAlt(it);
  const pkeys = ["param1", "param2", "param3", "param4"] as const;
  // The leg into this row comes too close to the ground or buildings.
  // Not on a rover or boat: it drives on the ground or water, whatever the row's altitude says.
  const surface = useSurfaceVehicle();
  const low = useLowLegs((s) => (surface ? undefined : lowLegAt(s.legs, i)));
  return (
    <div
      data-row={inner ? undefined : i}
      data-inner-row={inner ? i : undefined}
      title={inner ? t("delivery.table.innerHint") : undefined}
      onMouseDown={(e) => {
        if (!(e.target as HTMLElement).closest("input, select, button")) onSelect(i, e);
        else if (!selected) onSelect(i, e);
      }}
      className={`grid gap-1 px-2 py-[3px] items-center border-b border-line/50 text-xs ${selected ? "bg-raised shadow-[inset_3px_0_var(--route)]" : "hover:bg-raised/50"} ${
        dragging ? "opacity-40" : ""
      } ${inner ? "[&_input]:pointer-events-none [&_input]:opacity-70 bg-primary/[0.04]" : ""}`}
      style={{ gridTemplateColumns: COLS }}
    >
      {inner ? (
        <span className="self-stretch border-s-2 border-primary/50 ms-2" />
      ) : (
        <span onPointerDown={(e) => act.grip(i, e)} className="text-dim hover:text-fg cursor-grab touch-none self-stretch flex items-center justify-center" title={t("plan.dragRow")}>
          <GripVertical size={12} />
        </span>
      )}
      <span className="num text-muted">{i}</span>
      <div className="relative min-w-0">
        {/* The badge has its own room: over the name it would lose its minus, and read as so much clear. */}
        <CommandSelect className={`w-full ${low ? "pe-[74px] text-ellipsis" : ""}`} value={it.command} onChange={(c) => act.command(i, c)} locked={inner} />
        {low && (
          <span className={`absolute end-6 top-1/2 -translate-y-1/2 px-1 rounded ${low.clearance < 0 ? "bg-bad/20 text-bad" : "bg-warn/20 text-warn"} text-[10px] num pointer-events-none whitespace-nowrap inline-flex items-center gap-0.5`} title={t("map3d.clearBadgeTitle")}>
            <Mountain size={10} aria-hidden />
            {isolate(`${signedFixed(toDisplay("alt", low.clearance), 0)} ${unitOf("alt")}`)}
          </span>
        )}
      </div>
      {pkeys.map((k, n) => {
        const p = def?.params[n];
        const field = paramField(def, n, firmware);
        return (
          <NumInput
            key={k}
            value={field.show(it[k])}
            onEmpty={field.empty === undefined ? undefined : () => onPatch({ [k]: field.empty } as Partial<MissionItem>)}
            locked={inner}
            disabled={def ? !p : false}
            title={p ? `${t(`plan.p.${p.key}`)}${p.unit ? ` (${p.unit})` : ""}` : undefined}
            onCommit={(v) => onPatch({ [k]: field.store(v) } as Partial<MissionItem>)}
          />
        );
      })}
      {noPos ? (
        <button
          className="col-span-2 h-6 px-1.5 rounded border border-warn/60 bg-warn/10 text-warn text-xs flex items-center justify-center gap-1 hover:bg-warn/20"
          title={t("plan.noPositionHint")}
          onClick={() => {
            const c = planCenter();
            if (c) onPatch({ x: c.lat, y: c.lon });
          }}
        >
          <MapPin size={12} /> {t("plan.noPosition")}
        </button>
      ) : (
        <>
          {def?.p5 ? (
            <NumInput value={it.x} digits={0} locked={inner} title={t(`plan.p.${def.p5.key}`)} onCommit={(v) => onPatch({ x: Math.round(v) })} />
          ) : (
            <NumInput value={it.x} digits={7} locked={inner} disabled={!hasPos} onCommit={(v) => Math.abs(v) <= 90 && onPatch({ x: v })} />
          )}
          <NumInput value={it.y} digits={7} locked={inner} disabled={!hasPos} onCommit={(v) => Math.abs(v) <= 180 && onPatch({ y: v })} />
        </>
      )}
      <NumInput value={it.z} dim="alt" digits={1} locked={inner} disabled={!hasAlt} onCommit={(v) => onPatch({ z: v })} />
      {hasAlt ? (
        <select className="input h-6 px-1 text-xs" value={it.frame} disabled={inner} onChange={(e) => onPatch({ frame: Number(e.target.value) })}>
          {!frames.some((f) => f.id === it.frame) && <option value={it.frame}>{FRAMES.find((f) => f.id === it.frame) ? t(FRAMES.find((f) => f.id === it.frame)!.key) : it.frame}</option>}
          {frames.map((f) => (
            <option key={f.id} value={f.id}>
              {t(f.key)}
            </option>
          ))}
        </select>
      ) : (
        <span />
      )}
      <span className="num text-end text-muted">{leg.dist !== null ? fmtDistance(leg.dist) : ""}</span>
      <span className={`num text-end ${leg.grad !== null && Math.abs(leg.grad) > 30 ? "text-warn" : "text-muted"}`}>{leg.grad !== null ? isolate(`${leg.grad.toFixed(0)}%`) : ""}</span>
      <span className="num text-end text-muted">{leg.az !== null ? isolate(`${leg.az.toFixed(0)}°`) : ""}</span>
      <span className="num text-end text-muted">{fmtDuration(leg.eta)}</span>
      {inner ? (
        <span />
      ) : (
        <span className="flex justify-end gap-0.5">
          <button className="text-dim hover:text-fg" onClick={() => act.insert(i)} title={t("plan.insertAfter")}>
            <Plus size={13} />
          </button>
          <button className="text-dim hover:text-bad" onClick={() => act.remove(i)} title={t("common.delete")}>
            <X size={13} />
          </button>
        </span>
      )}
    </div>
  );
});

function HomeRow({ it, blocked, onInsert }: { it: MissionItem; blocked: boolean; onInsert: () => void }) {
  const { t } = useTranslation();
  // A home row without a spot (planned with no drone): the plan uses the vehicle's home, so show that one.
  const vHome = useApp((a) => (a.t?.has_home ? `${a.t.home_lat},${a.t.home_lon},${a.t.home_alt}` : ""));
  const own = it.x !== 0 || it.y !== 0;
  const [lat, lon, alt] = own ? [it.x, it.y, it.z] : vHome ? vHome.split(",").map(Number) : [NaN, NaN, NaN];
  const shown = Number.isFinite(lat) && Number.isFinite(lon);
  return (
    <div
      className={`grid gap-1 px-2 py-1 items-center border-b border-line/50 text-xs text-muted ${blocked ? "bg-warn/10 shadow-[inset_0_0_0_1px_var(--warn)]" : ""}`}
      style={{ gridTemplateColumns: COLS }}
      title={blocked ? t("plan.dragHomeFirst") : undefined}
    >
      <span />
      <span className="num">H</span>
      <span>{t("plan.home")}</span>
      <span />
      <span />
      <span />
      <span />
      <span className="num text-end">{shown ? lat.toFixed(7) : "—"}</span>
      <span className="num text-end">{shown ? lon.toFixed(7) : "—"}</span>
      <span className="num text-end">{shown ? fmtNum("alt", alt, 1) : "—"}</span>
      <span>{shown ? t("plan.frame.absolute") : ""}</span>
      <span />
      <span />
      <span />
      <span />
      <span className="flex justify-end">
        <button className="text-dim hover:text-fg" onClick={onInsert} title={t("plan.insertAfter")}>
          <Plus size={13} />
        </button>
      </span>
    </div>
  );
}

/** Edit several rows at once: altitude, frame, command, delete. */
function BulkBar({ items, sel, count, onApply, onDelete }: { items: MissionItem[]; sel: number[]; count: number; onApply: (next: MissionItem[]) => void; onDelete: () => void }) {
  const firmware = useApp((a) => a.t?.firmware);
  const wpAlt = useApp((a) => newWaypointAlt(a.settings, a.t?.firmware, a.t?.class));
  const { t } = useTranslation();
  const set = new Set(sel);
  // What the selected rows have now: their height starts from the first with one, never from home's.
  const has = bulkValues(items, sel, firmware);
  const [alt, setAlt] = useState(has.alt ?? 30);
  const applyAlt = () => {
    const rows = new Set(bulkHeightRows(items, sel, firmware));
    onApply(items.map((it, i) => (rows.has(i) ? { ...it, z: alt } : it)));
  };
  const apply = (f: (it: MissionItem, i: number) => MissionItem) => onApply(items.map((it, i) => (set.has(i) && i > 0 ? f(it, i) : it)));
  return (
    <div className="flex flex-wrap items-center gap-2 px-3 py-1 border-b border-line bg-primary/10 text-xs shrink-0">
      <b>{t("plan.selected", { count })}</b>
      <span className="text-dim">{t("plan.alt")}</span>
      <NumInput className="w-14" dim="alt" digits={1} value={alt} onCommit={setAlt} />
      <span className="text-dim">{unitOf("alt")}</span>
      <button className="btn h-6 px-2" onClick={applyAlt}>
        {t("plan.applyAlt")}
      </button>
      <span className="text-dim ms-2">{t("plan.frameCol")}</span>
      <select className="input h-6 px-1 text-xs" value="" onChange={(e) => e.target.value !== "" && apply((it) => (usesAlt(it) ? { ...it, frame: Number(e.target.value) } : it))}>
        <option value="">—</option>
        {framesFor(firmware).map((f) => (
          <option key={f.id} value={f.id}>
            {t(f.key)}
          </option>
        ))}
      </select>
      <span className="text-dim ms-2">{t("plan.command")}</span>
      <CommandSelect value={has.command} onChange={(c) => apply((it, i) => (it.command === c ? it : changeCommand(items, i, c, wpAlt, prevPos(items, i) ?? planCenter(), firmware)))} className="w-44" />
      <span className="flex-1" />
      <button className="btn h-6 px-2 text-bad" onClick={onDelete}>
        <Trash2 size={12} /> {t("plan.deleteSelected")}
      </button>
    </div>
  );
}

/** ArduPilot expects item 0 to be home; make sure there is one (lib/homeItem.ts). */
function ensureHome(items: MissionItem[]): MissionItem[] {
  if (items.length && items[0].frame === 0 && items[0].command === CMD.NAV_WAYPOINT) return withVehicleHome(items);
  const home = homeItem();
  return items.length ? renumber([home, ...items]) : [home];
}
