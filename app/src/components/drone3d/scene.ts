// The stage the 3D drone stands on: light, camera, and what moves. Draws only
// when something changed, so an idle page costs nothing.
import * as T from "three";
import { RoomEnvironment } from "three/examples/jsm/environments/RoomEnvironment.js";
import type { DroneModel } from "../../lib/droneModel";
import { build, type Anchor, type Built, type PartTag } from "./build";

export interface Pose {
  /** Where the camera stands: round the drone (180 is in front) and up, degrees. */
  az: number;
  el: number;
  /** Closer than fitting the whole drone, 1 is all of it. */
  zoom: number;
  /** What it looks at, part of the way from the middle. */
  at: T.Vector3;
}
export interface Tilt {
  roll: number;
  pitch: number;
  yaw: number;
}

export const HOME: { az: number; el: number } = { az: 213, el: 33 };
const FOV = 24;
/** How near a part's dot the mouse is on it, px. */
const DOT_REACH = 13;
/** As big as the dot is drawn, px. */
const DOT_SELF = 5;
const still = () => typeof matchMedia !== "undefined" && matchMedia("(prefers-reduced-motion: reduce)").matches;

export class Stage {
  private readonly r: T.WebGLRenderer;
  private readonly scene = new T.Scene();
  private readonly camera = new T.PerspectiveCamera(FOV, 1, 0.1, 60);
  private readonly env: T.WebGLRenderTarget;
  private readonly key: T.DirectionalLight;
  private readonly floor: T.Mesh<T.PlaneGeometry, T.ShadowMaterial>;
  private built: Built | null = null;
  private arcs: { group: T.Group; mat: T.MeshBasicMaterial; test: number | null }[] = [];
  private arcParts: { dispose(): void }[] = [];
  private readonly box = new T.Box3();
  /** How far out from the middle it goes, to any side. */
  private reach = 0.7;
  private accent = "#f97316";
  private light = false;
  private w = 1;
  private h = 1;
  private pad = 0;
  pose: Pose = { ...HOME, zoom: 1, at: new T.Vector3() };
  private goal: Pose = { ...HOME, zoom: 1, at: new T.Vector3() };
  private tilt: Tilt = { roll: 0, pitch: 0, yaw: 0 };
  private tiltGoal: Tilt = { roll: 0, pitch: 0, yaw: 0 };
  /** How fast each motor turns, 0 to 1, by its test number. */
  private spinning = new Map<number, number>();
  private allSpin = 0;
  private dirty = true;
  private raf = 0;
  private last = 0;
  /** After every drawn frame: move the labels along. */
  onDraw: () => void = () => {};

  constructor(canvas: HTMLCanvasElement) {
    this.r = new T.WebGLRenderer({ canvas, antialias: true, alpha: true, powerPreference: "low-power" });
    this.r.setPixelRatio(Math.min(devicePixelRatio, 2));
    this.r.setClearColor(0, 0);
    this.r.toneMapping = T.ACESFilmicToneMapping;
    this.r.shadowMap.enabled = true;
    this.r.shadowMap.type = T.PCFShadowMap;
    const pm = new T.PMREMGenerator(this.r);
    const room = new RoomEnvironment();
    this.env = pm.fromScene(room, 0.03);
    room.dispose();
    pm.dispose();
    this.scene.environment = this.env.texture;
    this.key = new T.DirectionalLight("#fff2e2", 1.7);
    this.key.castShadow = true;
    this.key.shadow.mapSize.set(2048, 2048);
    this.key.shadow.bias = -0.0004;
    this.key.shadow.normalBias = 0.004;
    this.key.shadow.radius = 5;
    const rim = new T.DirectionalLight("#9ec4ff", 2.2);
    rim.position.set(3, 1.4, 3);
    this.floor = new T.Mesh(new T.PlaneGeometry(30, 30), new T.ShadowMaterial({ opacity: 0.5 }));
    this.floor.rotation.x = -Math.PI / 2;
    this.floor.receiveShadow = true;
    this.scene.add(this.key, rim, this.floor);
    this.setTheme(false);
    this.raf = requestAnimationFrame(this.frame);
  }

