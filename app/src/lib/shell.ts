// MAVLink shell (PX4 NSH) and serial passthrough (ArduPilot ports): a small
// terminal model, command history and suggestions, and the store and bridge
// for Tools > Shell. The protocol lives in the core (mavcraft_core::shell).
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { create } from "zustand";
import { inTauri } from "./core";

// ------------------------------------------------------------------ devices

export type Device =
  | { kind: "shell" }
  | { kind: "telem1" }
  | { kind: "telem2" }
  | { kind: "gps1" }
  | { kind: "gps2" }
  | { kind: "serial"; n: number };

export function deviceKey(d: Device): string {
  return d.kind === "serial" ? `serial${d.n}` : d.kind;
}

/** "GPS1", "SERIAL4", "NSH". */
export function deviceLabel(d: Device): string {
  return d.kind === "shell" ? "NSH" : deviceKey(d).toUpperCase();
}

export const isPort = (d: Device) => d.kind !== "shell";

/** A device the vehicle offers, and why it can't be opened, if it can't. */
export interface DeviceInfo {
  device: Device;
  /** `SERIALn_PROTOCOL` of the port behind it, when known. */
  protocol: number | null;
  /** "mavlink": the port carries MAVLink. "params": its protocol isn't known yet. */
  blocked: "mavlink" | "params" | null;
}

/** Rates offered for a passthrough; 0 keeps the port's own. */
export const BAUDS = [0, 9600, 19200, 38400, 57600, 115200, 230400, 460800, 921600] as const;

/** What Enter sends after a line: NSH wants `\n`, devices behind a port usually `\r\n`. */
export const lineEnd = (d: Device) => (isPort(d) ? "\r\n" : "\n");

// ------------------------------------------------------------------ screen

/** Colours a line can use (ANSI 30-37 / 90-97 map onto the theme). */
export const COLOURS = ["", "bad", "ok", "warn", "route", "primary", "muted", "dim"] as const;
const ANSI: Record<number, number> = { 30: 7, 31: 1, 32: 2, 33: 3, 34: 5, 35: 4, 36: 5, 37: 0, 90: 7, 91: 1, 92: 2, 93: 3, 94: 5, 95: 4, 96: 5, 97: 0 };
const BOLD = 16;

export interface Line {
  id: number;
  /** Bumped on every change, so a line re-renders only when it changed. */
  rev: number;
  chars: string[];
  /** Per character: colour index (low 4 bits) and BOLD. */
  style: number[];
}

/** A run of same-styled text in a line. */
export interface Run {
  text: string;
  colour: (typeof COLOURS)[number];
  bold: boolean;
}

export function runs(l: Line): Run[] {
  const out: Run[] = [];
  let i = 0;
  while (i < l.chars.length) {
    const s = l.style[i];
    let j = i + 1;
    while (j < l.chars.length && l.style[j] === s) j++;
    out.push({ text: l.chars.slice(i, j).join(""), colour: COLOURS[s & 15] ?? "", bold: (s & BOLD) !== 0 });
    i = j;
  }
  return out;
}

export const lineText = (l: Line) => l.chars.join("").trimEnd();

/**
 * Enough of a terminal for NSH and NMEA: text, CR/LF/BS/TAB, SGR colours,
 * cursor home and moves, clear screen and line. `top` redraws in place: a
 * clear starts a fresh page below the scrollback instead of wiping it.
 */
export class Screen {
  lines: Line[] = [];
  private row = 0;
  private col = 0;
  private base = 0;
  private style = 0;
  private esc: string | null = null;
  private seq = 0;
  private decoder = new TextDecoder();
  constructor(public max = 3000) {
    this.clear();
  }

  clear() {
    this.lines = [this.newLine()];
    this.row = this.col = this.base = 0;
  }

  private newLine(): Line {
    return { id: ++this.seq, rev: 0, chars: [], style: [] };
  }

  private line(): Line {
    while (this.row >= this.lines.length) this.lines.push(this.newLine());
    return this.lines[this.row];
  }

  private touch(l: Line) {
    l.rev++;
  }

