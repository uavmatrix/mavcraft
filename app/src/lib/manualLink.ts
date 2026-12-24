import { MSP_PREFIX } from "./linkLabel";

export type LinkKind = "udp" | "tcp" | "serial";

/** What is filled in under Manual connection. `msp`: an INAV or Betaflight board. */
export interface ManualLink {
  kind: LinkKind;
  msp: boolean;
  host: string;
  tcpPort: string;
  udpPort: string;
  serial: string;
  baud: string;
}

/** The link to open for what was typed. A pasted address often brings a space along, which no host name can have. */
export function manualUrl({ kind, msp, host, tcpPort, udpPort, serial, baud }: ManualLink): string {
  // MSP runs over serial or TCP only (INAV and Betaflight have no MSP over UDP).
  if (kind === "udp") return `udpin:0.0.0.0:${udpPort.trim()}`;
  if (kind === "tcp") return `${msp ? `${MSP_PREFIX}tcp` : "tcpout"}:${host.trim()}:${tcpPort.trim()}`;
  return `${msp ? MSP_PREFIX : ""}serial:${serial}:${baud}`;
}
