// The 3D view's Cesium scene, driven imperatively like the 2D map, so
// telemetry never causes React renders. One instance per 3D map on screen.
import "./cesiumBase";
import {
  BillboardCollection,
  BlendOption,
  CesiumWidget,
  ColorMaterialProperty,
  ConstantPositionProperty,
  ConstantProperty,
  Credit,
  type Entity,
  HeightReference,
  HorizontalOrigin,
  KeyboardEventModifier,
  ImageryLayer,
  Ion,
  LabelCollection,
  LabelStyle,
  PolylineCollection,
  PolylineDashMaterialProperty,
  Material,
  ScreenSpaceEventHandler,
  ScreenSpaceEventType,
  SceneTransforms,
  SkyAtmosphere,
  UrlTemplateImageryProvider,
  VerticalOrigin,
  createGooglePhotorealistic3DTileset,
  createOsmBuildingsAsync,
  createWorldTerrainAsync,
  type Cesium3DTileset,
  type TerrainProvider,
  type Billboard,
  type Label,
  type Polyline,
} from "@cesium/engine";
import {
  BoundingSphere,
  Cartesian2,
  Cartesian3,
  Cartographic,
  Color,
  FixedFrameTransforms,
  HeadingPitchRange,
  Math as CMath,
  Matrix4,
  NearFarScalar,
  PerspectiveFrustum,
  Rectangle,
} from "@cesium/core";
import type { MissionItem, Telemetry, TrafficTarget, FleetVehicle } from "../../lib/core";
import { withRoom } from "../../lib/withRoom";
import { inTauri } from "../../lib/core";
import { loiterRadius } from "../../lib/mission";
import { declutterTags } from "../../lib/labelDeclutter";
import type { ResolvedLayer, ResolvedMap } from "../../lib/maps";
import { tileBase } from "../../lib/offline";
import { cameraOffset, countUse, pilotView, replacesTerrain, type Buildings3D, type Camera3D, type Terrain3D } from "../../lib/map3d";
import { raiseRow, type Profile } from "../../lib/terrainProfile";
import { lowSamples, type LegClearance } from "../../lib/clearance";
import { awsTerrain } from "./awsTerrain";
import { fmtNum, unitOf } from "../../lib/units";
import i18n from "../../i18n";
import { geoidHeight } from "./geoid";
import { dragLevel, grab, type Grab } from "./levelDrag";
import type { View3D } from "../../lib/flyMapView";
import { placeLabels, type LabelBox } from "../../lib/vehicleLabel";
import { Sharpness } from "./sharpness";
import { sunShadeLayer } from "./sunShade";
import { dragMetres, drawHeight, frame, hazeDensity } from "./terrainMath";
import type { Vec3 } from "../../lib/synthView";
import { blockAt, deliveryBlocks } from "../../lib/delivery";
import type { TrailPoint } from "../../lib/trailLine";
import { Trail3D } from "./trail3d";
import { ageAlpha, targetDetail, targetName, trafficLeader, type TrailRun } from "../../lib/traffic";
import { trafficIcon } from "../trafficIcon";
import { Route3D, ROUTE_AHEAD, ROUTE_HIT, ROUTE_LOW } from "./route3d";
import { routePieces } from "../../lib/routePieces";
import { wpState, type MissionProgress } from "../../lib/missionProgress";
import { WP_BOX, wpArrow, wpKind, wpLook, type WpKind } from "../../lib/wpLook";
import { deliveryPinUrl } from "../deliveryMarker";

export interface SceneOptions {
  /** Plan map: pins can be dragged, clicks add waypoints. */
  editable: boolean;
  credits: HTMLElement;
  /** A pin was dragged: up/down to `z` (metres, the row's own frame), or along the ground. */
  onMoveWp: (seq: number, change: { dz?: number; lat?: number; lon?: number }) => void;
  onSelectWp: (seq: number) => void;
  /** `at`: the click in canvas pixels. */
  onClickGround: (lat: number, lon: number, at: { x: number; y: number }) => void;
  /** The camera moved (for the compass and tilt read-outs). */
  onCamera: (heading: number, pitch: number) => void;
  /** The user took over the camera (drag or wheel) in a mode that steers it. */
  onUserCamera: () => void;
  /** Synthetic vision: the camera rides on the vehicle and is set by fpvView(); no own icon, trail or input. */
  fpv?: boolean;
  /** Right-click (not a right-drag): where on screen (client px) and what was under the mouse. */
  onContext?: (x: number, y: number, at: GroundPick) => void;
  /** Right-click on a mission item's pin (client px): its menu. */
  onWpMenu?: (seq: number, x: number, y: number) => void;
  /** Fly map left click on the ground (not on a pin); true when it was used. */
  /** A click on the Fly map's ground; true when one of its tools took it. */
  onFlyClick?: (at: GroundPick) => boolean;
  /** Fly map: a vehicle or traffic icon was clicked, double-clicked or right-clicked (client px). True when used. */
  onPick?: (what: Picked, how: "click" | "double" | "menu", x: number, y: number, multi: boolean) => boolean;
  /** Mouse moved over the scene; `pick` finds the ground under it (only call it when needed). */
  onHover?: (pick: () => GroundPick | null) => void;
  /** Something is being drawn (lib/mapDraw.ts): every click is a place on the ground, pins and handles or not. */
  drawing?: () => boolean;
}

/** A vehicle or traffic icon under the mouse: the active vehicle, a fleet vehicle by sysid, or an ADS-B target. */
export interface Picked {
  veh?: number | "active";
  icao?: string;
}

/** Told about handle drags, clicks and right-clicks, by the handle's key (an entity's `handle`). */
export type HandleFn = (key: string, ev: "start" | "move" | "end" | "click" | "menu", at: GroundPick | null) => void;

/** A point picked in the scene: the ground, or a building's surface when buildings are on. */
export interface GroundPick {
  lat: number;
  lon: number;
  /** Height above sea level (m), undone of exaggeration; null when unknown. */
  amsl: number | null;
}

export interface Sources {
  terrain: Terrain3D;
  buildings: Buildings3D;
  exaggeration: number;
  cesiumKey?: string;
  googleKey?: string;
}

/** Why a source didn't load, for the chip over the view. */
export type SourceProblem = { what: "terrain" | "buildings"; why: "key" | "failed" } | null;

/** How long a camera just placed waits for the terrain there at most, before collision is back on. */
const SETTLE_MS = 10_000;
const ORANGE = Color.fromCssColorString("#f97316");

const canvasCache = new Map<string, HTMLCanvasElement>();
/** A picture drawn once per key, at twice its size on screen, its middle at 0,0. */
function drawn(key: string, w: number, h: number, draw: (g: CanvasRenderingContext2D) => void): HTMLCanvasElement {
  const hit = canvasCache.get(key);
  if (hit) return hit;
  const c = document.createElement("canvas");
  c.width = w * 2;
  c.height = h * 2;
  const g = c.getContext("2d")!;
  g.setTransform(2, 0, 0, 2, w, h);
  draw(g);
  canvasCache.set(key, c);
  return c;
}

/** A waypoint's marker (lib/wpLook.ts), as the 2D map and the height profile draw it. */
function pin(text: string, state: Parameters<typeof wpLook>[0], selected: boolean, kind: WpKind, buried = false): HTMLCanvasElement {
  return drawn(`wp|${text}|${state}|${selected}|${kind}|${buried}`, WP_BOX, WP_BOX, (g) => {
    const l = wpLook(state, selected, kind, buried);
    const w = l.dot ? 1.5 : 2.5;
    const disc = (r: number, fill: string) => {
      g.beginPath();
      g.arc(0, 0, r, 0, Math.PI * 2);
      g.fillStyle = fill;
      g.fill();
    };
    disc(l.r + 1, "rgba(0,0,0,.45)");
    disc(l.r - w / 2, l.fill);
    g.lineWidth = w;
    g.strokeStyle = l.ring;
    g.stroke();
    if (l.dot) return;
    const arrow = wpArrow(kind, l.r);
    if (arrow) {
      const path = new Path2D(arrow);
      g.lineWidth = 1.5;
      g.strokeStyle = "rgba(0,0,0,.6)";
      g.stroke(path);
      g.fillStyle = l.ring;
      g.fill(path);
    }
    g.fillStyle = l.text;
    g.font = `700 ${text.length > 2 ? 9 : l.r > 12 ? 13 : 11}px Inter, sans-serif`;
    g.textAlign = "center";
    g.textBaseline = "middle";
    g.fillText(text, 0, 0.5);
  });
}

/** Home: a white disc with an H. */
const homePin = () =>
  drawn("home", 30, 30, (g) => {
    g.beginPath();
    g.arc(0, 0, 12, 0, Math.PI * 2);
    g.shadowColor = "rgba(0,0,0,.6)";
    g.shadowBlur = 5;
    g.fillStyle = "#ffffff";
    g.fill();
    g.shadowColor = "transparent";
    g.fillStyle = "#111214";
    g.font = "800 13px Inter, sans-serif";
    g.textAlign = "center";
    g.textBaseline = "middle";
    g.fillText("H", 0, 0.5);
  });

/** On the middle of a leg in Plan. */
const legDot = () =>
  drawn("leg", 14, 14, (g) => {
    g.beginPath();
    g.arc(0, 0, 5, 0, Math.PI * 2);
    g.fillStyle = "#ffffff";
    g.fill();
    g.lineWidth = 1.5;
    g.strokeStyle = "rgba(0,0,0,.6)";
    g.stroke();
  });

/** Where a stem meets the ground: a small shadow. */
const footMark = () =>
  drawn("foot", 14, 8, (g) => {
    g.beginPath();
    g.ellipse(0, 0, 6, 2.8, 0, 0, Math.PI * 2);
    g.fillStyle = "rgba(0,0,0,.6)";
    g.fill();
  });

