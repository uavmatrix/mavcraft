// ArduPilot on-screen display (AP_OSD) layout: which items each screen shows
// and where, read from and written to the OSDn_* parameters.
//
// Screens 1–4 hold display items (OSDn_<ITEM>_EN/_X/_Y). Screens 5 and 6 are
// parameter screens with nine slots (OSDn_PARAMm_EN/_X/_Y). Items are found
// from the parameters the vehicle reports, so items a newer firmware adds show
// up without a code change; the catalogue below only adds a group and a
// sample for the preview.
type Params = Record<string, { value: number } | undefined>;

export const SCREENS = [1, 2, 3, 4] as const;
export const PARAM_SCREENS = [5, 6] as const;
export type ScreenNo = 1 | 2 | 3 | 4 | 5 | 6;
export const isParamScreen = (n: ScreenNo) => n >= 5;

/** OSD_TYPE values. */
export const OSD_TYPES: [number, string][] = [
  [0, "None"],
  [1, "MAX7456"],
  [2, "SITL"],
  [3, "MSP"],
  [4, "TXONLY"],
  [5, "MSP DisplayPort"],
];
export const MSP_DISPLAYPORT = 5;
export const MAX7456 = 1;

export type OsdGroup = "flight" | "power" | "nav" | "link" | "other";

interface CatalogEntry {
  group: OsdGroup;
  /** What the item looks like on screen, roughly, for the preview. */
  sample: string;
}

/**
 * Known display items. Each sample has as many characters as AP_OSD_Screen's
 * draw function writes (one cell per character, symbols as one character), so
 * the preview shows how much room an item takes and overlaps are real.
 */
export const OSD_CATALOG: Record<string, CatalogEntry> = {
  ALTITUDE: { group: "flight", sample: " 124m" },
  FLTMODE: { group: "flight", sample: "LOIT " },
  MESSAGE: { group: "flight", sample: "PreArm: Throttle below FS" },
  GSPEED: { group: "flight", sample: "⇒↗ 42㎞" },
  HORIZON: { group: "flight", sample: "" },
  THROTTLE: { group: "flight", sample: " 46%" },
  WIND: { group: "flight", sample: "≋↖  3㎞" },
  ASPEED: { group: "flight", sample: "Ⓐ  45㎞" },
  ASPD1: { group: "flight", sample: "Ⓐ  45㎞" },
  ASPD2: { group: "flight", sample: "Ⓐ  44㎞" },
  VSPEED: { group: "flight", sample: "↑1.2㎧" },
  ROLL: { group: "flight", sample: "↻ -4°" },
  PITCH: { group: "flight", sample: "⤒  2°" },
  FLTIME: { group: "flight", sample: "⏱  4:12" },
  CLIMBEFF: { group: "flight", sample: "↗ε2.1m" },
  SIDEBARS: { group: "flight", sample: "" },
  CRSSHAIR: { group: "flight", sample: "" },
  ARMING: { group: "flight", sample: "⏻" },
  STATS: { group: "flight", sample: "MAX" },
  TER_HGT: { group: "flight", sample: "  96m⛰" },
  RNGF: { group: "flight", sample: "⇣ 3.2m" },
  BAT_VOLT: { group: "power", sample: "▮16.2V" },
  CURRENT: { group: "power", sample: "12.4A" },
  CURRENT2: { group: "power", sample: " 3.1A" },
  BATUSED: { group: "power", sample: "1840㎃" },
  BAT2_VLT: { group: "power", sample: "▮12.1V" },
  BAT2USED: { group: "power", sample: " 420㎃" },
  CELLVOLT: { group: "power", sample: "▮4.05V" },
  AVGCELLV: { group: "power", sample: "▮4.05V" },
  RESTVOLT: { group: "power", sample: "▮16.4V" },
  ACRVOLT: { group: "power", sample: "▮4.10V" },
  BATTBAR: { group: "power", sample: "▮▮▮▮▮▯▯" },
  POWER: { group: "power", sample: " 201W" },
  EFF: { group: "power", sample: "ε 18㎃" },
  ESCTEMP: { group: "power", sample: " 48℃" },
  ESCRPM: { group: "power", sample: "12.4kʀ" },
  ESCAMPS: { group: "power", sample: " 8.2A" },
  BTEMP: { group: "power", sample: " 31℃" },
  ATEMP: { group: "power", sample: " 12℃" },
  TEMP: { group: "power", sample: " 28℃" },
  RPM: { group: "power", sample: "2400ʀ" },
  SATS: { group: "nav", sample: "⌖ 14" },
  HOME: { group: "nav", sample: "⌂↗ 312m" },
  HOMEDIST: { group: "nav", sample: "⌂ 312m" },
  HOMEDIR: { group: "nav", sample: "↗" },
  HEADING: { group: "nav", sample: "274°" },
  COMPASS: { group: "nav", sample: "·|·N·|·E·" },
  GPSLAT: { group: "nav", sample: "↕ -35.3632610" },
  GPSLONG: { group: "nav", sample: "↔ 149.1652300" },
  HDOP: { group: "nav", sample: "ʜᴅ0.70" },
  WAYPOINT: { group: "nav", sample: "W 3↑ 120m" },
  XTRACK: { group: "nav", sample: "⇹   4m" },
  DIST: { group: "nav", sample: "⤳ 1.8㎞" },
  PLUSCODE: { group: "nav", sample: "4RRH46J3+3Q" },
  FENCE: { group: "nav", sample: "⛶" },
  RSSI: { group: "link", sample: "◢87" },
  LINK_Q: { group: "link", sample: "ℒ99" },
  RC_PWR: { group: "link", sample: "250㎽" },
  RSSIDBM: { group: "link", sample: "◢ -64㏈" },
  RC_SNR: { group: "link", sample: "ꜱ  9㏈" },
  RC_ANT: { group: "link", sample: "ᴬ1" },
  RC_LQ: { group: "link", sample: "ℒ99" },
  VTX_PWR: { group: "link", sample: " 400㎽" },
  CALLSIGN: { group: "other", sample: "LA-OXD" },
  CLK: { group: "other", sample: "◷12:04" },
};