  setTheme(light: boolean) {
    this.light = light;
    this.scene.environmentIntensity = light ? 0.75 : 0.55;
    this.floor.material.opacity = light ? 0.2 : 0.5;
    this.colorArcs();
    this.dirty = true;
  }

  /** Out of sight: nothing is drawn until it is shown again. */
  setPaused(on: boolean) {
    cancelAnimationFrame(this.raf);
    if (on) return;
    this.dirty = true;
    this.raf = requestAnimationFrame(this.frame);
  }

  private floating = false;
  setFloating(on: boolean) {
    this.floating = on;
    this.dirty = true;
  }

  setModel(m: DroneModel, accent: string) {
    if (this.built) {
      this.setGlow(null);
      this.scene.remove(this.built.group);
      this.built.dispose();
    }
    this.accent = accent;
    const b = (this.built = build(m, accent));
    this.box.setFromObject(b.group);
    this.reach = 0;
    b.group.updateWorldMatrix(true, true);
    const q = new T.Vector3();
    b.group.traverse((o) => {
      if (!(o instanceof T.Mesh)) return;
      const at = (o.geometry as T.BufferGeometry).getAttribute("position");
      for (let i = 0; i < at.count; i++) {
        q.fromBufferAttribute(at as T.BufferAttribute, i).applyMatrix4(o.matrixWorld);
        this.reach = Math.max(this.reach, Math.hypot(q.x, q.z));
      }
    });
    this.scene.add(b.group);
    this.floor.position.y = b.floor;
    const c = b.size * 1.5;
    this.key.position.set(-2.4, 3.6, -1.6).multiplyScalar(Math.max(0.6, b.size));
    Object.assign(this.key.shadow.camera, { left: -c, right: c, top: c, bottom: -c, near: 0.1, far: 12 });
    this.key.shadow.camera.updateProjectionMatrix();
    this.makeArcs();
    this.dirty = true;
  }

  resize(w: number, h: number, pad: number) {
    [this.w, this.h, this.pad] = [Math.max(1, w), Math.max(1, h), pad];
    this.r.setSize(this.w, this.h, false);
    this.camera.aspect = this.w / this.h;
    this.dirty = true;
  }

  /** Move the camera; `now` jumps there. */
  look(p: Partial<Omit<Pose, "at">> & { anchor?: Anchor | null }, now = false) {
    const at = p.anchor && this.built?.anchors[p.anchor] ? this.built.anchors[p.anchor]!.clone().multiplyScalar(0.25) : new T.Vector3();
    // The short way round.
    let az = p.az ?? HOME.az;
    az += 360 * Math.round((this.pose.az - az) / 360);
    this.goal = { az, el: p.el ?? HOME.el, zoom: p.zoom ?? 1, at };
    if (now || still()) this.pose = { ...this.goal, at: at.clone() };
    this.dirty = true;
  }
  /** Turned by hand, degrees. */
  orbit(dAz: number, dEl: number) {
    this.goal.az += dAz;
    this.goal.el = Math.max(-12, Math.min(85, this.goal.el + dEl));
    this.pose.az = this.goal.az;
    this.pose.el = this.goal.el;
    this.dirty = true;
  }

  setTilt(t: Tilt) {
    this.tiltGoal = t;
  }
  setSpin(test: number, level: number) {
    if ((this.spinning.get(test) ?? 0) !== level) this.spinning.set(test, level);
  }
  /** Every propeller turning (armed). */
  setAll(level: number) {
    this.allSpin = level;
  }
  showArcs(on: boolean) {
    for (const a of this.arcs) a.group.visible = on;
    this.dirty = true;
  }
  setActive(test: number | null) {
    this.active = test;
    this.colorArcs();
    this.dirty = true;
  }
  private active: number | null = null;

