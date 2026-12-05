// Raw MAVLink fields for gadgets: the catalog for the picker, and a 10 Hz poll
// of just the keys the gadgets on this window show. Nothing runs while no
// gadget uses a raw field.
import { useEffect, useRef } from "react";
import { invoke } from "@tauri-apps/api/core";
import { core, inTauri } from "./core";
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

/**
 * Poll raw fields (`MESSAGE.field`, no `mav:` prefix) every `ms` while mounted,
 * calling `onValues` with one value per key (NaN when missing or stale). For
 * setup pages that show a live sensor reading; independent of the gadgets'
 * poll. `onValues` should write to the DOM or a ref, not set React state at 10 Hz
 * unless the page is small.
 */
export function useMavPoll(keys: readonly string[], onValues: (v: number[]) => void, ms = POLL_MS) {
  const cb = useRef(onValues);
  cb.current = onValues;
  const joined = keys.join("|");
  useEffect(() => {
    if (!inTauri || !joined) return;
    const ks = joined.split("|");
    let alive = true;
    const loop = async () => {
      while (alive) {
        try {
          const v = await invoke<(number | null)[]>("mav_values", { keys: ks });
          if (alive) cb.current(v.map((x) => x ?? NaN));
        } catch {
          if (alive) cb.current(ks.map(() => NaN));
        }
        await new Promise((r) => setTimeout(r, ms));
      }
    };
    void loop();
    return () => {
      alive = false;
    };
  }, [joined, ms]);
}

/**
 * Ask the vehicle to send message `id` at `hz` while mounted, and put it back
 * to the vehicle's default rate on unmount.
 */
export function useMessageRate(id: number, hz: number, on = true) {
  useEffect(() => {
    if (!inTauri || !on) return;
    void core.setMessageRate(id, hz).catch(() => {});
    return () => void core.setMessageRate(id, 0).catch(() => {});
  }, [id, hz, on]);
}