/** Parameter screen slots, read from the vehicle as OSD5_PARAM1 … OSD6_PARAM9. */
export const PARAM_SLOTS = 9;

/** Character grid for one screen. */
export interface Grid {
  cols: number;
  rows: number;
}

/** MAX7456 video standards (decided by the camera, not a parameter). */
export const PAL: Grid = { cols: 30, rows: 16 };
export const NTSC: Grid = { cols: 30, rows: 13 };
/** MSP DisplayPort text resolutions by OSDn_TXT_RES. */
export const TXT_RES: Grid[] = [PAL, { cols: 50, rows: 18 }, { cols: 60, rows: 22 }];

/**
 * The grid a screen draws on. MSP DisplayPort follows OSDn_TXT_RES; analog
 * OSDs are 30 columns, 16 rows on PAL and 13 on NTSC (the camera decides).
 */
export function screenGrid(p: Params, n: ScreenNo, ntsc = false): Grid {
  const type = p.OSD_TYPE?.value ?? 0;
  if (type === MSP_DISPLAYPORT && !isParamScreen(n)) {
    const res = p[`OSD${n}_TXT_RES`]?.value ?? 0;
    return TXT_RES[res] ?? PAL;
  }
  return type === MAX7456 && ntsc ? NTSC : PAL;
}

export interface OsdItem {
  /** Item name, e.g. ALTITUDE or PARAM3. */
  key: string;
  /** Parameter prefix, e.g. OSD1_ALTITUDE. */
  prefix: string;
  en: boolean;
  x: number;
  y: number;
  group: OsdGroup;
  sample: string;
}

/** Values the editor shows: what the vehicle has, with pending edits on top. */
export type Draft = Record<string, number>;

const value = (p: Params, d: Draft, name: string) => (name in d ? d[name] : p[name]?.value);

/** Every item a screen has, in catalogue order, then any the catalogue doesn't know. */
export function screenItems(p: Params, n: ScreenNo, draft: Draft = {}): OsdItem[] {
  const pre = `OSD${n}_`;
  const keys: string[] = [];
  for (const name of Object.keys(p)) {
    if (!name.startsWith(pre) || !name.endsWith("_EN")) continue;
    const key = name.slice(pre.length, -3);
    if (p[`${pre}${key}_X`] === undefined || p[`${pre}${key}_Y`] === undefined) continue;
    keys.push(key);
  }
  const order = Object.keys(OSD_CATALOG);
  const rank = (k: string) => {
    if (k.startsWith("PARAM")) return Number(k.slice(5));
    const i = order.indexOf(k);
    return i < 0 ? 1000 : i;
  };
  keys.sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
  return keys.map((key) => {
    const prefix = `${pre}${key}`;
    const cat = OSD_CATALOG[key];
    return {
      key,
      prefix,
      en: (value(p, draft, `${prefix}_EN`) ?? 0) !== 0,
      x: value(p, draft, `${prefix}_X`) ?? 0,
      y: value(p, draft, `${prefix}_Y`) ?? 0,
      group: cat?.group ?? (key.startsWith("PARAM") ? "other" : "other"),
      sample: cat?.sample ?? (key.startsWith("PARAM") ? `${key.replace("PARAM", "P")} 0.150` : key),
    };
  });
}

/** Screens the vehicle has (OSDn_ENABLE present). */
export function availableScreens(p: Params): ScreenNo[] {
  return ([1, 2, 3, 4, 5, 6] as ScreenNo[]).filter((n) => p[`OSD${n}_ENABLE`] !== undefined);
}

/** Cells an item covers in the preview, at least one. */
export function itemWidth(it: Pick<OsdItem, "key" | "sample">): number {
  if (it.key === "HORIZON") return 9;
  if (it.key === "SIDEBARS") return 1;
  if (it.key === "CRSSHAIR") return 3;
  return Math.max(1, [...it.sample].length);
}

/** Items the firmware draws centred on their cell (x-4 … x+4), not from it. */
const CENTRED = new Set(["HORIZON", "COMPASS"]);