  write(bytes: Uint8Array | number[]) {
    this.text(this.decoder.decode(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes), { stream: true }));
  }

  text(s: string) {
    for (const ch of s) {
      if (this.esc !== null) {
        this.escape(ch);
        continue;
      }
      switch (ch) {
        case "\x1b":
          this.esc = "";
          break;
        case "\n":
          this.row++;
          this.col = 0;
          this.line();
          break;
        case "\r":
          this.col = 0;
          break;
        case "\b":
          this.col = Math.max(0, this.col - 1);
          break;
        case "\t":
          this.col += 8 - (this.col % 8);
          break;
        default:
          if (ch >= " " && ch !== "\x7f") this.put(ch);
      }
    }
    this.trim();
  }

  private put(s: string) {
    const l = this.line();
    for (const ch of s) {
      while (l.chars.length < this.col) {
        l.chars.push(" ");
        l.style.push(0);
      }
      l.chars[this.col] = ch;
      l.style[this.col] = this.style;
      this.col++;
    }
    this.touch(l);
  }

  private escape(ch: string) {
    const e = (this.esc as string) + ch;
    if (e === "[" || (e.startsWith("[") && /^[\d;?]$/.test(ch))) {
      this.esc = e;
      return;
    }
    this.esc = null;
    if (!e.startsWith("[")) return; // ESC x: ignored
    const final = ch;
    const nums = e.slice(1, -1).replace("?", "").split(";").map((n) => (n === "" ? NaN : Number(n)));
    const n0 = (d: number) => (Number.isNaN(nums[0]) ? d : nums[0]);
    switch (final) {
      case "m":
        for (const n of nums.length ? nums : [0]) {
          const v = Number.isNaN(n) ? 0 : n;
          if (v === 0) this.style = 0;
          else if (v === 1) this.style |= BOLD;
          else if (v === 22) this.style &= ~BOLD;
          else if (v === 39) this.style &= BOLD;
          else if (v in ANSI) this.style = (this.style & BOLD) | ANSI[v];
        }
        break;
      case "H":
      case "f": {
        const r = n0(1);
        const c = Number.isNaN(nums[1]) || nums[1] === undefined ? 1 : nums[1];
        this.row = this.base + Math.max(0, r - 1);
        this.col = Math.max(0, c - 1);
        this.line();
        break;
      }
      case "J": {
        const mode = n0(0);
        if (mode >= 2) {
          // New page below what is there, so the scrollback survives `top`.
          const used = this.lines.length - 1;
          const last = this.lines[used];
          this.base = last.chars.length ? used + 1 : used;
          this.row = this.base;
          this.col = 0;
          this.line();
        } else if (mode === 0) {
          this.eraseLine();
          this.lines.length = this.row + 1;
        }
        break;
      }
      case "K":
        if (n0(0) === 0) this.eraseLine();
        else if (n0(0) === 2) {
          const l = this.line();
          l.chars = [];
          l.style = [];
          this.touch(l);
        }
        break;
      case "A":
        this.row = Math.max(this.base, this.row - n0(1));
        break;
      case "B":
        this.row += n0(1);
        this.line();
        break;
      case "C":
        this.col += n0(1);
        break;
      case "D":
        this.col = Math.max(0, this.col - n0(1));
        break;
    }
  }

  private eraseLine() {
    const l = this.line();
    if (l.chars.length > this.col) {
      l.chars.length = this.col;
      l.style.length = this.col;
      this.touch(l);
    }
  }

  private trim() {
    const over = this.lines.length - this.max;
    if (over <= 0) return;
    const drop = over + Math.floor(this.max / 10);
    this.lines.splice(0, drop);
    this.row = Math.max(0, this.row - drop);
    this.base = Math.max(0, this.base - drop);
  }

  /** Everything, as plain text (Copy all). */
  plain(): string {
    return this.lines.map(lineText).join("\n").replace(/\n+$/, "\n");
  }
}

// ------------------------------------------------------------------ history

const HISTORY_KEY = "mavcraft.shell.history";
export const HISTORY_MAX = 200;

/** Add a line to the history: newest last, no repeats, capped. */
export function pushHistory(h: string[], line: string): string[] {
  const l = line.trim();
  if (!l) return h;
  return [...h.filter((x) => x !== l), l].slice(-HISTORY_MAX);
}

function loadHistory(): string[] {
  try {
    const v = JSON.parse(globalThis.localStorage?.getItem(HISTORY_KEY) ?? "[]");
    return Array.isArray(v) ? v.filter((x) => typeof x === "string").slice(-HISTORY_MAX) : [];
  } catch {
    return [];
  }
}

function saveHistory(h: string[]) {
  try {
    globalThis.localStorage?.setItem(HISTORY_KEY, JSON.stringify(h));
  } catch {
    /* storage unavailable */
  }
}

// ------------------------------------------------------------------ suggestions

/** PX4 commands offered as you type; the description is `tools.shell.cmd.<name>`. */
export const PX4_COMMANDS = [
  "commander",
  "dmesg",
  "ekf2",
  "free",
  "gps",
  "help",
  "listener",
  "logger",
  "ls",
  "mavlink",
  "param",
  "perf",
  "reboot",
  "sensors",
  "top",
  "uorb",
  "ver",
  "work_queue",
] as const;

