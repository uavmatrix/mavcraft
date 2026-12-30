import { describe, expect, it } from "vitest";
import { boardFit, fileShortcuts, installSteps, frac, fmtBytes, fwVehicleOf, joinPath, linkIsUsb, newestFirst, parentPath, px4SdRoot, rankChoices, type FirmwareChoice } from "./tools";

describe("tools", () => {
  it("formats byte counts", () => {
    expect(fmtBytes(0)).toBe("0 B");
    expect(fmtBytes(1023)).toBe("1023 B");
    expect(fmtBytes(1536)).toBe("1.5 KB");
    expect(fmtBytes(10 * 1024)).toBe("10 KB");
    expect(fmtBytes(1024 * 1024)).toBe("1.0 MB");
    expect(fmtBytes(3 * 1024 ** 3)).toBe("3.0 GB");
  });
  it("joins FTP paths without doubling slashes", () => {
    expect(joinPath("/", "APM")).toBe("/APM");
    expect(joinPath("", "APM")).toBe("/APM");
    expect(joinPath("/APM", "LOGS")).toBe("/APM/LOGS");
    expect(joinPath("/APM/", "LOGS")).toBe("/APM/LOGS");
    expect(joinPath("/", "@SYS")).toBe("@SYS");
    expect(joinPath("@SYS", "uarts.txt")).toBe("@SYS/uarts.txt");
  });
  it("finds the parent of an FTP path", () => {
    expect(parentPath("/APM/LOGS")).toBe("/APM");
    expect(parentPath("/APM")).toBe("/");
    expect(parentPath("/")).toBe("/");
    expect(parentPath("/APM/LOGS/")).toBe("/APM");
  });
  it("gives progress as a fraction, clamped and zero when unknown", () => {
    expect(frac({ done: 1, total: 4 })).toBe(0.25);
    expect(frac({ done: 5, total: 4 })).toBe(1);
    expect(frac({ done: 3, total: 0 })).toBe(0);
    expect(frac(null)).toBe(0);
    expect(frac(undefined)).toBe(0);
  });
});

const fw = (platform: string, board_id: number | null = 9): FirmwareChoice => ({
  autopilot: "ardupilot",
  vehicle: "Copter",
  platform,
  version: "4.7.3",
  channel: "stable",
  url: platform,
  board_id,
  git: "",
});

describe("firmware board fit", () => {
  const list = [fw("fmuv2"), fw("fmuv3"), fw("Pixhawk1"), fw("CubeBlack-bdshot"), fw("CubeBlack"), fw("CubeOrange", 140)];
  it("recommends the target named after the board", () => {
    const r = rankChoices(list, 9, ["CubeBlack"]);
    expect(r.map((x) => `${x.c.platform}:${x.fit}`)).toEqual([
      "CubeBlack:recommended",
      "CubeBlack-bdshot:variant",
      "fmuv2:sameId",
      "fmuv3:sameId",
      "Pixhawk1:sameId",
      "CubeOrange:other",
    ]);
  });
  it("matches names case-insensitively and needs the same board id", () => {
    expect(boardFit(fw("cubeblack"), 9, ["CubeBlack"])).toBe("recommended");
    expect(boardFit(fw("CubeBlack", 140), 9, ["CubeBlack"])).toBe("other");
  });
  it("only ranks by id when the board name is unknown", () => {
    expect(rankChoices(list, 9, []).filter((x) => x.fit === "recommended")).toEqual([]);
    expect(rankChoices(list, 9, [])[0].fit).toBe("sameId");
  });
  it("knows which links can flash", () => {
    expect(linkIsUsb("serial:COM5:115200")).toBe(true);
    expect(linkIsUsb("udpin:0.0.0.0:14550")).toBe(false);
    expect(linkIsUsb(null)).toBe(false);
  });
});