  hubs() {
    return this.built?.hubs ?? [];
  }
  anchors() {
    return this.built?.anchors ?? {};
  }
  /** On the canvas, px. `settled`: where it will be once the camera has arrived. */
  project(p: T.Vector3, settled = false): { x: number; y: number } {
    if (settled) this.aim(this.goal);
    const q = p.clone();
    if (this.built) q.applyEuler(this.built.group.rotation).add(this.built.group.position);
    q.project(this.camera);
    if (settled) this.aim(this.pose);
    return { x: ((q.x + 1) / 2) * this.w, y: ((1 - q.y) / 2) * this.h };
  }

  /** The top and bottom of the drone on the canvas, once the camera has arrived. */
  extent(): { top: number; bottom: number } {
    const b = this.box;
    const ys: number[] = [];
    for (const x of [b.min.x, b.max.x]) for (const y of [b.min.y, b.max.y]) for (const z of [b.min.z, b.max.z]) ys.push(this.project(new T.Vector3(x, y, z), true).y);
    return { top: Math.min(...ys), bottom: Math.max(...ys) };
  }

  /** The motor under a point on the canvas. */
  hit(x: number, y: number): number | null {
    let best: { test: number; d: number } | null = null;
    for (const h of this.hubs()) {
      if (h.rotor.test === null) continue;
      const p = this.project(h.at);
      const edge = this.project(h.at.clone().add(new T.Vector3(h.r, 0, 0)));
      const d = Math.hypot(p.x - x, p.y - y);
      if (d < Math.max(18, Math.hypot(edge.x - p.x, edge.y - p.y) * 0.75) && (!best || d < best.d)) best = { test: h.rotor.test, d };
    }
    return best?.test ?? null;
  }

  private readonly ray = new T.Raycaster();
  /**
   * The part under a point on the canvas, of the ones in `parts`: the one whose
   * dot is there, else what is drawn there. A dot whose part is behind another
   * one counts only right on it.
   */
  partAt(x: number, y: number, parts: Anchor[]): Anchor | null {
    const b = this.built;
    if (!b) return null;
    let near: { id: Anchor; d: number } | null = null;
    for (const id of parts) {
      const at = b.anchors[id];
      if (!at) continue;
      const q = this.project(at);
      const d = Math.hypot(q.x - x, q.y - y);
      if (d < DOT_REACH && (!near || d < near.d) && (d < DOT_SELF || !this.behind(id))) near = { id, d };
    }
    if (near) return near.id;
    this.ray.setFromCamera(new T.Vector2((x / this.w) * 2 - 1, 1 - (y / this.h) * 2), this.camera);
    let disc: Anchor | null = null;
    for (const hit of this.ray.intersectObject(b.group, true)) {
      const tag = hit.object.userData.part as PartTag | undefined;
      const can = (Array.isArray(tag) ? tag : tag ? [tag] : []).filter((id) => parts.includes(id) && b.anchors[id]);
      if (!can.length) continue;
      const at = b.group.worldToLocal(hit.point.clone());
      const id = can.reduce((p, q) => (b.anchors[q]!.distanceTo(at) < b.anchors[p]!.distanceTo(at) ? q : p));
      // One can see through a turning propeller, and click through it.
      if (hit.object.userData.disc) disc ??= id;
      else return id;
    }
    return disc;
  }

  /** Whether another part stands between the camera and this one's dot. */
  private behind(id: Anchor): boolean {
    const b = this.built!;
    const at = b.group.localToWorld(b.anchors[id]!.clone());
    const from = this.camera.position;
    this.ray.set(from, at.clone().sub(from).normalize());
    const hit = this.ray.intersectObject(b.group, true).find((h) => !h.object.userData.disc);
    const tag = hit?.object.userData.part as PartTag | undefined;
    return !!hit && hit.distance < from.distanceTo(at) - 0.02 && !(Array.isArray(tag) ? tag.includes(id) : tag === id);
  }