/** One-click checks under the command field (PX4). */
export const PX4_QUICK = ["ver all", "top once", "sensors status", "dmesg", "param show -c", "uorb top -1", "listener vehicle_status -n 1", "logger status"];

export interface Suggestion {
  text: string;
  /** From the history, or a known command (with a description). */
  from: "history" | "command";
}

/**
 * What to offer for `input`: history lines that start with it (newest first),
 * then known commands; nothing for an empty field or an exact match.
 */
export function suggest(input: string, history: string[], commands: readonly string[], max = 6): Suggestion[] {
  const q = input.trimStart();
  if (!q) return [];
  const out: Suggestion[] = [];
  const seen = new Set<string>();
  for (let i = history.length - 1; i >= 0 && out.length < max; i--) {
    const h = history[i];
    if (h.startsWith(q) && h !== q && !seen.has(h)) {
      seen.add(h);
      out.push({ text: h, from: "history" });
    }
  }
  if (!q.includes(" ")) {
    for (const c of commands) {
      if (out.length >= max) break;
      if (c.startsWith(q) && c !== q && !seen.has(c)) {
        seen.add(c);
        out.push({ text: c, from: "command" });
      }
    }
  }
  return out;
}

// ------------------------------------------------------------------ store

export type ShellStatus = "closed" | "opening" | "open";

export interface ShellStore {
  devices: DeviceInfo[];
  device: Device | null;
  baud: number;
  status: ShellStatus;
  session: number | null;
  /** Why the last session ended ("armed", "vehicle", "link"), or an open error. */
  ended: string | null;
  /** Bumped when the screen changes. */
  rev: number;
  history: string[];
  rx: number;
  tx: number;
  set: (p: Partial<ShellStore>) => void;
}

export const screen = new Screen();

export const useShell = create<ShellStore>((set) => ({
  devices: [],
  device: null,
  baud: 0,
  status: "closed",
  session: null,
  ended: null,
  rev: 0,
  history: loadHistory(),
  rx: 0,
  tx: 0,
  set: (p) => set(p),
}));

type ShellEvent = { session: number } & ({ type: "data"; data: number[] } | { type: "closed"; reason: string });

let bridge: Promise<void> | null = null;

function startBridge() {
  if (!inTauri) return Promise.resolve();
  bridge ??= listen<ShellEvent>("shell", ({ payload: e }) => {
    const s = useShell.getState();
    if (e.session !== s.session) return;
    if (e.type === "data") {
      screen.write(e.data);
      s.set({ rev: s.rev + 1, rx: s.rx + e.data.length });
    } else {
      s.set({ status: "closed", session: null, ended: e.reason === "closed" ? null : e.reason });
    }
  }).then(() => undefined);
  return bridge;
}

const bump = () => {
  const s = useShell.getState();
  s.set({ rev: s.rev + 1 });
};

export const shell = {
  devices: () => invoke<DeviceInfo[]>("shell_devices"),

  async open(device: Device, baud = 0) {
    await startBridge();
    const s = useShell.getState();
    s.set({ device, baud, status: "opening", ended: null });
    try {
      const id = await invoke<number>("shell_open", { device, baud });
      useShell.getState().set({ session: id, status: "open" });
    } catch (e) {
      useShell.getState().set({ status: "closed", session: null });
      throw e;
    }
  },

  async close() {
    useShell.getState().set({ status: "closed", session: null });
    if (inTauri) await invoke("shell_close");
  },

  async send(text: string) {
    const bytes = Array.from(new TextEncoder().encode(text));
    const s = useShell.getState();
    s.set({ tx: s.tx + bytes.length });
    await invoke("shell_write", { data: bytes });
  },

  /** Send a line and remember it. */
  async run(line: string) {
    const s = useShell.getState();
    if (!s.device) return;
    const history = pushHistory(s.history, line);
    saveHistory(history);
    s.set({ history });
    await shell.send(line + lineEnd(s.device));
  },

  /** Ctrl+C. */
  interrupt: () => shell.send("\x03"),

  clear() {
    screen.clear();
    bump();
  },
};

/** The TCP port onto a passthrough (u-center and the like), from the core. */
export interface BridgeStatus {
  running: boolean;
  listen: string;
  device: Device | null;
  client: string | null;
  to_device: number;
  from_device: number;
  last_end: string | null;
}

export const shellTcp = {
  start: (device: Device, baud: number, port: number) => invoke<BridgeStatus>("shell_tcp_start", { device, baud, port }),
  stop: () => invoke<void>("shell_tcp_stop"),
  status: () => invoke<BridgeStatus>("shell_tcp_status"),
};
