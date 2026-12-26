// Raw MAVLink fields for gadgets: the catalog for the picker, and a 10 Hz poll
// of just the keys the gadgets on this window show. Nothing runs while no
// gadget uses a raw field.
import { useEffect, useRef } from "react";
import { invoke } from "./vehicleInvoke";
import { core, inTauri } from "./core";
import { MAV, mavValues } from "./fields";
import { live } from "./store";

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

/** The vehicle `mavValues` were last read from: its telemetry may show in the window before its raw fields do. */
export const mavSource: { sysid: number | undefined } = { sysid: undefined };

/** Read these `mav:` keys once into `mavValues`. A reply that crossed a change of vehicle is of neither for certain: no value. */
export async function readMavValues(ks: string[]) {
  const sysid = live.t?.sysid;
  let v: (number | null)[] = [];
  try {
    v = await invoke<(number | null)[]>("mav_values", { keys: ks.map((k) => k.slice(MAV.length)) });
  } catch {
    /* no values */
  }
  const same = live.t?.sysid === sysid;
  ks.forEach((k, i) => mavValues.set(k, same ? (v[i] ?? NaN) : NaN));
  if (same) mavSource.sysid = sysid;
}

/** What the gadgets on this surface show, and what the + Gadget menu's pictures show on top. */
let shown: string[] = [];
const pictured: string[] = [];

function setKeys() {
  keys = [...new Set([...shown, ...pictured])];
  for (const k of mavValues.keys()) if (!keys.includes(k)) mavValues.delete(k);
  if (!running && keys.length && inTauri) void loop();
}

/** Poll these `mav:` keys into `mavValues` until called with another set. */
export function watchMavKeys(next: string[]) {
  shown = next;
  setKeys();
}

/** Poll one more `mav:` key while a picture of a gadget shows it. Returns the stop. */
export function watchPictureKey(key: string): () => void {
  pictured.push(key);
  setKeys();
  return () => {
    pictured.splice(pictured.indexOf(key), 1);
    setKeys();
  };
}

async function loop() {
  running = true;
  while (keys.length) {
    await readMavValues(keys);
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
