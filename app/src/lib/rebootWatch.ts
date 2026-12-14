// Who wants to know when a reboot is sent. Its own module, with no imports, so
// lib/core.ts can call it and code that mocks the core in tests still loads.
type Watcher = (sent: Promise<void>) => void;
const watchers: Watcher[] = [];

/** Called with every reboot sent from this window, as it is sent. */
export function onRebootSent(f: Watcher) {
  watchers.push(f);
}

export function rebootSent(sent: Promise<void>) {
  for (const f of watchers) f(sent);
}
