import { describe, expect, it } from "vitest";
import { dfuRows, osKind, platformFamily, windowsDriverOk } from "./dfu";
import type { FirmwareChoice } from "./tools";

const c = (platform: string, vehicle = "Copter", channel: "stable" | "beta" = "stable"): FirmwareChoice => ({
  autopilot: "ardupilot",
  vehicle,
  platform,
  version: "4.6.3",
  channel,
  url: `${platform}/${vehicle}/${channel}`,
  board_id: 1,
  git: "",
});

describe("dfu", () => {
  it("reads the chip family from target names", () => {
    expect(platformFamily("MatekH743")).toBe("H7");
    expect(platformFamily("MatekH743-bdshot")).toBe("H7");
    expect(platformFamily("SpeedyBeeF405v4")).toBe("F4");
    expect(platformFamily("KakuteH7Mini-Nand")).toBe("H7");
    expect(platformFamily("OmnibusF7V2")).toBe("F7");
    expect(platformFamily("AEROFOX-H7")).toBe("H7");
    expect(platformFamily("AtomRCF405NAVI")).toBe("F4");
    expect(platformFamily("SkystarsH7HD")).toBe("H7");
    expect(platformFamily("MatekG474-Periph")).toBe("G4");
    expect(platformFamily("CubeOrange")).toBe(null);
    expect(platformFamily("AET-H743-Basic")).toBe("H7");
    expect(platformFamily("NxtPX4v2")).toBe(null);
    expect(platformFamily("SpeedyBeeF405AIO")).toBe("F4");
    expect(platformFamily("JHEM_JHEF405")).toBe("F4");
    expect(platformFamily("MicoAir743")).toBe(null);
    expect(platformFamily("SkyRukh_Surat")).toBe(null);
    expect(platformFamily("TBS-L431-Periph")).toBe(null);
    expect(platformFamily("AT32F435")).toBe("AT32");
  });

  it("lists targets for the chip first, filtered", () => {
    const list = [c("SpeedyBeeF405v4"), c("MatekH743"), c("KakuteH7"), c("MatekH743", "Plane"), c("MatekH743", "Copter", "beta"), c("CubeOrange")];
    const rows = dfuRows(list, { channel: "stable", vehicle: "Copter", query: "", family: "H7" });
    expect(rows.map((r) => r.c.platform)).toEqual(["KakuteH7", "MatekH743", "CubeOrange", "SpeedyBeeF405v4"]);
    expect(rows[0].chipMatch).toBe(true);
    expect(rows[2].chipMatch).toBe(false);
    expect(dfuRows(list, { channel: "stable", vehicle: "Copter", query: "matek", family: null }).map((r) => r.c.platform)).toEqual(["MatekH743"]);
    // Bootloader only: one row per target, whatever the vehicle.
    expect(dfuRows(list, { channel: "stable", vehicle: null, query: "matek", family: null }).length).toBe(1);
  });

  it("knows which Windows drivers work", () => {
    expect(windowsDriverOk("WinUSB")).toBe(true);
    expect(windowsDriverOk("STTub30")).toBe(false);
    expect(windowsDriverOk("libusbK")).toBe(false);
    expect(windowsDriverOk(null)).toBe(null);
  });

  it("tells the OS apart", () => {
    expect(osKind("Mozilla/5.0 (Windows NT 10.0; Win64; x64)")).toBe("windows");
    expect(osKind("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)")).toBe("mac");
    expect(osKind("Mozilla/5.0 (X11; Linux x86_64)")).toBe("linux");
  });
});
