import { describe, expect, it } from "vitest";
import { BF_FEATURES, bfSettingNames, bfSharedPorts, inavBaudsUsed, inavPortName, inavProblem } from "./mspPorts";

const port = (id: number, functions: number) => ({ id, functions, msp_baud: 8, gps_baud: 7, telemetry_baud: 0, peripheral_baud: 8 });
const MSP = 1;
const GPS = 2;
const RX = 64;
const MAVLINK = 256;
const IBUS = 512;
const SMARTPORT = 32;

describe("iNav ports", () => {
  it("names ports like INAV Configurator", () => {
    expect([0, 7, 20, 30].map(inavPortName)).toEqual(["UART1", "UART8", "USB VCP", "SOFTSERIAL1"]);
  });

  it("follows INAV's sharing rules", () => {
    expect(inavProblem([port(0, MSP), port(1, GPS)])).toBeNull();
    expect(inavProblem([port(0, MSP | MAVLINK)])).toBeNull();
    expect(inavProblem([port(0, MSP), port(1, RX | IBUS)])).toBeNull();
    expect(inavProblem([port(0, GPS)])).toEqual({ kind: "noMsp" });
    expect(inavProblem([0, 1, 2, 3].map((i) => port(i, MSP)))).toEqual({ kind: "tooManyMsp" });
    expect(inavProblem([port(0, MSP), port(2, GPS | RX)])).toEqual({ kind: "share", port: 2 });
    expect(inavProblem([port(0, MSP), port(1, RX | SMARTPORT)])).toEqual({ kind: "share", port: 1 });
  });

  it("shows the bauds a port's functions use", () => {
    expect(inavBaudsUsed(MSP | MAVLINK)).toEqual(["msp_baud", "telemetry_baud"]);
    expect(inavBaudsUsed(RX)).toEqual([]);
  });
});

describe("Betaflight ports", () => {
  it("reads each feature's settings", () => {
    const names = bfSettingNames();
    expect(names).toContain("gps_uart");
    expect(names).toContain("telemetry_1_protocol");
    expect(new Set(names).size).toBe(names.length);
    expect(BF_FEATURES.every((f) => f.uart.endsWith("_uart"))).toBe(true);
  });

  it("finds ports two features share", () => {
    const shared = bfSharedPorts({ gps_uart: "UART3", rx_uart: "UART3", msp_1_uart: "UART1", blackbox_uart: "NONE", esc_sensor_uart: null });
    expect([...shared]).toEqual([["UART3", ["rx", "gps"]]]);
  });
});