describe("the build for a connected vehicle", () => {
  it("follows the vehicle's type", () => {
    expect(fwVehicleOf("copter", 2)).toBe("Copter");
    expect(fwVehicleOf("copter", 4)).toBe("Heli");
    expect(fwVehicleOf("plane", 1)).toBe("Plane");
    expect(fwVehicleOf("rover", 10)).toBe("Rover");
    expect(fwVehicleOf("boat", 11)).toBe("Rover");
    expect(fwVehicleOf("sub", 12)).toBe("Sub");
    expect(fwVehicleOf("other", 5)).toBe("AntennaTracker");
  });
  it("is unknown for the rest", () => {
    expect(fwVehicleOf("other", 7)).toBeNull(); // a blimp
    expect(fwVehicleOf(null, undefined)).toBeNull();
  });
});

describe("install steps", () => {
  const base = { phase: null, stage: null, fromUrl: true, reconnect: true, finished: false } as const;
  const now = (l: Parameters<typeof installSteps>[0]) => installSteps(l).find((s) => s.state === "now")?.key ?? "none";
  it("walks through every step", () => {
    expect(now(base)).toBe("download");
    expect(now({ ...base, phase: "reboot" })).toBe("board");
    expect(now({ ...base, phase: "search" })).toBe("board");
    expect(now({ ...base, phase: "found", stage: "erase" })).toBe("erase");
    expect(now({ ...base, stage: "program" })).toBe("program");
    expect(now({ ...base, stage: "reboot" })).toBe("restart");
    expect(now({ ...base, phase: "reconnect", stage: "reboot" })).toBe("reconnect");
    expect(now({ ...base, finished: true })).toBe("none");
  });
  it("goes back to finding the board on a retry", () => {
    const s = installSteps({ ...base, phase: "retry" });
    expect(s.map((x) => x.state)).toEqual(["done", "now", "todo", "todo", "todo", "todo", "todo"]);
  });
  it("leaves out download and reconnect when they don't apply", () => {
    expect(installSteps({ ...base, fromUrl: false, reconnect: false }).map((x) => x.key)).toEqual(["board", "erase", "program", "verify", "restart"]);
  });
});

describe("newestFirst", () => {
  it("orders PX4's logs by date, not by id", () => {
    // PX4 SITL numbered these as it found them on the card.
    const px4 = [
      { id: 0, size: 1, time_utc: 1_797_000_840 },
      { id: 1, size: 1, time_utc: 1_797_000_000 },
      { id: 2, size: 1, time_utc: 1_797_001_020 },
    ];
    expect(newestFirst(px4).map((l) => l.id)).toEqual([2, 0, 1]);
  });
  it("falls back to ids when a log has no date", () => {
    const ap = [
      { id: 1, size: 1, time_utc: 0 },
      { id: 3, size: 1, time_utc: 1_797_000_000 },
      { id: 2, size: 1, time_utc: 0 },
    ];
    expect(newestFirst(ap).map((l) => l.id)).toEqual([3, 2, 1]);
    expect(newestFirst([])).toEqual([]);
  });
});

describe("file shortcuts", () => {
  const keys = (l: { key: string; path: string }[]) => l.map((s) => `${s.key}=${s.path}`);
  it("offers each autopilot only its own folders", () => {
    expect(keys(fileShortcuts("ardupilot"))).toEqual(["root=/", "apm=/APM", "logs=/APM/LOGS", "scripts=/APM/scripts", "sys=@SYS"]);
    expect(keys(fileShortcuts("px4"))).toEqual(["root=/", "px4sd=/fs/microsd", "logs=/fs/microsd/log"]);
    expect(keys(fileShortcuts("px4", "/"))).toEqual(["root=/", "logs=/log"]);
    expect(fileShortcuts(null).length).toBe(6);
  });
  it("finds PX4's SD card at the root in SITL", () => {
    const d = (name: string) => ({ name, dir: true, size: 0 });
    expect(px4SdRoot([d("eeprom"), d("log"), { name: "dataman", dir: false, size: 1 }])).toBe("/");
    expect(px4SdRoot([d("fs"), d("dev"), d("proc")])).toBe("/fs/microsd");
  });
});
