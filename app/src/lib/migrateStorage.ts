// The app was called Mavrix before 0.3. Its saved settings used `mavrix.*`
// localStorage keys; copy them to `oxide.*` once so nothing is lost. The app
// identifier did not change, so the old keys are in the same webview storage.
// Imported first in main.tsx, before any store reads its key.
const OLD = "mavrix.";
const NEW = "oxide.";

export function migrateStorage(store?: Storage): void {
  try {
    const storage = store ?? localStorage;
    const keys: string[] = [];
    for (let i = 0; i < storage.length; i++) {
      const k = storage.key(i);
      if (k?.startsWith(OLD)) keys.push(k);
    }
    for (const k of keys) {
      const next = NEW + k.slice(OLD.length);
      const v = storage.getItem(k);
      if (storage.getItem(next) === null && v !== null) storage.setItem(next, v);
      storage.removeItem(k);
    }
  } catch {
    // No storage (tests, private mode): nothing to migrate.
  }
}

migrateStorage();
