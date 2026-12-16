import { describe, expect, it } from "vitest";
import { chipName, describeDevId, devIdClass, devIdRows, validDevId } from "./devId";
import { decodeDevId } from "./compassPriority";

const t = (key: string, o: Record<string, string | number>) => `${key.split(".").pop()}:${Object.values(o).join(",")}`;

describe("device ids", () => {
  it("knows which parameters hold device ids", () => {
    expect(devIdClass("INS_ACC_ID")).toBe("imu");
    expect(devIdClass("INS_GYR3_ID")).toBe("imu");
    expect(devIdClass("INS4_ACC_ID")).toBe("imu");
    expect(devIdClass("COMPASS_DEV_ID2")).toBe("compass");
    expect(devIdClass("COMPASS_PRIO1_ID")).toBe("compass");
    expect(devIdClass("BARO1_DEVID")).toBe("baro");
    expect(devIdClass("ARSPD_DEVID")).toBe("airspeed");
    expect(devIdClass("ARSPD2_DEVID")).toBe("airspeed");
    expect(devIdClass("INS_ACC_FILTER")).toBeNull();
    expect(devIdClass("SYSID_THISMAV")).toBeNull();
  });

  it("names the chip per sensor class", () => {
    // SPI bus 2, device 2, ICM42688 (0x34).
    const imu = decodeDevId(0x340212)!;
    expect(imu.bus).toBe("spi");
    expect(chipName(imu, "imu")).toBe("ICM42688");
    // I2C bus 0, address 0x76, MS5611 (0x0b).
    expect(chipName(decodeDevId(0x0b7601)!, "baro")).toBe("MS5611");
    // I2C bus 1 at 0x28, MS4525.
    expect(chipName(decodeDevId(0x022809)!, "airspeed")).toBe("MS4525");
    // DroneCAN says nothing about the chip.
    expect(chipName(decodeDevId(0x017d03)!, "baro")).toBeNull();
    // Unknown driver.
    expect(chipName(decodeDevId(0xee0212)!, "imu")).toBeNull();
  });

  it("describes ids and skips empty ones", () => {
    expect(describeDevId(0, "imu", t)).toBeNull();
    expect(describeDevId(0.1, "imu", t)).toBeNull();
    expect(describeDevId(4294967296, "imu", t)).toBeNull();
    expect(describeDevId(4294967297, "imu", t)).toBeNull();
    expect(describeDevId(-5, "imu", t)).toBeNull();
    expect(validDevId(4294967295)).toBe(true);
    expect(describeDevId(0x340212, "imu", t)).toBe("other:SPI,2,2 · ICM42688");
  });

  it("lists every detected sensor once, IMU first", () => {
    const rows = devIdRows(
      {
        BARO1_DEVID: { value: 0x0b7601 },
        INS_GYR_ID: { value: 0x340212 },
        INS_ACC_ID: { value: 0x340212 },
        INS_ACC2_ID: { value: 0 },
        COMPASS_PRIO1_ID: { value: 97539 },
        COMPASS_DEV_ID: { value: 97539 },
        RTL_ALT: { value: 1500 },
      },
      t,
    );
    expect(rows.map((r) => r.param)).toEqual(["INS_ACC_ID", "INS_GYR_ID", "COMPASS_DEV_ID", "BARO1_DEVID"]);
  });
});
