import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./speech", () => ({ beep: vi.fn(), sayLine: vi.fn() }));
vi.mock("./windowBridge", () => ({ shareToast: vi.fn() }));

import { newRule, type Firing } from "./warnRules";
import { fire, firingText } from "./warnRulesBridge";
import { beep, sayLine as say } from "./speech";
import { groupRows, setMuted, useMessageLog, useMessagePrefs } from "./messageLog";
import { useApp } from "./store";

describe("firingText", () => {
  it("uses the rule's own words, with the vehicle in a fleet", () => {
    const r = newRule({ key: "battery_current", value: 60, text: " Current high " });
    expect(firingText(r, null)).toBe("Current high");
    expect(firingText(r, "Drone 2")).toBe("Drone 2: Current high");
  });
});

describe("fire", () => {
  const rule = newRule({ key: "battery_current", cmp: "gt", value: 60, text: "", severity: "warn" });
  const firing = (value: number, repeat = false): Firing => ({ rule, sysid: 1, value, repeat });

  beforeEach(() => {
    vi.mocked(beep).mockClear();
    vi.mocked(say).mockClear();
    useMessagePrefs.getState().set({ muted: [], groupRepeats: true });
    useMessageLog.setState({ app: [] });
    useApp.setState({ toasts: [] });
  });

  it("posts the same text for different readings, so repeats fold into one row", () => {
    fire(firing(61.3));
    fire(firing(74.9, true));
    const items = useMessageLog.getState().app;
    expect(items).toHaveLength(2);
    expect(items[0].text).toBe(items[1].text);
    expect(items[0].text).not.toMatch(/61\.3|74\.9/);
    expect(groupRows(items, true, 120_000)).toHaveLength(1);
    // One pop-up with a count, not two.
    expect(useApp.getState().toasts).toHaveLength(1);
    expect(useApp.getState().toasts[0].count).toBe(2);
  });

  it("muting the posted text silences the next firing: no pop-up, speech or tone", () => {
    fire(firing(61.3));
    const text = useMessageLog.getState().app[0].text;
    setMuted(text, true);
    useApp.setState({ toasts: [] });
    vi.mocked(beep).mockClear();
    vi.mocked(say).mockClear();
    fire(firing(80.2, true));
    expect(useApp.getState().toasts).toHaveLength(0);
    expect(say).not.toHaveBeenCalled();
    expect(beep).not.toHaveBeenCalled();
    expect(useMessageLog.getState().app).toHaveLength(1);
  });
});
