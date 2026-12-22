// The 3D drone's shapes, made in code from lib/droneModel.ts: no model files
// to load, and every frame gets its own number of arms and motors. Units are
// roughly metres on a 1 m class drone; the nose points to -z.
import * as T from "three";
import { RoundedBoxGeometry } from "three/examples/jsm/geometries/RoundedBoxGeometry.js";
import type { DroneModel, Rotor } from "../../lib/droneModel";

export type Anchor = "gps" | "autopilot" | "battery" | "radio" | "motors" | "servos" | "airspeed" | "gimbal" | "rangefinder" | "parachute";

/** What a mesh belongs to: one part, or the nearest of several inside the same body. */
export type PartTag = Anchor | Anchor[];

export interface Prop {
  /** Turned to spin it, round its own y. */
  spin: T.Object3D;
  blades: T.Object3D;
  disc: T.Mesh;
  rotor: Rotor | null;
}

export interface Built {
  group: T.Group;
  /** Places the labels point at, in the group. */
  anchors: Partial<Record<Anchor, T.Vector3>>;
  props: Prop[];
  /** Middle of each numbered rotor, and its radius. */
  hubs: { rotor: Rotor; at: T.Vector3; r: number }[];
  /** Radius of the ball it fits in, and its lowest point. */
  size: number;
  floor: number;
  dispose(): void;
}

