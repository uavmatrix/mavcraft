// The mission's route in 3D: a solid line with a dark edge at the height it is
// flown, and a curtain from it down to the ground, so its height reads from any
// angle. Flown legs are orange, the ones ahead magenta, places that come too
// close to the ground yellow, and where it would hit the ground red. The line
// never stops: behind a ridge it goes on fainter, under the ground in full red.
import { Material, MaterialAppearance, PolylineMaterialAppearance, Primitive, type Scene } from "@cesium/engine";
import { ArcType, Cartesian3, Color, GeometryInstance, PolylineGeometry, WallGeometry } from "@cesium/core";
import { FLOWN_COLOR, HIT_COLOR, ROUTE_COLOR } from "../../lib/wpLook";
import type { PieceKind, RoutePiece } from "../../lib/routePieces";

export const ROUTE_AHEAD = Color.fromCssColorString(ROUTE_COLOR);
export const ROUTE_FLOWN = Color.fromCssColorString(FLOWN_COLOR);
export const ROUTE_LOW = Color.fromCssColorString("#facc15");
export const ROUTE_HIT = Color.fromCssColorString(HIT_COLOR);
const EDGE = Color.fromCssColorString("#0a0a0a");

const COLOR: Record<PieceKind, Color> = { ahead: ROUTE_AHEAD, flown: ROUTE_FLOWN, skipped: ROUTE_AHEAD, low: ROUTE_LOW, hit: ROUTE_HIT };

/** The curtain: strongest under the line, fading towards the ground. */
const CURTAIN = `
uniform vec4 color;
uniform float foot;
czm_material czm_getMaterial(czm_materialInput materialInput) {
  czm_material m = czm_getDefaultMaterial(materialInput);
  m.diffuse = color.rgb;
  m.alpha = color.a * mix(foot, 1.0, clamp(materialInput.st.t, 0.0, 1.0));
  return m;
}`;

export interface RouteLook {
  /** Line width in pixels, its dark edge included. */
  width: number;
  /** How solid the curtain is under the line, 0 to 1. */
  curtain: number;
}

/** Draws the route's pieces; one per scene. */
export class Route3D {
  private shown: Primitive[] = [];
  /** The set before, kept on screen until the new one is ready to draw, so nothing blinks. */
  private old: Primitive[] = [];

  constructor(
    private readonly scene: Scene,
    private readonly pos: (lat: number, lon: number, amsl: number) => Cartesian3,
    private readonly height: (amsl: number, lat: number, lon: number) => number,
  ) {
    scene.preRender.addEventListener(() => {
      if (this.old.length && this.shown.every((p) => p.ready)) this.drop();
    });
  }

  get primitives(): Primitive[] {
    return [...this.shown, ...this.old];
  }

  private drop() {
    for (const p of this.old) this.scene.primitives.remove(p);
    this.old = [];
  }

  draw(pieces: RoutePiece[], look: RouteLook) {
    // Not ready yet: never seen, so it goes at once and the older set stays up.
    if (this.old.length) for (const p of this.shown) this.scene.primitives.remove(p);
    else this.old = this.shown;
    this.shown = [];
    const kinds = new Map<PieceKind, RoutePiece[]>();
    for (const p of pieces) {
      const list = kinds.get(p.kind);
      if (list) list.push(p);
      else kinds.set(p.kind, [p]);
    }
    for (const [kind, list] of kinds) {
      const faint = kind === "skipped" ? 0.4 : 1;
      this.curtain(list, COLOR[kind].withAlpha(look.curtain * faint * (kind === "low" || kind === "hit" ? 1.4 : 1)));
      this.line(list, COLOR[kind].withAlpha(faint), look.width, kind === "hit");
    }
    if (!this.shown.length) this.drop();
    this.scene.requestRender();
  }

  private add(p: Primitive) {
    // First in line: the part drawn through the ground would else cover the pins too.
    this.shown.push(this.scene.primitives.add(p, 0));
  }

  // The edge is solid, so the line draws with the solid things: before the pins, whose numbers stay on top.
  private line(list: RoutePiece[], color: Color, width: number, buried: boolean) {
    const instances = list.flatMap((piece) => {
      const positions = distinct(piece.points.map((q) => this.pos(q.lat, q.lon, q.amsl)));
      if (positions.length < 2) return [];
      return [new GeometryInstance({ geometry: new PolylineGeometry({ positions, width, arcType: ArcType.NONE, vertexFormat: PolylineMaterialAppearance.VERTEX_FORMAT }) })];
    });
    if (!instances.length) return;
    this.add(
      new Primitive({
        geometryInstances: instances,
        appearance: new PolylineMaterialAppearance({ material: Material.fromType("PolylineOutline", { color, outlineColor: EDGE.withAlpha(color.alpha), outlineWidth: 1.5 }) }),
        // Behind a ridge: fainter. Under the ground: as strong as over it, since that is where the problem is.
        depthFailAppearance: new PolylineMaterialAppearance({
          material: buried ? Material.fromType("PolylineOutline", { color, outlineColor: EDGE, outlineWidth: 1.5 }) : Material.fromType("Color", { color: color.withAlpha(0.45 * color.alpha) }),
        }),
        asynchronous: false,
        allowPicking: false,
      }),
    );
  }

  private curtain(list: RoutePiece[], color: Color) {
    const instances = list.flatMap((piece) => {
      const deg: number[] = [];
      const top: number[] = [];
      const foot: number[] = [];
      for (const q of piece.points) {
        const n = deg.length;
        // Straight up or down: no width to hang a curtain on.
        if (n && Math.abs(deg[n - 1] - q.lat) < 1e-8 && Math.abs(deg[n - 2] - q.lon) < 1e-8) continue;
        deg.push(q.lon, q.lat);
        top.push(this.height(q.amsl, q.lat, q.lon));
        foot.push(this.height(Math.min(q.ground, q.amsl), q.lat, q.lon));
      }
      // On or under the ground all the way: nothing to hang.
      if (top.length < 2 || top.every((h, i) => h - foot[i] < 0.5)) return [];
      return [new GeometryInstance({ geometry: new WallGeometry({ positions: Cartesian3.fromDegreesArray(deg), maximumHeights: top, minimumHeights: foot, vertexFormat: MaterialAppearance.MaterialSupport.TEXTURED.vertexFormat }) })];
    });
    if (!instances.length) return;
    this.add(
      new Primitive({
        geometryInstances: instances,
        appearance: new MaterialAppearance({
          material: new Material({ fabric: { uniforms: { color, foot: 0.45 }, source: CURTAIN }, translucent: true }),
          materialSupport: MaterialAppearance.MaterialSupport.TEXTURED,
          translucent: true,
          flat: true,
          faceForward: true,
        }),
        asynchronous: false,
        allowPicking: false,
      }),
    );
  }
}

/** Without points on top of the one before, which a line can't be drawn through. */
function distinct(ps: Cartesian3[]): Cartesian3[] {
  return ps.filter((p, i) => i === 0 || !Cartesian3.equalsEpsilon(p, ps[i - 1], 0, 0.01));
}
