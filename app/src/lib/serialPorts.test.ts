import { describe, expect, it } from "vitest";
import {
  boardLabel,
  boardPorts,
  baudRate,
  fmtBaud,
  linkRole,
  needsReboot,
  notes,
  offeredBits,
  OPTION_BITS,
  portRows,
  risksOf,
  setBits,
  snapshot,
  type GcsPorts,
} from "./serialPorts";

const P = (o: Record<string, number>) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, { value: v }]));

// A Pixhawk-like vehicle: USB, TELEM1, TELEM2 on MAVLink, GPS on SERIAL3.
const params = P({
  SERIAL0_PROTOCOL: 2,
  SERIAL0_BAUD: 115,
  SERIAL1_PROTOCOL: 2,
  SERIAL1_BAUD: 57,
  SERIAL1_OPTIONS: 0,
  SERIAL2_PROTOCOL: 2,
  SERIAL2_BAUD: 57,
  SERIAL2_OPTIONS: 0,
  SERIAL3_PROTOCOL: 5,
  SERIAL3_BAUD: 230,
  SERIAL3_OPTIONS: 0,
});
const rows = portRows(params);
const gcs = (ports: number[], found: GcsPorts["found"] = "probe"): GcsPorts => ({ ports, found, channels: [0, 1, 2], board_id: 9, board_name: null });

describe("rows", () => {
  it("lists the ports the vehicle has, in order", () => {
    expect(rows.map((r) => r.n)).toEqual([0, 1, 2, 3]);
    expect(rows[0]).toEqual({ n: 0, protocol: 2, baud: 115, options: undefined });
  });
});

describe("baud", () => {
  it("reads ArduPilot's codes", () => {
    expect(baudRate(57)).toBe(57600);
    expect(baudRate(921)).toBe(921600);
    expect(baudRate(1500)).toBe(1500000);
    expect(baudRate(250)).toBe(250000);
    expect(baudRate(12500000)).toBe(12500000);
    expect(fmtBaud(115)).toBe("115 200");
    expect(fmtBaud(1500)).toBe("1.5 M");
  });
});

describe("options", () => {
  it("names the bits set", () => {
    expect(setBits(0)).toEqual([]);
    expect(setBits(1 + 8)).toEqual(["InvertRX", "SwapTXRX"]);
    expect(setBits(4096)).toEqual(["Ignore Streamrate"]);
  });
  it("doesn't offer the two bits that keep ArduPilot 4.7 from arming", () => {
    const bits = OPTION_BITS.map(([bit]) => ({ bit }));
    const nums = (value: number, p = {}) => offeredBits(bits, value, p).map((b) => b.bit);
    const v47 = { MAV1_OPTIONS: { value: 0 } };
    expect(nums(0)).toContain(10);
    expect(nums(0)).toContain(12);
    expect(nums(0, v47)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 11]);
    // One that is on can still be turned off.
    expect(nums(1024, v47)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
  });
});

