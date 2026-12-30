// ArduPilot serial ports (SERIALn_PROTOCOL, _BAUD, _OPTIONS): the rows of the
// Setup > Serial ports page, board connector names, and the checks that keep
// the operator from cutting off the link MavCraft is talking through. The core
// finds that link's port (crates/mavcraft-core/src/serial_ports.rs).
//
// Protocol, baud and option names come from ArduPilot's parameter docs when
// loaded; the lists here are the fallback (ArduPilot 4.6/4.7 values).
import boardData from "./boardSerialPorts.json";

type Params = Record<string, { value: number } | undefined>;

/** How the core found the port carrying this link. */
export type Found = "probe" | "usb" | "unknown";

/** What the core reports (serial_ports::GcsPorts). */
export interface GcsPorts {
  ports: number[];
  found: Found;
  /** The serial port of each MAVLink channel, as the vehicle booted. */
  channels: number[];
  board_id: number | null;
  board_name: string | null;
}

export const MAX_PORTS = 10;

/** MAVLink1, MAVLink2 and MAVLink high latency carry MAVLink. */
export const isMavlink = (p: number | undefined) => p === 1 || p === 2 || p === 43;

/** SERIALn_PROTOCOL values (fallback for the parameter docs). */
export const PROTOCOLS: [number, string][] = [
  [-1, "None"],
  [1, "MAVLink1"],
  [2, "MAVLink2"],
  [3, "Frsky D"],
  [4, "Frsky SPort"],
  [5, "GPS"],
  [7, "Alexmos Gimbal Serial"],
  [8, "Gimbal"],
  [9, "Rangefinder"],
  [10, "FrSky SPort Passthrough (OpenTX)"],
  [11, "Lidar360"],
  [13, "Beacon"],
  [14, "Volz servo out"],
  [15, "SBus servo out"],
  [16, "ESC Telemetry"],
  [17, "Devo Telemetry"],
  [18, "OpticalFlow"],
  [19, "RobotisServo"],
  [20, "NMEA Output"],
  [21, "WindVane"],
  [22, "SLCAN"],
  [23, "RCIN"],
  [24, "EFI Serial"],
  [25, "LTM"],
  [26, "RunCam"],
  [27, "HottTelem"],
  [28, "Scripting"],
  [29, "Crossfire VTX"],
  [30, "Generator"],
  [31, "Winch"],
  [32, "MSP"],
  [33, "DJI FPV"],
  [34, "AirSpeed"],
  [35, "ADSB"],
  [36, "AHRS"],
  [37, "SmartAudio"],
  [38, "FETtecOneWire"],
  [39, "Torqeedo"],
  [40, "AIS"],
  [41, "CoDevESC"],
  [42, "DisplayPort"],
  [43, "MAVLink High Latency"],
  [44, "IRC Tramp"],
  [45, "DDS XRCE"],
  [46, "IMUDATA"],
  [48, "PPP"],
  [49, "i-BUS Telemetry"],
  [50, "IOMCU"],
];

/** ArduPilot's baud codes: the value is the rate in kbaud, rounded (57 = 57600). */
export const BAUDS: [number, number][] = [
  [1, 1200],
  [2, 2400],
  [4, 4800],
  [9, 9600],
  [19, 19200],
  [38, 38400],
  [57, 57600],
  [111, 111100],
  [115, 115200],
  [230, 230400],
  [256, 256000],
  [460, 460800],
  [500, 500000],
  [921, 921600],
  [1500, 1500000],
  [2000, 2000000],
];

/** The rate a baud code means: listed codes, else ArduPilot's rule (≤ 2000 is kbaud). */
export function baudRate(code: number): number {
  const known = BAUDS.find(([c]) => c === code);
  if (known) return known[1];
  return code <= 2000 ? code * 1000 : code;
}

/** "57 600", "1.5 M": short enough for a table cell. */
export function fmtBaud(code: number): string {
  const r = baudRate(code);
  if (r >= 1_000_000) return `${+(r / 1_000_000).toFixed(2)} M`;
  return r.toLocaleString("en-US").replace(/,/g, " ");
}

