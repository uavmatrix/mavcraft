import { describe, expect, it } from "vitest";
import { afterRestart, BAUDS, changedFields, fieldErrors, validIp, withCurrent, type WifiSettings } from "./wifiBridge";
import { hardwarePageApplies } from "./hardware";

const base: WifiSettings = {
  mode: "ap",
  ap_ssid: "PixRacer",
  ap_password: "pixracer",
  channel: 11,
  baud: 921600,
  sta_ssid: "PixRacer",
  sta_password: "pixracer",
  sta_ip: "",
  sta_gateway: "",
  sta_subnet: "",
};

describe("wifi module settings", () => {
  it("accepts the defaults and an open network", () => {
    expect(fieldErrors(base)).toEqual({});
    expect(fieldErrors({ ...base, ap_password: "" })).toEqual({});
  });

  it("marks bad fields", () => {
    expect(fieldErrors({ ...base, ap_ssid: "" }).ap_ssid).toBe("required");
    expect(fieldErrors({ ...base, ap_ssid: "x".repeat(16) }).ap_ssid).toBe("tooLong");
    expect(fieldErrors({ ...base, ap_ssid: "café" }).ap_ssid).toBe("ascii");
    expect(fieldErrors({ ...base, ap_password: "short" }).ap_password).toBe("passwordShort");
    // The client network only matters in client mode.
    expect(fieldErrors({ ...base, sta_ssid: "" }).sta_ssid).toBeUndefined();
    expect(fieldErrors({ ...base, mode: "client", sta_ssid: "" }).sta_ssid).toBe("required");
  });

  it("wants all three addresses or none", () => {
    expect(validIp("10.0.0.1")).toBe(true);
    expect(validIp("10.0.0.256")).toBe(false);
    expect(validIp("10.0.01.1")).toBe(false);
    const e = fieldErrors({ ...base, sta_ip: "10.0.0.5" });
    expect(e.sta_gateway).toBe("ipPartial");
    expect(e.sta_subnet).toBe("ipPartial");
    expect(fieldErrors({ ...base, sta_ip: "10.0.0.5", sta_gateway: "10.0.0.1", sta_subnet: "255.255.255.0" })).toEqual({});
  });

  it("lists changes and what the restart affects", () => {
    expect(changedFields(base, base)).toEqual([]);
    expect(changedFields(base, { ...base, channel: 6, baud: 57600 })).toEqual(["channel", "baud"]);
    expect(changedFields(base, { ...base, ap_ssid: "PixRacer " })).toEqual(["ap_ssid"]);
    expect(changedFields(base, { ...base, sta_ip: " " })).toEqual([]);
    expect(afterRestart(base, { ...base, channel: 6 })).toEqual(["network"]);
    expect(afterRestart(base, { ...base, baud: 57600 })).toEqual(["baud"]);
    // Client settings don't move the link while the module stays an access point.
    expect(afterRestart(base, { ...base, sta_ssid: "Field" })).toEqual([]);
    expect(afterRestart(base, { ...base, mode: "client" })).toEqual(["network"]);
  });

  it("keeps a value the module already has in the list", () => {
    expect(withCurrent(BAUDS, 115200)).toBe(BAUDS);
    expect(withCurrent(BAUDS, 460800)).toContain(460800);
    expect(withCurrent([1, 6, 11], 13)).toEqual([1, 6, 11, 13]);
  });

  it("shows the page only when a module was heard", () => {
    expect(hardwarePageApplies("wifi", "ardupilot", "copter", {})).toBe(false);
    expect(hardwarePageApplies("wifi", "ardupilot", "copter", {}, true)).toBe(true);
    expect(hardwarePageApplies("wifi", "px4", "copter", {}, true)).toBe(true);
  });
});
