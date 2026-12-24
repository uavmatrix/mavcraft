import { describe, expect, it } from "vitest";
import { manualUrl, type ManualLink } from "./manualLink";

const typed = (o: Partial<ManualLink>): ManualLink => ({ kind: "tcp", msp: false, host: "192.168.1.20", tcpPort: "5760", udpPort: "14550", serial: "COM5", baud: "57600", ...o });

describe("manualUrl", () => {
  it("leaves out spaces that came along with a pasted address or port", () => {
    expect(manualUrl(typed({ host: "192.168.1.20 " }))).toBe("tcpout:192.168.1.20:5760");
    expect(manualUrl(typed({ host: "\t192.168.1.20", tcpPort: " 5760 " }))).toBe("tcpout:192.168.1.20:5760");
    expect(manualUrl(typed({ host: " 192.168.1.20", msp: true }))).toBe("msp:tcp:192.168.1.20:5760");
    expect(manualUrl(typed({ kind: "udp", udpPort: "14550 " }))).toBe("udpin:0.0.0.0:14550");
  });
  it("opens MSP over serial and TCP, never over UDP", () => {
    expect(manualUrl(typed({ kind: "serial" }))).toBe("serial:COM5:57600");
    expect(manualUrl(typed({ kind: "serial", msp: true }))).toBe("msp:serial:COM5:57600");
    expect(manualUrl(typed({ kind: "udp", msp: true }))).toBe("udpin:0.0.0.0:14550");
  });
});
