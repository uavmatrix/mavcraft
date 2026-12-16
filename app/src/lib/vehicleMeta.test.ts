import { describe, expect, it } from "vitest";
import { ACTIVE_COLOR, activeVehicleColor, hasVehicleName, setVehicleMeta, vehicleColor, vehicleName } from "./fleet";

describe("vehicle name and colour", () => {
  it("the active vehicle stays orange until a colour is picked", () => {
    expect(activeVehicleColor(7)).toBe(ACTIVE_COLOR);
    expect(hasVehicleName(7)).toBe(false);
  });

  it("applies the name and colour from the dialog", () => {
    setVehicleMeta(7, { name: "Survey 1", color: "#5ab0ff" });
    expect(activeVehicleColor(7)).toBe("#5ab0ff");
    expect(vehicleColor(7)).toBe("#5ab0ff");
    expect(vehicleName(7)).toBe("Survey 1");
    expect(hasVehicleName(7)).toBe(true);
  });
});
