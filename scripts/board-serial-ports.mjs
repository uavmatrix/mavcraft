#!/usr/bin/env node
// Writes app/src/lib/boardSerialPorts.json: which UART each SERIALn port is on
// every ArduPilot ChibiOS board, and the connector name (TELEM1, GPS1 …) where
// the board's README names one. Run against an ArduPilot checkout:
//
//   node scripts/board-serial-ports.mjs /path/to/ardupilot
//
// SERIAL_ORDER in hwdef.dat is the source of truth for the UARTs; a README
// label is used only when its UART agrees with hwdef.dat.
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = process.argv[2];
if (!root) {
  console.error("usage: node scripts/board-serial-ports.mjs /path/to/ardupilot");
  process.exit(1);
}
const hw = join(root, "libraries/AP_HAL_ChibiOS/hwdef");
const out = join(dirname(fileURLToPath(import.meta.url)), "../app/src/lib/boardSerialPorts.json");

// Symbolic board ids (AP_HW_CUBEORANGE) to numbers.
const ids = new Map();
for (const line of readFileSync(join(root, "Tools/AP_Bootloader/board_types.txt"), "utf8").split("\n")) {
  const m = line.match(/^\s*(\w+)\s+(\d+)/);
  if (m) ids.set(m[1], Number(m[2]));
}

/** hwdef.dat lines with includes expanded, in order; comments kept apart. */
function lines(file, seen = new Set()) {
  if (seen.has(file) || !existsSync(file)) return [];
  seen.add(file);
  const res = [];
  for (const raw of readFileSync(file, "utf8").split("\n")) {
    const l = raw.replace(/#.*/, "").trim();
    const inc = l.match(/^include\s+(\S+)/);
    if (inc) res.push(...lines(resolve(dirname(file), inc[1]), seen));
    else if (l) res.push({ l });
    else if (raw.trim().startsWith("#")) res.push({ c: raw.trim().slice(1) });
  }
  return res;
}

/** A connector name anywhere in a hwdef comment ("USART2 is telem1", "# GPS1"). */
function connectorIn(comment) {
  let m = comment.match(/telem(?:etry)?\s*(\d)/i);
  if (m) return `TELEM${m[1]}`;
  if (/i2c|mag|sbus|rc ?in|iomcu/i.test(comment)) return null;
  m = comment.match(/\bgps\s*(\d)?\b/i);
  if (m) return `GPS${m[1] ?? "1"}`;
  if (/\bdebug\b|\bconsole\b/i.test(comment) && !/swd|stlink|probe/i.test(comment)) return "DEBUG";
  return null;
}

const uartNo = (u) => {
  if (/^OTG|^USB/i.test(u)) return `usb${u.match(/\d/)?.[0] ?? "1"}`;
  const m = u.match(/U(S)?ART\s*(\d+)/i);
  return m ? `u${m[2]}` : u.toLowerCase();
};

/** A connector name from a README label, or null if the label isn't one. */
function connector(label) {
  const l = label.trim();
  let m = l.match(/^telem(?:etry)?\s*(\d)\b/i);
  if (m) return `TELEM${m[1]}`;
  m = l.match(/^gps\s*(\d)?\b/i);
  if (m) return `GPS${m[1] ?? "1"}`;
  if (/^(debug|cons(ole)?)\b/i.test(l)) return "DEBUG";
  return null;
}

function readmeLabels(dir) {
  const f = join(hw, dir, "README.md");
  const labels = {};
  if (!existsSync(f)) return labels;
  for (const line of readFileSync(f, "utf8").split("\n")) {
    const m = line.match(/SERIAL(\d+)\s*(?:->|=>|=|:)\s*([A-Za-z]+\s*\d*)\s*,?\s*\(([^)]*)\)/);
    if (!m) continue;
    const name = connector(m[3]);
    if (name) labels[Number(m[1])] = { uart: uartNo(m[2]), name };
  }
  return labels;
}

const boards = {};
for (const dir of readdirSync(hw).sort()) {
  const file = join(hw, dir, "hwdef.dat");
  if (!existsSync(file)) continue;
  let order = null;
  let id = null;
  // UART -> connector name from the comment just above its TX pin.
  const commented = {};
  let comment = null;
  let gap = 0;
  for (const { l, c } of lines(file)) {
    if (c !== undefined) {
      comment = c;
      gap = 0;
      continue;
    }
    const tx = l.match(/^P\w+\s+(U(?:S)?ART\d+)_TX\s/);
    if (tx && comment && gap < 4) {
      const name = connectorIn(comment);
      if (name && !commented[uartNo(tx[1])]) commented[uartNo(tx[1])] = name;
    }
    gap++;
    if (/^undef\s+SERIAL_ORDER/.test(l)) order = null;
    const so = l.match(/^SERIAL_ORDER\s+(.+)/);
    if (so) order = so[1].split(/\s+/);
    const bid = l.match(/^APJ_BOARD_ID\s+(\S+)/);
    if (bid) id = /^\d+$/.test(bid[1]) ? Number(bid[1]) : (ids.get(bid[1]) ?? null);
  }
  if (!order || id === null) continue;
  const labels = readmeLabels(dir);
  // "USART2 TELEM1": the UART, then the connector name when the README agrees.
  boards[dir] = [
    id,
    ...order.map((u, n) => {
      const uart = u === "EMPTY" ? "" : u.replace(/^OTG(\d)$/, "USB$1").replace(/^USB1$/, "USB");
      const lab = labels[n];
      const name = lab && lab.uart === uartNo(u) ? lab.name : commented[uartNo(u)];
      return name ? `${uart} ${name}` : uart;
    }),
  ];
}
writeFileSync(out, JSON.stringify({ source: "ArduPilot hwdef.dat and README.md", boards }) + "\n");
console.log(`${Object.keys(boards).length} boards -> ${out}`);
