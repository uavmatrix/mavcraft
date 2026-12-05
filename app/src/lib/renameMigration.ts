// The app was called Oxide until December 2026 and kept its settings under
// `oxide.*` localStorage keys. The app identifier did not change, so an
// updated install still has them: copy each one to its `mavcraft.*` key once,
// before any settings store loads. Keys already under the new name win.
const OLD = "oxide.";
const NEW = "mavcraft.";
const DONE = "mavcraft.renameMigrated";

export function migrateRenamedKeys(storage: Storage | undefined = globalThis.localStorage): number {
  if (!storage || storage.getItem(DONE)) return 0;
  let copied = 0;
  const keys: string[] = [];
  for (let i = 0; i < storage.length; i++) {
    const k = storage.key(i);
    if (k?.startsWith(OLD)) keys.push(k);
  }
  for (const k of keys) {
    const to = NEW + k.slice(OLD.length);
    const v = storage.getItem(k);
    if (v !== null && storage.getItem(to) === null) {
      storage.setItem(to, v);
      copied++;
    }
    storage.removeItem(k);
  }
  storage.setItem(DONE, "1");
  return copied;
}

try {
  migrateRenamedKeys();
} catch {
  // Private mode or a full quota: start with defaults rather than fail to load.
}