describe("board names", () => {
  it("knows Pixhawk connectors by board name and by id", () => {
    const cube = boardPorts("CubeOrange", 140)!;
    expect(cube[0]).toEqual({ uart: "USB" });
    expect(cube[1]).toEqual({ uart: "USART2", connector: "TELEM1" });
    expect(cube[3]).toEqual({ uart: "UART4", connector: "GPS1" });
    // Pixhawk 6X's id is its own; id 9 is fmuv2, fmuv3 and others, wired differently.
    expect(boardPorts(null, 53)![1]).toEqual({ uart: "UART7", connector: "TELEM1" });
    expect(boardLabel(null, 53)).toBe("Pixhawk6X");
    expect(boardPorts(null, 9)).toBeNull();
    expect(boardLabel(null, 9)).toBeNull();
    expect(boardPorts("fmuv3", 9)![1]).toEqual({ uart: "USART2", connector: "TELEM1" });
  });
  it("gives a port its own connector, not its neighbour's or a sister board's", () => {
    // KakuteH7v2: UART3 is the VTX there (its README), the GPS on the first KakuteH7.
    expect(boardPorts("KakuteH7v2", 1048)![3]).toEqual({ uart: "USART3" });
    expect(boardPorts("KakuteH7v2", 1048)![4]).toEqual({ uart: "UART4", connector: "GPS1" });
    // Lucid H7 Wing AIO: RC in on UART4 and the ESCs on UART7, not TELEM1 and TELEM2.
    expect(boardPorts("TBS_LUCID_H7_WING_AIO", 5254)!.flatMap((p) => (p.connector ? [`${p.uart} ${p.connector}`] : []))).toEqual(["USART6 GPS1"]);
    expect(boardPorts("FlyingMoonH743", 1112)![4]).toEqual({ uart: "USART3", connector: "GPS2" });
    // Two ports ArduPilot calls just "GPS": the page doesn't say which is the first.
    const names = (board: string) => boardPorts(board, null)!.flatMap((p) => p.connector ?? []);
    expect(names("IFLIGHT_2RAW_H7")).toEqual(["GPS", "GPS"]);
    expect(names("HGLRC_H743_EVO")).toEqual(["GPS", "GPS"]);
    expect(boardPorts("GreenSightUltraBlue", 1071)![0]).toEqual({ uart: "USB" });
  });
  it("names SITL's ports and gives up on unknown boards", () => {
    expect(boardLabel(null, 0)).toBe("SITL");
    expect(boardPorts(null, 0)![0]).toEqual({ uart: "tcp:0" });
    expect(boardPorts(null, 0)![3]).toEqual({ uart: "", connector: "GPS1" });
    expect(boardPorts("NoSuchBoard", 65000)).toBeNull();
    expect(boardPorts(null, null)).toBeNull();
  });
});

describe("link safety", () => {
  it("marks the port carrying this link, or every MAVLink port when unknown", () => {
    expect(linkRole(1, 2, gcs([1]))).toBe("this");
    expect(linkRole(2, 2, gcs([1]))).toBeNull();
    expect(linkRole(2, 2, gcs([], "unknown"))).toBe("maybe");
    expect(linkRole(3, 5, gcs([], "unknown"))).toBeNull();
    expect(linkRole(1, 2, null)).toBeNull();
  });

  it("warns before cutting this link", () => {
    expect(risksOf({ n: 1, field: "baud", value: 115 }, rows, gcs([1]))).toEqual(["cutsLink"]);
    expect(risksOf({ n: 1, field: "options", value: 1 }, rows, gcs([1]))).toEqual(["cutsLink"]);
    // Other ports change freely.
    expect(risksOf({ n: 2, field: "baud", value: 115 }, rows, gcs([1]))).toEqual([]);
    expect(risksOf({ n: 2, field: "baud", value: 115 }, rows, gcs([], "unknown"))).toEqual(["maybeCutsLink"]);
  });

  it("warns before turning off the last MAVLink port", () => {
    const one = portRows(P({ SERIAL0_PROTOCOL: 2, SERIAL1_PROTOCOL: 5 }));
    expect(risksOf({ n: 0, field: "protocol", value: 23 }, one, gcs([0]))).toEqual(["cutsLink", "lastMavlink"]);
    // MAVLink1 to MAVLink2 keeps a MAVLink port.
    expect(risksOf({ n: 0, field: "protocol", value: 1 }, one, gcs([0]))).toEqual(["cutsLink"]);
  });
});

describe("notes", () => {
  it("flags odd setups", () => {
    expect(notes(rows)).toEqual([]);
    expect(notes(portRows(P({ SERIAL0_PROTOCOL: 23, SERIAL1_PROTOCOL: 23 })))).toEqual(["rcinTwice", "usbNotMavlink", "noMavlink"]);
  });
});

describe("pending reboot", () => {
  it("lists the ports changed since the page first saw them", () => {
    const booted = snapshot(rows);
    expect(needsReboot(rows, booted)).toEqual([]);
    const changed = portRows({ ...params, ...P({ SERIAL2_BAUD: 115, SERIAL3_OPTIONS: 1 }) });
    expect(needsReboot(changed, booted)).toEqual([2, 3]);
  });
});
