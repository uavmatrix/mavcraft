import { describe, expect, it } from "vitest";
import { countDiff, defaultPicks, diffParams, formatParamFile, holdFor, idLast, nowThere, parseParamFile } from "./paramFile";

describe("parseParamFile", () => {
  it("skips PX4's list checksum that older files have, without calling the line unreadable", () => {
    const f = parseParamFile("MPC_XY_VEL_MAX,12\n_HASH_CHECK,3553646610\n1\t1\t_HASH_CHECK\t3553646610\t6\nMPC_Z_VEL_MAX_UP,3\n_OTHER,1\n");
    expect([...f.values]).toEqual([
      ["MPC_XY_VEL_MAX", 12],
      ["MPC_Z_VEL_MAX_UP", 3],
    ]);
    expect(f.bad).toEqual([5]);
  });

  it("reads Mission Planner, ArduPilot and QGroundControl lines", () => {
    const f = parseParamFile(
      [
        "# Onboard parameters for Vehicle 1",
        "FRAME_CLASS,1",
        "ANGLE_MAX 3000   # comment",
        "1\t1\tRTL_ALT_M\t25.5\t9",
        "atc_rat_rll_p,0.135",
        "",
        "@include other.parm",
        "BAD_VALUE,abc",
        "NOVALUE",
      ].join("\r\n"),
    );
    expect([...f.values]).toEqual([
      ["FRAME_CLASS", 1],
      ["ANGLE_MAX", 3000],
      ["RTL_ALT_M", 25.5],
      ["atc_rat_rll_p", 0.135],
    ]);
    expect(f.bad).toEqual([7, 8, 9]);
  });

  it("writes what it reads", () => {
    const text = formatParamFile([
      ["A_B", 1],
      ["C", 0.1 + 0.2],
    ]);
    expect(text).toBe("A_B,1\nC,0.3\n");
    expect([...parseParamFile(text).values]).toEqual([
      ["A_B", 1],
      ["C", 0.3],
    ]);
  });
});