/** SERIALn_OPTIONS bits (fallback for the parameter docs). */
export const OPTION_BITS: [number, string][] = [
  [0, "InvertRX"],
  [1, "InvertTX"],
  [2, "HalfDuplex"],
  [3, "SwapTXRX"],
  [4, "RX_PullDown"],
  [5, "RX_PullUp"],
  [6, "TX_PullDown"],
  [7, "TX_PullUp"],
  [8, "RX_NoDMA"],
  [9, "TX_NoDMA"],
  [10, "Don't forward mavlink to/from"],
  [11, "DisableFIFO"],
  [12, "Ignore Streamrate"],
];

/** "Don't forward mavlink" and "Ignore Streamrate": ArduPilot 4.7 moved them to MAVn_OPTIONS. */
const MOVED_BITS = [10, 12];

/**
 * The option bits to offer for a port. ArduPilot 4.7 ignores the two it moved
 * and won't arm while one is set ("SERIAL2_OPTIONS bit 10 … must not be set"),
 * so there they are listed only where they are on, to be turned off.
 */
export function offeredBits<B extends { bit: number }>(bits: B[], value: number | undefined, p: Params): B[] {
  if (p.MAV1_OPTIONS === undefined) return bits;
  return bits.filter((b) => !MOVED_BITS.includes(b.bit) || Math.floor((value ?? 0) / 2 ** b.bit) % 2 === 1);
}

/** Names of the bits set in an options value. */
export function setBits(value: number, bits: [number, string][] = OPTION_BITS): string[] {
  return bits.filter(([b]) => Math.floor(value / 2 ** b) % 2 === 1).map(([, n]) => n);
}

/** Protocols whose driver picks the baud itself, so SERIALn_BAUD is unused. */
export const AUTO_BAUD = new Set([5, 23]);

/** The ports the vehicle has (SERIALn_PROTOCOL present), with their values. */
export interface PortRow {
  n: number;
  protocol: number;
  baud: number | undefined;
  options: number | undefined;
}

export function portRows(p: Params): PortRow[] {
  const rows: PortRow[] = [];
  for (let n = 0; n < MAX_PORTS; n++) {
    const protocol = p[`SERIAL${n}_PROTOCOL`]?.value;
    if (protocol === undefined) continue;
    rows.push({ n, protocol, baud: p[`SERIAL${n}_BAUD`]?.value, options: p[`SERIAL${n}_OPTIONS`]?.value });
  }
  return rows;
}

// ---------------------------------------------------------------- board names

/** One port's name on the board: the MCU UART and the connector, if known. */
export interface PortName {
  uart: string;
  connector?: string;
}

type Boards = Record<string, (number | string)[]>;
const BOARDS = (boardData as { boards: Boards }).boards;

/** SITL's ports (SITL_State.h): TCP 5760, 5762, 5763, simulated GPS, more TCP. */
const SITL = ["tcp:0", "tcp:2", "tcp:3", "GPS1", "GPS2", "tcp:5", "tcp:6", "tcp:7", "tcp:8"];

/**
 * The board's names for its ports, by ArduPilot board name (the banner's
 * first word, also its hwdef directory), else by board id. Board id 0 is SITL.
 * null when the board isn't known.
 */
export function boardPorts(name: string | null | undefined, id: number | null | undefined): PortName[] | null {
  let row = name ? BOARDS[name] : undefined;
  if (!row && id) row = byId(id)?.[1];
  if (!row && id === 0) return SITL.map((s) => (s.startsWith("tcp") ? { uart: s } : { uart: "", connector: s }));
  if (!row) return null;
  return row.slice(1).map((v) => {
    const [uart, connector] = String(v).split(" ");
    return connector ? { uart, connector } : { uart };
  });
}

/** The board label of the board (for the page header), or null. */
export function boardLabel(name: string | null | undefined, id: number | null | undefined): string | null {
  if (name) return name;
  if (id === 0) return "SITL";
  if (!id) return null;
  return byId(id)?.[0] ?? null;
}