  private glowing: { mesh: T.Mesh; was: T.Material | T.Material[] }[] = [];
  private readonly lit = new Map<T.Material, T.Material>();
  /** Lights up a part, under the mouse; null for none. `test`: of the motors, only this one. */
  setGlow(id: Anchor | null, test: number | null = null) {
    for (const g of this.glowing) g.mesh.material = g.was;
    this.glowing = [];
    this.dirty = true;
    if (!id || !this.built) {
      this.lit.forEach((m) => m.dispose());
      this.lit.clear();
      return;
    }
    const light = (m: T.Material): T.Material => {
      let x = this.lit.get(m);
      if (!x) {
        x = m.clone();
        if (x instanceof T.MeshStandardMaterial) {
          x.emissive.set(this.accent);
          x.emissiveIntensity = 0.7;
        }
        this.lit.set(m, x);
      }
      return x;
    };
    this.built.group.traverse((o) => {
      const tag = o.userData.part as PartTag | undefined;
      if (!tag || o.userData.disc || !(o instanceof T.Mesh) || !(Array.isArray(tag) ? tag.includes(id) : tag === id)) return;
      if (test !== null && o.userData.test !== test) return;
      const was = o.material as T.Material | T.Material[];
      this.glowing.push({ mesh: o, was });
      o.material = Array.isArray(was) ? was.map(light) : light(was);
    });
  }

  private aim(p: Pose) {
    const size = this.built?.size ?? 0.7;
    const tan = Math.tan((FOV * Math.PI) / 360);
    const free = Math.max(0.3, (this.h - 2 * this.pad) / this.h);
    const [az, el] = [(p.az * Math.PI) / 180, (p.el * Math.PI) / 180];
    // Turned any way, it stays inside the sides: a ring as wide as it is, seen from this high.
    const wide = (this.reach + Math.hypot(p.at.x, p.at.z)) * 1.03 * Math.hypot(1 / (tan * this.camera.aspect), Math.cos(el));
    // Flat: it is about six tenths as tall on screen as it is wide, more from high up.
    const steep = this.reach * 1.1 * (Math.sin(el) / (tan * free) + Math.cos(el));
    const dist = Math.max(wide, steep, (size * 0.66) / (tan * free) / p.zoom + size * 0.35);
    this.camera.position.set(Math.sin(az) * Math.cos(el), Math.sin(el), Math.cos(az) * Math.cos(el)).multiplyScalar(dist).add(p.at);
    this.camera.near = Math.max(0.05, dist - 4 * size);
    this.camera.far = dist + 14;
    this.camera.lookAt(p.at);
    this.camera.updateProjectionMatrix();
    this.camera.updateMatrixWorld();
    // From below, the floor would hide the drone.
    this.floor.visible = !this.floating && p.el > 2;
  }