export function build(m: DroneModel, accent: string): Built {
  const group = new T.Group();
  const own: { dispose(): void }[] = [];
  const mat = (color: string, roughness: number, metalness = 0, o: T.MeshPhysicalMaterialParameters = {}) => {
    const x = new T.MeshPhysicalMaterial({ color, roughness, metalness, ...o });
    own.push(x);
    return x;
  };
  const shell = mat("#c9cbcd", 0.42, 0, { clearcoat: 0.35, clearcoatRoughness: 0.4 });
  const dark = mat("#1b1c1e", 0.55);
  const carbon = mat("#26282b", 0.38, 0.25);
  const metal = mat("#8b8f94", 0.3, 0.9);
  const paint = mat(accent, 0.42, 0, { clearcoat: 0.4 });
  const glass = mat("#0a0c10", 0.08, 0.2, { clearcoat: 1 });
  const blade = mat("#2b2d30", 0.35, 0.1);
  const rubber = mat("#141516", 0.9);
  const anchors: Built["anchors"] = {};
  const props: Prop[] = [];
  const hubs: Built["hubs"] = [];
  const v = (x: number, y: number, z: number) => new T.Vector3(x, y, z);

  /** The part that is being built: everything added until it changes belongs to it. */
  let part: PartTag | null = null;
  /** The motor being built, by its test number. */
  let test: number | null = null;
  const add = (g: T.BufferGeometry, mt: T.Material, x = 0, y = 0, z = 0, to: T.Object3D = group) => {
    own.push(g);
    const o = new T.Mesh(g, mt);
    o.position.set(x, y, z);
    o.castShadow = o.receiveShadow = true;
    if (part) o.userData.part = part;
    if (test !== null) o.userData.test = test;
    to.add(o);
    return o;
  };
  const cyl = (top: number, bottom: number, h: number, mt: T.Material, x: number, y: number, z: number, axis: "x" | "y" | "z" = "y", to: T.Object3D = group) => {
    const o = add(new T.CylinderGeometry(top, bottom, h, 32), mt, x, y, z, to);
    if (axis === "x") o.rotation.z = Math.PI / 2;
    if (axis === "z") o.rotation.x = Math.PI / 2;
    return o;
  };
  const box = (w: number, h: number, d: number, r: number, mt: T.Material, x: number, y: number, z: number, to: T.Object3D = group) => add(new RoundedBoxGeometry(w, h, d, 5, r), mt, x, y, z, to);
  /** A rod between two points. */
  const rod = (a: T.Vector3, b: T.Vector3, r: number, mt: T.Material) => {
    const o = cyl(r, r, a.distanceTo(b), mt, 0, 0, 0);
    o.position.copy(a).add(b).multiplyScalar(0.5);
    o.quaternion.setFromUnitVectors(v(0, 1, 0), b.clone().sub(a).normalize());
    return o;
  };

  function propeller(x: number, y: number, z: number, r: number, turned: number, o: { axis?: "y" | "z"; rotor?: Rotor | null; blades?: number; chord?: number } = {}) {
    const holder = new T.Group();
    holder.position.set(x, y, z);
    if (o.axis === "z") holder.rotation.x = -Math.PI / 2;
    const spin = new T.Group();
    holder.add(spin);
    group.add(holder);
    const blades = new T.Group();
    spin.add(blades);
    const c = o.chord ?? 1;
    const s = new T.Shape();
    s.moveTo(0, -0.012 * c);
    s.bezierCurveTo(r * 0.25, -0.034 * c, r * 0.7, -0.022 * c, r, -0.004);
    s.quadraticCurveTo(r * 1.01, 0.006, r * 0.97, 0.01 * c);
    s.bezierCurveTo(r * 0.6, 0.02 * c, r * 0.25, 0.024 * c, 0, 0.012 * c);
    const g = new T.ExtrudeGeometry(s, { depth: 0.003, bevelEnabled: true, bevelSize: 0.0015, bevelThickness: 0.0015, bevelSegments: 1, curveSegments: 14 });
    g.rotateX(-Math.PI / 2);
    // The other way round for a motor that turns the other way.
    if (o.rotor?.cw === false) g.scale(1, 1, -1);
    const n = o.blades ?? 2;
    for (let k = 0; k < n; k++) add(g, blade, 0, 0.012, 0, blades).rotation.y = turned + (k * 2 * Math.PI) / n;
    cyl(0.016, 0.02, 0.022, metal, 0, 0.012, 0, "y", spin);
    const discMat = new T.MeshBasicMaterial({ color: "#ffffff", transparent: true, opacity: 0.05, side: T.DoubleSide, depthWrite: false });
    own.push(discMat);
    const disc = add(new T.CircleGeometry(r, 56), discMat, 0, 0.013, 0, holder);
    disc.rotation.x = -Math.PI / 2;
    disc.castShadow = disc.receiveShadow = false;
    disc.userData.disc = true;
    props.push({ spin, blades, disc, rotor: o.rotor ?? null });
  }
  const motor = (x: number, y: number, z: number, ring: T.Material, down = false) => {
    const k = down ? -1 : 1;
    cyl(0.034, 0.034, 0.03, dark, x, y, z);
    cyl(0.036, 0.036, 0.022, metal, x, y + 0.025 * k, z);
    cyl(0.0365, 0.0365, 0.006, ring, x, y + 0.018 * k, z);
  };
  /** Both halves of a wing; `tip`: painted ends. */
  function wing(half: number, root: number, end: number, sweep: number, rise: number, x: number, y: number, z: number, tip: boolean) {
    const [N, K] = [24, 14];
    for (const side of [1, -1]) {
      const pos: number[] = [];
      const idx: number[] = [];
      for (let i = 0; i <= N; i++) {
        const f = i / N;
        const chord = (root + (end - root) * f) * (f > 0.94 ? Math.sqrt(Math.max(0.02, 1 - ((f - 0.94) / 0.06) ** 2)) : 1);
        for (let k = 0; k <= 2 * K; k++) {
          const t = k <= K ? 1 - k / K : (k - K) / K;
          const u = (1 - Math.cos(Math.PI * t)) / 2;
          const th = 0.6 * (0.2969 * Math.sqrt(u) - 0.126 * u - 0.3516 * u * u + 0.2843 * u ** 3 - 0.1015 * u ** 4) * chord * (k <= K ? 1.05 : -0.65);
          pos.push(side * half * f, rise * f * f * half + th, sweep * f + (u - 0.3) * chord);
        }
      }
      const row = 2 * K + 1;
      for (let i = 0; i < N; i++)
        for (let k = 0; k < 2 * K; k++) {
          const a = i * row + k;
          const [b, c, d] = [a + 1, a + row, a + row + 1];
          if (side > 0) idx.push(a, b, c, b, d, c);
          else idx.push(a, c, b, b, c, d);
        }
      const g = new T.BufferGeometry();
      g.setAttribute("position", new T.Float32BufferAttribute(pos, 3));
      // The ends in the drone's colour: the same surface, its last part in another material.
      const cut = Math.floor(N * 0.86) * 2 * K * 6;
      g.setIndex(idx);
      g.computeVertexNormals();
      const o = add(g, wingShell, x, y, z);
      if (tip) {
        g.addGroup(0, cut, 0);
        g.addGroup(cut, idx.length - cut, 1);
        o.material = [wingShell, wingPaint] as unknown as T.Material;
      }
    }
  }
  const wingShell = shell.clone();
  wingShell.side = T.DoubleSide;
  const wingPaint = paint.clone();
  wingPaint.side = T.DoubleSide;
  own.push(wingShell, wingPaint);
  /** A body of revolution along z, from [radius, z] points. */
  const fuselage = (pts: [number, number][], tall = 1.08) => {
    const c = new T.SplineCurve(pts.map(([r, z]) => new T.Vector2(Math.max(r, 0.0001), z))).getPoints(70).map((p) => new T.Vector2(Math.max(p.x, 0.0001), p.y));
    const f = add(new T.LatheGeometry(c, 56), shell);
    f.rotation.x = Math.PI / 2;
    f.scale.set(1, 1, tall);
    return f;
  };
  const gpsPuck = (x: number, y: number, z: number, mast: number) => {
    const before = part;
    part = "gps";
    cyl(0.004, 0.004, mast, carbon, x, y + mast / 2, z);
    cyl(0.034, 0.034, 0.016, dark, x, y + mast + 0.006, z);
    cyl(0.0342, 0.0342, 0.004, paint, x, y + mast + 0.002, z);
    anchors.gps = v(x, y + mast + 0.012, z);
    part = before;
  };
  const gimbal = (y: number, z: number, k = 1) => {
    const before = part;
    part = "gimbal";
    const g = new T.Group();
    g.position.set(0, y, z);
    g.scale.setScalar(k);
    group.add(g);
    cyl(0.03, 0.03, 0.02, dark, 0, 0.035, 0, "y", g);
    add(new T.SphereGeometry(0.045, 36, 24), dark, 0, -0.012, 0, g);
    cyl(0.024, 0.024, 0.02, glass, 0, -0.02, -0.038, "z", g);
    cyl(0.027, 0.027, 0.012, metal, 0, -0.02, -0.034, "z", g);
    anchors.gimbal = v(0, y - 0.02 * k, z - 0.045 * k);
    part = before;
  };
  const rangefinder = (x: number, y: number, z: number) => {
    const before = part;
    part = "rangefinder";
    box(0.05, 0.024, 0.03, 0.006, dark, x, y, z);
    for (const s of [-0.011, 0.011]) cyl(0.008, 0.008, 0.008, glass, x + s, y - 0.013, z);
    anchors.rangefinder = v(x, y - 0.012, z);
    part = before;
  };
  const antenna = (x: number, y: number, z: number, h: number, lean = 0) => {
    const before = part;
    part = "radio";
    const o = cyl(0.006, 0.006, h, metal, x, y + h / 2, z);
    o.rotation.z = lean;
    const tip = cyl(0.0075, 0.0075, 0.03, paint, x - Math.sin(lean) * h * 0.45, y + h * 0.95, z);
    tip.rotation.z = lean;
    anchors.radio = v(x - Math.sin(lean) * h * 0.5, y + h, z);
    part = before;
  };

  let floor = -0.2;
  let size = 0.7;

  switch (m.kind) {
    case "copter": {
      const arms = m.rotors.filter((r) => !r.below).length;
      const reach = arms > 6 ? 0.47 : arms > 4 ? 0.42 : 0.36;
      // Propellers as big as their neighbours leave room for.
      const r = Math.min(0.19, reach * Math.sin(Math.PI / Math.max(3, arms)) * 0.92);
      part = "autopilot";
      box(0.2, 0.075, 0.26, 0.03, shell, 0, 0, 0);
      part = "battery";
      box(0.12, 0.05, 0.17, 0.018, dark, 0, 0.055, 0.01);
      box(0.122, 0.008, 0.172, 0.004, paint, 0, 0.045, 0.01);
      part = "autopilot";
      box(0.16, 0.03, 0.2, 0.012, dark, 0, -0.045, 0);
      // Which way is forward: a painted nose.
      box(0.09, 0.02, 0.022, 0.008, paint, 0, 0.012, -0.128);
      part = "motors";
      m.rotors.forEach((ro, i) => {
        test = ro.test;
        const [x, z] = [ro.x * reach, ro.z * reach];
        if (!ro.below) {
          rod(v(ro.x * 0.07, 0.004, ro.z * 0.07), v(x, 0.002, z), 0.0135, carbon);
          cyl(0.024, 0.02, 0.05, shell, x, -0.012, z);
        }
        // The front ones carry the drone's colour, like the lights on a real one.
        motor(x, ro.below ? -0.045 : 0.015, z, ro.z < -0.1 ? paint : dark, ro.below);
        const y = ro.below ? -0.105 : 0.05;
        propeller(x, y, z, r, 0.7 + i, { rotor: ro });
        hubs.push({ rotor: ro, at: v(x, y + 0.02, z), r });
      });
      test = null;
      part = null;
      for (const x of [-0.1, 0.1]) {
        cyl(0.006, 0.006, 0.3, carbon, x * 1.5, -0.2, 0, "z");
        for (const z of [-0.08, 0.08]) rod(v(x * 0.9, -0.05, z), v(x * 1.5, -0.2, z), 0.006, carbon);
      }
      if (m.gimbal) gimbal(-0.1, -0.12, 0.8);
      if (m.rangefinder) rangefinder(0, -0.066, 0.08);
      if (m.parachute) {
        part = "parachute";
        cyl(0.034, 0.034, 0.07, paint, 0, 0.05, 0.15);
        anchors.parachute = v(0, 0.085, 0.15);
      }
      gpsPuck(0.03, 0.08, 0.06, 0.055);
      antenna(-0.07, 0.035, 0.11, 0.12, 0.25);
      anchors.battery = v(0, 0.082, -0.03);
      anchors.autopilot = v(0.1, 0.01, -0.04);
      anchors.motors = hubs.length ? hubs.reduce((a, b) => (b.at.z - b.at.x * 0.3 < a.at.z - a.at.x * 0.3 ? b : a)).at.clone() : v(0, 0, 0);
      floor = -0.207;
      size = reach + r;
      break;
    }
    case "plane":
    case "vtol": {
      const lift = m.kind === "vtol";
      part = ["autopilot", "battery"];
      fuselage([[0, -0.66], [0.03, -0.655], [0.062, -0.62], [0.088, -0.55], [0.1, -0.42], [0.103, -0.2], [0.1, 0.05], [0.085, 0.28], [0.062, 0.46], [0.045, 0.55], [0, 0.56]]);
      part = "autopilot";
      const canopy = add(new T.SphereGeometry(1, 44, 28), glass, 0, 0.062, -0.27);
      canopy.scale.set(0.066, 0.062, 0.2);
      part = "battery";
      box(0.1, 0.012, 0.2, 0.005, dark, 0, 0.104, 0.03);
      part = "servos";
      wing(lift ? 1.22 : 1.05, 0.27, 0.15, 0.05, 0.05, 0, 0.075, 0.02, true);
      part = "motors";
      cyl(0.036, 0.03, 0.05, dark, 0, 0, 0.6, "z");
      if (lift) {
        const booms = new Map<number, { min: number; max: number }>();
        const far = Math.max(...m.rotors.map((r) => Math.abs(r.z)), 0.5);
        m.rotors.forEach((ro, i) => {
          test = ro.test;
          const side = Math.abs(ro.x) < 0.15 ? 0 : Math.sign(ro.x);
          const x = side * (Math.abs(ro.x) > 0.95 && m.rotors.length > 4 ? 0.62 : 0.44);
          const z = (ro.z / far) * 0.44;
          motor(x, ro.below ? 0.02 : 0.085, z, paint, ro.below);
          const y = ro.below ? -0.045 : 0.118;
          propeller(x, y, z, m.rotors.length > 4 ? 0.16 : 0.2, x * z > 0 ? 0.5 : -0.65 + i, { rotor: ro });
          hubs.push({ rotor: ro, at: v(x, y + 0.02, z), r: m.rotors.length > 4 ? 0.16 : 0.2 });
          const b = booms.get(x) ?? { min: z, max: z };
          booms.set(x, { min: Math.min(b.min, z), max: Math.max(b.max, z) });
        });
        test = null;
        for (const x of [-0.44, 0.44]) if (!booms.has(x)) booms.set(x, { min: -0.1, max: 0.4 });
        for (const [x, b] of booms) {
          if (x === 0) continue;
          const to = Math.abs(x) === 0.44 ? 0.75 : b.max + 0.05;
          cyl(0.0165, 0.0165, to - b.min + 0.05, carbon, x, 0.055, (to + b.min - 0.05) / 2, "z");
          cyl(0.0168, 0.0168, 0.02, paint, x, 0.055, b.min - 0.045, "z");
        }
        part = "servos";
        wing(0.46, 0.15, 0.13, 0, 0, 0, 0.3, 0.72, false);
        for (const x of [-0.44, 0.44]) fin(x, 0.06, 0.7, 0.25);
        part = null;
        for (const x of [-0.44, 0.44]) for (const z of [-0.3, 0.42]) cyl(0.007, 0.005, 0.2, carbon, x, -0.05, z);
        part = "motors";
        propeller(0, 0, 0.64, 0.19, 0.9, { axis: "z" });
        floor = -0.15;
        size = 1.24;
      } else {
        // A tail behind the propeller would hide it: a T-tail on a boom over it.
        part = "servos";
        cyl(0.017, 0.014, 0.52, carbon, 0, 0.075, 0.68, "z");
        fin(0, 0.08, 0.88, 0.24);
        wing(0.34, 0.14, 0.11, 0.02, 0, 0, 0.32, 0.9, false);
        part = "motors";
        propeller(0, 0, 0.64, 0.066, 0.9, { axis: "z", blades: 3, chord: 0.7 });
        part = null;
        rod(v(0, -0.09, -0.4), v(0, -0.15, -0.42), 0.006, carbon);
        for (const x of [-0.13, 0.13]) {
          rod(v(x * 0.5, -0.07, 0.05), v(x, -0.14, 0.06), 0.006, carbon);
          cyl(0.03, 0.03, 0.018, rubber, x, -0.15, 0.06, "x");
        }
        cyl(0.024, 0.024, 0.016, rubber, 0, -0.156, -0.42, "x");
        floor = -0.18;
        size = 1.08;
        anchors.motors = v(0, 0.02, 0.63);
      }
      if (m.airspeed) {
        part = "airspeed";
        cyl(0.0045, 0.0045, 0.24, metal, -0.62, 0.095, -0.11, "z");
        anchors.airspeed = v(-0.62, 0.095, -0.23);
      }
      if (m.gimbal) gimbal(-0.13, -0.36);
      if (m.rangefinder) rangefinder(0, -0.11, 0.12);
      if (m.parachute) {
        part = "parachute";
        box(0.09, 0.012, 0.12, 0.005, paint, 0, 0.1, 0.3);
        anchors.parachute = v(0, 0.108, 0.3);
      }
      gpsPuck(0, 0.095, 0.19, 0.075);
      antenna(0.05, 0.08, 0.34, 0.15);
      anchors.battery = v(0, 0.112, 0.02);
      anchors.autopilot = v(0, 0.12, -0.25);
      anchors.servos = v(lift ? 0.95 : 0.84, 0.1, 0.13);
      if (hubs.length) anchors.motors = hubs.reduce((a, b) => (b.at.z + b.at.x * 0.3 < a.at.z + a.at.x * 0.3 ? b : a)).at.clone();
      break;
    }
    case "heli": {
      part = ["autopilot", "battery"];
      fuselage([[0, -0.36], [0.05, -0.35], [0.1, -0.29], [0.125, -0.18], [0.125, -0.02], [0.1, 0.12], [0.05, 0.26], [0.03, 0.34], [0, 0.35]], 1.2);
      part = "battery";
      const canopy = add(new T.SphereGeometry(1, 44, 28), glass, 0, 0.02, -0.22);
      canopy.scale.set(0.11, 0.11, 0.13);
      part = "autopilot";
      box(0.12, 0.05, 0.22, 0.02, dark, 0, 0.13, 0.0);
      part = "motors";
      cyl(0.022, 0.014, 0.62, carbon, 0, 0.03, 0.56, "z");
      fin(0, -0.02, 0.86, 0.2);
      cyl(0.012, 0.012, 0.13, metal, 0, 0.2, 0);
      part = "servos";
      cyl(0.045, 0.045, 0.01, metal, 0, 0.19, 0);
      part = "motors";
      const main: Rotor = { x: 0, z: 0, cw: true, test: null, out: null, below: false };
      propeller(0, 0.255, 0, 0.72, 0.5, { rotor: main, chord: 1.5 });
      const tail = new T.Group();
      group.add(tail);
      propeller(0.035, 0.05, 0.87, 0.12, 0.3, {});
      props[props.length - 1].spin.parent!.rotation.z = -Math.PI / 2;
      part = null;
      for (const x of [-0.12, 0.12]) {
        cyl(0.007, 0.007, 0.5, carbon, x * 1.15, -0.24, -0.02, "z");
        for (const z of [-0.14, 0.1]) rod(v(x * 0.6, -0.1, z), v(x * 1.15, -0.24, z), 0.007, carbon);
      }
      if (m.gimbal) gimbal(-0.17, -0.2, 0.8);
      if (m.rangefinder) rangefinder(0, -0.15, 0.05);
      gpsPuck(0, 0.045, 0.42, 0.06);
      antenna(0.05, 0.06, 0.24, 0.12);
      anchors.battery = v(0, -0.02, -0.34);
      anchors.autopilot = v(0.06, 0.13, 0.03);
      anchors.motors = v(0, 0.27, 0);
      anchors.servos = v(-0.045, 0.19, 0);
      floor = -0.248;
      size = 0.92;
      break;
    }
    case "rover": {
      part = "autopilot";
      box(0.34, 0.1, 0.56, 0.035, shell, 0, 0.06, 0);
      part = ["battery", "autopilot"];
      box(0.24, 0.07, 0.3, 0.025, dark, 0, 0.13, 0.04);
      box(0.242, 0.01, 0.302, 0.004, paint, 0, 0.108, 0.04);
      part = "autopilot";
      box(0.3, 0.03, 0.03, 0.01, paint, 0, 0.05, -0.285);
      for (const x of [-0.21, 0.21])
        for (const z of [-0.19, 0.19]) {
          // The rear ones drive, the front ones steer.
          part = z > 0 ? "motors" : "servos";
          cyl(0.1, 0.1, 0.075, rubber, x, 0, z, "x");
          cyl(0.055, 0.055, 0.08, metal, x, 0, z, "x");
          for (let k = 0; k < 14; k++) {
            const a = (k / 14) * Math.PI * 2;
            const lug = box(0.076, 0.012, 0.02, 0.003, rubber, x, Math.cos(a) * 0.1, z + Math.sin(a) * 0.1);
            lug.rotation.x = a;
          }
        }
      part = m.gimbal ? "gimbal" : null;
      cyl(0.012, 0.012, 0.16, carbon, 0, 0.24, -0.12);
      if (m.gimbal) {
        gimbal(0.345, -0.12, 0.8);
      }
      if (m.rangefinder) {
        part = "rangefinder";
        box(0.05, 0.024, 0.03, 0.006, dark, 0, 0.12, -0.27);
        anchors.rangefinder = v(0, 0.12, -0.285);
      }
      gpsPuck(0.07, 0.16, 0.12, 0.07);
      antenna(-0.09, 0.15, 0.16, 0.2);
      anchors.battery = v(0, 0.167, 0.02);
      anchors.autopilot = v(0.12, 0.13, -0.05);
      anchors.motors = v(-0.25, 0, 0.19);
      anchors.servos = v(-0.25, 0.01, -0.19);
      floor = -0.106;
      size = 0.46;
      break;
    }
    case "boat": {
      part = ["battery", "autopilot"];
      const hull = new T.Shape();
      hull.moveTo(-0.19, 0.42);
      hull.lineTo(0.19, 0.42);
      hull.lineTo(0.19, -0.05);
      hull.quadraticCurveTo(0.18, -0.38, 0, -0.56);
      hull.quadraticCurveTo(-0.18, -0.38, -0.19, -0.05);
      const g = new T.ExtrudeGeometry(hull, { depth: 0.1, bevelEnabled: true, bevelSize: 0.03, bevelThickness: 0.035, bevelSegments: 6, curveSegments: 28 });
      g.rotateX(Math.PI / 2);
      add(g, shell, 0, 0.05, 0);
      part = "battery";
      const deck = new T.ExtrudeGeometry(hull, { depth: 0.004, bevelEnabled: false, curveSegments: 28 });
      deck.rotateX(Math.PI / 2);
      deck.scale(0.96, 1, 0.96);
      add(deck, dark, 0, 0.092, 0);
      part = "autopilot";
      box(0.22, 0.1, 0.3, 0.035, shell, 0, 0.13, 0.1);
      box(0.222, 0.03, 0.24, 0.012, glass, 0, 0.145, 0.05);
      box(0.224, 0.01, 0.3, 0.004, paint, 0, 0.105, 0.1);
      part = "gps";
      cyl(0.009, 0.009, 0.22, carbon, 0, 0.28, 0.16);
      for (const x of [-0.1, 0.1]) {
        part = x < 0 ? "motors" : "servos";
        box(0.05, 0.12, 0.06, 0.018, dark, x, 0.05, 0.47);
        cyl(0.018, 0.018, 0.08, metal, x, -0.045, 0.49, "z");
        propeller(x, -0.045, 0.52, 0.05, x * 9, { axis: "z", blades: 3, chord: 0.8 });
      }
      if (m.gimbal) gimbal(0.21, -0.1, 0.8);
      if (m.rangefinder) rangefinder(0, -0.09, 0.2);
      gpsPuck(0, 0.37, 0.16, 0.01);
      antenna(0.07, 0.18, 0.2, 0.18);
      anchors.battery = v(0, 0.1, -0.22);
      anchors.autopilot = v(0.08, 0.17, 0.05);
      anchors.motors = v(-0.1, 0.04, 0.5);
      anchors.servos = v(0.1, 0.04, 0.5);
      floor = -0.13;
      size = 0.62;
      break;
    }
    case "sub": {
      for (const x of [-0.18, 0.18]) {
        box(0.02, 0.24, 0.5, 0.01, dark, x, -0.03, 0);
        cyl(0.012, 0.012, 0.46, paint, x * 1.02, -0.16, 0, "z");
      }
      part = ["gps", "autopilot", "radio"];
      box(0.32, 0.09, 0.4, 0.035, paint, 0, 0.12, 0.02);
      cyl(0.075, 0.075, 0.36, shell, 0, -0.02, 0, "z");
      part = m.gimbal ? "gimbal" : "autopilot";
      const dome = add(new T.SphereGeometry(0.074, 36, 24), glass, 0, -0.02, -0.18);
      dome.scale.z = 0.8;
      part = "battery";
      cyl(0.045, 0.045, 0.32, dark, 0, -0.13, 0.02, "z");
      part = "motors";
      for (const x of [-0.15, 0.15])
        for (const z of [-0.2, 0.2]) {
          const g = new T.Group();
          g.position.set(x, -0.05, z);
          g.rotation.y = x * z > 0 ? Math.PI / 4 : -Math.PI / 4;
          group.add(g);
          cyl(0.045, 0.045, 0.05, dark, 0, 0, 0, "z", g);
          cyl(0.014, 0.014, 0.06, metal, 0, 0, 0, "z", g);
        }
      for (const x of [-0.24, 0.24]) {
        cyl(0.048, 0.048, 0.05, dark, x, 0.06, 0);
        propeller(x, 0.062, 0, 0.042, x * 5, { blades: 3, chord: 0.7 });
      }
      part = null;
      for (const x of [-0.12, 0.12]) cyl(0.02, 0.026, 0.03, metal, x, -0.08, -0.25, "z");
      anchors.gps = v(0.08, 0.02, 0.1);
      anchors.autopilot = v(0.05, 0.02, -0.05);
      anchors.battery = v(0, -0.15, -0.14);
      anchors.motors = v(-0.24, 0.09, 0);
      anchors.radio = v(0, 0.05, 0.2);
      anchors.gimbal = v(0, -0.02, -0.24);
      floor = -0.175;
      size = 0.5;
      break;
    }
  }

  function fin(x: number, y: number, z: number, h: number) {
    const s = new T.Shape();
    s.moveTo(-0.1, 0);
    s.lineTo(0.09, 0);
    s.lineTo(0.1, h);
    s.quadraticCurveTo(0.05, h + 0.015, 0, h + 0.005);
    s.lineTo(-0.1, 0);
    const o = add(new T.ExtrudeGeometry(s, { depth: 0.012, bevelEnabled: true, bevelSize: 0.005, bevelThickness: 0.004, bevelSegments: 3 }), shell, x + 0.006, y, z);
    o.rotation.y = -Math.PI / 2;
  }

  return {
    group,
    anchors,
    props,
    hubs,
    size,
    floor,
    dispose: () => own.forEach((x) => x.dispose()),
  };
}
