import { describe, expect, it } from "vitest";
import { boardLink, serialPortOf, usbBoards } from "./usbBoards";

describe("usbBoards", () => {
  it("lists flight controllers only, by the name they give themselves", () => {
    expect(
      usbBoards([
        { name: "COM5", description: "Pixhawk1-1M", autopilot: true },
        { name: "COM4", description: "CubeOrange · MAVLink", autopilot: true },
        { name: "COM6", description: "CubeOrange · 2nd port", autopilot: false },
        { name: "COM7", description: "USB Serial Device", autopilot: true },
        { name: "COM8", description: "CP2102 USB to UART Bridge", autopilot: false },
      ]),
    ).toEqual([
      { port: "COM5", board: "Pixhawk1-1M" },
      { port: "COM4", board: "CubeOrange" },
      { port: "COM7", board: "" },
    ]);
  });
});

describe("boardLink", () => {
  it("opens the link used on that port last, else MAVLink", () => {
    const links = ["tcpout:10.0.0.2:5760", "msp:serial:COM5:115200", "serial:COM5:57600"];
    expect(boardLink("COM5", links)).toBe("msp:serial:COM5:115200");
    expect(boardLink("COM55", links)).toBe("serial:COM55:115200");
  });
  it("reads the port out of any serial link", () => {
    expect(serialPortOf("serial:/dev/ttyACM0:115200")).toBe("/dev/ttyACM0");
    expect(serialPortOf("udpin:0.0.0.0:14550")).toBeNull();
  });
});
