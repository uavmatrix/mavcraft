// Flight controllers plugged into this computer's USB, for the Start screen.
// The ports are only listed, never opened: looking can't disturb a board.
import { useEffect, useState } from "react";
import { core, inTauri, type SerialPortInfo } from "./core";
import { linkTransport } from "./linkLabel";
import { isMobile } from "./platform";

const LOOK_MS = 2000;

export interface UsbBoard {
  /** "COM5", "/dev/ttyACM0". */
  port: string;
  /** What the board calls itself ("Pixhawk1-1M"), or "" when the system only knows it as a USB serial port. */
  board: string;
}

/** The serial port of a link (MAVLink or MSP), or null for any other. */
export const serialPortOf = (link: string): string | null => /^serial:(.+):\d+$/.exec(linkTransport(link))?.[1] ?? null;

export function usbBoards(ports: SerialPortInfo[]): UsbBoard[] {
  return ports
    .filter((p) => p.autopilot)
    .map((p) => {
      // "ArduPilot · MAVLink": the part after the dot tells two ports of one board apart.
      const board = p.description.split(" · ")[0].trim();
      return { port: p.name, board: /^USB (Serial|[0-9a-f]{4}:)/i.test(board) ? "" : board };
    });
}

/**
 * The link to open for a board on `port`: the one used there last (its speed,
 * MAVLink or MSP), else MAVLink. `links`: most recent first. USB ignores the speed.
 */
export const boardLink = (port: string, links: string[]): string => links.find((u) => serialPortOf(u) === port) ?? `serial:${port}:115200`;

/** The boards plugged in now, looked up every two seconds while the window is in view. */
export function useUsbBoards(): UsbBoard[] {
  const [boards, setBoards] = useState<UsbBoard[]>([]);
  useEffect(() => {
    if (!inTauri || isMobile) return;
    let on = true;
    let busy = false;
    const look = async () => {
      if (busy || document.hidden) return;
      busy = true;
      const now = await core.serialPorts().then(usbBoards, () => null);
      busy = false;
      if (on && now) setBoards((old) => (JSON.stringify(old) === JSON.stringify(now) ? old : now));
    };
    void look();
    const id = setInterval(() => void look(), LOOK_MS);
    document.addEventListener("visibilitychange", look);
    return () => {
      on = false;
      clearInterval(id);
      document.removeEventListener("visibilitychange", look);
    };
  }, []);
  return boards;
}