/**
 * The board with this id, when the id says enough: several targets share an
 * id (fmuv2, fmuv3, CubeBlack are all 9), and then only if they all wire
 * their ports the same way (the shortest name stands for them).
 */
function byId(id: number): [string, (number | string)[]] | null {
  const keys = Object.keys(BOARDS).filter((k) => BOARDS[k][0] === id);
  if (keys.length === 0) return null;
  const same = keys.every((k) => JSON.stringify(BOARDS[k]) === JSON.stringify(BOARDS[keys[0]]));
  if (!same) return null;
  keys.sort((a, b) => a.length - b.length || a.localeCompare(b));
  return [keys[0], BOARDS[keys[0]]];
}

// ---------------------------------------------------------------- link safety

/** How a port relates to this ground station's own link. */
export type LinkRole = "this" | "maybe" | null;

/**
 * `this`: the port carries MavCraft's link (found for sure). `maybe`: the core
 * couldn't tell, and this port speaks MAVLink, so it may.
 */
export function linkRole(n: number, protocol: number, gcs: GcsPorts | null): LinkRole {
  if (!gcs) return null;
  if (gcs.ports.includes(n)) return "this";
  if (gcs.found === "unknown" && isMavlink(protocol)) return "maybe";
  return null;
}

export type Change = { n: number; field: "protocol" | "baud" | "options"; value: number };

/** Warnings a change would cause; the page asks before writing any of them. */
export type Risk = "cutsLink" | "maybeCutsLink" | "lastMavlink";

export function risksOf(c: Change, rows: PortRow[], gcs: GcsPorts | null): Risk[] {
  const row = rows.find((r) => r.n === c.n);
  if (!row) return [];
  const out: Risk[] = [];
  const role = linkRole(c.n, row.protocol, gcs);
  // Options can invert or swap pins, which cuts a serial link just as well.
  const touchesLink = c.field !== "options" || c.value !== row.options;
  if (role === "this" && touchesLink) out.push("cutsLink");
  if (role === "maybe" && touchesLink) out.push("maybeCutsLink");
  if (c.field === "protocol" && isMavlink(row.protocol) && !isMavlink(c.value)) {
    const left = rows.filter((r) => r.n !== c.n && isMavlink(r.protocol));
    if (left.length === 0) out.push("lastMavlink");
  }
  return out;
}

/** Notes about the whole set of ports, shown above the table. */
export type Note = "rcinTwice" | "usbNotMavlink" | "noMavlink";

export function notes(rows: PortRow[]): Note[] {
  const out: Note[] = [];
  if (rows.filter((r) => r.protocol === 23).length > 1) out.push("rcinTwice");
  const usb = rows.find((r) => r.n === 0);
  if (usb && !isMavlink(usb.protocol)) out.push("usbNotMavlink");
  if (rows.length > 0 && !rows.some((r) => isMavlink(r.protocol))) out.push("noMavlink");
  return out;
}

// ---------------------------------------------------------------- pending reboot

/**
 * Serial settings take effect at the next boot. `booted` holds the values the
 * page first saw for this vehicle (it can't know older edits); a port whose
 * values differ needs a reboot.
 */
export function needsReboot(rows: PortRow[], booted: Record<string, number>): number[] {
  return rows
    .filter((r) => {
      const was = (f: string) => booted[`SERIAL${r.n}_${f}`];
      return (
        (was("PROTOCOL") !== undefined && was("PROTOCOL") !== r.protocol) ||
        (r.baud !== undefined && was("BAUD") !== undefined && was("BAUD") !== r.baud) ||
        (r.options !== undefined && was("OPTIONS") !== undefined && was("OPTIONS") !== r.options)
      );
    })
    .map((r) => r.n);
}

/** The values to remember as "booted" for these rows. */
export function snapshot(rows: PortRow[]): Record<string, number> {
  const s: Record<string, number> = {};
  for (const r of rows) {
    s[`SERIAL${r.n}_PROTOCOL`] = r.protocol;
    if (r.baud !== undefined) s[`SERIAL${r.n}_BAUD`] = r.baud;
    if (r.options !== undefined) s[`SERIAL${r.n}_OPTIONS`] = r.options;
  }
  return s;
}
