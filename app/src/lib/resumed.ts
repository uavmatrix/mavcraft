// iPhone and iPad: iOS freezes an app in the background and takes its sockets
// and video decoders away. The core notices when it runs again (src-tauri
// ios.rs), reopens its links and tells the UI, which starts its videos again.
import { create } from "zustand";
import { listen } from "@tauri-apps/api/event";
import { isIOS } from "./platform";

/** How often the app came back from the background; a stream restarts when it changes. */
export const useResumed = create<{ times: number }>(() => ({ times: 0 }));

export function startResumed() {
  if (isIOS) void listen("app-resumed", () => useResumed.setState((s) => ({ times: s.times + 1 })));
}
