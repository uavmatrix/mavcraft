// Serial ports on iNav and Betaflight boards (Setup › Ports over MSP).
// iNav keeps a function bit mask and baud indexes per port (io/serial.h);
// Betaflight 2026.12 names the port in one setting per feature
// (serial_feature_map.c). The core checks iNav's rules again before writing.
import type { MspBfSetting, MspInavPort } from "./core";

/** iNav baudRates[] (io/serial.c); index 0 is auto. */
export const INAV_BAUDS = [0, 1200, 2400, 4800, 9600, 19200, 38400, 57600, 115200, 230400, 250000, 460800, 921600, 1000000, 1500000, 2000000, 2470000];

export type InavBaud = "msp_baud" | "gps_baud" | "telemetry_baud" | "peripheral_baud";

/** iNav port functions (serialPortFunction_e) offered, and the baud each runs at. */
export interface InavFunction {
  bit: number;
  key: string;
  group: "data" | "rx" | "telemetry" | "sensor" | "peripheral";
  baud: InavBaud | null;
}

export const INAV_FUNCTIONS: InavFunction[] = [
  { bit: 1 << 0, key: "msp", group: "data", baud: "msp_baud" },
  { bit: 1 << 6, key: "rx", group: "rx", baud: null },
  { bit: 1 << 8, key: "mavlink", group: "telemetry", baud: "telemetry_baud" },
  { bit: 1 << 4, key: "ltm", group: "telemetry", baud: "telemetry_baud" },
  { bit: 1 << 5, key: "smartport", group: "telemetry", baud: "telemetry_baud" },
  { bit: 1 << 9, key: "ibus", group: "telemetry", baud: "telemetry_baud" },
  { bit: 1 << 3, key: "hott", group: "telemetry", baud: "telemetry_baud" },
  { bit: 1 << 23, key: "smartportMaster", group: "telemetry", baud: "telemetry_baud" },
  { bit: 1 << 1, key: "gps", group: "sensor", baud: "gps_baud" },
  { bit: 1 << 16, key: "rangefinder", group: "sensor", baud: "peripheral_baud" },
  { bit: 1 << 14, key: "opticalFlow", group: "sensor", baud: "peripheral_baud" },
  { bit: 1 << 18, key: "escSerial", group: "sensor", baud: "peripheral_baud" },
  { bit: 1 << 7, key: "blackbox", group: "peripheral", baud: "peripheral_baud" },
  { bit: 1 << 11, key: "smartAudio", group: "peripheral", baud: "peripheral_baud" },
  { bit: 1 << 12, key: "tramp", group: "peripheral", baud: "peripheral_baud" },
  { bit: 1 << 17, key: "ffpv", group: "peripheral", baud: "peripheral_baud" },
  { bit: 1 << 25, key: "mspOsd", group: "peripheral", baud: "peripheral_baud" },
  { bit: 1 << 21, key: "djiOsd", group: "peripheral", baud: "peripheral_baud" },
  { bit: 1 << 20, key: "frskyOsd", group: "peripheral", baud: "peripheral_baud" },
  { bit: 1 << 10, key: "runcam", group: "peripheral", baud: "peripheral_baud" },
  { bit: 1 << 22, key: "servoSerial", group: "peripheral", baud: "peripheral_baud" },
  { bit: 1 << 26, key: "gimbal", group: "peripheral", baud: "peripheral_baud" },
  { bit: 1 << 27, key: "headtracker", group: "peripheral", baud: "peripheral_baud" },
  { bit: 1 << 19, key: "sim", group: "peripheral", baud: "peripheral_baud" },
  { bit: 1 << 15, key: "log", group: "peripheral", baud: "peripheral_baud" },
];

const MSP = 1 << 0;
const RX = 1 << 6;
const TELEMETRY = (1 << 3) | (1 << 5) | (1 << 4) | (1 << 8) | (1 << 9);
const SHARABLE_WITH_MSP = (1 << 7) | TELEMETRY | (1 << 15);
const SHARABLE_WITH_RX = (1 << 4) | (1 << 9);

/** The name iNav Configurator gives a port. */
export function inavPortName(id: number): string {
  if (id <= 7) return `UART${id + 1}`;
  if (id === 20) return "USB VCP";
  if (id === 30 || id === 31) return `SOFTSERIAL${id - 29}`;
  return `#${id}`;
}

