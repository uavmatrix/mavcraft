// MAVLink 2 message signing (Mission Planner: Setup → Advanced → Signing).
// The key is kept on this computer only and pushed to the core, which signs
// every link opened afterwards.
import { invoke } from "@tauri-apps/api/core";
import { inTauri } from "./core";
import { definePrefs } from "./prefs";

export interface SigningPrefs {
  /** Sign links opened from now on and check what arrives. */
  enabled: boolean;
  /** 64 hex digits. */
  key: string;
  /** Accept unsigned messages too. */
  allowUnsigned: boolean;
}

export const useSigning = definePrefs<SigningPrefs>("signing", { enabled: false, key: "", allowUnsigned: false });

export const isKey = (k: string) => /^[0-9a-f]{64}$/i.test(k.trim()) && !/^0+$/.test(k.trim());

const hex = (b: ArrayBuffer | Uint8Array) => Array.from(new Uint8Array(b), (x) => x.toString(16).padStart(2, "0")).join("");

/** The key Mission Planner makes from a passphrase: SHA-256 of its UTF-8 bytes. */
export async function keyFromPassphrase(p: string): Promise<string> {
  return hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(p)));
}

export function randomKey(): string {
  return hex(crypto.getRandomValues(new Uint8Array(32)));
}

export async function applySigning() {
  if (!inTauri) return;
  const { enabled, key, allowUnsigned } = useSigning.getState();
  await invoke("signing_set", { settings: { enabled: enabled && isKey(key), key: key.trim().toLowerCase(), allowUnsigned } });
}

/** Install the key on the connected vehicle, or remove it (null). */
export const sendKeyToVehicle = (key: string | null) => invoke("signing_send_key", { key: key ? key.trim().toLowerCase() : null });

let started = false;
export function startSigning() {
  if (started) return;
  started = true;
  void applySigning().catch(() => {});
  useSigning.subscribe(() => void applySigning().catch(() => {}));
}
