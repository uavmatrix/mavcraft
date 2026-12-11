import { describe, expect, it, vi } from "vitest";

vi.mock("./core", () => ({ core: {}, inTauri: false }));

import { messagesPoppedOut } from "./messageLogSync";
import { mirrorMainLog, syncAutopilot, useMessageLog } from "./messageLog";

describe("Messages panel in its own window", () => {
  it("knows when the panel is popped out", () => {
    expect(messagesPoppedOut(["tools:applog", "messages"])).toBe(true);
    expect(messagesPoppedOut(["params"])).toBe(false);
  });

  it("keeps no log of its own while it mirrors the main window", () => {
    useMessageLog.setState({ autopilot: [], app: [] });
    mirrorMainLog();
    useMessageLog.getState().add({ severity: 3, text: "Takeoff refused", source: "command", sysid: 1 });
    syncAutopilot([{ severity: 4, text: "PreArm: Compass not calibrated", t_ms: 1000 }], 1);
    expect(useMessageLog.getState().app).toEqual([]);
    expect(useMessageLog.getState().autopilot).toEqual([]);
  });
});