function bits(n: number): number {
  let c = 0;
  for (let v = n >>> 0; v; v &= v - 1) c++;
  return c;
}

export type InavProblem = { kind: "noMsp" } | { kind: "tooManyMsp" } | { kind: "share"; port: number };

/** iNav's rules (io/serial.c isSerialConfigValid); iNav resets every port to its defaults when they fail. */
export function inavProblem(ports: MspInavPort[]): InavProblem | null {
  const msp = ports.filter((p) => p.functions & MSP).length;
  if (msp === 0) return { kind: "noMsp" };
  if (msp > 3) return { kind: "tooManyMsp" };
  for (const p of ports) {
    const f = p.functions;
    const n = bits(f);
    if (n <= 1) continue;
    if (n === 2 && f & MSP && f & SHARABLE_WITH_MSP) continue;
    if (n === 2 && f & RX && f & SHARABLE_WITH_RX) continue;
    return { kind: "share", port: p.id };
  }
  return null;
}

/** The baud fields a port's functions use, once each, in iNav's order. */
export function inavBaudsUsed(functions: number): InavBaud[] {
  const order: InavBaud[] = ["msp_baud", "gps_baud", "telemetry_baud", "peripheral_baud"];
  return order.filter((b) => INAV_FUNCTIONS.some((f) => f.baud === b && functions & f.bit));
}

/** One Betaflight feature that claims a port: its port setting, and optional protocol and baud settings. */
export interface BfFeature {
  key: string;
  uart: string;
  selector?: string;
  baud?: string;
}

/** The claims Betaflight lists (serial_feature_map.c serialGetPortClaims). */
export const BF_FEATURES: BfFeature[] = [
  { key: "msp1", uart: "msp_1_uart", baud: "msp_1_baud" },
  { key: "msp2", uart: "msp_2_uart", baud: "msp_2_baud" },
  { key: "msp3", uart: "msp_3_uart", baud: "msp_3_baud" },
  { key: "rx", uart: "rx_uart" },
  { key: "gps", uart: "gps_uart", baud: "gps_baud" },
  { key: "telemetry1", uart: "telemetry_1_uart", selector: "telemetry_1_protocol", baud: "telemetry_1_baud" },
  { key: "telemetry2", uart: "telemetry_2_uart", selector: "telemetry_2_protocol", baud: "telemetry_2_baud" },
  { key: "telemetry3", uart: "telemetry_3_uart", selector: "telemetry_3_protocol", baud: "telemetry_3_baud" },
  { key: "blackbox", uart: "blackbox_uart", baud: "blackbox_baud" },
  { key: "escSensor", uart: "esc_sensor_uart" },
  { key: "vtx", uart: "vtx_uart", selector: "vtx_type" },
  { key: "osd", uart: "osd_uart", selector: "osd_displayport_device" },
  { key: "osdText", uart: "osd_custom_text_uart", baud: "osd_custom_text_baud" },
  { key: "rangefinder", uart: "rangefinder_uart", selector: "rangefinder_hardware" },
  { key: "opticalFlow", uart: "opticalflow_uart", selector: "opticalflow_hardware" },
  { key: "runcam", uart: "rcdevice_uart" },
  { key: "gimbal", uart: "gimbal_uart" },
];

/** Every setting name the Betaflight page reads. */
export function bfSettingNames(): string[] {
  return BF_FEATURES.flatMap((f) => [f.uart, f.selector, f.baud].filter((n): n is string => !!n));
}

/** Ports claimed by more than one feature: port name to feature keys. */
export function bfSharedPorts(values: Record<string, string | null>): Map<string, string[]> {
  const byPort = new Map<string, string[]>();
  for (const f of BF_FEATURES) {
    const p = values[f.uart];
    if (!p || p === "NONE") continue;
    byPort.set(p, [...(byPort.get(p) ?? []), f.key]);
  }
  return new Map([...byPort].filter(([, keys]) => keys.length > 1));
}

/** Settings by name, for lookups. */
export function bfByName(list: MspBfSetting[]): Record<string, MspBfSetting> {
  return Object.fromEntries(list.map((s) => [s.name, s]));
}
