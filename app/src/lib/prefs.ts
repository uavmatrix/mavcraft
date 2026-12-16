// Small persisted settings stores, one per settings area (units, alerts, HUD…).
// Each lives in its own localStorage key so areas can be added without
// touching the big app settings object, and unknown or missing keys fall back
// to the defaults (a newer build adds fields; an older one ignores them).
import { create, type StoreApi, type UseBoundStore } from "zustand";

const PREFIX = "mavcraft.";

export type PrefsStore<T extends object> = UseBoundStore<StoreApi<T & { set: (p: Partial<T>) => void; reset: () => void }>> & {
  defaults: T;
};

function load<T extends object>(key: string, defaults: T): T {
  try {
    const raw = globalThis.localStorage?.getItem(PREFIX + key);
    if (raw) {
      const saved = JSON.parse(raw) as Partial<T>;
      const out = { ...defaults };
      for (const k of Object.keys(defaults) as (keyof T)[]) {
        // Keep a saved value only if it has the default's type.
        if (k in saved && typeof saved[k] === typeof defaults[k]) out[k] = saved[k] as T[keyof T];
      }
      return out;
    }
  } catch {
    /* storage unavailable or corrupt */
  }
  return { ...defaults };
}

function save<T extends object>(key: string, v: T) {
  try {
    globalThis.localStorage?.setItem(PREFIX + key, JSON.stringify(v));
  } catch {
    /* storage unavailable */
  }
}

/** A zustand store for one settings area, saved under `mavcraft.<key>`. */
export function definePrefs<T extends object>(key: string, defaults: T): PrefsStore<T> {
  const pick = (s: T): T => {
    const out = {} as T;
    for (const k of Object.keys(defaults) as (keyof T)[]) out[k] = s[k];
    return out;
  };
  const store = create<T & { set: (p: Partial<T>) => void; reset: () => void }>()((setState, get) => ({
    ...load(key, defaults),
    set: (p) => {
      setState(p as never);
      save(key, pick(get()));
    },
    reset: () => {
      setState({ ...defaults } as never);
      save(key, defaults);
    },
  }));
  // Other windows (pop-outs) see the change too.
  globalThis.addEventListener?.("storage", (e: StorageEvent) => {
    if (e.key === PREFIX + key) store.setState(load(key, defaults) as never);
  });
  return Object.assign(store, { defaults });
}

/**
 * Run `fn` when another window (a pop-out) saves localStorage `key`, so a
 * store that saves by hand stays the same in every window. Returns a stop
 * function.
 */
export function onSavedElsewhere(key: string, fn: () => void): () => void {
  const h = (e: StorageEvent) => e.key === key && fn();
  globalThis.addEventListener?.("storage", h);
  return () => globalThis.removeEventListener?.("storage", h);
}
