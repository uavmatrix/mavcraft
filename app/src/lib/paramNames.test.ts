import { describe, expect, it } from "vitest";
import { checksToSkip, paramAlias, paramValue, resolveParam, skipToChecks } from "./paramNames";

const v46 = { RTL_ALT: { value: 1500 }, WPNAV_SPEED: { value: 1000 }, ARMING_CHECK: { value: 1 }, SYSID_MYGCS: { value: 255 } };
const v47 = { RTL_ALT_M: { value: 15 }, WP_SPD: { value: 10 }, ARMING_SKIPCHK: { value: 0 }, MAV_GCS_SYSID: { value: 255 } };

describe("paramNames", () => {
  it("reads a 4.6 name from a 4.7 vehicle, in the asked unit", () => {
    expect(paramValue(v47, "RTL_ALT")).toBe(1500);
    expect(paramValue(v47, "WPNAV_SPEED")).toBe(1000);
    expect(paramValue({ WP_SPD: { value: Math.fround(7.3) } }, "WPNAV_SPEED")).toBe(730);
    expect(paramValue(v47, "SYSID_MYGCS")).toBe(255);
    expect(paramValue(v47, "ARMING_CHECK")).toBe(1);
    expect(resolveParam(v47, "RTL_ALT")?.name).toBe("RTL_ALT_M");
  });
  it("reads a 4.7 name from a 4.6 vehicle", () => {
    expect(paramValue(v46, "RTL_ALT_M")).toBe(15);
    expect(paramValue(v46, "ARMING_SKIPCHK")).toBe(0);
  });
  it("prefers the name itself and leaves PX4 alone", () => {
    expect(paramValue(v46, "RTL_ALT")).toBe(1500);
    expect(paramValue({ MAV_SYS_ID: { value: 1 } }, "SYSID_THISMAV", "px4")).toBeUndefined();
    expect(paramValue({ MAV_SYSID: { value: 3 } }, "SYSID_THISMAV", "px4")).toBeUndefined();
    expect(paramValue({}, "RTL_ALT")).toBeUndefined();
  });
  it("maps stream rate groups SRn to MAVn+1", () => {
    expect(paramAlias("SR0_EXTRA1")?.name).toBe("MAV1_EXTRA1");
    expect(paramAlias("MAV10_ADSB")?.name).toBe("SR9_ADSB");
  });
  it("inverts arming checks like ArduPilot's own conversion", () => {
    expect(checksToSkip(1)).toBe(0);
    expect(checksToSkip(0)).toBe(-1);
    expect(skipToChecks(0)).toBe(1);
    expect(skipToChecks(-1)).toBe(0);
    const skip = checksToSkip(0b1010);
    expect(skip & 0b1010).toBe(0);
    expect(skip & 0b0100).toBe(0b0100);
    expect(skipToChecks(skip)).toBe(0b1010);
  });
});
