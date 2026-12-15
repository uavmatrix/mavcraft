// OSD layouts on INAV boards (Setup › OSD over MSP). A position packs
// `00vb yyyy yyxx xxxx` (io/osd.h): x and y in cells, blink, visible.
import type { Grid } from "./osd";

export const VISIBLE = 0x2000;
const BLINK = 0x1000;

export const posX = (p: number) => p & 0x3f;
export const posY = (p: number) => (p >> 6) & 0x3f;
export const isVisible = (p: number) => (p & VISIBLE) !== 0;

/** A position moved and/or shown, blink kept (as the core's `place`). */
export function place(old: number, x: number, y: number, visible: boolean): number {
  return (old & BLINK) | (x & 0x3f) | ((y & 0x3f) << 6) | (visible ? VISIBLE : 0);
}

/**
 * The character grid per osd_video_system (INAV 9.1 displayport_msp_osd.c;
 * an analog MAX7456 is 30 columns, 16 rows PAL, 13 NTSC). AUTO draws PAL
 * over MSP DisplayPort and detects the camera on a MAX7456.
 */
export function osdGrid(video: string | null | undefined): Grid {
  switch (video) {
    case "NTSC":
      return { cols: 30, rows: 13 };
    case "HDZERO":
      return { cols: 50, rows: 18 };
    case "DJIWTF":
      return { cols: 60, rows: 22 };
    case "AVATAR":
    case "BFHDCOMPAT":
    case "DJI_NATIVE":
      return { cols: 53, rows: 20 };
    default:
      return { cols: 30, rows: 16 };
  }
}

/** Settings the page reads (CLI names). */
export const OSD_SETTINGS = ["osd_video_system", "osd_units"];

/** An item's English name from its enum name: ALTITUDE_MSL → "Altitude MSL". */
export function humanize(name: string): string {
  const keep = new Set(["GPS", "RSSI", "MSL", "VTX", "PIDS", "RTH", "HDOP", "RC", "ESC", "RPM", "IMU", "LQ", "SNR", "DBM", "TPA", "FW", "MC", "XY", "XYZ", "WP", "ADSB", "RX", "TX", "MAH", "WH", "KM", "3D", "GVAR", "DB", "PID"]);
  const words = name.split("_").map((w) => (keep.has(w) ? w : w.toLowerCase()));
  const s = words.join(" ");
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/** A short tag drawn at the item's place: the preview doesn't know each item's real width. */
export function tag(name: string): string {
  const w = name.split("_").filter(Boolean);
  if (w.length === 1) return w[0].slice(0, 5);
  return w
    .slice(0, 3)
    .map((x) => x.slice(0, 3))
    .join("");
}
