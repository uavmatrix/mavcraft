import { describe, expect, it } from "vitest";
import { isSerialRx, mapToString, presetString, receiverSettingNames, stringToMap } from "./mspReceiver";

describe("MSP receiver", () => {
  it("writes and reads channel maps like the configurators", () => {
    expect(mapToString([0, 1, 3, 2])).toBe("AETR");
    expect(mapToString([1, 2, 3, 0, 4, 5, 6, 7])).toBe("TAER1234");
    expect(stringToMap("TAER", 4)).toEqual([1, 2, 3, 0]);
    expect(stringToMap("aetr1234", 8)).toEqual([0, 1, 3, 2, 4, 5, 6, 7]);
    expect(stringToMap("AETT", 4)).toBeNull();
    expect(stringToMap("AET", 4)).toBeNull();
    expect(presetString("TAER", 8)).toBe("TAER1234");
    expect(presetString("TAER", 4)).toBe("TAER");
  });

  it("reads each firmware's settings", () => {
    expect(receiverSettingNames("inav")[0]).toBe("receiver_type");
    expect(receiverSettingNames("betaflight")).toContain("rx_spi_protocol");
    expect(isSerialRx("inav", "SERIAL", null)).toBe(true);
    expect(isSerialRx("betaflight", null, "PPM")).toBe(false);
  });
});
