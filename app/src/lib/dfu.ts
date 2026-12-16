// DFU mode (BOOT held while plugging in): the ROM bootloader of STM32 and
// AT32 chips. Flashes blank, bricked or Betaflight boards with the
// ArduPilot bootloader (and firmware). Protocol lives in mavcraft-firmware.
import { invoke } from "./vehicleInvoke";
import type { Channel, FirmwareChoice } from "./tools";

export interface DfuBoard {
  id: string;
  vendor_id: number;
  product_id: number;
  product: string | null;
  serial: string | null;
  layout: string;
  sectors: string;
  flash_start: number;
  flash_size: number;
  /** "H7", "F4", "F7", "G4", "F1", "AT32": guessed from the flash layout. */
  family: string | null;
  transfer_size: number;
}

export interface DfuSeen {
  vendor_id: number;
  product_id: number;
  driver: string | null;
}

export interface FlashImageInfo {
  size: number;
  start: number;
  end: number;
  format: "hex" | "bin";
}

/** What DFU writes: an ArduPilot build with its bootloader, the bootloader alone, or a file. */
export type DfuSource = { url: string; label: string } | { bootloader: string; label: string } | { file: string; label: string; info: FlashImageInfo };

export const dfu = {
  present: () => invoke<DfuSeen | null>("dfu_present"),
  find: (waitS: number) => invoke<DfuBoard>("dfu_find", { waitS }),
  list: () => invoke<FirmwareChoice[]>("dfu_list"),
  /** INAV releases: every board target's .hex for the newest few versions. */
  listInav: () => invoke<FirmwareChoice[]>("dfu_list_inav"),
  pickFile: () => invoke<[string, FlashImageInfo] | null>("dfu_pick_file"),
  /** `device`: the board `find` returned; only that one is written. */
  flash: (src: DfuSource, device: string | null, waitS = 30) =>
    invoke<FlashImageInfo>("dfu_flash", {
      device: device ?? undefined,
      url: "url" in src ? src.url : undefined,
      bootloader: "bootloader" in src ? src.bootloader : undefined,
      file: "file" in src ? src.file : undefined,
      waitS,
    }),
};

export type Os = "windows" | "mac" | "linux";

export function osKind(ua: string = typeof navigator === "undefined" ? "" : navigator.userAgent): Os {
  if (/Windows/i.test(ua)) return "windows";
  if (/Mac OS X|Macintosh/i.test(ua)) return "mac";
  return "linux";
}

/** udev rule giving the logged-in user access to boards in DFU mode (ST and Artery). */
export const UDEV_RULE = [
  'SUBSYSTEM=="usb", ATTRS{idVendor}=="0483", ATTRS{idProduct}=="df11", MODE="0660", TAG+="uaccess"',
  'SUBSYSTEM=="usb", ATTRS{idVendor}=="2e3c", ATTRS{idProduct}=="df11", MODE="0660", TAG+="uaccess"',
].join("\n");

export const UDEV_COMMAND = `printf '%s\\n' '${UDEV_RULE.split("\n").join("' '")}' | sudo tee /etc/udev/rules.d/50-mavcraft-dfu.rules >/dev/null && sudo udevadm control --reload-rules && sudo udevadm trigger`;

export const ZADIG_URL = "https://zadig.akeo.ie/";

/**
 * Windows: is the driver on the DFU device one we can open? WinUSB (Zadig,
 * or Windows' own for devices that ask for it) works; ST's DfuSe/CubeProgrammer
 * driver (STTub30) and no driver don't. Null: the OS didn't say.
 */
export function windowsDriverOk(driver: string | null): boolean | null {
  if (driver === null) return null;
  const d = driver.toLowerCase();
  if (d === "winusb" || d === "libusbk" || d === "libusb0") return d === "winusb";
  return false;
}

const FAMILIES = ["F1", "F3", "F4", "F7", "H7", "G4"];

/** The chip family a board target is built for, from its name ("MatekH743" → "H7"). */
export function platformFamily(platform: string): string | null {
  const p = platform.toUpperCase();
  if (/F435|F437|AT32/.test(p)) return "AT32";
  // Names like "MatekH743", "SpeedyBeeF405v4", "KakuteH7", "OmnibusF7V2".
  const hit = [...p.matchAll(/([FHG])(\d)(\d{2})?(?![0-9])/g)].find((x) => FAMILIES.includes(`${x[1]}${x[2]}`));
  return hit ? `${hit[1]}${hit[2]}` : null;
}

export interface DfuRow {
  c: FirmwareChoice;
  /** Built for the chip family the board in DFU mode has. */
  chipMatch: boolean;
}

/**
 * The board targets to offer for DFU: one channel, one vehicle (ArduPilot
 * builds) or one row per target (bootloader only), filtered by name, with
 * targets for the detected chip family first.
 */
export function dfuRows(choices: FirmwareChoice[], o: { channel: Channel; vehicle: string | null; query: string; family: string | null }): DfuRow[] {
  const q = o.query.trim().toLowerCase();
  const seen = new Set<string>();
  const rows: DfuRow[] = [];
  for (const c of choices) {
    if (c.channel !== o.channel) continue;
    if (o.vehicle !== null && c.vehicle !== o.vehicle) continue;
    if (q && !c.platform.toLowerCase().includes(q)) continue;
    if (o.vehicle === null) {
      if (seen.has(c.platform)) continue;
      seen.add(c.platform);
    }
    rows.push({ c, chipMatch: !!o.family && platformFamily(c.platform) === o.family });
  }
  return rows.sort((a, b) => Number(b.chipMatch) - Number(a.chipMatch) || a.c.platform.localeCompare(b.c.platform, "en", { sensitivity: "base" }));
}