  private readonly frame = (now: number) => {
    this.raf = requestAnimationFrame(this.frame);
    // Capped so a stall doesn't make it jump, high enough that a slow computer
    // gets there in the same time as a fast one.
    const dt = Math.min(0.25, (now - this.last) / 1000 || 0.016);
    this.last = now;
    const k = 1 - Math.exp(-dt * 5);
    // Camera.
    const [p, g] = [this.pose, this.goal];
    const off = Math.abs(p.az - g.az) + Math.abs(p.el - g.el) + 100 * Math.abs(p.zoom - g.zoom) + 100 * p.at.distanceTo(g.at);
    if (off > 0.05) {
      p.az += (g.az - p.az) * k;
      p.el += (g.el - p.el) * k;
      p.zoom += (g.zoom - p.zoom) * k;
      p.at.lerp(g.at, k);
      this.dirty = true;
    }
    // Attitude.
    const [t, w] = [this.tilt, this.tiltGoal];
    const turn = ((((w.yaw - t.yaw + Math.PI) % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI)) - Math.PI;
    if (Math.abs(w.roll - t.roll) + Math.abs(w.pitch - t.pitch) + Math.abs(turn) > 0.002) {
      const q = 1 - Math.exp(-dt * 12);
      t.roll += (w.roll - t.roll) * q;
      t.pitch += (w.pitch - t.pitch) * q;
      t.yaw += turn * q;
      this.dirty = true;
    }
    const b = this.built;
    if (!b) return;
    // Propellers.
    for (const x of b.props) {
      const level = Math.max(this.allSpin, x.rotor?.test != null ? (this.spinning.get(x.rotor.test) ?? 0) : 0);
      const disc = x.disc.material as T.MeshBasicMaterial;
      const want = 0.05 + level * 0.16;
      if (Math.abs(disc.opacity - want) > 0.003) {
        disc.opacity += (want - disc.opacity) * k;
        this.dirty = true;
      }
      if (level > 0) {
        // Slower than real, so its direction can be seen.
        x.spin.rotation.y += (x.rotor?.cw === false ? 1 : -1) * (6 + 16 * level) * dt;
        this.dirty = true;
      }
    }
    if (!this.dirty) return;
    this.dirty = false;
    b.group.rotation.set(t.pitch, -t.yaw, -t.roll, "YXZ");
    // Tilted, it lifts off the floor instead of sinking into it.
    b.group.position.y = b.size * 0.75 * Math.max(0, Math.max(Math.abs(Math.sin(t.roll)), Math.abs(Math.sin(t.pitch))) - 0.05);
    this.aim(p);
    this.r.render(this.scene, this.camera);
    this.onDraw();
  };

  /** One still picture of a drone, as an image address. */
  picture(m: DroneModel, accent: string, light: boolean, w: number, h: number): string {
    this.setTheme(light);
    this.setModel(m, accent);
    this.resize(w, h, 4);
    this.look({ ...HOME, zoom: 1.08 }, true);
    this.aim(this.pose);
    this.r.render(this.scene, this.camera);
    return this.r.domElement.toDataURL("image/png");
  }

  /** An arrow round each numbered motor, the way it turns. */
  private makeArcs() {
    this.arcParts.forEach((x) => x.dispose());
    this.arcParts = [];
    this.arcs = [];
    const b = this.built!;
    for (const h of b.hubs) {
      if (h.rotor.cw === null) continue;
      const R = h.r * 1.08;
      const long = (250 * Math.PI) / 180;
      const ring = new T.TorusGeometry(R, 0.0042, 8, 64, long);
      const tip = new T.ConeGeometry(0.019, 0.045, 20);
      const mat = new T.MeshBasicMaterial({ transparent: true, depthWrite: false });
      const g = new T.Group();
      g.position.copy(h.at);
      const a = new T.Mesh(ring, mat);
      a.rotation.x = -Math.PI / 2;
      const c = new T.Mesh(tip, mat);
      // The torus runs counter-clockwise from above; the head sits at the end the motor turns towards.
      const end = h.rotor.cw ? 0 : long;
      c.position.set(Math.cos(end) * R, 0, -Math.sin(end) * R);
      const dir = new T.Vector3(-Math.sin(end), 0, -Math.cos(end)).multiplyScalar(h.rotor.cw ? -1 : 1);
      c.quaternion.setFromUnitVectors(new T.Vector3(0, 1, 0), dir);
      g.add(a, c);
      g.rotation.y = 0.5;
      g.visible = false;
      b.group.add(g);
      this.arcParts.push(ring, tip, mat);
      this.arcs.push({ group: g, mat, test: h.rotor.test });
    }
    this.colorArcs();
  }
  private colorArcs() {
    for (const a of this.arcs) {
      const on = a.test !== null && a.test === this.active;
      a.mat.color.set(on ? this.accent : this.light ? "#3f3f46" : "#ffffff");
      a.mat.opacity = on ? 1 : 0.6;
    }
  }

  dispose() {
    cancelAnimationFrame(this.raf);
    this.setGlow(null);
    this.built?.dispose();
    this.arcParts.forEach((x) => x.dispose());
    this.floor.geometry.dispose();
    this.floor.material.dispose();
    this.env.dispose();
    this.key.shadow.map?.dispose();
    this.r.dispose();
    // The browser keeps only a few 3D canvases alive: give this one back now.
    this.r.forceContextLoss();
  }
}
