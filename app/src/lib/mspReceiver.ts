// Receiver setup on iNav and Betaflight boards (Setup › Radio over MSP).
// The channel map (rcmap) says which input channel feeds each function:
// entry i is the 0-based input for roll, pitch, yaw, throttle, then AUX 1-4
// on Betaflight (MSP_RX_MAP: 4 bytes on iNav, 8 on Betaflight).

/** Function letters in rcmap order, as both configurators write a map. */
const LETTERS = "AERT1234";

/** The map as a string of letters by input channel, e.g. "AETR" or "TAER1234". */
export function mapToString(map: number[]): string {
  const out = Array<string>(map.length).fill("?");
  map.forEach((input, fn) => {
    if (input < out.length) out[input] = LETTERS[fn];
  });
  return out.join("");
}

/** The map for a letter string, or null if it doesn't name every function once. */
export function stringToMap(s: string, len: number): number[] | null {
  const up = s.trim().toUpperCase();
  if (up.length !== len) return null;
  const map: number[] = [];
  for (let fn = 0; fn < len; fn++) {
    const at = up.indexOf(LETTERS[fn]);
    if (at < 0 || up.indexOf(LETTERS[fn], at + 1) >= 0) return null;
    map.push(at);
  }
  return map;
}

/** Channel orders offered in the list (the first four letters; AUX keep their places): AETR is the common default, TAER Spektrum and JR. Any other order can be typed. */
export const MAP_PRESETS = ["AETR", "TAER", "AERT"];

/** A preset at a map's length (AUX channels follow in order). */
export function presetString(preset: string, len: number): string {
  return (preset + LETTERS.slice(4)).slice(0, len);
}

/** Settings the page reads, per firmware (CLI names; missing ones are hidden). */
export function receiverSettingNames(fw: string | null | undefined): string[] {
  const common = ["serialrx_provider", "serialrx_inverted", "serialrx_halfduplex", "min_check", "max_check", "rx_min_usec", "rx_max_usec", "rssi_channel"];
  return fw === "inav" ? ["receiver_type", ...common] : [...common, "rx_spi_protocol"];
}

/** Betaflight receiver types (config/feature.h FEATURE_RX_*) offered. */
export const BF_RX_TYPES = ["SERIAL", "PPM", "MSP", "SPI"];

/** The serial provider only matters for a serial receiver. */
export function isSerialRx(fw: string | null | undefined, inavType: string | null | undefined, bfType: string | null | undefined): boolean {
  return fw === "inav" ? inavType === "SERIAL" : bfType === "SERIAL";
}
