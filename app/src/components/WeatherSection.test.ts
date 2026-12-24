import { afterEach, describe, expect, it } from "vitest";
import { useUnits } from "../lib/units";
import { limitValue } from "./WeatherSection";

const before = useUnits.getState();
afterEach(() => useUnits.setState(before));

describe("my weather limits", () => {
  it("keep their value when a box is emptied", () => {
    // Max rain 0.5 mm/h, min temperature -10 °C, max wind 10 m/s.
    expect(limitValue("", 0.5, 0, 50)).toBeNull();
    expect(limitValue("", -10, -60, 60, "temp")).toBeNull();
    expect(limitValue(" ", 10, 1, 60, "speed")).toBeNull();
    expect(limitValue("abc", 10, 1, 60, "speed")).toBeNull();
  });

  it("take a typed number, held inside the range", () => {
    expect(limitValue("0", 0.5, 0, 50)).toBe(0);
    expect(limitValue("2.5", 0.5, 0, 50)).toBe(2.5);
    expect(limitValue("99", 0.5, 0, 50)).toBe(50);
  });

  it("don't move when a box is only visited, but take the rounded number when it is typed", () => {
    // 0.46 mm/h shows as 0.5.
    expect(limitValue(null, 0.46, 0, 50)).toBeNull();
    expect(limitValue("0.5", 0.46, 0, 50)).toBe(0.5);
    useUnits.setState({ speed: "kn" } as never);
    // 10 m/s shows as 19.4 kn, which is 9.98 m/s.
    expect(limitValue(null, 10, 1, 60, "speed")).toBeNull();
    expect(limitValue("19.4", 10, 1, 60, "speed")).toBeCloseTo(9.98, 2);
    expect(limitValue("20", 10, 1, 60, "speed")).toBeCloseTo(10.29, 2);
  });
});