/** First column an item draws in, and how many columns. */
export function itemSpan(it: Pick<OsdItem, "key" | "sample" | "x">): { start: number; width: number } {
  const width = itemWidth(it);
  return { start: CENTRED.has(it.key) ? it.x - Math.floor(width / 2) : it.x, width };
}

/**
 * Items AP_OSD draws only for an MSP OSD (OSD_TYPE 3, e.g. DJI goggles); with
 * any other OSD they do nothing, so the editor leaves them out.
 */
export const MSP_ONLY = new Set(["HOMEDIST", "HOMEDIR", "POWER", "CELLVOLT", "BATTBAR", "ARMING", "CRSSHAIR"]);
export const MSP_OSD = 3;

/** The items an OSD of this type draws. */
export const drawnBy = (items: OsdItem[], osdType: number) => (osdType === MSP_OSD ? items : items.filter((i) => !MSP_ONLY.has(i.key)));

/** Keep a position on the grid; the firmware would draw off-screen items nowhere. */
export function clampPos(x: number, y: number, g: Grid): { x: number; y: number } {
  const cx = Math.min(Math.max(0, Math.round(x)), g.cols - 1);
  const cy = Math.min(Math.max(0, Math.round(y)), g.rows - 1);
  return { x: cx, y: cy };
}

/** Move an item: the parameter writes to stage. */
export function moveItem(it: OsdItem, x: number, y: number, g: Grid): Draft {
  const pos = clampPos(x, y, g);
  return { [`${it.prefix}_X`]: pos.x, [`${it.prefix}_Y`]: pos.y };
}

/** Pending writes that change something, in a stable order. */
export function pendingWrites(p: Params, draft: Draft): [string, number][] {
  return Object.entries(draft)
    .filter(([name, v]) => p[name] !== undefined && p[name]!.value !== v)
    .sort(([a], [b]) => a.localeCompare(b));
}

/**
 * Does the vehicle list this screen's items? ArduPilot keeps them back until
 * the screen is on and it has rebooted, all but the few it added later
 * (LINK_Q), so having some items isn't enough. Every item screen has altitude.
 */
export function screenListed(p: Params, n: ScreenNo): boolean {
  return isParamScreen(n) ? screenItems(p, n).length > 0 : p[`OSD${n}_ALTITUDE_EN`] !== undefined;
}

/** The OSD is on, but its screens or the items of a screen that is on were never read. */
export function osdUnread(p: Params): boolean {
  const screens = availableScreens(p);
  return osdState(p) === "on" && (!screens.length || screens.some((n) => p[`OSD${n}_ENABLE`]!.value !== 0 && !screenListed(p, n)));
}

/**
 * Copy one screen's layout to another: every item both screens have gets the
 * same shown state and position.
 */
export function copyLayout(p: Params, from: ScreenNo, to: ScreenNo, draft: Draft = {}): Draft {
  if (from === to || isParamScreen(from) !== isParamScreen(to) || !screenListed(p, from) || !screenListed(p, to)) return {};
  const target = new Set(screenItems(p, to).map((i) => i.key));
  const out: Draft = {};
  for (const it of screenItems(p, from, draft)) {
    if (!target.has(it.key)) continue;
    out[`OSD${to}_${it.key}_EN`] = it.en ? 1 : 0;
    out[`OSD${to}_${it.key}_X`] = it.x;
    out[`OSD${to}_${it.key}_Y`] = it.y;
  }
  return out;
}

/** Items whose drawn cells overlap another shown item on the same row. */
export function overlaps(items: OsdItem[]): Set<string> {
  const shown = items.filter((i) => i.en && i.key !== "HORIZON" && i.key !== "SIDEBARS" && i.key !== "CRSSHAIR");
  const hit = new Set<string>();
  for (let i = 0; i < shown.length; i++) {
    for (let j = i + 1; j < shown.length; j++) {
      const a = shown[i];
      const b = shown[j];
      if (a.y !== b.y) continue;
      const sa = itemSpan(a);
      const sb = itemSpan(b);
      if (sa.start < sb.start + sb.width && sb.start < sa.start + sa.width) {
        hit.add(a.key);
        hit.add(b.key);
      }
    }
  }
  return hit;
}

/** OSD_SW_METHOD values. */
export const SWITCH_METHODS = [0, 1, 2] as const;
/** OSD_UNITS values. */
export const UNITS = [0, 1, 2, 3] as const;
/** OSD_OPTIONS bits the editor offers. */
export const OPTION_BITS = [0, 1, 2, 3, 4, 5, 6, 7] as const;
/** Warning thresholds (OSD_W_*), shown when the vehicle has them. */
export const WARNINGS = ["OSD_W_RSSI", "OSD_W_NSAT", "OSD_W_BATVOLT", "OSD_W_AVGCELLV", "OSD_W_RESTVOLT", "OSD_W_ACRVOLT", "OSD_W_TERR", "OSD_W_LQ", "OSD_W_SNR"] as const;

/** Whether the OSD page applies, and in which state. */
export function osdState(p: Params): "none" | "off" | "on" {
  if (p.OSD_TYPE === undefined) return "none";
  return p.OSD_TYPE.value === 0 ? "off" : "on";
}
