import { describe, expect, it } from "vitest";
import { actionFor, fixKey, formFor, formTarget, reportText, sortFindings, targetFromUrl, useDoctor, vehicleName, verdict, type DoctorReport, type Finding } from "./linkDoctor";
import en from "../locales/en/doctor.json";
import i18n from "../i18n";

const report = (p: Partial<DoctorReport>): DoctorReport => ({
  target: { kind: "serial", port: "COM5", baud: 57600 },
  device: null,
  ports: [],
  attempts: [],
  findings: [],
  connect: null,
  traffic: null,
  senders: [],
  localIp: null,
  sik: null,
  tookMs: 1234,
  cancelled: false,
  ...p,
});
const f = (code: string, level: Finding["level"], args: Record<string, string> = {}): Finding => ({ code, level, args });

describe("link doctor", () => {
  it("reads link urls as targets", () => {
    expect(targetFromUrl("serial:COM5:57600")).toEqual({ kind: "serial", port: "COM5", baud: 57600 });
    expect(targetFromUrl("msp:serial:/dev/ttyACM0:115200")).toEqual({ kind: "serial", port: "/dev/ttyACM0", baud: 115200 });
    expect(targetFromUrl("udpin:0.0.0.0:14550")).toEqual({ kind: "udp", port: 14550 });
    expect(targetFromUrl("tcpout:127.0.0.1:5760")).toEqual({ kind: "tcp", host: "127.0.0.1", port: 5760 });
    expect(targetFromUrl("msp:tcp:10.0.0.2:5761")).toEqual({ kind: "tcp", host: "10.0.0.2", port: 5761 });
    expect(targetFromUrl("udpout:192.168.4.1:14555")).toEqual({ kind: "udpout", host: "192.168.4.1", port: 14555 });
    expect(targetFromUrl(`uavlink:${"ab".repeat(32)}`)).toBeNull();
  });

  it("turns the form into a target and back", () => {
    const base = useDoctor.getState().form;
    expect(formTarget({ ...base, kind: "serial", port: "", baud: "" })).toBeNull();
    expect(formTarget({ ...base, kind: "serial", port: "COM3", baud: "" })).toEqual({ kind: "serial", port: "COM3", baud: null });
    expect(formTarget({ ...base, kind: "udp", udpPort: "70000" })).toBeNull();
    expect(formTarget({ ...base, kind: "tcp", host: " sitl ", tcpPort: "5760" })).toEqual({ kind: "tcp", host: "sitl", port: 5760 });
    const t = { kind: "udpout", host: "10.1.1.1", port: 14555 } as const;
    expect(formTarget(formFor(t, base))).toEqual(t);
  });

  it("puts errors first and names the verdict", () => {
    const r = report({ findings: [f("vehicleFound", "ok"), f("signedOk", "info"), f("wrongBaud", "warn"), f("sysidClash", "error")] });
    expect(sortFindings(r.findings).map((x) => x.code)).toEqual(["sysidClash", "wrongBaud", "vehicleFound", "signedOk"]);
    expect(verdict(r)).toBe("problem");
    expect(verdict(report({ connect: "serial:COM5:57600", findings: [f("vehicleFound", "ok"), f("wrongBaud", "warn")] }))).toBe("works");
    expect(verdict(report({}))).toBe("nothing");
    expect(verdict(report({ cancelled: true }))).toBe("cancelled");
  });

  it("has words for every finding the core can report", () => {
    // Every code in crates/mavcraft-core/src/link_doctor/mod.rs and Report::held.
    const codes = [
      "vehicleFound", "manyVehicles", "isMsp", "wrongBaud", "signedNoKey", "signedWrongKey", "signedOk", "unsignedRejected", "onlyGcs", "noVehicleHeartbeat",
      "sysidClash", "sameIdAsGcs", "otherGcsSameId", "badCrc", "duplicates", "mavlink1", "manySenders", "isNmea", "isUbx", "isCrsf", "isText",
      "noProtocol", "silentUsb", "silentUart", "silentGps", "silent", "sikNoRemote", "sikNoData", "portMissing", "noPorts", "portBusy",
      "permissionDenied", "openFailed", "readFailed", "inBootloader", "deviceGps", "deviceEsp", "deviceBluetooth", "udpBusy", "udpSilent",
      "udpNotMavlink", "tcpRefused", "tcpTimeout", "tcpFailed", "tcpClosed", "tcpSilent", "dnsFailed", "udpoutRefused", "udpoutSilent", "usedByMavcraft",
    ];
    const texts = en.f as Record<string, Record<string, string>>;
    for (const c of codes) {
      expect(texts[c]?.title, c).toBeTruthy();
      const key = fixKey(f(c, "error", { os: "windows" })).split(".").pop()!;
      if (key !== "fix" || texts[c].fix) expect(texts[c][key], `${c}.${key}`).toBeTruthy();
    }
    expect(Object.keys(texts).sort()).toEqual([...codes].sort());
  });

  it("picks the fix for the computer's system", () => {
    expect(fixKey(f("portBusy", "error", { os: "windows" }))).toBe("doctor.f.portBusy.fix_windows");
    expect(fixKey(f("portMissing", "error", { os: "freebsd" }))).toBe("doctor.f.portMissing.fix_linux");
    expect(fixKey(f("wrongBaud", "warn"))).toBe("doctor.f.wrongBaud.fix");
    expect(actionFor("signedWrongKey")).toBe("signing");
    expect(actionFor("usedByMavcraft")).toBe("pauseAndTest");
    expect(actionFor("vehicleFound")).toBeNull();
  });

  it("names vehicles and writes a plain report", () => {
    expect(vehicleName(2, 3)).toBe("ArduPilot quadcopter");
    expect(vehicleName(1, 12)).toBe("PX4 plane");
    expect(vehicleName(99, 8)).toBe("type 99");
    expect(vehicleName(22, 3)).toBe("ArduPilot VTOL");
    expect(vehicleName(2, 0)).toBe("quadcopter");
    const text = reportText(
      report({
        attempts: [{ baud: 57600, ms: 1300, protocol: "mavlink", bytes: 900, frames: 30, poked: false }],
        findings: [f("vehicleFound", "ok")],
        connect: "serial:COM5:57600",
      }),
      (x) => x.code,
    );
    expect(text).toContain("Serial COM5 @ 57600");
    expect(text).toContain("57600: mavlink, 900 bytes, 30 frames");
    expect(text).toContain("Connect: serial:COM5:57600");
  });
});

describe("vehicle kinds in the user's language", () => {
  it("names every kind in German, not English", async () => {
    await i18n.changeLanguage("de");
    try {
      expect(vehicleName(2, 3)).toBe("ArduPilot Quadrocopter");
      expect(vehicleName(10, 3)).toBe("ArduPilot Rover");
      expect(vehicleName(99, 8)).toBe("Typ 99");
      expect(vehicleName(41, 0)).toBe("GPS");
    } finally {
      await i18n.changeLanguage("en");
    }
  });
});
