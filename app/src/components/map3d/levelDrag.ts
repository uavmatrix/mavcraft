// Moving something that hangs in the air sideways on the 3D map (a waypoint's
// pin, a leg's dot): it stays under the mouse and at its height. The ground
// under the mouse is a different place, further away the higher the pin is.
import { Cartesian2, Cartesian3, Cartographic, Ellipsoid, IntersectionTests, Math as CMath, Plane, Ray } from "@cesium/core";

export interface Grab {
  /** The level it moves on: flat, through where it was picked up. */
  level: Plane;
  /** Where on it the mouse took hold, in pixels from its middle. */
  dx: number;
  dy: number;
}

/** Pick up what is drawn at `at` and shown at `shown` on screen, with the mouse at `mouse`. */
export function grab(at: Cartesian3, shown: Cartesian2 | undefined, mouse: Cartesian2): Grab {
  return {
    level: Plane.fromPointNormal(at, Ellipsoid.WGS84.geodeticSurfaceNormal(at, new Cartesian3())),
    dx: shown ? mouse.x - shown.x : 0,
    dy: shown ? mouse.y - shown.y : 0,
  };
}

/** Where on its level it is now; null when the mouse is at or above the horizon, or the view is nearly along the level. */
export function dragLevel(g: Grab, mouse: Cartesian2, rayAt: (p: Cartesian2) => Ray | undefined): { lat: number; lon: number } | null {
  const ray = rayAt(new Cartesian2(mouse.x - g.dx, mouse.y - g.dy));
  if (!ray || Math.abs(Cartesian3.dot(ray.direction, g.level.normal)) < 0.02) return null;
  const p = IntersectionTests.rayPlane(ray, g.level);
  const c = p && Cartographic.fromCartesian(p);
  return c ? { lat: CMath.toDegrees(c.latitude), lon: CMath.toDegrees(c.longitude) } : null;
}