describe("diffParams", () => {
  const vehicle = {
    FRAME_CLASS: { value: 1 },
    RTL_ALT_M: { value: 15 },
    ATC_RAT_RLL_P: { value: 0.135000005364418 },
    INS_ACCOFFS_X: { value: 0.1 },
    STAT_RUNTIME: { value: 100 },
    ONLY_HERE: { value: 3 },
  };

  it("sees one changed bit in a large bitmask", () => {
    // 1 is less than an f32's rounding of a value this large, but whole numbers don't round.
    const diff = (file: number, held: number) => diffParams(new Map([["LOG_BITMASK", file]]), { LOG_BITMASK: { value: held } }, null, "ardupilot")[0].status;
    expect(diff(1224702, 1224703)).toBe("changed");
    expect(diff(1224703, 1224703)).toBe("same");
    // ArduPilot sends whole numbers above 2^24 rounded to an f32.
    expect(diff(16777217, 16777216)).toBe("same");
  });

  it("matches, converts 4.6 names to 4.7 and flags what to hold back", () => {
    const file = parseParamFile("FRAME_CLASS,2\nRTL_ALT,2500\nATC_RAT_RLL_P,0.135\nINS_ACCOFFS_X,0.3\nSTAT_RUNTIME,5\nNOT_ON_VEHICLE,1\n").values;
    const rows = diffParams(file, vehicle, null, "ardupilot");
    const by = Object.fromEntries(rows.map((r) => [r.name, r]));
    expect(by.FRAME_CLASS).toMatchObject({ status: "changed", file: 2, vehicle: 1 });
    expect(by.RTL_ALT_M).toMatchObject({ status: "changed", fileName: "RTL_ALT", file: 25, fileRaw: 2500, vehicle: 15 });
    expect(by.ATC_RAT_RLL_P.status).toBe("same");
    expect(by.INS_ACCOFFS_X).toMatchObject({ status: "changed", hold: "calibration" });
    expect(by.STAT_RUNTIME).toMatchObject({ status: "changed", hold: "volatile" });
    expect(by.NOT_ON_VEHICLE.status).toBe("fileOnly");
    expect(by.ONLY_HERE).toMatchObject({ status: "vehicleOnly", vehicle: 3 });
    expect(countDiff(rows)).toEqual({ changed: 4, same: 1, fileOnly: 1, vehicleOnly: 1 });
    expect([...defaultPicks(rows)].sort()).toEqual(["FRAME_CLASS", "RTL_ALT_M"]);
    expect([...defaultPicks(rows, true)].sort()).toEqual(["FRAME_CLASS", "INS_ACCOFFS_X", "RTL_ALT_M", "STAT_RUNTIME"]);
  });

  it("finds what the vehicle has only since the last write", () => {
    // ArduPilot lists BATT_LOW_VOLT and the rest only once BATT_MONITOR is on.
    const file = parseParamFile("BATT_MONITOR,4\nBATT_LOW_VOLT,14.4\nBATT_CRT_VOLT,0\nBATT_VOLT_MULT,12\nFENCE_ENABLE,1").values;
    const before = diffParams(file, { BATT_MONITOR: { value: 0 }, FENCE_ENABLE: { value: 0 } }, null, "ardupilot");
    expect(countDiff(before)).toMatchObject({ changed: 2, fileOnly: 3 });
    const now = diffParams(file, { BATT_MONITOR: { value: 4 }, BATT_LOW_VOLT: { value: 10.5 }, BATT_CRT_VOLT: { value: 0 }, FENCE_ENABLE: { value: 0 } }, null, "ardupilot");
    // Not FENCE_ENABLE, which the operator had left unticked, nor BATT_CRT_VOLT, which matches.
    expect(nowThere(before, now).map((r) => r.name)).toEqual(["BATT_LOW_VOLT"]);
  });

  it("finds 4.6's SYSID_ENFORCE as 4.7's MAV_OPTIONS", () => {
    const rows = diffParams(parseParamFile("SYSID_ENFORCE,1\n").values, { MAV_OPTIONS: { value: 0 } }, null, "ardupilot");
    expect(rows.filter((r) => r.status !== "vehicleOnly").map((r) => [r.name, r.status, r.file])).toEqual([["MAV_OPTIONS", "changed", 1]]);
  });

  it("uses the docs' flags", () => {
    expect(holdFor("FOO", { g: "", t: "f", ro: 1 })).toBe("readOnly");
    expect(holdFor("BAR", { g: "", t: "f", cal: 1 })).toBe("calibration");
    expect(holdFor("COMPASS_DEV_ID2")).toBe("readOnly");
    expect(holdFor("FRAME_CLASS")).toBeUndefined();
  });

  it("matches names in any case, ACFLY's mixed-case ones too", () => {
    const acfly = { Sf_SfRtMode: { value: 0 }, Init_Boot_Count: { value: 7 } };
    const rows = diffParams(parseParamFile("Sf_SfRtMode,1\nInit_Boot_Count,7\n").values, acfly, null, "px4");
    expect(rows.map((r) => [r.name, r.status])).toEqual([
      ["Init_Boot_Count", "same"],
      ["Sf_SfRtMode", "changed"],
    ]);
    const lower = diffParams(parseParamFile("atc_rat_rll_p,0.2\nrtl_alt,2500\n").values, vehicle, null, "ardupilot");
    const by = Object.fromEntries(lower.map((r) => [r.name, r]));
    expect(by.ATC_RAT_RLL_P).toMatchObject({ status: "changed", file: 0.2 });
    expect(by.RTL_ALT_M).toMatchObject({ status: "changed", file: 25 });
  });

  it("keeps the last line for a name written in two cases", () => {
    const f = parseParamFile("FRAME_CLASS,1\nframe_class,2\nFRAME_CLASS,3\n");
    expect([...f.values]).toEqual([["FRAME_CLASS", 3]]);
    expect(diffParams(f.values, vehicle, null, "ardupilot").find((r) => r.name === "FRAME_CLASS")).toMatchObject({ file: 3 });
  });

  it("never ticks another vehicle's system ID, and writes it after the rest", () => {
    const file = parseParamFile("MAV_SYSID,7\nFRAME_CLASS,2\nRTL_ALT_M,20\nINS_ACCOFFS_X,0.2\n").values;
    const vehicle = { MAV_SYSID: 1, FRAME_CLASS: 1, RTL_ALT_M: 15, INS_ACCOFFS_X: 0.1 };
    const rows = diffParams(file, Object.fromEntries(Object.entries(vehicle).map(([k, value]) => [k, { value }])) as never, null, "ardupilot");
    expect(rows.find((r) => r.name === "MAV_SYSID")).toMatchObject({ status: "changed", hold: "identity" });
    expect(defaultPicks(rows).has("MAV_SYSID")).toBe(false);
    expect([...defaultPicks(rows, true)].sort()).toEqual(["FRAME_CLASS", "INS_ACCOFFS_X", "RTL_ALT_M"]);
    // From 4.7 on the vehicle answers under the new ID at once.
    expect(idLast(rows, (r) => r.name).map((r) => r.name)).toEqual(["FRAME_CLASS", "INS_ACCOFFS_X", "RTL_ALT_M", "MAV_SYSID"]);
    for (const n of ["SYSID_THISMAV", "MAV_SYS_ID", "Lk_SysId"]) expect(holdFor(n)).toBe("identity");
  });

  it("holds back what a PX4 vehicle learns or calibrates for itself", () => {
    const px4 = {
      COM_FLIGHT_UUID: { value: 12 },
      COM_MODE0_HASH: { value: 1 },
      EKF2_MAG_DECL: { value: 3.1 },
      CAL_BARO0_OFF: { value: 10 },
      CAL_BARO0_ID: { value: 1 },
      SENS_DPRES_OFF: { value: 0.4 },
      ASPD_SCALE_1: { value: 1.1 },
      MPC_XY_VEL_MAX: { value: 12 },
    };
    const file = parseParamFile(
      "COM_FLIGHT_UUID,40\nCOM_MODE0_HASH,9\nEKF2_MAG_DECL,-2\nCAL_BARO0_OFF,-3\nCAL_BARO0_ID,5\nSENS_DPRES_OFF,1.2\nASPD_SCALE_1,0.9\nMPC_XY_VEL_MAX,8\n",
    );
    const rows = diffParams(file.values, px4, null, "px4");
    const hold = Object.fromEntries(rows.map((r) => [r.name, r.hold]));
    expect(hold).toMatchObject({
      COM_FLIGHT_UUID: "volatile",
      COM_MODE0_HASH: "volatile",
      EKF2_MAG_DECL: "learned",
      CAL_BARO0_OFF: "calibration",
      CAL_BARO0_ID: "calibration",
      SENS_DPRES_OFF: "calibration",
      ASPD_SCALE_1: "calibration",
    });
    expect([...defaultPicks(rows)]).toEqual(["MPC_XY_VEL_MAX"]);
    // PX4's metadata flags its calibration results volatile: still calibration.
    expect(holdFor("CAL_ACC0_XOFF", { g: "", t: "f", vol: 1 })).toBe("calibration");
    expect(holdFor("SOME_LEARNED", { g: "", t: "f", vol: 1 })).toBe("volatile");
    // Measured or learned where the vehicle is, not counters.
    expect(holdFor("EKF2_MAG_DECL", { g: "", t: "f", vol: 1 })).toBe("learned");
    expect(holdFor("GND_ABS_PRESS")).toBe("learned");
    expect(holdFor("BARO2_GND_PRESS")).toBe("learned");
    expect(holdFor("STAT_FLTTIME")).toBe("volatile");
  });

  it("never writes the stored fence, rally and mission counts", () => {
    // ArduPilot deletes its stored fence when FENCE_TOTAL is set to 0.
    const has = { FENCE_TOTAL: { value: 6 }, RALLY_TOTAL: { value: 0 }, MIS_TOTAL: { value: 12 }, FENCE_RADIUS: { value: 300 } };
    const rows = diffParams(parseParamFile("FENCE_TOTAL,0\nRALLY_TOTAL,3\nMIS_TOTAL,1\nFENCE_RADIUS,150\n").values, has, null, "ardupilot");
    expect(rows.filter((r) => r.hold === "readOnly").map((r) => r.name)).toEqual(["FENCE_TOTAL", "MIS_TOTAL", "RALLY_TOTAL"]);
    expect([...defaultPicks(rows, true)]).toEqual(["FENCE_RADIUS"]);
  });

  it("does not rename on PX4", () => {
    const rows = diffParams(new Map([["RTL_ALT", 30]]), { RTL_ALT_M: { value: 30 } }, null, "px4");
    expect(rows.map((r) => r.status).sort()).toEqual(["fileOnly", "vehicleOnly"]);
  });
});