/** Vehicle icon (the 2D map's SVG) as an image, cached by its markup. */
const svgCache = new Map<string, HTMLImageElement>();
function svgImage(svg: string): HTMLImageElement {
  let img = svgCache.get(svg);
  if (!img) {
    img = new Image();
    // As a file of its own the markup needs its namespace.
    const doc = svg.includes("xmlns=") ? svg : svg.replace("<svg ", '<svg xmlns="http://www.w3.org/2000/svg" ');
    img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(doc)}`;
    svgCache.set(svg, img);
    if (svgCache.size > 64) svgCache.delete(svgCache.keys().next().value!);
  }
  return img;
}

const LABEL_FONT = "500 12px 'JetBrains Mono', ui-monospace, monospace";
const LABEL_BG = new Color(0.04, 0.04, 0.04, 0.78);
/** An ADS-B tag's height and width on screen (11 px text on its plate), for decluttering. */
const TRAFFIC_TAG_H = 18;
const TRAFFIC_TEXT = Color.fromCssColorString("#fafafa");

/** How to draw aircraft: the ADS-B settings and what is selected, as on the 2D map. */
export interface TrafficLook {
  show: boolean;
  labels: boolean;
  selected: string | null;
  trail?: (t: TrafficTarget) => TrailRun[];
}

const trafficWidths = new Map<string, number>();
let trafficCtx: CanvasRenderingContext2D | null = null;
function trafficTagWidth(text: string): number {
  let w = trafficWidths.get(text);
  if (w === undefined) {
    trafficCtx ??= document.createElement("canvas").getContext("2d");
    if (trafficCtx) trafficCtx.font = "500 11px Inter, sans-serif";
    w = (trafficCtx?.measureText(text).width ?? text.length * 6.5) + 14;
    if (trafficWidths.size > 500) trafficWidths.clear();
    trafficWidths.set(text, w);
  }
  return w;
}
/** Cesium's default label background padding, px. */
const TAG_PAD = { x: 7, y: 5 };
/** A one-line tag's height with its background, px. */
const TAG_H = 15 + 2 * TAG_PAD.y;
let measureCtx: CanvasRenderingContext2D | null = null;
/** A tag's width with its background, px. */
function tagWidth(text: string): number {
  measureCtx ??= document.createElement("canvas").getContext("2d");
  if (!measureCtx) return text.length * 7.2 + 2 * TAG_PAD.x;
  measureCtx.font = LABEL_FONT;
  return Math.ceil(measureCtx.measureText(text).width) + 2 * TAG_PAD.x;
}
/** The tag cut to its first part (the name when it shows one), for crowded views. */
const tagName = (text: string) => text.split("  ")[0];

/** What a waypoint pin entity carries, for picking. */
interface PinTag {
  wp: number;
}

/** The height written at a pin, or a warning on the route. */
interface HeightTag {
  e: Entity;
  at: Cartesian3;
  text: string;
  rank: number;
  dy: number;
  shown: boolean;
}
/** A pin (`seq`: its row) or a warning (null), made when there is room for it. */
interface Spot {
  at: Cartesian3;
  rank: number;
  seq: number | null;
  make: () => { made: Entity[]; height: HeightTag };
  on: { made: Entity[]; height: HeightTag } | null;
}
/** Up to this many pins and warnings are all on the map, however close. */
const ALL_SPOTS = 80;
/** Px between the pins, and between the warnings, of a longer plan. */
const SPOT_ROOM = 34;
const FLAG_ROOM = 90;
/** Points of a line laid over the ground while it is being drawn. */
const GROUND_STEPS = 128;

/** A frame slower than this (ms) counts as slow (sharpness.ts): the view from the vehicle runs at up
 *  to 60 a second, the map at 30. */
const SLOW_FPV_MS = 22;
const SLOW_MAP_MS = 45;

export class Scene3D {
  readonly widget: CesiumWidget;
  private opts: SceneOptions;
  private sources: Sources = { terrain: "aws", buildings: "none", exaggeration: 1 };
  private tileset: Cesium3DTileset | null = null;
  private sourceRev = 0;
  /** Bumped when what heights draw at changes (exaggeration), so cached live positions are redrawn. */
  private heightRev = 0;
  private drawnRev = -1;
  /** Bumped when a building/3D surface finishes loading (or goes away). */
  private surfaceRev = 0;
  private handler: ScreenSpaceEventHandler;
  // Live things, as primitives (cheap to move every frame).
  private bbs: BillboardCollection;
  /** The vehicles, over every other marker: home, waypoints and foot marks. */
  private craft: BillboardCollection;
  private labels: LabelCollection;
  private lines: PolylineCollection;
  private vehicle: Billboard;
  private vehicleTag: Label;
  /** The active vehicle's tag as wanted; layoutTags() decides how much of it shows, and where. */
  private vehicleTagText = "";
  private vehicleTagWanted = false;
  private vehicleIcon = "";
  private drop: Polyline;
  private trail: Polyline;
  private trailLine: Trail3D<Cartesian3>;
  private trailRev = -1;
  private trailHeightRev = -1;
  /** Other vehicles: icon, tag and trail (as on the 2D map). */
  private fleetB = new Map<number, { b: Billboard; l: Label; icon: string; text: string; line: Polyline; trail: Trail3D<Cartesian3>; heightRev: number; color: string }>();
  /** Trails behind aircraft: one line per colour, reused from update to update. */
  private trafficLines: PolylineCollection;
  private trafficLook: string[] = [];
  private trafficB = new Map<string, { b: Billboard; l: Label; icon: string; tag: boolean }>();
  private home: Billboard;
  // Mission, as entities (changes only on edits).
  private missionEntities: Entity[] = [];
  /** The route's line and curtain. */
  private route: Route3D;
  private progress: MissionProgress | null = null;
  /** Under the active vehicle: its mark on the ground, and its height over it. */
  private foot: Billboard;
  private aglTag: Label;
  private pins = new Map<number, Entity>();
  /** Plan's dots halfway along the legs, by handle key (leg-<from>-<to>). */
  private legDots = new Map<string, { dot: Entity; amsl: number }>();
  private profile: Profile | null = null;
  private camera: Camera3D = "follow";
  private steering = false;
  /** A restored follow angle and distance, applied when the follow camera next picks up the vehicle. */
  private pendingFollow: View3D["follow"] = null;
  /** Where frameArea()/frameRoute() last pointed the camera, and from where (viewArea() before terrain loads). */
  private aimed: { target: Cartesian3; from: Cartesian3 } | null = null;
  private lastVeh: { lat: number; lon: number; alt: number; hdg: number } | null = null;
  private groundUnderVehicle: number | null = null;
  /** A handle (survey corner, landing point, fence corner ...) being dragged: its key. */
  private handleDrag: { key: string; moved: boolean; air?: { grab?: Grab; amsl: number } } | null = null;
  private handleFns: HandleFn[] = [];
  /** Fly map clicks on the ground that nothing else took (plugin shape cards); true = taken. */
  private groundClickFns: ((lat: number, lon: number, at: { x: number; y: number }) => boolean)[] = [];
  /** The last left-up ended a click on a handle: the click after it is not a click on the ground. */
  private handleClicked = false;
  private drag: { seq: number; startY: number; mpp: number; shift: boolean; moved: boolean; dz: number; grab?: Grab; at?: { lat: number; lon: number } } | null = null;
  private destroyed = false;
  private framed = false;
  private missionSeen = false;

  constructor(el: HTMLElement, opts: SceneOptions) {
    this.opts = opts;
    Ion.defaultAccessToken = "";
    this.widget = new CesiumWidget(el, {
      baseLayer: false,
      terrainProvider: awsTerrain(),
      skyBox: false,
      skyAtmosphere: new SkyAtmosphere(),
      scene3DOnly: true,
      requestRenderMode: true,
      maximumRenderTimeChange: Infinity,
      // Seen from the vehicle the whole picture moves with it: the view draws
      // from its own frame loop (renderFrame), right after moving the camera.
      useDefaultRenderLoop: !opts.fpv,
      targetFrameRate: opts.fpv ? undefined : 30,
      creditContainer: opts.credits,
      showRenderLoopErrors: false,
      msaaSamples: 4,
      // Draw at the screen's own resolution: at 125 or 150 % scaling the ground was drawn small and stretched.
      useBrowserRecommendedResolution: false,
    });
    const scene = this.widget.scene;
    scene.globe.depthTestAgainstTerrain = true;
    scene.globe.baseColor = Color.fromCssColorString("#1c2420");
    scene.globe.showGroundAtmosphere = true;
    scene.fog.enabled = true;
    // Far hills fade into the sky. The density is set per frame (hazeDensity), so
    // Cesium's own thinning with height is off.
    scene.fog.heightScalar = 1;
    scene.fog.heightFalloff = 0;
    scene.fog.visualDensityScalar = 0.2;
    scene.preUpdate.addEventListener(() => {
      const height = scene.camera.positionCartographic?.height ?? 0;
      scene.fog.density = hazeDensity(height);
      // The haze's own colour is the light scattered on the way to a hill, dark blue over a few
      // kilometres: made pale and bright, like the sky over the horizon. From space, as Cesium has it.
      const near = height < 200_000;
      const light = near ? 200 : 10;
      const pale = near ? -0.2 : 0;
      scene.globe.atmosphereLightIntensity = light;
      scene.globe.atmosphereSaturationShift = pale;
      // The same for buildings and Google's 3D tiles, which take theirs from the scene.
      scene.atmosphere.lightIntensity = light;
      scene.atmosphere.saturationShift = pale;
    });
    // Sharp ground near the vehicle, as far as the computer keeps up; in the haze
    // Cesium takes coarser tiles by itself. Only the time after a drawn frame
    // counts: a still view draws nothing.
    const sharp = new Sharpness(opts.fpv ? SLOW_FPV_MS : SLOW_MAP_MS);
    let tick = 0;
    let drew = false;
    const sharpen = () => {
      scene.globe.maximumScreenSpaceError = sharp.tileError;
      this.widget.resolutionScale = sharp.scale(window.devicePixelRatio || 1);
    };
    sharpen();
    scene.preUpdate.addEventListener(() => {
      const now = performance.now();
      if (drew) sharp.frame(now - tick);
      tick = now;
      drew = false;
      sharpen();
    });
    scene.postRender.addEventListener(() => {
      drew = true;
    });
    scene.screenSpaceCameraController.minimumZoomDistance = 15;
    // Keep the camera above ground: collision with terrain and tiles.
    scene.screenSpaceCameraController.enableCollisionDetection = true;
    this.bbs = scene.primitives.add(new BillboardCollection({ scene }));
    // Markers over the terrain all share the nearest depth. Drawn as translucent, these come after the others and win a tie.
    this.craft = scene.primitives.add(new BillboardCollection({ scene, blendOption: BlendOption.TRANSLUCENT }));
    this.labels = scene.primitives.add(new LabelCollection({ scene }));
    this.lines = scene.primitives.add(new PolylineCollection());
    this.trafficLines = scene.primitives.add(new PolylineCollection());
    this.trail = this.lines.add({ positions: [], width: 2, material: Material.fromType("Color", { color: ORANGE.withAlpha(0.8) }) });
    this.trailLine = new Trail3D<Cartesian3>(
      (p) => (this.trail.positions = p),
      (lat, lon, alt) => this.pos(lat, lon, alt),
    );
    this.route = new Route3D(
      scene,
      (lat, lon, amsl) => this.pos(lat, lon, amsl),
      (amsl, lat, lon) => this.H(amsl, lat, lon),
    );
    this.drop = this.lines.add({ positions: [], width: 1.5, material: Material.fromType("Color", { color: Color.WHITE.withAlpha(0.75) }), show: false });
    this.vehicle = this.craft.add({ position: Cartesian3.ZERO, show: false, width: 48, height: 48, disableDepthTestDistance: Number.POSITIVE_INFINITY, id: { veh: "active" } satisfies Picked });
    this.home = this.bbs.add({ position: Cartesian3.ZERO, image: homePin(), show: false, disableDepthTestDistance: Number.POSITIVE_INFINITY, width: 30, height: 30 });
    this.foot = this.bbs.add({ position: Cartesian3.ZERO, image: footMark(), show: false, width: 14, height: 8, disableDepthTestDistance: Number.POSITIVE_INFINITY });
    this.aglTag = this.labels.add({
      position: Cartesian3.ZERO,
      show: false,
      font: LABEL_FONT,
      style: LabelStyle.FILL_AND_OUTLINE,
      fillColor: Color.WHITE,
      outlineColor: Color.BLACK.withAlpha(0.8),
      outlineWidth: 3,
      pixelOffset: new Cartesian2(8, 0),
      horizontalOrigin: HorizontalOrigin.LEFT,
      verticalOrigin: VerticalOrigin.CENTER,
      disableDepthTestDistance: Number.POSITIVE_INFINITY,
    });
    this.vehicleTag = this.labels.add({
      position: Cartesian3.ZERO,
      show: false,
      font: LABEL_FONT,
      showBackground: true,
      backgroundColor: LABEL_BG,
      fillColor: Color.WHITE,
      pixelOffset: new Cartesian2(0, -34),
      verticalOrigin: VerticalOrigin.BOTTOM,
      horizontalOrigin: HorizontalOrigin.CENTER,
      disableDepthTestDistance: Number.POSITIVE_INFINITY,
    });

    // Vehicle tags placed like the 2D map's labels: never over another tag or icon;
    // ADS-B tags keep out of each other's way and inside the view, as the camera moves.
    scene.preRender.addEventListener(() => {
      this.layoutTags();
      this.declutterTraffic();
      this.declutterHeights();
    });

    // The camera at rest: other pins may have room now. Not while one is being dragged.
    (scene as unknown as { cameraEventWaitTime: number }).cameraEventWaitTime = 200;
    scene.camera.moveEnd.addEventListener(() => !this.drag && this.placeSpots());

    this.handler = new ScreenSpaceEventHandler(scene.canvas);
    this.wireInput();
    if (opts.fpv) {
      scene.screenSpaceCameraController.enableInputs = false;
      this.trail.show = false;
      // Closer near plane: the ground right under a landed vehicle stays drawn.
      (scene.camera.frustum as PerspectiveFrustum).near = 0.5;
    }
    scene.camera.changed.addEventListener(() => this.opts.onCamera(scene.camera.heading, scene.camera.pitch));
    scene.camera.percentageChanged = 0.01;
  }

  private renderFailed = false;

  /**
   * Synthetic vision only (no default render loop): draws a frame if anything
   * asked for one. Call from the view's own requestAnimationFrame loop.
   */
  renderFrame() {
    if (this.destroyed || this.renderFailed || this.widget.isDestroyed()) return;
    try {
      this.widget.resize();
      this.widget.render();
    } catch (e) {
      // Like Cesium's own loop: stop drawing after an error rather than throw every frame.
      this.renderFailed = true;
      console.error("synthetic vision render failed", e);
    }
  }

  destroy() {
    this.destroyed = true;
    this.handler.destroy();
    this.widget.destroy();
  }

  // ---------------------------------------------------------------- sources

  /** Map imagery: the base map the user picked on the 2D map, from the tile store. */
  /** Told of each base map tile: loaded or failed. */
  onTile: ((ok: boolean) => void) | null = null;

  /** Bumped with every setImagery, so tiles of a replaced map aren't counted. */
  private imageryGen = 0;

  /** Weather, plugin and other layers drawn over the base map; they survive a map change. */
  private overlayLayers: ImageryLayer[] = [];
  /** Each owner's overlays (weather radar, plugin tiles), in the order the owners first set theirs. */
  private overlayOwners = new Map<string, ImageryLayer[]>();

  /** Put these over the base map for `owner` (replacing that owner's earlier set, which is destroyed). */
  setOverlayImagery(list: ImageryLayer[], owner = "weather") {
    const layers = this.widget.imageryLayers;
    for (const l of this.overlayOwners.get(owner) ?? []) if (!list.includes(l)) layers.remove(l, true);
    for (const l of list) if (!layers.contains(l)) layers.add(l);
    this.overlayOwners.set(owner, list);
    this.overlayLayers = [...this.overlayOwners.values()].flat();
    // Keep the owners' order (weather under plugins) whoever changed last.
    for (const l of this.overlayLayers) layers.raiseToTop(l);
    this.widget.scene.requestRender();
  }

  /** Ground height (m above sea level) Cesium has loaded at a place, or null. */
  groundAmsl(lat: number, lon: number): number | null {
    const g = this.widget.scene.globe.getHeight(Cartographic.fromDegrees(lon, lat));
    if (g === undefined || !Number.isFinite(g)) return null;
    return g / (this.sources.exaggeration || 1) - geoidHeight(lat, lon);
  }

  setImagery(m: ResolvedMap) {
    this.imageryGen++;
    const layers = this.widget.imageryLayers;
    for (const l of this.overlayLayers) layers.remove(l, false);
    layers.removeAll();
    const keep = () => {
      for (const l of this.overlayLayers) layers.add(l);
    };
    if (!m.base || m.problem) {
      keep();
      return;
    }
    const add = (l: ResolvedLayer, credit: string) => {
      const url = inTauri ? `${tileBase}${l.key}/{z}/{x}/{y}` : l.url.replace("{zoom}", "{z}");
      if (!url) return;
      const p = new UrlTemplateImageryProvider({
        url,
        maximumLevel: l.maxNativeZoom,
        // No minimumLevel: Cesium would cover the whole globe with tiles of
        // that level (millions for an offline set starting at zoom 12) and
        // stall. Zooms the source lacks just fail and show the plain globe.
        tileWidth: l.tileSize,
        tileHeight: l.tileSize,
        credit: credit ? new Credit(credit, false) : undefined,
      });
      // Missing tiles are normal (zooms or areas the source lacks); a listener
      // keeps Cesium from logging each one. The base map's tiles are counted,
      // so a map whose tiles all fail can say so (lib/tileHealth.ts).
      // Only this imagery's tiles count: a request still in flight from the map
      // shown before reports nothing once another one replaced it.
      const base = l === m.base;
      const gen = this.imageryGen;
      const note = (ok: boolean) => {
        if (base && gen === this.imageryGen) this.onTile?.(ok);
      };
      p.errorEvent.addEventListener(() => note(false));
      if (base) {
        const request = p.requestImage.bind(p);
        p.requestImage = (x, y, level, req) => {
          const r = request(x, y, level, req);
          void r?.then(
            (img) => img && note(true),
            () => {},
          );
          return r;
        };
      }
      const layer = new ImageryLayer(p);
      if (m.filterDark) {
        layer.brightness = 0.55;
        layer.saturation = 0.5;
      }
      layers.add(layer);
    };
    add(m.base, m.attribution);
    layers.add(sunShadeLayer());
    if (m.overlay) add(m.overlay, "");
    keep();
    this.widget.scene.requestRender();
  }

  /** Terrain and buildings. Resolves with what didn't load, if anything. */
  async setSources(s: Sources): Promise<SourceProblem> {
    const prev = this.sources;
    this.sources = s;
    const rev = ++this.sourceRev;
    const scene = this.widget.scene;
    if (prev.exaggeration !== s.exaggeration) {
      scene.verticalExaggeration = s.exaggeration;
      this.heightRev++;
      this.syncHome();
    }
    let problem: SourceProblem = null;
    if (s.cesiumKey) Ion.defaultAccessToken = s.cesiumKey;
    // Every source here is above the WGS84 ellipsoid (the app's own terrain
    // adds the EGM96 geoid to its sea-level heights), so they line up with
    // each other and with what we draw at amsl + geoid.
    if (prev.terrain !== s.terrain || (s.terrain === "cesium" && prev.cesiumKey !== s.cesiumKey)) {
      let t: TerrainProvider | null = null;
      try {
        if (s.terrain === "cesium") {
          if (!s.cesiumKey) problem = { what: "terrain", why: "key" };
          else {
            t = await createWorldTerrainAsync({ requestVertexNormals: true });
            countUse("ion");
          }
        }
      } catch {
        problem = { what: "terrain", why: "failed" };
        t = null;
      }
      if (rev !== this.sourceRev || this.destroyed) return problem;
      scene.terrainProvider = t ?? awsTerrain();
      scene.globe.enableLighting = false;
    }
    const keyChanged = s.buildings === "osm" ? prev.cesiumKey !== s.cesiumKey : s.buildings === "google" ? prev.googleKey !== s.googleKey : false;
    if (prev.buildings !== s.buildings || keyChanged || (!this.tileset && s.buildings !== "none")) {
      if (this.tileset) {
        scene.primitives.remove(this.tileset);
        this.tileset = null;
        this.surfaceRev++;
      }
      // Kept local until we know this load is still the one wanted: an older
      // load that finishes late must not replace or drop a newer tileset.
      let loaded: Cesium3DTileset | null = null;
      try {
        if (s.buildings === "osm") {
          if (!s.cesiumKey) problem ??= { what: "buildings", why: "key" };
          else {
            loaded = await createOsmBuildingsAsync();
            countUse("ion");
          }
        } else if (s.buildings === "google") {
          if (!s.googleKey) problem ??= { what: "buildings", why: "key" };
          else {
            loaded = await createGooglePhotorealistic3DTileset({ key: s.googleKey }, { maximumScreenSpaceError: 8 });
            // Each root request starts a billed session (up to 3 h).
            countUse("google");
          }
        }
      } catch {
        problem ??= { what: "buildings", why: "failed" };
        loaded = null;
      }
      if (rev !== this.sourceRev || this.destroyed) {
        if (loaded && !loaded.isDestroyed()) loaded.destroy();
        return problem;
      }
      if (this.tileset) scene.primitives.remove(this.tileset);
      this.tileset = loaded;
      if (loaded) {
        loaded.tileLoad.addEventListener(() => scene.requestRender());
        scene.primitives.add(loaded);
      }
      this.surfaceRev++;
    }
    // Google's tiles carry their own ground: no globe under them.
    scene.globe.show = !(replacesTerrain(s.buildings) && this.tileset);
    this.redrawMission();
    scene.requestRender();
    return problem;
  }

  /** Changes whenever the building surface appears, goes or is swapped. */
  get surfaceKey(): string {
    return `${this.tileset ? this.sources.buildings : "none"}#${this.surfaceRev}`;
  }

  /** Drawn (ellipsoidal, exaggerated) height of a sea-level height at a place. */
  private H(amsl: number, lat: number, lon: number) {
    return drawHeight(amsl, geoidHeight(lat, lon), this.sources.exaggeration);
  }

  /** Whether a place on the ground is on screen now. */
  inView(lat: number, lon: number): boolean {
    const scene = this.widget.scene;
    const w = scene.cartesianToCanvasCoordinates(Cartesian3.fromDegrees(lon, lat, this.H(this.groundUnderVehicle ?? 0, lat, lon)));
    if (!w) return false;
    const m = 40;
    return w.x >= m && w.y >= m && w.x <= scene.canvas.clientWidth - m && w.y <= scene.canvas.clientHeight - m;
  }

  /** Changes when heights are drawn differently (exaggeration), so cached air positions can be redrawn. */
  get heightKey(): number {
    return this.heightRev;
  }

  /** Where a point at this height above sea level is drawn (for overlays drawn in the air). */
  at(lat: number, lon: number, amsl: number) {
    return this.pos(lat, lon, amsl);
  }

  private pos(lat: number, lon: number, amsl: number) {
    return Cartesian3.fromDegrees(lon, lat, this.H(amsl, lat, lon));
  }

  // ---------------------------------------------------------------- building tops

  /** Building tops (m AMSL) under these points, or null where none. Only when buildings are on. */
  async buildingTops(points: { lat: number; lon: number }[]): Promise<(number | null)[] | null> {
    if (!this.tileset || !points.length) return null;
    const scene = this.widget.scene;
    if (!scene.sampleHeightSupported) return null;
    const cs = points.map((p) => Cartographic.fromDegrees(p.lon, p.lat));
    try {
      const exclude = [...this.widget.entities.values, ...this.route.primitives, this.bbs, this.craft, this.labels, this.lines, this.trafficLines];
      const got = await scene.sampleHeightMostDetailed(cs, exclude as never);
      const k = this.sources.exaggeration || 1;
      // Undo exaggeration, then ellipsoid → sea level.
      return got.map((c, i) => (c && c.height !== undefined && Number.isFinite(c.height) ? c.height / k - geoidHeight(points[i].lat, points[i].lon) : null));
    } catch {
      return null;
    }
  }

  // ---------------------------------------------------------------- mission

  /** Draw the route from its terrain profile: pins with height over ground,
   *  the path, a curtain down to the ground, and red where it comes too close. */
  setMission(items: MissionItem[], profile: Profile | null, legs: LegClearance[], selected: number | null, minClearance: number, tops: (number | null)[] | null, editingDelivery: number | null = null) {
    // A plan that starts empty is built by clicking: framing its first leg would move the
    // ground under the next click. Only a plan already there when the map opens is framed.
    if (!this.missionSeen) {
      this.missionSeen = true;
      // Row 0 is the plan's home, so fewer than two rows means no waypoint yet.
      if (items.length < 2) this.framed = true;
    }
    this.mission = { items, legs, selected, minClearance, tops, editingDelivery };
    this.profile = profile;
    const h = items[0];
    this.planHome = h && (h.x !== 0 || h.y !== 0) ? { lat: h.x, lon: h.y, alt: h.z } : null;
    this.redrawMission();
    this.syncHome();
  }

  private planHome: { lat: number; lon: number; alt: number } | null = null;
  private vehHome: { lat: number; lon: number; alt: number } | null = null;
  private homeKey = "";
  /**
   * One home pin, as on the 2D maps (lib/mapSpot.ts homeSpot): Fly shows the
   * vehicle's home; Plan the plan's own home row, else the vehicle's. The
   * plan's home sits on the ground (its row's height above sea level until the
   * terrain under it is known).
   */
  private syncHome() {
    const plan = this.opts.editable ? this.planHome : null;
    const at = plan ? { lat: plan.lat, lon: plan.lon, alt: this.profile?.homeGround ?? plan.alt } : this.vehHome;
    const key = at ? `${at.lat},${at.lon},${at.alt},${this.heightRev}` : "";
    if (key === this.homeKey) return;
    this.homeKey = key;
    if (at) this.home.position = this.pos(at.lat, at.lon, at.alt);
    this.home.show = !!at;
    this.widget.scene.requestRender();
  }

  private mission: {
    items: MissionItem[];
    legs: LegClearance[];
    selected: number | null;
    minClearance: number;
    tops: (number | null)[] | null;
    /** First row of the delivery open in its card (plan3d draws the card's handle for it). */
    editingDelivery: number | null;
  } = {
    items: [],
    legs: [],
    selected: null,
    minClearance: 0,
    tops: null,
    editingDelivery: null,
  };
  /** First rows of the deliveries drawn as package pins: moved sideways as a whole (Shift-drag), never up or down. */
  private deliveryPins = new Set<number>();

  /** A leg's dot being dragged: it stays at its height. */
  moveLegDot(key: string, at: { lat: number; lon: number }) {
    const leg = this.legDots.get(key);
    if (!leg) return;
    leg.dot.position = new ConstantPositionProperty(this.pos(at.lat, at.lon, leg.amsl));
    this.widget.scene.requestRender();
  }

  /** Something in the air picked up at a screen point, to move it sideways (levelDrag.ts). */
  private grabAt(e: Entity | undefined, mouse: Cartesian2): Grab | undefined {
    const at = e?.position?.getValue(undefined as never);
    return at && grab(at, SceneTransforms.worldToWindowCoordinates(this.widget.scene, at, new Cartesian2()), mouse);
  }

  private dragLevel(g: Grab | undefined, mouse: Cartesian2) {
    return g ? dragLevel(g, mouse, (p) => this.widget.scene.camera.getPickRay(p)) : null;
  }

  /** How far along the mission the vehicle is (lib/missionProgress.ts); null when it isn't flying the one drawn. */
  setProgress(p: MissionProgress | null) {
    if (p === this.progress) return;
    const pins = p?.next !== this.progress?.next || p?.flown.size !== this.progress?.flown.size;
    this.progress = p;
    if (pins) this.redrawMission();
    else this.redrawRoute();
  }

  /** The route's line and curtain; `profile` is the plan's, or as it would be while a pin is dragged. */
  private redrawRoute(profile = this.profile) {
    if (this.destroyed) return;
    const { minClearance, tops } = this.mission;
    const pieces = profile ? routePieces(profile, lowSamples(profile, tops, minClearance), tops, this.progress) : [];
    // Seen from the vehicle itself the curtain ahead would hide the ground it flies towards.
    this.route.draw(pieces, this.opts.fpv ? { width: 3.5, curtain: 0.16 } : { width: 6, curtain: 0.42 });
  }

  private redrawMission() {
    if (this.destroyed) return;
    this.redrawRoute();
    const ents = this.widget.entities;
    ents.suspendEvents();
    for (const e of [...this.missionEntities, ...this.spots.flatMap((s) => s.on?.made ?? [])]) ents.remove(e);
    this.missionEntities = [];
    this.spots = [];
    this.pins.clear();
    this.heights = [];
    this.heightsFrom = "";
    this.legDots.clear();
    this.deliveryPins.clear();
    const p = this.profile;
    const { items, legs, selected, editingDelivery } = this.mission;
    const blocks = deliveryBlocks(items);
    if (p && (p.vertices.some((v) => v.seq !== 0) || p.looks?.length)) {
      // Pins and stems.
      const looks = p.looks ?? [];
      // In Fly the heights of waypoints far from the camera fade out, so a long route stays readable from above.
      const span = Math.max(p.total * 0.35, 800);
      const fade = new NearFarScalar(span * 0.7, 1, span * 1.1, 0);
      const sampleAt = new Map(p.samples.map((s, i) => [s.d.toFixed(5), i]));
      for (const v of [...p.vertices, ...looks]) {
        if (v.seq === 0 || v.amsl === null) continue;
        // A delivery: one package pin at its first row, none for its other rows (or the card's handle while it is open).
        const blk = blockAt(blocks, v.seq);
        if (blk && (v.seq !== blk.start || blk.start === editingDelivery)) continue;
        const look = looks.find((x) => x === v);
        const k = look ? -1 : (sampleAt.get(v.d.toFixed(5)) ?? -1);
        const g = look ? look.ground : k >= 0 ? p.ground[k] : null;
        const it = items[v.seq];
        const at = this.pos(v.lat, v.lon, v.amsl);
        const state = look ? "ahead" : wpState(v, this.progress);
        const isSelected = selected !== null && (blk ? selected >= blk.start && selected < blk.start + blk.count : selected === v.seq);
        const kind = wpKind(it?.command, !!look);
        const amsl = v.amsl;
        const buried = g !== null && g > amsl + 1;
        // Under the water is where a submarine's points belong.
        const hit = buried && !p.surface;
        const agl = g === null ? null : amsl - g;
        // Under the water a depth, not a height above the ground.
        const height = (m: number) => (buried && p.surface ? alt(m) : aglText(m));
        const make = () => {
          const made: Entity[] = [];
          if (g !== null) {
            const foot = this.pos(v.lat, v.lon, g);
            const color = hit ? ROUTE_HIT : look ? Color.WHITE : state === "flown" ? ORANGE : ROUTE_AHEAD;
            made.push(
              ents.add({ polyline: { positions: [at, foot], width: 1.5, material: new ColorMaterialProperty(color.withAlpha(0.7)), ...(buried ? { depthFailMaterial: new ColorMaterialProperty(color.withAlpha(0.7)) } : {}), arcType: 0 } }),
              ents.add({ position: foot, billboard: { image: footMark(), width: 14, height: 8, eyeOffset: new Cartesian3(0, 0, -Math.min(30, Math.max(1, (amsl - g) / 2))) } }),
            );
          }
          const e = ents.add({
            position: at,
            billboard: blk
              ? { image: deliveryPinUrl(v.seq, isSelected), width: 32, height: 32, disableDepthTestDistance: Number.POSITIVE_INFINITY }
              : { image: pin(String(v.seq), state, isSelected, kind, hit), width: WP_BOX, height: WP_BOX, disableDepthTestDistance: Number.POSITIVE_INFINITY },
            // Behind the HUD the pins sit along the horizon, where their tags would pile up on each other and on the HUD's own symbols.
            label: {
              show: !this.opts.fpv && state !== "flown" && state !== "skipped",
              text: agl === null ? "" : height(agl),
              font: LABEL_FONT,
              showBackground: true,
              backgroundColor: LABEL_BG,
              fillColor: Color.WHITE,
              pixelOffset: new Cartesian2(21, 0),
              horizontalOrigin: HorizontalOrigin.LEFT,
              verticalOrigin: VerticalOrigin.CENTER,
              disableDepthTestDistance: Number.POSITIVE_INFINITY,
              scaleByDistance: new NearFarScalar(500, 1, 20000, 0.7),
              // The one being flown to and the selected one always say how high.
              translucencyByDistance: this.opts.editable || state === "next" || isSelected ? undefined : fade,
            },
          });
          const says = !this.opts.fpv && state !== "flown" && state !== "skipped" && agl !== null;
          (e as unknown as { tag: PinTag }).tag = { wp: v.seq };
          this.pins.set(v.seq, e);
          if (blk) this.deliveryPins.add(v.seq);
          made.push(e);
          return { made, height: { e, at, text: says ? height(agl) : "", rank: isSelected ? 0 : state === "next" ? 1 : 3, dy: 0, shown: true } };
        };
        this.spots.push({ at, rank: isSelected ? 0 : state === "next" ? 1 : 3, seq: v.seq, make, on: null });
      }
      // Plan: a dot halfway along each leg, to drag a new waypoint out of it (as on the 2D map).
      if (this.opts.editable && p.vertices.length <= 41) {
        for (let k = 1; k < p.vertices.length; k++) {
          const [a, b] = [p.vertices[k - 1], p.vertices[k]];
          if (a.amsl === null || b.amsl === null || b.d - a.d < 1 || blockAt(blocks, b.seq)) continue;
          const amsl = (a.amsl + b.amsl) / 2;
          const dot = ents.add({
            position: this.pos((a.lat + b.lat) / 2, (a.lon + b.lon) / 2, amsl),
            billboard: { image: legDot(), width: 14, height: 14, disableDepthTestDistance: Number.POSITIVE_INFINITY },
          });
          (dot as unknown as { handle: string }).handle = `leg-${a.seq}-${b.seq}`;
          this.legDots.set(`leg-${a.seq}-${b.seq}`, { dot, amsl });
          this.missionEntities.push(dot);
        }
      }
      // Loiter circles at the row's height, as the 2D map draws them (planes circle there).
      for (const v of p.vertices) {
        const it = items[v.seq];
        const r = it ? loiterRadius(it) : 0;
        if (v.seq === 0 || r <= 0 || v.amsl === null) continue;
        const ring: Cartesian3[] = [];
        const k = 111_320;
        const kx = k * Math.cos((v.lat * Math.PI) / 180);
        for (let j = 0; j <= 64; j++) {
          const a = (j / 64) * 2 * Math.PI;
          ring.push(this.pos(v.lat + (r * Math.cos(a)) / k, v.lon + (r * Math.sin(a)) / kx, v.amsl));
        }
        this.missionEntities.push(
          ents.add({ polyline: { positions: ring, width: 1.5, material: new PolylineDashMaterialProperty({ color: ROUTE_AHEAD.withAlpha(0.85), dashLength: 10 }), arcType: 0 } }),
        );
      }
      // The way back a jump flies: dashed, as on the 2D map; red or yellow where it is too low.
      for (const j of p.jumps ?? []) {
        const [from, to] = j.vertices;
        const low = legs.find((l) => l.jump && l.fromSeq === from.seq && l.seq === to.seq && (!l.end || (l.end.lat === to.lat && l.end.lon === to.lon)));
        if (j.ret?.unsent && !low) continue;
        const color = !low ? ROUTE_AHEAD : low.clearance < 0 ? ROUTE_HIT : ROUTE_LOW;
        const positions = j.samples.flatMap((s, i) => (j.planned[i] === null ? [] : [this.pos(s.lat, s.lon, j.planned[i]!)]));
        if (positions.length < 2) continue;
        const material = new PolylineDashMaterialProperty({ color, dashLength: 12 });
        this.missionEntities.push(ents.add({ polyline: { positions, width: 3, material, ...(low ? { depthFailMaterial: material } : {}), arcType: 0 } }));
      }
      // Warning flags at the worst point of each low leg. Two legs whose worst points sit at the
      // waypoint between them (a sample or two apart) would stack two flags: keep the lower one.
      const flags: { l: LegClearance; k: number }[] = [];
      for (const l of legs) {
        const k = sampleAt.get(l.d.toFixed(5));
        if (k === undefined) continue;
        // The legs come in order along the route: only the one before can be that near.
        const last = flags[flags.length - 1];
        if (!last || Math.abs(last.k - k) > 2) flags.push({ l, k });
        else if (l.clearance < last.l.clearance) flags[flags.length - 1] = { l, k };
      }
      for (const { l, k } of flags) {
        const a = p.planned[k];
        if (a === null) continue;
        const at = this.pos(l.lat, l.lon, a);
        // The deepest one keeps its place.
        const rank = 1 + 1 / (1 + Math.max(0, -l.clearance));
        const make = () => {
          const e = ents.add({
            position: at,
            label: {
              text: `⚠ ${clearText(l.clearance)}`,
              font: "600 12px Inter, sans-serif",
              showBackground: true,
              backgroundColor: new Color(0.35, 0.05, 0.05, 0.9),
              fillColor: Color.fromCssColorString("#ffd0ce"),
              pixelOffset: new Cartesian2(0, -18),
              verticalOrigin: VerticalOrigin.BOTTOM,
              style: LabelStyle.FILL,
              disableDepthTestDistance: Number.POSITIVE_INFINITY,
            },
          });
          return { made: [e], height: { e, at, text: `⚠ ${clearText(l.clearance)}`, rank, dy: -28, shown: true } };
        };
        this.spots.push({ at, rank, seq: null, make, on: null });
      }
      this.spots.sort((a, b) => a.rank - b.rank);
    }
    this.placeSpots();
    ents.resumeEvents();
    this.widget.scene.requestRender();
    if (!this.framed && this.opts.editable && p && p.vertices.length + (p.looks?.length ?? 0) > 1) this.frameRoute();
  }

  /** The pins and the warnings of the plan, the ones to keep first. `on`: what is on the map of it now. */
  private spots: Spot[] = [];

  /**
   * Puts the pins and warnings on the map: all of a short plan's, and of a long one (a survey) those in
   * view that have room, more as one zooms in. Hundreds side by side are only a smear, and slow to draw.
   */
  private placeSpots() {
    const { scene, entities: ents } = this.widget;
    let keep = new Set(this.spots);
    if (this.spots.length > ALL_SPOTS) {
      const [w, h, m] = [scene.canvas.clientWidth, scene.canvas.clientHeight, 60];
      const seen: { s: Spot; x: number; y: number }[] = [];
      for (const s of this.spots) {
        const at = SceneTransforms.worldToWindowCoordinates(scene, s.at, new Cartesian2());
        if (at && at.x > -m && at.y > -m && at.x < w + m && at.y < h + m) seen.push({ s, x: at.x, y: at.y });
      }
      const pins = seen.filter(({ s }) => s.seq !== null);
      const flags = seen.filter(({ s }) => s.seq === null);
      keep = new Set([...withRoom(pins, SPOT_ROOM).map((i) => pins[i].s), ...withRoom(flags, FLAG_ROOM).map((i) => flags[i].s)]);
    }
    if (this.spots.every((s) => keep.has(s) === !!s.on)) return;
    ents.suspendEvents();
    for (const s of this.spots) {
      if (keep.has(s) === !!s.on) continue;
      if (!s.on) s.on = s.make();
      else {
        for (const e of s.on.made) ents.remove(e);
        if (s.seq !== null) {
          this.pins.delete(s.seq);
          this.deliveryPins.delete(s.seq);
        }
        s.on = null;
      }
    }
    this.heights = this.spots.flatMap((s) => (s.on ? [s.on.height] : []));
    this.heightsFrom = "";
    ents.resumeEvents();
    scene.requestRender();
  }

  /** The heights at the pins and the warnings on the route, the ones to keep first. */
  private heights: HeightTag[] = [];
  /** The view they were last laid out for. */
  private heightsFrom = "";

  /** A survey has points side by side: only the heights with room of their own are shown, more as one zooms in. */
  private declutterHeights() {
    if (!this.heights.length) return;
    const { camera, canvas } = this.widget.scene;
    const c = camera.positionWC;
    const from = [c.x, c.y, c.z].map((v) => v.toFixed(1)).join() + [camera.heading, camera.pitch].map((v) => v.toFixed(3)).join() + canvas.clientWidth + "x" + canvas.clientHeight;
    if (from === this.heightsFrom) return;
    this.heightsFrom = from;
    const kept: { x0: number; x1: number; y0: number; y1: number }[] = [];
    let changed = false;
    for (const h of this.heights) {
      const p = h.text ? SceneTransforms.worldToWindowCoordinates(this.widget.scene, h.at, new Cartesian2()) : undefined;
      let show = false;
      if (p) {
        // Beside the pin, or centred over the route for a warning.
        const w = h.text.length * 7 + 12;
        const x0 = h.dy ? p.x - w / 2 : p.x + 16;
        const box = { x0, x1: x0 + w, y0: p.y + h.dy - 9, y1: p.y + h.dy + 9 };
        show = !kept.some((k) => box.x0 < k.x1 && box.x1 > k.x0 && box.y0 < k.y1 && box.y1 > k.y0);
        if (show) kept.push(box);
      }
      if (show === h.shown) continue;
      h.shown = show;
      h.e.label!.show = new ConstantProperty(show);
      changed = true;
    }
    if (changed) this.widget.scene.requestRender();
  }

  /** The ground point in the middle of the view, or null when the view looks above the horizon. */
  viewCentre(): { lat: number; lon: number } | null {
    const scene = this.widget.scene;
    const mid = new Cartesian2(scene.canvas.clientWidth / 2, scene.canvas.clientHeight / 2);
    const p = scene.camera.pickEllipsoid(mid, scene.globe.ellipsoid);
    if (!p) return null;
    const g = Cartographic.fromCartesian(p);
    return { lat: CMath.toDegrees(g.latitude), lon: CMath.toDegrees(g.longitude) };
  }

  /** The middle of the view and how far the camera is from it (m), or null when the view looks above the horizon. */
  viewArea(): { lat: number; lon: number; range: number } | null {
    const scene = this.widget.scene;
    // The ground itself (terrain), so the spot doesn't slide away over high ground.
    // Just framed: the spot it was framed on. The terrain there may still be coarse, or not loaded.
    const aimed = this.aimed && Cartesian3.equalsEpsilon(scene.camera.positionWC, this.aimed.from, 0, 0.01) ? this.aimed.target : undefined;
    const p = aimed ?? this.centre() ?? scene.camera.pickEllipsoid(new Cartesian2(scene.canvas.clientWidth / 2, scene.canvas.clientHeight / 2), scene.globe.ellipsoid);
    if (!p) return null;
    const g = Cartographic.fromCartesian(p);
    return { lat: CMath.toDegrees(g.latitude), lon: CMath.toDegrees(g.longitude), range: Cartesian3.distance(scene.camera.positionWC, p) };
  }

  /** The camera's vertical field of view (radians) and the view's height in pixels. */
  viewSize(): { heightPx: number; fovY: number } {
    const scene = this.widget.scene;
    return { heightPx: scene.canvas.clientHeight || 1, fovY: (scene.camera.frustum as { fovy?: number }).fovy ?? CMath.toRadians(60) };
  }

  /** Look at `lat`/`lon` on ground `ground` (m AMSL) from `range` metres, tilted as frameRoute does unless `heading`/`pitch` (radians) are given. */
  frameArea(lat: number, lon: number, range: number, ground: number, heading = 0, pitch = CMath.toRadians(-42)) {
    const cam = this.widget.scene.camera;
    cam.lookAtTransform(Matrix4.IDENTITY);
    const target = Cartesian3.fromDegrees(lon, lat, this.H(ground, lat, lon));
    cam.lookAt(target, new HeadingPitchRange(heading, pitch, range));
    cam.lookAtTransform(Matrix4.IDENTITY);
    this.aimAt(target);
  }

  /**
   * The camera was just put here, looking at `target`. The terrain of a new place is coarse
   * at first, in the mountains hundreds of metres too high: Cesium would lift the camera out
   * of it, and leave it there looking past the target. So collision waits until the terrain
   * has loaded, the camera moves on, or `SETTLE_MS`.
   */
  private aimAt(target: Cartesian3) {
    const scene = this.widget.scene;
    const from = Cartesian3.clone(scene.camera.positionWC);
    this.aimed = { target, from };
    // Put somewhere on purpose: the route's profile, when it comes, doesn't move it.
    this.framed = true;
    this.settled?.();
    const ctl = scene.screenSpaceCameraController;
    ctl.enableCollisionDetection = false;
    const until = performance.now() + SETTLE_MS;
    // The first frames still have the tiles of the place before.
    let frames = 0;
    const off = scene.postRender.addEventListener(() => {
      const moved = !Cartesian3.equalsEpsilon(scene.camera.positionWC, from, 0, 0.01);
      if (moved || performance.now() > until || (++frames > 3 && scene.globe.tilesLoaded)) this.settled?.();
      else scene.requestRender();
    });
    this.settled = () => {
      off();
      this.settled = null;
      ctl.enableCollisionDetection = true;
      scene.requestRender();
    };
    scene.requestRender();
  }

  /** Ends the wait started by aimAt, while there is one. */
  private settled: (() => void) | null = null;

  /** Where a mission row's pin stands: on the route, or a camera target beside it. */
  private pinVertex(seq: number) {
    return this.profile?.vertices.find((x) => x.seq === seq) ?? this.profile?.looks?.find((x) => x.seq === seq);
  }

  /** Point the camera at the whole route, or at `points` standing on ground `ground` (m AMSL), tilted. */
  frameRoute(points?: { lat: number; lon: number }[], ground?: number) {
    const pts = points ?? [...(this.profile?.vertices ?? []), ...(this.profile?.looks ?? [])];
    const f = frame(pts);
    if (!f) return;
    const cam = this.widget.scene.camera;
    cam.lookAtTransform(Matrix4.IDENTITY);
    const r = Rectangle.fromDegrees(f.west, f.south, f.east, f.north);
    const centre = Rectangle.center(r);
    const g = ground ?? this.profile?.homeGround ?? this.groundUnderVehicle ?? 0;
    const cLat = CMath.toDegrees(centre.latitude);
    const cLon = CMath.toDegrees(centre.longitude);
    const target = Cartesian3.fromDegrees(cLon, cLat, this.H(g, cLat, cLon));
    const span = Math.max(Cartesian3.distance(Cartesian3.fromDegrees(f.west, f.south), Cartesian3.fromDegrees(f.east, f.north)), 300);
    cam.lookAt(target, new HeadingPitchRange(0, CMath.toRadians(-42), span * 1.1));
    cam.lookAtTransform(Matrix4.IDENTITY);
    this.aimAt(target);
  }

  /** The camera as it is now, to put back later with restoreView(). */
  saveView(): View3D {
    const cam = this.widget.scene.camera;
    const p = cam.positionWC;
    const following = this.camera === "follow" && !cam.transform.equals(Matrix4.IDENTITY);
    return {
      position: [p.x, p.y, p.z],
      heading: cam.heading,
      pitch: cam.pitch,
      roll: cam.roll,
      follow: following ? { heading: cam.heading, pitch: cam.pitch, range: Cartesian3.magnitude(cam.position) } : this.pendingFollow,
    };
  }

  /** Put the camera back exactly where saveView() found it, with no flight. */
  restoreView(v: View3D) {
    const cam = this.widget.scene.camera;
    cam.lookAtTransform(Matrix4.IDENTITY);
    cam.setView({ destination: new Cartesian3(v.position[0], v.position[1], v.position[2]), orientation: { heading: v.heading, pitch: v.pitch, roll: v.roll } });
    this.pendingFollow = v.follow;
    this.steering = false;
    this.widget.scene.requestRender();
  }

  /** The distance the Follow camera takes when it next starts following (keeping a restored angle). */
  setPendingFollowRange(range: number) {
    const p = this.pendingFollow;
    this.pendingFollow = { heading: p?.heading ?? this.widget.scene.camera.heading, pitch: p?.pitch ?? CMath.toRadians(-30), range };
  }

  // ---------------------------------------------------------------- live

  setCamera(mode: Camera3D) {
    if (mode === this.camera) return;
    // Taking over a Chase or Top view (the wheel, a drag, the zoom buttons) hands it to Follow:
    // the camera already circles the vehicle, so Follow keeps steering it live from where it is
    // instead of jumping to its first angle.
    const cam = this.widget.scene.camera;
    const takeover = mode === "follow" && (this.camera === "chase" || this.camera === "top") && !cam.transform.equals(Matrix4.IDENTITY);
    this.camera = mode;
    const ctl = this.widget.scene.screenSpaceCameraController;
    ctl.enableInputs = mode !== "pilot";
    if (mode === "free") this.widget.scene.camera.lookAtTransform(Matrix4.IDENTITY);
    this.steering = takeover;
    if (takeover) this.pendingFollow = null;
    this.vehicle.show = mode !== "pilot" && !!this.lastVeh;
    if (mode === "pilot") this.drop.show = this.foot.show = this.aglTag.show = false;
    this.widget.scene.requestRender();
  }

  /** Ground under the vehicle (m AMSL), looked up now and then by the caller. */
  setGroundUnderVehicle(g: number | null) {
    if (g !== this.groundUnderVehicle) this.drawnRev = -1; // redraw the drop line
    this.groundUnderVehicle = g;
  }

  /** Move the active vehicle, its trail and the camera. Cheap when nothing changed. */
  updateVehicle(t: Telemetry | null, icon: string, tag: string) {
    const scene = this.widget.scene;
    if (!t || !t.has_position) {
      if (this.vehicle.show) {
        this.vehicle.show = false;
        this.vehicleTag.show = false;
        this.vehicleTagWanted = false;
        this.drop.show = this.foot.show = this.aglTag.show = false;
        scene.requestRender();
      }
      return;
    }
    const v = { lat: t.lat, lon: t.lon, alt: t.alt_msl, hdg: t.heading };
    // Also redraw when heights draw differently (exaggeration changed).
    const moved =
      !this.lastVeh || this.lastVeh.lat !== v.lat || this.lastVeh.lon !== v.lon || this.lastVeh.alt !== v.alt || this.lastVeh.hdg !== v.hdg || this.drawnRev !== this.heightRev;
    this.drawnRev = this.heightRev;
    if (icon !== this.vehicleIcon) {
      this.vehicleIcon = icon;
      this.vehicle.image = svgImage(icon).src;
    }
    const at = this.pos(v.lat, v.lon, v.alt);
    // The tag changes without moving too (no link, mode, battery).
    if (this.vehicleTagText !== tag) {
      this.vehicleTagText = tag;
      scene.requestRender();
    }
    if (moved) {
      this.vehicle.position = at;
      this.vehicleTag.position = at;
      if (this.groundUnderVehicle !== null) {
        const foot = this.pos(v.lat, v.lon, this.groundUnderVehicle);
        const agl = v.alt - this.groundUnderVehicle;
        const airborne = agl > 2 && this.camera !== "pilot" && !this.opts.fpv;
        this.drop.positions = [at, foot];
        this.drop.show = airborne;
        this.foot.position = foot;
        this.foot.show = airborne;
        this.aglTag.position = Cartesian3.lerp(at, foot, 0.55, new Cartesian3());
        this.aglTag.show = airborne && !this.opts.editable;
        const text = alt(agl);
        if (this.aglTag.text !== text) this.aglTag.text = text;
      }
    }
    this.vehHome = t.has_home ? { lat: t.home_lat, lon: t.home_lon, alt: t.home_alt } : null;
    this.syncHome();
    if (!this.vehicle.show && this.camera !== "pilot" && !this.opts.fpv) this.vehicle.show = true;
    // No tag when the "Vehicle label" setting hides labels (an empty tag would still draw its plate).
    const tagShown = this.vehicle.show && tag !== "";
    if (this.vehicleTagWanted !== tagShown) {
      this.vehicleTagWanted = tagShown;
      scene.requestRender();
    }
    // The icon points along the heading as seen on screen.
    this.vehicle.rotation = -CMath.toRadians(v.hdg) + scene.camera.heading;
    this.lastVeh = v;
    if (!this.opts.fpv) this.steer(t, at);
    if (moved) scene.requestRender();
  }

  private steer(t: Telemetry, at: Cartesian3) {
    const cam = this.widget.scene.camera;
    const mode = this.camera;
    if (mode === "free") return;
    if (mode === "pilot") {
      // Telemetry pitch is in radians; pilotView works in degrees.
      const pv = pilotView(t.heading, CMath.toDegrees(t.pitch));
      cam.lookAtTransform(Matrix4.IDENTITY);
      // Never under the drawn ground (its black underside would stand in for the sky).
      cam.setView({ destination: this.pos(t.lat, t.lon, this.aboveDrawnGround(t.lat, t.lon, t.alt_msl + 0.5)), orientation: { heading: CMath.toRadians(pv.heading), pitch: CMath.toRadians(pv.pitch), roll: 0 } });
      return;
    }
    const fixed = cameraOffset(mode, t.heading, t.groundspeed);
    if (fixed) {
      cam.lookAt(at, new HeadingPitchRange(CMath.toRadians(fixed.heading), CMath.toRadians(fixed.pitch), fixed.range));
      return;
    }
    // Follow: keep the user's angle and distance, move with the vehicle.
    if (!this.steering || cam.transform.equals(Matrix4.IDENTITY)) {
      this.steering = true;
      const p = this.pendingFollow;
      this.pendingFollow = null;
      cam.lookAt(at, p ? new HeadingPitchRange(p.heading, p.pitch, p.range) : new HeadingPitchRange(cam.heading, CMath.toRadians(-30), 900));
      return;
    }
    const range = Cartesian3.magnitude(cam.position);
    cam.lookAt(at, new HeadingPitchRange(cam.heading, cam.pitch, range));
  }

  private fpvLast = "";
  private fpvM = new Matrix4();
  private fpvDir = new Cartesian3();
  private fpvUp = new Cartesian3();
  private eyeCarto = new Cartographic();

  /** This height (m AMSL), or higher: at least 1.5 m over the ground Cesium has drawn here. */
  private aboveDrawnGround(lat: number, lon: number, amsl: number): number {
    const drawn = this.widget.scene.globe.getHeight(Cartographic.fromDegrees(lon, lat, 0, this.eyeCarto));
    if (drawn === undefined || !Number.isFinite(drawn)) return amsl;
    return Math.max(amsl, drawn / (this.sources.exaggeration || 1) - geoidHeight(lat, lon) + 1.5);
  }

  /**
   * Synthetic vision: the camera at the vehicle (`amsl`, kept above the ground
   * under it), looking along `forward` with `up` (east-north-up), with this
   * vertical field of view in degrees. Renders only when something changed.
   */
  fpvView(lat: number, lon: number, amsl: number, forward: Vec3, up: Vec3, vfovDeg: number) {
    const scene = this.widget.scene;
    const w = scene.canvas.clientWidth;
    const h = scene.canvas.clientHeight;
    if (w < 2 || h < 2) return;
    const g = this.groundUnderVehicle;
    // On the ground the eye sits a little up, never inside the terrain: neither
    // the ground looked up for the vehicle nor the ground Cesium has drawn here.
    // The two differ (Cesium World Terrain against the app's own heights, and
    // with each level of detail), and an eye just under the drawn ground sees
    // its black underside where the sky should be, blinking as samples and
    // tiles move it in and out.
    const eye = this.aboveDrawnGround(lat, lon, g !== null ? Math.max(amsl + 0.3, g + 1.5) : amsl);
    const key = `${lat.toFixed(7)},${lon.toFixed(7)},${eye.toFixed(2)},${forward.map((v) => v.toFixed(5))},${up.map((v) => v.toFixed(5))},${vfovDeg.toFixed(2)},${w}x${h}`;
    if (key === this.fpvLast) return;
    this.fpvLast = key;
    const at = this.pos(lat, lon, eye);
    FixedFrameTransforms.eastNorthUpToFixedFrame(at, undefined, this.fpvM);
    const dir = Matrix4.multiplyByPointAsVector(this.fpvM, Cartesian3.fromArray(forward, 0, this.fpvDir), this.fpvDir);
    const upv = Matrix4.multiplyByPointAsVector(this.fpvM, Cartesian3.fromArray(up, 0, this.fpvUp), this.fpvUp);
    const cam = scene.camera;
    const fr = cam.frustum as PerspectiveFrustum;
    // Cesium's fov is across the wider side.
    const aspect = w / h;
    const v = CMath.toRadians(Math.min(170, Math.max(1, vfovDeg)));
    fr.fov = aspect >= 1 ? Math.min(CMath.toRadians(175), 2 * Math.atan(Math.tan(v / 2) * aspect)) : v;
    cam.lookAtTransform(Matrix4.IDENTITY);
    cam.setView({ destination: at, orientation: { direction: dir, up: upv } });
    scene.requestRender();
  }

  /**
   * The active vehicle's trail: the points the 2D map draws (live.trail), so
   * 3D shows the flight so far, also when it opens mid-flight or another
   * vehicle becomes the active one. `rev` changes when the list is replaced.
   */
  syncTrail(points: readonly TrailPoint[], rev: number) {
    const replaced = rev !== this.trailRev || this.trailHeightRev !== this.heightRev;
    this.trailRev = rev;
    this.trailHeightRev = this.heightRev;
    if (this.trailLine.sync(points, replaced, performance.now())) this.widget.scene.requestRender();
  }

  updateFleet(
    vs: FleetVehicle[],
    active: number | null,
    iconOf: (v: FleetVehicle) => string,
    labelOf: (v: FleetVehicle) => string,
    trails: Record<number, readonly TrailPoint[]> = {},
    colorOf: (v: FleetVehicle) => string = () => "#38bdf8",
  ) {
    const seen = new Set<number>();
    let changed = false;
    for (const v of vs) {
      if (v.sysid === active) continue;
      // A vehicle without a position now keeps its trail (the points stay valid); only its icon and tag hide.
      if (!v.has_position && !this.fleetB.has(v.sysid)) continue;
      seen.add(v.sysid);
      let e = this.fleetB.get(v.sysid);
      if (!e) {
        const line = this.lines.add({ positions: [], width: 1.6 });
        e = {
          b: this.craft.add({ position: Cartesian3.ZERO, width: 32, height: 32, disableDepthTestDistance: Number.POSITIVE_INFINITY, id: { veh: v.sysid } satisfies Picked }),
          l: this.labels.add({
            position: Cartesian3.ZERO,
            font: LABEL_FONT,
            showBackground: true,
            backgroundColor: LABEL_BG,
            fillColor: Color.WHITE,
            pixelOffset: new Cartesian2(0, -28),
            verticalOrigin: VerticalOrigin.BOTTOM,
            disableDepthTestDistance: Number.POSITIVE_INFINITY,
          }),
          icon: "",
          text: "",
          line,
          trail: new Trail3D<Cartesian3>(
            (p) => (line.positions = p),
            (lat, lon, alt) => this.pos(lat, lon, alt),
          ),
          heightRev: this.heightRev,
          color: "",
        };
        this.fleetB.set(v.sysid, e);
      }
      // Its trail, in its colour, as on the 2D map.
      const color = colorOf(v);
      if (e.color !== color) {
        e.color = color;
        e.line.material = Material.fromType("Color", { color: Color.fromCssColorString(color).withAlpha(0.5) });
        changed = true;
      }
      if (e.trail.sync(trails[v.sysid] ?? [], e.heightRev !== this.heightRev, performance.now())) changed = true;
      e.heightRev = this.heightRev;
      if (!v.has_position) {
        if (e.b.show) {
          e.b.show = false;
          e.text = ""; // layoutTags hides an empty tag
          changed = true;
        }
        continue;
      }
      if (!e.b.show) {
        e.b.show = true;
        changed = true;
      }
      const at = this.pos(v.lat, v.lon, v.alt_msl);
      const icon = iconOf(v);
      if (icon !== e.icon) {
        e.icon = icon;
        e.b.image = svgImage(icon).src;
      }
      if (!e.b.position.equals(at)) {
        e.b.position = at;
        e.l.position = at;
        changed = true;
      }
      e.b.rotation = -CMath.toRadians(v.heading) + this.widget.scene.camera.heading;
      const label = labelOf(v);
      if (e.text !== label) {
        e.text = label;
        changed = true;
      }
    }
    for (const [id, e] of this.fleetB) {
      if (seen.has(id)) continue;
      this.craft.remove(e.b);
      this.labels.remove(e.l);
      this.lines.remove(e.line);
      this.fleetB.delete(id);
      changed = true;
    }
    if (changed) this.widget.scene.requestRender();
  }

  /**
   * Give each vehicle tag a spot as the 2D map does (placeLabels): above its
   * vehicle when there is room, else below, right or left, else the name
   * only, else hidden. The active vehicle's tag always shows. Runs before
   * every render, so tags move with the camera.
   */
  private layoutTags() {
    const scene = this.widget.scene;
    const items: { id: number; l: Label; text: string; at: Cartesian3; r: number }[] = [];
    if (this.vehicleTagWanted) items.push({ id: -1, l: this.vehicleTag, text: this.vehicleTagText, at: this.vehicleTag.position, r: 26 });
    else this.vehicleTag.show = false;
    for (const [id, e] of this.fleetB) {
      if (e.text) items.push({ id, l: e.l, text: e.text, at: e.b.position, r: 18 });
      else e.l.show = false;
    }
    const boxes: LabelBox[] = [];
    for (const it of items) {
      const p = SceneTransforms.worldToWindowCoordinates(scene, it.at, new Cartesian2());
      if (!p) {
        it.l.show = false;
        continue;
      }
      boxes.push({ id: it.id, x: p.x, y: p.y, w: tagWidth(it.text), wCompact: tagWidth(tagName(it.text)), h: TAG_H, prio: it.id === -1 ? 0 : 1, r: it.r });
    }
    const placed = placeLabels(boxes, { w: scene.canvas.clientWidth, h: scene.canvas.clientHeight });
    for (const it of items) {
      const p = placed.get(it.id);
      if (!p) continue;
      it.l.show = !p.hidden;
      it.l.text = p.compact ? tagName(it.text) : it.text;
      it.l.horizontalOrigin = HorizontalOrigin.LEFT;
      it.l.verticalOrigin = VerticalOrigin.TOP;
      const off = it.l.pixelOffset;
      if (off.x !== p.dx || off.y !== p.dy) it.l.pixelOffset = new Cartesian2(p.dx, p.dy);
    }
  }

  /** Each traffic tag right or left of its icon, a line up or down, or hidden (lib/labelDeclutter.ts); nearest first. */
  private declutterTraffic() {
    if (!this.trafficB.size) return;
    const scene = this.widget.scene;
    const cam = scene.camera.positionWC;
    const shown: { e: { b: Billboard; l: Label }; at: Cartesian2; d: number; w: number }[] = [];
    for (const e of this.trafficB.values()) {
      const at = e.tag ? scene.cartesianToCanvasCoordinates(e.b.position, new Cartesian2()) : undefined;
      if (!at) {
        e.l.show = false;
        continue;
      }
      shown.push({ e, at, d: Cartesian3.distance(cam, e.b.position), w: trafficTagWidth(e.l.text) });
    }
    shown.sort((a, b) => a.d - b.d);
    const spots = declutterTags(
      shown.map((s) => ({ x: s.at.x, y: s.at.y, w: s.w, h: TRAFFIC_TAG_H })),
      { w: scene.canvas.clientWidth, h: scene.canvas.clientHeight },
    );
    shown.forEach(({ e }, i) => {
      const p = spots[i];
      if (e.l.show !== p.show) e.l.show = p.show;
      const origin = p.side === "right" ? HorizontalOrigin.LEFT : HorizontalOrigin.RIGHT;
      if (e.l.horizontalOrigin !== origin) e.l.horizontalOrigin = origin;
      const ox = p.side === "right" ? 14 : -14;
      if (e.l.pixelOffset.x !== ox || e.l.pixelOffset.y !== p.dy) e.l.pixelOffset = new Cartesian2(ox, p.dy);
    });
  }

  /** Aircraft as on the 2D map: its silhouettes, warning colours, fading and tags. */
  updateTraffic(ts: TrafficTarget[], look: TrafficLook) {
    const seen = new Set<string>();
    let lines = 0;
    if (look.show) {
      for (const t of ts) {
        // On the ground, or no altitude reported: shown where it is, on the ground.
        const alt = t.on_ground || t.alt === null ? this.groundAmsl(t.lat, t.lon) : t.alt;
        if (alt === null) continue;
        seen.add(t.icao);
        let e = this.trafficB.get(t.icao);
        if (!e) {
          e = {
            b: this.bbs.add({ position: Cartesian3.ZERO, disableDepthTestDistance: Number.POSITIVE_INFINITY, id: { icao: t.icao } satisfies Picked }),
            l: this.labels.add({
              position: Cartesian3.ZERO,
              font: "500 11px Inter, sans-serif",
              showBackground: true,
              backgroundColor: LABEL_BG,
              pixelOffset: new Cartesian2(14, 0),
              horizontalOrigin: HorizontalOrigin.LEFT,
              // Centred on the icon's line, as declutterTags places it.
              verticalOrigin: VerticalOrigin.CENTER,
              disableDepthTestDistance: Number.POSITIVE_INFINITY,
            }),
            icon: "",
            tag: true,
          };
          this.trafficB.set(t.icao, e);
        }
        const at = this.pos(t.lat, t.lon, alt);
        e.b.position = at;
        e.l.position = at;
        const selected = t.icao === look.selected;
        const ic = trafficIcon(t, selected);
        if (ic.key !== e.icon) {
          e.icon = ic.key;
          e.b.setImage(ic.key, ic.canvas());
          e.b.width = e.b.height = ic.size;
        }
        const alpha = selected ? 1 : ageAlpha(t.age_ms);
        const color = Color.fromCssColorString(ic.color);
        e.b.color = Color.WHITE.withAlpha(alpha);
        e.b.rotation = ic.turns ? -CMath.toRadians(t.track ?? 0) + this.widget.scene.camera.heading : 0;
        e.tag = look.labels;
        e.l.text = `${targetName(t)} ${targetDetail(t)}`;
        e.l.fillColor = (selected ? Color.fromCssColorString("#111113") : t.threat !== "none" ? color : TRAFFIC_TEXT).withAlpha(alpha);
        e.l.backgroundColor = selected ? color : LABEL_BG.withAlpha(LABEL_BG.alpha * alpha);
        for (const r of look.trail?.(t) ?? []) lines = this.trafficLine(lines, r);
        const ahead = trafficLeader(t);
        if (ahead) lines = this.trafficLine(lines, { color: ic.color, alpha, pts: [{ lat: t.lat, lon: t.lon, alt }, { ...ahead, alt }] }, true);
      }
    }
    for (const [id, e] of this.trafficB) {
      if (seen.has(id)) continue;
      this.bbs.remove(e.b);
      this.labels.remove(e.l);
      this.trafficB.delete(id);
    }
    for (let i = lines; i < this.trafficLines.length; i++) this.trafficLines.get(i).show = false;
    this.widget.scene.requestRender();
  }

  /** Draw one run of an aircraft's trail (or the dashed line ahead of one) with line `i`; returns the next free line. */
  private trafficLine(i: number, r: TrailRun, dashed = false): number {
    const at: Cartesian3[] = [];
    for (const p of r.pts) if (p.alt !== null) at.push(this.pos(p.lat, p.lon, p.alt));
    if (at.length < 2) return i;
    const line = i < this.trafficLines.length ? this.trafficLines.get(i) : this.trafficLines.add({ positions: [] });
    const whole = r.alpha === 1 && !dashed;
    const look = `${r.color} ${r.alpha.toFixed(2)} ${dashed}`;
    if (this.trafficLook[i] !== look) {
      this.trafficLook[i] = look;
      const color = Color.fromCssColorString(r.color).withAlpha(r.alpha);
      // The selected aircraft's trail has a dark edge, as on the 2D map, so white and yellow show on light maps.
      line.width = whole ? 5 : 1.6;
      line.material = whole
        ? Material.fromType("PolylineOutline", { color, outlineWidth: 2, outlineColor: Color.BLACK.withAlpha(0.45) })
        : dashed
          ? Material.fromType("PolylineDash", { color, dashLength: 8 })
          : Material.fromType("Color", { color });
    }
    line.positions = at;
    line.show = true;
    return i + 1;
  }

  /** Point north, keep the tilt. */
  north() {
    const cam = this.widget.scene.camera;
    if (this.camera === "follow" && !cam.transform.equals(Matrix4.IDENTITY)) {
      cam.lookAt(Matrix4.getTranslation(cam.transform, new Cartesian3()), new HeadingPitchRange(0, cam.pitch, Cartesian3.magnitude(cam.position)));
    } else {
      const c = this.centre();
      if (c) {
        const range = Cartesian3.distance(cam.positionWC, c);
        cam.lookAt(c, new HeadingPitchRange(0, cam.pitch, range));
        cam.lookAtTransform(Matrix4.IDENTITY);
      }
    }
    this.widget.scene.requestRender();
  }

  zoom(inwards: boolean) {
    // Chase and Top put the camera back at their own distance every frame: zooming hands the view to Follow, as the wheel does.
    if (this.camera === "chase" || this.camera === "top") {
      // Now, so no Chase/Top frame puts the range back before the chip catches up.
      this.setCamera("follow");
      this.opts.onUserCamera();
    }
    const cam = this.widget.scene.camera;
    // Around the vehicle (Follow) step by the distance to it; a free camera by the distance to the ground it looks at.
    const c = cam.transform.equals(Matrix4.IDENTITY) ? this.centre() : undefined;
    const d = !cam.transform.equals(Matrix4.IDENTITY) ? Cartesian3.magnitude(cam.position) : c ? Cartesian3.distance(cam.positionWC, c) : 500;
    if (inwards) cam.zoomIn(d * 0.35);
    else cam.zoomOut(d * 0.5);
    this.widget.scene.requestRender();
  }

  /** What the camera looks at: the ground in the middle of the view. */
  private centre(): Cartesian3 | undefined {
    const scene = this.widget.scene;
    const c = new Cartesian2(scene.canvas.clientWidth / 2, scene.canvas.clientHeight / 2);
    const ray = scene.camera.getPickRay(c);
    if (!ray) return undefined;
    return scene.globe.show ? scene.globe.pick(ray, scene) : scene.pickPosition(c);
  }

  // ---------------------------------------------------------------- input

  private pickPin(pos: Cartesian2): number | null {
    const picked = this.widget.scene.pick(pos);
    const id = picked?.id as (Entity & { tag?: PinTag }) | undefined;
    return id?.tag?.wp ?? null;
  }

  private groundAt(pos: Cartesian2): { lat: number; lon: number } | null {
    const p = this.pickAt(pos);
    return p ? { lat: p.lat, lon: p.lon } : null;
  }

  /**
   * What is under a screen point: a building's surface when the buildings
   * layer is under the mouse (depth buffer), else the terrain. Heights come
   * back above sea level, with exaggeration undone.
   */
  pickAt(pos: Cartesian2): GroundPick | null {
    // Asked by several for the same mouse move (the drawing, the cursor's info box).
    const at = [pos.x, pos.y, (this.widget.scene as unknown as { frameState: { frameNumber: number } }).frameState.frameNumber].join();
    if (this.lastPick?.at !== at) this.lastPick = { at, pick: this.lookAt(pos) };
    return this.lastPick.pick;
  }
  private lastPick: { at: string; pick: GroundPick | null } | null = null;

  private lookAt(pos: Cartesian2): GroundPick | null {
    const scene = this.widget.scene;
    let c: Cartesian3 | undefined;
    if (this.tileset && scene.pickPositionSupported) {
      // Anything drawn over a roof (a POI, a ring, a footprint) is picked first: look under it for the buildings.
      const hits = scene.drillPick(pos, 5);
      if (hits.some((hit) => hit && (hit.tileset === this.tileset || hit.primitive === this.tileset))) c = scene.pickPosition(pos);
    }
    if (!c && scene.globe.show) {
      const ray = scene.camera.getPickRay(pos);
      c = ray ? scene.globe.pick(ray, scene) : undefined;
    } else if (!c && scene.pickPositionSupported) c = scene.pickPosition(pos);
    if (!c) return null;
    const g = Cartographic.fromCartesian(c);
    if (!g) return null;
    const lat = CMath.toDegrees(g.latitude);
    const lon = CMath.toDegrees(g.longitude);
    const k = this.sources.exaggeration || 1;
    // From far away the ground is drawn from coarse tiles: its height there means nothing.
    const near = Cartesian3.distance(scene.camera.positionWC, c) < 20000;
    const amsl = near && Number.isFinite(g.height) ? g.height / k - geoidHeight(lat, lon) : null;
    return { lat, lon, amsl };
  }

  /** What is under a point given in window (client) coordinates. */
  pickClient(x: number, y: number): GroundPick | null {
    const r = this.widget.scene.canvas.getBoundingClientRect();
    if (x < r.left || y < r.top || x > r.right || y > r.bottom) return null;
    return this.pickAt(new Cartesian2(x - r.left, y - r.top));
  }

  /** Listen to Fly map clicks on the ground that nothing else took (`at`: canvas pixels); return true to take one. */
  onGroundClick(fn: (lat: number, lon: number, at: { x: number; y: number }) => boolean): () => void {
    this.groundClickFns.push(fn);
    return () => {
      this.groundClickFns = this.groundClickFns.filter((f) => f !== fn);
    };
  }

  /** Where a point on the ground is on screen (canvas pixels), at the height the ground is drawn there; null when not in view. */
  screenOf(lat: number, lon: number): { x: number; y: number } | null {
    const h = this.widget.scene.globe.getHeight(Cartographic.fromDegrees(lon, lat));
    const p = SceneTransforms.worldToWindowCoordinates(this.widget.scene, Cartesian3.fromDegrees(lon, lat, h !== undefined && Number.isFinite(h) ? h : 0), new Cartesian2());
    return p ? { x: p.x, y: p.y } : null;
  }

  /** Whether there is a globe to lay lines over (Google's 3D tiles bring their own ground). */
  get hasGlobe(): boolean {
    return this.widget.scene.globe.show;
  }

  /**
   * A line over the ground as it is drawn now, in short steps so it follows it. For what changes with
   * every mouse move: draping it properly takes longer than the next move does to come.
   */
  overGround(line: [number, number][]): Cartesian3[] {
    const { globe, camera } = this.widget.scene;
    // Just clear of the ground, more so from far away, where the ground is drawn coarser.
    const lift = Math.max(1, camera.positionCartographic.height / 400);
    const steps = Math.max(1, Math.floor(GROUND_STEPS / Math.max(1, line.length - 1)));
    const out: Cartesian3[] = [];
    line.forEach(([lat, lon], i) => {
      const [a, b] = line[Math.max(0, i - 1)];
      for (let k = i ? 1 : steps; k <= steps; k++) {
        const f = k / steps;
        const c = Cartographic.fromDegrees(b + (lon - b) * f, a + (lat - a) * f);
        c.height = (globe.getHeight(c) ?? 0) + lift;
        out.push(Cartographic.toCartesian(c));
      }
    });
    return out;
  }

  /** Where a mission item's pin is on screen (canvas pixels); null when it has none, or it is behind the camera. */
  pinOnScreen(seq: number): { x: number; y: number } | null {
    // A long plan's pin may have no room on the map now: its place is known all the same.
    const at = this.pins.get(seq)?.position?.getValue(undefined as never) ?? this.spots.find((s) => s.seq === seq)?.at;
    const p = at && SceneTransforms.worldToWindowCoordinates(this.widget.scene, at, new Cartesian2());
    return p ? { x: p.x, y: p.y } : null;
  }

  /** Listen to drags of draggable handles; returns the way to stop. */
  onHandle(fn: HandleFn): () => void {
    this.handleFns.push(fn);
    return () => {
      this.handleFns = this.handleFns.filter((f) => f !== fn);
    };
  }

  /**
   * What can be dragged under (or right beside) a screen point, by where things are, without asking the
   * graphics card: that draws the scene again for each look, far too slow for every mouse move.
   */
  private near(pos: Cartesian2): "handle" | "pin" | null {
    const { scene, entities } = this.widget;
    /** On its icon, or on the text beside it. */
    const over = (at: Cartesian3 | undefined, size: number, text = "", dx = 0) => {
      const p = at && SceneTransforms.worldToWindowCoordinates(scene, at, new Cartesian2());
      if (!p) return false;
      const [x, y] = [pos.x - p.x, pos.y - p.y];
      return Math.max(Math.abs(x), Math.abs(y)) <= size / 2 + 3 || (!!text && Math.abs(y) <= 13 && x > 0 && x <= dx + text.length * 8 + 14);
    };
    const now = undefined as never;
    if (this.handleFns.length)
      for (const e of entities.values) {
        if ((e as unknown as { handle?: string }).handle === undefined || !e.show || !e.billboard) continue;
        let at = e.position?.getValue(now) as Cartesian3 | undefined;
        if (at && (e.billboard.heightReference?.getValue(now) as HeightReference | undefined) === HeightReference.CLAMP_TO_GROUND) {
          const c = Cartographic.fromCartesian(at);
          const h = scene.globe.getHeight(c);
          if (h !== undefined) at = Cartesian3.fromRadians(c.longitude, c.latitude, h);
        }
        const offset = e.label?.pixelOffset?.getValue(now) as Cartesian2 | undefined;
        if (over(at, (e.billboard.width?.getValue(now) as number | undefined) ?? 16, e.label?.text?.getValue(now) as string | undefined, offset?.x)) return "handle";
      }
    for (const h of this.heights) if (h.e.billboard && over(h.e.position?.getValue(now), 26, h.shown ? h.text : "", 21)) return "pin";
    return null;
  }

  private pickHandle(pos: Cartesian2): string | null {
    if (!this.handleFns.length) return null;
    for (const hit of this.widget.scene.drillPick(pos, 4)) {
      const k = (hit?.id as { handle?: string } | undefined)?.handle;
      if (typeof k === "string") return k;
    }
    return null;
  }

  private pickClick(pos: Cartesian2): string | null {
    if (!this.handleFns.length) return null;
    for (const hit of this.widget.scene.drillPick(pos, 4)) {
      const k = (hit?.id as { click?: string } | undefined)?.click;
      if (typeof k === "string") return k;
    }
    return null;
  }

  private emitHandle(key: string, ev: Parameters<HandleFn>[1], at: GroundPick | null) {
    for (const f of this.handleFns) f(key, ev, at);
  }

  /** The vehicle or traffic icon at a screen point, if any. */
  private pickThing(pos: Cartesian2): Picked | null {
    const id = this.widget.scene.pick(pos)?.id as Picked | undefined;
    return id && typeof id === "object" && (id.veh !== undefined || id.icao !== undefined) ? id : null;
  }

  private client(pos: Cartesian2) {
    const r = this.widget.scene.canvas.getBoundingClientRect();
    return { x: r.left + pos.x, y: r.top + pos.y };
  }

  private wireInput() {
    const h = this.handler;
    const scene = this.widget.scene;
    const userMoved = () => {
      if (this.camera === "chase" || this.camera === "top") {
      // Now, so no Chase/Top frame puts the range back before the chip catches up.
      this.setCamera("follow");
      this.opts.onUserCamera();
    }
    };
    h.setInputAction(userMoved, ScreenSpaceEventType.WHEEL);
    h.setInputAction(userMoved, ScreenSpaceEventType.RIGHT_DOWN);
    h.setInputAction((e: { position: Cartesian2 }) => {
      this.handleClicked = false;
      if (this.opts.drawing?.()) return;
      // A handle (a survey corner on Plan, an orbit radius on Fly): drag it, not the view.
      const near = this.near(e.position);
      const hk = near && this.pickHandle(e.position);
      if (hk !== null) {
        const leg = this.legDots.get(hk);
        this.handleDrag = { key: hk, moved: false, air: leg && { grab: this.grabAt(leg.dot, e.position), amsl: leg.amsl } };
        scene.screenSpaceCameraController.enableInputs = false;
        this.emitHandle(hk, "start", null);
        return;
      }
      // Dragging the view in a steered mode hands the camera to the user.
      if (!this.opts.editable) return userMoved();
      const seq = near && this.pickPin(e.position);
      if (seq === null) return;
      const ent = this.pins.get(seq);
      const p = ent?.position?.getValue(undefined as never);
      // Metres per CSS pixel at the pin's distance.
      const mpp = p ? scene.camera.getPixelSize(new BoundingSphere(p, 1), scene.drawingBufferWidth, scene.drawingBufferHeight) * (scene.drawingBufferHeight / Math.max(1, scene.canvas.clientHeight)) : 1;
      this.drag = { seq, startY: e.position.y, mpp, shift: false, moved: false, dz: 0 };
      scene.screenSpaceCameraController.enableInputs = false;
    }, ScreenSpaceEventType.LEFT_DOWN);
    const startShift = (e: { position: Cartesian2 }) => {
      if (!this.opts.editable || this.opts.drawing?.()) return;
      const seq = this.pickPin(e.position);
      if (seq === null) return;
      this.drag = { seq, startY: e.position.y, mpp: 1, shift: true, moved: false, dz: 0, grab: this.grabAt(this.pins.get(seq), e.position) };
      scene.screenSpaceCameraController.enableInputs = false;
    };
    h.setInputAction(startShift, ScreenSpaceEventType.LEFT_DOWN, KeyboardEventModifier.SHIFT);
    const move = (e: { endPosition: Cartesian2 }) => {
      const hd = this.handleDrag;
      if (hd) {
        // A leg's dot hangs in the air, the other handles stand on the ground.
        const level = hd.air && this.dragLevel(hd.air.grab, e.endPosition);
        const at: GroundPick | null = hd.air ? (level ? { ...level, amsl: hd.air.amsl } : null) : this.pickAt(e.endPosition);
        if (at) {
          hd.moved = true;
          this.emitHandle(hd.key, "move", at);
        }
        return;
      }
      const d = this.drag;
      if (!d) {
        if (this.opts.drawing?.()) scene.canvas.style.cursor = "crosshair";
        else if (this.opts.editable) scene.canvas.style.cursor = { handle: "move", pin: "ns-resize", none: "crosshair" }[this.near(e.endPosition) ?? "none"];
        else if (this.handleFns.length) scene.canvas.style.cursor = this.near(e.endPosition) === "handle" ? "ew-resize" : "";
        this.opts.onHover?.(() => this.pickAt(e.endPosition));
        return;
      }
      d.moved = true;
      const ent = this.pins.get(d.seq);
      if (!ent || (!d.shift && this.deliveryPins.has(d.seq))) return;
      if (d.shift) {
        const g = this.dragLevel(d.grab, e.endPosition);
        if (!g) return;
        d.at = g;
        const v = this.pinVertex(d.seq);
        if (v?.amsl != null) ent.position = new ConstantPositionProperty(this.pos(g.lat, g.lon, v.amsl));
      } else {
        d.dz = dragMetres(d.startY - e.endPosition.y, d.mpp, this.sources.exaggeration);
        const v = this.pinVertex(d.seq);
        if (v?.amsl != null) {
          ent.position = new ConstantPositionProperty(this.pos(v.lat, v.lon, v.amsl + d.dz));
          if (ent.label) ent.label.text = new ConstantProperty(dragText(d.dz));
          // The line and curtain follow, yellow where it comes too low.
          if (this.profile) this.redrawRoute(raiseRow(this.profile, d.seq, d.dz));
        }
      }
      scene.requestRender();
    };
    h.setInputAction(move, ScreenSpaceEventType.MOUSE_MOVE);
    // Cesium reports moves with Shift held as their own event.
    h.setInputAction(move, ScreenSpaceEventType.MOUSE_MOVE, KeyboardEventModifier.SHIFT);
    const end = () => {
      const hd = this.handleDrag;
      if (hd) {
        this.handleDrag = null;
        scene.screenSpaceCameraController.enableInputs = this.camera !== "pilot" && !this.opts.fpv;
        this.emitHandle(hd.key, hd.moved ? "end" : "click", null);
        // Cesium may still send a click after a short drag: that click is not on the ground.
        this.handleClicked = true;
        return;
      }
      const d = this.drag;
      this.drag = null;
      scene.screenSpaceCameraController.enableInputs = this.camera !== "pilot" && !this.opts.fpv;
      if (!d) return;
      if (!d.moved || (!d.shift && this.deliveryPins.has(d.seq))) {
        // A delivery's heights are set in its card: a plain drag of its pin is a click.
        if (d.moved) this.redrawMission();
        this.opts.onSelectWp(d.seq);
        return;
      }
      if (d.shift && d.at) this.opts.onMoveWp(d.seq, { lat: d.at.lat, lon: d.at.lon });
      else if (!d.shift && d.dz !== 0) this.opts.onMoveWp(d.seq, { dz: d.dz });
      else this.redrawMission();
    };
    h.setInputAction(end, ScreenSpaceEventType.LEFT_UP);
    h.setInputAction(end, ScreenSpaceEventType.LEFT_UP, KeyboardEventModifier.SHIFT);
    const flyClick = (multi: boolean) => (e: { position: Cartesian2 }) => {
      // A delivery's package pin selects it, as on the 2D Fly map.
      const pinSeq = this.pickPin(e.position);
      if (pinSeq !== null && this.deliveryPins.has(pinSeq)) return this.opts.onSelectWp(pinSeq);
      const thing = this.opts.onPick ? this.pickThing(e.position) : null;
      const c = this.client(e.position);
      if (thing && this.opts.onPick!(thing, "click", c.x, c.y, multi)) return;
      // The Fly map's tools first (a camera point, the end of a measure)...
      const at = this.opts.onFlyClick ? this.pickAt(e.position) : null;
      if (at && this.opts.onFlyClick!(at)) return;
      // ...then a plugin's live shape with a card (pluginLayers3d.ts), found by where the click is on the ground, as on the 2D map.
      if (this.groundClickFns.length) {
        const g = this.groundAt(e.position);
        if (g) this.groundClickFns.some((f) => f(g.lat, g.lon, { x: e.position.x, y: e.position.y }));
      }
    };
    if (!this.opts.editable) {
      // Shift/Ctrl adds a vehicle to the selection, as on the 2D map.
      h.setInputAction(flyClick(true), ScreenSpaceEventType.LEFT_CLICK, KeyboardEventModifier.SHIFT);
      h.setInputAction(flyClick(true), ScreenSpaceEventType.LEFT_CLICK, KeyboardEventModifier.CTRL);
      h.setInputAction((e: { position: Cartesian2 }) => {
        const thing = this.opts.onPick ? this.pickThing(e.position) : null;
        const c = this.client(e.position);
        if (thing) this.opts.onPick!(thing, "double", c.x, c.y, false);
      }, ScreenSpaceEventType.LEFT_DOUBLE_CLICK);
    }
    h.setInputAction((e: { position: Cartesian2 }) => {
      if (this.handleClicked) {
        this.handleClicked = false;
        return;
      }
      if (!this.opts.editable) return flyClick(false)(e);
      if (!this.opts.drawing?.()) {
        if (this.pickPin(e.position) !== null) return;
        // A shape that takes clicks (a fence zone): select it rather than add a point.
        const ck = this.pickClick(e.position);
        if (ck !== null) return this.emitHandle(ck, "click", null);
      }
      const g = this.groundAt(e.position);
      if (g) this.opts.onClickGround(g.lat, g.lon, { x: e.position.x, y: e.position.y });
    }, ScreenSpaceEventType.LEFT_CLICK);
    // Right-click (Cesium leaves out a right-drag, which zooms): the map menu.
    h.setInputAction((e: { position: Cartesian2 }) => {
      const c = this.client(e.position);
      // On a handle (a survey or fence corner): its own action, such as removing it.
      const hk = this.pickHandle(e.position);
      if (hk !== null) return this.emitHandle(hk, "menu", null);
      // On a mission item's pin: the waypoint menu, as on the 2D map.
      const seq = this.opts.onWpMenu ? this.pickPin(e.position) : null;
      if (seq !== null) return this.opts.onWpMenu!(seq, c.x, c.y);
      // On a vehicle: its own menu, as on the 2D map.
      const thing = this.opts.onPick ? this.pickThing(e.position) : null;
      if (thing && this.opts.onPick!(thing, "menu", c.x, c.y, false)) return;
      if (!this.opts.onContext) return;
      const at = this.pickAt(e.position);
      if (at) this.opts.onContext(c.x, c.y, at);
    }, ScreenSpaceEventType.RIGHT_CLICK);
    // No browser menu over the scene.
    scene.canvas.addEventListener("contextmenu", (e) => e.preventDefault());
  }
}

const alt = (m: number) => `${fmtNum("alt", m, 0)} ${unitOf("alt")}`;
const aglText = (m: number) => i18n.t("map3d.agl", { v: alt(m) });
const clearText = (m: number) => alt(m);
const dragText = (dz: number) => `${dz >= 0 ? "+" : "−"}${alt(Math.abs(dz))}`;
