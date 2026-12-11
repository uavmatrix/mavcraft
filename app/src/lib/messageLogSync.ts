// The Messages panel in a window of its own (lib/pageWindows.ts, "messages").
// The main window's log is the one shown: its autopilot texts from every
// vehicle (with the times it gave them), its own messages (refusals, link,
// alerts) and the read mark. The main window sends them whenever they change;
// the Messages window keeps no log of its own (mirrorMainLog) and sends Mark
// all read back. A pop-up clicked in the main window while the panel is popped
// out opens its row in that window.
import { WINDOW } from "./popout";
import { mirrorMainLog, useMessageLog, type LogItem } from "./messageLog";
import { MESSAGES_PAGE, openPageWindow, usePageWindows } from "./pageWindows";

const LOG = "mavcraft://message-log";
const WANT = "mavcraft://message-log-want";
const READ = "mavcraft://message-log-read";
const FOCUS = "mavcraft://message-log-focus";

type LogSnapshot = { autopilot: LogItem[]; app: LogItem[]; readAt: number };

/** Is this window the popped-out Messages panel? */
export const isMessagesWindow = () => WINDOW.kind === "page" && WINDOW.page === MESSAGES_PAGE;

/** Is the Messages panel popped out (main window: the strip is hidden then)? */
export const messagesPoppedOut = (open: readonly string[]) => open.includes(MESSAGES_PAGE);

let started = false;

/** Call once per window, in Tauri: the main window and the Messages window take part. */
export async function startMessageLogSync(popout: boolean) {
  if (started || (popout && !isMessagesWindow())) return;
  started = true;
  const { emit, listen } = await import("@tauri-apps/api/event");

  if (!popout) {
    const snapshot = (): LogSnapshot => {
      const s = useMessageLog.getState();
      return { autopilot: s.autopilot, app: s.app, readAt: s.readAt };
    };
    useMessageLog.subscribe((s, prev) => {
      if (s.autopilot !== prev.autopilot || s.app !== prev.app || s.readAt !== prev.readAt) void emit(LOG, snapshot());
      // A pop-up asked for its row while the panel is in its own window: open it there.
      if (s.focus && s.focus !== prev.focus && messagesPoppedOut(usePageWindows.getState().open)) {
        const id = s.focus.id;
        useMessageLog.setState({ focus: null });
        void emit(FOCUS, id);
        void openPageWindow(MESSAGES_PAGE);
      }
    });
    await listen(WANT, () => void emit(LOG, snapshot()));
    await listen<number>(READ, (e) => {
      if (e.payload > useMessageLog.getState().readAt) useMessageLog.setState({ readAt: e.payload });
    });
    return;
  }

  mirrorMainLog();
  let applying = false;
  await listen<LogSnapshot>(LOG, (e) => {
    applying = true;
    useMessageLog.setState({ autopilot: e.payload.autopilot, app: e.payload.app, readAt: e.payload.readAt });
    applying = false;
  });
  await listen<number>(FOCUS, (e) => useMessageLog.getState().goTo(e.payload));
  useMessageLog.subscribe((s, prev) => {
    if (!applying && s.readAt > prev.readAt) void emit(READ, s.readAt);
  });
  void emit(WANT, null);
}
