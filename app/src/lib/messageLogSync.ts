// The Messages panel in a window of its own (lib/pageWindows.ts, "messages").
// Autopilot texts reach every window from the core, but the app's own
// messages (refusals, link, alerts) and the read mark live in the main
// window. The main window sends them to the Messages window whenever they
// change; marking read there is sent back. A pop-up clicked in the main window
// while the panel is popped out opens its row in that window.
import { WINDOW } from "./popout";
import { rowKey, useMessageLog, type LogItem } from "./messageLog";
import { MESSAGES_PAGE, openPageWindow, usePageWindows } from "./pageWindows";

const LOG = "mavcraft://message-log";
const WANT = "mavcraft://message-log-want";
const READ = "mavcraft://message-log-read";
const FOCUS = "mavcraft://message-log-focus";

type LogSnapshot = { app: LogItem[]; readAt: number };
type FocusAsk = { key: string; text: string };

/** Is this window the popped-out Messages panel? */
export const isMessagesWindow = () => WINDOW.kind === "page" && WINDOW.page === MESSAGES_PAGE;

/** Is the Messages panel popped out (main window: the strip is hidden then)? */
export const messagesPoppedOut = (open: readonly string[]) => open.includes(MESSAGES_PAGE);

/** The item a forwarded focus request means in this window's log, newest first. */
export function findFocusItem(items: readonly LogItem[], ask: FocusAsk): LogItem | undefined {
  for (let i = items.length - 1; i >= 0; i--) if (rowKey(items[i]) === ask.key) return items[i];
  for (let i = items.length - 1; i >= 0; i--) if (items[i].text === ask.text) return items[i];
  return undefined;
}

let started = false;

/** Call once per window, in Tauri: the main window and the Messages window take part. */
export async function startMessageLogSync(popout: boolean) {
  if (started || (popout && !isMessagesWindow())) return;
  started = true;
  const { emit, listen } = await import("@tauri-apps/api/event");
  const snapshot = (): LogSnapshot => {
    const s = useMessageLog.getState();
    return { app: s.app, readAt: s.readAt };
  };

  if (!popout) {
    useMessageLog.subscribe((s, prev) => {
      if (s.app !== prev.app || s.readAt !== prev.readAt) void emit(LOG, snapshot());
      // A pop-up asked for its row while the panel is in its own window: open it there.
      if (s.focus && s.focus !== prev.focus && messagesPoppedOut(usePageWindows.getState().open)) {
        const item = [...s.app, ...s.autopilot].find((i) => i.id === s.focus!.id);
        useMessageLog.setState({ focus: null });
        if (item) void emit(FOCUS, { key: rowKey(item), text: item.text } satisfies FocusAsk);
        void openPageWindow(MESSAGES_PAGE);
      }
    });
    await listen(WANT, () => void emit(LOG, snapshot()));
    await listen<number>(READ, (e) => {
      if (e.payload > useMessageLog.getState().readAt) useMessageLog.setState({ readAt: e.payload });
    });
    return;
  }

  let applying = false;
  await listen<LogSnapshot>(LOG, (e) => {
    applying = true;
    useMessageLog.setState({ app: e.payload.app, readAt: e.payload.readAt });
    applying = false;
  });
  await listen<FocusAsk>(FOCUS, (e) => {
    const s = useMessageLog.getState();
    const item = findFocusItem([...s.autopilot, ...s.app], e.payload);
    if (item) s.goTo(item.id);
  });
  useMessageLog.subscribe((s, prev) => {
    if (!applying && s.readAt > prev.readAt) void emit(READ, s.readAt);
  });
  void emit(WANT, null);
}
