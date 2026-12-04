// Raw MAVLink fields for gadgets: the catalog for the picker, and a 10 Hz poll
// of just the keys the gadgets on this window show. Nothing runs while no
// gadget uses a raw field.
import { invoke } from "@tauri-apps/api/core";
import { inTauri } from "./core";
import { MAV, mavValues } from "./fields";

export interface MsgFields {
  name: string;
  id: number;
  hz: number;
  age_ms: number;
  /** [field, value] in message order; array elements as `name[i]`. */
  fields: [string, number][];
}

/** Every message type the vehicle sends, with its numeric fields. */
export const mavCatalog = (): Promise<MsgFields[]> => (inTauri ? invoke<MsgFields[]>("mav_fields") : Promise.resolve([]));

const POLL_MS = 100;
let keys: string[] = [];
let running = false;

/** Poll these `mav:` keys into `mavValues` until called with another set. */
export function watchMavKeys(next: string[]) {
  keys = [...new Set(next)];
  for (const k of mavValues.keys()) if (!keys.includes(k)) mavValues.delete(k);
  if (!running && keys.length && inTauri) void loop();
}

async function loop() {
  running = true;
  while (keys.length) {
    const ks = keys;
    try {
      const v = await invoke<(number | null)[]>("mav_values", { keys: ks.map((k) => k.slice(MAV.length)) });
      ks.forEach((k, i) => mavValues.set(k, v[i] ?? NaN));
    } catch {
      ks.forEach((k) => mavValues.set(k, NaN));
    }
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
  running = false;
}
