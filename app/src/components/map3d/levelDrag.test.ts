import { Cartesian2, Cartesian3, Ray } from "@cesium/core";
import { describe, expect, it } from "vitest";
import { destination, distanceM } from "../../lib/geo";
import { dragLevel, grab } from "./levelDrag";

const pin = { lat: -35.363261, lon: 149.1661111 };
const HEIGHT = 650;
/** A camera 300 m south of the pin and 300 m above it, whose "screen" is the ground plan: x and y are metres east and south of the pin, at its height. */
const from = destination(pin.lat, pin.lon, 180, 300);
const eye = Cartesian3.fromDegrees(from.lon, from.lat, HEIGHT + 300);
const world = (p: Cartesian2) => {
  const a = destination(pin.lat, pin.lon, 180, p.y);
  const b = destination(a.lat, a.lon, 90, p.x);
  return Cartesian3.fromDegrees(b.lon, b.lat, HEIGHT);
};
const rayAt = (p: Cartesian2) => new Ray(eye, Cartesian3.normalize(Cartesian3.subtract(world(p), eye, new Cartesian3()), new Cartesian3()));

describe("dragLevel", () => {
  const at = Cartesian3.fromDegrees(pin.lon, pin.lat, HEIGHT);

  it("moves a pin by what the mouse moved, not to the ground behind it", () => {
    const g = grab(at, new Cartesian2(0, 0), new Cartesian2(5, -4));
    // Held off its middle: it does not jump to the mouse.
    const still = dragLevel(g, new Cartesian2(5, -4), rayAt)!;
    expect(distanceM(pin.lat, pin.lon, still.lat, still.lon)).toBeLessThan(0.1);
    const moved = dragLevel(g, new Cartesian2(35, 36), rayAt)!;
    const want = destination(destination(pin.lat, pin.lon, 180, 40).lat, pin.lon, 90, 30);
    expect(distanceM(want.lat, want.lon, moved.lat, moved.lon)).toBeLessThan(0.1);
  });

  it("stays put when the mouse is over the horizon", () => {
    const g = grab(at, undefined, new Cartesian2(0, 0));
    const up = Cartesian3.normalize(eye, new Cartesian3());
    expect(dragLevel(g, new Cartesian2(0, 0), () => new Ray(eye, up))).toBeNull();
    expect(dragLevel(g, new Cartesian2(0, 0), () => undefined)).toBeNull();
  });
});
